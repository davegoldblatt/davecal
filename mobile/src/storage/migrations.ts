import { sha256Hex } from "./sha256";
import type { SqliteDriver } from "./sqliteDriver";

export const BOOT_DATABASE_FILENAME = "davecal-boot-v1.db";
export const STANDALONE_DATABASE_FILENAME = "davecal-standalone-v1.db";
export const STANDALONE_NAMESPACE = "standalone";

export type ConnectionTarget =
  | { readonly mode: "standalone" }
  | { readonly mode: "cloud"; readonly origin: string };

export interface ResolvedConnectionDatabaseInfo {
  readonly mode: "standalone" | "cloud";
  readonly namespace: string;
  readonly filename: string;
  readonly origin: string | null;
  readonly originHash: string | null;
}

export function computeOriginHash(canonicalOrigin: string): string {
  const trimmed = canonicalOrigin.trim();
  if (!trimmed) {
    throw new Error("Canonical origin is required to derive a Cloud namespace hash");
  }
  return sha256Hex(trimmed).slice(0, 32);
}

export function resolveConnectionDatabaseInfo(
  target: ConnectionTarget,
): ResolvedConnectionDatabaseInfo {
  if (target.mode === "standalone") {
    return {
      mode: "standalone",
      namespace: STANDALONE_NAMESPACE,
      filename: STANDALONE_DATABASE_FILENAME,
      origin: null,
      originHash: null,
    };
  }

  const origin = target.origin.trim();
  if (!origin) {
    throw new Error("Cloud connection target requires a canonical origin");
  }
  const originHash = computeOriginHash(origin);
  return {
    mode: "cloud",
    namespace: `cloud_${originHash}`,
    filename: `davecal-cloud-${originHash}-v1.db`,
    origin,
    originHash,
  };
}

interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

const BOOT_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: "boot_kv_prefs",
    statements: [
      `CREATE TABLE IF NOT EXISTS kv_prefs (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
];

const CALENDAR_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: "initial_ios_calendar_schema",
    statements: [
      `CREATE TABLE IF NOT EXISTS sync_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        global_change_seq INTEGER NOT NULL DEFAULT 0,
        min_valid_seq INTEGER NOT NULL DEFAULT 0,
        cloud_cursor TEXT,
        invalidated_reason TEXT,
        last_synced_at TEXT,
        updated_at TEXT NOT NULL
      )`,
      `INSERT OR IGNORE INTO sync_meta (
        id, global_change_seq, min_valid_seq, cloud_cursor, invalidated_reason, last_synced_at, updated_at
      ) VALUES (1, 0, 0, NULL, NULL, NULL, '1970-01-01T00:00:00.000Z')`,
      `CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL DEFAULT 'google',
        provider_sub TEXT NOT NULL,
        email TEXT NOT NULL,
        display_name TEXT NOT NULL,
        short_label TEXT NOT NULL,
        color_hex TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        sync_error TEXT,
        change_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (provider, provider_sub)
      )`,
      `CREATE TABLE IF NOT EXISTS calendars (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        google_calendar_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        access_role TEXT NOT NULL,
        visible INTEGER NOT NULL DEFAULT 1,
        muted INTEGER NOT NULL DEFAULT 0,
        time_zone TEXT NOT NULL DEFAULT 'UTC',
        change_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE (account_id, google_calendar_id)
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        sub_calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
        google_event_id TEXT NOT NULL,
        ical_uid TEXT,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        location TEXT,
        html_link TEXT,
        conference_url TEXT,
        start_iso TEXT NOT NULL,
        end_iso TEXT NOT NULL,
        is_all_day INTEGER NOT NULL DEFAULT 0,
        time_zone TEXT,
        organizer_email TEXT,
        self_response_status TEXT,
        attendees_json TEXT NOT NULL DEFAULT '[]',
        recurring_event_id TEXT,
        etag TEXT,
        deleted_at TEXT,
        change_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE (sub_calendar_id, google_event_id)
      )`,
      `CREATE TABLE IF NOT EXISTS sync_cursors (
        sub_calendar_id TEXT PRIMARY KEY REFERENCES calendars(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        sync_token TEXT,
        window_min TEXT,
        window_max TEXT,
        last_synced_at TEXT,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS split_recovery_journal (
        split_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        sub_calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
        master_google_event_id TEXT NOT NULL,
        target_instance_google_event_id TEXT NOT NULL,
        deterministic_split_google_event_id TEXT NOT NULL,
        original_master_recurrence_json TEXT NOT NULL,
        split_payload_json TEXT NOT NULL,
        state TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS kv_prefs (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_accounts_change_seq ON accounts (change_seq)`,
      `CREATE INDEX IF NOT EXISTS idx_accounts_email ON accounts (email)`,
      `CREATE INDEX IF NOT EXISTS idx_calendars_account_id ON calendars (account_id)`,
      `CREATE INDEX IF NOT EXISTS idx_calendars_change_seq ON calendars (change_seq)`,
      `CREATE INDEX IF NOT EXISTS idx_events_change_seq ON events (change_seq)`,
      `CREATE INDEX IF NOT EXISTS idx_events_account_seq ON events (account_id, change_seq)`,
      `CREATE INDEX IF NOT EXISTS idx_events_cal_window ON events (sub_calendar_id, deleted_at, start_iso, end_iso)`,
      `CREATE INDEX IF NOT EXISTS idx_events_ical_uid ON events (ical_uid)`,
    ],
  },
  {
    version: 2,
    name: "wave3_tombstone_ledger_and_journal_op",
    statements: [
      `CREATE TABLE IF NOT EXISTS deleted_event_seqs (
        event_id TEXT PRIMARY KEY,
        deleted_change_seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `ALTER TABLE split_recovery_journal ADD COLUMN op_kind TEXT NOT NULL DEFAULT 'update_following'`,
      `CREATE INDEX IF NOT EXISTS idx_split_journal_cal_master ON split_recovery_journal (sub_calendar_id, master_google_event_id)`,
    ],
  },
];

async function applyMigrations(
  driver: SqliteDriver,
  migrations: readonly SqliteMigration[],
): Promise<void> {
  await driver.withTransaction(async (tx) => {
    await tx.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `);
    const rows = await tx.getAll<{ version: number }>(
      `SELECT version FROM schema_migrations ORDER BY version ASC`,
    );
    const applied = new Set(rows.map((r) => Number(r.version)));
    const nowIso = new Date().toISOString();

    for (const migration of migrations) {
      if (applied.has(migration.version)) {
        continue;
      }
      for (const stmt of migration.statements) {
        await tx.exec(stmt);
      }
      await tx.run(
        `INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`,
        [migration.version, migration.name, nowIso],
      );
    }
  });
}

export async function runBootDatabaseMigrations(driver: SqliteDriver): Promise<void> {
  await applyMigrations(driver, BOOT_MIGRATIONS);
}

export async function runCalendarDatabaseMigrations(driver: SqliteDriver): Promise<void> {
  await applyMigrations(driver, CALENDAR_MIGRATIONS);
}

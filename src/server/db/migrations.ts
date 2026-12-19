import type { DbExecutor } from "./client";

interface Migration {
  version: number;
  name: string;
  statements: string[];
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    statements: [
      `CREATE SEQUENCE IF NOT EXISTS global_change_seq START WITH 1 CACHE 1`,
      `CREATE TABLE IF NOT EXISTS sync_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        min_valid_seq BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `INSERT INTO sync_meta (id, min_valid_seq) VALUES (1, 0) ON CONFLICT (id) DO NOTHING`,
      `CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        google_sub TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        short_label TEXT NOT NULL,
        color_hex TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_synced_at TIMESTAMPTZ,
        sync_error TEXT,
        change_seq BIGINT NOT NULL DEFAULT nextval('global_change_seq'),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS account_credentials (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        encrypted_refresh_token TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT '',
        key_version INTEGER NOT NULL DEFAULT 1,
        token_version BIGINT NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS calendars (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        google_calendar_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        is_primary BOOLEAN NOT NULL DEFAULT FALSE,
        access_role TEXT NOT NULL,
        visible BOOLEAN NOT NULL DEFAULT TRUE,
        muted BOOLEAN NOT NULL DEFAULT FALSE,
        time_zone TEXT NOT NULL DEFAULT 'UTC',
        change_seq BIGINT NOT NULL DEFAULT nextval('global_change_seq'),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
        is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
        window_start_at TIMESTAMPTZ,
        window_end_at TIMESTAMPTZ,
        time_zone TEXT,
        organizer_email TEXT,
        self_response_status TEXT,
        attendees JSONB NOT NULL DEFAULT '[]'::jsonb,
        recurring_event_id TEXT,
        etag TEXT,
        deleted_at TIMESTAMPTZ,
        change_seq BIGINT NOT NULL DEFAULT nextval('global_change_seq'),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (sub_calendar_id, google_event_id)
      )`,
      `CREATE TABLE IF NOT EXISTS sync_cursors (
        sub_calendar_id TEXT PRIMARY KEY REFERENCES calendars(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        sync_token TEXT,
        window_min TIMESTAMPTZ,
        window_max TIMESTAMPTZ,
        last_synced_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_accounts_change_seq ON accounts (change_seq)`,
      `CREATE INDEX IF NOT EXISTS idx_calendars_change_seq ON calendars (change_seq)`,
      `CREATE INDEX IF NOT EXISTS idx_calendars_account_id ON calendars (account_id)`,
      `CREATE INDEX IF NOT EXISTS idx_events_change_seq ON events (change_seq)`,
      `CREATE INDEX IF NOT EXISTS idx_events_account_seq ON events (account_id, change_seq)`,
      `CREATE INDEX IF NOT EXISTS idx_events_cal_window ON events (sub_calendar_id, deleted_at, window_start_at, window_end_at)`,
      `CREATE INDEX IF NOT EXISTS idx_events_ical_uid ON events (ical_uid)`,
    ],
  },
  {
    version: 2,
    name: "prune_distant_recurring_expansions",
    statements: [
      // Hold the global write sequence lock before advancing global_change_seq / min_valid_seq
      // so concurrent readers never observe out-of-order sequence commits.
      `SELECT pg_advisory_xact_lock(553001)`,
      // Remove expanded recurring instances beyond the 400-day (9600-hour) rolling sync horizon.
      // Preserves all historical events, all near/mid-term events within 400 days, and all
      // standalone non-recurring distant events. Advances min_valid_seq whenever any active or
      // tombstoned row is removed so offline clients re-bootstrap cleanly without losing tombstones.
      `WITH pruned AS (
         DELETE FROM events
         WHERE recurring_event_id IS NOT NULL
           AND window_start_at > NOW() + INTERVAL '9600 hours'
         RETURNING 1
       )
       UPDATE sync_meta
       SET min_valid_seq = nextval('global_change_seq'),
           updated_at = NOW()
       WHERE id = 1
         AND EXISTS (SELECT 1 FROM pruned)`,
    ],
  },
  {
    version: 3,
    name: "desktop_handoff_nonces",
    statements: [
      `CREATE TABLE IF NOT EXISTS desktop_handoff_nonces (
        jti TEXT PRIMARY KEY,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_desktop_handoff_nonces_expires_at
        ON desktop_handoff_nonces (expires_at)`,
    ],
  },
];

const EXPECTED_MIGRATION_VERSIONS = MIGRATIONS.map((m) => m.version);

function isMissingSchemaMigrationsTableError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const pgCode = (err as { code?: unknown }).code;
  if (pgCode === "42P01") {
    return true;
  }
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === "string" &&
    /schema_migrations/i.test(message) &&
    /does not exist/i.test(message)
  );
}

export async function runMigrations(db: DbExecutor): Promise<void> {
  try {
    const fastCheck = await db.query<{ applied_count: number | string }>(
      `SELECT COUNT(*)::int AS applied_count
       FROM schema_migrations
       WHERE version = ANY($1::int[])`,
      [EXPECTED_MIGRATION_VERSIONS],
    );
    if (Number(fastCheck.rows[0]?.applied_count ?? 0) === MIGRATIONS.length) {
      return;
    }
  } catch (err) {
    if (!isMissingSchemaMigrationsTableError(err)) {
      throw err;
    }
  }

  await db.query("BEGIN");
  try {
    await db.query("SELECT pg_advisory_xact_lock(553000)");
    await db.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const appliedRes = await db.query<{ version: number }>(
      `SELECT version FROM schema_migrations ORDER BY version ASC`,
    );
    const applied = new Set(appliedRes.rows.map((r) => Number(r.version)));

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) {
        continue;
      }
      for (const stmt of migration.statements) {
        await db.query(stmt);
      }
      await db.query(`INSERT INTO schema_migrations (version, name) VALUES ($1, $2)`, [
        migration.version,
        migration.name,
      ]);
    }
    await db.query("COMMIT");
  } catch (err) {
    try {
      await db.query("ROLLBACK");
    } catch {
      // Ignore rollback failure.
    }
    throw err;
  }
}

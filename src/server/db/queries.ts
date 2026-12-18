import type {
  AccountRecord,
  AttendeeRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  EventStatus,
  PatchAccountRequest,
  ResponseStatus,
  SubCalendarRecord,
} from "../../types/calendar";
import { acquireGlobalSeqLock, type DbClient, type DbExecutor } from "./client";

interface RawAccountRow extends Record<string, unknown> {
  id: string;
  email: string;
  display_name: string;
  short_label: string;
  color_hex: string;
  enabled: boolean;
  last_synced_at: string | Date | null;
  sync_error: string | null;
  change_seq: string | number | bigint;
  created_at: string | Date;
  updated_at: string | Date;
}

interface RawCalendarRow extends Record<string, unknown> {
  id: string;
  account_id: string;
  google_calendar_id: string;
  summary: string;
  is_primary: boolean;
  access_role: string;
  visible: boolean;
  muted: boolean;
  time_zone: string;
  change_seq: string | number | bigint;
  updated_at: string | Date;
}

interface RawEventRow extends Record<string, unknown> {
  id: string;
  account_id: string;
  sub_calendar_id: string;
  google_event_id: string;
  ical_uid: string | null;
  status: string;
  title: string;
  description: string | null;
  location: string | null;
  html_link: string | null;
  conference_url: string | null;
  start_iso: string;
  end_iso: string;
  is_all_day: boolean;
  time_zone: string | null;
  organizer_email: string | null;
  self_response_status: string | null;
  attendees: unknown;
  recurring_event_id: string | null;
  etag: string | null;
  deleted_at: string | Date | null;
  change_seq: string | number | bigint;
  updated_at: string | Date;
}

interface WatermarkRow extends Record<string, unknown> {
  cursor: string;
  min_valid_seq: string;
}

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoString(value: string | Date | null): string | null {
  if (value === null || value === undefined) return null;
  return toIsoString(value);
}

function parseAttendees(raw: unknown): AttendeeRecord[] {
  if (Array.isArray(raw)) {
    return raw as AttendeeRecord[];
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as AttendeeRecord[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function mapAccountRow(row: RawAccountRow): AccountRecord {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    shortLabel: row.short_label,
    colorHex: row.color_hex,
    enabled: Boolean(row.enabled),
    lastSyncedAt: toNullableIsoString(row.last_synced_at),
    syncError: row.sync_error,
    changeSeq: String(row.change_seq),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export function mapCalendarRow(row: RawCalendarRow): SubCalendarRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    googleCalendarId: row.google_calendar_id,
    summary: row.summary,
    primary: Boolean(row.is_primary),
    accessRole: row.access_role,
    visible: Boolean(row.visible),
    muted: Boolean(row.muted),
    timeZone: row.time_zone,
    changeSeq: String(row.change_seq),
    updatedAt: toIsoString(row.updated_at),
  };
}

export function mapEventRow(row: RawEventRow): CalendarEventRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    subCalendarId: row.sub_calendar_id,
    googleEventId: row.google_event_id,
    iCalUid: row.ical_uid,
    status: row.status as EventStatus,
    title: row.title,
    description: row.description,
    location: row.location,
    htmlLink: row.html_link,
    conferenceUrl: row.conference_url,
    startIso: row.start_iso,
    endIso: row.end_iso,
    isAllDay: Boolean(row.is_all_day),
    timeZone: row.time_zone,
    organizerEmail: row.organizer_email,
    selfResponseStatus: (row.self_response_status as ResponseStatus | null) ?? null,
    attendees: parseAttendees(row.attendees),
    recurringEventId: row.recurring_event_id,
    etag: row.etag,
    deletedAt: toNullableIsoString(row.deleted_at),
    changeSeq: String(row.change_seq),
    updatedAt: toIsoString(row.updated_at),
  };
}

const COMMITTED_WATERMARK_SQL = `
  SELECT
    GREATEST(
      COALESCE((SELECT MAX(change_seq) FROM accounts), 0),
      COALESCE((SELECT MAX(change_seq) FROM calendars), 0),
      COALESCE((SELECT MAX(change_seq) FROM events), 0),
      COALESCE((SELECT min_valid_seq FROM sync_meta WHERE id = 1), 0)
    )::text AS cursor,
    COALESCE((SELECT min_valid_seq FROM sync_meta WHERE id = 1), 0)::text AS min_valid_seq
`;

export async function getCommittedWatermark(
  db: DbExecutor,
): Promise<{ cursor: string; minValidSeq: string }> {
  const res = await db.query<WatermarkRow>(COMMITTED_WATERMARK_SQL);
  return {
    cursor: res.rows[0]?.cursor ?? "0",
    minValidSeq: res.rows[0]?.min_valid_seq ?? "0",
  };
}

const ACCOUNT_SELECT_COLUMNS = `
  id, email, display_name, short_label, color_hex, enabled,
  last_synced_at, sync_error, change_seq::text AS change_seq, created_at, updated_at
`;

const CALENDAR_SELECT_COLUMNS = `
  id, account_id, google_calendar_id, summary, is_primary, access_role,
  visible, muted, time_zone, change_seq::text AS change_seq, updated_at
`;

const EVENT_SELECT_COLUMNS = `
  id, account_id, sub_calendar_id, google_event_id, ical_uid, status, title,
  description, location, html_link, conference_url, start_iso, end_iso, is_all_day,
  time_zone, organizer_email, self_response_status, attendees, recurring_event_id,
  etag, deleted_at, change_seq::text AS change_seq, updated_at
`;

export async function listAccounts(db: DbExecutor): Promise<AccountRecord[]> {
  const res = await db.query<RawAccountRow>(
    `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM accounts ORDER BY created_at ASC, id ASC`,
  );
  return res.rows.map(mapAccountRow);
}

export async function listCalendars(db: DbExecutor): Promise<SubCalendarRecord[]> {
  const res = await db.query<RawCalendarRow>(
    `SELECT ${CALENDAR_SELECT_COLUMNS} FROM calendars ORDER BY is_primary DESC, summary ASC, id ASC`,
  );
  return res.rows.map(mapCalendarRow);
}

export async function getBootstrapState(db: DbClient): Promise<BootstrapResponse> {
  return db.withTransaction(
    async (tx) => {
      const watermark = await getCommittedWatermark(tx);
      // Execute sequentially on the single transaction connection (pg PoolClient serializes
      // overlapping queries and deprecates concurrent client.query() calls in pg >= 8.x/9.0).
      const accountsRes = await tx.query<RawAccountRow>(
        `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM accounts ORDER BY created_at ASC, id ASC`,
      );
      const calendarsRes = await tx.query<RawCalendarRow>(
        `SELECT ${CALENDAR_SELECT_COLUMNS} FROM calendars ORDER BY is_primary DESC, summary ASC, id ASC`,
      );
      const eventsRes = await tx.query<RawEventRow>(
        `SELECT ${EVENT_SELECT_COLUMNS}
         FROM events
         WHERE deleted_at IS NULL AND status <> 'cancelled'
         ORDER BY start_iso ASC, id ASC`,
      );

      return {
        accounts: accountsRes.rows.map(mapAccountRow),
        calendars: calendarsRes.rows.map(mapCalendarRow),
        events: eventsRes.rows.map(mapEventRow),
        cursor: watermark.cursor,
        serverTimeIso: new Date().toISOString(),
      };
    },
    { isolationLevel: "repeatable_read", readOnly: true },
  );
}

export async function getDeltasState(db: DbClient, sinceRaw: string): Promise<DeltasResponse> {
  if (!/^\d+$/.test(sinceRaw)) {
    throw new RangeError("Invalid delta cursor");
  }
  const sinceBig = BigInt(sinceRaw);

  // Fast 1-RTT lock-free watermark probe handles unchanged polls and out-of-bounds cursors
  // without opening a REPEATABLE READ transaction.
  const fastWatermark = await getCommittedWatermark(db);
  const fastCommittedBig = BigInt(fastWatermark.cursor);
  const fastMinValidBig = BigInt(fastWatermark.minValidSeq);
  if (sinceBig < fastMinValidBig || sinceBig > fastCommittedBig) {
    return {
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: fastWatermark.cursor,
      resetRequired: true,
      serverTimeIso: new Date().toISOString(),
    };
  }
  if (sinceBig === fastCommittedBig) {
    return {
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: fastWatermark.cursor,
      resetRequired: false,
      serverTimeIso: new Date().toISOString(),
    };
  }

  return db.withTransaction(
    async (tx) => {
      const watermark = await getCommittedWatermark(tx);
      const committedBig = BigInt(watermark.cursor);
      const minValidBig = BigInt(watermark.minValidSeq);
      const serverTimeIso = new Date().toISOString();

      if (sinceBig < minValidBig || sinceBig > committedBig) {
        return {
          accounts: [],
          calendars: [],
          events: [],
          deletedEventIds: [],
          cursor: watermark.cursor,
          resetRequired: true,
          serverTimeIso,
        };
      }

      if (sinceBig === committedBig) {
        return {
          accounts: [],
          calendars: [],
          events: [],
          deletedEventIds: [],
          cursor: watermark.cursor,
          resetRequired: false,
          serverTimeIso,
        };
      }

      const accountsRes = await tx.query<RawAccountRow>(
        `SELECT ${ACCOUNT_SELECT_COLUMNS}
         FROM accounts
         WHERE change_seq > $1::bigint
         ORDER BY change_seq ASC, id ASC`,
        [sinceRaw],
      );
      const calendarsRes = await tx.query<RawCalendarRow>(
        `SELECT ${CALENDAR_SELECT_COLUMNS}
         FROM calendars
         WHERE change_seq > $1::bigint
         ORDER BY change_seq ASC, id ASC`,
        [sinceRaw],
      );
      const activeEventsRes = await tx.query<RawEventRow>(
        `SELECT ${EVENT_SELECT_COLUMNS}
         FROM events
         WHERE change_seq > $1::bigint
           AND deleted_at IS NULL
           AND status <> 'cancelled'
         ORDER BY change_seq ASC, id ASC`,
        [sinceRaw],
      );
      const deletedEventsRes = await tx.query<{ id: string }>(
        `SELECT id
         FROM events
         WHERE change_seq > $1::bigint
           AND (deleted_at IS NOT NULL OR status = 'cancelled')
         ORDER BY change_seq ASC, id ASC`,
        [sinceRaw],
      );

      return {
        accounts: accountsRes.rows.map(mapAccountRow),
        calendars: calendarsRes.rows.map(mapCalendarRow),
        events: activeEventsRes.rows.map(mapEventRow),
        deletedEventIds: deletedEventsRes.rows.map((r) => r.id),
        cursor: watermark.cursor,
        resetRequired: false,
        serverTimeIso,
      };
    },
    { isolationLevel: "repeatable_read", readOnly: true },
  );
}

export async function bumpMinValidSeq(tx: DbExecutor): Promise<string> {
  const res = await tx.query<{ min_valid_seq: string }>(
    `UPDATE sync_meta
     SET min_valid_seq = nextval('global_change_seq'),
         updated_at = NOW()
     WHERE id = 1
     RETURNING min_valid_seq::text AS min_valid_seq`,
  );
  return res.rows[0]?.min_valid_seq ?? "0";
}

export async function patchAccountSettings(
  db: DbClient,
  accountId: string,
  patch: PatchAccountRequest,
): Promise<{ account: AccountRecord; calendars: SubCalendarRecord[] } | null> {
  return db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);

    const existingRes = await tx.query<RawAccountRow>(
      `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM accounts WHERE id = $1`,
      [accountId],
    );
    if (existingRes.rows.length === 0) {
      return null;
    }

    let accountRow = existingRes.rows[0];
    if (
      patch.shortLabel !== undefined ||
      patch.colorHex !== undefined ||
      patch.enabled !== undefined
    ) {
      const updatedRes = await tx.query<RawAccountRow>(
        `UPDATE accounts
         SET short_label = COALESCE($2, short_label),
             color_hex = COALESCE($3, color_hex),
             enabled = COALESCE($4, enabled),
             change_seq = nextval('global_change_seq'),
             updated_at = NOW()
         WHERE id = $1
         RETURNING ${ACCOUNT_SELECT_COLUMNS}`,
        [
          accountId,
          patch.shortLabel ?? null,
          patch.colorHex ?? null,
          patch.enabled === undefined ? null : patch.enabled,
        ],
      );
      accountRow = updatedRes.rows[0];
    }

    if (patch.calendars && patch.calendars.length > 0) {
      for (const calPatch of patch.calendars) {
        if (calPatch.visible === undefined && calPatch.muted === undefined) {
          continue;
        }
        await tx.query(
          `UPDATE calendars
           SET visible = COALESCE($3, visible),
               muted = COALESCE($4, muted),
               change_seq = nextval('global_change_seq'),
               updated_at = NOW()
           WHERE id = $1 AND account_id = $2`,
          [
            calPatch.id,
            accountId,
            calPatch.visible === undefined ? null : calPatch.visible,
            calPatch.muted === undefined ? null : calPatch.muted,
          ],
        );
      }
    }

    const calendarsRes = await tx.query<RawCalendarRow>(
      `SELECT ${CALENDAR_SELECT_COLUMNS}
       FROM calendars
       WHERE account_id = $1
       ORDER BY is_primary DESC, summary ASC, id ASC`,
      [accountId],
    );

    return {
      account: mapAccountRow(accountRow),
      calendars: calendarsRes.rows.map(mapCalendarRow),
    };
  });
}

export async function deleteAccountAndInvalidateClients(
  db: DbClient,
  accountId: string,
): Promise<boolean> {
  return db.withTransaction(async (tx) => {
    await acquireGlobalSeqLock(tx);
    const delRes = await tx.query<{ id: string }>(
      `DELETE FROM accounts WHERE id = $1 RETURNING id`,
      [accountId],
    );
    if (delRes.rows.length === 0) {
      return false;
    }
    await bumpMinValidSeq(tx);
    return true;
  });
}

import test from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT_COLOR_PALETTE } from "../src/types/calendar";
import { acquireGlobalSeqLock, createDbClient, type DbClient } from "../src/server/db/client";
import { runMigrations } from "../src/server/db/migrations";
import {
  deleteAccountAndInvalidateClients,
  getBootstrapState,
  getDeltasState,
  patchAccountSettings,
} from "../src/server/db/queries";
import {
  getValidGoogleAccessToken,
  MissingRefreshTokenError,
  upsertConnectedGoogleAccount,
} from "../src/server/google/oauth";
import { syncAccount, upsertNormalizedGoogleEvent } from "../src/server/sync/engine";
import { decryptRefreshToken, generateEnvelopeKeyBase64 } from "../src/server/vault/crypto";
import { updateCalendarEvent } from "../src/server/writeback";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function toUrl(input: string | URL | Request): URL {
  if (typeof input === "string") return new URL(input);
  if (input instanceof URL) return input;
  return new URL(input.url);
}

test("real PGlite migrations, bootstrap/deltas cursor monotonicity, 64-bit seq round-trip, tombstones, and account reset", async () => {
  const db = await createDbClient({ ephemeral: true });
  const envelopeKey = generateEnvelopeKeyBase64();

  try {
    const { account: acct1 } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-personal",
      email: "personal@gmail.com",
      displayName: "Alex Personal",
      refreshToken: "refresh-token-1",
      envelopeKey,
    });
    const { account: acct2 } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-work",
      email: "alex@acme.example",
      displayName: "Alex Work",
      refreshToken: "refresh-token-2",
      envelopeKey,
    });

    assert.equal(acct1.colorHex, ACCOUNT_COLOR_PALETTE[0]);
    assert.equal(acct2.colorHex, ACCOUNT_COLOR_PALETTE[1]);
    assert.notEqual(acct1.colorHex, acct2.colorHex);

    // Verify 64-bit integer beyond Number.MAX_SAFE_INTEGER round-trips as exact decimal string.
    const bigSeq = "9007199254740993";
    await db.query(`SELECT setval('global_change_seq', $1::bigint, false)`, [bigSeq]);
    const patched = await patchAccountSettings(db, acct1.id, { shortLabel: "Personal!" });
    assert.equal(patched?.account.changeSeq, bigSeq);

    const bootstrap = await getBootstrapState(db);
    assert.equal(bootstrap.cursor, bigSeq);
    assert.equal(bootstrap.accounts.find((a) => a.id === acct1.id)?.changeSeq, bigSeq);

    // Poll deltas from bigSeq - 1 returns the exact account update.
    const d1 = await getDeltasState(db, "9007199254740992");
    assert.equal(d1.resetRequired, false);
    assert.equal(d1.cursor, bigSeq);
    assert.equal(d1.accounts.length, 1);
    assert.equal(d1.accounts[0].shortLabel, "Personal!");

    // Future cursor forces clean resetRequired: true.
    const dFuture = await getDeltasState(db, "99999999999999999");
    assert.equal(dFuture.resetRequired, true);

    // Deleting an account advances min_valid_seq so older cursors get resetRequired: true.
    const deleted = await deleteAccountAndInvalidateClients(db, acct2.id);
    assert.equal(deleted, true);

    const dAfterDelete = await getDeltasState(db, bigSeq);
    assert.equal(dAfterDelete.resetRequired, true);
    assert.equal(dAfterDelete.accounts.length, 0);

    const bootstrapAfterDelete = await getBootstrapState(db);
    assert.equal(bootstrapAfterDelete.accounts.length, 1);
  } finally {
    await db.close();
  }
});

test("refresh token preservation on reconnect and CAS guard against stale concurrent refresh rotation", async () => {
  const db = await createDbClient({ ephemeral: true });
  const envelopeKey = generateEnvelopeKeyBase64();

  try {
    // Initial connect without refresh token must fail cleanly without creating a broken account.
    await assert.rejects(
      () =>
        upsertConnectedGoogleAccount(db, {
          googleSub: "sub-missing",
          email: "missing@gmail.com",
          displayName: "Missing Token",
          refreshToken: null,
          envelopeKey,
        }),
      MissingRefreshTokenError,
    );

    const { account } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-cas",
      email: "cas@gmail.com",
      displayName: "CAS User",
      refreshToken: "rt-initial",
      envelopeKey,
    });

    // Reconnect omitting refresh_token preserves existing encrypted refresh token and bumps token_version.
    await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-cas",
      email: "cas@gmail.com",
      displayName: "CAS User Renamed",
      refreshToken: null,
      envelopeKey,
    });

    const credAfterOmit = await db.query<{
      encrypted_refresh_token: string;
      token_version: string;
    }>(
      `SELECT encrypted_refresh_token, token_version::text AS token_version
       FROM account_credentials WHERE account_id = $1`,
      [account.id],
    );
    assert.equal(
      decryptRefreshToken(credAfterOmit.rows[0].encrypted_refresh_token, envelopeKey, "sub-cas"),
      "rt-initial",
    );
    assert.equal(credAfterOmit.rows[0].token_version, "2");

    // Simulate concurrent reconnect arriving while refresh request is in flight.
    let releaseRefresh!: () => void;
    const refreshPaused = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let fetchEntered!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchEntered = resolve;
    });

    const refreshPromise = getValidGoogleAccessToken(db, account.id, {
      forceRefresh: true,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async () => {
        fetchEntered();
        await refreshPaused;
        return jsonResponse({
          access_token: "at-from-old-refresh",
          expires_in: 3600,
          refresh_token: "rt-stale-rotated",
        });
      },
    });

    await fetchStarted;

    // Concurrent reconnect writes newer refresh token (token_version -> 3).
    await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-cas",
      email: "cas@gmail.com",
      displayName: "CAS User Renamed",
      refreshToken: "rt-newest-reconnect",
      envelopeKey,
    });

    releaseRefresh();
    await refreshPromise;

    const finalCred = await db.query<{
      encrypted_refresh_token: string;
      token_version: string;
    }>(
      `SELECT encrypted_refresh_token, token_version::text AS token_version
       FROM account_credentials WHERE account_id = $1`,
      [account.id],
    );
    assert.equal(
      decryptRefreshToken(finalCred.rows[0].encrypted_refresh_token, envelopeKey, "sub-cas"),
      "rt-newest-reconnect",
    );
    assert.equal(finalCred.rows[0].token_version, "3");
  } finally {
    await db.close();
  }
});

test("incremental pagination across empty pages, 410 GONE recovery, aborted page safety, rate limits, access downgrade, and write-back conflict resolution", async () => {
  const db = await createDbClient({ ephemeral: true });
  const envelopeKey = generateEnvelopeKeyBase64();
  const baseNow = new Date("2026-12-11T18:00:00.000Z");

  try {
    const { account } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-sync",
      email: "sync@gmail.com",
      displayName: "Sync User",
      refreshToken: "rt-sync",
      accessToken: "at-valid",
      expiresInSeconds: 3600,
      envelopeKey,
    });

    // 1. Initial sync with empty intermediate page -> commits events + nextSyncToken.
    const initialSync = await syncAccount(db, account.id, {
      now: baseNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          assert.equal(url.searchParams.get("showHidden"), "true");
          return jsonResponse({
            items: [
              { id: "primary", summary: "Main", primary: true, accessRole: "owner", timeZone: "America/Los_Angeles" },
            ],
          });
        }
        const pageToken = url.searchParams.get("pageToken");
        if (!pageToken) {
          return jsonResponse({ items: [], nextPageToken: "page-2" });
        }
        return jsonResponse({
          items: [
            {
              id: "evt-1",
              iCalUID: "uid-1",
              status: "confirmed",
              summary: "Standup",
              start: { dateTime: "2026-12-12T17:00:00Z" },
              end: { dateTime: "2026-12-12T17:30:00Z" },
              hangoutLink: "https://meet.google.com/abc-defg-hij",
            },
            {
              id: "evt-2",
              iCalUID: "uid-2",
              status: "confirmed",
              summary: "Design Review",
              start: { dateTime: "2026-12-13T18:00:00Z" },
              end: { dateTime: "2026-12-13T19:00:00Z" },
            },
          ],
          nextSyncToken: "st-1",
        });
      },
    });
    assert.equal(initialSync.status, "synced");
    const b1 = await getBootstrapState(db);
    assert.equal(b1.events.length, 2);

    // Add an older historical event outside recovery window (-200d) to verify 410 sweep keeps it.
    await db.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      await tx.query(
        `INSERT INTO events (
           id, account_id, sub_calendar_id, google_event_id, ical_uid, status, title,
           start_iso, end_iso, is_all_day, window_start_at, window_end_at, change_seq
         ) VALUES (
           'hist-evt', $1, $2, 'evt-historical', 'uid-hist', 'confirmed', 'Old History',
           '2026-01-10T10:00:00Z', '2026-01-10T11:00:00Z', false,
           '2026-01-10T10:00:00Z', '2026-01-10T11:00:00Z', nextval('global_change_seq')
         )`,
        [account.id, b1.calendars[0].id],
      );
    });

    // 2. Rate limit (403 rateLimitExceeded) and reasonless 403 both preserve calendars, events, sync_token, and min_valid_seq.
    for (const errBody of [
      { error: { code: 403, message: "Rate Limit Exceeded", errors: [{ reason: "rateLimitExceeded" }] } },
      { error: { code: 403, message: "Forbidden by upstream proxy" } },
    ]) {
      const rateLimitedSync = await syncAccount(db, account.id, {
        now: baseNow,
        envelopeKey,
        clientId: "cid",
        clientSecret: "csec",
        fetchFn: async (input) => {
          const url = toUrl(input);
          if (url.pathname.endsWith("/calendarList")) {
            return jsonResponse({
              items: [{ id: "primary", summary: "Main", primary: true, accessRole: "owner", timeZone: "America/Los_Angeles" }],
            });
          }
          return jsonResponse(errBody, 403);
        },
      });
      assert.equal(rateLimitedSync.status, "partial_error");
      assert.equal((await getBootstrapState(db)).events.length, 3);
      assert.equal((await getDeltasState(db, b1.cursor)).resetRequired, false);
    }

    // 2b. Truncated 200 JSON body on calendarList must not wipe calendars or reset clients.
    const truncatedCalList = await syncAccount(db, account.id, {
      now: baseNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async () => new Response('{"items":[{"id":"primary"', { status: 200 }),
    });
    assert.equal(truncatedCalList.status, "partial_error");
    assert.equal((await getBootstrapState(db)).calendars.length, 1);
    assert.equal((await getBootstrapState(db)).events.length, 3);
    assert.equal((await getDeltasState(db, b1.cursor)).resetRequired, false);

    // 2c. 410 recovery missing nextSyncToken must not sweep unseen active events.
    const missingSyncTokenRecovery = await syncAccount(db, account.id, {
      now: baseNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          return jsonResponse({
            items: [{ id: "primary", summary: "Main", primary: true, accessRole: "owner", timeZone: "America/Los_Angeles" }],
          });
        }
        if (url.searchParams.get("syncToken") === "st-1") {
          return jsonResponse({ error: { code: 410, message: "Sync token expired" } }, 410);
        }
        return jsonResponse({ items: [] }); // No nextSyncToken!
      },
    });
    assert.equal(missingSyncTokenRecovery.status, "partial_error");
    assert.equal((await getBootstrapState(db)).events.length, 3);

    // 3. Interrupted 410 GONE recovery: page 2 fails -> must not sweep evt-2 or overwrite st-1.
    const abortedRecovery = await syncAccount(db, account.id, {
      now: baseNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          return jsonResponse({
            items: [{ id: "primary", summary: "Main", primary: true, accessRole: "owner", timeZone: "America/Los_Angeles" }],
          });
        }
        if (url.searchParams.get("syncToken") === "st-1") {
          return jsonResponse({ error: { code: 410, message: "Sync token expired" } }, 410);
        }
        if (!url.searchParams.get("pageToken")) {
          return jsonResponse({
            items: [
              {
                id: "evt-1",
                status: "confirmed",
                summary: "Standup",
                start: { dateTime: "2026-12-12T17:00:00Z" },
                end: { dateTime: "2026-12-12T17:30:00Z" },
              },
            ],
            nextPageToken: "p2",
          });
        }
        return jsonResponse({ error: { code: 500, message: "Backend error" } }, 500);
      },
    });
    assert.equal(abortedRecovery.status, "partial_error");
    assert.equal((await getBootstrapState(db)).events.length, 3);
    const cursorAfterAbort = await db.query<{ sync_token: string }>(
      `SELECT sync_token FROM sync_cursors WHERE sub_calendar_id = $1`,
      [b1.calendars[0].id],
    );
    assert.equal(cursorAfterAbort.rows[0].sync_token, "st-1");

    // 4a. Unresolved conflict when both events.get retries fail must return partial_error and preserve last_synced_at + prior sync_token.
    const syncedAtBeforeConflict = (await getBootstrapState(db)).accounts[0].lastSyncedAt;
    let simulatedConflictWriteDone = false;
    const unresolvedConflictSync = await syncAccount(db, account.id, {
      now: new Date(baseNow.getTime() + 60_000),
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          return jsonResponse({
            items: [{ id: "primary", summary: "Main", primary: true, accessRole: "owner", timeZone: "America/Los_Angeles" }],
          });
        }
        if (url.pathname.endsWith("/events/evt-1")) {
          return jsonResponse({ error: { code: 500, message: "Transient refetch failure" } }, 500);
        }
        if (!simulatedConflictWriteDone) {
          simulatedConflictWriteDone = true;
          await db.withTransaction(async (tx) => {
            await acquireGlobalSeqLock(tx);
            await tx.query(
              `UPDATE events SET title = 'Local Edit Pending', change_seq = nextval('global_change_seq')
               WHERE google_event_id = 'evt-1'`,
            );
          });
        }
        return jsonResponse({
          items: [
            {
              id: "evt-1",
              status: "confirmed",
              summary: "Stale Incremental",
              start: { dateTime: "2026-12-12T17:00:00Z" },
              end: { dateTime: "2026-12-12T17:30:00Z" },
            },
          ],
          nextSyncToken: "st-should-not-advance",
        });
      },
    });
    assert.equal(unresolvedConflictSync.status, "partial_error");
    assert.equal(
      (await getBootstrapState(db)).accounts[0].lastSyncedAt,
      syncedAtBeforeConflict,
    );
    assert.equal(
      (await db.query<{ sync_token: string }>(`SELECT sync_token FROM sync_cursors WHERE sub_calendar_id = $1`, [b1.calendars[0].id])).rows[0].sync_token,
      "st-1",
    );

    // 4. Full 410 GONE recovery + write-back conflict resolution:
    // While page 1 returns evt-1 at 09:00, a local write-back moves evt-1 to 10:00,
    // and organizer later moves evt-1 to 11:00 on Google. Conflict check must fetch 11:00 and settle.
    const pre410Cursor = (await getBootstrapState(db)).cursor;
    let simulatedWriteBackDone = false;

    const fullRecovery = await syncAccount(db, account.id, {
      now: baseNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          return jsonResponse({
            items: [{ id: "primary", summary: "Main", primary: true, accessRole: "owner", timeZone: "America/Los_Angeles" }],
          });
        }
        if (url.searchParams.get("syncToken") === "st-1") {
          return jsonResponse({ error: { code: 410, message: "Sync token expired" } }, 410);
        }
        if (url.pathname.endsWith("/events/evt-1")) {
          // Organizer's newer 11:00 state.
          return jsonResponse({
            id: "evt-1",
            status: "confirmed",
            summary: "Standup Moved by Organizer",
            start: { dateTime: "2026-12-12T19:00:00Z" },
            end: { dateTime: "2026-12-12T19:30:00Z" },
          });
        }
        if (!simulatedWriteBackDone) {
          simulatedWriteBackDone = true;
          await db.withTransaction(async (tx) => {
            await acquireGlobalSeqLock(tx);
            await tx.query(
              `UPDATE events
               SET title = 'Standup Local Writeback',
                   start_iso = '2026-12-12T18:00:00.000Z',
                   end_iso = '2026-12-12T18:30:00.000Z',
                   change_seq = nextval('global_change_seq')
               WHERE google_event_id = 'evt-1'`,
            );
          });
        }
        // evt-2 is omitted from full recovery -> must be tombstoned.
        // evt-historical is outside recovery window -> must survive.
        return jsonResponse({
          items: [
            {
              id: "evt-1",
              status: "confirmed",
              summary: "Standup Stale Page",
              start: { dateTime: "2026-12-12T17:00:00Z" },
              end: { dateTime: "2026-12-12T17:30:00Z" },
            },
          ],
          nextSyncToken: "st-2",
        });
      },
    });
    assert.equal(fullRecovery.status, "synced");

    const bAfter410 = await getBootstrapState(db);
    const titles = bAfter410.events.map((e) => e.title).sort();
    assert.deepEqual(titles, ["Old History", "Standup Moved by Organizer"]);

    const dAfter410 = await getDeltasState(db, pre410Cursor);
    assert.equal(dAfter410.resetRequired, false);
    assert.equal(dAfter410.deletedEventIds.length, 1);
    assert.ok(!dAfter410.events.some((e) => dAfter410.deletedEventIds.includes(e.id)));

    // 5. Downgrade accessRole writer -> reader -> freeBusyReader invalidates private events & resets clients.
    const cursorBeforeWriterDowngrade = bAfter410.cursor;
    await syncAccount(db, account.id, {
      now: baseNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          return jsonResponse({
            items: [
              { id: "primary", summary: "Main", primary: true, accessRole: "reader", timeZone: "America/Los_Angeles" },
            ],
          });
        }
        return jsonResponse({
          items: [
            {
              id: "evt-1",
              status: "confirmed",
              summary: "Reader Visible Event",
              start: { dateTime: "2026-12-12T19:00:00Z" },
              end: { dateTime: "2026-12-12T19:30:00Z" },
            },
          ],
          nextSyncToken: "st-2b",
        });
      },
    });
    assert.equal((await getDeltasState(db, cursorBeforeWriterDowngrade)).resetRequired, true);
    assert.deepEqual(
      (await getBootstrapState(db)).events.map((e) => e.title),
      ["Reader Visible Event"],
    );

    const cursorBeforeDowngrade = (await getBootstrapState(db)).cursor;
    await syncAccount(db, account.id, {
      now: baseNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          return jsonResponse({
            items: [
              { id: "primary", summary: "Main", primary: true, accessRole: "freeBusyReader", timeZone: "America/Los_Angeles" },
            ],
          });
        }
        return jsonResponse({
          items: [
            {
              id: "evt-busy",
              status: "confirmed",
              summary: "Busy",
              start: { dateTime: "2026-12-12T19:00:00Z" },
              end: { dateTime: "2026-12-12T19:30:00Z" },
            },
          ],
          nextSyncToken: "st-3",
        });
      },
    });
    const dAfterDowngrade = await getDeltasState(db, cursorBeforeDowngrade);
    assert.equal(dAfterDowngrade.resetRequired, true);
    const bAfterDowngrade = await getBootstrapState(db);
    assert.deepEqual(
      bAfterDowngrade.events.map((e) => e.title),
      ["Busy"],
    );

    // 6. Rolling 365-day horizon extension fetches newly entering future event on incremental sync.
    const laterNow = new Date(baseNow.getTime() + 4 * 24 * 60 * 60 * 1000);
    await syncAccount(db, account.id, {
      now: laterNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          return jsonResponse({
            items: [
              { id: "primary", summary: "Main", primary: true, accessRole: "owner", timeZone: "America/Los_Angeles" },
            ],
          });
        }
        if (url.searchParams.has("syncToken")) {
          return jsonResponse({ items: [], nextSyncToken: "st-4" });
        }
        // Bounded horizon extension query (timeMin / timeMax without syncToken).
        return jsonResponse({
          items: [
            {
              id: "evt-horizon",
              status: "confirmed",
              summary: "Year-Ahead Offsite",
              start: { dateTime: "2027-12-13T17:00:00Z" },
              end: { dateTime: "2027-12-13T18:00:00Z" },
            },
          ],
        });
      },
    });
    const bAfterHorizon = await getBootstrapState(db);
    assert.ok(bAfterHorizon.events.some((e) => e.title === "Year-Ahead Offsite"));

    // 7. Confirmed calendar removal (missing from showHidden=true list) removes calendar & resets clients.
    const cursorBeforeCalDelete = bAfterHorizon.cursor;
    await syncAccount(db, account.id, {
      now: laterNow,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: async (input) => {
        const url = toUrl(input);
        if (url.pathname.endsWith("/calendarList")) {
          return jsonResponse({ items: [] });
        }
        throw new Error(`Unexpected calendar fetch ${url.toString()}`);
      },
    });
    const dAfterCalDelete = await getDeltasState(db, cursorBeforeCalDelete);
    assert.equal(dAfterCalDelete.resetRequired, true);
    assert.equal((await getBootstrapState(db)).calendars.length, 0);
  } finally {
    await db.close();
  }
});

test("multi-connection real PostgreSQL writer lock + REPEATABLE READ snapshot parity (runs when DAVECAL_TEST_DATABASE_URL is set)", async (t) => {
  const testDbUrl = process.env.DAVECAL_TEST_DATABASE_URL?.trim();
  if (!testDbUrl) {
    t.skip("Set DAVECAL_TEST_DATABASE_URL to run independent multi-connection PostgreSQL contention check");
    return;
  }

  const writerA: DbClient = await createDbClient({ databaseUrl: testDbUrl });
  const writerB: DbClient = await createDbClient({ databaseUrl: testDbUrl });
  const reader: DbClient = await createDbClient({ databaseUrl: testDbUrl });

  try {
    const startCursor = (await getBootstrapState(reader)).cursor;
    let lockAcquiredInA!: () => void;
    const aLocked = new Promise<void>((r) => {
      lockAcquiredInA = r;
    });
    let releaseA!: () => void;
    const aCanCommit = new Promise<void>((r) => {
      releaseA = r;
    });

    const txA = writerA.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      lockAcquiredInA();
      await tx.query(
        `INSERT INTO accounts (id, google_sub, email, display_name, short_label, color_hex, change_seq)
         VALUES ('pg-a', 'sub-pg-a', 'a@pg.test', 'A', 'A', '#2563EB', nextval('global_change_seq'))
         ON CONFLICT (id) DO UPDATE SET short_label = 'A', change_seq = nextval('global_change_seq')`,
      );
      await aCanCommit;
    });

    await aLocked;

    const txB = writerB.withTransaction(async (tx) => {
      await acquireGlobalSeqLock(tx);
      await tx.query(
        `INSERT INTO accounts (id, google_sub, email, display_name, short_label, color_hex, change_seq)
         VALUES ('pg-b', 'sub-pg-b', 'b@pg.test', 'B', 'B', '#059669', nextval('global_change_seq'))
         ON CONFLICT (id) DO UPDATE SET short_label = 'B', change_seq = nextval('global_change_seq')`,
      );
    });

    // While A holds global lock and hasn't committed, reader sees neither A nor B (no skipped seq).
    const midDeltas = await getDeltasState(reader, startCursor);
    assert.equal(midDeltas.accounts.length, 0);

    releaseA();
    await Promise.all([txA, txB]);

    const finalDeltas = await getDeltasState(reader, midDeltas.cursor);
    assert.equal(finalDeltas.accounts.length, 2);
  } finally {
    await Promise.all([writerA.close(), writerB.close(), reader.close()]);
  }
});

test("Migration v2 prunes >9600h recurring rows (active and tombstoned), preserves standalone distant events, and bumps min_valid_seq", async () => {
  const db = await createDbClient({ ephemeral: true });
  const envelopeKey = generateEnvelopeKeyBase64();

  try {
    const { account } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-mig-v2",
      email: "owner@mig.test",
      displayName: "Migration Owner",
      refreshToken: "rt-mig",
      envelopeKey,
    });
    await db.query(
      `INSERT INTO calendars (id, account_id, google_calendar_id, summary, is_primary, access_role, visible, muted, time_zone, change_seq)
       VALUES ('cal-mig', $1, 'owner@mig.test', 'Primary', true, 'owner', true, false, 'UTC', nextval('global_change_seq'))`,
      [account.id],
    );

    const nowMs = Date.now();
    const inHorizonStart = new Date(nowMs + 30 * 86_400_000).toISOString();
    const inHorizonEnd = new Date(nowMs + 30 * 86_400_000 + 3600_000).toISOString();
    const distantStart = new Date(nowMs + 500 * 86_400_000).toISOString();
    const distantEnd = new Date(nowMs + 500 * 86_400_000 + 3600_000).toISOString();
    const distantTombStart = new Date(nowMs + 600 * 86_400_000).toISOString();
    const distantTombEnd = new Date(nowMs + 600 * 86_400_000 + 3600_000).toISOString();

    await db.withTransaction(async (tx) => {
      await upsertNormalizedGoogleEvent(tx, {
        accountId: account.id,
        accountEmail: account.email,
        subCalendarId: "cal-mig",
        calendarTimeZone: "UTC",
        item: {
          id: "rec-in-horizon",
          status: "confirmed",
          summary: "Near Recurring",
          recurringEventId: "series-1",
          start: { dateTime: inHorizonStart },
          end: { dateTime: inHorizonEnd },
        },
      });
      await upsertNormalizedGoogleEvent(tx, {
        accountId: account.id,
        accountEmail: account.email,
        subCalendarId: "cal-mig",
        calendarTimeZone: "UTC",
        item: {
          id: "rec-distant-active",
          status: "confirmed",
          summary: "Distant Recurring",
          recurringEventId: "series-1",
          start: { dateTime: distantStart },
          end: { dateTime: distantEnd },
        },
      });
      await upsertNormalizedGoogleEvent(tx, {
        accountId: account.id,
        accountEmail: account.email,
        subCalendarId: "cal-mig",
        calendarTimeZone: "UTC",
        item: {
          id: "standalone-distant",
          status: "confirmed",
          summary: "Distant Standalone Anniversary",
          start: { dateTime: distantStart },
          end: { dateTime: distantEnd },
        },
      });
    });

    const preMigrationCursor = (await getBootstrapState(db)).cursor;

    // Simulate re-running Migration v2 on pre-existing distant recurring rows.
    await db.query(`DELETE FROM schema_migrations WHERE version = 2`);
    await runMigrations(db);

    const afterActivePrune = await getBootstrapState(db);
    assert.deepEqual(
      afterActivePrune.events.map((e) => e.googleEventId).sort(),
      ["rec-in-horizon", "standalone-distant"],
    );
    const staleDeltasAfterActivePrune = await getDeltasState(db, preMigrationCursor);
    assert.equal(staleDeltasAfterActivePrune.resetRequired, true);

    // Also verify tombstone-only distant recurring rows still bump min_valid_seq on v2 prune.
    await db.query(
      `INSERT INTO events (
         id, account_id, sub_calendar_id, google_event_id, status, title,
         start_iso, end_iso, is_all_day, window_start_at, window_end_at,
         recurring_event_id, deleted_at, change_seq
       )
       VALUES (
         'ev-distant-tomb', $1, 'cal-mig', 'rec-distant-tomb', 'cancelled', 'Cancelled Distant',
         $2::text, $3::text, false, $2::timestamptz, $3::timestamptz,
         'series-2', NOW(), nextval('global_change_seq')
       )`,
      [account.id, distantTombStart, distantTombEnd],
    );
    const cursorWithTomb = (await getBootstrapState(db)).cursor;
    await db.query(`DELETE FROM schema_migrations WHERE version = 2`);
    await runMigrations(db);

    const staleDeltasAfterTombPrune = await getDeltasState(db, cursorWithTomb);
    assert.equal(
      staleDeltasAfterTombPrune.resetRequired,
      true,
      "pruning tombstoned distant recurring rows must still advance min_valid_seq",
    );
  } finally {
    await db.close();
  }
});

test("syncAccount caps +400d recurring expansions, tombstones occurrences moved beyond +400d, avoids idle change_seq churn, and redacts private reader mirrors", async () => {
  const db = await createDbClient({ ephemeral: true });
  const envelopeKey = generateEnvelopeKeyBase64();
  const now = new Date("2026-12-18T18:00:00.000Z");

  try {
    const { account: ownerAcc } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-owner-cap",
      email: "owner@cap.test",
      displayName: "Owner",
      refreshToken: "rt-owner",
      accessToken: "at-owner",
      expiresInSeconds: 3600,
      envelopeKey,
    });
    const { account: readerAcc } = await upsertConnectedGoogleAccount(db, {
      googleSub: "sub-reader-cap",
      email: "reader@cap.test",
      displayName: "Reader",
      refreshToken: "rt-reader",
      accessToken: "at-reader",
      expiresInSeconds: 3600,
      envelopeKey,
    });

    const nearStart = "2026-12-28T18:00:00.000Z";
    const nearEnd = "2026-12-28T19:00:00.000Z";
    const beyondStart = "2028-06-01T18:00:00.000Z";
    const beyondEnd = "2028-06-01T19:00:00.000Z";

    let syncPhase: "initial" | "noop" | "moved-beyond" = "initial";
    const syncFetch = (async (input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname.endsWith("/calendarList")) {
        return jsonResponse({
          items: [
            {
              id: "shared-cal@group.calendar.google.com",
              summary: "Shared Team",
              primary: true,
              accessRole: "owner",
              selected: true,
              timeZone: "UTC",
            },
          ],
        });
      }
      if (syncPhase === "initial") {
        return jsonResponse({
          items: [
            // Duplicate item.id in same batch: second copy must win cleanly without PG duplicate-row conflict
            {
              id: "dup-ev",
              status: "confirmed",
              summary: "Draft Title",
              start: { dateTime: nearStart },
              end: { dateTime: nearEnd },
            },
            {
              id: "dup-ev",
              status: "confirmed",
              summary: "Final Deduped Title",
              start: { dateTime: nearStart },
              end: { dateTime: nearEnd },
            },
            {
              id: "rec-near",
              status: "confirmed",
              summary: "Weekly Sync",
              recurringEventId: "weekly-master",
              start: { dateTime: nearStart },
              end: { dateTime: nearEnd },
            },
            {
              id: "rec-beyond",
              status: "confirmed",
              summary: "Weekly Sync 2028",
              recurringEventId: "weekly-master",
              start: { dateTime: beyondStart },
              end: { dateTime: beyondEnd },
            },
            {
              id: "standalone-beyond",
              status: "confirmed",
              summary: "2028 Olympics Trip",
              start: { dateTime: beyondStart },
              end: { dateTime: beyondEnd },
            },
          ],
          nextSyncToken: "tok-1",
        });
      }
      if (syncPhase === "noop") {
        return jsonResponse({ items: [], nextSyncToken: "tok-1" });
      }
      return jsonResponse({
        items: [
          {
            id: "rec-near",
            status: "confirmed",
            summary: "Weekly Sync Moved to 2028",
            recurringEventId: "weekly-master",
            start: { dateTime: beyondStart },
            end: { dateTime: beyondEnd },
          },
        ],
        nextSyncToken: "tok-2",
      });
    }) as typeof fetch;

    await syncAccount(db, ownerAcc.id, {
      now,
      fetchFn: syncFetch,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
    });

    const afterInitial = await getBootstrapState(db);
    assert.deepEqual(
      afterInitial.events.map((e) => e.googleEventId).sort(),
      ["dup-ev", "rec-near", "standalone-beyond"],
    );
    assert.equal(
      afterInitial.events.find((e) => e.googleEventId === "dup-ev")?.title,
      "Final Deduped Title",
    );

    // Follow-up 0-change incremental sync must not bump global cursor, account changeSeq, or calendar changeSeq.
    syncPhase = "noop";
    await syncAccount(db, ownerAcc.id, {
      now: new Date("2026-12-18T18:03:00.000Z"),
      fetchFn: syncFetch,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
    });
    const afterNoop = await getBootstrapState(db);
    assert.equal(afterNoop.cursor, afterInitial.cursor);
    const noopDeltas = await getDeltasState(db, afterInitial.cursor);
    assert.equal(noopDeltas.accounts.length, 0);
    assert.equal(noopDeltas.calendars.length, 0);
    assert.equal(noopDeltas.events.length, 0);

    // Moving an active recurring occurrence beyond +400d in incremental sync tombstones it cleanly.
    const recNearRecord = afterInitial.events.find((e) => e.googleEventId === "rec-near")!;
    syncPhase = "moved-beyond";
    await syncAccount(db, ownerAcc.id, {
      now: new Date("2026-12-18T18:06:00.000Z"),
      fetchFn: syncFetch,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
    });
    const movedDeltas = await getDeltasState(db, afterNoop.cursor);
    assert.ok(
      movedDeltas.deletedEventIds.includes(recNearRecord.id),
      "rescheduled >400d recurring occurrence must emit a tombstone",
    );

    // Verify private event write-back mirroring redacts details on `reader` mirrors of the same Google Calendar.
    const ownerCalId = afterInitial.calendars[0].id;
    await db.query(
      `INSERT INTO calendars (id, account_id, google_calendar_id, summary, is_primary, access_role, visible, muted, time_zone, change_seq)
       VALUES ('cal-reader-mirror', $1, 'shared-cal@group.calendar.google.com', 'Shared Team', false, 'reader', true, false, 'UTC', nextval('global_change_seq'))`,
      [readerAcc.id],
    );
    const ownerPrivate = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: ownerAcc.id,
        accountEmail: ownerAcc.email,
        subCalendarId: ownerCalId,
        calendarTimeZone: "UTC",
        item: {
          id: "g-priv-1",
          status: "confirmed",
          summary: "Private Doctor Visit",
          description: "Private chart link",
          location: "Suite 400",
          hangoutLink: "https://meet.google.com/abc-defg-hij",
          etag: '"etag-priv-1"',
          start: { dateTime: nearStart },
          end: { dateTime: nearEnd },
          attendees: [{ email: "owner@cap.test", self: true, responseStatus: "accepted" }],
        },
      }),
    );
    const readerMirror = await db.withTransaction((tx) =>
      upsertNormalizedGoogleEvent(tx, {
        accountId: readerAcc.id,
        accountEmail: readerAcc.email,
        subCalendarId: "cal-reader-mirror",
        calendarTimeZone: "UTC",
        item: {
          id: "g-priv-1",
          status: "confirmed",
          summary: "(No title)",
          etag: '"etag-priv-1"',
          start: { dateTime: nearStart },
          end: { dateTime: nearEnd },
        },
      }),
    );

    const writeFetch: typeof fetch = async () =>
      jsonResponse({
        id: "g-priv-1",
        status: "confirmed",
        visibility: "private",
        summary: "Private Specialist Visit",
        description: "Private chart link",
        location: "Suite 500",
        hangoutLink: "https://meet.google.com/abc-defg-hij",
        etag: '"etag-priv-2"',
        start: { dateTime: nearStart },
        end: { dateTime: nearEnd },
        attendees: [{ email: "owner@cap.test", self: true, responseStatus: "accepted" }],
      });

    await updateCalendarEvent(
      db,
      ownerPrivate.id,
      { title: "Private Specialist Visit", location: "Suite 500" },
      {
        expectedEtag: ownerPrivate.etag,
        envelopeKey,
        clientId: "cid",
        clientSecret: "csec",
        fetchFn: writeFetch,
      },
    );

    const postWriteBoot = await getBootstrapState(db);
    const updatedReaderCopy = postWriteBoot.events.find((e) => e.id === readerMirror.id)!;
    assert.equal(updatedReaderCopy.title, "(No title)");
    assert.equal(updatedReaderCopy.description, null);
    assert.equal(updatedReaderCopy.location, null);
    assert.equal(updatedReaderCopy.conferenceUrl, null);
    assert.equal(updatedReaderCopy.attendees.length, 0);

    // 403/404 calendar revocation during sync marks access_role='none' so later edits never mirror back into it.
    const readerRevokeFetch = (async (input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname.endsWith("/calendarList")) {
        return jsonResponse({
          items: [
            {
              id: "shared-cal@group.calendar.google.com",
              summary: "Shared Team",
              primary: false,
              accessRole: "writer",
              selected: true,
              timeZone: "UTC",
            },
          ],
        });
      }
      return jsonResponse(
        { error: { message: "Forbidden", errors: [{ reason: "forbidden" }] } },
        403,
      );
    }) as typeof fetch;

    await syncAccount(db, readerAcc.id, {
      now: new Date("2026-12-18T18:10:00.000Z"),
      fetchFn: readerRevokeFetch,
      envelopeKey,
      clientId: "cid",
      clientSecret: "csec",
    });

    await updateCalendarEvent(
      db,
      ownerPrivate.id,
      { location: "Suite 600" },
      {
        envelopeKey,
        clientId: "cid",
        clientSecret: "csec",
        fetchFn: writeFetch,
      },
    );
    const afterRevokedMirrorEdit = await getBootstrapState(db);
    assert.equal(
      afterRevokedMirrorEdit.events.some((e) => e.accountId === readerAcc.id),
      false,
      "revoked mirror calendar must stay empty on subsequent owner write-back",
    );

    // If source calendar loses write permission while a Google PATCH is in flight, local save rejects safely (403).
    const downgradeMidWriteFetch: typeof fetch = async () => {
      await db.query(
        `UPDATE calendars SET access_role = 'none', change_seq = nextval('global_change_seq') WHERE id = $1`,
        [ownerCalId],
      );
      await db.query(`DELETE FROM events WHERE sub_calendar_id = $1`, [ownerCalId]);
      return jsonResponse({
        id: "g-priv-1",
        status: "confirmed",
        summary: "Stale Write After Revocation",
        etag: '"etag-priv-3"',
        start: { dateTime: nearStart },
        end: { dateTime: nearEnd },
      });
    };

    await assert.rejects(
      () =>
        updateCalendarEvent(
          db,
          ownerPrivate.id,
          { title: "Stale Write After Revocation" },
          {
            envelopeKey,
            clientId: "cid",
            clientSecret: "csec",
            fetchFn: downgradeMidWriteFetch,
          },
        ),
      /revoked|permission/i,
    );
    assert.equal(
      (await getBootstrapState(db)).events.some((e) => e.subCalendarId === ownerCalId),
      false,
      "delayed write must not re-insert events after source calendar access was revoked",
    );
  } finally {
    await db.close();
  }
});

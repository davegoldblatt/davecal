import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  SubCalendarRecord,
} from "../../src/types/calendar";
import {
  type CloudAppStateAdapter,
  type CloudBrowserAdapter,
  CloudOriginMismatchError,
  connectCloudAccountViaHandoff,
  probeCloudBootstrap,
  validateCanonicalCloudOrigin,
} from "../src/auth/cloudConnection";
import {
  type AuthSessionAdapter,
  computePkceS256Challenge,
  connectStandaloneGoogleAccount,
  GoogleOAuthError,
  GoogleTokenManager,
  OAuthCancelledError,
  parseAndVerifyGoogleOAuthCallback,
  type PkceCryptoAdapter,
  resolveBundledIosGoogleClientId,
  validateIosGoogleClientId,
} from "../src/auth/googlePkceOAuth";
import {
  assertValidSecureStoreKey,
  buildCloudOwnerSecretKey,
  buildGoogleCredentialKey,
  CREDENTIAL_INDEX_SECURE_KEY,
  INSTALL_ID_SECURE_KEY,
  KeychainUnavailableError,
  KeychainVault,
  type SecureStoreAdapter,
  type SecureStoreWriteOptions,
} from "../src/auth/keychainVault";
import {
  ConnectionController,
  SwitchCancelledError,
} from "../src/storage/connectionController";
import {
  LocalCalendarDatabase,
  MAX_SQLITE_INT64,
  parseInt64Cursor,
  StaleSnapshotError,
} from "../src/storage/localDatabase";
import {
  resolveConnectionDatabaseInfo,
  STANDALONE_DATABASE_FILENAME,
  STANDALONE_NAMESPACE,
} from "../src/storage/migrations";
import { sha256Hex } from "../src/storage/sha256";
import {
  type ExpoSqliteDatabaseLike,
  ExpoSqliteDriver,
} from "../src/storage/sqliteDriver";
import {
  createNodeSqliteOpener,
  NodeSqliteDriver,
} from "./helpers/nodeSqliteDriver";

const CLIENT_ID_ALPHA = "123456-iosclientalpha.apps.googleusercontent.com";
const CLIENT_ID_BETA = "654321-iosclientbeta.apps.googleusercontent.com";
const OWNER_SECRET_ALPHA = "owner-secret-alpha-secure-1234567890";
const OWNER_SECRET_BETA = "owner-secret-beta-rotated-0987654321";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `davecal-ios-${prefix}-`));
}

function createNodeCryptoAdapter(): PkceCryptoAdapter {
  return {
    async getRandomBytesAsync(byteCount: number): Promise<Uint8Array> {
      return new Uint8Array(randomBytes(byteCount));
    },
    async sha256Base64Async(input: string): Promise<string> {
      return createHash("sha256").update(input, "utf8").digest("base64");
    },
    randomUUID(): string {
      return randomUUID();
    },
  };
}

class InMemorySecureStore implements SecureStoreAdapter {
  readonly afterFirstUnlockThisDeviceOnly = 7;
  readonly items = new Map<string, string>();
  readonly accessibilityByKey = new Map<string, number | undefined>();
  locked = false;

  async getItemAsync(key: string): Promise<string | null> {
    assertValidSecureStoreKey(key);
    if (this.locked) {
      throw new Error("User interaction is not allowed before first unlock.");
    }
    return this.items.get(key) ?? null;
  }

  async setItemAsync(
    key: string,
    value: string,
    options?: SecureStoreWriteOptions,
  ): Promise<void> {
    assertValidSecureStoreKey(key);
    if (this.locked) {
      throw new Error("User interaction is not allowed before first unlock.");
    }
    this.items.set(key, value);
    this.accessibilityByKey.set(key, options?.keychainAccessible);
  }

  async deleteItemAsync(key: string): Promise<void> {
    assertValidSecureStoreKey(key);
    if (this.locked) {
      throw new Error("User interaction is not allowed before first unlock.");
    }
    this.items.delete(key);
    this.accessibilityByKey.delete(key);
  }
}

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...(headers ?? {}),
    },
  });
}

function makeAccountFixture(overrides: Partial<AccountRecord> = {}): AccountRecord {
  return {
    id: overrides.id ?? "acct-cloud-1",
    provider: overrides.provider ?? "google",
    email: overrides.email ?? "work@example.com",
    displayName: overrides.displayName ?? "Work Account",
    shortLabel: overrides.shortLabel ?? "Work",
    colorHex: overrides.colorHex ?? "#2563EB",
    enabled: overrides.enabled ?? true,
    lastSyncedAt: overrides.lastSyncedAt ?? "2026-12-24T18:00:00.000Z",
    syncError: overrides.syncError !== undefined ? overrides.syncError : null,
    changeSeq: overrides.changeSeq ?? "10",
    createdAt: overrides.createdAt ?? "2026-01-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-24T18:00:00.000Z",
  };
}

function makeCalendarFixture(overrides: Partial<SubCalendarRecord> = {}): SubCalendarRecord {
  return {
    id: overrides.id ?? "cal-cloud-1",
    accountId: overrides.accountId ?? "acct-cloud-1",
    googleCalendarId: overrides.googleCalendarId ?? "work@example.com",
    summary: overrides.summary ?? "Work",
    primary: overrides.primary ?? true,
    accessRole: overrides.accessRole ?? "owner",
    visible: overrides.visible ?? true,
    muted: overrides.muted ?? false,
    timeZone: overrides.timeZone ?? "America/Los_Angeles",
    changeSeq: overrides.changeSeq ?? "11",
    updatedAt: overrides.updatedAt ?? "2026-12-24T18:00:00.000Z",
  };
}

function makeEventFixture(overrides: Partial<CalendarEventRecord> = {}): CalendarEventRecord {
  return {
    id: overrides.id ?? "ev-cloud-1",
    accountId: overrides.accountId ?? "acct-cloud-1",
    subCalendarId: overrides.subCalendarId ?? "cal-cloud-1",
    googleEventId: overrides.googleEventId ?? "g-ev-1",
    iCalUid: overrides.iCalUid ?? "uid-1@example.com",
    status: overrides.status ?? "confirmed",
    title: overrides.title ?? " Confidential Board Sync",
    description: overrides.description ?? null,
    location: overrides.location ?? null,
    htmlLink: overrides.htmlLink ?? null,
    conferenceUrl: overrides.conferenceUrl ?? "https://meet.google.com/abc-defg-hij",
    startIso: overrides.startIso ?? "2026-12-24T19:00:00.000Z",
    endIso: overrides.endIso ?? "2026-12-24T19:30:00.000Z",
    isAllDay: overrides.isAllDay ?? false,
    timeZone: overrides.timeZone ?? "America/Los_Angeles",
    organizerEmail: overrides.organizerEmail ?? "work@example.com",
    selfResponseStatus: overrides.selfResponseStatus ?? "accepted",
    attendees: overrides.attendees ?? [
      { email: "work@example.com", self: true, organizer: true, responseStatus: "accepted" },
    ],
    recurringEventId: overrides.recurringEventId ?? null,
    etag: overrides.etag ?? "etag-1",
    deletedAt: overrides.deletedAt ?? null,
    changeSeq: overrides.changeSeq ?? "12",
    updatedAt: overrides.updatedAt ?? "2026-12-24T18:00:00.000Z",
  };
}

test("sha256Hex matches node:crypto across empty, ASCII, multi-block, and UTF-8 astral inputs", () => {
  const vectors = [
    "",
    "https://calendar.example.com",
    "http://localhost:3141",
    "a".repeat(200),
    "Calendar 📅 — naïve café 東京",
  ];
  for (const input of vectors) {
    const expected = createHash("sha256").update(input, "utf8").digest("hex");
    assert.equal(sha256Hex(input), expected);
  }
});

test("ExpoSqliteDriver initializes PRAGMA foreign_keys = ON outside transactions and serializes BEGIN IMMEDIATE on one connection", async () => {
  const executedSql: string[] = [];
  let inTx = false;
  let maxConcurrent = 0;
  let activeOps = 0;

  const fakeNativeDb: ExpoSqliteDatabaseLike & {
    withExclusiveTransactionAsync?: () => Promise<void>;
  } = {
    async execAsync(source: string): Promise<void> {
      activeOps += 1;
      maxConcurrent = Math.max(maxConcurrent, activeOps);
      await new Promise((r) => setTimeout(r, 5));
      executedSql.push(source);
      if (source === "BEGIN IMMEDIATE") inTx = true;
      if (source === "COMMIT" || source === "ROLLBACK") inTx = false;
      activeOps -= 1;
    },
    async runAsync(source: string): Promise<{ changes: number; lastInsertRowId: number }> {
      executedSql.push(`RUN:${inTx ? "tx" : "autocommit"}:${source}`);
      return { changes: 1, lastInsertRowId: 1 };
    },
    async getFirstAsync<T>(source: string): Promise<T | null> {
      executedSql.push(`FIRST:${source}`);
      if (source === "PRAGMA foreign_keys") {
        return { foreign_keys: 1 } as unknown as T;
      }
      return null;
    },
    async getAllAsync<T>(source: string): Promise<T[]> {
      executedSql.push(`ALL:${source}`);
      return [];
    },
    async closeAsync(): Promise<void> {
      executedSql.push("CLOSE");
    },
    async withExclusiveTransactionAsync(): Promise<void> {
      throw new Error("ExpoSqliteDriver must never call withExclusiveTransactionAsync");
    },
  };

  const driver = await ExpoSqliteDriver.fromDatabase(fakeNativeDb, "probe.db");
  assert.match(executedSql[0] ?? "", /PRAGMA foreign_keys = ON/);
  assert.equal(executedSql[1], "FIRST:PRAGMA foreign_keys");

  await Promise.all([
    driver.withTransaction(async (tx) => {
      await tx.run("INSERT INTO t VALUES (?)", ["a"]);
    }),
    driver.withTransaction(async (tx) => {
      await tx.run("INSERT INTO t VALUES (?)", ["b"]);
    }),
  ]);
  assert.equal(maxConcurrent, 1);

  await assert.rejects(
    driver.withTransaction(async (tx) => {
      await tx.run("INSERT INTO t VALUES (?)", ["rollback-me"]);
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(executedSql.at(-1), "ROLLBACK");
  await driver.close();
  assert.equal(executedSql.at(-1), "CLOSE");
});

test("SQLite schema migrations, 64-bit decimal cursors (> 2^53 - 1), resetRequired durable wipe, stale guards, and FK cascades", async () => {
  const dir = makeTempDir("sqlite");
  try {
    const standaloneInfo = resolveConnectionDatabaseInfo({ mode: "standalone" });
    const cloudA = resolveConnectionDatabaseInfo({
      mode: "cloud",
      origin: "https://calendar.example.com",
    });
    const cloudB = resolveConnectionDatabaseInfo({
      mode: "cloud",
      origin: "https://other.example.org",
    });
    assert.equal(standaloneInfo.filename, STANDALONE_DATABASE_FILENAME);
    assert.notEqual(cloudA.filename, standaloneInfo.filename);
    assert.notEqual(cloudA.filename, cloudB.filename);
    assert.match(cloudA.filename, /^[A-Za-z0-9._-]+$/);

    const driver = NodeSqliteDriver.openInDirectory(dir, standaloneInfo.filename);
    const db = await LocalCalendarDatabase.open(driver);
    // Idempotent second migration pass
    await LocalCalendarDatabase.open(NodeSqliteDriver.openInDirectory(dir, standaloneInfo.filename)).then(
      (second) => second.close(),
    );

    const tables = await driver.getAll<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`,
    );
    const tableNames = new Set(tables.map((t) => t.name));
    for (const expected of [
      "schema_migrations",
      "sync_meta",
      "accounts",
      "calendars",
      "events",
      "sync_cursors",
      "split_recovery_journal",
      "kv_prefs",
    ]) {
      assert.equal(tableNames.has(expected), true, `Missing table ${expected}`);
    }

    // 64-bit cursor validation rejects negatives, decimals, and > Int64 max.
    assert.throws(() => parseInt64Cursor("-1"), RangeError);
    assert.throws(() => parseInt64Cursor("12.34"), RangeError);
    assert.throws(() => parseInt64Cursor((MAX_SQLITE_INT64 + 1n).toString()), RangeError);
    assert.equal(parseInt64Cursor(MAX_SQLITE_INT64.toString()), MAX_SQLITE_INT64);

    // Seed global_change_seq above Number.MAX_SAFE_INTEGER (9007199254740991) and verify exact string round-trip.
    await db.seedGlobalChangeSeq("9007199254740993");
    const upserted = await db.upsertStandaloneAccount({
      provider: "google",
      providerSub: "sub-alpha-1",
      email: "work@example.com",
      displayName: "Work Alpha",
      generateId: () => "acct-1",
    });
    assert.equal(upserted.isNewAccount, true);
    assert.equal(upserted.account.changeSeq, "9007199254740994");

    const cal = await db.upsertStandaloneCalendar({
      id: "cal-1",
      accountId: "acct-1",
      googleCalendarId: "work@example.com",
      summary: "Primary Work",
      primary: true,
      accessRole: "owner",
      visible: true,
      muted: false,
      timeZone: "UTC",
    });
    assert.equal(cal.changeSeq, "9007199254740995");

    const ev = await db.upsertStandaloneEvent({
      id: "ev-1",
      accountId: "acct-1",
      subCalendarId: "cal-1",
      googleEventId: "g-1",
      iCalUid: "ical-1@example.com",
      status: "confirmed",
      title: "Architecture Review",
      description: null,
      location: null,
      htmlLink: null,
      conferenceUrl: null,
      startIso: "2026-12-24T10:00:00.000Z",
      endIso: "2026-12-24T11:00:00.000Z",
      isAllDay: false,
      timeZone: "UTC",
      organizerEmail: "work@example.com",
      selfResponseStatus: "accepted",
      attendees: [],
      recurringEventId: "master-1",
      etag: "e1",
      deletedAt: null,
    });
    assert.equal(ev.changeSeq, "9007199254740996");

    await db.upsertSyncCursor({
      subCalendarId: "cal-1",
      accountId: "acct-1",
      syncToken: "sync-tok-1",
    });
    await db.upsertSplitRecoveryEntry({
      splitKey: "g-1:following",
      accountId: "acct-1",
      subCalendarId: "cal-1",
      masterGoogleEventId: "master-1",
      targetInstanceGoogleEventId: "g-1",
      deterministicSplitGoogleEventId: "split-1",
      originalMasterRecurrence: ["RRULE:FREQ=WEEKLY"],
      splitPayload: { summary: "Architecture Review" },
      state: "pending",
    });

    // Deleting account cascades calendars, events, sync_cursors, and split_recovery_journal.
    const deleted = await db.deleteStandaloneAccount("acct-1");
    assert.equal(deleted, true);
    for (const childTable of ["calendars", "events", "sync_cursors", "split_recovery_journal"]) {
      const countRow = await driver.getFirst<{ c: number }>(`SELECT COUNT(*) AS c FROM ${childTable}`);
      assert.equal(Number(countRow?.c ?? -1), 0, `Expected ${childTable} cascade delete`);
    }
    const metaAfterDel = await db.getSyncMeta();
    assert.equal(metaAfterDel.minValidSeq, "9007199254740997");

    await db.close();

    // Cloud DB: test 64-bit cursors, delta updates, stale rejection, and resetRequired immediate wipe + lower-cursor recovery.
    const cloudDb = await LocalCalendarDatabase.open(
      NodeSqliteDriver.openInDirectory(dir, cloudA.filename),
    );
    const highCursor = "9007199254740998";
    const initialBootstrap: BootstrapResponse = {
      accounts: [makeAccountFixture({ changeSeq: highCursor })],
      calendars: [makeCalendarFixture({ changeSeq: highCursor })],
      events: [makeEventFixture({ changeSeq: highCursor })],
      cursor: highCursor,
      serverTimeIso: "2026-12-24T18:00:00.000Z",
    };
    await cloudDb.replaceBootstrapSnapshot(initialBootstrap);

    // Late bootstrap with lower cursor is rejected unless allowCursorRegression is explicitly set.
    await assert.rejects(
      cloudDb.replaceBootstrapSnapshot({
        ...initialBootstrap,
        cursor: "9007199254740992",
      }),
      StaleSnapshotError,
    );

    // Atomic delta advances 64-bit cursor and deletes tombstoned events.
    const nextHighCursor = "9007199254740999";
    const deltaRes = await cloudDb.applyCloudDelta(
      {
        accounts: [],
        calendars: [],
        events: [
          makeEventFixture({
            id: "ev-cloud-2",
            googleEventId: "g-ev-2",
            title: "Follow-up Sync",
            changeSeq: nextHighCursor,
          }),
        ],
        deletedEventIds: ["ev-cloud-1"],
        cursor: nextHighCursor,
        resetRequired: false,
        serverTimeIso: "2026-12-24T18:05:00.000Z",
      },
      { expectedCursor: highCursor },
    );
    assert.equal(deltaRes.applied, true);
    assert.equal(deltaRes.cursor, nextHighCursor);

    // Stale delta against previous cursor is rejected.
    await assert.rejects(
      cloudDb.applyCloudDelta(
        {
          accounts: [],
          calendars: [],
          events: [],
          deletedEventIds: [],
          cursor: "9007199254750000",
          resetRequired: false,
          serverTimeIso: "2026-12-24T18:06:00.000Z",
        },
        { expectedCursor: highCursor },
      ),
      StaleSnapshotError,
    );

    // resetRequired immediately wipes revoked events on disk — survives restart even if replacement bootstrap fails!
    const resetOutcome = await cloudDb.applyCloudDelta({
      accounts: [],
      calendars: [],
      events: [],
      deletedEventIds: [],
      cursor: "5",
      resetRequired: true,
      serverTimeIso: "2026-12-24T18:10:00.000Z",
    });
    assert.equal(resetOutcome.resetRequired, true);
    await cloudDb.close();

    // Reopen after simulated offline crash before replacement bootstrap completed: revoked events remain gone.
    const reopenedCloudDb = await LocalCalendarDatabase.open(
      NodeSqliteDriver.openInDirectory(dir, cloudA.filename),
    );
    const wipedSnap = await reopenedCloudDb.loadSnapshot();
    assert.equal(wipedSnap.events.length, 0);
    assert.equal(wipedSnap.accounts.length, 0);
    assert.equal(wipedSnap.syncMeta.cloudCursor, null);
    assert.equal(wipedSnap.syncMeta.invalidatedReason, "reset_required");

    // Replacement bootstrap with a lower cursor ("5") succeeds cleanly during reset recovery.
    await reopenedCloudDb.replaceBootstrapSnapshot(
      {
        accounts: [makeAccountFixture({ changeSeq: "5" })],
        calendars: [makeCalendarFixture({ changeSeq: "5" })],
        events: [makeEventFixture({ id: "ev-fresh", title: "Post-Reset Event", changeSeq: "5" })],
        cursor: "5",
        serverTimeIso: "2026-12-24T18:12:00.000Z",
      },
      { allowCursorRegression: true, expectedPrevCursor: null },
    );
    const recoveredSnap = await reopenedCloudDb.loadSnapshot();
    assert.equal(recoveredSnap.syncMeta.cloudCursor, "5");
    assert.equal(recoveredSnap.syncMeta.invalidatedReason, null);
    assert.equal(recoveredSnap.events.length, 1);
    assert.equal(recoveredSnap.events[0]?.title, "Post-Reset Event");
    await reopenedCloudDb.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("KeychainVault enforces SecureStore key charset, shared index mutex under concurrency, locked-device safety, and reinstall purge", async () => {
  assert.throws(() => assertValidSecureStoreKey("davecal:bad"), /Invalid SecureStore key/);
  assert.throws(() => assertValidSecureStoreKey("https://calendar.example.com"), /Invalid SecureStore key/);
  assert.throws(() => assertValidSecureStoreKey(""), /Invalid SecureStore key/);

  const googleKey = buildGoogleCredentialKey(STANDALONE_NAMESPACE, "acct-uuid-123");
  const cloudKey = buildCloudOwnerSecretKey("https://calendar.example.com");
  assert.match(googleKey, /^[A-Za-z0-9._-]+$/);
  assert.match(cloudKey, /^[A-Za-z0-9._-]+$/);

  const store = new InMemorySecureStore();
  const vault = new KeychainVault(store);

  // Concurrent credential additions must all survive in the shared discoverable index.
  await Promise.all([
    vault.saveGoogleCredential({
      accountId: "acct-a",
      providerSub: "sub-a",
      oauthClientId: CLIENT_ID_ALPHA,
      refreshToken: "test-refresh-a",
      scope: "openid email",
    }),
    vault.saveGoogleCredential({
      accountId: "acct-b",
      providerSub: "sub-b",
      oauthClientId: CLIENT_ID_BETA,
      refreshToken: "test-refresh-b",
      scope: "openid email",
    }),
    vault.saveCloudOwnerSecret("https://calendar.example.com", OWNER_SECRET_ALPHA),
  ]);

  for (const [, accessible] of store.accessibilityByKey) {
    assert.equal(accessible, store.afterFirstUnlockThisDeviceOnly);
  }
  const indexedBefore = await vault.listIndexedEntries();
  assert.equal(indexedBefore.length, 3);

  // First boot installs marker when SQLite already tracks same installId: preserves valid entries.
  let sqliteInstallId: string | null = null;
  // Simulate existing installation before uninstall:
  await store.setItemAsync(
    INSTALL_ID_SECURE_KEY,
    JSON.stringify({ v: 1, installId: "old-install-uuid", createdAt: "2026-01-01T00:00:00.000Z" }),
    { keychainAccessible: store.afterFirstUnlockThisDeviceOnly },
  );

  // If iOS Keychain is locked prior to first unlock after reboot, reconciliation throws WITHOUT deleting secrets.
  store.locked = true;
  await assert.rejects(
    vault.reconcileVaultOnStartup({
      localInstallId: null,
      persistLocalInstallId: async (id) => {
        sqliteInstallId = id;
      },
      generateInstallId: () => "new-install-uuid",
    }),
    KeychainUnavailableError,
  );
  store.locked = false;
  assert.equal(store.items.has(CREDENTIAL_INDEX_SECURE_KEY), true);
  assert.equal((await vault.listIndexedEntries()).length, 3);

  // Simulate iOS app uninstall + reinstall: SQLite container has localInstallId === null while Keychain survived.
  const reinstallResult = await vault.reconcileVaultOnStartup({
    localInstallId: null,
    persistLocalInstallId: async (id) => {
      sqliteInstallId = id;
    },
    generateInstallId: () => "new-install-uuid",
  });
  assert.equal(reinstallResult.reinstalled, true);
  assert.equal(reinstallResult.purgedOrphanKeys.length, 3);
  assert.equal(sqliteInstallId, "new-install-uuid");
  assert.equal((await vault.listIndexedEntries()).length, 0);
  assert.equal(await vault.getGoogleCredential(STANDALONE_NAMESPACE, "acct-a"), null);
  assert.equal(await vault.getGoogleCredential(STANDALONE_NAMESPACE, "acct-b"), null);
  assert.equal(await vault.getCloudOwnerSecret("https://calendar.example.com"), null);
});

test("Standalone Google PKCE OAuth: 2 dynamic iOS Client IDs, zero client_secret, rotation, stale refresh race, reconnect without refresh_token, and cancel", async () => {
  const dir = makeTempDir("pkce");
  const prevBundledEnv = process.env.EXPO_PUBLIC_BUNDLED_IOS_GOOGLE_CLIENT_ID;

  try {
    process.env.EXPO_PUBLIC_BUNDLED_IOS_GOOGLE_CLIENT_ID = CLIENT_ID_ALPHA;
    assert.equal(resolveBundledIosGoogleClientId(), CLIENT_ID_ALPHA);

    const alphaValidation = validateIosGoogleClientId(CLIENT_ID_ALPHA);
    const betaValidation = validateIosGoogleClientId(CLIENT_ID_BETA);
    assert.equal(alphaValidation.ok, true);
    assert.equal(betaValidation.ok, true);
    if (!alphaValidation.ok || !betaValidation.ok) throw new Error("Expected valid client IDs");

    assert.equal(
      alphaValidation.config.redirectUri,
      "com.googleusercontent.apps.123456-iosclientalpha:/oauthredirect",
    );
    assert.equal(
      betaValidation.config.redirectUri,
      "com.googleusercontent.apps.654321-iosclientbeta:/oauthredirect",
    );

    // Strict raw callback validation blocks triple-slash, double-slash host, dot-segment traversal, fragment, and state mismatch.
    for (const badCallback of [
      "com.googleusercontent.apps.123456-iosclientalpha:///oauthredirect?code=c&state=s1",
      "com.googleusercontent.apps.123456-iosclientalpha://oauthredirect?code=c&state=s1",
      "com.googleusercontent.apps.123456-iosclientalpha:/other/../oauthredirect?code=c&state=s1",
      "com.googleusercontent.apps.123456-iosclientalpha:/oauthredirect?code=c&state=s1#frag",
      "com.googleusercontent.apps.123456-iosclientalpha:/oauthredirect?code=c&state=wrong",
    ]) {
      assert.throws(
        () =>
          parseAndVerifyGoogleOAuthCallback({
            callbackUrl: badCallback,
            expectedRedirectUri: alphaValidation.config.redirectUri,
            expectedState: "s1",
          }),
        GoogleOAuthError,
      );
    }

    const cryptoAdapter = createNodeCryptoAdapter();
    const store = new InMemorySecureStore();
    const vault = new KeychainVault(store);
    const db = await LocalCalendarDatabase.open(
      NodeSqliteDriver.openInDirectory(dir, STANDALONE_DATABASE_FILENAME),
    );

    const recordedTokenBodies: URLSearchParams[] = [];
    let lastVerifierChallenge = "";
    let nextAuthBehaviour: "alpha_success" | "beta_success" | "partial_scopes" | "cancel" | "reconnect_no_rt_ok" | "reconnect_no_rt_invalid_grant" =
      "alpha_success";

    const authSessionAdapter: AuthSessionAdapter = {
      async openAuthSessionAsync(authUrl: string, redirectUri: string) {
        const parsedAuth = new URL(authUrl);
        assert.equal(parsedAuth.searchParams.get("redirect_uri"), redirectUri);
        assert.equal(parsedAuth.searchParams.get("code_challenge_method"), "S256");
        lastVerifierChallenge = parsedAuth.searchParams.get("code_challenge") ?? "";
        const state = parsedAuth.searchParams.get("state") ?? "";

        if (nextAuthBehaviour === "cancel") {
          return { type: "cancel" };
        }
        return {
          type: "success",
          url: `${redirectUri}?code=auth-code-${nextAuthBehaviour}&state=${encodeURIComponent(state)}`,
        };
      },
    };

    const fullScopes = [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ].join(" ");

    const mockGoogleFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === "https://oauth2.googleapis.com/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        recordedTokenBodies.push(params);
        // Zero client_secret invariant across every token exchange and refresh!
        assert.equal(params.has("client_secret"), false, "iOS PKCE must never send client_secret");

        const grantType = params.get("grant_type");
        if (grantType === "authorization_code") {
          const verifier = params.get("code_verifier") ?? "";
          const expectedChallenge = await computePkceS256Challenge(verifier, cryptoAdapter);
          assert.equal(expectedChallenge, lastVerifierChallenge);

          const code = params.get("code");
          if (code === "auth-code-alpha_success") {
            assert.equal(params.get("client_id"), CLIENT_ID_ALPHA);
            return jsonResponse(200, {
              access_token: "test-access-alpha-1",
              refresh_token: "test-refresh-alpha-1",
              expires_in: 3600,
              scope: fullScopes,
            });
          }
          if (code === "auth-code-beta_success") {
            assert.equal(params.get("client_id"), CLIENT_ID_BETA);
            return jsonResponse(200, {
              access_token: "test-access-beta-1",
              refresh_token: "test-refresh-beta-1",
              expires_in: 3600,
              scope: fullScopes,
            });
          }
          if (code === "auth-code-partial_scopes") {
            return jsonResponse(200, {
              access_token: "test-access-partial",
              refresh_token: "test-refresh-partial",
              expires_in: 3600,
              scope: "openid email profile",
            });
          }
          if (
            code === "auth-code-reconnect_no_rt_ok" ||
            code === "auth-code-reconnect_no_rt_invalid_grant"
          ) {
            // Google omits refresh_token on re-consent
            return jsonResponse(200, {
              access_token: "test-access-reconnect-code",
              expires_in: 3600,
              scope: fullScopes,
            });
          }
        }

        if (grantType === "refresh_token") {
          const rt = params.get("refresh_token");
          if (nextAuthBehaviour === "reconnect_no_rt_invalid_grant") {
            return jsonResponse(400, {
              error: "invalid_grant",
              error_description: "Token has been expired or revoked.",
            });
          }
          if (rt === "test-refresh-alpha-1") {
            return jsonResponse(200, {
              access_token: "test-access-alpha-rotated-2",
              refresh_token: "test-refresh-alpha-2",
              expires_in: 3600,
              scope: fullScopes,
            });
          }
          if (rt === "test-refresh-alpha-2") {
            return jsonResponse(200, {
              access_token: "test-access-alpha-retained-verified",
              expires_in: 3600,
              scope: fullScopes,
            });
          }
        }
        return jsonResponse(400, { error: "unexpected_grant" });
      }

      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer test-access-beta-1") {
          return jsonResponse(200, {
            sub: "google-sub-beta",
            email: "personal@example.org",
            name: "Personal Beta",
          });
        }
        return jsonResponse(200, {
          sub: "google-sub-alpha",
          email: "work@example.com",
          name: "Work Alpha",
        });
      }

      throw new Error(`Unexpected URL: ${url}`);
    };

    const tokenManager = new GoogleTokenManager(vault, { fetchImpl: mockGoogleFetch });

    // 1. User cancel touches neither SQLite nor Keychain.
    nextAuthBehaviour = "cancel";
    await assert.rejects(
      connectStandaloneGoogleAccount({
        db,
        vault,
        tokenManager,
        clientConfig: alphaValidation.config,
        cryptoAdapter,
        authSessionAdapter,
        fetchImpl: mockGoogleFetch,
      }),
      OAuthCancelledError,
    );
    assert.equal((await db.listAccounts()).length, 0);
    assert.equal((await vault.listIndexedEntries()).length, 0);

    // 2. Partial consent (missing Calendar scopes) is rejected before storing anything.
    nextAuthBehaviour = "partial_scopes";
    await assert.rejects(
      connectStandaloneGoogleAccount({
        db,
        vault,
        tokenManager,
        clientConfig: alphaValidation.config,
        cryptoAdapter,
        authSessionAdapter,
        fetchImpl: mockGoogleFetch,
      }),
      /Calendar permissions were not granted/,
    );
    assert.equal((await db.listAccounts()).length, 0);
    assert.equal((await vault.listIndexedEntries()).length, 0);

    // 3. Connect Account A with dynamic Client ID Alpha and Account B with dynamic Client ID Beta.
    nextAuthBehaviour = "alpha_success";
    const connectedAlpha = await connectStandaloneGoogleAccount({
      db,
      vault,
      tokenManager,
      clientConfig: alphaValidation.config,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: mockGoogleFetch,
    });
    assert.equal(connectedAlpha.isNewAccount, true);
    assert.equal(connectedAlpha.account.email, "work@example.com");

    nextAuthBehaviour = "beta_success";
    const connectedBeta = await connectStandaloneGoogleAccount({
      db,
      vault,
      tokenManager,
      clientConfig: betaValidation.config,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: mockGoogleFetch,
    });
    assert.equal(connectedBeta.isNewAccount, true);
    assert.equal(connectedBeta.account.email, "personal@example.org");
    assert.notEqual(connectedAlpha.account.colorHex, connectedBeta.account.colorHex);
    assert.equal((await db.listAccounts()).length, 2);

    // 4. Refresh rotation increments tokenVersion and stores rotated refresh token.
    const rotatedAccess = await tokenManager.getValidAccessToken({
      accountId: connectedAlpha.account.id,
      forceRefresh: true,
    });
    assert.equal(rotatedAccess, "test-access-alpha-rotated-2");
    const credAfterRotation = await vault.getGoogleCredential(
      STANDALONE_NAMESPACE,
      connectedAlpha.account.id,
    );
    assert.equal(credAfterRotation?.refreshToken, "test-refresh-alpha-2");
    assert.equal(credAfterRotation?.tokenVersion, 2);
    assert.equal(credAfterRotation?.oauthClientId, CLIENT_ID_ALPHA);

    // 5. Reconnect when Google omits refresh_token: verifies retained token first & clears prior syncError.
    await db.setAccountSyncError(connectedAlpha.account.id, "Temporary error");
    nextAuthBehaviour = "reconnect_no_rt_invalid_grant";
    await assert.rejects(
      connectStandaloneGoogleAccount({
        db,
        vault,
        tokenManager,
        clientConfig: alphaValidation.config,
        cryptoAdapter,
        authSessionAdapter,
        fetchImpl: mockGoogleFetch,
      }),
      /stored token was rejected/,
    );
    // Failed retained-token verification must NOT clear sync_error!
    const stillErrored = (await db.listAccounts()).find((a) => a.id === connectedAlpha.account.id);
    assert.equal(stillErrored?.syncError, "Temporary error");

    nextAuthBehaviour = "reconnect_no_rt_ok";
    const reconnectedAlpha = await connectStandaloneGoogleAccount({
      db,
      vault,
      tokenManager,
      clientConfig: alphaValidation.config,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: mockGoogleFetch,
    });
    assert.equal(reconnectedAlpha.isNewAccount, false);
    assert.equal(reconnectedAlpha.account.syncError, null);
    assert.equal(reconnectedAlpha.tokenVersion, 3);

    // 6. Stale pre-reconnect refresh race: slow refresh started BEFORE reconnect must NEVER cache or return stale access token.
    let releaseSlowRefresh!: () => void;
    const slowBarrier = new Promise<void>((resolve) => {
      releaseSlowRefresh = resolve;
    });
    const slowRaceFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const params = new URLSearchParams(String(init?.body ?? ""));
      if (params.get("grant_type") === "refresh_token" && params.get("refresh_token") === "test-refresh-alpha-2") {
        await slowBarrier;
        return jsonResponse(200, {
          access_token: "STALE-PRE-RECONNECT-ACCESS-TOKEN",
          refresh_token: "STALE-ROTATED-REFRESH-TOKEN",
          expires_in: 3600,
          scope: fullScopes,
        });
      }
      return mockGoogleFetch(url, init);
    };

    const inflightOldRefresh = tokenManager.getValidAccessToken({
      accountId: connectedAlpha.account.id,
      forceRefresh: true,
      fetchImpl: slowRaceFetch,
    });
    // Give inflightOldRefresh a tick to read snapshot tokenVersion=3 and block at slowBarrier
    await new Promise((r) => setTimeout(r, 15));

    // Interactive reconnect arrives while old refresh is in flight, advancing tokenVersion to 4 and seeding fresh token
    nextAuthBehaviour = "alpha_success";
    await connectStandaloneGoogleAccount({
      db,
      vault,
      tokenManager,
      clientConfig: alphaValidation.config,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: mockGoogleFetch,
    });

    releaseSlowRefresh();
    const resolvedFromRace = await inflightOldRefresh;
    assert.notEqual(resolvedFromRace, "STALE-PRE-RECONNECT-ACCESS-TOKEN");
    assert.equal(resolvedFromRace, "test-access-alpha-1");
    const postRaceCached = await tokenManager.getValidAccessToken({
      accountId: connectedAlpha.account.id,
    });
    assert.equal(postRaceCached, "test-access-alpha-1");
    const postRaceCred = await vault.getGoogleCredential(
      STANDALONE_NAMESPACE,
      connectedAlpha.account.id,
    );
    assert.equal(postRaceCred?.refreshToken, "test-refresh-alpha-1");
    assert.equal(postRaceCred?.tokenVersion, 4);
    assert.ok(recordedTokenBodies.length >= 5);

    await db.close();
  } finally {
    if (prevBundledEnv === undefined) {
      delete process.env.EXPO_PUBLIC_BUNDLED_IOS_GOOGLE_CLIENT_ID;
    } else {
      process.env.EXPO_PUBLIC_BUNDLED_IOS_GOOGLE_CLIENT_ID = prevBundledEnv;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Cloud canonical origin validation, redirect/secret safety, cross-origin handoff rejection, and dual-trigger settled + AppState detection", async () => {
  assert.equal(validateCanonicalCloudOrigin("https://calendar.example.com/").ok, true);
  assert.equal(validateCanonicalCloudOrigin("http://localhost:3141").ok, true);
  assert.equal(validateCanonicalCloudOrigin("http://127.0.0.1:3141").ok, true);

  for (const invalidOrigin of [
    "http://calendar.example.com",
    "http://127.1:3141",
    "https://user:pass@calendar.example.com",
    "https://calendar.example.com/subpath",
    "https://calendar.example.com?foo=bar",
    "https://calendar.example.com#hash",
  ]) {
    assert.equal(
      validateCanonicalCloudOrigin(invalidOrigin).ok,
      false,
      `Expected origin "${invalidOrigin}" to be rejected`,
    );
  }

  // Secret redaction + redirect rejection
  await assert.rejects(
    probeCloudBootstrap({
      origin: "https://calendar.example.com",
      ownerSecret: OWNER_SECRET_ALPHA,
      fetchImpl: async () => {
        throw new Error(`Socket failed with header Bearer ${OWNER_SECRET_ALPHA}`);
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(OWNER_SECRET_ALPHA), false);
      assert.equal(err.message.includes("[REDACTED]"), true);
      return true;
    },
  );

  await assert.rejects(
    probeCloudBootstrap({
      origin: "https://calendar.example.com",
      ownerSecret: OWNER_SECRET_ALPHA,
      fetchImpl: async () =>
        new Response(null, { status: 302, headers: { location: "https://login.example.com" } }),
    }),
    /unexpected HTTP redirect/,
  );

  // Cross-origin oauthCallbackOrigin mismatch is rejected BEFORE opening SFSafariViewController!
  let browserOpenedCount = 0;
  await assert.rejects(
    connectCloudAccountViaHandoff({
      origin: "https://alias.example.com",
      ownerSecret: OWNER_SECRET_ALPHA,
      baselineAccounts: [],
      browserAdapter: {
        async openBrowserAsync() {
          browserOpenedCount += 1;
          return { type: "cancel" };
        },
      },
      appStateAdapter: {
        addEventListener() {
          return { remove() {} };
        },
      },
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/desktop-handoff")) {
          return jsonResponse(200, {
            ticket: "v1.payload.sig",
            handoffPath: "/api/auth/desktop-handoff?ticket=v1.payload.sig",
            handoffUrl: "https://alias.example.com/api/auth/desktop-handoff?ticket=v1.payload.sig",
            oauthCallbackOrigin: "https://calendar.example.com",
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    }),
    CloudOriginMismatchError,
  );
  assert.equal(browserOpenedCount, 0);

  // Dual-trigger Case A: openBrowserAsync settles WITHOUT any AppState background/active event -> detects new account immediately!
  const acct1 = makeAccountFixture({ id: "acct-1", changeSeq: "10" });
  const acct2 = makeAccountFixture({ id: "acct-2", email: "second@example.com", changeSeq: "15" });
  let serverAccounts: AccountRecord[] = [acct1];
  let openedUrls: string[] = [];

  const settledResult = await connectCloudAccountViaHandoff({
    origin: "https://calendar.example.com",
    ownerSecret: OWNER_SECRET_ALPHA,
    baselineAccounts: [acct1],
    settleRetryDelayMs: 0,
    browserAdapter: {
      async openBrowserAsync(url: string) {
        openedUrls.push(url);
        assert.equal(url.includes(OWNER_SECRET_ALPHA), false);
        // Simulate OAuth finishing inside SFSafariViewController before user taps "Done"
        serverAccounts = [acct1, acct2];
        return { type: "cancel" };
      },
    },
    appStateAdapter: {
      addEventListener() {
        return { remove() {} };
      },
    },
    fetchImpl: async (url) => {
      if (url.endsWith("/api/auth/desktop-handoff")) {
        return jsonResponse(200, {
          ticket: "v1.ticketA.sigA",
          handoffPath: "/api/auth/desktop-handoff?ticket=v1.ticketA.sigA",
          handoffUrl: "https://calendar.example.com/api/auth/desktop-handoff?ticket=v1.ticketA.sigA",
          oauthCallbackOrigin: "https://calendar.example.com",
        });
      }
      if (url.endsWith("/api/accounts")) {
        return jsonResponse(200, { accounts: serverAccounts, calendars: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.equal(openedUrls.length, 1);
  assert.equal(settledResult.detectedBy, "browser_settled");
  assert.equal(settledResult.addedAccounts.length, 1);
  assert.equal(settledResult.addedAccounts[0]?.id, "acct-2");

  // Dual-trigger Case B: AppState transitions to "active" while browser is open -> detects reconnected existing account (cleared syncError + bumped changeSeq)!
  const erroredAcct = makeAccountFixture({
    id: "acct-1",
    syncError: "Token expired",
    changeSeq: "20",
    updatedAt: "2026-12-24T18:00:00.000Z",
  });
  serverAccounts = [erroredAcct];
  let appStateListener: ((state: string) => void) | null = null;

  const appActiveBrowser: CloudBrowserAdapter = {
    async openBrowserAsync(url: string) {
      assert.equal(url.includes(OWNER_SECRET_ALPHA), false);
      // Account reconnect completes on server and AppState fires "active"
      serverAccounts = [
        {
          ...erroredAcct,
          syncError: null,
          changeSeq: "25",
          updatedAt: "2026-12-24T18:20:00.000Z",
        },
      ];
      appStateListener?.("active");
      await new Promise((r) => setTimeout(r, 20));
      return { type: "dismiss" };
    },
  };
  const appStateAdapter: CloudAppStateAdapter = {
    addEventListener(_type, listener) {
      appStateListener = listener;
      return {
        remove() {
          appStateListener = null;
        },
      };
    },
  };

  const reconnectResult = await connectCloudAccountViaHandoff({
    origin: "https://calendar.example.com",
    ownerSecret: OWNER_SECRET_ALPHA,
    loginHint: erroredAcct.email,
    baselineAccounts: [erroredAcct],
    settleRetryDelayMs: 0,
    browserAdapter: appActiveBrowser,
    appStateAdapter,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/api/auth/desktop-handoff")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { next?: string };
        assert.equal(body.next, "/api/accounts/oauth/start?login_hint=work%40example.com");
        return jsonResponse(200, {
          ticket: "v1.ticketB.sigB",
          handoffPath: "/api/auth/desktop-handoff?ticket=v1.ticketB.sigB",
          handoffUrl: "https://calendar.example.com/api/auth/desktop-handoff?ticket=v1.ticketB.sigB",
          oauthCallbackOrigin: "https://calendar.example.com",
        });
      }
      if (url.endsWith("/api/accounts")) {
        return jsonResponse(200, { accounts: serverAccounts, calendars: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  assert.equal(reconnectResult.detectedBy, "app_active");
  assert.equal(reconnectResult.errorClearedAccounts.length, 1);
  assert.equal(reconnectResult.updatedAccounts.length, 1);
});

test("ConnectionController: isolated mode switching, mid-commit rollback, same-origin secret rotation rollback, Cloud PATCH/DELETE/401 wipe, and restart hydration", async () => {
  const dir = makeTempDir("controller");
  try {
    const store = new InMemorySecureStore();
    const vault = new KeychainVault(store);
    const cryptoAdapter = createNodeCryptoAdapter();
    const openDriver = createNodeSqliteOpener(dir);

    let standaloneShouldCancel = false;
    const authSessionAdapter: AuthSessionAdapter = {
      async openAuthSessionAsync(authUrl: string, redirectUri: string) {
        if (standaloneShouldCancel) {
          return { type: "cancel" };
        }
        const state = new URL(authUrl).searchParams.get("state") ?? "";
        return {
          type: "success",
          url: `${redirectUri}?code=standalone-ok&state=${encodeURIComponent(state)}`,
        };
      },
    };

    let cloudAccounts = [makeAccountFixture({ id: "cloud-acct-1", email: "cloud@example.com" })];
    let cloudCalendars = [makeCalendarFixture({ accountId: "cloud-acct-1" })];
    let cloudEvents = [makeEventFixture({ id: "cloud-ev-1", accountId: "cloud-acct-1" })];
    let cloudCursor = "100";
    let acceptedCloudSecret = OWNER_SECRET_ALPHA;

    const unifiedFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === "https://oauth2.googleapis.com/token") {
        return jsonResponse(200, {
          access_token: "test-standalone-access-1",
          refresh_token: "test-standalone-refresh-1",
          expires_in: 3600,
          scope:
            "openid email profile https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events",
        });
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return jsonResponse(200, {
          sub: "sub-standalone-1",
          email: "standalone@example.com",
          name: "Standalone User",
        });
      }
      if (url.startsWith("https://calendar.example.com/")) {
        const authHeader = new Headers(init?.headers).get("authorization");
        if (authHeader !== `Bearer ${acceptedCloudSecret}`) {
          return jsonResponse(401, { error: "Unauthorized" });
        }
        const pathname = new URL(url).pathname;
        if (pathname === "/api/bootstrap") {
          return jsonResponse(200, {
            accounts: cloudAccounts,
            calendars: cloudCalendars,
            events: cloudEvents,
            cursor: cloudCursor,
            serverTimeIso: "2026-12-24T19:00:00.000Z",
          });
        }
        if (pathname === "/api/deltas") {
          return jsonResponse(200, {
            accounts: cloudAccounts,
            calendars: cloudCalendars,
            events: cloudEvents,
            deletedEventIds: [],
            cursor: cloudCursor,
            resetRequired: false,
            serverTimeIso: "2026-12-24T19:01:00.000Z",
          } satisfies DeltasResponse);
        }
        if (pathname === "/api/accounts/cloud-acct-1" && init?.method === "PATCH") {
          const patchBody = JSON.parse(String(init.body ?? "{}")) as { enabled?: boolean };
          cloudCursor = "101";
          cloudAccounts = cloudAccounts.map((a) =>
            a.id === "cloud-acct-1"
              ? { ...a, enabled: patchBody.enabled ?? a.enabled, changeSeq: cloudCursor }
              : a,
          );
          return jsonResponse(200, {
            account: cloudAccounts[0],
            calendars: cloudCalendars,
          });
        }
        if (pathname === "/api/accounts/cloud-acct-1" && init?.method === "DELETE") {
          cloudCursor = "102";
          cloudAccounts = [];
          cloudCalendars = [];
          cloudEvents = [];
          return jsonResponse(200, { deleted: true, accountId: "cloud-acct-1" });
        }
      }
      throw new Error(`Unhandled fetch URL: ${url}`);
    };

    let injectBootPointerFailure = false;
    let injectCloudSqliteFailure = false;

    const controller = new ConnectionController({
      openDriver,
      vault,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: unifiedFetch,
      beforeCloudSwitchSqliteCommit: () => {
        if (injectCloudSqliteFailure) {
          throw new Error("Simulated SQLite write failure after Keychain write");
        }
      },
      beforeSwitchBootPointerCommit: () => {
        if (injectBootPointerFailure) {
          throw new Error("Simulated boot pointer commit failure");
        }
      },
    });

    const initial = await controller.initialize();
    assert.equal(initial.ready, true);
    assert.equal(initial.activeTarget, null);

    // 1. Onboard into Standalone mode and persist theme + account.
    await controller.setThemeId("v8");
    const standaloneState = await controller.switchToStandalone({
      overrideClientId: CLIENT_ID_ALPHA,
    });
    assert.equal(standaloneState.activeTarget?.mode, "standalone");
    assert.equal(standaloneState.accounts.length, 1);
    assert.equal(standaloneState.accounts[0]?.email, "standalone@example.com");
    const standaloneAccountId = standaloneState.accounts[0]!.id;

    // 2. Failed switch to Cloud (wrong secret 401) leaves Standalone DB, Keychain token, and active mode intact.
    await assert.rejects(
      controller.switchToCloud({
        rawUrl: "https://calendar.example.com",
        rawOwnerSecret: "wrong-owner-secret-value-000000",
      }),
      /Owner Secret was rejected/,
    );
    assert.equal(controller.getState().activeTarget?.mode, "standalone");
    assert.equal(controller.getState().accounts[0]?.email, "standalone@example.com");
    assert.equal(
      (await vault.getGoogleCredential(STANDALONE_NAMESPACE, standaloneAccountId))?.refreshToken,
      "test-standalone-refresh-1",
    );
    assert.equal(await vault.getCloudOwnerSecret("https://calendar.example.com"), null);

    // 3. Mid-commit failure AFTER Keychain write rolls back the newly written Cloud secret and keeps Standalone active!
    injectCloudSqliteFailure = true;
    await assert.rejects(
      controller.switchToCloud({
        rawUrl: "https://calendar.example.com",
        rawOwnerSecret: OWNER_SECRET_ALPHA,
      }),
      /Simulated SQLite write failure/,
    );
    injectCloudSqliteFailure = false;
    assert.equal(controller.getState().activeTarget?.mode, "standalone");
    assert.equal(await vault.getCloudOwnerSecret("https://calendar.example.com"), null);

    // 4. Cancelled switch via signal rolls back cleanly.
    const abortedSignal = { aborted: true };
    await assert.rejects(
      controller.switchToCloud({
        rawUrl: "https://calendar.example.com",
        rawOwnerSecret: OWNER_SECRET_ALPHA,
        signal: abortedSignal,
      }),
      SwitchCancelledError,
    );
    assert.equal(controller.getState().activeTarget?.mode, "standalone");

    // 5. Valid switch to Cloud commits isolated Cloud DB while preserving Standalone DB on disk.
    const cloudState = await controller.switchToCloud({
      rawUrl: "https://calendar.example.com",
      rawOwnerSecret: OWNER_SECRET_ALPHA,
    });
    assert.equal(cloudState.activeTarget?.mode, "cloud");
    assert.equal(cloudState.accounts[0]?.email, "cloud@example.com");
    assert.equal(cloudState.events.length, 1);

    // 6. Same-origin Owner Secret rotation failure after Keychain write restores the previous valid secret & snapshot!
    acceptedCloudSecret = OWNER_SECRET_BETA;
    cloudCursor = "105";
    injectBootPointerFailure = true;
    await assert.rejects(
      controller.switchToCloud({
        rawUrl: "https://calendar.example.com",
        rawOwnerSecret: OWNER_SECRET_BETA,
      }),
      /Simulated boot pointer commit failure/,
    );
    injectBootPointerFailure = false;
    assert.equal(
      (await vault.getCloudOwnerSecret("https://calendar.example.com"))?.ownerSecret,
      OWNER_SECRET_ALPHA,
    );
    acceptedCloudSecret = OWNER_SECRET_ALPHA;
    cloudCursor = "100";

    // 7. Cloud account PATCH toggle persists to server and updates local cache.
    const toggledCloud = await controller.setAccountEnabled("cloud-acct-1", false);
    assert.equal(toggledCloud.accounts[0]?.enabled, false);
    assert.equal(toggledCloud.cloudCursor, "101");

    // 8. Restart hydration: close controller, create a fresh instance, and verify persisted Cloud state + theme hydrate immediately.
    await controller.close();
    const restarted = new ConnectionController({
      openDriver,
      vault,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: unifiedFetch,
    });
    const hydratedAfterRestart = await restarted.initialize();
    assert.equal(hydratedAfterRestart.themeId, "v8");
    assert.equal(hydratedAfterRestart.activeTarget?.mode, "cloud");
    assert.equal(hydratedAfterRestart.accounts[0]?.email, "cloud@example.com");
    assert.equal(hydratedAfterRestart.accounts[0]?.enabled, false);
    assert.equal(hydratedAfterRestart.events.length, 1);

    // 9. Switching back to previously configured Standalone mode restores the isolated Standalone DB & account untouched!
    const backToStandalone = await restarted.switchToStandalone();
    assert.equal(backToStandalone.activeTarget?.mode, "standalone");
    assert.equal(backToStandalone.accounts.length, 1);
    assert.equal(backToStandalone.accounts[0]?.email, "standalone@example.com");

    // 10. Simulate missing Keychain credential on restart -> flags account and lights up Credential Recovery Banner!
    await vault.deleteGoogleCredential(STANDALONE_NAMESPACE, standaloneAccountId);
    await restarted.close();

    const recoveryRestart = new ConnectionController({
      openDriver,
      vault,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: unifiedFetch,
    });
    const recoveryState = await recoveryRestart.initialize();
    assert.ok(recoveryState.recoveryBannerMessage);
    assert.match(recoveryState.recoveryBannerMessage ?? "", /Stored credential missing/);

    // 11. Switch back to Cloud, then confirm 401 auth rejection durably wipes revoked Cloud events across restart.
    await recoveryRestart.switchToCloud({
      rawUrl: "https://calendar.example.com",
      rawOwnerSecret: OWNER_SECRET_ALPHA,
    });
    assert.equal(recoveryRestart.getState().events.length, 1);

    // Server rotates/revokes Owner Secret -> sync gets 401 -> immediately wipes local cached events!
    acceptedCloudSecret = "revoked-on-server-different-secret-999";
    await assert.rejects(recoveryRestart.syncActiveCloudConnection(), /rejected/);
    assert.equal(recoveryRestart.getState().events.length, 0);
    assert.equal(recoveryRestart.getState().invalidatedReason, "auth_rejected");
    assert.match(recoveryRestart.getState().recoveryBannerMessage ?? "", /cleared/);
    await recoveryRestart.close();

    // Verify revoked events stay wiped even after cold restart.
    const postRevokeRestart = new ConnectionController({
      openDriver,
      vault,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: unifiedFetch,
    });
    const postRevokeState = await postRevokeRestart.initialize();
    assert.equal(postRevokeState.events.length, 0);
    assert.equal(postRevokeState.invalidatedReason, "auth_rejected");

    // Also verify Cloud -> fresh Standalone cancelled OAuth rolls back to Cloud untouched.
    const cleanDir = makeTempDir("cloud-to-standalone-cancel");
    try {
      acceptedCloudSecret = OWNER_SECRET_ALPHA;
      const cleanVault = new KeychainVault(new InMemorySecureStore());
      const cleanCtrl = new ConnectionController({
        openDriver: createNodeSqliteOpener(cleanDir),
        vault: cleanVault,
        cryptoAdapter,
        authSessionAdapter,
        fetchImpl: unifiedFetch,
        bundledClientId: CLIENT_ID_ALPHA,
      });
      await cleanCtrl.initialize();
      await cleanCtrl.switchToCloud({
        rawUrl: "https://calendar.example.com",
        rawOwnerSecret: OWNER_SECRET_ALPHA,
      });
      standaloneShouldCancel = true;
      await assert.rejects(cleanCtrl.switchToStandalone(), OAuthCancelledError);
      standaloneShouldCancel = false;
      assert.equal(cleanCtrl.getState().activeTarget?.mode, "cloud");
      assert.equal(cleanCtrl.getState().accounts[0]?.email, "cloud@example.com");

      // Cloud DELETE account removes account and syncs cleanly.
      const afterCloudDelete = await cleanCtrl.removeAccount("cloud-acct-1");
      assert.equal(afterCloudDelete.accounts.length, 0);
      assert.equal(afterCloudDelete.events.length, 0);
      await cleanCtrl.close();
    } finally {
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }

    await postRevokeRestart.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Controller regressions: pre-unlock boot -> onboard survival, disconnect purge, 401 on PATCH, 503 after DELETE, expectedAccountId, bundled override, body timeout, and cross-mode race", async () => {
  const dir = makeTempDir("regressions");
  try {
    // 1. Pre-first-unlock boot failure -> unlock -> onboard -> next restart MUST NOT treat new credentials as reinstall orphans.
    const store = new InMemorySecureStore();
    store.locked = true;
    const vault = new KeychainVault(store);
    const cryptoAdapter = createNodeCryptoAdapter();
    const openDriver = createNodeSqliteOpener(dir);

    let nextProfileSub = "sub-primary-1";
    let nextProfileEmail = "work@example.com";
    let usedClientIds: string[] = [];

    const authSessionAdapter: AuthSessionAdapter = {
      async openAuthSessionAsync(authUrl: string, redirectUri: string) {
        const parsed = new URL(authUrl);
        usedClientIds.push(parsed.searchParams.get("client_id") ?? "");
        const state = parsed.searchParams.get("state") ?? "";
        return {
          type: "success",
          url: `${redirectUri}?code=ok-code&state=${encodeURIComponent(state)}`,
        };
      },
    };

    const googleFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === "https://oauth2.googleapis.com/token") {
        const body = new URLSearchParams(String(init?.body ?? ""));
        return jsonResponse(200, {
          access_token: `access-for-${body.get("client_id")}`,
          refresh_token: `refresh-for-${body.get("client_id")}-${nextProfileSub}`,
          expires_in: 3600,
          scope:
            "openid email profile https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events",
        });
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return jsonResponse(200, {
          sub: nextProfileSub,
          email: nextProfileEmail,
          name: "Primary User",
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    let cancelBeforePointer = false;
    let pauseStandaloneConnectHook: (() => Promise<void>) | null = null;

    const ctrl1 = new ConnectionController({
      openDriver,
      vault,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: googleFetch,
      bundledClientId: CLIENT_ID_ALPHA,
      beforeSwitchBootPointerCommit: () => {
        if (cancelBeforePointer) {
          throw new SwitchCancelledError("Cancelled right before boot pointer commit");
        }
      },
      beforeStandalonePostConnectCommit: async () => {
        if (pauseStandaloneConnectHook) {
          await pauseStandaloneConnectHook();
        }
      },
    });

    const lockedBoot = await ctrl1.initialize();
    assert.ok(lockedBoot.keychainLockedError);

    // User unlocks iPhone and onboards with custom Client ID Beta
    store.locked = false;
    const onboarded = await ctrl1.switchToStandalone({ overrideClientId: CLIENT_ID_BETA });
    assert.equal(onboarded.accounts.length, 1);
    assert.equal(onboarded.savedStandaloneClientId, CLIENT_ID_BETA);
    const acctId = onboarded.accounts[0]!.id;

    // Cancelled standalone switch attempting to replace client ID must restore previous client ID & credential!
    cancelBeforePointer = true;
    await assert.rejects(
      ctrl1.switchToStandalone({ overrideClientId: CLIENT_ID_ALPHA }),
      SwitchCancelledError,
    );
    cancelBeforePointer = false;
    assert.equal(ctrl1.getState().savedStandaloneClientId, CLIENT_ID_BETA);
    assert.equal(
      (await vault.getGoogleCredential(STANDALONE_NAMESPACE, acctId))?.oauthClientId,
      CLIENT_ID_BETA,
    );

    // Reconnect with expectedAccountId rejects signing into a DIFFERENT Google identity without creating a 2nd account.
    nextProfileSub = "sub-different-person";
    nextProfileEmail = "other@example.org";
    await assert.rejects(
      ctrl1.connectGoogleAccount({
        loginHint: "work@example.com",
        expectedAccountId: acctId,
      }),
      /does not match the account being reconnected/,
    );
    assert.equal(ctrl1.getState().accounts.length, 1);
    nextProfileSub = "sub-primary-1";
    nextProfileEmail = "work@example.com";

    // Revert to bundled client ID (useBundledClient: true) overrides saved custom CLIENT_ID_BETA!
    usedClientIds = [];
    await ctrl1.connectGoogleAccount({
      useBundledClient: true,
      expectedAccountId: acctId,
    });
    assert.equal(usedClientIds.at(-1), CLIENT_ID_ALPHA);
    assert.equal(ctrl1.getState().savedStandaloneClientId, null);

    // Restart app: newly saved credentials from post-unlock onboarding MUST survive!
    await ctrl1.close();
    const ctrl2 = new ConnectionController({
      openDriver,
      vault,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: googleFetch,
      bundledClientId: CLIENT_ID_ALPHA,
    });
    const afterRestart = await ctrl2.initialize();
    assert.equal(afterRestart.reinstalledCleanedOrphans, 0);
    assert.equal(afterRestart.accounts.length, 1);
    assert.equal(
      (await vault.getGoogleCredential(STANDALONE_NAMESPACE, acctId))?.oauthClientId,
      CLIENT_ID_ALPHA,
    );

    // Cross-mode race: start a standalone connectGoogleAccount, switch to Cloud while it is paused, then let it resume.
    let resumeStandalone!: () => void;
    const standalonePaused = new Promise<void>((r) => {
      resumeStandalone = r;
    });
    let notifyPaused!: () => void;
    const hitPause = new Promise<void>((r) => {
      notifyPaused = r;
    });

    let failBootstrapAfterDelete = false;
    let rejectCloudPatch401 = false;

    const mixedFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.startsWith("https://calendar.example.com/")) {
        const pathname = new URL(url).pathname;
        if (pathname === "/api/bootstrap") {
          if (failBootstrapAfterDelete) {
            return jsonResponse(503, { error: "Temporary outage" });
          }
          return jsonResponse(200, {
            accounts: [makeAccountFixture({ id: "c1", email: "cloud@example.com" })],
            calendars: [makeCalendarFixture({ id: "cal-c1", accountId: "c1" })],
            events: [makeEventFixture({ id: "ev-c1", accountId: "c1", subCalendarId: "cal-c1" })],
            cursor: "50",
            serverTimeIso: "2026-12-24T20:00:00.000Z",
          });
        }
        if (pathname === "/api/accounts/c1" && init?.method === "DELETE") {
          return jsonResponse(200, { deleted: true, accountId: "c1" });
        }
        if (pathname === "/api/accounts/c1" && init?.method === "PATCH") {
          if (rejectCloudPatch401) {
            return jsonResponse(401, { error: "Unauthorized" });
          }
        }
      }
      return googleFetch(url, init);
    };

    await ctrl2.close();
    const ctrlRace = new ConnectionController({
      openDriver,
      vault,
      cryptoAdapter,
      authSessionAdapter,
      fetchImpl: mixedFetch,
      bundledClientId: CLIENT_ID_ALPHA,
      beforeStandalonePostConnectCommit: async () => {
        notifyPaused();
        await standalonePaused;
      },
    });
    await ctrlRace.initialize();

    const inflightStandaloneConnect = ctrlRace.connectGoogleAccount({
      expectedAccountId: acctId,
    });
    await hitPause;

    // Switch to Cloud while standalone connect is paused
    await ctrlRace.switchToCloud({
      rawUrl: "https://calendar.example.com",
      rawOwnerSecret: OWNER_SECRET_ALPHA,
    });
    assert.equal(ctrlRace.getState().activeTarget?.mode, "cloud");

    resumeStandalone();
    await assert.rejects(inflightStandaloneConnect, SwitchCancelledError);
    // Active mode & accounts remain strictly Cloud!
    assert.equal(ctrlRace.getState().activeTarget?.mode, "cloud");
    assert.equal(ctrlRace.getState().accounts[0]?.email, "cloud@example.com");

    // Confirmed DELETE followed by 503 during post-delete bootstrap still removes local account & events across restart!
    failBootstrapAfterDelete = true;
    await assert.rejects(ctrlRace.removeAccount("c1"), /Temporary outage/);
    failBootstrapAfterDelete = false;
    assert.equal(ctrlRace.getState().accounts.length, 0);
    assert.equal(ctrlRace.getState().events.length, 0);

    // Repopulate Cloud, then verify 401 on PATCH wipes local cached events immediately.
    await ctrlRace.syncActiveCloudConnection({ forceBootstrap: true });
    assert.equal(ctrlRace.getState().events.length, 1);
    rejectCloudPatch401 = true;
    await assert.rejects(ctrlRace.setAccountEnabled("c1", false), /rejected/);
    assert.equal(ctrlRace.getState().events.length, 0);
    assert.equal(ctrlRace.getState().invalidatedReason, "auth_rejected");

    // Reconnect Cloud, then verify default disconnectActiveConnection() purges Keychain secret & cached events.
    rejectCloudPatch401 = false;
    await ctrlRace.switchToCloud({
      rawUrl: "https://calendar.example.com",
      rawOwnerSecret: OWNER_SECRET_ALPHA,
    });
    assert.notEqual(await vault.getCloudOwnerSecret("https://calendar.example.com"), null);
    await ctrlRace.disconnectActiveConnection();
    assert.equal(await vault.getCloudOwnerSecret("https://calendar.example.com"), null);
    assert.equal(ctrlRace.getState().activeTarget, null);
    await ctrlRace.close();

    // Late resetRequired delta against stale cursor must NOT wipe a newer recovered snapshot.
    const lateResetDb = await LocalCalendarDatabase.open(
      NodeSqliteDriver.openInDirectory(dir, "late-reset-check.db"),
    );
    await lateResetDb.replaceBootstrapSnapshot({
      accounts: [makeAccountFixture({ id: "c-fresh", changeSeq: "30" })],
      calendars: [],
      events: [],
      cursor: "30",
      serverTimeIso: "2026-12-24T20:10:00.000Z",
    });
    await assert.rejects(
      lateResetDb.applyCloudDelta(
        {
          accounts: [],
          calendars: [],
          events: [],
          deletedEventIds: [],
          cursor: "5",
          resetRequired: true,
          serverTimeIso: "2026-12-24T20:09:00.000Z",
        },
        { expectedCursor: "20" },
      ),
      StaleSnapshotError,
    );
    assert.equal((await lateResetDb.listAccounts()).length, 1);
    await lateResetDb.close();

    // Stalled response body after headers arrive still aborts via timeoutMs.
    await assert.rejects(
      probeCloudBootstrap({
        origin: "https://calendar.example.com",
        ownerSecret: OWNER_SECRET_ALPHA,
        timeoutMs: 30,
        fetchImpl: async (_url, init) => {
          const stream = new ReadableStream({
            start(streamCtrl) {
              init?.signal?.addEventListener("abort", () => {
                streamCtrl.error(new Error("Body read aborted by timeout"));
              });
            },
          });
          return new Response(stream, { status: 200 });
        },
      }),
      /Body read aborted by timeout/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

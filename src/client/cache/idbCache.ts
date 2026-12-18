import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type {
  AccountRecord,
  BootstrapResponse,
  CalendarEventRecord,
  DeltasResponse,
  SubCalendarRecord,
} from "../../types/calendar";

export const DAVECAL_IDB_NAME = "davecal-cache";
export const DAVECAL_IDB_VERSION = 1;

export interface CacheMetaRecord {
  key: "snapshot";
  cursor: string | null;
  lastSyncedAt: string | null;
  updatedAt: string;
}

export interface DavecalCacheDbSchema extends DBSchema {
  accounts: {
    key: string;
    value: AccountRecord;
  };
  calendars: {
    key: string;
    value: SubCalendarRecord;
  };
  events: {
    key: string;
    value: CalendarEventRecord;
  };
  meta: {
    key: "snapshot";
    value: CacheMetaRecord;
  };
}

export interface PersistedCacheSnapshot {
  accounts: AccountRecord[];
  calendars: SubCalendarRecord[];
  events: CalendarEventRecord[];
  cursor: string | null;
  lastSyncedAt: string | null;
}

export interface ConfirmedRecordChanges {
  accounts?: AccountRecord[];
  calendars?: SubCalendarRecord[];
  upsertEvents?: CalendarEventRecord[];
  deleteEventIds?: string[];
}

export interface CachePersistence {
  loadSnapshot(): Promise<PersistedCacheSnapshot | null>;
  replaceSnapshot(snapshot: BootstrapResponse, lastSyncedAt: string): Promise<void>;
  applyDelta(delta: DeltasResponse, lastSyncedAt: string): Promise<void>;
  commitRecords(changes: ConfirmedRecordChanges): Promise<void>;
  clear(): Promise<void>;
  setRecoveryProvider?(provider: () => BootstrapResponse | null): void;
  hasPendingWriteFailure?(): boolean;
}

export interface CreateIdbPersistenceOptions {
  getRecoverySnapshot?: () => BootstrapResponse | null;
  openDb?: () => Promise<IDBPDatabase<DavecalCacheDbSchema> | null>;
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

async function writeSnapshotTransaction(
  db: IDBPDatabase<DavecalCacheDbSchema>,
  snapshot: BootstrapResponse,
  lastSyncedAt: string,
): Promise<void> {
  const tx = db.transaction(["accounts", "calendars", "events", "meta"], "readwrite", {
    durability: "relaxed",
  });
  const accountsStore = tx.objectStore("accounts");
  const calendarsStore = tx.objectStore("calendars");
  const eventsStore = tx.objectStore("events");
  const metaStore = tx.objectStore("meta");

  await Promise.all([
    accountsStore.clear(),
    calendarsStore.clear(),
    eventsStore.clear(),
  ]);

  const ops: Promise<unknown>[] = [];
  for (const account of snapshot.accounts) {
    ops.push(accountsStore.put(account));
  }
  for (const calendar of snapshot.calendars) {
    ops.push(calendarsStore.put(calendar));
  }
  for (const event of snapshot.events) {
    if (event.deletedAt === null) {
      ops.push(eventsStore.put(event));
    }
  }
  ops.push(
    metaStore.put({
      key: "snapshot",
      cursor: snapshot.cursor,
      lastSyncedAt,
      updatedAt: snapshot.serverTimeIso,
    }),
  );
  await Promise.all(ops);
  await tx.done;
}

export function createIdbPersistence(
  dbName = DAVECAL_IDB_NAME,
  options: CreateIdbPersistenceOptions = {},
): CachePersistence {
  let dbPromise: Promise<IDBPDatabase<DavecalCacheDbSchema> | null> | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let epoch = 0;
  let needsSnapshotRebuild = false;
  let needsClear = false;
  let recoveryProvider = options.getRecoverySnapshot;

  async function getDb(): Promise<IDBPDatabase<DavecalCacheDbSchema> | null> {
    if (options.openDb) {
      try {
        return await options.openDb();
      } catch {
        return null;
      }
    }
    if (!hasIndexedDb()) {
      return null;
    }
    if (!dbPromise) {
      dbPromise = openDB<DavecalCacheDbSchema>(dbName, DAVECAL_IDB_VERSION, {
        upgrade(database) {
          if (!database.objectStoreNames.contains("accounts")) {
            database.createObjectStore("accounts", { keyPath: "id" });
          }
          if (!database.objectStoreNames.contains("calendars")) {
            database.createObjectStore("calendars", { keyPath: "id" });
          }
          if (!database.objectStoreNames.contains("events")) {
            database.createObjectStore("events", { keyPath: "id" });
          }
          if (!database.objectStoreNames.contains("meta")) {
            database.createObjectStore("meta", { keyPath: "key" });
          }
        },
        blocking() {
          dbPromise?.then((db) => db?.close()).catch(() => {});
          dbPromise = null;
        },
        terminated() {
          dbPromise = null;
        },
      }).catch(() => {
        dbPromise = null;
        throw new Error("IndexedDB unavailable");
      });
    }
    try {
      return await dbPromise;
    } catch {
      return null;
    }
  }

  function enqueueWrite(
    expectedEpoch: number,
    mode: "full" | "incremental" | "clear",
    task: (db: IDBPDatabase<DavecalCacheDbSchema>) => Promise<void>,
  ): Promise<void> {
    const next = writeChain.then(async () => {
      if (epoch !== expectedEpoch) {
        return;
      }
      const db = await getDb();
      if (!db || epoch !== expectedEpoch) {
        return;
      }

      if (mode === "incremental" && (needsSnapshotRebuild || needsClear)) {
        const recovery = recoveryProvider?.();
        if (!recovery) {
          // Refuse to advance meta.cursor past records that previously failed to hit disk.
          return;
        }
        await writeSnapshotTransaction(db, recovery, recovery.serverTimeIso);
        needsSnapshotRebuild = false;
        needsClear = false;
        return;
      }

      await task(db);
      needsSnapshotRebuild = false;
      if (mode === "clear" || mode === "full") {
        needsClear = false;
      }
    });

    writeChain = next.catch(() => {
      if (epoch === expectedEpoch) {
        if (mode === "clear") {
          needsClear = true;
        } else {
          needsSnapshotRebuild = true;
        }
      }
    });
    return next.catch(() => {});
  }

  return {
    setRecoveryProvider(provider: () => BootstrapResponse | null) {
      recoveryProvider = provider;
    },

    hasPendingWriteFailure(): boolean {
      return needsSnapshotRebuild || needsClear;
    },

    async loadSnapshot(): Promise<PersistedCacheSnapshot | null> {
      if (needsClear) {
        return null;
      }
      const startEpoch = epoch;
      const db = await getDb();
      if (!db || epoch !== startEpoch) {
        return null;
      }
      try {
        const tx = db.transaction(["accounts", "calendars", "events", "meta"], "readonly");
        const [accounts, calendars, events, meta] = await Promise.all([
          tx.objectStore("accounts").getAll(),
          tx.objectStore("calendars").getAll(),
          tx.objectStore("events").getAll(),
          tx.objectStore("meta").get("snapshot"),
        ]);
        await tx.done;
        if (epoch !== startEpoch || needsClear) {
          return null;
        }
        if (!meta && accounts.length === 0 && calendars.length === 0 && events.length === 0) {
          return null;
        }
        return {
          accounts,
          calendars,
          events: events.filter((event) => event.deletedAt === null),
          cursor: meta?.cursor ?? null,
          lastSyncedAt: meta?.lastSyncedAt ?? null,
        };
      } catch {
        return null;
      }
    },

    replaceSnapshot(snapshot: BootstrapResponse, lastSyncedAt: string): Promise<void> {
      const expectedEpoch = epoch;
      return enqueueWrite(expectedEpoch, "full", (db) =>
        writeSnapshotTransaction(db, snapshot, lastSyncedAt),
      );
    },

    applyDelta(delta: DeltasResponse, lastSyncedAt: string): Promise<void> {
      const expectedEpoch = epoch;
      return enqueueWrite(expectedEpoch, "incremental", async (db) => {
        const tx = db.transaction(["accounts", "calendars", "events", "meta"], "readwrite", {
          durability: "relaxed",
        });
        const accountsStore = tx.objectStore("accounts");
        const calendarsStore = tx.objectStore("calendars");
        const eventsStore = tx.objectStore("events");
        const metaStore = tx.objectStore("meta");

        const ops: Promise<unknown>[] = [];
        for (const account of delta.accounts) {
          ops.push(accountsStore.put(account));
        }
        for (const calendar of delta.calendars) {
          ops.push(calendarsStore.put(calendar));
        }
        for (const event of delta.events) {
          if (event.deletedAt !== null) {
            ops.push(eventsStore.delete(event.id));
          } else {
            ops.push(eventsStore.put(event));
          }
        }
        for (const deletedId of delta.deletedEventIds) {
          ops.push(eventsStore.delete(deletedId));
        }
        ops.push(
          metaStore.put({
            key: "snapshot",
            cursor: delta.cursor,
            lastSyncedAt,
            updatedAt: delta.serverTimeIso,
          }),
        );
        await Promise.all(ops);
        await tx.done;
      });
    },

    commitRecords(changes: ConfirmedRecordChanges): Promise<void> {
      const hasWork =
        (changes.accounts?.length ?? 0) > 0 ||
        (changes.calendars?.length ?? 0) > 0 ||
        (changes.upsertEvents?.length ?? 0) > 0 ||
        (changes.deleteEventIds?.length ?? 0) > 0;
      if (!hasWork) {
        return Promise.resolve();
      }
      const expectedEpoch = epoch;
      return enqueueWrite(expectedEpoch, "incremental", async (db) => {
        const tx = db.transaction(["accounts", "calendars", "events"], "readwrite", {
          durability: "relaxed",
        });
        const accountsStore = tx.objectStore("accounts");
        const calendarsStore = tx.objectStore("calendars");
        const eventsStore = tx.objectStore("events");

        const ops: Promise<unknown>[] = [];
        for (const account of changes.accounts ?? []) {
          ops.push(accountsStore.put(account));
        }
        for (const calendar of changes.calendars ?? []) {
          ops.push(calendarsStore.put(calendar));
        }
        for (const event of changes.upsertEvents ?? []) {
          if (event.deletedAt !== null) {
            ops.push(eventsStore.delete(event.id));
          } else {
            ops.push(eventsStore.put(event));
          }
        }
        for (const deletedId of changes.deleteEventIds ?? []) {
          ops.push(eventsStore.delete(deletedId));
        }
        await Promise.all(ops);
        await tx.done;
      });
    },

    clear(): Promise<void> {
      epoch += 1;
      needsSnapshotRebuild = false;
      needsClear = true;
      const expectedEpoch = epoch;
      return enqueueWrite(expectedEpoch, "clear", async (db) => {
        const tx = db.transaction(["accounts", "calendars", "events", "meta"], "readwrite", {
          durability: "relaxed",
        });
        await Promise.all([
          tx.objectStore("accounts").clear(),
          tx.objectStore("calendars").clear(),
          tx.objectStore("events").clear(),
          tx.objectStore("meta").clear(),
        ]);
        await tx.done;
      });
    },
  };
}

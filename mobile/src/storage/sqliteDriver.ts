import type * as ExpoSQLite from "expo-sqlite";

export type SqliteBindValue = string | number | null;

export interface SqliteRunResult {
  changes: number;
  lastInsertRowId: number;
}

export interface SqliteExecutor {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult>;
  getFirst<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqliteBindValue[],
  ): Promise<T | null>;
  getAll<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqliteBindValue[],
  ): Promise<T[]>;
}

export interface SqliteDriver extends SqliteExecutor {
  readonly databaseName: string;
  withTransaction<T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type SqliteDriverOpener = (databaseName: string) => Promise<SqliteDriver>;

export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

export interface ExpoSqliteDatabaseLike {
  execAsync(source: string): Promise<void>;
  runAsync(
    source: string,
    params: ExpoSQLite.SQLiteBindParams,
  ): Promise<{ changes: number; lastInsertRowId: number }>;
  getFirstAsync<T>(source: string, params: ExpoSQLite.SQLiteBindParams): Promise<T | null>;
  getAllAsync<T>(source: string, params: ExpoSQLite.SQLiteBindParams): Promise<T[]>;
  closeAsync(): Promise<void>;
}

interface SharedExpoCore {
  readonly databaseName: string;
  readonly db: ExpoSqliteDatabaseLike;
  readonly mutex: AsyncMutex;
  refCount: number;
}

const sharedExpoCores = new Map<string, Promise<SharedExpoCore>>();

function loadExpoSqliteModule(): typeof ExpoSQLite {
  return require("expo-sqlite") as typeof ExpoSQLite;
}

async function initializeExpoDatabaseConnection(db: ExpoSqliteDatabaseLike): Promise<void> {
  await db.execAsync(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  const fkCheck = await db.getFirstAsync<{ foreign_keys?: number }>(
    "PRAGMA foreign_keys",
    [],
  );
  if (fkCheck && typeof fkCheck.foreign_keys === "number" && fkCheck.foreign_keys !== 1) {
    throw new Error("SQLite failed to enable PRAGMA foreign_keys = ON");
  }
}

function createDirectExecutor(db: ExpoSqliteDatabaseLike): SqliteExecutor {
  return {
    async exec(sql: string): Promise<void> {
      await db.execAsync(sql);
    },
    async run(sql: string, params: readonly SqliteBindValue[] = []): Promise<SqliteRunResult> {
      const res = await db.runAsync(sql, [...params]);
      return {
        changes: Number(res.changes ?? 0),
        lastInsertRowId: Number(res.lastInsertRowId ?? 0),
      };
    },
    async getFirst<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly SqliteBindValue[] = [],
    ): Promise<T | null> {
      return db.getFirstAsync<T>(sql, [...params]);
    },
    async getAll<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly SqliteBindValue[] = [],
    ): Promise<T[]> {
      return db.getAllAsync<T>(sql, [...params]);
    },
  };
}

export class ExpoSqliteDriver implements SqliteDriver {
  readonly databaseName: string;
  private readonly core: SharedExpoCore;
  private readonly direct: SqliteExecutor;
  private readonly registryKey: string | null;
  private closed = false;

  private constructor(core: SharedExpoCore, registryKey: string | null) {
    this.databaseName = core.databaseName;
    this.core = core;
    this.direct = createDirectExecutor(core.db);
    this.registryKey = registryKey;
  }

  static async open(databaseName: string, directory?: string): Promise<ExpoSqliteDriver> {
    const trimmed = databaseName.trim();
    if (!trimmed || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
      throw new Error(`Unsafe SQLite database filename: "${databaseName}"`);
    }
    const registryKey = `${directory ?? "<default>"}::${trimmed}`;
    let corePromise = sharedExpoCores.get(registryKey);
    if (!corePromise) {
      corePromise = (async () => {
        const expoSqlite = loadExpoSqliteModule();
        const db = directory
          ? await expoSqlite.openDatabaseAsync(trimmed, undefined, directory)
          : await expoSqlite.openDatabaseAsync(trimmed);
        await initializeExpoDatabaseConnection(db);
        return {
          databaseName: trimmed,
          db,
          mutex: new AsyncMutex(),
          refCount: 0,
        };
      })();
      sharedExpoCores.set(registryKey, corePromise);
    }

    let core: SharedExpoCore;
    try {
      core = await corePromise;
    } catch (err) {
      if (sharedExpoCores.get(registryKey) === corePromise) {
        sharedExpoCores.delete(registryKey);
      }
      throw err;
    }
    core.refCount += 1;
    return new ExpoSqliteDriver(core, registryKey);
  }

  static async fromDatabase(
    db: ExpoSqliteDatabaseLike,
    databaseName = "custom.db",
  ): Promise<ExpoSqliteDriver> {
    await initializeExpoDatabaseConnection(db);
    const core: SharedExpoCore = {
      databaseName,
      db,
      mutex: new AsyncMutex(),
      refCount: 1,
    };
    return new ExpoSqliteDriver(core, null);
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error(`SQLite driver "${this.databaseName}" is closed`);
    }
  }

  async exec(sql: string): Promise<void> {
    this.ensureOpen();
    return this.core.mutex.runExclusive(async () => {
      this.ensureOpen();
      await this.direct.exec(sql);
    });
  }

  async run(sql: string, params: readonly SqliteBindValue[] = []): Promise<SqliteRunResult> {
    this.ensureOpen();
    return this.core.mutex.runExclusive(async () => {
      this.ensureOpen();
      return this.direct.run(sql, params);
    });
  }

  async getFirst<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly SqliteBindValue[] = [],
  ): Promise<T | null> {
    this.ensureOpen();
    return this.core.mutex.runExclusive(async () => {
      this.ensureOpen();
      return this.direct.getFirst<T>(sql, params);
    });
  }

  async getAll<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly SqliteBindValue[] = [],
  ): Promise<T[]> {
    this.ensureOpen();
    return this.core.mutex.runExclusive(async () => {
      this.ensureOpen();
      return this.direct.getAll<T>(sql, params);
    });
  }

  async withTransaction<T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    this.ensureOpen();
    return this.core.mutex.runExclusive(async () => {
      this.ensureOpen();
      await this.direct.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn(this.direct);
        await this.direct.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          await this.direct.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure on an already-aborted transaction.
        }
        throw err;
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.core.mutex.runExclusive(async () => {
      this.core.refCount = Math.max(0, this.core.refCount - 1);
      if (this.core.refCount === 0) {
        if (this.registryKey) {
          sharedExpoCores.delete(this.registryKey);
        }
        await this.core.db.closeAsync();
      }
    });
  }
}

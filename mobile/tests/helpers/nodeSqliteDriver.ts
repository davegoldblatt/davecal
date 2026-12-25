import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  AsyncMutex,
  type SqliteBindValue,
  type SqliteDriver,
  type SqliteDriverOpener,
  type SqliteExecutor,
  type SqliteRunResult,
} from "../../src/storage/sqliteDriver";

interface SharedNodeSqliteCore {
  readonly databaseName: string;
  readonly filePath: string;
  readonly db: DatabaseSync;
  readonly mutex: AsyncMutex;
  refCount: number;
}

const sharedNodeCores = new Map<string, SharedNodeSqliteCore>();

function toNodeInputParams(params: readonly SqliteBindValue[] = []): SQLInputValue[] {
  return params.map((value) => {
    if (value === null || typeof value === "string" || typeof value === "number") {
      return value;
    }
    throw new TypeError(`Unsupported SQLite bind parameter type: ${typeof value}`);
  });
}

function createDirectNodeExecutor(db: DatabaseSync): SqliteExecutor {
  return {
    async exec(sql: string): Promise<void> {
      db.exec(sql);
    },
    async run(sql: string, params: readonly SqliteBindValue[] = []): Promise<SqliteRunResult> {
      const stmt = db.prepare(sql);
      const res = stmt.run(...toNodeInputParams(params));
      return {
        changes: Number(res.changes ?? 0),
        lastInsertRowId: Number(res.lastInsertRowid ?? 0),
      };
    },
    async getFirst<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly SqliteBindValue[] = [],
    ): Promise<T | null> {
      const stmt = db.prepare(sql);
      const row = stmt.get(...toNodeInputParams(params)) as Record<string, unknown> | undefined;
      return row ? ({ ...row } as T) : null;
    },
    async getAll<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly SqliteBindValue[] = [],
    ): Promise<T[]> {
      const stmt = db.prepare(sql);
      const rows = stmt.all(...toNodeInputParams(params)) as Array<Record<string, unknown>>;
      return rows.map((row) => ({ ...row }) as T);
    },
  };
}

export class NodeSqliteDriver implements SqliteDriver {
  readonly databaseName: string;
  private readonly core: SharedNodeSqliteCore;
  private readonly direct: SqliteExecutor;
  private closed = false;

  private constructor(core: SharedNodeSqliteCore) {
    this.databaseName = core.databaseName;
    this.core = core;
    this.direct = createDirectNodeExecutor(core.db);
  }

  static openInDirectory(directory: string, databaseName: string): NodeSqliteDriver {
    fs.mkdirSync(directory, { recursive: true });
    const trimmed = databaseName.trim();
    if (!trimmed || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
      throw new Error(`Unsafe SQLite filename: "${databaseName}"`);
    }
    const filePath = path.resolve(directory, trimmed);
    let core = sharedNodeCores.get(filePath);
    if (!core) {
      const db = new DatabaseSync(filePath);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
      if (!fkRow || Number(fkRow.foreign_keys) !== 1) {
        db.close();
        throw new Error("NodeSqliteDriver failed to enable PRAGMA foreign_keys = ON");
      }
      core = {
        databaseName: trimmed,
        filePath,
        db,
        mutex: new AsyncMutex(),
        refCount: 0,
      };
      sharedNodeCores.set(filePath, core);
    }
    core.refCount += 1;
    return new NodeSqliteDriver(core);
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error(`NodeSqliteDriver "${this.databaseName}" is closed`);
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
          // Ignore rollback failure on already-aborted transaction.
        }
        throw err;
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.core.mutex.runExclusive(async () => {
      this.core.refCount = Math.max(0, this.core.refCount - 1);
      if (this.core.refCount === 0) {
        sharedNodeCores.delete(this.core.filePath);
        this.core.db.close();
      }
    });
  }
}

export function createNodeSqliteOpener(directory: string): SqliteDriverOpener {
  return async (databaseName: string) => NodeSqliteDriver.openInDirectory(directory, databaseName);
}

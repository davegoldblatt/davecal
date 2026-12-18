import { mkdirSync } from "node:fs";
import path from "node:path";
import { PGlite, type Transaction as PGliteTransaction } from "@electric-sql/pglite";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { runMigrations } from "./migrations";

export interface QueryResult<T extends Record<string, unknown> = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbExecutor {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<T>>;
}

export interface TransactionOptions {
  isolationLevel?: "read_committed" | "repeatable_read";
  readOnly?: boolean;
}

export interface DbClient extends DbExecutor {
  readonly driver: "pg" | "pglite";
  withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>, options?: TransactionOptions): Promise<T>;
  tryAcquireRemoteSessionLock(lockKey: number): Promise<(() => Promise<void>) | null>;
  close(): Promise<void>;
}

const GLOBAL_WRITE_SEQ_LOCK_KEY = 553001;

export async function acquireGlobalSeqLock(tx: DbExecutor): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock($1)", [GLOBAL_WRITE_SEQ_LOCK_KEY]);
}

function buildPgBeginSql(options?: TransactionOptions): string {
  if (!options?.isolationLevel && !options?.readOnly) {
    return "BEGIN";
  }
  const iso = options.isolationLevel === "repeatable_read" ? "REPEATABLE READ" : "READ COMMITTED";
  const access = options.readOnly ? "READ ONLY" : "READ WRITE";
  return `BEGIN ISOLATION LEVEL ${iso} ${access}`;
}

function buildPgliteIsolationSql(options?: TransactionOptions): string | null {
  if (!options?.isolationLevel && !options?.readOnly) {
    return null;
  }
  const iso = options.isolationLevel === "repeatable_read" ? "REPEATABLE READ" : "READ COMMITTED";
  const access = options.readOnly ? "READ ONLY" : "READ WRITE";
  return `SET TRANSACTION ISOLATION LEVEL ${iso} ${access}`;
}

class PgDbClient implements DbClient {
  readonly driver = "pg" as const;
  private readonly pool: Pool;
  private migrationPromise: Promise<void> | null = null;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
    });
  }

  async ensureMigrated(): Promise<void> {
    if (!this.migrationPromise) {
      this.migrationPromise = (async () => {
        // Fast lock-free check uses pool.query directly; only checkout a dedicated client if DDL is needed.
        await runMigrations({
          query: async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            if (sql === "BEGIN") {
              throw new Error("__NEEDS_DEDICATED_CLIENT__");
            }
            const res = await this.pool.query<T & QueryResultRow>(sql, params);
            return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
          },
        }).catch(async (err) => {
          if (!(err instanceof Error && err.message === "__NEEDS_DEDICATED_CLIENT__")) {
            throw err;
          }
          const client = await this.pool.connect();
          try {
            await runMigrations({
              query: async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
                const res = await client.query<T & QueryResultRow>(sql, params);
                return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
              },
            });
          } finally {
            client.release();
          }
        });
      })().catch((err) => {
        this.migrationPromise = null;
        throw err;
      });
    }
    await this.migrationPromise;
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    await this.ensureMigrated();
    const res = await this.pool.query<T & QueryResultRow>(sql, params);
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  }

  async withTransaction<T>(
    fn: (tx: DbExecutor) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    await this.ensureMigrated();
    const client = await this.pool.connect();
    try {
      await client.query(buildPgBeginSql(options));
      const txExec: DbExecutor = {
        query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const res = await client.query<R & QueryResultRow>(sql, params);
          return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
        },
      };
      const result = await fn(txExec);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback failure so original error propagates cleanly.
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async tryAcquireRemoteSessionLock(lockKey: number): Promise<(() => Promise<void>) | null> {
    await this.ensureMigrated();
    const client: PoolClient = await this.pool.connect();
    try {
      // Open an explicit transaction and use `pg_try_advisory_xact_lock` rather than session-level
      // `pg_try_advisory_lock`: under Neon's `-pooler` (PgBouncer transaction pooling), an open
      // transaction pins the backend Postgres PID for the lifetime of the lock and guarantees automatic
      // release on COMMIT, ROLLBACK, or serverless function termination.
      await client.query("BEGIN");
      const res = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock($1) AS acquired",
        [lockKey],
      );
      if (!res.rows[0]?.acquired) {
        try {
          await client.query("ROLLBACK");
        } finally {
          client.release();
        }
        return null;
      }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          await client.query("COMMIT");
        } catch {
          try {
            await client.query("ROLLBACK");
          } catch {
            // Ignore rollback error during teardown.
          }
        } finally {
          client.release();
        }
      };
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback failure on failed lock acquisition.
      }
      client.release();
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

class PGliteDbClient implements DbClient {
  readonly driver = "pglite" as const;
  private readonly pglite: PGlite;
  private migrationPromise: Promise<void> | null = null;

  constructor(pglite: PGlite) {
    this.pglite = pglite;
  }

  async ensureMigrated(): Promise<void> {
    if (!this.migrationPromise) {
      this.migrationPromise = runMigrations({
        query: async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const res = await this.pglite.query<T>(sql, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
      }).catch((err) => {
        this.migrationPromise = null;
        throw err;
      });
    }
    await this.migrationPromise;
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    await this.ensureMigrated();
    const res = await this.pglite.query<T>(sql, params);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  }

  async withTransaction<T>(
    fn: (tx: DbExecutor) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    await this.ensureMigrated();
    return this.pglite.transaction(async (tx: PGliteTransaction) => {
      const isolationSql = buildPgliteIsolationSql(options);
      if (isolationSql) {
        await tx.query(isolationSql);
      }
      const txExec: DbExecutor = {
        query: async <R extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const res = await tx.query<R>(sql, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
      };
      return fn(txExec);
    });
  }

  async tryAcquireRemoteSessionLock(_lockKey: number): Promise<(() => Promise<void>) | null> {
    // PGlite uses a single database session; callers rely on the in-process per-account mutex.
    return async () => {};
  }

  async close(): Promise<void> {
    await this.pglite.close();
  }
}

export async function createDbClient(options?: {
  databaseUrl?: string;
  pgliteDataDir?: string;
  ephemeral?: boolean;
}): Promise<DbClient> {
  const databaseUrl = options?.databaseUrl ?? process.env.DATABASE_URL;
  if (databaseUrl && databaseUrl.trim().length > 0 && !options?.ephemeral) {
    const client = new PgDbClient(databaseUrl.trim());
    await client.ensureMigrated();
    return client;
  }
  let pglite: PGlite;
  if (options?.ephemeral) {
    pglite = new PGlite();
  } else {
    const dataDir =
      options?.pgliteDataDir ??
      process.env.DAVECAL_PGLITE_DIR ??
      path.resolve(process.cwd(), ".data/pglite");
    mkdirSync(dataDir, { recursive: true });
    pglite = new PGlite(dataDir);
  }
  const client = new PGliteDbClient(pglite);
  await client.ensureMigrated();
  return client;
}

declare global {
  var __davecalDbClientPromise: Promise<DbClient> | undefined;
}

export function getDb(): Promise<DbClient> {
  if (!globalThis.__davecalDbClientPromise) {
    globalThis.__davecalDbClientPromise = createDbClient().catch((err) => {
      globalThis.__davecalDbClientPromise = undefined;
      throw err;
    });
  }
  return globalThis.__davecalDbClientPromise;
}

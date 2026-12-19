import { Database, type Statement } from "bun:sqlite"
import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"

import type {
  SqliteDatabase,
  SqliteExecutor,
  SqliteValue,
} from "@earendil-works/chord/sqlite"

const DEFAULT_WAL_AUTO_CHECKPOINT_PAGES = 1_000
const DEFAULT_BUSY_TIMEOUT_MS = 5_000
const STATEMENT_CACHE_LIMIT = 256
const ignore = () => {}

export interface OpenBunSqliteOptions {
  mode?: "read-write" | "read-only" | undefined
  busyTimeoutMs?: number | undefined
  walAutoCheckpointPages?: number | undefined
  synchronous?: "FULL" | "NORMAL" | undefined
}

/**
 * Runs operations in call order. An operation starts immediately when nothing
 * is running or waiting; otherwise it waits for everything before it.
 */
class SerialOperationQueue {
  private tail: Promise<void> = Promise.resolve()
  private pending = 0

  run<T>(operation: () => T): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation)
    try {
      return Promise.resolve(operation())
    } catch (error) {
      return Promise.reject(error)
    }
  }

  runAsync<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation)
    this.pending += 1
    const { promise: barrier, resolve: releaseBarrier } =
      Promise.withResolvers<void>()
    this.tail = barrier
    let started: Promise<T>
    try {
      started = operation()
    } catch (error) {
      started = Promise.reject(error)
    }
    return started.finally(() => {
      this.pending -= 1
      releaseBarrier()
    })
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    this.pending += 1
    const settled = this.tail.then(operation).finally(() => {
      this.pending -= 1
    })
    this.tail = settled.then(ignore, ignore)
    return settled
  }
}

abstract class BunSqliteExecutor implements SqliteExecutor {
  protected readonly database: Database
  protected readonly statements: Map<string, Statement>

  constructor(database: Database, statements: Map<string, Statement>) {
    this.database = database
    this.statements = statements
  }

  exec(sql: string): Promise<void> {
    return this.runOperation(() => {
      this.database.run(sql)
    })
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.runOperation(() => {
      this.statement(sql).run(...params)
    })
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.runOperation(() => this.statement(sql).run(...params).changes)
  }

  get<T extends object>(
    sql: string,
    ...params: SqliteValue[]
  ): Promise<T | undefined> {
    return this.runOperation(
      () => (this.statement(sql).get(...params) as T | null) ?? undefined,
    )
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.runOperation(() => this.statement(sql).all(...params) as T[])
  }

  protected abstract runOperation<T>(operation: () => T): Promise<T>

  private statement(sql: string): Statement {
    const existing = this.statements.get(sql)
    if (existing !== undefined) {
      if (this.statements.size > STATEMENT_CACHE_LIMIT / 2) {
        this.statements.delete(sql)
        this.statements.set(sql, existing)
      }
      return existing
    }
    const prepared = this.database.prepare(sql)
    this.statements.set(sql, prepared)
    if (this.statements.size > STATEMENT_CACHE_LIMIT) {
      const oldest = this.statements.keys().next().value
      if (oldest !== undefined) {
        this.statements.get(oldest)?.finalize()
        this.statements.delete(oldest)
      }
    }
    return prepared
  }
}

class BunSqliteTransaction extends BunSqliteExecutor {
  private readonly scope: { active: boolean }

  constructor(
    database: Database,
    statements: Map<string, Statement>,
    scope: { active: boolean },
  ) {
    super(database, statements)
    this.scope = scope
  }

  protected async runOperation<T>(operation: () => T): Promise<T> {
    if (!this.scope.active)
      throw new Error("SQLite transaction handle is no longer active")
    return operation()
  }
}

/** `SqliteDatabase` adapter backed by Bun's native `bun:sqlite`. */
export class BunSqliteDatabase
  extends BunSqliteExecutor
  implements SqliteDatabase
{
  private readonly access = new SerialOperationQueue()
  private readonly mode: "read-write" | "read-only"
  private readonly defaultSynchronous: "FULL" | "NORMAL"
  private closed = false

  constructor(
    database: Database,
    mode: "read-write" | "read-only",
    defaultSynchronous: "FULL" | "NORMAL" = "FULL",
  ) {
    super(database, new Map())
    this.mode = mode
    this.defaultSynchronous = defaultSynchronous
  }

  transaction<T>(
    callback: (transaction: SqliteExecutor) => Promise<T>,
  ): Promise<T> {
    return this.access.runAsync(async () => {
      this.database.run(this.mode === "read-only" ? "BEGIN" : "BEGIN IMMEDIATE")
      const scope = { active: true }
      try {
        const result = await callback(
          new BunSqliteTransaction(this.database, this.statements, scope),
        )
        scope.active = false
        this.database.run("COMMIT")
        return result
      } catch (error) {
        scope.active = false
        try {
          this.database.run("ROLLBACK")
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "SQLite transaction failed and rollback failed",
          )
        }
        throw error
      }
    })
  }

  /**
   * Executes `fn` with `PRAGMA synchronous = FULL` so all WAL frames up to and
   * including commits inside `fn` are `fdatasync`ed to disk, then restores the
   * connection's configured `synchronous` mode.
   */
  async withFullSync<T>(fn: () => Promise<T>): Promise<T> {
    if (this.mode === "read-only" || this.defaultSynchronous === "FULL") {
      return fn()
    }
    await this.exec("PRAGMA synchronous = FULL")
    try {
      return await fn()
    } finally {
      await this.exec(`PRAGMA synchronous = ${this.defaultSynchronous}`)
    }
  }

  close(): Promise<void> {
    return this.access.run(() => {
      if (this.closed) return
      this.closed = true
      for (const statement of this.statements.values()) statement.finalize()
      this.statements.clear()
      try {
        if (this.mode === "read-write") {
          // Ensure the final checkpoint flushes durably to physical storage
          // before the host publishes a reply or exits.
          this.database.run(
            "PRAGMA synchronous = FULL; PRAGMA wal_checkpoint(TRUNCATE);",
          )
        }
      } finally {
        this.database.close()
      }
    })
  }

  protected runOperation<T>(operation: () => T): Promise<T> {
    return this.access.run(operation)
  }
}

/** Open and configure a Bun-backed SQLite database facade for Durable storage. */
export async function openBunSqliteDatabase(
  file: string,
  options: OpenBunSqliteOptions = {},
): Promise<BunSqliteDatabase> {
  const checkpointPages =
    options.walAutoCheckpointPages ?? DEFAULT_WAL_AUTO_CHECKPOINT_PAGES
  const timeout = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
  if (options.mode === "read-only") {
    const database = new Database(file, { readonly: true })
    database.run(`PRAGMA busy_timeout = ${timeout}`)
    return new BunSqliteDatabase(database, "read-only")
  }
  if (file !== ":memory:") await mkdir(dirname(file), { recursive: true })
  const synchronous = options.synchronous ?? "FULL"
  const database = new Database(file, { create: true })
  const adapter = new BunSqliteDatabase(database, "read-write", synchronous)
  try {
    const mode = database
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode")
      .get()?.journal_mode
    // Persist WAL header to page 1 under SQLite's default synchronous=FULL
    // before applying any caller-requested synchronous setting.
    if (mode !== "wal") database.run("PRAGMA journal_mode = WAL;")
    database.run(
      `PRAGMA busy_timeout = ${timeout}; PRAGMA synchronous = ${synchronous}; PRAGMA wal_autocheckpoint = ${checkpointPages};`,
    )
    return adapter
  } catch (error) {
    try {
      await adapter.close()
    } catch {
      // Preserve the configuration failure.
    }
    throw error
  }
}

import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"

import type {
  SqliteDatabase,
  SqliteExecutor,
  SqliteValue,
} from "@earendil-works/chord/sqlite"
import { SQL } from "bun"

export interface OpenBunSqliteOptions {
  mode?: "read-write" | "read-only"
  busyTimeoutMs?: number
  walAutoCheckpointPages?: number
  synchronous?: "FULL" | "NORMAL"
}

// Chord owns the transcript schema and supplies the statements and bindings.
class Executor implements SqliteExecutor {
  constructor(
    protected readonly client: SQL,
    protected readonly execute: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {}
  exec(sql: string) {
    return this.run(sql)
  }

  run(sql: string, ...params: SqliteValue[]) {
    return this.execute(async () => {
      await this.client.unsafe(sql, params)
    })
  }

  runCounted(sql: string, ...params: SqliteValue[]) {
    return this.execute(async () => {
      await this.client.unsafe(sql, params)
      const [row] = await this.client<{ n: number }[]>`SELECT changes() AS n`
      return row!.n
    })
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]) {
    return this.execute(
      async () => (await this.client.unsafe<T[]>(sql, params))[0],
    )
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]) {
    return this.execute(async () =>
      Array.from(await this.client.unsafe<T[]>(sql, params)),
    )
  }
}

export class BunSqliteDatabase extends Executor implements SqliteDatabase {
  constructor(
    client: SQL,
    private readonly options: OpenBunSqliteOptions,
  ) {
    // A transaction holds this connection across all awaits in the SDK callback.
    let tail = Promise.resolve()
    super(client, (fn) => {
      const result = tail.then(fn)
      tail = result.then(
        () => {},
        () => {},
      )
      return result
    })
  }

  transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>) {
    return this.execute(async () => {
      await this.client.unsafe(
        this.options.mode === "read-only" ? "BEGIN" : "BEGIN IMMEDIATE",
      )
      let active = true
      const tx = new Executor(this.client, async (fn) => {
        if (!active)
          throw new Error("SQLite transaction handle is no longer active")
        return fn()
      })
      try {
        const result = await callback(tx)
        active = false
        await this.client.unsafe("COMMIT")
        return result
      } catch (error) {
        active = false
        await this.client.unsafe("ROLLBACK")
        throw error
      }
    })
  }

  async withFullSync<T>(fn: () => Promise<T>): Promise<T> {
    if (
      this.options.mode === "read-only" ||
      this.options.synchronous !== "NORMAL"
    )
      return fn()
    await this.exec("PRAGMA synchronous=FULL")
    try {
      return await fn()
    } finally {
      await this.exec("PRAGMA synchronous=NORMAL")
    }
  }

  close() {
    return this.execute(async () => {
      try {
        if (this.options.mode !== "read-only")
          await this.client.unsafe(
            "PRAGMA synchronous=FULL; PRAGMA wal_checkpoint(TRUNCATE)",
          )
      } finally {
        await this.client.close()
      }
    })
  }
}

export async function openBunSqliteDatabase(
  file: string,
  options: OpenBunSqliteOptions = {},
) {
  const readonly = options.mode === "read-only"
  if (!readonly && file !== ":memory:")
    await mkdir(dirname(file), { recursive: true })
  const client = new SQL({
    adapter: "sqlite",
    filename: file,
    readonly,
    create: !readonly,
  })
  try {
    await client.unsafe(`PRAGMA busy_timeout=${options.busyTimeoutMs ?? 5000}`)
    if (!readonly)
      await client.unsafe(
        `PRAGMA journal_mode=WAL; PRAGMA synchronous=${options.synchronous ?? "FULL"}; PRAGMA wal_autocheckpoint=${options.walAutoCheckpointPages ?? 1000}`,
      )
    return new BunSqliteDatabase(client, options)
  } catch (error) {
    await client.close()
    throw error
  }
}

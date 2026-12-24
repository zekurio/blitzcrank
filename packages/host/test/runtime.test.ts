import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { SQL } from "bun"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { Effect } from "effect"

import { openBunSqliteDatabase } from "../src/agent/bun-sqlite.ts"
import { JobStore, UncertainActionError } from "../src/jobs.ts"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "blitzcrank-runtime-test-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test("BunSqliteDatabase supports transactions, rollback, undefined misses, and read-only mode", async () => {
  const dir = await makeTempDir()
  const file = path.join(dir, "durable.sqlite")
  const db = await openBunSqliteDatabase(file)
  await db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)")

  await db.transaction(async (tx) => {
    await tx.run("INSERT INTO kv(k, v) VALUES (?, ?)", "a", "1")
    const count = await tx.runCounted(
      "UPDATE kv SET v = ? WHERE k = ?",
      "2",
      "a",
    )
    assert.equal(count, 1)
  })
  assert.deepEqual(
    await db.get<{ v: string }>("SELECT v FROM kv WHERE k = ?", "a"),
    { v: "2" },
  )
  assert.equal(
    await db.get<{ v: string }>("SELECT v FROM kv WHERE k = ?", "missing"),
    undefined,
  )

  await assert.rejects(
    () =>
      db.transaction(async (tx) => {
        await tx.run("INSERT INTO kv(k, v) VALUES (?, ?)", "b", "3")
        throw new Error("boom")
      }),
    /boom/,
  )
  assert.equal(
    await db.get<{ v: string }>("SELECT v FROM kv WHERE k = ?", "b"),
    undefined,
  )
  await db.close()

  const ro = await openBunSqliteDatabase(file, { mode: "read-only" })
  assert.deepEqual(
    await ro.all<{ k: string; v: string }>("SELECT k, v FROM kv"),
    [{ k: "a", v: "2" }],
  )
  await assert.rejects(() => ro.run("DELETE FROM kv"))
  await ro.close()
})

test("JobStore enforces exclusive ownership, versioned schema reopen, and replay safety", async () => {
  const dir = await makeTempDir()
  const dbPath = path.join(dir, "jobs.sqlite")
  const store = await JobStore.open(dbPath)
  try {
    // Second process opening the same journal must fail immediately.
    await assert.rejects(() => JobStore.open(dbPath))

    const job = await Effect.runPromise(
      store.create({ hello: "world" }, "job-1"),
    )
    assert.equal(job.status, "queued")
    assert.deepEqual((await Effect.runPromise(store.get("job-1")))?.payload, {
      hello: "world",
    })

    // Replay-safe action writes result once and replays on subsequent calls.
    let safeCalls = 0
    const first = await Effect.runPromise(
      store.actionEffect(
        job.id,
        "safe-step",
        Effect.sync(() => {
          safeCalls += 1
          return { answer: 42 }
        }),
        { replaySafe: true },
      ),
    )
    const second = await Effect.runPromise(
      store.actionEffect(
        job.id,
        "safe-step",
        Effect.sync(() => {
          safeCalls += 1
          return { answer: 99 }
        }),
        { replaySafe: true },
      ),
    )
    assert.equal(safeCalls, 1)
    assert.deepEqual(first, { answer: 42 })
    assert.deepEqual(second, { answer: 42 })

    // Unsafe action that fails leaves an unresolved intent requiring review.
    await assert.rejects(() =>
      Effect.runPromise(
        store.actionEffect(
          job.id,
          "unsafe-step",
          Effect.fail(new Error("network lost")),
        ),
      ),
    )
    await assert.rejects(
      () =>
        Effect.runPromise(
          store.actionEffect(job.id, "unsafe-step", Effect.succeed("ok")),
        ),
      UncertainActionError,
    )
  } finally {
    await Effect.runPromise(store.close())
  }

  // Reopening must preserve the data and skip applied migrations.
  const reopened = await JobStore.open(dbPath)
  try {
    assert.equal((await Effect.runPromise(reopened.pending())).length, 1)
    assert.deepEqual(
      (await Effect.runPromise(reopened.actions("job-1"))).sort((a, b) =>
        a.key.localeCompare(b.key),
      ),
      [
        { key: "safe-step", completed: true },
        { key: "unsafe-step", completed: false },
      ],
    )
    await assert.rejects(
      Effect.runPromise(
        reopened.actionEffect("job-1", "unsafe-step", Effect.succeed("ok")),
      ),
      UncertainActionError,
    )
  } finally {
    await Effect.runPromise(reopened.close())
  }

  const db = new SQL({ adapter: "sqlite", filename: dbPath, readonly: true })
  try {
    const [row] = await db<
      { total: number }[]
    >`SELECT COUNT(*) AS total FROM __drizzle_migrations`
    const migrations = readMigrationFiles({
      migrationsFolder: path.join(import.meta.dir, "..", "drizzle"),
    })
    assert.ok(migrations.length > 0)
    assert.equal(row?.total, migrations.length)
  } finally {
    await db.close()
  }
})

import { randomUUID } from "node:crypto"

import { SQL } from "bun"
import { and, count, eq, inArray, lte, min, sql } from "drizzle-orm"
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator"
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core"
import {
  SQLiteRemoteSession,
  SqliteRemoteDatabase,
} from "drizzle-orm/sqlite-proxy"
import { Cause, Effect, Semaphore } from "effect"

import { errorKind, logEvent } from "./log.ts"
import { jobs, actions, watches } from "./schema.ts"
import type { JsonValue } from "./services/http.ts"
import {
  MAX_WATCHES_PER_THREAD,
  watchTargetKey,
  watchTtlMs,
  type WatchBaseline,
  type WatchIntent,
  type WatchOutcome,
  type WatchRecord,
  type WatchStatus,
  type WatchThread,
} from "./watch-types.ts"

export type JobStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
export interface Job<T = unknown> {
  id: string
  payload: T
  createdAt: number
  status: JobStatus
  error?: string
}

export class UncertainActionError extends Error {
  constructor(jobId: string, key: string) {
    super(
      `Job ${jobId} action ${key} has an unresolved intent; operator review required`,
    )
  }
}

function json(value: unknown): string {
  const result = JSON.stringify(value)
  if (result === undefined)
    throw new Error("Journal values must be JSON serializable")
  return result
}

const unfinished = sql`${jobs.status} IN ('queued','running','cancelling')`
const active = sql`${watches.status} = 'active'`

function decodeJob({
  id,
  payload,
  createdAt,
  status,
  error,
}: typeof jobs.$inferSelect): Job {
  return {
    id,
    payload: JSON.parse(payload) as unknown,
    createdAt,
    status,
    ...(error === null ? {} : { error }),
  }
}
function decodeWatch({
  source,
  lastPolledAt,
  outcome,
  ...row
}: typeof watches.$inferSelect): WatchRecord {
  return {
    ...row,
    source: JSON.parse(source) as JsonValue,
    ...(lastPolledAt === null ? {} : { lastPolledAt }),
    ...(outcome === null ? {} : { outcome }),
  }
}

// The standalone build embeds the same migration files used in development.
declare const JOURNAL_MIGRATIONS: MigrationMeta[] | undefined

// Drizzle's bun-sql driver speaks PostgreSQL. SQLite proxy accepts positional
// rows from Bun SQL's SQLite adapter, with a single row for get().
async function journal(client: SQL) {
  const dialect = new SQLiteAsyncDialect()
  const session = new SQLiteRemoteSession(
    async (query, params, method) => {
      const rows = await client.unsafe<unknown[][]>(query, params).values()
      return { rows: method === "get" ? rows[0]! : rows }
    },
    dialect,
    undefined,
  )
  const migrations =
    typeof JOURNAL_MIGRATIONS === "undefined"
      ? readMigrationFiles({
          migrationsFolder: `${import.meta.dir}/../drizzle`,
        })
      : JOURNAL_MIGRATIONS
  await dialect.migrate(migrations, session)
  return new SqliteRemoteDatabase("async", dialect, session, undefined)
}

export class JobStore {
  private readonly lock = Semaphore.makeUnsafe(1)
  private constructor(
    private readonly client: SQL,
    private readonly owner: SQL,
    private readonly db: Awaited<ReturnType<typeof journal>>,
  ) {}

  static async open(path: string) {
    const owner = new SQL({
      adapter: "sqlite",
      filename: path + ".owner",
      create: true,
    })
    const client = new SQL({ adapter: "sqlite", filename: path, create: true })
    try {
      // Keep the exclusive lifetime lock off the journal connection.
      await owner.unsafe(
        "PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE",
      )
      await client.unsafe(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
      )
      return new JobStore(client, owner, await journal(client))
    } catch (error) {
      await Promise.allSettled([client.close(), owner.close()])
      throw error
    }
  }

  // Never interleave another fiber's statement with an open transaction.
  private access<T>(operation: () => Promise<T>) {
    return this.lock
      .withPermit(Effect.promise(operation))
      .pipe(Effect.uninterruptible)
  }

  close() {
    return this.access(async () => {
      try {
        await this.client.close()
      } finally {
        await this.owner.close()
      }
    })
  }

  create<T>(payload: T, id: string = randomUUID()) {
    return this.access(async (): Promise<Job<T>> => {
      const existing = await this.db
        .select()
        .from(jobs)
        .where(eq(jobs.id, id))
        .get()
      if (existing) return decodeJob(existing) as Job<T>
      const createdAt = Date.now()
      await this.db
        .insert(jobs)
        .values({ id, payload: json(payload), createdAt, status: "queued" })
      logEvent("job.queued", { runId: id })
      return { id, payload, createdAt, status: "queued" }
    })
  }

  get(id: string) {
    return this.access(async () => {
      const row = await this.db.select().from(jobs).where(eq(jobs.id, id)).get()
      return row && decodeJob(row)
    })
  }

  pending() {
    return this.access(async () =>
      (
        await this.db
          .select()
          .from(jobs)
          .where(unfinished)
          .orderBy(jobs.sequence)
      ).map(decodeJob),
    )
  }

  private mark(id: string, status: JobStatus, error: string | null = null) {
    return this.access(async () => {
      const changed = await this.db
        .update(jobs)
        .set({ status, error })
        .where(
          and(
            eq(jobs.id, id),
            status === "cancelled"
              ? unfinished
              : inArray(jobs.status, ["queued", "running"]),
          ),
        )
        .returning({ id: jobs.id })
      if (changed.length) logEvent(`job.${status}`, { runId: id })
    })
  }

  markFailed(id: string, error: unknown) {
    return Effect.gen({ self: this }, function* () {
      yield* this.mark(id, "failed", String(error))
      yield* this.access(async () => {
        await this.db
          .update(jobs)
          .set({ error: String(error) })
          .where(and(eq(jobs.id, id), eq(jobs.status, "cancelling")))
      })
      logEvent("job.failure", { runId: id, error: errorKind(error) }, "error")
    })
  }

  requestCancel(id: string) {
    return this.mark(id, "cancelling")
  }

  markCancelled(id: string) {
    return this.mark(id, "cancelled")
  }

  runEffect(id: string, task: () => Effect.Effect<void, unknown>) {
    return Effect.gen({ self: this }, function* () {
      const status = (yield* this.get(id))?.status
      if (
        status !== "queued" &&
        status !== "running" &&
        status !== "cancelling"
      )
        return
      yield* this.mark(id, "running")
      yield* Effect.suspend(task).pipe(
        Effect.tap(() => this.mark(id, "completed")),
        Effect.catchCause((cause) =>
          this.markFailed(id, Cause.squash(cause)).pipe(
            Effect.andThen(Effect.failCause(cause)),
          ),
        ),
      )
    })
  }

  actionEffect<T, E>(
    jobId: string,
    key: string,
    effect: Effect.Effect<T, E>,
    options: { replaySafe?: boolean } = {},
  ): Effect.Effect<T, E | Error> {
    return Effect.gen({ self: this }, function* () {
      if (!(yield* this.get(jobId)))
        return yield* Effect.fail(new Error(`Unknown job ${jobId}`))
      const match = and(eq(actions.jobId, jobId), eq(actions.key, key))
      // Commit unsafe intent before releasing the lock to run the action.
      const action = yield* this.access(async () => {
        const row = await this.db.select().from(actions).where(match).get()
        if (!row && !options.replaySafe)
          await this.db.insert(actions).values({ jobId, key })
        return row
      })
      if (action?.result) {
        logEvent("action.replayed", { runId: jobId, action: key })
        return action.result.value as T
      }
      if (action && !options.replaySafe) {
        logEvent(
          "action.review_required",
          { runId: jobId, action: key },
          "error",
        )
        return yield* Effect.fail(new UncertainActionError(jobId, key))
      }
      logEvent("action.started", { runId: jobId, action: key, retry: !!action })
      const value = yield* effect
      yield* this.access(async () => {
        const result = { value }
        await this.db
          .insert(actions)
          .values({ jobId, key, result })
          .onConflictDoUpdate({
            target: [actions.jobId, actions.key],
            set: { result },
          })
      })
      logEvent("action.completed", { runId: jobId, action: key })
      return value
    })
  }

  actions(jobId: string) {
    return this.access(async () =>
      this.db
        .select({
          key: actions.key,
          completed: sql`${actions.result} IS NOT NULL`.mapWith(Boolean),
        })
        .from(actions)
        .where(eq(actions.jobId, jobId))
        .all(),
    )
  }

  activeWatches(threadKey?: string) {
    return this.access(async () =>
      (
        await this.db
          .select()
          .from(watches)
          .where(
            and(
              active,
              threadKey === undefined
                ? undefined
                : eq(watches.threadKey, threadKey),
            ),
          )
          .orderBy(watches.createdAt, watches.id)
      ).map(decodeWatch),
    )
  }

  dueWatches(now: number) {
    return this.access(async () =>
      (
        await this.db
          .select()
          .from(watches)
          .where(and(active, lte(watches.nextPollAt, now)))
          .orderBy(watches.nextPollAt, watches.createdAt)
      ).map(decodeWatch),
    )
  }

  nextWatchPollAt() {
    return this.access(
      async () =>
        (
          await this.db
            .select({ next: min(watches.nextPollAt) })
            .from(watches)
            .where(active)
            .get()
        )?.next ?? undefined,
    )
  }

  getWatch(id: string) {
    return this.access(async () => {
      const row = await this.db
        .select()
        .from(watches)
        .where(eq(watches.id, id))
        .get()
      return row && decodeWatch(row)
    })
  }

  applyWatches(input: {
    threadKey: string
    thread: WatchThread
    runId: string
    admin: boolean
    source: JsonValue
    chain: number
    now: number
    firstPollDelayMs: number
    intents: readonly WatchIntent[]
    baselines: Readonly<Record<string, WatchBaseline>>
  }) {
    const thread = and(active, eq(watches.threadKey, input.threadKey))
    return this.access(() =>
      this.db.transaction(
        async (tx) => {
          for (const intent of input.intents) {
            if (intent.op === "unwatch") {
              const changed = await tx
                .update(watches)
                .set({ status: "cancelled" })
                .where(and(thread, eq(watches.id, intent.watchId)))
                .returning({ id: watches.id })
              if (changed.length)
                logEvent("watch.cancelled", {
                  watchId: intent.watchId,
                  runId: input.runId,
                  thread: input.threadKey,
                })
              continue
            }
            const targetKey = watchTargetKey(intent.target)
            await tx
              .update(watches)
              .set({ status: "cancelled" })
              .where(and(thread, eq(watches.targetKey, targetKey)))
            const total = await tx
              .select({ n: count() })
              .from(watches)
              .where(thread)
              .get()
            if ((total?.n ?? 0) >= MAX_WATCHES_PER_THREAD) continue
            const id = randomUUID()
            await tx.insert(watches).values({
              id,
              threadKey: input.threadKey,
              thread: input.thread,
              runId: input.runId,
              targetKey,
              target: intent.target,
              reason: intent.reason,
              admin: input.admin,
              source: json(input.source),
              chain: input.chain,
              status: "active",
              baseline: input.baselines[targetKey] ?? {
                armedAt: new Date(input.now).toISOString(),
              },
              createdAt: input.now,
              expiresAt: input.now + watchTtlMs(intent.target),
              nextPollAt: input.now + input.firstPollDelayMs,
            })
            logEvent("watch.armed", {
              watchId: id,
              runId: input.runId,
              thread: input.threadKey,
              kind: intent.target.kind,
              chain: input.chain,
            })
          }
          return (
            await tx
              .select()
              .from(watches)
              .where(thread)
              .orderBy(watches.createdAt, watches.id)
          ).map(decodeWatch)
        },
        { behavior: "immediate" },
      ),
    )
  }

  updateWatchPoll(
    id: string,
    update: Required<
      Pick<
        WatchRecord,
        "baseline" | "nextPollAt" | "lastPolledAt" | "consecutiveErrors"
      >
    >,
  ) {
    return this.access(async () => {
      await this.db
        .update(watches)
        .set(update)
        .where(and(active, eq(watches.id, id)))
    })
  }

  closeWatch(
    id: string,
    status: Extract<WatchStatus, "cancelled" | "expired" | "denied">,
    outcome?: WatchOutcome,
  ) {
    return this.access(async () => {
      const changed = await this.db
        .update(watches)
        .set({ status, outcome: outcome ?? null })
        .where(and(active, eq(watches.id, id)))
        .returning({ id: watches.id })
      if (changed.length) logEvent(`watch.${status}`, { watchId: id })
      return changed.length > 0
    })
  }

  /** A failed enqueue must roll back the watch transition too. */
  triggerWatchAndCreateJob<T>(
    watchId: string,
    outcome: WatchOutcome,
    payload: T,
    jobId: string = randomUUID(),
  ) {
    return this.access(async () => {
      const created = await this.db.transaction(
        async (tx): Promise<Job<T> | undefined> => {
          const changed = await tx
            .update(watches)
            .set({ status: "triggered", outcome })
            .where(and(active, eq(watches.id, watchId)))
            .returning({ id: watches.id })
          if (!changed.length) return undefined
          const createdAt = Date.now()
          await tx.insert(jobs).values({
            id: jobId,
            payload: json(payload),
            createdAt,
            status: "queued",
          })
          return { id: jobId, payload, createdAt, status: "queued" }
        },
        { behavior: "immediate" },
      )
      if (created) {
        logEvent("watch.triggered", {
          watchId,
          runId: jobId,
          outcome: outcome.kind,
        })
        logEvent("job.queued", { runId: jobId })
      }
      return created
    })
  }
}

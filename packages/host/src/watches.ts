import { Cause, Effect, Queue, type Scope } from "effect"

import type { McpConfig } from "./config.ts"
import type { Gateways, Inbound } from "./gateway.ts"
import type { JobStore } from "./jobs.ts"
import { errorKind, logEvent } from "./log.ts"
import { connectMcpEffect, type McpConnection } from "./mcp/client.ts"
import type { JsonValue } from "./services/http.ts"
import {
  watchTargetKey,
  type ArrService,
  type WatchBaseline,
  type WatchOutcome,
  type WatchRecord,
  type WatchTarget,
} from "./watch-types.ts"

export const FIRST_POLL_DELAY_MS = 15_000
const FAST_POLL_MS = 15_000
const MEDIUM_POLL_MS = 30_000
const SLOW_POLL_MS = 60_000
const MAX_ERROR_BACKOFF_MS = 120_000
const ARR_APPEARANCE_GRACE_MS = 3 * 60 * 1000
const SAB_APPEARANCE_GRACE_MS = 2 * 60 * 1000
const MISSING_POLLS_TO_TRIGGER = 2
const MAX_SNAPSHOT_ITEMS = 10

const ARR_TERMINAL_COMMAND_ACTIVE: ReadonlySet<string> = new Set([
  "queued",
  "started",
])

const SAB_HISTORY_ACTIVE: ReadonlySet<string> = new Set([
  "queued",
  "downloading",
  "verifying",
  "repairing",
  "extracting",
  "moving",
  "running",
  "fetching",
  "paused",
  "quickcheck",
])

type JsonObject = Record<string, JsonValue>

type McpReadResult =
  | { ok: true; data: JsonObject }
  | { ok: false; error: string }

export type WatchPollDecision =
  | { action: "continue"; baseline: WatchBaseline; nextDelayMs: number }
  | { action: "trigger"; outcome: WatchOutcome }

export interface WatchWakeSink {
  enqueueWatchWakeEffect(
    watchId: string,
    outcome: WatchOutcome,
    event: Inbound,
  ): Effect.Effect<"triggered" | "skipped", unknown>
}

export interface WatchServiceDeps {
  mcpConfig: McpConfig
  jobs: JobStore
  gateways: Gateways
  work: WatchWakeSink
  /** Overridable for deterministic tests. */
  connectMcp?: () => Effect.Effect<McpConnection, unknown, Scope.Scope>
  now?: () => number
}

/**
 * Captures each new watch's starting baseline over the run's live MCP
 * connection so later polls only match fresh completions, imports, or scan
 * updates. Transient read failures degrade to a timestamp-only baseline so
 * they never block publishing a reply.
 */
export function captureWatchBaselinesEffect(
  mcp: McpConnection,
  targets: readonly WatchTarget[],
  now: number,
): Effect.Effect<Record<string, WatchBaseline>> {
  return Effect.gen(function* () {
    const entries = yield* Effect.forEach(
      targets,
      (target) =>
        captureOneBaselineEffect(mcp, target, now).pipe(
          Effect.catch(() =>
            Effect.succeed<WatchBaseline>({
              armedAt: new Date(now).toISOString(),
            }),
          ),
          Effect.map((baseline): readonly [string, WatchBaseline] => [
            watchTargetKey(target),
            baseline,
          ]),
        ),
      { concurrency: 4 },
    )
    return Object.fromEntries(entries)
  })
}

function captureOneBaselineEffect(
  mcp: McpConnection,
  target: WatchTarget,
  now: number,
): Effect.Effect<WatchBaseline, unknown> {
  const armedAt = new Date(now).toISOString()
  if (target.kind === "arr_download") {
    return Effect.gen(function* () {
      const itemKey = arrItemKey(target.service)
      const [history, queue] = yield* Effect.all(
        [
          callMcpJsonEffect(mcp, `${target.service}_history`, {
            [itemKey]: target.itemId,
            pageSize: 10,
          }),
          callMcpJsonEffect(mcp, `${target.service}_queue`, {
            [itemKey]: target.itemId,
          }),
        ],
        { concurrency: "unbounded" },
      )
      const historyItems = history.ok ? itemsOf(history.data) : []
      const maxHistoryId = historyItems.reduce<number | undefined>(
        (max, item) => {
          const id = numberField(item, "id")
          if (id === undefined) return max
          return max === undefined || id > max ? id : max
        },
        undefined,
      )
      const matched = queue.ok
        ? matchArrQueue(itemsOf(queue.data), target, target.downloadId)
        : []
      const observedDownloadId =
        target.downloadId ??
        matched
          .map((item) => stringField(item, "downloadId"))
          .find((id): id is string => id !== undefined && id.length > 0)
      return {
        armedAt,
        ...(maxHistoryId !== undefined ? { maxHistoryId } : {}),
        ...(matched.length > 0 ? { seenInQueue: true } : {}),
        ...(observedDownloadId !== undefined ? { observedDownloadId } : {}),
      }
    })
  }
  if (target.kind === "sabnzbd_job") {
    return Effect.gen(function* () {
      const [queue, history] = yield* Effect.all(
        [
          callMcpJsonEffect(mcp, "sabnzbd_queue", { nzoIds: [target.nzoId] }),
          callMcpJsonEffect(mcp, "sabnzbd_history", { nzoIds: [target.nzoId] }),
        ],
        { concurrency: "unbounded" },
      )
      const found =
        (queue.ok &&
          findSabSlot(itemsOf(queue.data), target.nzoId) !== undefined) ||
        (history.ok &&
          findSabSlot(itemsOf(history.data), target.nzoId) !== undefined)
      return { armedAt, ...(found ? { seen: true } : {}) }
    })
  }
  if (target.kind === "silo_scan") {
    return Effect.gen(function* () {
      const libraries = yield* callMcpJsonEffect(mcp, "silo_libraries", {})
      const library = libraries.ok
        ? itemsOf(libraries.data).find(
            (entry) => String(entry.id ?? "") === target.libraryId,
          )
        : undefined
      const lastScannedAt = stringOrNullField(library, "last_scanned_at")
      const scanWarningAt = stringOrNullField(library, "scan_warning_at")
      const fileIds =
        target.contentId !== undefined
          ? yield* readSiloFileIdsEffect(mcp, target.contentId)
          : undefined
      const rootSignature =
        target.folderQuery !== undefined
          ? yield* readSiloRootSignatureEffect(
              mcp,
              target.libraryId,
              target.folderQuery,
            )
          : undefined
      return {
        armedAt,
        ...(lastScannedAt !== undefined ? { lastScannedAt } : {}),
        ...(scanWarningAt !== undefined ? { scanWarningAt } : {}),
        ...(fileIds !== undefined ? { fileIds } : {}),
        ...(rootSignature !== undefined ? { rootSignature } : {}),
      }
    })
  }
  return Effect.succeed({ armedAt })
}

/** Evaluates one active watch against live read-only MCP state. */
export function evaluateWatchEffect(
  mcp: McpConnection,
  watch: WatchRecord,
  now: number,
): Effect.Effect<WatchPollDecision, unknown> {
  if (watch.target.kind === "arr_download") {
    return evaluateArrDownloadEffect(mcp, watch, watch.target, now)
  }
  if (watch.target.kind === "sabnzbd_job") {
    return evaluateSabJobEffect(mcp, watch, watch.target, now)
  }
  if (watch.target.kind === "arr_command") {
    return evaluateArrCommandEffect(mcp, watch, watch.target, now)
  }
  if (watch.target.kind === "silo_job") {
    return evaluateSiloJobEffect(mcp, watch, watch.target, now)
  }
  return evaluateSiloScanEffect(mcp, watch, watch.target, now)
}

function evaluateArrDownloadEffect(
  mcp: McpConnection,
  watch: WatchRecord,
  target: Extract<WatchTarget, { kind: "arr_download" }>,
  now: number,
): Effect.Effect<WatchPollDecision, unknown> {
  return Effect.gen(function* () {
    const itemKey = arrItemKey(target.service)
    const [queueRes, historyRes] = yield* Effect.all(
      [
        callMcpJsonEffect(mcp, `${target.service}_queue`, {
          [itemKey]: target.itemId,
        }),
        callMcpJsonEffect(mcp, `${target.service}_history`, {
          [itemKey]: target.itemId,
          pageSize: 20,
        }),
      ],
      { concurrency: "unbounded" },
    )
    if (!queueRes.ok) {
      return yield* Effect.fail(new Error(queueRes.error))
    }
    if (!historyRes.ok) {
      return yield* Effect.fail(new Error(historyRes.error))
    }
    const queueItems = itemsOf(queueRes.data)
    const historyItems = itemsOf(historyRes.data)
    const effectiveDownloadId =
      target.downloadId ?? watch.baseline.observedDownloadId
    const matchedQueue = matchArrQueue(queueItems, target, effectiveDownloadId)
    const latchedDownloadId =
      effectiveDownloadId ??
      matchedQueue
        .map((item) => stringField(item, "downloadId"))
        .find((id): id is string => id !== undefined && id.length > 0)

    const freshHistory = historyItems.filter((record) =>
      isFreshArrHistory(record, watch.baseline),
    )
    const matchedHistory = matchArrHistory(
      freshHistory,
      target,
      latchedDownloadId,
    )
    const imported = matchedHistory.filter(
      (record) => stringField(record, "eventType") === "downloadFolderImported",
    )
    const failed = matchedHistory.filter(
      (record) => stringField(record, "eventType") === "downloadFailed",
    )

    if (imported.length > 0) {
      const wantedEpisodes = target.episodeIds ?? []
      const importedEpisodes = new Set(
        imported
          .map((record) => numberField(record, "episodeId"))
          .filter((id): id is number => id !== undefined),
      )
      const allEpisodesDone =
        wantedEpisodes.length <= 1 ||
        wantedEpisodes.every((id) => importedEpisodes.has(id))
      if (allEpisodesDone || matchedQueue.length === 0) {
        return {
          action: "trigger",
          outcome: {
            kind: "imported",
            summary: `${target.service} imported ${imported.length} item(s)`,
            snapshot: {
              imported: imported.slice(0, MAX_SNAPSHOT_ITEMS),
              queueRemaining: matchedQueue.slice(0, MAX_SNAPSHOT_ITEMS),
            },
          },
        }
      }
    }

    if (failed.length > 0 && matchedQueue.length === 0) {
      return {
        action: "trigger",
        outcome: {
          kind: "failed",
          summary: `${target.service} recorded download failure`,
          snapshot: { failed: failed.slice(0, MAX_SNAPSHOT_ITEMS) },
        },
      }
    }

    const sabFailure =
      latchedDownloadId !== undefined && hasTool(mcp, "sabnzbd_history")
        ? yield* readSabFailureEffect(mcp, latchedDownloadId)
        : undefined
    if (sabFailure !== undefined) {
      return {
        action: "trigger",
        outcome: {
          kind: "failed",
          summary: "SABnzbd download failed",
          snapshot: {
            sabnzbd: sabFailure,
            queue: matchedQueue.slice(0, MAX_SNAPSHOT_ITEMS),
            history: matchedHistory.slice(0, MAX_SNAPSHOT_ITEMS),
          },
        },
      }
    }

    if (matchedQueue.length > 0) {
      const problem = matchedQueue.find((item) => isArrQueueProblem(item))
      if (problem !== undefined) {
        const state = stringField(problem, "trackedDownloadState")
        const status = stringField(problem, "trackedDownloadStatus")
        const kind =
          state === "failedPending" || status === "error" ? "failed" : "blocked"
        return {
          action: "trigger",
          outcome: {
            kind,
            summary: `${target.service} queue item ${kind} (${state ?? status ?? "warning"})`,
            snapshot: {
              queue: matchedQueue.slice(0, MAX_SNAPSHOT_ITEMS),
              history: matchedHistory.slice(0, MAX_SNAPSHOT_ITEMS),
            },
          },
        }
      }
      if (now >= watch.expiresAt) {
        return {
          action: "trigger",
          outcome: {
            kind: "timeout",
            summary: `${target.service} download watch timed out while still in queue`,
            snapshot: {
              queue: matchedQueue.slice(0, MAX_SNAPSHOT_ITEMS),
              history: matchedHistory.slice(0, MAX_SNAPSHOT_ITEMS),
            },
          },
        }
      }
      const nextBaseline: WatchBaseline = {
        ...watch.baseline,
        seenInQueue: true,
        missingPolls: 0,
        ...(latchedDownloadId !== undefined
          ? { observedDownloadId: latchedDownloadId }
          : {}),
      }
      return {
        action: "continue",
        baseline: nextBaseline,
        nextDelayMs: arrQueueDelayMs(matchedQueue, now),
      }
    }

    if (now >= watch.expiresAt) {
      return {
        action: "trigger",
        outcome: {
          kind: "timeout",
          summary: `${target.service} download watch timed out`,
          snapshot: {
            history: freshHistory.slice(0, MAX_SNAPSHOT_ITEMS),
          },
        },
      }
    }

    if (
      watch.baseline.seenInQueue !== true &&
      now - watch.createdAt < ARR_APPEARANCE_GRACE_MS
    ) {
      return {
        action: "continue",
        baseline: watch.baseline,
        nextDelayMs: FAST_POLL_MS,
      }
    }

    const missingPolls = (watch.baseline.missingPolls ?? 0) + 1
    if (missingPolls < MISSING_POLLS_TO_TRIGGER) {
      return {
        action: "continue",
        baseline: { ...watch.baseline, missingPolls },
        nextDelayMs: FAST_POLL_MS,
      }
    }
    return {
      action: "trigger",
      outcome: {
        kind: "disappeared",
        summary: `${target.service} download is no longer in the queue and no import or failure was recorded`,
        snapshot: {
          history: freshHistory.slice(0, MAX_SNAPSHOT_ITEMS),
        },
      },
    }
  })
}

function evaluateSabJobEffect(
  mcp: McpConnection,
  watch: WatchRecord,
  target: Extract<WatchTarget, { kind: "sabnzbd_job" }>,
  now: number,
): Effect.Effect<WatchPollDecision, unknown> {
  return Effect.gen(function* () {
    const [queueRes, historyRes] = yield* Effect.all(
      [
        callMcpJsonEffect(mcp, "sabnzbd_queue", { nzoIds: [target.nzoId] }),
        callMcpJsonEffect(mcp, "sabnzbd_history", { nzoIds: [target.nzoId] }),
      ],
      { concurrency: "unbounded" },
    )
    if (!queueRes.ok) return yield* Effect.fail(new Error(queueRes.error))
    if (!historyRes.ok) return yield* Effect.fail(new Error(historyRes.error))

    const historySlot = findSabSlot(itemsOf(historyRes.data), target.nzoId)
    if (historySlot !== undefined) {
      const status = (stringField(historySlot, "status") ?? "").toLowerCase()
      if (status === "completed") {
        return {
          action: "trigger",
          outcome: {
            kind: "completed",
            summary: "SABnzbd job completed",
            snapshot: { job: historySlot },
          },
        }
      }
      if (status === "failed") {
        return {
          action: "trigger",
          outcome: {
            kind: "failed",
            summary: "SABnzbd job failed",
            snapshot: { job: historySlot },
          },
        }
      }
      if (now >= watch.expiresAt) {
        return {
          action: "trigger",
          outcome: {
            kind: "timeout",
            summary: `SABnzbd watch timed out during ${status || "post-processing"}`,
            snapshot: { job: historySlot },
          },
        }
      }
      if (SAB_HISTORY_ACTIVE.has(status) || status === "") {
        return {
          action: "continue",
          baseline: { ...watch.baseline, seen: true, missingPolls: 0 },
          nextDelayMs: FAST_POLL_MS,
        }
      }
      return {
        action: "trigger",
        outcome: {
          kind: "completed",
          summary: `SABnzbd job ended with status ${status}`,
          snapshot: { job: historySlot },
        },
      }
    }

    const queueSlot = findSabSlot(itemsOf(queueRes.data), target.nzoId)
    if (queueSlot !== undefined) {
      if (now >= watch.expiresAt) {
        return {
          action: "trigger",
          outcome: {
            kind: "timeout",
            summary: "SABnzbd download watch timed out while still queued",
            snapshot: { job: queueSlot },
          },
        }
      }
      return {
        action: "continue",
        baseline: { ...watch.baseline, seen: true, missingPolls: 0 },
        nextDelayMs: sabTimeleftDelayMs(stringField(queueSlot, "timeleft")),
      }
    }

    if (now >= watch.expiresAt) {
      return {
        action: "trigger",
        outcome: {
          kind: "timeout",
          summary: "SABnzbd job watch timed out",
          snapshot: { nzoId: target.nzoId },
        },
      }
    }
    if (
      watch.baseline.seen !== true &&
      now - watch.createdAt < SAB_APPEARANCE_GRACE_MS
    ) {
      return {
        action: "continue",
        baseline: watch.baseline,
        nextDelayMs: FAST_POLL_MS,
      }
    }
    const missingPolls = (watch.baseline.missingPolls ?? 0) + 1
    if (missingPolls < MISSING_POLLS_TO_TRIGGER) {
      return {
        action: "continue",
        baseline: { ...watch.baseline, missingPolls },
        nextDelayMs: FAST_POLL_MS,
      }
    }
    return {
      action: "trigger",
      outcome: {
        kind: "disappeared",
        summary: "SABnzbd job is no longer in the queue or history",
        snapshot: { nzoId: target.nzoId },
      },
    }
  })
}

function evaluateArrCommandEffect(
  mcp: McpConnection,
  watch: WatchRecord,
  target: Extract<WatchTarget, { kind: "arr_command" }>,
  now: number,
): Effect.Effect<WatchPollDecision, unknown> {
  return Effect.gen(function* () {
    const res = yield* callMcpJsonEffect(
      mcp,
      `${target.service}_command_status`,
      { commandId: target.commandId },
    )
    if (!res.ok) {
      return {
        action: "trigger",
        outcome: {
          kind: "disappeared",
          summary: `${target.service} command ${target.commandId} could not be read`,
          snapshot: { error: res.error },
        },
      }
    }
    const status = (stringField(res.data, "status") ?? "").toLowerCase()
    if (!ARR_TERMINAL_COMMAND_ACTIVE.has(status) && status !== "") {
      return {
        action: "trigger",
        outcome: {
          kind: status === "completed" ? "completed" : "failed",
          summary: `${target.service} command ${status}`,
          snapshot: res.data,
        },
      }
    }
    if (now >= watch.expiresAt) {
      return {
        action: "trigger",
        outcome: {
          kind: "timeout",
          summary: `${target.service} command watch timed out`,
          snapshot: res.data,
        },
      }
    }
    return {
      action: "continue",
      baseline: watch.baseline,
      nextDelayMs: FAST_POLL_MS,
    }
  })
}

function evaluateSiloJobEffect(
  mcp: McpConnection,
  watch: WatchRecord,
  target: Extract<WatchTarget, { kind: "silo_job" }>,
  now: number,
): Effect.Effect<WatchPollDecision, unknown> {
  return Effect.gen(function* () {
    const res = yield* callMcpJsonEffect(mcp, "silo_jobs", {
      jobId: target.jobId,
    })
    if (!res.ok) {
      return {
        action: "trigger",
        outcome: {
          kind: "disappeared",
          summary: `Silo job ${target.jobId} could not be read`,
          snapshot: { error: res.error },
        },
      }
    }
    const job = objectField(res.data, "job") ?? res.data
    if (job.terminal === true) {
      const state = (stringField(job, "state") ?? "").toLowerCase()
      const failed =
        job.failure !== undefined && job.failure !== null
          ? true
          : state === "failed" || state === "cancelled"
      return {
        action: "trigger",
        outcome: {
          kind: failed ? "failed" : "completed",
          summary: `Silo job ${state || (failed ? "failed" : "completed")}`,
          snapshot: job,
        },
      }
    }
    if (now >= watch.expiresAt) {
      return {
        action: "trigger",
        outcome: {
          kind: "timeout",
          summary: "Silo job watch timed out",
          snapshot: job,
        },
      }
    }
    return {
      action: "continue",
      baseline: watch.baseline,
      nextDelayMs: FAST_POLL_MS,
    }
  })
}

function evaluateSiloScanEffect(
  mcp: McpConnection,
  watch: WatchRecord,
  target: Extract<WatchTarget, { kind: "silo_scan" }>,
  now: number,
): Effect.Effect<WatchPollDecision, unknown> {
  return Effect.gen(function* () {
    const librariesRes = yield* callMcpJsonEffect(mcp, "silo_libraries", {})
    if (!librariesRes.ok) {
      return yield* Effect.fail(new Error(librariesRes.error))
    }
    const library = itemsOf(librariesRes.data).find(
      (entry) => String(entry.id ?? "") === target.libraryId,
    )
    if (library === undefined) {
      return {
        action: "trigger",
        outcome: {
          kind: "disappeared",
          summary: `Silo library ${target.libraryId} was not found`,
          snapshot: { libraryId: target.libraryId },
        },
      }
    }
    const lastScannedAt = stringOrNullField(library, "last_scanned_at") ?? null
    const scanWarningAt = stringOrNullField(library, "scan_warning_at") ?? null
    if (
      scanWarningAt !== null &&
      scanWarningAt !== (watch.baseline.scanWarningAt ?? null)
    ) {
      return {
        action: "trigger",
        outcome: {
          kind: "failed",
          summary: "Silo reported a library scan warning",
          snapshot: { library },
        },
      }
    }
    const fullScanAdvanced =
      lastScannedAt !== null &&
      lastScannedAt !== (watch.baseline.lastScannedAt ?? null)
    if (target.contentId === undefined && target.folderQuery === undefined) {
      if (fullScanAdvanced) {
        return {
          action: "trigger",
          outcome: {
            kind: "completed",
            summary: "Silo library scan completed",
            snapshot: { library },
          },
        }
      }
      if (now >= watch.expiresAt) {
        return {
          action: "trigger",
          outcome: {
            kind: "timeout",
            summary: "Silo library scan watch timed out",
            snapshot: { library },
          },
        }
      }
      return {
        action: "continue",
        baseline: watch.baseline,
        nextDelayMs: FAST_POLL_MS,
      }
    }

    const currentFiles =
      target.contentId !== undefined
        ? yield* readSiloFileIdsEffect(mcp, target.contentId)
        : undefined
    const filesChanged =
      currentFiles !== undefined &&
      !sameStringArray(currentFiles, watch.baseline.fileIds ?? [])

    const currentRootSig =
      target.folderQuery !== undefined
        ? yield* readSiloRootSignatureEffect(
            mcp,
            target.libraryId,
            target.folderQuery,
          )
        : undefined
    const rootsChanged =
      currentRootSig !== undefined &&
      currentRootSig !== (watch.baseline.rootSignature ?? null)

    if (fullScanAdvanced || filesChanged || rootsChanged) {
      return {
        action: "trigger",
        outcome: {
          kind: fullScanAdvanced ? "completed" : "changed",
          summary: fullScanAdvanced
            ? "Silo library scan completed"
            : "Silo scan updated the watched item or folder",
          snapshot: {
            library,
            ...(currentFiles !== undefined ? { fileIds: currentFiles } : {}),
            ...(currentRootSig !== undefined
              ? { rootSignature: currentRootSig }
              : {}),
          },
        },
      }
    }
    if (now >= watch.expiresAt) {
      return {
        action: "trigger",
        outcome: {
          kind: "timeout",
          summary:
            "Silo path scan settle window elapsed; re-read live Silo state",
          snapshot: { library },
        },
      }
    }
    return {
      action: "continue",
      baseline: watch.baseline,
      nextDelayMs: FAST_POLL_MS,
    }
  })
}

/**
 * Background watcher for the long-running host service. Stays completely idle
 * with no open MCP connection while zero watches are active, polls read-only
 * MCP tools on adaptive intervals when watches exist, re-checks gateway sender
 * authorization on trigger, and wakes the thread atomically through `ThreadWork`.
 */
export class WatchService {
  private readonly wakeup = Effect.runSync(Queue.sliding<void>(1))
  private readonly now: () => number
  private readonly connectMcp: () => Effect.Effect<
    McpConnection,
    unknown,
    Scope.Scope
  >

  constructor(private readonly deps: WatchServiceDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.connectMcp =
      deps.connectMcp ?? (() => connectMcpEffect(deps.mcpConfig))
  }

  /** Wakes the poll loop immediately after a run arms or updates watches. */
  notify(): void {
    Queue.offerUnsafe(this.wakeup, undefined)
  }

  /** Starts the background loop tied to the caller's scope. */
  startEffect(): Effect.Effect<void, never, Scope.Scope> {
    return this.loopEffect().pipe(Effect.forkScoped, Effect.asVoid)
  }

  /** Runs one poll pass for every currently due watch (useful in tests too). */
  pollDueOnceEffect(
    mcp: McpConnection,
  ): Effect.Effect<{ polled: number; triggered: number }> {
    return Effect.gen({ self: this }, function* () {
      const due = yield* this.deps.jobs.dueWatches(this.now())
      let triggered = 0
      for (const watch of due) {
        const result = yield* this.pollOneEffect(mcp, watch)
        if (result === "triggered") triggered += 1
      }
      return { polled: due.length, triggered }
    })
  }

  private loopEffect(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      for (;;) {
        const nextAt = yield* this.deps.jobs.nextWatchPollAt()
        if (nextAt === undefined) {
          yield* Queue.take(this.wakeup).pipe(Effect.ignore)
          continue
        }
        const waitMs = nextAt - this.now()
        if (waitMs > 0) {
          yield* Queue.take(this.wakeup).pipe(
            Effect.ignore,
            Effect.timeoutOption(waitMs),
          )
          continue
        }
        const due = yield* this.deps.jobs.dueWatches(this.now())
        if (due.length === 0) continue

        const pollBatch = Effect.scoped(
          Effect.gen({ self: this }, function* () {
            const mcp = yield* this.connectMcp()
            for (const watch of due) {
              yield* this.pollOneEffect(mcp, watch)
            }
          }),
        )
        yield* pollBatch.pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.interrupt
            const error = Cause.squash(cause)
            logEvent(
              "watch.connect_failed",
              { error: errorKind(error), due: due.length },
              "warn",
            )
            const now = this.now()
            return Effect.forEach(
              due,
              (watch) => this.recordPollError(watch, now),
              { discard: true },
            )
          }),
        )
      }
    })
  }

  private pollOneEffect(
    mcp: McpConnection,
    watch: WatchRecord,
  ): Effect.Effect<"continued" | "triggered" | "error"> {
    return Effect.gen({ self: this }, function* () {
      const now = this.now()
      const decision = yield* evaluateWatchEffect(mcp, watch, now).pipe(
        Effect.matchEffect({
          onSuccess: (value) => Effect.succeed(value),
          onFailure: (cause) =>
            Effect.gen({ self: this }, function* () {
              logEvent(
                "watch.poll_failed",
                {
                  watchId: watch.id,
                  thread: watch.threadKey,
                  kind: watch.target.kind,
                  error: errorKind(cause),
                },
                "warn",
              )
              yield* this.recordPollError(watch, now)
              return undefined
            }),
        }),
      )
      if (decision === undefined) return "error"
      if (decision.action === "continue") {
        yield* this.deps.jobs.updateWatchPoll(watch.id, {
          baseline: decision.baseline,
          nextPollAt: now + decision.nextDelayMs,
          lastPolledAt: now,
          consecutiveErrors: 0,
        })
        return "continued"
      }
      yield* this.handleTriggerEffect(watch, decision.outcome)
      return "triggered"
    })
  }

  private recordPollError(watch: WatchRecord, now: number) {
    const errors = watch.consecutiveErrors + 1
    const backoff = Math.min(
      FAST_POLL_MS * 2 ** Math.min(errors - 1, 3),
      MAX_ERROR_BACKOFF_MS,
    )
    return this.deps.jobs.updateWatchPoll(watch.id, {
      baseline: watch.baseline,
      nextPollAt: now + backoff,
      lastPolledAt: now,
      consecutiveErrors: errors,
    })
  }

  private handleTriggerEffect(
    watch: WatchRecord,
    outcome: WatchOutcome,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const candidate: Inbound = {
        thread: watch.thread,
        type: "WATCH",
        reply: true,
        title: undefined,
        text: undefined,
        admin: watch.admin,
        source: watch.source,
        watch: {
          watchId: watch.id,
          target: watch.target,
          reason: watch.reason,
          outcome,
          chain: watch.chain + 1,
        },
      }
      const access = yield* this.deps.gateways
        .of(watch.thread)
        .authorizeEffect(candidate)
        .pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.interrupt
            logEvent(
              "watch.auth_failed",
              {
                watchId: watch.id,
                thread: watch.threadKey,
                error: errorKind(Cause.squash(cause)),
              },
              "warn",
            )
            return Effect.succeed<"denied">("denied")
          }),
        )
      // Match `ThreadWork.restoreEffect`: fail closed when access is lost, and
      // resume an admin watch only when the gateway finds them an admin again.
      const unconfirmed = watch.admin && access !== "admin"
      if (unconfirmed && access !== "denied") {
        logEvent(
          "watch.admin_unconfirmed",
          { watchId: watch.id, thread: watch.threadKey },
          "warn",
        )
      }
      if (access === "denied" || unconfirmed) {
        yield* this.deps.jobs.closeWatch(watch.id, "denied", outcome)
        return
      }
      const authorizedEvent: Inbound = {
        ...candidate,
        admin: watch.admin && access === "admin",
      }
      yield* this.deps.work
        .enqueueWatchWakeEffect(watch.id, outcome, authorizedEvent)
        .pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.interrupt
            logEvent(
              "watch.wake_failed",
              {
                watchId: watch.id,
                thread: watch.threadKey,
                error: errorKind(Cause.squash(cause)),
              },
              "error",
            )
            return Effect.void
          }),
        )
    })
  }
}

function callMcpJsonEffect(
  mcp: McpConnection,
  toolName: string,
  args: Record<string, unknown>,
): Effect.Effect<McpReadResult, unknown> {
  return Effect.tryPromise((signal) =>
    mcp.callTool(toolName, args, signal),
  ).pipe(
    Effect.flatMap((result) => {
      const text = result.content
        .flatMap((block) =>
          block.type === "text" && typeof block.text === "string"
            ? [block.text]
            : [],
        )
        .join("\n")
      if (result.isError === true) {
        return Effect.succeed<McpReadResult>({
          ok: false,
          error: text || `${toolName} failed`,
        })
      }
      return Effect.try(() => JSON.parse(text) as unknown).pipe(
        Effect.flatMap((parsed) =>
          isJsonObject(parsed)
            ? Effect.succeed<McpReadResult>({ ok: true, data: parsed })
            : Effect.fail(new Error(`${toolName} returned non-object JSON`)),
        ),
      )
    }),
  )
}

function readSabFailureEffect(
  mcp: McpConnection,
  downloadId: string,
): Effect.Effect<JsonObject | undefined> {
  return callMcpJsonEffect(mcp, "sabnzbd_history", {
    nzoIds: [downloadId],
  }).pipe(
    Effect.map((res) => {
      if (!res.ok) return undefined
      const slot = findSabSlot(itemsOf(res.data), downloadId)
      if (slot === undefined) return undefined
      return (stringField(slot, "status") ?? "").toLowerCase() === "failed"
        ? slot
        : undefined
    }),
    Effect.catch(() => Effect.succeed(undefined)),
  )
}

function readSiloFileIdsEffect(
  mcp: McpConnection,
  contentId: string,
): Effect.Effect<string[]> {
  return callMcpJsonEffect(mcp, "silo_title", { contentId }).pipe(
    Effect.map((res) => {
      if (!res.ok) return []
      const ids = new Set<string>()
      for (const file of itemsOf(res.data)) {
        if (file.id !== undefined && file.id !== null) ids.add(String(file.id))
      }
      const versions = Array.isArray(res.data.versions) ? res.data.versions : []
      for (const version of versions) {
        if (
          isJsonObject(version) &&
          version.file_id !== undefined &&
          version.file_id !== null
        ) {
          ids.add(String(version.file_id))
        }
      }
      return [...ids].sort()
    }),
    Effect.catch(() => Effect.succeed([])),
  )
}

function readSiloRootSignatureEffect(
  mcp: McpConnection,
  libraryId: string,
  query: string,
): Effect.Effect<string | null> {
  return callMcpJsonEffect(mcp, "silo_roots", { libraryId, query }).pipe(
    Effect.map((res) => {
      if (!res.ok) return null
      const rows = itemsOf(res.data)
        .slice(0, 20)
        .map((root) =>
          [
            stringField(root, "root_path") ?? "",
            stringField(root, "state") ?? "",
            stringField(root, "content_id") ?? "",
            String(root.observed_file_count ?? ""),
            stringField(root, "last_seen_at") ?? "",
          ].join("|"),
        )
        .sort()
      return rows.join("\n")
    }),
    Effect.catch(() => Effect.succeed(null)),
  )
}

function arrItemKey(service: ArrService): "seriesId" | "movieId" {
  return service === "sonarr" ? "seriesId" : "movieId"
}

function matchArrQueue(
  items: readonly JsonObject[],
  target: Extract<WatchTarget, { kind: "arr_download" }>,
  downloadId: string | undefined,
): JsonObject[] {
  const itemKey = arrItemKey(target.service)
  const forItem = items.filter(
    (item) => numberField(item, itemKey) === target.itemId,
  )
  if (downloadId !== undefined) {
    return forItem.filter(
      (item) => stringField(item, "downloadId") === downloadId,
    )
  }
  const byEpisodes =
    target.episodeIds !== undefined && target.episodeIds.length > 0
      ? forItem.filter((item) => {
          const ep = numberField(item, "episodeId")
          return ep !== undefined && target.episodeIds!.includes(ep)
        })
      : forItem
  if (target.releaseTitle !== undefined) {
    const needle = normalizeTitle(target.releaseTitle)
    return byEpisodes.filter((item) => {
      const title = stringField(item, "title")
      if (title === undefined) return false
      const normalized = normalizeTitle(title)
      return normalized.includes(needle) || needle.includes(normalized)
    })
  }
  return byEpisodes
}

function matchArrHistory(
  items: readonly JsonObject[],
  target: Extract<WatchTarget, { kind: "arr_download" }>,
  downloadId: string | undefined,
): JsonObject[] {
  const itemKey = arrItemKey(target.service)
  const forItem = items.filter(
    (item) => numberField(item, itemKey) === target.itemId,
  )
  if (downloadId !== undefined) {
    return forItem.filter(
      (item) => stringField(item, "downloadId") === downloadId,
    )
  }
  const byEpisodes =
    target.episodeIds !== undefined && target.episodeIds.length > 0
      ? forItem.filter((item) => {
          const ep = numberField(item, "episodeId")
          return ep !== undefined && target.episodeIds!.includes(ep)
        })
      : forItem
  if (target.releaseTitle !== undefined) {
    const needle = normalizeTitle(target.releaseTitle)
    return byEpisodes.filter((item) => {
      const title = stringField(item, "sourceTitle")
      if (title === undefined) return false
      const normalized = normalizeTitle(title)
      return normalized.includes(needle) || needle.includes(normalized)
    })
  }
  return byEpisodes
}

function isFreshArrHistory(
  record: JsonObject,
  baseline: WatchBaseline,
): boolean {
  const id = numberField(record, "id")
  if (baseline.maxHistoryId !== undefined && id !== undefined) {
    return id > baseline.maxHistoryId
  }
  const date = stringField(record, "date")
  if (date === undefined) return false
  const parsed = Date.parse(date)
  const armed = Date.parse(baseline.armedAt)
  return Number.isFinite(parsed) && Number.isFinite(armed)
    ? parsed >= armed - 5_000
    : false
}

function isArrQueueProblem(item: JsonObject): boolean {
  const state = stringField(item, "trackedDownloadState")
  const status = stringField(item, "trackedDownloadStatus")
  if (state === "importBlocked" || state === "failedPending") return true
  if (status === "error") return true
  if (status === "warning" && state !== "downloading") {
    const errorMessage = stringField(item, "errorMessage")
    const messages = Array.isArray(item.statusMessages)
      ? item.statusMessages
      : []
    return (
      (errorMessage !== undefined && errorMessage.trim().length > 0) ||
      messages.length > 0
    )
  }
  return false
}

function arrQueueDelayMs(items: readonly JsonObject[], now: number): number {
  let shortestEtaMs: number | undefined
  for (const item of items) {
    const state = stringField(item, "trackedDownloadState")
    const sizeleft = numberField(item, "sizeleft")
    if (state === "importing" || state === "importPending" || sizeleft === 0) {
      return FAST_POLL_MS
    }
    const eta = stringField(item, "estimatedCompletionTime")
    if (eta !== undefined) {
      const parsed = Date.parse(eta)
      if (Number.isFinite(parsed)) {
        const remaining = parsed - now
        if (shortestEtaMs === undefined || remaining < shortestEtaMs) {
          shortestEtaMs = remaining
        }
      }
    }
  }
  if (shortestEtaMs === undefined || shortestEtaMs <= 3 * 60 * 1000) {
    return FAST_POLL_MS
  }
  if (shortestEtaMs <= 15 * 60 * 1000) return MEDIUM_POLL_MS
  return SLOW_POLL_MS
}

function sabTimeleftDelayMs(timeleft: string | undefined): number {
  if (timeleft === undefined) return FAST_POLL_MS
  const match = /^(\d+):(\d{2}):(\d{2})$/.exec(timeleft.trim())
  if (!match) return FAST_POLL_MS
  const seconds =
    Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
  if (seconds <= 3 * 60) return FAST_POLL_MS
  if (seconds <= 15 * 60) return MEDIUM_POLL_MS
  return SLOW_POLL_MS
}

function findSabSlot(
  items: readonly JsonObject[],
  nzoId: string,
): JsonObject | undefined {
  return items.find((slot) => stringField(slot, "nzo_id") === nzoId)
}

function hasTool(mcp: McpConnection, name: string): boolean {
  return mcp.tools.some((tool) => tool.name === name)
}

function normalizeTitle(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, idx) => value === b[idx])
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function itemsOf(data: JsonObject): JsonObject[] {
  return Array.isArray(data.items) ? data.items.filter(isJsonObject) : []
}

function objectField(data: JsonObject, key: string): JsonObject | undefined {
  const value = data[key]
  return isJsonObject(value) ? value : undefined
}

function stringField(
  data: JsonObject | undefined,
  key: string,
): string | undefined {
  const value = data?.[key]
  return typeof value === "string" ? value : undefined
}

function stringOrNullField(
  data: JsonObject | undefined,
  key: string,
): string | null | undefined {
  if (data === undefined || !(key in data)) return undefined
  const value = data[key]
  if (value === null) return null
  return typeof value === "string" ? value : undefined
}

function numberField(
  data: JsonObject | undefined,
  key: string,
): number | undefined {
  const value = data?.[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

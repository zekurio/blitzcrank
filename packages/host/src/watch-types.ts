import type { JsonValue } from "./services/http.ts"

export const WATCH_TOOL = "watch"
export const UNWATCH_TOOL = "unwatch"

export const MAX_WATCHES_PER_THREAD = 4
export const MAX_WATCH_CHAIN = 4

export const WATCH_KINDS = [
  "arr_download",
  "sabnzbd_job",
  "arr_command",
  "silo_job",
  "silo_scan",
] as const

export type WatchKind = (typeof WATCH_KINDS)[number]

export type ArrService = "sonarr" | "radarr"

export interface WatchThread {
  readonly gateway: string
  readonly id: string
}

export type WatchTarget =
  | {
      kind: "arr_download"
      service: ArrService
      itemId: number
      downloadId?: string
      episodeIds?: number[]
      releaseTitle?: string
    }
  | {
      kind: "sabnzbd_job"
      nzoId: string
    }
  | {
      kind: "arr_command"
      service: ArrService
      commandId: number
    }
  | {
      kind: "silo_job"
      jobId: string
    }
  | {
      kind: "silo_scan"
      libraryId: string
      contentId?: string
      folderQuery?: string
    }

export type WatchIntent =
  | {
      op: "watch"
      target: WatchTarget
      reason: string
    }
  | {
      op: "unwatch"
      watchId: string
    }

export interface WatchBaseline {
  armedAt: string
  /** Latest Arr history entry ID seen at arming time, for `arr_download`. */
  maxHistoryId?: number
  /** Whether the download has appeared in the Arr queue at least once. */
  seenInQueue?: boolean
  /** Arr downloadId latched once the release appears in the queue. */
  observedDownloadId?: string
  /** Whether a standalone SABnzbd job was observed at least once. */
  seen?: boolean
  /** Consecutive polls where the watched item was absent from active queues. */
  missingPolls?: number
  /** Library timestamps seen at arming time, for `silo_scan`. */
  lastScannedAt?: string | null
  scanWarningAt?: string | null
  /** Sorted Silo file IDs seen at arming time, for targeted `silo_scan`. */
  fileIds?: string[]
  /** Compact signature of matching `silo_roots` at arming time. */
  rootSignature?: string | null
}

export type WatchStatus =
  | "active"
  | "triggered"
  | "cancelled"
  | "expired"
  | "denied"

export type WatchOutcomeKind =
  | "imported"
  | "completed"
  | "failed"
  | "blocked"
  | "disappeared"
  | "changed"
  | "timeout"

export type WatchOutcome = {
  kind: WatchOutcomeKind
  summary: string
  snapshot: JsonValue
}

export interface WatchRecord {
  id: string
  threadKey: string
  thread: WatchThread
  runId: string
  targetKey: string
  target: WatchTarget
  reason: string
  admin: boolean
  source: JsonValue
  chain: number
  status: WatchStatus
  baseline: WatchBaseline
  createdAt: number
  expiresAt: number
  nextPollAt: number
  lastPolledAt?: number
  consecutiveErrors: number
  outcome?: WatchOutcome
}

export interface WatchWakePayload {
  watchId: string
  target: WatchTarget
  reason: string
  outcome: WatchOutcome
  /** Consecutive watch-triggered run count, starting at 1 on the first wake. */
  chain: number
}

const HOUR_MS = 60 * 60 * 1000
const MINUTE_MS = 60 * 1000

/** Hard ceiling for how long each watch kind may stay active before timing out. */
export function watchTtlMs(target: WatchTarget): number {
  if (target.kind === "arr_download" || target.kind === "sabnzbd_job") {
    return 6 * HOUR_MS
  }
  if (target.kind === "silo_job") return HOUR_MS
  if (target.kind === "arr_command") return 30 * MINUTE_MS
  return target.contentId !== undefined || target.folderQuery !== undefined
    ? 10 * MINUTE_MS
    : 30 * MINUTE_MS
}

/** Stable deduplication key within one thread. */
export function watchTargetKey(target: WatchTarget): string {
  if (target.kind === "arr_download") {
    const scope = target.downloadId
      ? `dl:${target.downloadId}`
      : target.episodeIds && target.episodeIds.length > 0
        ? `ep:${[...target.episodeIds].sort((a, b) => a - b).join(",")}`
        : "item"
    return `arr_download:${target.service}:${target.itemId}:${scope}`
  }
  if (target.kind === "sabnzbd_job") return `sabnzbd_job:${target.nzoId}`
  if (target.kind === "arr_command")
    return `arr_command:${target.service}:${target.commandId}`
  if (target.kind === "silo_job") return `silo_job:${target.jobId}`
  const detail = target.contentId
    ? `item:${target.contentId}`
    : target.folderQuery
      ? `folder:${target.folderQuery.toLowerCase()}`
      : "library"
  return `silo_scan:${target.libraryId}:${detail}`
}

/** Server read tools required on the MCP server to poll this target. */
export function requiredServerTools(target: WatchTarget): readonly string[] {
  if (target.kind === "arr_download") {
    return [`${target.service}_queue`, `${target.service}_history`]
  }
  if (target.kind === "sabnzbd_job") {
    return ["sabnzbd_queue", "sabnzbd_history"]
  }
  if (target.kind === "arr_command") {
    return [`${target.service}_command_status`]
  }
  if (target.kind === "silo_job") {
    return ["silo_jobs"]
  }
  return [
    "silo_libraries",
    ...(target.contentId !== undefined ? ["silo_title"] : []),
    ...(target.folderQuery !== undefined ? ["silo_roots"] : []),
  ]
}

/** Whether the MCP server exposes at least one watchable service read. */
export function hasWatchableService(
  serverToolNames: ReadonlySet<string>,
): boolean {
  return (
    (serverToolNames.has("sonarr_queue") &&
      serverToolNames.has("sonarr_history")) ||
    (serverToolNames.has("radarr_queue") &&
      serverToolNames.has("radarr_history")) ||
    (serverToolNames.has("sabnzbd_queue") &&
      serverToolNames.has("sabnzbd_history")) ||
    serverToolNames.has("sonarr_command_status") ||
    serverToolNames.has("radarr_command_status") ||
    serverToolNames.has("silo_jobs") ||
    serverToolNames.has("silo_libraries")
  )
}

/**
 * Pure projection of the active watch targets on a thread after applying a
 * run's `watch` and `unwatch` intents, matching `JobStore.applyWatches`.
 */
export function projectActiveWatches(
  existing: readonly Pick<WatchRecord, "id" | "targetKey" | "target">[],
  intents: readonly WatchIntent[],
): WatchTarget[] {
  const entries = existing.map((watch) => ({
    id: watch.id,
    targetKey: watch.targetKey,
    target: watch.target,
  }))
  for (const intent of intents) {
    if (intent.op === "unwatch") {
      const idx = entries.findIndex((entry) => entry.id === intent.watchId)
      if (idx >= 0) entries.splice(idx, 1)
      continue
    }
    const key = watchTargetKey(intent.target)
    const replaced = entries.findIndex((entry) => entry.targetKey === key)
    if (replaced >= 0) entries.splice(replaced, 1)
    if (entries.length >= MAX_WATCHES_PER_THREAD) continue
    entries.push({ id: "", targetKey: key, target: intent.target })
  }
  return entries.map((entry) => entry.target)
}

export function isWatchIntent(value: unknown): value is WatchIntent {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const record = value as Record<string, unknown>
  if (record.op === "unwatch") {
    return typeof record.watchId === "string" && record.watchId.length > 0
  }
  if (record.op !== "watch") return false
  if (typeof record.reason !== "string" || record.reason.length === 0)
    return false
  return isWatchTarget(record.target)
}

function isWatchTarget(value: unknown): value is WatchTarget {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const record = value as Record<string, unknown>
  if (record.kind === "arr_download") {
    return (
      (record.service === "sonarr" || record.service === "radarr") &&
      typeof record.itemId === "number" &&
      Number.isInteger(record.itemId) &&
      record.itemId >= 1
    )
  }
  if (record.kind === "sabnzbd_job") {
    return typeof record.nzoId === "string" && record.nzoId.length > 0
  }
  if (record.kind === "arr_command") {
    return (
      (record.service === "sonarr" || record.service === "radarr") &&
      typeof record.commandId === "number" &&
      Number.isInteger(record.commandId) &&
      record.commandId >= 1
    )
  }
  if (record.kind === "silo_job") {
    return typeof record.jobId === "string" && record.jobId.length > 0
  }
  if (record.kind === "silo_scan") {
    return typeof record.libraryId === "string" && record.libraryId.length > 0
  }
  return false
}

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable"
import { Effect } from "effect"
import { Type } from "typebox"

import {
  hasWatchableService,
  MAX_WATCH_CHAIN,
  MAX_WATCHES_PER_THREAD,
  requiredServerTools,
  UNWATCH_TOOL,
  WATCH_KINDS,
  WATCH_TOOL,
  watchTargetKey,
  type WatchIntent,
  type WatchRecord,
  type WatchTarget,
} from "../watch-types.ts"
import { toolCheck, toText } from "./common.ts"

export interface WatchToolDeps {
  serverToolNames: ReadonlySet<string>
  activeWatches: readonly WatchRecord[]
  chain: number
}

interface WatchParams {
  kind: (typeof WATCH_KINDS)[number]
  reason: string
  service?: "sonarr" | "radarr" | undefined
  itemId?: number | undefined
  downloadId?: string | undefined
  episodeIds?: number[] | undefined
  releaseTitle?: string | undefined
  nzoId?: string | undefined
  commandId?: number | undefined
  jobId?: string | undefined
  libraryId?: string | undefined
  contentId?: string | undefined
  folderQuery?: string | undefined
}

function rejectFields(params: WatchParams, allowed: ReadonlySet<string>): void {
  const disallowed = Object.entries(params)
    .filter(
      ([key, value]) =>
        value !== undefined &&
        key !== "kind" &&
        key !== "reason" &&
        !allowed.has(key),
    )
    .map(([key]) => key)
  if (disallowed.length > 0) {
    throw new Error(`${params.kind} does not accept ${disallowed.join(", ")}`)
  }
}

function parseWatchTarget(params: WatchParams): WatchTarget {
  if (params.kind === "arr_download") {
    rejectFields(
      params,
      new Set([
        "service",
        "itemId",
        "downloadId",
        "episodeIds",
        "releaseTitle",
      ]),
    )
    if (params.service === undefined) {
      throw new Error("arr_download requires service (sonarr or radarr)")
    }
    if (
      params.itemId === undefined ||
      !Number.isInteger(params.itemId) ||
      params.itemId < 1
    ) {
      throw new Error(
        "arr_download requires integer itemId (seriesId or movieId)",
      )
    }
    if (params.service === "radarr" && params.episodeIds !== undefined) {
      throw new Error("episodeIds applies only to sonarr arr_download watches")
    }
    const downloadId = params.downloadId?.trim()
    const releaseTitle = params.releaseTitle?.trim()
    const episodeIds =
      params.episodeIds !== undefined
        ? [...new Set(params.episodeIds)].sort((a, b) => a - b)
        : undefined
    return {
      kind: "arr_download",
      service: params.service,
      itemId: params.itemId,
      ...(downloadId ? { downloadId } : {}),
      ...(episodeIds && episodeIds.length > 0 ? { episodeIds } : {}),
      ...(releaseTitle ? { releaseTitle } : {}),
    }
  }
  if (params.kind === "sabnzbd_job") {
    rejectFields(params, new Set(["nzoId"]))
    const nzoId = params.nzoId?.trim()
    if (!nzoId) throw new Error("sabnzbd_job requires non-empty nzoId")
    return { kind: "sabnzbd_job", nzoId }
  }
  if (params.kind === "arr_command") {
    rejectFields(params, new Set(["service", "commandId"]))
    if (params.service === undefined) {
      throw new Error("arr_command requires service (sonarr or radarr)")
    }
    if (
      params.commandId === undefined ||
      !Number.isInteger(params.commandId) ||
      params.commandId < 1
    ) {
      throw new Error("arr_command requires integer commandId")
    }
    return {
      kind: "arr_command",
      service: params.service,
      commandId: params.commandId,
    }
  }
  if (params.kind === "silo_job") {
    rejectFields(params, new Set(["jobId"]))
    const jobId = params.jobId?.trim()
    if (!jobId || !/^[0-9]+$/.test(jobId)) {
      throw new Error("silo_job requires numeric jobId")
    }
    return { kind: "silo_job", jobId }
  }
  rejectFields(params, new Set(["libraryId", "contentId", "folderQuery"]))
  const libraryId = params.libraryId?.trim()
  if (!libraryId || !/^[0-9]+$/.test(libraryId)) {
    throw new Error("silo_scan requires numeric libraryId")
  }
  const contentId = params.contentId?.trim()
  const folderQuery = params.folderQuery?.trim()
  return {
    kind: "silo_scan",
    libraryId,
    ...(contentId ? { contentId } : {}),
    ...(folderQuery ? { folderQuery } : {}),
  }
}

export function buildWatchTools(deps: WatchToolDeps): ToolRegistration[] {
  if (!hasWatchableService(deps.serverToolNames)) return []
  const watchTool = defineTool({
    name: WATCH_TOOL,
    callers: ["model"],
    // Only returns a validated intent; the host arms it once the run replies.
    replay: "safe",
    description:
      "Ask the host to watch ongoing background work (a download through import, an Arr command, a Silo job, or a Silo scan) after your reply and wake this thread automatically once it finishes, fails, or blocks. " +
      "The host polls read-only service state at zero model cost and adds a watch indicator to your reply footer. " +
      "Use this only for concrete pending work you want to verify or recover from after it completes.",
    parameters: Type.Object({
      kind: Type.Enum(WATCH_KINDS, {
        description:
          "arr_download (Sonarr/Radarr grab through import), sabnzbd_job (SABnzbd nzo_id), arr_command (Sonarr/Radarr commandId), silo_job (Silo jobId), or silo_scan (Silo library or path scan)",
      }),
      reason: Type.String({
        minLength: 1,
        maxLength: 300,
        pattern: "\\S",
        description:
          "What to check or do when the watch wakes this thread (for example, probe imported tracks and confirm Silo playback)",
      }),
      service: Type.Optional(
        Type.Enum(["sonarr", "radarr"] as const, {
          description: "Required for arr_download and arr_command",
        }),
      ),
      itemId: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "Required for arr_download: Sonarr seriesId or Radarr movieId",
        }),
      ),
      downloadId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            "Optional for arr_download: Arr downloadId / SABnzbd nzo_id when already known",
        }),
      ),
      episodeIds: Type.Optional(
        Type.Array(Type.Integer({ minimum: 1 }), {
          minItems: 1,
          maxItems: 50,
          description: "Optional for Sonarr arr_download: episode IDs awaited",
        }),
      ),
      releaseTitle: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 300,
          description:
            "Optional for arr_download: grabbed release title to match before downloadId appears",
        }),
      ),
      nzoId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description: "Required for sabnzbd_job: SABnzbd nzo_id",
        }),
      ),
      commandId: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "Required for arr_command: Sonarr or Radarr command id",
        }),
      ),
      jobId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 64,
          pattern: "^[0-9]+$",
          description: "Required for silo_job: Silo job id",
        }),
      ),
      libraryId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 64,
          pattern: "^[0-9]+$",
          description: "Required for silo_scan: Silo library id",
        }),
      ),
      contentId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            "Optional for silo_scan: Silo content_id to watch for file changes on a path scan",
        }),
      ),
      folderQuery: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            "Optional for silo_scan: folder name query for silo_roots on a path scan",
        }),
      ),
    }),
    execute(params) {
      return Effect.runPromise(
        toolCheck(() => {
          if (deps.chain >= MAX_WATCH_CHAIN) {
            throw new Error(
              `Watch chain limit (${MAX_WATCH_CHAIN}) reached for this thread. Report the current state and ask the reporter to write again.`,
            )
          }
          const reason = params.reason.trim()
          if (!reason) throw new Error("reason must not be blank")
          const target = parseWatchTarget(params)
          const missing = requiredServerTools(target).filter(
            (name) => !deps.serverToolNames.has(name),
          )
          if (missing.length > 0) {
            throw new Error(
              `Cannot watch ${target.kind}: server does not expose ${missing.join(", ")}`,
            )
          }
          const targetKey = watchTargetKey(target)
          const replaces = deps.activeWatches.some(
            (watch) => watch.targetKey === targetKey,
          )
          if (
            !replaces &&
            deps.activeWatches.length >= MAX_WATCHES_PER_THREAD
          ) {
            throw new Error(
              `This thread already has ${MAX_WATCHES_PER_THREAD} active watches. Cancel one with ${UNWATCH_TOOL} or wait for one to finish.`,
            )
          }
          const watchIntent: WatchIntent = { op: "watch", target, reason }
          return {
            output: [
              {
                type: "text" as const,
                text: toText({
                  recorded: true,
                  replaces,
                  targetKey,
                  target,
                  chain: deps.chain,
                  maxChain: MAX_WATCH_CHAIN,
                }),
              },
            ],
            details: { action: WATCH_TOOL, watchIntent },
          }
        }),
      )
    },
  })

  const unwatchTool = defineTool({
    name: UNWATCH_TOOL,
    callers: ["model"],
    replay: "safe",
    description:
      "Cancel an active host watch on this thread by its watchId listed in the prompt.",
    parameters: Type.Object({
      watchId: Type.String({
        minLength: 1,
        maxLength: 128,
        pattern: "\\S",
        description: "Active watch id from the thread prompt",
      }),
    }),
    execute(params) {
      return Effect.runPromise(
        toolCheck(() => {
          const watchId = params.watchId.trim()
          const found = deps.activeWatches.find((watch) => watch.id === watchId)
          if (found === undefined) {
            throw new Error(`No active watch ${watchId} exists on this thread`)
          }
          const watchIntent: WatchIntent = { op: "unwatch", watchId }
          return {
            output: [
              {
                type: "text" as const,
                text: toText({ cancelled: true, watchId }),
              },
            ],
            details: { action: UNWATCH_TOOL, watchIntent },
          }
        }),
      )
    },
  })

  return [watchTool, unwatchTool]
}

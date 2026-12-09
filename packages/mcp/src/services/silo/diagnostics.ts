import { Effect } from "effect"
import { Type } from "typebox"

import type { JsonValue, Signal } from "../../http.ts"
import {
  isJsonObject,
  isNumber,
  isString,
  objectField,
  objectList,
  pick,
  stringList,
  type JsonObject,
} from "../../json.ts"
import { toolCheck, toolFail, type ToolFailure } from "../../tools/errors.ts"
import { resource } from "../../tools/reads.ts"
import { fittingCount, listResult } from "../../tools/results.ts"
import { action } from "../../tools/writes.ts"
import {
  contentIdParam,
  decimalIdParam,
  profileCall,
  readItem,
  readLibraries,
  segment,
  siloCall,
  siloPage,
  siloRecord,
  type SiloAccount,
} from "./client.ts"
import {
  clip,
  compactLibrary,
  compactStoredSubtitle,
  itemLabel,
  titleMatch,
} from "./compact.ts"
import { parseLink } from "./links.ts"

/*
 * Privacy boundaries enforced in code for Silo diagnostic tools:
 *
 * Every run receives every server read, and any member permitted by a gateway
 * can start a run.
 * - `silo_playback` always requires a title (`contentId` or `link`). An
 *   optional `sessionId` is returned only when that session belongs to the
 *   requested title (or one of a series's episodes); otherwise the response
 *   matches a missing session. It never exposes `user_id`, `profile_id`, or
 *   `search` filters, and allowlists only technical playback fields plus
 *   `client_name`, `client_version`, and `is_jellyfin_client` (dropping
 *   account, profile, username, device, user-agent, IP, stream-location, and
 *   network-provider fields). Residual exposure: timestamps, client app name
 *   and version, and activity for the requested title remain visible.
 * - `silo_logs` requires either `playbackSessionId` (obtained from a
 *   title-scoped `silo_playback` read) or `component` from a fixed allowlist
 *   of library, metadata, subtitle, task, plugin, and node-infrastructure
 *   components (`query` only narrows one of those two). Component reads omit
 *   `playback_session_id`. Top-level `user_id`, `session_id`, and `client_ip`
 *   are dropped, `attrs` keeps only an explicit allowlist of technical keys
 *   (dropping `path`, `query`, `original_path`, `ua`, `recipient`, and every
 *   other unlisted key) with a camelCase-aware deny pattern as a second layer,
 *   email and IPv4/IPv6 literals are masked in `message` and string
 *   attributes, entries default to `error,warn`, pages cap at 25 (max 50), and
 *   strings are clipped (300/240 chars). Residual risk: free-text `message`
 *   and `error` strings from allowlisted components or playback sessions can
 *   still contain incidental text that pattern masking does not recognize.
 */

const PAGE_HEADROOM_CHARS = 2_000
const MAX_NAME_CHARS = 200
const MAX_TEXT_CHARS = 500
const MAX_LOG_LINE_CHARS = 300
const MAX_ATTR_STRING_CHARS = 240
const MAX_ATTR_KEYS = 12
const MAX_ATTR_ARRAY_ITEMS = 8
const MAX_ATTR_DEPTH = 2
const DEFAULT_HISTORY_LIMIT = 20
const MAX_HISTORY_LIMIT = 50
const DEFAULT_LOG_LIMIT = 25
const MAX_LOG_LIMIT = 50
const MAX_LIVE_SESSION_PAGES = 5
const LIVE_SESSION_PAGE_SIZE = 200
const MAX_LIVE_SESSIONS_RETURNED = 20
const MAX_LIVE_PARENT_LOOKUPS = 10
const MAX_STALE_SCAN_PAGES = 5
const STALE_SCAN_PAGE_SIZE = 200
const SUBTITLE_SEARCH_TIMEOUT_MS = 45_000
const SUBTITLE_DOWNLOAD_TIMEOUT_MS = 60_000
const MAX_SUBTITLE_RESULTS = 30

const PLAY_METHODS = ["direct", "remux", "transcode"] as const
const LOG_LEVELS = ["error", "warn", "info"] as const

/**
 * Infrastructure and library-machinery components allowed for component-scoped
 * `silo_logs` reads. Audited against Silo's `internal/` slog calls to exclude
 * components that log users, profiles, personal watchlists, auth, HTTP request
 * paths/queries, or per-session playback activity (`auth`, `activitylog`,
 * `historyimport`, `watchsync`, `notifications*`, `jellycompat`, `audiobooks`,
 * `requests`, `catalog`, `playback`, `api`, `transcodenode`, `proxy`,
 * `noderecipe`, `nodecontrol`, `keptsub`, `downloads`, etc.).
 */
const ALLOWED_LOG_COMPONENTS = [
  "scanner",
  "libraryingest",
  "librarymonitor",
  "autoscan",
  "scanqueue",
  "metadata",
  "subtitles",
  "subsync",
  "taskmanager",
  "adminjob",
  "plugins",
  "nodepool",
  "nodeconfig",
  "tonemap",
  "noderouting",
] as const

/**
 * Explicit allowlist of technical attribute keys returned in `silo_logs`
 * `attrs`. Every other key is dropped, including `path`, `query`,
 * `original_path`, `ua`, `recipient`, `url`, `user*`, `profile*`, `session*`,
 * and `device*`.
 */
const ALLOWED_LOG_ATTR_KEYS: ReadonlySet<string> = new Set([
  // Errors, status, timeouts
  "error",
  "err",
  "errors",
  "error_code",
  "reason",
  "reasons",
  "outcome",
  "status",
  "stderr",
  "ffmpeg_err",
  "ffmpeg_stderr",
  "refresh_error",
  "panic",
  "detail",
  "timed_out",
  "timeout",
  "retry_after",
  "retry_in",
  // Media and library identifiers and media paths (never bare HTTP `path`)
  "file_id",
  "media_file_id",
  "content_id",
  "series_id",
  "episode_id",
  "folder_id",
  "library_id",
  "library_name",
  "file_path",
  "root_path",
  "observed_root_path",
  "sample_file_path",
  "resolved_path",
  "physical_path",
  "directory",
  "root",
  "roots",
  "folder",
  "unreadable_paths",
  // Metadata, scanning, tasks, jobs, plugins
  "title",
  "year",
  "season",
  "episode",
  "item_type",
  "content_level",
  "provider",
  "providers",
  "provider_id",
  "plugin_id",
  "capability_id",
  "hook",
  "event_name",
  "version",
  "task",
  "job_id",
  "scan_id",
  "scope",
  "mode",
  "kind",
  "step",
  "backend",
  "source",
  "matcher_path",
  "full_scan",
  "rematch",
  "refresh_queued",
  // Counts, sizes, durations
  "count",
  "total",
  "files",
  "new",
  "updated",
  "deleted",
  "missing",
  "failed",
  "skipped",
  "unreadable",
  "unreadable_files",
  "matched_files",
  "files_moved",
  "files_relinked",
  "files_skipped",
  "items_deleted",
  "checked",
  "processed",
  "inspected",
  "reconciled",
  "deferred",
  "candidates",
  "matches",
  "episodes",
  "seasons",
  "active_jobs",
  "workers",
  "attempts",
  "bytes",
  "bytes_written",
  "freed_bytes",
  "limit_bytes",
  "duration_ms",
  "elapsed_ms",
  "elapsed_sec",
  "took_ms",
  "idle_ms",
  "spawn_ms",
  "manifest_wait_ms",
  "total_ms",
  "scan_duration",
  "match_duration",
  "retry_duration",
  "wait",
  // Subtitles and playback/transcoding machinery
  "subtitle_id",
  "subtitle_track",
  "format",
  "language",
  "timing_offset_ms",
  "timing_scale",
  "stream_index",
  "track",
  "track_number",
  "sync_key",
  "hw_accel",
  "next_hw_accel",
  "next_software_decode",
  "hardware_backend",
  "hardware_device",
  "hardware_filter",
  "failed_device",
  "configured_devices",
  "lost_render_devices",
  "lost_verified_backends",
  "drain_state",
  "resolved",
  "previous_resolved",
  "node",
  "from_node",
  "to_node",
  "node_name",
  "workload",
  "execution",
  "egress",
  "delivery",
  "transport",
  "method",
  "segment",
  "segments",
  "requested_segment",
  "start_segment_number",
  "floor_segment",
  "start_seconds",
  "requested_seek_seconds",
  "duration_seconds",
  "stored_duration_seconds",
  "estimate_kbps",
  "probed",
  "configured",
  "field",
  "env_managed",
  "plan_id",
  "previous_plan_id",
  "sequence",
  "op",
])

/** Secondary defense-in-depth deny check (handles snake_case and camelCase). */
const SENSITIVE_LOG_EXACT: ReadonlySet<string> = new Set([
  "ip",
  "ua",
  "query",
  "path",
  "original_path",
  "recipient",
  "session_id",
  "location",
  "actor",
  "author",
  "member",
  "owner",
  "viewer",
  "login",
  "mail",
  "subject",
  "city",
  "country",
  "region",
  "latitude",
  "longitude",
  "client_id",
  "client_label",
  "client_label_full",
  "network_provider",
  "routing_network_provider",
])

const SENSITIVE_LOG_PATTERN =
  /(?:^|_)(?:user|username|account|profile|display_name|email|impersonator|requester|recipient|user_agent|client_ip|remote_addr|remote_ip|peer_ip|forwarded_for|real_ip|ip_addr|ip_address|stream_location|geo|login_session|token|secret|password|passwd|cookie|authorization|api_key|apikey|credential)s?(?:_id|_name)?$/

const EMAIL_LITERAL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const IPV6_LITERAL =
  /\[[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(?:%[^\]\s]+)?\]|(?<![0-9A-Fa-f:])(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,6}:(?:(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){0,5})?|::(?:(?:ffff:)?(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[0-9A-Fa-f]{1,4}:){0,5}[0-9A-Fa-f]{1,4}))(?:\/\d{1,3})?(?![0-9A-Fa-f:.])/gi
const IPV4_LITERAL =
  /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\/\d{1,2})?\b/g

const contentId = contentIdParam(
  "A Silo content id, such as movie-tmdb-603, series-tvdb-81189, episode-tvdb-81189-1-1, or a plain decimal id",
)
const linkParam = Type.String({
  minLength: 1,
  maxLength: 2_000,
  description:
    "A link to a Silo item or player page someone pasted. Only the ids are taken from it; the link itself is never fetched",
})
const sessionIdParam = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: "^[0-9A-Za-z._:-]+$",
  description: "A playback session id, from silo_playback on that title",
})
const cursorParam = Type.String({
  minLength: 1,
  maxLength: 8_192,
  description: "A result's nextCursor, sent back unchanged",
})

interface ListedSubtitle {
  fileId: string
  provider: string
  subtitleId: string
  language: string
  releaseName: string
  format: string
  score: number
  hearingImpaired: boolean
}

/**
 * Subtitle candidates a recent `silo_subtitle_search` returned to the caller,
 * keyed by file, provider, and result id. `silo_subtitle_download` sends only
 * a candidate returned by this server, using Silo's own metadata rather than
 * model-supplied fields. Outlives write-cache drops like Arr's listed releases.
 */
const listedSubtitles = new Map<
  string,
  { until: number; item: ListedSubtitle }
>()
const LISTED_SUBTITLE_MINUTES = 60
const MAX_LISTED_SUBTITLES = 2_000

function listedSubtitleKey(
  fileId: string,
  provider: string,
  subtitleId: string,
): string {
  return `${fileId}\0${provider}\0${subtitleId}`
}

function rememberSubtitles(fileId: string, results: readonly JsonObject[]) {
  const now = Date.now()
  for (const [key, kept] of listedSubtitles) {
    if (kept.until <= now) listedSubtitles.delete(key)
  }
  for (const row of results) {
    if (
      !isString(row.id) ||
      !isString(row.provider) ||
      !isString(row.language)
    ) {
      continue
    }
    const key = listedSubtitleKey(fileId, row.provider, row.id)
    listedSubtitles.delete(key)
    const oldest = listedSubtitles.keys().next()
    if (listedSubtitles.size >= MAX_LISTED_SUBTITLES && oldest.done !== true) {
      listedSubtitles.delete(oldest.value)
    }
    listedSubtitles.set(key, {
      until: now + LISTED_SUBTITLE_MINUTES * 60_000,
      item: {
        fileId,
        provider: row.provider,
        subtitleId: row.id,
        language: row.language,
        releaseName: isString(row.release_name) ? row.release_name : "",
        format: isString(row.format) ? row.format : "",
        score: isNumber(row.score) ? row.score : 0,
        hearingImpaired: row.hearing_impaired === true,
      },
    })
  }
}

function findListedSubtitle(
  fileId: string,
  provider: string,
  subtitleId: string,
): ListedSubtitle | undefined {
  const kept = listedSubtitles.get(
    listedSubtitleKey(fileId, provider, subtitleId),
  )
  return kept && kept.until > Date.now() ? kept.item : undefined
}

function cursorPage(
  entries: readonly JsonObject[],
  nextCursor: string | undefined,
  around: JsonObject,
  total: number | undefined,
): JsonObject {
  const build = (count: number): JsonObject => ({
    ...around,
    ...(total !== undefined ? { total } : {}),
    listed: count,
    ...(count < entries.length
      ? {
          truncated: `${entries.length - count} more entries of this page did not fit and have no cursor; narrow the read`,
        }
      : nextCursor !== undefined
        ? { nextCursor }
        : {}),
    items: entries.slice(0, count),
  })
  return build(
    fittingCount(entries.length, build, { headroom: PAGE_HEADROOM_CHARS }),
  )
}

function mediaLabel(item: JsonObject): string {
  if (item.type === "episode" && isString(item.series_title)) {
    const season = isNumber(item.season_number)
      ? `S${String(item.season_number).padStart(2, "0")}`
      : ""
    const episode = isNumber(item.episode_number)
      ? `E${String(item.episode_number).padStart(2, "0")}`
      : ""
    const code = `${season}${episode}`
    return [item.series_title, code, isString(item.title) ? item.title : ""]
      .filter((part) => part !== "")
      .join(" ")
  }
  return itemLabel(item)
}

function compactSessionSubtitle(value: JsonValue | undefined): JsonValue {
  if (!isJsonObject(value)) return null
  return pick(value, [
    "track_id",
    "language",
    "codec",
    "format",
    "source",
    "delivery",
    "forced",
    "hearing_impaired",
  ])
}

/**
 * One finalized playback attempt. Allowlisted to technical playback fields and
 * client app name/version; account, profile, username, client IP, device, and
 * stream location are dropped.
 */
function compactPlaybackHistory(entry: JsonObject): JsonObject {
  return {
    session_id: entry.session_id ?? null,
    ...pick(entry, [
      "media_item_id",
      "media_file_id",
      "media_type",
      "season_number",
      "episode_number",
      "library_id",
      "started_at",
      "ended_at",
      "completed",
      "end_reason",
      "start_position_seconds",
      "end_position_seconds",
      "duration_seconds",
      "played_seconds",
      "paused_seconds",
      "play_method",
      "video_decision",
      "audio_decision",
      "route_facts_recorded",
      "output_container",
      "output_protocol",
      "transcode_hw_accel",
      "tone_map_mode",
      "source_container",
      "source_video_codec",
      "source_resolution",
      "source_bitrate_kbps",
      "source_hdr",
      "source_video_range_type",
      "source_audio_codec",
      "source_audio_channels",
      "target_video_codec",
      "target_resolution",
      "target_bitrate_kbps",
      "target_audio_codec",
      "target_audio_channels",
      "is_jellyfin_client",
      "routing_execution",
      "routing_egress",
    ]),
    media_title: clip(entry.media_title, MAX_NAME_CHARS),
    ...(isString(entry.series_title) && entry.series_title !== ""
      ? { series_title: clip(entry.series_title, MAX_NAME_CHARS) }
      : {}),
    ...(isString(entry.library_name) && entry.library_name !== ""
      ? { library_name: clip(entry.library_name, MAX_NAME_CHARS) }
      : {}),
    ...(isString(entry.routing_execution_node_name) &&
    entry.routing_execution_node_name !== ""
      ? {
          routing_execution_node_name: clip(
            entry.routing_execution_node_name,
            MAX_NAME_CHARS,
          ),
        }
      : {}),
    ...(isString(entry.routing_egress_node_name) &&
    entry.routing_egress_node_name !== ""
      ? {
          routing_egress_node_name: clip(
            entry.routing_egress_node_name,
            MAX_NAME_CHARS,
          ),
        }
      : {}),
    adaptation_reasons: stringList(entry.adaptation_reasons).slice(0, 20),
    subtitle: compactSessionSubtitle(entry.subtitle),
    client_name: clip(entry.client_name, MAX_NAME_CHARS),
    client_version: clip(entry.client_version, 64),
  }
}

/**
 * One active playback session. Same allowlist as history: keeps app name and
 * version plus technical stream/track facts, drops every identity, device,
 * user-agent, IP, and network-location field.
 */
function compactLiveSession(session: JsonObject): JsonObject {
  return {
    session_id: session.session_id ?? null,
    ...pick(session, [
      "media_item_id",
      "media_file_id",
      "requested_media_file_id",
      "media_type",
      "season_number",
      "episode_number",
      "started_at",
      "updated_at",
      "position_seconds",
      "file_duration",
      "is_paused",
      "play_method",
      "effective_play_method",
      "video_decision",
      "audio_decision",
      "output_container",
      "output_protocol",
      "transcode_hw_accel",
      "tone_map_mode",
      "source_container",
      "source_video_codec",
      "source_video_resolution",
      "source_video_height",
      "source_bitrate_kbps",
      "audio_track_index",
      "source_audio_language",
      "source_audio_layout",
      "source_audio_codec",
      "source_audio_channels",
      "transcode_audio",
      "target_video_codec",
      "target_resolution",
      "target_bitrate_kbps",
      "stream_bitrate_kbps",
      "target_audio_codec",
      "target_audio_channels",
      "is_jellyfin_client",
      "routing_workload",
      "routing_execution",
      "routing_egress",
    ]),
    media_title: clip(session.media_title, MAX_NAME_CHARS),
    ...(isString(session.series_title) && session.series_title !== ""
      ? { series_title: clip(session.series_title, MAX_NAME_CHARS) }
      : {}),
    ...(isString(session.source_audio_title) &&
    session.source_audio_title !== ""
      ? { source_audio_title: clip(session.source_audio_title, 80) }
      : {}),
    ...(isString(session.routing_execution_node_name) &&
    session.routing_execution_node_name !== ""
      ? {
          routing_execution_node_name: clip(
            session.routing_execution_node_name,
            MAX_NAME_CHARS,
          ),
        }
      : {}),
    ...(isString(session.routing_egress_node_name) &&
    session.routing_egress_node_name !== ""
      ? {
          routing_egress_node_name: clip(
            session.routing_egress_node_name,
            MAX_NAME_CHARS,
          ),
        }
      : {}),
    adaptation_reasons: stringList(session.adaptation_reasons).slice(0, 20),
    subtitle: compactSessionSubtitle(session.subtitle),
    client_name: clip(session.client_name, MAX_NAME_CHARS),
    client_version: clip(session.client_version, 64),
  }
}

function camelToSnake(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
}

function isSensitiveLogKey(key: string): boolean {
  const normalized = camelToSnake(key)
  return normalized
    .split(".")
    .some(
      (part) =>
        SENSITIVE_LOG_EXACT.has(part) || SENSITIVE_LOG_PATTERN.test(part),
    )
}

function isAllowedLogAttrKey(key: string): boolean {
  const lower = key.toLowerCase()
  if (!ALLOWED_LOG_ATTR_KEYS.has(lower)) return false
  return !isSensitiveLogKey(key)
}

/** Masks email addresses and IPv4/IPv6 literals in free-text log strings. */
function maskFreeText(text: string): string {
  return text
    .replace(EMAIL_LITERAL, "[redacted-email]")
    .replace(IPV6_LITERAL, "[redacted-ip]")
    .replace(IPV4_LITERAL, "[redacted-ip]")
}

function scrubLogValue(
  value: JsonValue | undefined,
  depth: number,
): JsonValue | undefined {
  if (value === undefined || value === null) return value
  if (isString(value)) return clip(maskFreeText(value), MAX_ATTR_STRING_CHARS)
  if (typeof value === "number" || typeof value === "boolean") return value
  if (depth >= MAX_ATTR_DEPTH) return "[nested]"
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ATTR_ARRAY_ITEMS)
      .map((entry) => scrubLogValue(entry, depth + 1) ?? null)
  }
  const cleaned = scrubLogObject(value, depth + 1)
  return Object.keys(cleaned).length > 0 ? cleaned : undefined
}

function scrubLogObject(record: JsonObject, depth: number): JsonObject {
  const out: JsonObject = {}
  for (const [key, value] of Object.entries(record)) {
    if (Object.keys(out).length >= MAX_ATTR_KEYS) break
    if (!isAllowedLogAttrKey(key)) continue
    const scrubbed = scrubLogValue(value, depth)
    if (scrubbed !== undefined) out[key] = scrubbed
  }
  return out
}

function compactLogEntry(
  entry: JsonObject,
  includePlaybackSessionId: boolean,
): JsonObject {
  const attrs = objectField(entry, "attrs")
  const cleanedAttrs = attrs ? scrubLogObject(attrs, 0) : {}
  const message = isString(entry.message)
    ? clip(maskFreeText(entry.message), MAX_LOG_LINE_CHARS)
    : null
  return {
    id: entry.id ?? null,
    timestamp: entry.timestamp ?? null,
    level: entry.level ?? null,
    component: clip(entry.component, 64),
    message,
    ...(includePlaybackSessionId &&
    isString(entry.playback_session_id) &&
    entry.playback_session_id !== ""
      ? { playback_session_id: entry.playback_session_id }
      : {}),
    ...(isString(entry.request_id) && entry.request_id !== ""
      ? { request_id: entry.request_id }
      : {}),
    ...(isString(entry.node_id) && entry.node_id !== ""
      ? { node_id: entry.node_id }
      : {}),
    ...(Object.keys(cleanedAttrs).length > 0 ? { attrs: cleanedAttrs } : {}),
  }
}

function compactStaleId(entry: JsonObject): JsonObject {
  return {
    ...pick(entry, [
      "content_id",
      "year",
      "content_type",
      "library_id",
      "provider",
      "provider_id",
      "first_seen_at",
      "last_seen_at",
    ]),
    title: clip(entry.title, MAX_NAME_CHARS),
    library_name: clip(entry.library_name, MAX_NAME_CHARS),
  }
}

function compactMountCheck(check: JsonObject): JsonObject {
  return {
    ...pick(check, ["status", "library_id", "healthy", "checked_at"]),
    library_name: clip(check.library_name, MAX_NAME_CHARS),
    summary: clip(check.summary, MAX_TEXT_CHARS),
    roots: objectList(check.roots)
      .slice(0, 20)
      .map((root) => ({
        path: clip(root.path, MAX_TEXT_CHARS),
        ...pick(root, ["reachable", "suspect_empty", "error_code"]),
        ...(isString(root.error_message)
          ? { error_message: clip(root.error_message, MAX_TEXT_CHARS) }
          : { error_message: null }),
      })),
  }
}

function compactSubtitleCandidate(result: JsonObject): JsonObject {
  return {
    subtitle_id: result.id ?? null,
    ...pick(result, [
      "provider",
      "language",
      "format",
      "score",
      "downloads",
      "hearing_impaired",
      "upload_date",
    ]),
    release_name: clip(result.release_name, MAX_NAME_CHARS),
  }
}

interface PlaybackTarget {
  scope: "series" | "item"
  contentId: string
  widenedFromSeason?: string | undefined
}

function resolvePlaybackTarget(
  account: SiloAccount,
  rawId: string,
  signal: Signal,
): Effect.Effect<PlaybackTarget, ToolFailure> {
  if (rawId.startsWith("series-")) {
    return Effect.succeed({ scope: "series", contentId: rawId })
  }
  if (rawId.startsWith("movie-") || rawId.startsWith("episode-")) {
    return Effect.succeed({ scope: "item", contentId: rawId })
  }
  return readItem(account, rawId, signal, undefined).pipe(
    Effect.map((item): PlaybackTarget => {
      if (item.type === "series") {
        return {
          scope: "series",
          contentId: isString(item.content_id) ? item.content_id : rawId,
        }
      }
      if (item.type === "season" && isString(item.series_id)) {
        return {
          scope: "series",
          contentId: item.series_id,
          widenedFromSeason: rawId,
        }
      }
      return { scope: "item", contentId: rawId }
    }),
    Effect.catchTag("ToolError", () =>
      Effect.succeed<PlaybackTarget>({ scope: "item", contentId: rawId }),
    ),
  )
}

function fastMatchesTarget(
  session: JsonObject,
  target: PlaybackTarget,
): boolean {
  const mediaItemId = isString(session.media_item_id)
    ? session.media_item_id
    : ""
  if (target.scope === "item") return mediaItemId === target.contentId
  if (mediaItemId === target.contentId) return true
  if (target.contentId.startsWith("series-")) {
    const episodePrefix = `episode-${target.contentId.slice("series-".length)}-`
    return (
      session.media_type === "episode" && mediaItemId.startsWith(episodePrefix)
    )
  }
  return false
}

/**
 * Checks whether a single session (history or live) belongs to `target`.
 * Falls back to reading the episode item's `series_id` when a series or
 * episode uses a plain decimal or non-matching content id.
 */
function sessionBelongsToTarget(
  account: SiloAccount,
  session: JsonObject,
  target: PlaybackTarget,
  signal: Signal,
): Effect.Effect<boolean, ToolFailure> {
  if (fastMatchesTarget(session, target)) return Effect.succeed(true)
  if (target.scope !== "series" || session.media_type !== "episode") {
    return Effect.succeed(false)
  }
  const mediaItemId = isString(session.media_item_id)
    ? session.media_item_id
    : ""
  if (mediaItemId === "") return Effect.succeed(false)
  return readItem(account, mediaItemId, signal, undefined).pipe(
    Effect.map((item) => item.series_id === target.contentId),
    Effect.catchTag("ToolError", () => Effect.succeed(false)),
  )
}

interface LiveSessionScan {
  sessions: JsonObject[]
  complete: boolean
}

function readLiveSessions(
  account: SiloAccount,
  signal: Signal,
): Effect.Effect<LiveSessionScan, ToolFailure> {
  const walk = (
    cursor: string | undefined,
    pages: number,
    found: readonly JsonObject[],
  ): Effect.Effect<LiveSessionScan, ToolFailure> =>
    Effect.gen(function* () {
      const page = yield* siloPage(
        "live sessions",
        siloCall(account, "/admin/sessions", {
          query: { limit: LIVE_SESSION_PAGE_SIZE, cursor },
          signal,
        }),
      )
      const all = [...found, ...page.items]
      if (
        page.nextCursor === undefined ||
        pages + 1 >= MAX_LIVE_SESSION_PAGES
      ) {
        return { sessions: all, complete: page.nextCursor === undefined }
      }
      return yield* walk(page.nextCursor, pages + 1, all)
    })
  return walk(undefined, 0, [])
}

interface MatchedLiveSessions {
  sessions: JsonObject[]
  incompleteReason?: string | undefined
}

/**
 * Filters live sessions to `target`. For a series, resolves the parent
 * `series_id` of live episode sessions that did not match by prefix (such as
 * plain decimal content ids) up to `MAX_LIVE_PARENT_LOOKUPS`, and reports if
 * any active streams could not be verified so the result never claims nothing
 * is playing when checks were incomplete.
 */
function filterLiveSessionsForTarget(
  account: SiloAccount,
  scan: LiveSessionScan,
  target: PlaybackTarget,
  signal: Signal,
): Effect.Effect<MatchedLiveSessions, ToolFailure> {
  const direct = scan.sessions.filter((session) =>
    fastMatchesTarget(session, target),
  )
  if (target.scope !== "series") {
    return Effect.succeed({
      sessions: direct,
      ...(scan.complete
        ? {}
        : {
            incompleteReason: `Silo had more than ${MAX_LIVE_SESSION_PAGES * LIVE_SESSION_PAGE_SIZE} active sessions; live_sessions may be incomplete`,
          }),
    })
  }
  const unresolved = scan.sessions.filter(
    (session) =>
      session.media_type === "episode" &&
      isString(session.media_item_id) &&
      session.media_item_id !== "" &&
      !fastMatchesTarget(session, target),
  )
  const uniqueEpisodeIds = [
    ...new Set(unresolved.map((session) => String(session.media_item_id))),
  ]
  const toCheck = uniqueEpisodeIds.slice(0, MAX_LIVE_PARENT_LOOKUPS)
  const uncheckedCount = uniqueEpisodeIds.length - toCheck.length
  return Effect.forEach(
    toCheck,
    (episodeId) =>
      readItem(account, episodeId, signal, undefined).pipe(
        Effect.map((item) => ({
          episodeId,
          belongs: item.series_id === target.contentId,
          unknown: false,
        })),
        Effect.catchTag("ToolError", () =>
          Effect.succeed({ episodeId, belongs: false, unknown: true }),
        ),
      ),
    { concurrency: 4 },
  ).pipe(
    Effect.map((checked): MatchedLiveSessions => {
      const belongingIds = new Set(
        checked.filter((row) => row.belongs).map((row) => row.episodeId),
      )
      const unknownLookups = checked.filter((row) => row.unknown).length
      const matched = [
        ...direct,
        ...unresolved.filter((session) =>
          belongingIds.has(String(session.media_item_id)),
        ),
      ]
      const reasons = [
        ...(scan.complete
          ? []
          : [
              `more than ${MAX_LIVE_SESSION_PAGES * LIVE_SESSION_PAGE_SIZE} active sessions on the server`,
            ]),
        ...(uncheckedCount > 0
          ? [
              `${uncheckedCount} active episode stream(s) exceeded the parent-lookup cap`,
            ]
          : []),
        ...(unknownLookups > 0
          ? [
              `${unknownLookups} active episode stream(s) could not be resolved to a series`,
            ]
          : []),
      ]
      return {
        sessions: matched,
        ...(reasons.length > 0
          ? {
              incompleteReason: `live_sessions may be incomplete: ${reasons.join("; ")}`,
            }
          : {}),
      }
    }),
  )
}

function readSubtitleProviderStatus(
  account: SiloAccount,
  signal: Signal,
): Effect.Effect<{ enabled: boolean; providers: string[] }, ToolFailure> {
  return siloRecord(
    "subtitle provider status",
    profileCall(account, "/subtitles/providers/status", { signal }),
  ).pipe(
    Effect.map((status) => ({
      enabled: status.enabled === true,
      providers: stringList(status.providers),
    })),
  )
}

function readStoredSubtitles(
  account: SiloAccount,
  fileId: string,
  signal: Signal,
): Effect.Effect<JsonObject[], ToolFailure> {
  return siloRecord(
    `media file ${fileId}`,
    profileCall(account, `/subtitles/${segment(fileId)}`, { signal }),
  ).pipe(Effect.map((stored) => objectList(stored.subtitles)))
}

function scanStaleIds(
  account: SiloAccount,
  contentId: string,
  query: string | undefined,
  signal: Signal,
): Effect.Effect<JsonObject[], ToolFailure> {
  const walk = (
    cursor: string | undefined,
    pages: number,
    found: readonly JsonObject[],
  ): Effect.Effect<JsonObject[], ToolFailure> =>
    Effect.gen(function* () {
      const page = yield* siloPage(
        "stale provider ids",
        siloCall(account, "/libraries/stale-ids", {
          query: { q: query, limit: STALE_SCAN_PAGE_SIZE, cursor },
          signal,
        }),
      )
      const matched = [
        ...found,
        ...page.items.filter((entry) => entry.content_id === contentId),
      ]
      if (page.nextCursor === undefined || pages + 1 >= MAX_STALE_SCAN_PAGES) {
        return matched
      }
      return yield* walk(page.nextCursor, pages + 1, matched)
    })
  return walk(undefined, 0, [])
}

function findStaleIdsForItem(
  account: SiloAccount,
  contentId: string,
  title: string | undefined,
  signal: Signal,
): Effect.Effect<JsonObject[], ToolFailure> {
  const trimmed = title?.trim()
  if (trimmed === undefined || trimmed === "") {
    return scanStaleIds(account, contentId, undefined, signal)
  }
  return scanStaleIds(account, contentId, trimmed, signal).pipe(
    Effect.flatMap((narrowed) =>
      narrowed.length > 0
        ? Effect.succeed(narrowed)
        : scanStaleIds(account, contentId, undefined, signal),
    ),
  )
}

function resolveContentIdFromInput(params: {
  contentId?: string | undefined
  link?: string | undefined
}): Effect.Effect<string, ToolFailure> {
  if (params.contentId !== undefined) return Effect.succeed(params.contentId)
  return toolCheck(() => parseLink(params.link ?? "")).pipe(
    Effect.flatMap((parsed) => {
      if (parsed.kind === "catalog") {
        return toolFail(
          `the link is Silo's request page of ${parsed.type} TMDB ${parsed.tmdbId}: resolve its contentId with silo_by_provider_id first`,
        )
      }
      if (parsed.kind === "library") {
        return toolFail(
          `the link is library ${parsed.libraryId}'s page, not a title: pass a movie, series, or episode contentId or link`,
        )
      }
      return Effect.succeed(parsed.contentId)
    }),
  )
}

function providerIdsSnapshot(item: JsonObject): JsonObject {
  const blankToNull = (value: JsonValue | undefined): JsonValue =>
    isString(value) && value !== "" ? value : null
  return {
    tmdb_id: blankToNull(item.tmdb_id),
    tvdb_id: blankToNull(item.tvdb_id),
    imdb_id: blankToNull(item.imdb_id),
  }
}

export function siloDiagnosticReads(account: SiloAccount) {
  return {
    playback: resource({
      description:
        "Playback history and active streams for one movie, series, or episode, or one session's detail for that title. " +
        "Pass exactly one of contentId or link; optionally add sessionId to inspect a single session belonging to that title. " +
        "playMethod filters history by direct, remux, or transcode; entries also carry video_decision, audio_decision, and (on live sessions) effective_play_method (including direct_stream), adaptation reasons, source and target codecs and resolution, subtitle delivery, audio track (on live sessions), client app and version, and end reason. " +
        "Account, profile, user, device, IP, and location fields are dropped",
      params: Type.Object({
        contentId: Type.Optional(contentId),
        link: Type.Optional(linkParam),
        sessionId: Type.Optional(sessionIdParam),
        playMethod: Type.Optional(
          Type.Enum(PLAY_METHODS, {
            description: "Filter history by play method",
          }),
        ),
        limit: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: MAX_HISTORY_LIMIT,
            description: "Entries per page (default 20, max 50)",
          }),
        ),
        cursor: Type.Optional(cursorParam),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const titleSelectors = [params.contentId, params.link].filter(
            (value) => value !== undefined,
          )
          if (titleSelectors.length !== 1) {
            return yield* toolFail(
              "pass exactly one of contentId or link (sessionId requires a title selector too)",
            )
          }
          const rawId = yield* resolveContentIdFromInput(params)
          const target = yield* resolvePlaybackTarget(account, rawId, signal)
          const seasonNote =
            target.widenedFromSeason !== undefined
              ? `${target.widenedFromSeason} is a season id; Silo filters playback history by series or episode, so this covers the whole series (${target.contentId})`
              : undefined
          if (params.sessionId !== undefined) {
            if (
              params.cursor !== undefined ||
              params.playMethod !== undefined
            ) {
              return yield* toolFail(
                "playMethod and cursor apply only when listing a title's history, not when reading one sessionId",
              )
            }
            const missingMessage = `silo has no playback session ${params.sessionId} for ${target.contentId}`
            const finalized = yield* siloCall(
              account,
              `/admin/playback-history/${segment(params.sessionId)}`,
              { signal },
            ).pipe(
              Effect.map((value) => (isJsonObject(value) ? value : undefined)),
              Effect.catchTag("HttpError", (error) =>
                error.status === 404
                  ? Effect.succeed(undefined)
                  : Effect.fail(error),
              ),
            )
            if (finalized !== undefined) {
              const belongs = yield* sessionBelongsToTarget(
                account,
                finalized,
                target,
                signal,
              )
              if (!belongs) return yield* toolFail(missingMessage)
              return {
                source: "history",
                target: { content_id: target.contentId, scope: target.scope },
                ...(seasonNote !== undefined ? { note: seasonNote } : {}),
                session: compactPlaybackHistory(finalized),
              }
            }
            const liveScan = yield* readLiveSessions(account, signal)
            const live = liveScan.sessions.find(
              (entry) => entry.session_id === params.sessionId,
            )
            if (live !== undefined) {
              const belongs = yield* sessionBelongsToTarget(
                account,
                live,
                target,
                signal,
              )
              if (!belongs) return yield* toolFail(missingMessage)
              return {
                source: "live",
                target: { content_id: target.contentId, scope: target.scope },
                ...(seasonNote !== undefined ? { note: seasonNote } : {}),
                session: compactLiveSession(live),
              }
            }
            return yield* toolFail(missingMessage)
          }
          const limit = params.limit ?? DEFAULT_HISTORY_LIMIT
          const [history, liveScan] = yield* Effect.all(
            [
              siloPage(
                "playback history",
                siloCall(account, "/admin/playback-history", {
                  query: {
                    ...(target.scope === "series"
                      ? { series_id: target.contentId }
                      : { media_item_id: target.contentId }),
                    play_method: params.playMethod,
                    limit,
                    cursor: params.cursor,
                  },
                  signal,
                }),
              ),
              params.cursor === undefined
                ? readLiveSessions(account, signal)
                : Effect.succeed<LiveSessionScan | undefined>(undefined),
            ],
            { concurrency: "unbounded" },
          )
          const matchedLive =
            liveScan === undefined
              ? undefined
              : yield* filterLiveSessionsForTarget(
                  account,
                  liveScan,
                  target,
                  signal,
                )
          const notes = [
            ...(seasonNote !== undefined ? [seasonNote] : []),
            ...(matchedLive?.incompleteReason !== undefined
              ? [matchedLive.incompleteReason]
              : []),
          ]
          return yield* toolCheck(() =>
            cursorPage(
              history.items.map(compactPlaybackHistory),
              history.nextCursor,
              {
                target: { content_id: target.contentId, scope: target.scope },
                ...(matchedLive !== undefined
                  ? {
                      live_sessions: matchedLive.sessions
                        .slice(0, MAX_LIVE_SESSIONS_RETURNED)
                        .map(compactLiveSession),
                    }
                  : {}),
                ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
              },
              undefined,
            ),
          )
        }),
    }),
    logs: resource({
      description:
        "Silo's retained application logs, newest first. Defaults to error and warn levels. " +
        "Requires either playbackSessionId (from silo_playback on the reported title) or component (from the infrastructure allowlist); query only narrows one of those two. " +
        "Component reads omit playback_session_id. Only allowlisted technical attributes are kept, email and IP literals are masked, and lines are capped and clipped",
      params: Type.Object({
        component: Type.Optional(
          Type.Enum(ALLOWED_LOG_COMPONENTS, {
            description:
              "Infrastructure component to inspect; required unless playbackSessionId is passed",
          }),
        ),
        playbackSessionId: Type.Optional(sessionIdParam),
        query: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 200,
            description:
              "Optional case-insensitive substring match over log messages, used with component or playbackSessionId",
          }),
        ),
        levels: Type.Optional(
          Type.Array(Type.Enum(LOG_LEVELS), {
            minItems: 1,
            maxItems: 3,
            description: "Log levels to read (defaults to error and warn)",
          }),
        ),
        limit: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: MAX_LOG_LIMIT,
            description: "Entries per page (default 25, max 50)",
          }),
        ),
        cursor: Type.Optional(cursorParam),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          if (
            params.component === undefined &&
            params.playbackSessionId === undefined
          ) {
            return yield* toolFail(
              "pass component (from the infrastructure allowlist) or playbackSessionId; query alone is not allowed",
            )
          }
          const levels = [...new Set(params.levels ?? ["error", "warn"])]
          const includePlaybackSessionId =
            params.playbackSessionId !== undefined
          const page = yield* siloPage(
            "application logs",
            siloCall(account, "/admin/logs/app", {
              query: {
                level: levels.join(","),
                q: params.query,
                component: params.component,
                playback_session_id: params.playbackSessionId,
                limit: params.limit ?? DEFAULT_LOG_LIMIT,
                cursor: params.cursor,
              },
              signal,
            }),
          )
          return yield* toolCheck(() =>
            cursorPage(
              page.items.map((entry) =>
                compactLogEntry(entry, includePlaybackSessionId),
              ),
              page.nextCursor,
              { levels },
              undefined,
            ),
          )
        }),
    }),
    stale_ids: resource({
      description:
        "Catalog items whose stored TMDB, TVDB, or IMDb id returned 404 at the metadata provider during refresh and still affects the item's identity. " +
        "query matches title, provider, provider id, or library name. Use silo_rematch_stale_id or silo_identify_title to repair one",
      params: Type.Object({
        query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        cursor: Type.Optional(cursorParam),
      }),
      run: (params, signal) =>
        siloPage(
          "stale provider ids",
          siloCall(account, "/libraries/stale-ids", {
            query: { q: params.query, limit: 50, cursor: params.cursor },
            signal,
          }),
        ).pipe(
          Effect.flatMap((page) =>
            toolCheck(() =>
              cursorPage(
                page.items.map(compactStaleId),
                page.nextCursor,
                {},
                page.total,
              ),
            ),
          ),
        ),
    }),
    subtitle_search: resource({
      description:
        "Search Silo's configured external subtitle providers for one media file without changing anything in Silo. " +
        "Reports providers_enabled: false when this Silo has no subtitle providers configured. " +
        "Pass a candidate's provider and subtitle_id to silo_subtitle_download to store it",
      params: Type.Object({
        fileId: decimalIdParam("The file's id, from silo_title or silo_tracks"),
        languages: Type.Array(Type.String({ minLength: 2, maxLength: 64 }), {
          minItems: 1,
          maxItems: 10,
          description: "BCP 47 tags or ISO 639 codes, such as en, de, or pt-BR",
        }),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const status = yield* readSubtitleProviderStatus(account, signal)
          if (!status.enabled) {
            // Confirm the file exists so a bad fileId still fails as 404.
            yield* readStoredSubtitles(account, params.fileId, signal)
            return {
              file_id: params.fileId,
              providers_enabled: false,
              providers: [],
              warnings: [],
              total: 0,
              listed: 0,
              items: [],
              note: "Silo has no subtitle providers configured; external subtitle search cannot run here",
            }
          }
          const response = yield* siloRecord(
            `subtitle search for file ${params.fileId}`,
            profileCall(account, "/subtitles/search", {
              method: "POST",
              body: {
                media_file_id: params.fileId,
                languages: params.languages,
              },
              signal,
              timeoutMs: SUBTITLE_SEARCH_TIMEOUT_MS,
            }),
          )
          const results = objectList(response.results)
          const capped = results.slice(0, MAX_SUBTITLE_RESULTS)
          const page = listResult(capped.map(compactSubtitleCandidate), {
            total: results.length,
          })
          const listed = isNumber(page.listed) ? page.listed : capped.length
          rememberSubtitles(params.fileId, capped.slice(0, listed))
          return {
            file_id: params.fileId,
            providers_enabled: true,
            providers: status.providers,
            warnings: stringList(response.warnings).slice(0, 8),
            ...page,
          }
        }),
    }),
  }
}

export function siloDiagnosticActions(account: SiloAccount) {
  return {
    check_mount: action({
      // Probes root paths on disk and only clears an obsolete empty_root or
      // dead_root scan warning once the mount is healthy again.
      destructive: false,
      description:
        "Probe every configured root folder of one library on disk and report whether each is reachable or suspect-empty. " +
        "When all roots are healthy, Silo also clears an outstanding empty_root or dead_root scan warning on that library",
      params: Type.Object({
        libraryId: decimalIdParam("A library id, from silo_libraries"),
      }),
      lock: (params) => `library:${params.libraryId}`,
      resolve: (params, signal) =>
        readLibraries(account, signal).pipe(
          Effect.flatMap((libraries) => {
            const library = libraries.find(
              (entry) => entry.id === params.libraryId,
            )
            if (library === undefined) {
              return toolFail(
                `silo has no library ${params.libraryId}; nothing was written`,
              )
            }
            const shown = compactLibrary(library)
            const priorWarning = isString(library.scan_warning_code)
              ? library.scan_warning_code
              : null
            return Effect.succeed({
              state: { libraryId: params.libraryId, priorWarning },
              summary: `Check mount health for library ${String(library.name)}`,
              effects: [
                {
                  kind: "check_mount",
                  target: `library ${String(library.name)} (${params.libraryId})`,
                  detail: [
                    `folders ${JSON.stringify(shown.paths)}`,
                    `current warning: ${priorWarning ?? "none"}`,
                  ].join("; "),
                },
              ],
              warnings: [
                "clears an empty_root or dead_root scan warning if every root is healthy; touches no media files",
              ],
            })
          }),
        ),
      write: (params) =>
        siloRecord(
          `mount check for library ${params.libraryId}`,
          siloCall(
            account,
            `/libraries/${segment(params.libraryId)}/check-mount`,
            {
              method: "POST",
            },
          ),
        ).pipe(Effect.map(compactMountCheck)),
      verify: (_params, _result, state) =>
        readLibraries(account, undefined).pipe(
          Effect.map((libraries): JsonValue => {
            const library = libraries.find(
              (entry) => entry.id === state.libraryId,
            )
            const currentWarning = isString(library?.scan_warning_code)
              ? library.scan_warning_code
              : null
            return {
              library_id: state.libraryId,
              scan_warning_code: currentWarning,
              scan_warning_message: isString(library?.scan_warning_message)
                ? clip(library.scan_warning_message, 300)
                : null,
              scan_warning_at: library?.scan_warning_at ?? null,
              ...(state.priorWarning !== null && currentWarning === null
                ? { warning_cleared: state.priorWarning }
                : {}),
            }
          }),
        ),
    }),
    rematch_stale_id: action({
      description:
        "Clear all stored provider ids (TMDB, TVDB, IMDb) on an item listed by silo_stale_ids, remove its stale-id records, and start a background metadata refresh to rematch it. " +
        "Refuses items not currently listed in silo_stale_ids",
      params: Type.Object({
        contentId: contentIdParam(
          "The item's content id, as listed by silo_stale_ids",
        ),
      }),
      lock: (params) => `item:${params.contentId}`,
      resolve: (params, signal) =>
        Effect.gen(function* () {
          const item = yield* readItem(
            account,
            params.contentId,
            signal,
            undefined,
          )
          const title = isString(item.title) ? item.title : undefined
          const stale = yield* findStaleIdsForItem(
            account,
            params.contentId,
            title,
            signal,
          )
          if (stale.length === 0) {
            return yield* toolFail(
              `${itemLabel(item)} (${params.contentId}) has no actionable stale provider id in silo_stale_ids; nothing was written. Use silo_identify_title or silo_refresh_title instead`,
            )
          }
          const staleSummary = stale
            .map(
              (entry) =>
                `${String(entry.provider ?? "unknown")} ${String(entry.provider_id ?? "")}`,
            )
            .join(", ")
          return {
            state: { title },
            summary: `Clear stale provider ids and rematch ${itemLabel(item)}`,
            effects: [
              {
                kind: "rematch_stale_id",
                target: `${itemLabel(item)} (${params.contentId})`,
                detail: [
                  `stale ids: ${staleSummary}`,
                  `current match tmdb ${String(item.tmdb_id ?? "none")}, tvdb ${String(item.tvdb_id ?? "none")}, imdb ${String(item.imdb_id ?? "none")}`,
                  `folders ${JSON.stringify(stringList(item.folder_paths).slice(0, 5))}`,
                ].join("; "),
              },
            ],
            warnings: [
              "clears tmdb_id, tvdb_id, and imdb_id synchronously and starts a background refresh with no job id",
              "if no provider matches or the background refresh fails, Silo only logs the failure and leaves the item with blank provider ids",
              "the item's metadata and content id may change once the background rematch finishes",
            ],
          }
        }),
      write: (params) =>
        siloCall(
          account,
          `/libraries/stale-ids/${segment(params.contentId)}/rematch`,
          { method: "POST" },
        ).pipe(
          Effect.map((): JsonValue => ({
            accepted: true,
            content_id: params.contentId,
          })),
        ),
      verify: (params, _result, state) =>
        Effect.gen(function* () {
          const [remaining, currentItem] = yield* Effect.all(
            [
              findStaleIdsForItem(
                account,
                params.contentId,
                state.title,
                undefined,
              ),
              readItem(account, params.contentId, undefined, undefined).pipe(
                Effect.map((found) => ({ found, error: undefined })),
                Effect.catchTag("ToolError", (error) =>
                  Effect.succeed({ found: undefined, error: error.message }),
                ),
              ),
            ],
            { concurrency: "unbounded" },
          )
          return {
            stale_records_cleared: remaining.length === 0,
            remaining_stale_ids: remaining.map(compactStaleId),
            provider_ids: currentItem.found
              ? providerIdsSnapshot(currentItem.found)
              : null,
            item: currentItem.found
              ? titleMatch(currentItem.found)
              : (currentItem.error ?? null),
            note: "Silo clears stale records and blanks provider ids synchronously, then runs the rematch refresh in the background with no job to poll; stale_records_cleared does not prove rematch succeeded. Re-read the title with silo_title or silo_search shortly, and check silo_logs with component metadata if provider ids stay blank",
          }
        }),
    }),
    subtitle_download: action({
      description:
        "Download one subtitle candidate from a recent silo_subtitle_search and store it on that media file in Silo. " +
        "Every viewer of the file sees the stored subtitle, and Silo starts auto-sync when enabled. Refuses any candidate not returned by silo_subtitle_search on this server",
      params: Type.Object({
        contentId: contentIdParam(
          "The movie's or episode's content id, from silo_title or silo_tracks",
        ),
        fileId: decimalIdParam("The file's id, from silo_title or silo_tracks"),
        provider: Type.String({
          minLength: 1,
          maxLength: 128,
          description: "Provider name from silo_subtitle_search",
        }),
        subtitleId: Type.String({
          minLength: 1,
          maxLength: 512,
          description: "Candidate subtitle_id from silo_subtitle_search",
        }),
      }),
      lock: (params) => `subtitle:${params.fileId}`,
      resolve: (params, signal) =>
        Effect.gen(function* () {
          const candidate = findListedSubtitle(
            params.fileId,
            params.provider,
            params.subtitleId,
          )
          if (candidate === undefined) {
            return yield* toolFail(
              `no recent silo_subtitle_search on this server returned ${params.provider} ${params.subtitleId} for file ${params.fileId}; run silo_subtitle_search first. Nothing was written`,
            )
          }
          const [status, item, versions, stored] = yield* Effect.all(
            [
              readSubtitleProviderStatus(account, signal),
              readItem(account, params.contentId, signal, undefined),
              siloPage(
                "file versions",
                profileCall(
                  account,
                  `/catalog/items/${segment(params.contentId)}/versions`,
                  { signal },
                ),
              ).pipe(Effect.map((page) => page.items)),
              readStoredSubtitles(account, params.fileId, signal),
            ],
            { concurrency: "unbounded" },
          )
          if (!status.enabled || !status.providers.includes(params.provider)) {
            return yield* toolFail(
              `subtitle provider ${params.provider} is not enabled on this Silo (enabled: ${status.providers.join(", ") || "none"}); nothing was written`,
            )
          }
          const version = versions.find(
            (entry) => entry.file_id === params.fileId,
          )
          if (version === undefined) {
            return yield* toolFail(
              `silo lists no file ${params.fileId} on ${params.contentId}; its files are ${versions.map((entry) => String(entry.file_id)).join(", ") || "none"}. Nothing was written`,
            )
          }
          const existing = [
            ...objectList(version.subtitle_tracks).map(
              (track) =>
                `${String(track.language ?? "und")}${track.external === true ? " (sidecar)" : ""}`,
            ),
            ...stored.map(
              (track) => `${String(track.language ?? "und")} (stored)`,
            ),
          ]
          const label = mediaLabel(item)
          return {
            state: { candidate },
            summary: `Download ${candidate.language} subtitle from ${candidate.provider} for ${label} (file ${params.fileId})`,
            effects: [
              {
                kind: "subtitle_download",
                target: `${label} (${params.contentId}, file ${params.fileId})`,
                detail: [
                  `file ${String(clip(version.file_path, MAX_TEXT_CHARS))}`,
                  `candidate ${candidate.language} ${candidate.format || "subtitle"} "${clip(candidate.releaseName, 120)}" (score ${candidate.score}, HI ${candidate.hearingImpaired}) from ${candidate.provider}`,
                  `existing subtitles: ${existing.join(", ") || "none"}`,
                ].join("; "),
              },
            ],
            warnings: [
              "downloads an external subtitle file and stores it on the media file for every viewer",
              "triggers subtitle auto-sync if enabled on Silo; blitzcrank has no tool to delete a stored subtitle",
            ],
          }
        }),
      write: (_params, state) =>
        siloRecord(
          `subtitle download for file ${state.candidate.fileId}`,
          profileCall(account, "/subtitles/download", {
            method: "POST",
            body: {
              media_file_id: state.candidate.fileId,
              provider: state.candidate.provider,
              subtitle_id: state.candidate.subtitleId,
              language: state.candidate.language,
              release_name: state.candidate.releaseName,
              score: state.candidate.score,
              hearing_impaired: state.candidate.hearingImpaired,
            },
            timeoutMs: SUBTITLE_DOWNLOAD_TIMEOUT_MS,
          }),
        ).pipe(
          Effect.map((response): JsonValue => {
            const stored = objectField(response, "subtitle")
            return stored ? { subtitle: compactStoredSubtitle(stored) } : null
          }),
        ),
      verify: (params, result) =>
        readStoredSubtitles(account, params.fileId, undefined).pipe(
          Effect.map((stored): JsonValue => {
            const created = isJsonObject(result)
              ? objectField(result, "subtitle")
              : undefined
            const createdId = isString(created?.id) ? created.id : undefined
            const matched =
              createdId === undefined
                ? undefined
                : stored.find((entry) => entry.id === createdId)
            return {
              ...(matched !== undefined
                ? { confirmed: `stored subtitle ${createdId} is on the file` }
                : {
                    warning:
                      "the downloaded subtitle id was not listed on read-back; read silo_tracks",
                  }),
              subtitle: matched ? compactStoredSubtitle(matched) : null,
              stored_subtitles_count: stored.length,
            }
          }),
        ),
    }),
  }
}

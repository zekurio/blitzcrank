import type { JsonValue } from "../../http.ts"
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

/*
 * Every Silo result is cut down to an allowlist of fields. Artwork, cast,
 * ratings, who asked for a request, and the acting profile's own watch state
 * never leave this module.
 */

const MAX_NAME_CHARS = 200
const MAX_TEXT_CHARS = 500
const MAX_TRACK_TITLE_CHARS = 80
const MAX_FOLDERS = 10
const MAX_TRACKS = 64
const MAX_REASONS = 6

export function clip(value: JsonValue | undefined, max: number): JsonValue {
  if (isString(value)) {
    return value.length > max ? `${value.slice(0, max)}…` : value
  }
  return value ?? null
}

function paths(value: JsonValue | undefined): JsonValue[] {
  return stringList(value)
    .slice(0, MAX_FOLDERS)
    .map((path) => clip(path, MAX_TEXT_CHARS))
}

const PROVIDER_FIELDS = ["tmdb_id", "tvdb_id", "imdb_id"] as const

/** A movie, series, or episode as a catalog list names it. */
export function compactCard(card: JsonObject): JsonObject {
  return {
    content_id: card.content_id ?? null,
    type: card.type ?? null,
    title: clip(card.title, MAX_NAME_CHARS),
    year: card.year ?? null,
    status: card.status ?? null,
    ...pick(card, PROVIDER_FIELDS),
    ...pick(card, ["series_id", "season_number", "episode_number"]),
    ...(card.series_title !== undefined
      ? { series_title: clip(card.series_title, MAX_NAME_CHARS) }
      : {}),
  }
}

/** What identifies an item's match, for comparing one before and after. */
export function titleMatch(item: JsonObject): JsonObject {
  return {
    content_id: item.content_id ?? null,
    type: item.type ?? null,
    title: clip(item.title, MAX_NAME_CHARS),
    year: item.year ?? null,
    tmdb_id: item.tmdb_id ?? null,
    tvdb_id: item.tvdb_id ?? null,
    imdb_id: item.imdb_id ?? null,
    folder_paths: paths(item.folder_paths),
    ...(Array.isArray(item.versions) && item.versions.length > 0
      ? {
          file_paths: objectList(item.versions)
            .slice(0, MAX_FOLDERS)
            .map((version) => clip(version.file_path, MAX_TEXT_CHARS)),
        }
      : {}),
  }
}

export function compactItem(item: JsonObject): JsonObject {
  const locked = Array.isArray(item.locked_fields)
    ? item.locked_fields.length
    : 0
  return {
    ...titleMatch(item),
    original_title: clip(item.original_title, MAX_NAME_CHARS),
    ...pick(item, [
      "item_source",
      "show_status",
      "release_date",
      "first_air_date",
      "last_air_date",
      "season_count",
      "episode_count",
      "availability",
      "series_id",
      "series_title",
      "season_number",
      "episode_number",
      "added_at",
    ]),
    ...(locked > 0 ? { locked_fields: locked } : {}),
  }
}

/** A title as a person names it; a season or episode names its series. */
export function itemLabel(item: JsonObject): string {
  const title = String(item.title ?? "untitled")
  const series = isString(item.series_title) ? item.series_title : undefined
  const pad = (value: JsonValue | undefined) =>
    String(value ?? "?").padStart(2, "0")
  if (item.type === "season" && series !== undefined) {
    return `${series} season ${String(item.season_number ?? "?")}`
  }
  if (item.type === "episode" && series !== undefined) {
    return `${series} S${pad(item.season_number)}E${pad(item.episode_number)} "${title}"`
  }
  const year = isNumber(item.year) ? ` (${item.year})` : ""
  return `${title}${year}`
}

function videoTrack(track: JsonObject): JsonObject {
  return pick(track, [
    "codec",
    "profile",
    "width",
    "height",
    "bit_depth",
    "frame_rate",
    "video_range",
    "video_range_type",
    "dolby_vision",
    "dv_profile",
    "hdr10_plus",
    "interlaced",
  ])
}

export function compactAudioTrack(track: JsonObject): JsonObject {
  return {
    ...pick(track, [
      "language",
      "codec",
      "profile",
      "channels",
      "layout",
      "default",
    ]),
    title: clip(track.title ?? track.embedded_title, MAX_TRACK_TITLE_CHARS),
  }
}

export function compactSubtitleTrack(track: JsonObject): JsonObject {
  return {
    ...pick(track, [
      "index",
      "language",
      "codec",
      "external",
      "forced",
      "hearing_impaired",
      "default",
    ]),
    ...(track.file_name !== undefined
      ? { file_name: clip(track.file_name, MAX_TEXT_CHARS) }
      : {}),
    title: clip(track.title ?? track.embedded_title, MAX_TRACK_TITLE_CHARS),
  }
}

/**
 * One file of an item. Silo reads tracks at scan time and never probes on a
 * read, so a file it has not read carries no track lists rather than empty
 * ones.
 */
export function compactVersion(
  version: JsonObject,
  tracks: "summary" | "all",
): JsonObject {
  const video = objectList(version.video_tracks)
  const audio = objectList(version.audio_tracks)
  const subtitles = objectList(version.subtitle_tracks)
  const base: JsonObject = {
    file_id: version.file_id ?? null,
    file_path: clip(version.file_path, MAX_TEXT_CHARS),
    ...pick(version, [
      "container",
      "codec_video",
      "codec_audio",
      "resolution",
      "hdr",
      "file_size",
      "duration",
      "bitrate",
      "edition_raw",
      "multi_episode_start",
      "multi_episode_end",
      "added_at",
    ]),
    tracks_read:
      version.video_tracks !== undefined || version.audio_tracks !== undefined,
  }
  if (tracks === "summary") {
    return {
      ...base,
      audio_languages: audio.map((track) => track.language ?? "und"),
      subtitle_languages: subtitles.map(
        (track) =>
          `${String(track.language ?? "und")}${track.external === true ? " (sidecar)" : ""}${track.forced === true ? " (forced)" : ""}`,
      ),
    }
  }
  return {
    ...base,
    video: video.slice(0, 4).map(videoTrack),
    audio: audio.slice(0, MAX_TRACKS).map(compactAudioTrack),
    subtitles: subtitles.slice(0, MAX_TRACKS).map(compactSubtitleTrack),
    ...(audio.length > MAX_TRACKS || subtitles.length > MAX_TRACKS
      ? {
          truncated: `the file has ${audio.length} audio and ${subtitles.length} subtitle tracks and ${MAX_TRACKS} of each are listed: a language not listed may be among the rest`,
        }
      : {}),
  }
}

/** A subtitle Silo downloaded or someone uploaded, stored beside the file. */
export function compactStoredSubtitle(subtitle: JsonObject): JsonObject {
  const sync = objectField(subtitle, "sync")
  return {
    ...pick(subtitle, [
      "id",
      "language",
      "format",
      "provider",
      "hearing_impaired",
      "created_at",
      "timing",
    ]),
    release_name: clip(subtitle.release_name, MAX_NAME_CHARS),
    ...(sync ? { sync: pick(sync, ["status", "failure", "phase"]) } : {}),
  }
}

export function compactSeason(season: JsonObject): JsonObject {
  return {
    ...pick(season, [
      "content_id",
      "season_number",
      "episode_count",
      "availability",
      "air_date",
      "is_specials",
    ]),
    title: clip(season.title, MAX_NAME_CHARS),
  }
}

export function compactEpisode(episode: JsonObject): JsonObject {
  return {
    ...pick(episode, [
      "content_id",
      "season_number",
      "episode_number",
      "episode_number_end",
      "air_date",
    ]),
    title: clip(episode.title, MAX_NAME_CHARS),
    files: objectList(episode.files).map((file) =>
      pick(file, [
        "file_id",
        "resolution",
        "codec_video",
        "container",
        "file_size",
        "hdr",
        "unreadable",
      ]),
    ),
  }
}

/** A file of an item as the admin file list has it, with its path. */
export function compactAdminFile(file: JsonObject): JsonObject {
  return {
    id: file.id ?? null,
    file_path: clip(file.file_path, MAX_TEXT_CHARS),
    ...pick(file, ["library_id", "season_number", "episode_number"]),
    observed_root_path: clip(file.observed_root_path, MAX_TEXT_CHARS),
  }
}

export function compactLibrary(library: JsonObject): JsonObject {
  return {
    ...pick(library, ["id", "type", "enabled"]),
    name: clip(library.name, MAX_NAME_CHARS),
    paths: paths(library.paths),
    ...pick(library, [
      "metadata_language",
      "episode_order_provider",
      "realtime_monitoring",
      "last_scanned_at",
      "scan_warning_at",
      "scan_warning_code",
    ]),
    ...(library.scan_warning_message !== undefined
      ? { scan_warning_message: clip(library.scan_warning_message, 300) }
      : {}),
  }
}

/** A folder Silo grouped files under, with what it inferred the title is. */
export function compactRoot(root: JsonObject): JsonObject {
  return {
    root_path: clip(root.root_path, MAX_TEXT_CHARS),
    title: clip(root.title, MAX_NAME_CHARS),
    ...pick(root, [
      "year",
      "state",
      "inferred_type",
      "type_confidence",
      "content_id",
      ...PROVIDER_FIELDS,
      "observed_file_count",
      "library_id",
      "last_seen_at",
    ]),
    sample_file_path: clip(root.sample_file_path, MAX_TEXT_CHARS),
    ...(isJsonObject(root.active_override)
      ? { override: root.active_override }
      : {}),
  }
}

export function compactUnmatchedFile(file: JsonObject): JsonObject {
  return {
    id: file.id ?? null,
    file_path: clip(file.file_path, MAX_TEXT_CHARS),
    ...pick(file, ["container", "file_size", "media_folder_id"]),
  }
}

export function compactUnmatchedItem(item: JsonObject): JsonObject {
  return {
    ...pick(item, ["content_id", "content_type", "year", "status"]),
    title: clip(item.title, MAX_NAME_CHARS),
    ...pick(item, ["library_id", "ignored_at"]),
    library_name: clip(item.library_name, MAX_NAME_CHARS),
  }
}

export function compactJob(job: JsonObject): JsonObject {
  const failure = objectField(job, "failure")
  return {
    ...pick(job, [
      "id",
      "kind",
      "state",
      "terminal",
      "created_at",
      "started_at",
      "finished_at",
      "library_id",
      "progress",
      "item_result",
      "refresh_result",
    ]),
    ...(job.library_name !== undefined
      ? { library_name: clip(job.library_name, MAX_NAME_CHARS) }
      : {}),
    ...(job.source_label !== undefined
      ? { source_label: clip(job.source_label, MAX_NAME_CHARS) }
      : {}),
    ...(failure
      ? {
          failure: {
            type: failure.type ?? null,
            title: clip(failure.title, MAX_NAME_CHARS),
            detail: clip(failure.detail, MAX_TEXT_CHARS),
            retryable: failure.retryable ?? null,
          },
        }
      : {}),
  }
}

function taskRun(run: JsonObject): JsonObject {
  return {
    ...pick(run, [
      "status",
      "started_at",
      "completed_at",
      "duration_ms",
      "result_data",
    ]),
    ...(run.error_message !== undefined
      ? { error_message: clip(run.error_message, MAX_TEXT_CHARS) }
      : {}),
    ...(Array.isArray(run.steps)
      ? {
          failed_steps: objectList(run.steps)
            .filter((step) => step.status === "failed")
            .map((step) => step.key ?? null),
        }
      : {}),
  }
}

export function compactTask(task: JsonObject): JsonObject {
  const last = objectField(task, "last_execution")
  return {
    ...pick(task, [
      "key",
      "category",
      "state",
      "progress",
      "started_at",
      "next_run_at",
      "manual_only",
    ]),
    name: clip(task.name, MAX_NAME_CHARS),
    last_execution: last ? taskRun(last) : null,
  }
}

export function compactTaskRun(run: JsonObject): JsonObject {
  return { id: run.id ?? null, ...taskRun(run) }
}

export function compactCandidate(candidate: JsonObject): JsonObject {
  return {
    provider_ids: candidate.provider_ids ?? null,
    title: clip(candidate.title, MAX_NAME_CHARS),
    year: candidate.year ?? null,
    content_type: candidate.content_type ?? null,
    ...pick(candidate, ["match_score"]),
    match_reasons: stringList(candidate.match_reasons).slice(0, MAX_REASONS),
    ...(candidate.original_title !== undefined
      ? { original_title: clip(candidate.original_title, MAX_NAME_CHARS) }
      : {}),
    overview: clip(candidate.overview, 300),
  }
}

function download(value: JsonValue | undefined): JsonValue {
  return isJsonObject(value)
    ? pick(value, [
        "phase",
        "percent",
        "bytes_left",
        "estimated_completion_at",
        "updated_at",
      ])
    : null
}

/** One request as the admin queue has it, without who asked. */
export function compactAdminRequest(request: JsonObject): JsonObject {
  return {
    id: request.id ?? null,
    ...pick(request, ["media_type", "tmdb_id", "tvdb_id"]),
    title: clip(request.title, MAX_NAME_CHARS),
    ...pick(request, [
      "year",
      "state",
      "status",
      "outcome",
      "seasons",
      "season_progress",
      "library_content_id",
      "source",
      "integration_kind",
      "external_status",
      "created_at",
      "approved_at",
      "completed_at",
    ]),
    outcome_reason: clip(request.outcome_reason, MAX_TEXT_CHARS),
    last_error: clip(request.last_error, MAX_TEXT_CHARS),
    download: download(request.download),
    targets: objectList(request.targets)
      .slice(0, 6)
      .map((target) => ({
        ...pick(target, [
          "quality",
          "status",
          "integration_kind",
          "external_status",
          "updated_at",
        ]),
        instance_name: clip(target.instance_name, MAX_NAME_CHARS),
        route_name: clip(target.route_name, MAX_NAME_CHARS),
        last_error: clip(target.last_error, MAX_TEXT_CHARS),
        download: download(target.download),
      })),
  }
}

/** A request event, without the admin who acted. */
export function compactEvent(event: JsonObject): JsonObject {
  return {
    ...pick(event, ["type", "created_at"]),
    message: clip(event.message, MAX_TEXT_CHARS),
  }
}

/** A request as the account that made it sees it. */
export function compactOwnRequest(request: JsonObject): JsonObject {
  return {
    id: request.id ?? null,
    ...pick(request, ["media_type", "tmdb_id"]),
    title: clip(request.title, MAX_NAME_CHARS),
    ...pick(request, [
      "year",
      "state",
      "status",
      "outcome",
      "seasons",
      "season_progress",
      "created_at",
    ]),
    outcome_reason: clip(request.outcome_reason, MAX_TEXT_CHARS),
  }
}

function requestState(state: JsonObject | undefined): JsonObject | null {
  if (state === undefined) return null
  return pick(state, [
    "requestable",
    "reason",
    "state",
    "status",
    "request_id",
    "requested_by_viewer",
    "following",
  ])
}

/** A TMDB title as Silo's request search lists it. */
export function compactRequestCard(card: JsonObject): JsonObject {
  return {
    ...pick(card, ["media_type", "tmdb_id"]),
    title: clip(card.title, MAX_NAME_CHARS),
    ...pick(card, [
      "year",
      "release_date",
      "availability",
      "library_content_id",
    ]),
    request: requestState(objectField(card, "request")),
  }
}

export function compactRequestDetail(detail: JsonObject): JsonObject {
  return {
    ...compactRequestCard(detail),
    ...pick(detail, [
      "tvdb_id",
      "imdb_id",
      "status",
      "first_air_date",
      "last_air_date",
      "number_of_seasons",
      "number_of_episodes",
    ]),
    overview: clip(detail.overview, 300),
    genres: stringList(detail.genres).slice(0, 10),
    seasons: objectList(detail.seasons).map((season) => ({
      ...pick(season, [
        "season_number",
        "episode_count",
        "air_date",
        "availability",
        "requested",
      ]),
      name: clip(season.name, MAX_NAME_CHARS),
    })),
  }
}

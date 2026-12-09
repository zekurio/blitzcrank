import { Effect } from "effect"
import { Type } from "typebox"

import type { JsonValue, Signal } from "../../http.ts"
import {
  isJsonObject,
  isNumber,
  isString,
  objectField,
  objectList,
  stringList,
  type JsonObject,
} from "../../json.ts"
import { toolFail, type ToolFailure } from "../../tools/errors.ts"
import { action } from "../../tools/writes.ts"
import {
  contentIdParam,
  decimalIdParam,
  readItem,
  readJob,
  readLibraries,
  segment,
  siloCall,
  siloPage,
  TITLE_KINDS,
  type SiloAccount,
} from "./client.ts"
import {
  compactAdminRequest,
  compactCandidate,
  compactJob,
  compactLibrary,
  compactRoot,
  itemLabel,
  titleMatch,
} from "./compact.ts"
import { holdsProviderId, PROVIDERS, readMatchCandidates } from "./reads.ts"
import {
  findRequest,
  requestLabel,
  searchedText,
  searchQueue,
} from "./requests.ts"

/**
 * Applying a match runs Silo's metadata pipeline before it answers. The
 * write phase gives a call 90 s, so the request's own timeout reports first.
 */
const MATCH_TIMEOUT_MS = 85_000
/** How often, and how many times, a read-back looks at a refresh job. */
const JOB_POLL_MS = 3_000
const JOB_POLLS = 6

const contentId = contentIdParam(
  "A Silo content id, such as movie-tmdb-603, from silo_search or silo_title",
)

/** Whether `path` is `root` or below it. */
function within(path: string, root: string): boolean {
  const base = root.replace(/(?<=.)\/+$/, "")
  return path === base || path.startsWith(`${base}/`)
}

/**
 * The library roots a path scan touches, read right after it is queued, so
 * they show the state the scan starts from. A root is matched by the first
 * folder below the library folder, which is the title's folder in the usual
 * layout.
 */
function scannedRoots(
  account: SiloAccount,
  library: JsonObject | undefined,
  path: string,
): Effect.Effect<JsonValue, ToolFailure> {
  const base = stringList(library?.paths).find((root) => within(path, root))
  const first =
    base === undefined
      ? undefined
      : path
          .slice(base.length)
          .split("/")
          .find((part) => part !== "")
  if (library === undefined || first === undefined) return Effect.succeed(null)
  return siloPage(
    "library folders",
    siloCall(account, "/libraries/roots", {
      query: { library_id: String(library.id), q: first, limit: 20 },
    }),
  ).pipe(
    Effect.map((page): JsonValue =>
      page.items
        .filter(
          (root) =>
            isString(root.root_path) &&
            (within(path, root.root_path) || within(root.root_path, path)),
        )
        .slice(0, 10)
        .map(compactRoot),
    ),
  )
}

/** Reads a job until it is terminal, or until the polls run out. */
function settleJob(
  account: SiloAccount,
  jobId: string,
  polls: number,
): Effect.Effect<JsonObject, ToolFailure> {
  return readJob(account, jobId, undefined).pipe(
    Effect.flatMap((job) =>
      job.terminal === true || polls <= 1
        ? Effect.succeed(job)
        : Effect.sleep(JOB_POLL_MS).pipe(
            Effect.flatMap(() => settleJob(account, jobId, polls - 1)),
          ),
    ),
  )
}

/**
 * The series a season or episode belongs to, so a preview can name the show,
 * its folders, and its match: a season carries none of them itself.
 */
function seriesOf(
  account: SiloAccount,
  item: JsonObject,
  signal: Signal,
): Effect.Effect<JsonObject | undefined, ToolFailure> {
  return (item.type === "season" || item.type === "episode") &&
    isString(item.series_id)
    ? readItem(account, item.series_id, signal, undefined)
    : Effect.succeed(undefined)
}

function matchText(item: JsonObject): string {
  return `match tmdb ${String(item.tmdb_id ?? "none")}, tvdb ${String(item.tvdb_id ?? "none")}, imdb ${String(item.imdb_id ?? "none")}`
}

function itemEffect(
  kind: string,
  item: JsonObject,
  series: JsonObject | undefined,
  detail: string,
) {
  const folders = stringList((series ?? item).folder_paths).slice(0, 5)
  const files = objectList(item.versions)
    .slice(0, 5)
    .map((version) => version.file_path ?? null)
  return {
    kind,
    target: `${itemLabel(item)} (${String(item.content_id)})`,
    detail: [
      ...(series !== undefined
        ? [`series ${itemLabel(series)} (${String(series.content_id)})`]
        : []),
      ...(folders.length > 0 ? [`folders ${JSON.stringify(folders)}`] : []),
      ...(files.length > 0 ? [`files ${JSON.stringify(files)}`] : []),
      matchText(item),
      ...(series !== undefined ? [`series ${matchText(series)}`] : []),
      detail,
    ].join("; "),
  }
}

/** The library a scan targets, checked against Silo's own library folders. */
function scanTarget(
  account: SiloAccount,
  params: { libraryId?: string | undefined; path?: string | undefined },
  signal: Signal,
): Effect.Effect<JsonObject, ToolFailure> {
  return Effect.gen(function* () {
    if (params.libraryId === undefined && params.path === undefined) {
      return yield* toolFail("pass libraryId, path, or both")
    }
    const path = params.path
    // A `.` or `..` segment would make the prefix check below name a library
    // the path does not end up in.
    if (
      path !== undefined &&
      path.split("/").some((part) => part === "." || part === "..")
    ) {
      return yield* toolFail(
        `pass ${path} without . or .. segments; nothing was written`,
      )
    }
    const libraries = yield* readLibraries(account, signal)
    const holding =
      path === undefined
        ? []
        : libraries.filter((library) =>
            stringList(library.paths).some((root) => within(path, root)),
          )
    const named =
      params.libraryId === undefined
        ? undefined
        : libraries.find((library) => library.id === params.libraryId)
    if (params.libraryId !== undefined && named === undefined) {
      return yield* toolFail(
        `silo has no library ${params.libraryId}; nothing was written`,
      )
    }
    if (path !== undefined && holding.length === 0) {
      return yield* toolFail(
        `no Silo library folder holds ${path}; paths are as the Silo host sees them, from silo_libraries. Nothing was written`,
      )
    }
    if (named !== undefined && path !== undefined && !holding.includes(named)) {
      return yield* toolFail(
        `${path} is not below a folder of library ${String(named.name)}; nothing was written`,
      )
    }
    if (named !== undefined) return named
    if (holding.length > 1) {
      return yield* toolFail(
        `${path} is below folders of more than one library; pass libraryId. Nothing was written`,
      )
    }
    return holding[0] ?? {}
  })
}

export function siloActions(account: SiloAccount) {
  return {
    scan: action({
      // The same scan Silo's own library page and autoscan start.
      destructive: false,
      description:
        "Queue a scan of one library, or of one folder or file in it, as Silo's library page and autoscan do: new and changed files are read and files no longer on disk leave the library. " +
        "A file path widens to its folder. A path is as the Silo host sees it. It returns once the scan is queued, before any file is found",
      params: Type.Object({
        libraryId: Type.Optional(
          decimalIdParam("A library id, from silo_libraries"),
        ),
        path: Type.Optional(
          Type.String({
            minLength: 2,
            maxLength: 4_096,
            pattern: "^/",
            description:
              "An absolute folder or file path below a library folder, as silo_libraries lists them",
          }),
        ),
      }),
      lock: (params) =>
        params.libraryId !== undefined
          ? `library:${params.libraryId}`
          : `path:${String(params.path)}`,
      resolve: (params, signal) =>
        scanTarget(account, params, signal).pipe(
          Effect.map((library) => {
            const shown = compactLibrary(library)
            return {
              state: { libraryId: String(library.id) },
              summary: `Scan ${params.path ?? "every folder"} in library ${String(library.name)}`,
              effects: [
                {
                  kind: "scan",
                  target: `library ${String(library.name)} (${String(library.id)})`,
                  detail: [
                    params.path !== undefined
                      ? `path ${params.path}`
                      : `folders ${JSON.stringify(shown.paths)}`,
                    `last scanned ${String(library.last_scanned_at ?? "never")}`,
                  ].join("; "),
                },
              ],
              warnings: [
                "a scan only queues work: read the title or the library's folders afterwards to see what it found",
              ],
            }
          }),
        ),
      write: (params) =>
        siloCall(account, "/scan", {
          method: "POST",
          body: {
            ...(params.libraryId !== undefined
              ? { library_id: params.libraryId }
              : {}),
            ...(params.path !== undefined ? { path: params.path } : {}),
          },
        }),
      verify: (params, result, state) =>
        Effect.gen(function* () {
          const libraries = yield* readLibraries(account, undefined)
          const library = libraries.find(
            (entry) => entry.id === state.libraryId,
          )
          const roots =
            params.path === undefined
              ? undefined
              : yield* scannedRoots(account, library, params.path)
          return {
            accepted: isJsonObject(result) ? (result.mode ?? null) : null,
            last_scanned_at: library?.last_scanned_at ?? null,
            scan_warning_code: library?.scan_warning_code ?? null,
            ...(roots !== undefined ? { roots_before_scan: roots } : {}),
            note: "the scan is queued or running; this shows no file arrived. Only a full library scan moves last_scanned_at: read the title, silo_roots, or silo_unmatched once it is done",
          }
        }),
    }),
    refresh_title: action({
      description:
        "Refresh one item's metadata from its providers as a Silo job. quick, the default, refreshes it and rescans its folders; locked fields keep their values. " +
        "complete also clears the links between the item and its files and rescans, so the files are matched again, and gives every unlocked field the providers' values, empty when none has one. " +
        "Silo's reset mode, which also removes the item's locked fields, is not offered",
      params: Type.Object({
        contentId,
        mode: Type.Optional(Type.Enum(["quick", "complete"] as const)),
      }),
      lock: (params) => `item:${params.contentId}`,
      resolve: (params, signal) =>
        readItem(account, params.contentId, signal, undefined).pipe(
          Effect.flatMap((item) =>
            seriesOf(account, item, signal).pipe(
              Effect.map((series) => ({ item, series })),
            ),
          ),
          Effect.map((found) => {
            const item = found.item
            const mode = params.mode ?? "quick"
            return {
              state: null,
              summary: `Refresh ${itemLabel(item)} (${mode})`,
              effects: [
                itemEffect("refresh", item, found.series, `mode ${mode}`),
              ],
              warnings:
                mode === "complete"
                  ? [
                      "the item's files are unlinked and matched again; the item can merge onto another item that holds one of its provider ids",
                      "every unlocked field other than the title and artwork, the credits, and the ratings take the providers' values, empty where no provider has one",
                    ]
                  : [
                      "unlocked fields take the providers' current values; a value a provider sends empty is kept",
                    ],
            }
          }),
        ),
      write: (params) =>
        siloCall(
          account,
          `/admin/items/${segment(params.contentId)}/refresh-metadata`,
          { method: "POST", body: { mode: params.mode ?? "quick" } },
        ).pipe(
          Effect.map((job): JsonValue =>
            isJsonObject(job) ? { job: compactJob(job) } : null,
          ),
        ),
      verify: (params, result) =>
        Effect.gen(function* () {
          const queued = isJsonObject(result)
            ? objectField(result, "job")
            : undefined
          if (!isString(queued?.id)) {
            return yield* toolFail(
              "silo answered the refresh without a job id; read silo_jobs",
            )
          }
          const job = yield* settleJob(account, queued.id, JOB_POLLS)
          const moved = objectField(job, "item_result")?.detail_content_id
          const item = yield* readItem(
            account,
            isString(moved) ? moved : params.contentId,
            undefined,
            undefined,
          ).pipe(
            Effect.map((found): JsonValue => titleMatch(found)),
            Effect.catchTag("ToolError", (error) =>
              Effect.succeed<JsonValue>(error.message),
            ),
          )
          return {
            ...(job.terminal === true
              ? {}
              : {
                  note: `the job is still ${String(job.state)}; read silo_jobs with jobId ${queued.id}`,
                }),
            job: compactJob(job),
            item,
          }
        }),
    }),
    identify_title: action({
      description:
        "Match one item to a title at a metadata provider and run Silo's metadata pipeline for it, to fix a wrong or missing match. " +
        "The provider id must name a candidate silo_matches lists. The item's content id can change; the result names the new one. " +
        "Silo pins the choice, so a later refresh keeps it even when a local .nfo names another title",
      params: Type.Object({
        contentId,
        provider: Type.Enum(PROVIDERS),
        providerId: Type.String({
          minLength: 1,
          maxLength: 32,
          pattern: "^(?:[0-9]+|tt[0-9]+)$",
          description: "The candidate's id at that provider, from silo_matches",
        }),
        libraryId: Type.Optional(
          decimalIdParam(
            "The library to match in; required for an item in more than one",
          ),
        ),
      }),
      lock: (params) => `item:${params.contentId}`,
      resolve: (params, signal) =>
        Effect.gen(function* () {
          const item = yield* readItem(
            account,
            params.contentId,
            signal,
            params.libraryId,
          )
          if (holdsProviderId(item, params.provider, params.providerId)) {
            return yield* toolFail(
              `${itemLabel(item)} is matched to ${params.provider} ${params.providerId} already; nothing was written`,
            )
          }
          const found = yield* readMatchCandidates(
            account,
            params.contentId,
            {
              [`${params.provider}_id`]: params.providerId,
              ...(params.libraryId !== undefined
                ? { library_id: params.libraryId }
                : {}),
            },
            signal,
          )
          const candidate = found.candidates.find(
            (entry) =>
              String(
                objectField(entry, "provider_ids")?.[params.provider] ?? "",
              ) === params.providerId,
          )
          const providerIds = Object.fromEntries(
            Object.entries(objectField(candidate, "provider_ids") ?? {}).filter(
              (entry): entry is [string, string] =>
                isString(entry[1]) && entry[1] !== "",
            ),
          )
          if (
            candidate === undefined ||
            Object.keys(providerIds).length === 0
          ) {
            return yield* toolFail(
              `Silo's providers list no candidate ${params.provider} ${params.providerId} for ${itemLabel(item)}; nothing was written. Read silo_matches`,
            )
          }
          const shown = compactCandidate(candidate)
          const series = yield* seriesOf(account, item, signal)
          return {
            state: { providerIds },
            summary: `Match ${itemLabel(item)} to ${String(shown.title)} (${String(shown.year ?? "unknown year")})`,
            effects: [
              itemEffect(
                "rematch",
                item,
                series,
                `to ${String(shown.title)} (${String(shown.year ?? "unknown year")}), provider ids ${JSON.stringify(providerIds)}`,
              ),
            ],
            warnings: [
              "the item's metadata is replaced by the new match's",
              "the item's content id can change, to the one its new provider ids derive",
              "Silo keeps this choice over a local .nfo at later refreshes",
            ],
          }
        }),
      write: (params, state) =>
        siloCall(
          account,
          `/admin/items/${segment(params.contentId)}/match/apply`,
          {
            method: "POST",
            body: {
              provider_ids: state.providerIds,
              ...(params.libraryId !== undefined
                ? { library_id: params.libraryId }
                : {}),
            },
            timeoutMs: MATCH_TIMEOUT_MS,
          },
        ),
      verify: (params, result) => {
        const moved =
          isJsonObject(result) && isString(result.content_id)
            ? result.content_id
            : params.contentId
        return readItem(account, moved, undefined, params.libraryId).pipe(
          Effect.map((item): JsonValue => ({
            ...(holdsProviderId(item, params.provider, params.providerId)
              ? {
                  confirmed: `the item is matched to ${params.provider} ${params.providerId}`,
                }
              : {
                  warning:
                    "the item does not show the expected provider id; read it again",
                }),
            ...(moved !== params.contentId
              ? { content_id_changed: { from: params.contentId, to: moved } }
              : {}),
            item: titleMatch(item),
          })),
        )
      },
    }),
    retry_request: action({
      description:
        "Send one failed request to its download servers again: Silo approves it again and resubmits its failed targets. Radarr or Sonarr then add or monitor the title and may search for it",
      params: Type.Object({
        requestId: decimalIdParam("The request's id, from silo_requests"),
      }),
      lock: (params) => `request:${params.requestId}`,
      resolve: (params, signal) =>
        Effect.gen(function* () {
          const failed = yield* findRequest(
            account,
            params.requestId,
            "failed",
            signal,
          )
          const request = failed.matches[0]
          if (request === undefined) {
            const any = yield* findRequest(
              account,
              params.requestId,
              undefined,
              signal,
            )
            const found = any.matches[0]
            return yield* toolFail(
              found
                ? `only a failed request can be retried; ${params.requestId} is ${String(found.state)} (status ${String(found.status)}, outcome ${String(found.outcome)}). Nothing was written`
                : `the request queue has no request ${params.requestId} among ${searchedText(any)}; nothing was written`,
            )
          }
          const shown = compactAdminRequest(request)
          return {
            state: {
              tmdbId: isNumber(request.tmdb_id) ? request.tmdb_id : undefined,
              mediaType: TITLE_KINDS.find(
                (kind) => kind === request.media_type,
              ),
            },
            summary: `Retry the request for ${requestLabel(request)}`,
            effects: [
              {
                kind: "retry",
                target: `${requestLabel(request)} (request ${params.requestId})`,
                detail: [
                  `${String(request.media_type)} TMDB ${String(request.tmdb_id)}`,
                  `seasons ${JSON.stringify(shown.seasons ?? [])}`,
                  `targets ${JSON.stringify(shown.targets)}`,
                  `failed with: ${String(shown.last_error ?? "no error recorded")}`,
                ].join("; "),
              },
            ],
            warnings: [
              "the download server may set the title or its seasons monitored and search for them, which can grab and replace files",
            ],
          }
        }),
      write: (params) =>
        siloCall(
          account,
          `/admin/requests/${segment(params.requestId)}/retry`,
          {
            method: "POST",
            body: {},
          },
        ).pipe(
          Effect.map((request): JsonValue =>
            isJsonObject(request)
              ? { request: compactAdminRequest(request) }
              : null,
          ),
        ),
      // Narrowed by the title, so a request older than the newest pages of
      // the whole queue is still found.
      verify: (params, _result, state) =>
        searchQueue(
          account,
          {
            q: state.tmdbId === undefined ? undefined : String(state.tmdbId),
            mediaType: state.mediaType,
          },
          (request) => request.id === params.requestId,
          (found) => found.length > 0,
          undefined,
        ).pipe(
          Effect.map((search): JsonValue => {
            const request = search.matches[0]
            if (!request) {
              return {
                warning: `the request is not among ${searchedText(search)}`,
              }
            }
            return {
              ...(request.outcome === "failed"
                ? {
                    warning:
                      "the request still shows as failed; read it again shortly",
                  }
                : { confirmed: "the request left the failed view" }),
              request: compactAdminRequest(request),
            }
          }),
        ),
    }),
  }
}

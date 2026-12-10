import { Effect } from "effect"
import { Type } from "typebox"

import type { JsonValue, Signal } from "../../http.ts"
import {
  isJsonObject,
  isNumber,
  isString,
  objectList,
  stringList,
  type JsonObject,
} from "../../json.ts"
import { toolCheck, toolFail, type ToolFailure } from "../../tools/errors.ts"
import { resource } from "../../tools/reads.ts"
import { fittingCount, listResult } from "../../tools/results.ts"
import {
  contentIdParam,
  decimalIdParam,
  profileCall,
  readItem,
  readJob,
  readLibraries,
  requestDetail,
  segment,
  siloCall,
  siloPage,
  siloRecord,
  TITLE_KINDS,
  tmdbIdParam,
  type SiloAccount,
} from "./client.ts"
import {
  compactAdminFile,
  compactAdminRequest,
  compactCandidate,
  compactCard,
  compactEpisode,
  compactEvent,
  compactItem,
  compactJob,
  compactLibrary,
  compactRequestCard,
  compactRequestDetail,
  compactRoot,
  compactSeason,
  compactStoredSubtitle,
  compactTask,
  compactTaskRun,
  compactUnmatchedFile,
  compactUnmatchedItem,
  compactVersion,
  titleMatch,
} from "./compact.ts"
import { parseLink, requestUrl } from "./links.ts"
import {
  findRequest,
  REQUEST_VIEWS,
  searchedText,
  searchQueue,
} from "./requests.ts"

/** Room a page leaves for the fields around its entries. */
const PAGE_HEADROOM_CHARS = 2_000
const FILE_PAGE = 100
/** One page of a title's files, small enough to fit beside its seasons. */
const TITLE_FILE_PAGE = 50
/** How many file pages a season read walks to give its episodes paths. */
const MAX_SEASON_FILE_PAGES = 20
const MAX_EPISODES = 100
const MAX_SEASONS = 100
const MAX_VERSIONS = 20
const MAX_EVENTS = 30

export const PROVIDERS = ["tmdb", "tvdb", "imdb"] as const

const contentId = contentIdParam(
  "A Silo content id, such as movie-tmdb-603 or series-tvdb-81189, from silo_search",
)
const libraryIdParam = decimalIdParam("A library id, from silo_libraries")
const linkParam = Type.String({
  minLength: 1,
  maxLength: 2_000,
  description:
    "A link to a Silo page someone pasted. Only the ids are taken from it; the link itself is never fetched",
})
const cursorParam = Type.String({
  minLength: 1,
  maxLength: 8_192,
  description: "A result's nextCursor, sent back unchanged",
})

/**
 * A page of entries that fits one result. A page cut to fit gives no cursor,
 * since the next page would skip what was cut; it says so instead.
 */
export function cursorPage(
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

function exactlyOne(
  what: string,
  values: readonly unknown[],
): Effect.Effect<void, ToolFailure> {
  return values.filter((value) => value !== undefined).length === 1
    ? Effect.void
    : toolFail(`pass exactly one of ${what}`)
}

interface ItemTarget {
  contentId: string
  fileId: string | undefined
  libraryId: string | undefined
}

/** The item an id or a pasted link names. */
function itemTarget(
  params: {
    contentId?: string | undefined
    link?: string | undefined
    libraryId?: string | undefined
  },
  next: string,
): Effect.Effect<ItemTarget, ToolFailure> {
  return Effect.gen(function* () {
    yield* exactlyOne("contentId or link", [params.contentId, params.link])
    if (params.contentId !== undefined) {
      return {
        contentId: params.contentId,
        fileId: undefined,
        libraryId: params.libraryId,
      }
    }
    const target = yield* toolCheck(() => parseLink(params.link ?? ""))
    if (target.kind === "catalog") {
      return yield* toolFail(
        `the link is Silo's request page of ${target.type} TMDB ${target.tmdbId}, which names a title at TMDB, not one on the server: read silo_by_provider_id with kind ${target.type}, provider tmdb, and that id`,
      )
    }
    if (target.kind === "library") {
      return yield* toolFail(
        `the link is library ${target.libraryId}'s page, not one title: ${next}`,
      )
    }
    return {
      contentId: target.contentId,
      fileId: target.fileId,
      libraryId: params.libraryId ?? target.libraryId,
    }
  })
}

function seriesSeasons(
  account: SiloAccount,
  seriesId: string,
  libraryId: string | undefined,
  signal: Signal,
) {
  return siloPage(
    "seasons",
    profileCall(account, `/catalog/series/${segment(seriesId)}/seasons`, {
      query: { library_id: libraryId },
      signal,
    }),
  )
}

function seasonEpisodes(
  account: SiloAccount,
  seriesId: string,
  season: number,
  libraryId: string | undefined,
  signal: Signal,
) {
  return siloPage(
    "episodes",
    profileCall(
      account,
      `/catalog/series/${segment(seriesId)}/seasons/${season}/episodes`,
      { query: { library_id: libraryId }, signal },
    ),
  )
}

function itemFiles(
  account: SiloAccount,
  itemId: string,
  cursor: string | undefined,
  limit: number,
  signal: Signal,
) {
  return siloPage(
    "files",
    siloCall(account, `/admin/items/${segment(itemId)}/files`, {
      query: { limit, cursor },
      signal,
    }),
  )
}

/**
 * The paths of a series' files in one season, by file id. Silo pages a
 * series' files with no season filter, so this walks them up to a limit.
 */
function seasonFilePaths(
  account: SiloAccount,
  seriesId: string,
  season: number,
  signal: Signal,
): Effect.Effect<
  { paths: Map<string, JsonValue>; complete: boolean },
  ToolFailure
> {
  const walk = (
    cursor: string | undefined,
    pages: number,
    found: ReadonlyMap<string, JsonValue>,
  ): Effect.Effect<
    { paths: Map<string, JsonValue>; complete: boolean },
    ToolFailure
  > =>
    itemFiles(account, seriesId, cursor, 200, signal).pipe(
      Effect.flatMap((page) => {
        const paths = new Map([
          ...found,
          ...page.items
            .filter((file) => file.season_number === season)
            .map((file): [string, JsonValue] => [
              String(file.id),
              compactAdminFile(file).file_path ?? null,
            ]),
        ])
        return page.nextCursor === undefined ||
          pages + 1 >= MAX_SEASON_FILE_PAGES
          ? Effect.succeed({ paths, complete: page.nextCursor === undefined })
          : walk(page.nextCursor, pages + 1, paths)
      }),
    )
  return walk(undefined, 0, new Map())
}

/**
 * A page of a list that Silo returns whole, from `offset`, cut whole entries
 * at a time to fit one result, with where the next page starts.
 */
function offsetPage(
  entries: readonly JsonObject[],
  offset: number,
  around: JsonObject,
): JsonObject {
  const rest = entries.slice(offset, offset + MAX_EPISODES)
  const build = (count: number): JsonObject => ({
    ...around,
    total: entries.length,
    offset,
    listed: count,
    ...(offset + count < entries.length ? { nextOffset: offset + count } : {}),
    items: rest.slice(0, count),
  })
  return build(
    fittingCount(rest.length, build, {
      headroom: PAGE_HEADROOM_CHARS,
      entry: `the entry at offset ${offset}`,
    }),
  )
}

/**
 * A content id built from a provider id, as Silo derives them. Movies anchor
 * on TMDB, then IMDb, then TVDB; series on TVDB, then TMDB, then IMDb.
 */
function builtContentId(kind: string, provider: string, id: string): string {
  return `${kind}-${provider}-${id.toLowerCase()}`
}

/** `GET /catalog/items/{id}`, with a 404 as no item. */
function findItem(
  account: SiloAccount,
  itemId: string,
  signal: Signal,
): Effect.Effect<JsonObject | undefined, ToolFailure> {
  return profileCall(account, `/catalog/items/${segment(itemId)}`, {
    signal,
  }).pipe(
    Effect.map((value) => (isJsonObject(value) ? value : undefined)),
    Effect.catchTag("HttpError", (error) =>
      error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error),
    ),
  )
}

export function readMatchCandidates(
  account: SiloAccount,
  itemId: string,
  body: JsonObject,
  signal: Signal,
): Effect.Effect<
  { candidates: JsonObject[]; truncated: boolean },
  ToolFailure
> {
  return siloRecord(
    `match candidates for ${itemId}`,
    siloCall(account, `/admin/items/${segment(itemId)}/match/search`, {
      method: "POST",
      body: { limit: 25, ...body },
      signal,
      timeoutMs: 60_000,
    }),
  ).pipe(
    Effect.map((response) => ({
      candidates: objectList(response.candidates),
      truncated: response.truncated === true,
    })),
  )
}

function cardRequestUrl(
  card: JsonObject,
  publicUrl: string | undefined,
): string | undefined {
  const kind = TITLE_KINDS.find((entry) => entry === card.media_type)
  return kind !== undefined &&
    isNumber(card.tmdb_id) &&
    Number.isInteger(card.tmdb_id) &&
    card.tmdb_id > 0
    ? requestUrl(publicUrl, kind, card.tmdb_id)
    : undefined
}

export function siloReads(account: SiloAccount) {
  return {
    search: resource({
      description:
        "Movies and series on the server by title, across libraries or in one. It matches titles, not folder paths: silo_roots searches folders. " +
        "No match proves nothing: a title can carry another name, or not be matched yet",
      params: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 200 }),
        kind: Type.Optional(Type.Enum(TITLE_KINDS)),
        libraryId: Type.Optional(libraryIdParam),
      }),
      run: (params, signal) =>
        profileCall(account, "/catalog/query", {
          method: "POST",
          body: {
            q: params.query,
            limit: 50,
            ...(params.kind !== undefined ? { type: params.kind } : {}),
            ...(params.libraryId !== undefined
              ? { library_id: params.libraryId }
              : {}),
          },
          signal,
        }).pipe(
          Effect.flatMap((response) =>
            isJsonObject(response) && Array.isArray(response.items)
              ? Effect.succeed(
                  listResult(objectList(response.items).map(compactCard), {
                    total: isNumber(response.total)
                      ? response.total
                      : response.items.length,
                  }),
                )
              : toolFail("silo returned no search result"),
          ),
        ),
    }),
    title: resource({
      description:
        "One movie or series: its match, folders on the Silo host, files with their paths, and for a series its seasons. " +
        "Pass contentId or a pasted Silo link; an episode or season id or link opens its series at that season. " +
        "Without season, items are the title's files a page at a time; nextCursor reads on. " +
        "With season, items are that season's episodes, each file with its path; nextOffset reads on",
      params: Type.Object({
        contentId: Type.Optional(contentId),
        link: Type.Optional(linkParam),
        season: Type.Optional(Type.Integer({ minimum: 0, maximum: 9_999 })),
        libraryId: Type.Optional(libraryIdParam),
        cursor: Type.Optional(cursorParam),
        offset: Type.Optional(
          Type.Integer({
            minimum: 0,
            description: "A season read's nextOffset",
          }),
        ),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const target = yield* itemTarget(
            params,
            "read silo_roots with that library id",
          )
          const pointed = yield* readItem(
            account,
            target.contentId,
            signal,
            target.libraryId,
          )
          const inSeries =
            (pointed.type === "episode" || pointed.type === "season") &&
            isString(pointed.series_id)
          const item =
            inSeries && isString(pointed.series_id)
              ? yield* readItem(
                  account,
                  pointed.series_id,
                  signal,
                  target.libraryId,
                )
              : pointed
          const itemId = String(item.content_id ?? target.contentId)
          const series = item.type === "series"
          const season = series
            ? (params.season ??
              (inSeries && isNumber(pointed.season_number)
                ? pointed.season_number
                : undefined))
            : undefined
          if (!series && params.season !== undefined) {
            return yield* toolFail(
              `season applies to a series; ${itemId} is a ${String(item.type)}`,
            )
          }
          if (season === undefined && params.offset !== undefined) {
            return yield* toolFail(
              "offset pages a season's episodes; pass season, or cursor for the title's files",
            )
          }
          if (season !== undefined && params.cursor !== undefined) {
            return yield* toolFail(
              "cursor pages the title's files on a read without season; a season read pages with offset",
            )
          }
          const seasons = series
            ? yield* seriesSeasons(account, itemId, target.libraryId, signal)
            : undefined
          const around: JsonObject = {
            item: compactItem(item),
            ...(pointed !== item ? { pointed_at: compactCard(pointed) } : {}),
            ...(!series
              ? {
                  versions: objectList(item.versions)
                    .slice(0, MAX_VERSIONS)
                    .map((version) => compactVersion(version, "summary")),
                }
              : {}),
            ...(seasons !== undefined
              ? {
                  seasons: seasons.items
                    .slice(0, MAX_SEASONS)
                    .map(compactSeason),
                }
              : {}),
          }
          if (season === undefined) {
            const files = yield* itemFiles(
              account,
              itemId,
              params.cursor,
              TITLE_FILE_PAGE,
              signal,
            )
            return yield* toolCheck(() =>
              cursorPage(
                files.items.map(compactAdminFile),
                files.nextCursor,
                {
                  ...around,
                  note: "items are the title's files on this page; pass season for one season's episodes. silo_tracks has every track of one file",
                },
                undefined,
              ),
            )
          }
          const [episodes, paths] = yield* Effect.all(
            [
              seasonEpisodes(
                account,
                itemId,
                season,
                target.libraryId,
                signal,
              ).pipe(Effect.map((page) => page.items)),
              seasonFilePaths(account, itemId, season, signal),
            ],
            { concurrency: "unbounded" },
          )
          const listed = episodes.map((episode) => {
            const shown = compactEpisode(episode)
            return {
              ...shown,
              files: objectList(shown.files).map((file) => ({
                ...file,
                file_path: paths.paths.get(String(file.file_id)) ?? null,
              })),
            }
          })
          return yield* toolCheck(() =>
            offsetPage(listed, params.offset ?? 0, {
              ...around,
              season,
              ...(paths.complete
                ? {}
                : {
                    note: "the series has more files than one read walks, so a file_path of null may only mean it was not reached; silo_tracks gives one file's path",
                  }),
            }),
          )
        }),
    }),
    tracks: resource({
      description:
        "Every video, audio, and subtitle track of one file: embedded subtitles, sidecar files beside it (external true), and subtitles Silo downloaded or stored for it. " +
        "Pass the movie's or episode's contentId with fileId, or a pasted player link. Silo reads tracks when it scans a file and never on a read: tracks_read false with an empty codec means a scan could not read the file",
      params: Type.Object({
        contentId: Type.Optional(
          contentIdParam("The movie's or episode's content id"),
        ),
        fileId: Type.Optional(decimalIdParam("The file's id, from silo_title")),
        link: Type.Optional(linkParam),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const target = yield* itemTarget(
            params,
            "read silo_title with a title's link",
          )
          const fileId = params.fileId ?? target.fileId
          const versions = yield* siloPage(
            "file versions",
            profileCall(
              account,
              `/catalog/items/${segment(target.contentId)}/versions`,
              { signal },
            ),
          ).pipe(Effect.map((page) => page.items))
          const chosen =
            fileId === undefined
              ? versions.length === 1
                ? versions[0]
                : undefined
              : versions.find((version) => version.file_id === fileId)
          if (chosen === undefined) {
            if (fileId !== undefined) {
              return yield* toolFail(
                `silo lists no file ${fileId} for ${target.contentId}; its files are ${versions.map((version) => String(version.file_id)).join(", ") || "none"}`,
              )
            }
            return {
              note: "the item has more than one file, or none: pass fileId for one of these",
              versions: versions.map((version) =>
                compactVersion(version, "summary"),
              ),
            }
          }
          const stored = yield* siloRecord(
            `stored subtitles of file ${String(chosen.file_id)}`,
            profileCall(
              account,
              `/subtitles/${segment(String(chosen.file_id))}`,
              { signal },
            ),
          )
          return {
            content_id: target.contentId,
            file: compactVersion(chosen, "all"),
            stored_subtitles: objectList(stored.subtitles)
              .slice(0, 32)
              .map(compactStoredSubtitle),
          }
        }),
    }),
    by_provider_id: resource({
      description:
        "What Silo holds for a TMDB, TVDB, or IMDb id, as an Arr record has it. Silo has no lookup by provider id: this builds the content id Silo derives from it and reads that item. " +
        "Movies anchor on TMDB first and series on TVDB first, so a series asked for by TMDB id is looked up through Silo's request detail instead, which works only while requests are turned on in Silo. " +
        "A hit is a lead: confirm its folders against the Arr's path before any write. No match does not prove the title absent: an unmatched or wrongly matched title hides from this read; search by name too",
      params: Type.Object({
        kind: Type.Enum(TITLE_KINDS),
        provider: Type.Enum(PROVIDERS, {
          description:
            "tmdb for a Radarr tmdbId, tvdb for a Sonarr tvdbId, imdb for an IMDb id",
        }),
        providerId: Type.String({
          minLength: 1,
          maxLength: 32,
          pattern: "^(?:[0-9]+|tt[0-9]+)$",
        }),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const built = builtContentId(
            params.kind,
            params.provider,
            params.providerId,
          )
          const direct = yield* findItem(account, built, signal)
          // A series anchors on TVDB, so its TMDB-formed id names nothing.
          // Silo's request detail maps a TMDB id to the library item.
          const bridged =
            direct === undefined &&
            params.kind === "series" &&
            params.provider === "tmdb"
              ? yield* requestDetail(
                  account,
                  "series",
                  Number(params.providerId),
                  signal,
                ).pipe(
                  Effect.map((detail) =>
                    isString(detail.library_content_id)
                      ? detail.library_content_id
                      : undefined,
                  ),
                  Effect.orElseSucceed(() => undefined),
                )
              : undefined
          const item =
            direct ??
            (bridged === undefined
              ? undefined
              : yield* findItem(account, bridged, signal))
          const asked = {
            kind: params.kind,
            provider: params.provider,
            providerId: params.providerId,
          }
          if (item === undefined) {
            return {
              asked,
              content_id: built,
              item: null,
              caution: `Silo has no item ${built}. That does not prove the title absent: it may be unmatched, matched wrongly, or anchored on another provider's id`,
            }
          }
          const itemId = String(item.content_id ?? built)
          const [held, libraries] = yield* Effect.all(
            [
              siloPage(
                "catalog items",
                siloCall(account, "/admin/catalog/items", {
                  query: { content_ids: itemId, limit: 1 },
                  signal,
                }),
              ),
              readLibraries(account, signal),
            ],
            { concurrency: "unbounded" },
          )
          const listed = held.items[0]
          const libraryIds = stringList(listed?.library_ids)
          return {
            asked,
            content_id: itemId,
            ...(bridged !== undefined
              ? { via: "Silo's request detail for the TMDB id" }
              : {}),
            item: { ...titleMatch(item), status: listed?.status ?? null },
            libraries: libraries
              .filter((library) => libraryIds.includes(String(library.id)))
              .map((library) => ({
                id: library.id ?? null,
                name: library.name ?? null,
              })),
            caution:
              "the item Silo holds under this id. Compare its folders or file paths with the Arr's path before any write",
          }
        }),
    }),
    libraries: resource({
      description:
        "Libraries with their folders, as absolute paths on the Silo host, their scan state, and the last scan warning. " +
        "The Silo host may mount them elsewhere than the Arrs or this server do",
      params: Type.Object({}),
      run: (_params, signal) =>
        readLibraries(account, signal).pipe(
          Effect.map((libraries) => listResult(libraries.map(compactLibrary))),
        ),
    }),
    roots: resource({
      description:
        "The folders Silo grouped one library's files under, each with the title it inferred, how sure it is, its state, and the content id it matched, if any. " +
        "query matches a folder's path, its title, or a sample file's path. A folder missing here was not found by a scan yet",
      params: Type.Object({
        libraryId: libraryIdParam,
        query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        state: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 40,
            pattern: "^[a-z_]+$",
            description:
              "Only folders in this inference state, such as ambiguous",
          }),
        ),
        cursor: Type.Optional(cursorParam),
      }),
      run: (params, signal) =>
        siloPage(
          "library folders",
          siloCall(account, "/libraries/roots", {
            query: {
              library_id: params.libraryId,
              q: params.query,
              state: params.state,
              limit: FILE_PAGE,
              cursor: params.cursor,
            },
            signal,
          }),
        ).pipe(
          Effect.flatMap((page) =>
            toolCheck(() =>
              cursorPage(
                page.items.map(compactRoot),
                page.nextCursor,
                {},
                page.total,
              ),
            ),
          ),
        ),
    }),
    unmatched: resource({
      description:
        "What Silo could not match. items: titles Silo found no provider match for, kept under a local- content id, with their library; query matches their title. " +
        "files: files Silo could not group into any title or extra at all, such as an unparseable episode name, across every library, with their paths",
      params: Type.Object({
        what: Type.Enum(["files", "items"] as const),
        query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        cursor: Type.Optional(cursorParam),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          if (params.what === "files" && params.query !== undefined) {
            return yield* toolFail(
              "query filters unmatched items only; Silo lists unmatched files without a filter",
            )
          }
          const page = yield* siloPage(
            `unmatched ${params.what}`,
            params.what === "files"
              ? siloCall(account, "/admin/unmatched", {
                  query: { limit: FILE_PAGE, cursor: params.cursor },
                  signal,
                })
              : siloCall(account, "/libraries/unmatched-items", {
                  query: {
                    q: params.query,
                    limit: FILE_PAGE,
                    cursor: params.cursor,
                  },
                  signal,
                }),
          )
          return yield* toolCheck(() =>
            cursorPage(
              page.items.map(
                params.what === "files"
                  ? compactUnmatchedFile
                  : compactUnmatchedItem,
              ),
              page.nextCursor,
              {},
              page.total,
            ),
          )
        }),
    }),
    jobs: resource({
      description:
        "Silo's background work: recent jobs such as item metadata refreshes, the scheduled tasks with their last run and next run, and each library's metadata match queue. " +
        "jobId reads one job; task reads one task's recent runs. A scan started over the API leaves no job: read the library's last_scanned_at instead",
      params: Type.Object({
        jobId: Type.Optional(decimalIdParam("A job id, from a refresh")),
        kind: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 64,
            pattern: "^[a-z0-9_.-]+$",
            description: "Only jobs of this kind",
          }),
        ),
        task: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 64,
            pattern: "^[a-z0-9_.-]+$",
            description: "A task key, from this read's tasks",
          }),
        ),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          if (params.jobId !== undefined) {
            return {
              job: compactJob(yield* readJob(account, params.jobId, signal)),
            }
          }
          if (params.task !== undefined) {
            const runs = yield* siloPage(
              "task runs",
              siloCall(
                account,
                `/admin/tasks/${segment(params.task)}/history`,
                { query: { limit: 20 }, signal },
              ),
            )
            return {
              task: params.task,
              runs: runs.items.map(compactTaskRun),
            }
          }
          const [jobs, tasks, queue] = yield* Effect.all(
            [
              siloPage(
                "jobs",
                siloCall(account, "/admin/jobs", {
                  query: { kind: params.kind, limit: 30 },
                  signal,
                }),
              ),
              siloPage("tasks", siloCall(account, "/admin/tasks", { signal })),
              siloPage(
                "metadata match queues",
                siloCall(account, "/libraries/metadata-match-queue", {
                  signal,
                }),
              ),
            ],
            { concurrency: "unbounded" },
          )
          return yield* toolCheck(() =>
            cursorPage(
              jobs.items.map(compactJob),
              undefined,
              { tasks: tasks.items.map(compactTask), match_queue: queue.items },
              undefined,
            ),
          )
        }),
    }),
    matches: resource({
      description:
        "Candidates at the item's metadata providers, to fix a wrong or missing match with silo_identify_title, next to the item's current match and the title, year, and provider ids the scanner read from its folder and file names. " +
        "Without title, Silo searches by the item's own title; a provider id looks that id up directly",
      params: Type.Object({
        contentId,
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        year: Type.Optional(Type.Integer({ minimum: 1870, maximum: 2200 })),
        tmdbId: Type.Optional(Type.String({ pattern: "^[0-9]{1,10}$" })),
        tvdbId: Type.Optional(Type.String({ pattern: "^[0-9]{1,10}$" })),
        imdbId: Type.Optional(Type.String({ pattern: "^tt[0-9]{1,10}$" })),
        libraryId: Type.Optional(
          decimalIdParam(
            "The library to match in; required for an item in more than one",
          ),
        ),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const [item, hints, found] = yield* Effect.all(
            [
              readItem(account, params.contentId, signal, params.libraryId),
              siloRecord(
                `match hints for ${params.contentId}`,
                siloCall(
                  account,
                  `/admin/items/${segment(params.contentId)}/match/hints`,
                  { query: { library_id: params.libraryId }, signal },
                ),
              ),
              readMatchCandidates(
                account,
                params.contentId,
                {
                  ...(params.title !== undefined
                    ? { title: params.title }
                    : {}),
                  ...(params.year !== undefined ? { year: params.year } : {}),
                  ...(params.tmdbId !== undefined
                    ? { tmdb_id: params.tmdbId }
                    : {}),
                  ...(params.tvdbId !== undefined
                    ? { tvdb_id: params.tvdbId }
                    : {}),
                  ...(params.imdbId !== undefined
                    ? { imdb_id: params.imdbId }
                    : {}),
                  ...(params.libraryId !== undefined
                    ? { library_id: params.libraryId }
                    : {}),
                },
                signal,
              ),
            ],
            { concurrency: "unbounded" },
          )
          return {
            current: titleMatch(item),
            folder_hints: {
              title: hints.title ?? null,
              year: hints.year ?? null,
              provider_ids: hints.provider_ids ?? null,
            },
            ...listResult(found.candidates.map(compactCandidate)),
            ...(found.truncated
              ? { more: "Silo has more candidates: refine title or year" }
              : {}),
          }
        }),
    }),
    requests: resource({
      description:
        "Media requests from the admin queue: state, status, outcome, the last error, each download target's server, route, and error, and season progress. " +
        "requestId reads one request with its events, newest first. tmdbId finds a title's requests. view or query list the newest requests they select",
      params: Type.Object({
        requestId: Type.Optional(decimalIdParam("A request id")),
        tmdbId: Type.Optional(tmdbIdParam),
        mediaType: Type.Optional(Type.Enum(TITLE_KINDS)),
        view: Type.Optional(Type.Enum(REQUEST_VIEWS)),
        query: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 200,
            description: "A part of the title",
          }),
        ),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const requestId = params.requestId
          if (requestId !== undefined) {
            const [search, events] = yield* Effect.all(
              [
                findRequest(account, requestId, undefined, signal),
                siloPage(
                  "request events",
                  siloCall(
                    account,
                    `/admin/requests/${segment(requestId)}/events`,
                    { signal },
                  ),
                ),
              ],
              { concurrency: "unbounded" },
            )
            const request = search.matches[0]
            return {
              request: request ? compactAdminRequest(request) : null,
              ...(request ? {} : { searched: searchedText(search) }),
              events: events.items.slice(0, MAX_EVENTS).map(compactEvent),
            }
          }
          const tmdbId = params.tmdbId
          const search = yield* searchQueue(
            account,
            {
              view: params.view,
              mediaType: params.mediaType,
              q: tmdbId !== undefined ? String(tmdbId) : params.query,
            },
            (request) => tmdbId === undefined || request.tmdb_id === tmdbId,
            () => tmdbId === undefined,
            signal,
          )
          const listed = search.matches.map(compactAdminRequest)
          return yield* toolCheck(() =>
            cursorPage(
              listed,
              undefined,
              { searched: searchedText(search) },
              undefined,
            ),
          )
        }),
    }),
    catalog_search: resource({
      description:
        "Titles at TMDB for a name, as Silo's request search lists them, with whether each is in the library, has an existing request, and its user-facing request_url when a public Silo URL is configured. " +
        "Runs under the server's admin account, so request state does not reflect an individual user's quota or permissions",
      params: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 256 }),
        kind: Type.Optional(Type.Enum(TITLE_KINDS)),
        page: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }),
      run: (params, signal) =>
        profileCall(account, "/requests/search", {
          query: {
            q: params.query,
            media_type: params.kind ?? "all",
            page: params.page,
          },
          signal,
          timeoutMs: 45_000,
        }).pipe(
          Effect.flatMap((response) =>
            isJsonObject(response) && Array.isArray(response.results)
              ? Effect.succeed({
                  ...listResult(
                    objectList(response.results).map((card) => {
                      const url = cardRequestUrl(card, account.publicUrl)
                      return {
                        ...compactRequestCard(card),
                        ...(url !== undefined ? { request_url: url } : {}),
                      }
                    }),
                  ),
                  page: response.page ?? null,
                  total_pages: response.total_pages ?? null,
                })
              : toolFail("silo returned no request search page"),
          ),
        ),
    }),
    catalog_details: resource({
      description:
        "One TMDB title as Silo sees it: whether it is in the library and under which content id, whether it has an open request, its user-facing request_url when a public Silo URL is configured, and for a series every season with its availability and whether a request covers it. " +
        "Runs under the server's admin account, so request state does not reflect an individual user's quota or permissions",
      params: Type.Object({
        kind: Type.Enum(TITLE_KINDS),
        tmdbId: tmdbIdParam,
      }),
      run: (params, signal) =>
        requestDetail(account, params.kind, params.tmdbId, signal).pipe(
          Effect.map((detail) => {
            const url = requestUrl(
              account.publicUrl,
              params.kind,
              params.tmdbId,
            )
            return {
              ...compactRequestDetail(detail),
              ...(url !== undefined ? { request_url: url } : {}),
            }
          }),
        ),
    }),
  }
}

/** Whether a match moved an item to the provider id it was given. */
export function holdsProviderId(
  item: JsonObject,
  provider: string,
  id: string,
): boolean {
  const value: JsonValue | undefined = item[`${provider}_id`]
  return String(value ?? "") === id
}

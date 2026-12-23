import { Effect } from "effect"
import { Type } from "typebox"

import {
  isJsonObject,
  isNumber,
  isString,
  objectField,
  type JsonObject,
} from "../../json.ts"
import { toolCheck, toolFail } from "../../tools/errors.ts"
import { resource } from "../../tools/reads.ts"
import {
  fittingCount,
  listResult,
  MAX_LIST_ITEMS,
} from "../../tools/results.ts"
import { arrList, arrPage, arrRequest, type ArrApi } from "../arr/client.ts"
import { scalars } from "../arr/compact.ts"
import { readHealth } from "../arr/diagnostics.ts"
import { offsetParam } from "../arr/params.ts"
import { compactIndexer, readIndexers, selectIndexers } from "./indexers.ts"
import { indexerLogEntries, redactLogText } from "./logs.ts"

const DAY_MS = 86_400_000
const DEFAULT_STATS_DAYS = 7
/** Prowlarr deletes its history after 30 days unless told otherwise. */
const MAX_STATS_DAYS = 30
/** Default rows per history or log read, keeping responses small. */
const DEFAULT_HISTORY_PAGE_SIZE = 25
const DEFAULT_LOG_LIMIT = 25
/** How many warnings and errors one log read looks through, newest first. */
const LOG_SCAN = 500
const MAX_HEALTH_ITEMS = 25

/** Prowlarr filters history by the event's number and answers with its name. */
const EVENT_TYPES: Record<string, number> = {
  releaseGrabbed: 1,
  indexerQuery: 2,
  indexerRss: 3,
  indexerAuth: 4,
}
const EVENT_NAMES = Object.keys(EVENT_TYPES)

const indexerIdParam = Type.Optional(
  Type.Integer({
    minimum: 1,
    description:
      "Prowlarr's indexer id, from prowlarr_indexers; Sonarr's and Radarr's ids differ. Omit for every indexer",
  }),
)

export function prowlarrReads(api: ArrApi) {
  return {
    indexers: resource({
      description:
        "Indexers with protocol, enabled state, priority, and held-back failure window, plus Prowlarr's own health checks",
      params: Type.Object({ offset: offsetParam }),
      run: (params, signal) =>
        Effect.all(
          [
            readIndexers(api, signal),
            arrList(api, "/api/v1/indexerstatus", { signal }),
            readHealth(api, { signal }, "/api/v1/health"),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.flatMap(([indexers, statuses, checks]) =>
            toolCheck(() =>
              indexersResult(
                indexers.map((indexer) => compactIndexer(indexer, statuses)),
                checks.slice(0, MAX_HEALTH_ITEMS).map(compactHealthCheck),
                checks.length,
                params.offset ?? 0,
              ),
            ),
          ),
        ),
    }),
    stats: resource({
      description: `Queries, grabs, and failures per indexer over the last days (default ${DEFAULT_STATS_DAYS}), with response times in ms. Zero optional counters are omitted; a missing indexer had no recorded query in that time`,
      params: Type.Object({
        indexerId: indexerIdParam,
        days: Type.Optional(
          Type.Integer({ minimum: 1, maximum: MAX_STATS_DAYS }),
        ),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const days = params.days ?? DEFAULT_STATS_DAYS
          const startDate = new Date(Date.now() - days * DAY_MS).toISOString()
          const statsRequest = arrRequest(api, "/api/v1/indexerstats", {
            query: { startDate, indexers: params.indexerId },
            signal,
          })
          const response =
            params.indexerId === undefined
              ? yield* statsRequest
              : yield* Effect.all([readIndexers(api, signal), statsRequest], {
                  concurrency: "unbounded",
                }).pipe(
                  Effect.flatMap(([indexers, result]) =>
                    selectIndexers(indexers, params.indexerId).pipe(
                      Effect.as(result),
                    ),
                  ),
                )
          const stats = isJsonObject(response) ? response.indexers : undefined
          if (!Array.isArray(stats) || !stats.every(isJsonObject))
            return yield* toolFail("prowlarr returned no indexer statistics")
          return {
            since: startDate,
            ...(yield* toolCheck(() => listResult(stats.map(compactStats)))),
          }
        }),
    }),
    history: resource({
      description:
        "Queries and grabs Prowlarr sent to indexers, newest first. A connection that never got an answer leaves no entry here; see prowlarr_logs. Follow next with the same filters to read on",
      params: Type.Object({
        indexerId: indexerIdParam,
        eventType: Type.Optional(Type.Enum(EVENT_NAMES)),
        failedOnly: Type.Optional(Type.Boolean()),
        page: Type.Optional(Type.Integer({ minimum: 1 })),
        pageSize: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: MAX_LIST_ITEMS,
            description: `Default ${DEFAULT_HISTORY_PAGE_SIZE}`,
          }),
        ),
        pageOffset: Type.Optional(
          Type.Integer({
            minimum: 0,
            description:
              "Skip this many records of that page. Only from next, with its page and pageSize",
          }),
        ),
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const page = params.page ?? 1
          const pageSize = params.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE
          const pageOffset = params.pageOffset ?? 0
          if (pageOffset >= pageSize) {
            return yield* toolFail(
              `pageOffset skips records within one page, so it must be below pageSize ${pageSize}`,
            )
          }
          const [indexers, history] = yield* Effect.all(
            [
              readIndexers(api, signal),
              arrPage(
                api,
                "/api/v1/history",
                {
                  page,
                  pageSize,
                  sortKey: "date",
                  sortDirection: "descending",
                  indexerIds: params.indexerId,
                  eventType:
                    params.eventType === undefined
                      ? undefined
                      : EVENT_TYPES[params.eventType],
                  successful: params.failedOnly === true ? false : undefined,
                },
                signal,
              ),
            ],
            { concurrency: "unbounded" },
          )
          yield* selectIndexers(indexers, params.indexerId)
          const names = new Map(
            indexers.map((indexer) => [indexer.id, indexer.name]),
          )
          return yield* toolCheck(() =>
            historyPage(
              { page, pageSize, pageOffset },
              history.total,
              history.records,
              names,
            ),
          )
        }),
    }),
    logs: resource({
      description: `Why indexers fail: warnings and errors naming an indexer among Prowlarr's newest ${LOG_SCAN}, collapsed by message with repeat counts and URLs cut to their host`,
      params: Type.Object({
        indexerId: indexerIdParam,
        limit: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: MAX_LIST_ITEMS,
            description: `Unique entries to list (default ${DEFAULT_LOG_LIMIT})`,
          }),
        ),
        offset: offsetParam,
      }),
      run: (params, signal) =>
        Effect.gen(function* () {
          const [indexers, log] = yield* Effect.all(
            [
              readIndexers(api, signal),
              arrPage(
                api,
                "/api/v1/log",
                {
                  page: 1,
                  pageSize: LOG_SCAN,
                  sortKey: "time",
                  sortDirection: "descending",
                  level: "warn",
                },
                signal,
              ),
            ],
            { concurrency: "unbounded" },
          )
          const wanted = yield* selectIndexers(indexers, params.indexerId)
          const collapsed = indexerLogEntries(log.records, wanted)
          const offset = params.offset ?? 0
          const limit = params.limit ?? DEFAULT_LOG_LIMIT
          const page = collapsed.slice(offset, offset + limit)
          const oldestScanned = log.records.at(-1)?.time ?? null
          return yield* toolCheck(() => {
            const withCount = (count: number): JsonObject => ({
              scanned: log.records.length,
              oldestScanned,
              total: collapsed.length,
              listed: count,
              ...(offset > 0 ? { offset } : {}),
              ...(offset + count < collapsed.length ? { truncated: true } : {}),
              items: page.slice(0, count),
            })
            return withCount(
              fittingCount(page.length, withCount, {
                entry: `the log entry at offset ${offset}`,
              }),
            )
          })
        }),
    }),
  }
}

function compactHealthCheck(check: JsonObject): JsonObject {
  return {
    ...scalars(check, ["source", "type"]),
    message: isString(check.message) ? redactLogText(check.message) : null,
  }
}

function indexersResult(
  items: JsonObject[],
  health: JsonObject[],
  healthTotal: number,
  offset: number,
): JsonObject {
  const page = items.slice(offset, offset + MAX_LIST_ITEMS)
  const withCount = (count: number): JsonObject => ({
    health,
    ...(healthTotal > health.length ? { healthTotal } : {}),
    total: items.length,
    listed: count,
    ...(offset > 0 ? { offset } : {}),
    ...(offset + count < items.length ? { truncated: true } : {}),
    items: page.slice(0, count),
  })
  return withCount(
    fittingCount(page.length, withCount, {
      entry: `the indexer at offset ${offset}`,
    }),
  )
}

function compactStats(entry: JsonObject): JsonObject {
  return {
    ...scalars(entry, [
      "indexerId",
      "indexerName",
      "numberOfQueries",
      "numberOfFailedQueries",
      "averageResponseTime",
    ]),
    ...Object.fromEntries(
      OPTIONAL_STAT_FIELDS.flatMap((key) => {
        const value = entry[key]
        return isNumber(value) && value !== 0 ? [[key, value]] : []
      }),
    ),
  }
}

const OPTIONAL_STAT_FIELDS = [
  "numberOfRssQueries",
  "numberOfFailedRssQueries",
  "numberOfGrabs",
  "numberOfFailedGrabs",
  "numberOfAuthQueries",
  "numberOfFailedAuthQueries",
  "averageGrabResponseTime",
] as const

interface HistoryStart {
  page: number
  pageSize: number
  pageOffset: number
}

function historyPage(
  start: HistoryStart,
  total: number,
  records: readonly JsonObject[],
  names: ReadonlyMap<unknown, string>,
): JsonObject {
  const items = records
    .slice(start.pageOffset)
    .map((record) => compactEvent(record, names))
  const withCount = (count: number): JsonObject => {
    const reached = start.pageOffset + count
    const cut = reached < records.length
    const after =
      records.length === start.pageSize && start.page * start.pageSize < total
    return {
      total,
      page: start.page,
      pageSize: start.pageSize,
      ...(start.pageOffset > 0 ? { pageOffset: start.pageOffset } : {}),
      listed: count,
      ...(cut ? { truncated: true } : {}),
      ...(cut
        ? {
            next: {
              page: start.page,
              pageSize: start.pageSize,
              pageOffset: reached,
            },
          }
        : after
          ? { next: { page: start.page + 1, pageSize: start.pageSize } }
          : {}),
      items: items.slice(0, count),
    }
  }
  return withCount(
    fittingCount(items.length, withCount, {
      entry: `the history record at pageOffset ${start.pageOffset} of page ${start.page}`,
    }),
  )
}

/**
 * One history entry. Its data also holds the requested URL, which carries the
 * indexer's API key, and the address that asked, so fields are copied by name.
 */
function compactEvent(
  record: JsonObject,
  names: ReadonlyMap<unknown, string>,
): JsonObject {
  const data = objectField(record, "data") ?? {}
  return {
    ...scalars(record, ["indexerId", "eventType", "successful", "date"]),
    indexer: names.get(record.indexerId) ?? null,
    ...Object.fromEntries(
      EVENT_DATA.flatMap((key) => {
        const value = data[key]
        return isString(value) && value !== ""
          ? [[key, value.slice(0, 200)]]
          : []
      }),
    ),
  }
}

const EVENT_DATA = [
  "source",
  "query",
  "queryResults",
  "grabTitle",
  "season",
  "episode",
  "tvdbId",
  "tmdbId",
  "imdbId",
] as const

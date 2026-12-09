import { Effect } from "effect"
import { Type } from "typebox"

import type { JsonValue, Signal } from "../../http.ts"
import {
  isJsonObject,
  isNumber,
  isString,
  objectField,
  objectList,
  type JsonObject,
} from "../../json.ts"
import { toolCheck, toolFail, type ToolFailure } from "../../tools/errors.ts"
import { resource } from "../../tools/reads.ts"
import { listResult } from "../../tools/results.ts"
import { action, type Resolved } from "../../tools/writes.ts"
import {
  profileCall,
  requestDetail,
  segment,
  siloPage,
  siloRecord,
  TITLE_KINDS,
  tmdbIdParam,
  type SiloAccount,
  type TitleKind,
} from "./client.ts"
import {
  compactOwnRequest,
  compactRequestCard,
  compactRequestDetail,
} from "./compact.ts"

/** How many pages of the account's own open requests an ask reads. */
const MAX_OWN_PAGES = 4

/** What an ask sends, fixed when it is previewed. */
export interface AskPlan {
  kind: TitleKind
  tmdbId: number
  title: string
  year: number | undefined
  tvdbId: number | undefined
  imdbId: string | undefined
  seasons: number[] | undefined
}

/**
 * The account's own open requests for one title. A completed request keeps
 * `outcome: active`, so open means active and not completed, as Silo's own
 * one-open-request check has it.
 */
function ownRequests(
  account: SiloAccount,
  kind: TitleKind,
  tmdbId: number,
  signal: Signal,
): Effect.Effect<JsonObject[], ToolFailure> {
  const walk = (
    cursor: string | undefined,
    pages: number,
    found: readonly JsonObject[],
  ): Effect.Effect<JsonObject[], ToolFailure> =>
    Effect.gen(function* () {
      const page = yield* siloPage(
        "the account's requests",
        profileCall(account, "/requests/mine", {
          query: { outcome: "active", limit: 50, cursor },
          signal,
        }),
      )
      const all = [
        ...found,
        ...page.items.filter(
          (request) =>
            request.tmdb_id === tmdbId &&
            request.media_type === kind &&
            request.status !== "completed",
        ),
      ]
      if (page.nextCursor === undefined || pages + 1 >= MAX_OWN_PAGES) {
        return all
      }
      return yield* walk(page.nextCursor, pages + 1, all)
    })
  return walk(undefined, 0, [])
}

/** Why Silo offers the account no request, in its own terms. */
function refusal(state: JsonObject | undefined, what: string): string {
  const reason = String(state?.reason ?? "unknown")
  if (reason === "already_available") return `${what} is in the library already`
  if (reason === "already_requested") {
    return `${what} has an open request already (state ${String(state?.state ?? "unknown")}${isString(state?.request_id) ? `, request ${state.request_id}` : ""}); Silo allows one open request per title`
  }
  if (reason === "requests_disabled") {
    return `requests are turned off for the request key's Silo account`
  }
  if (reason === "blocked") {
    return `the request key's Silo account is blocked from requesting`
  }
  if (reason === "quota_exceeded") {
    return `the request key's Silo account has used its request quota`
  }
  return `Silo offers no request for ${what} (reason ${reason})`
}

/**
 * Checks an ask against what Silo offers the request key's account, before
 * anything is sent: an open request for the title, the account's limits, and
 * the seasons. Throws when Silo would refuse, or the ask would add nothing.
 */
export function planAsk(
  detail: JsonObject,
  own: readonly JsonObject[],
  input: { kind: TitleKind; tmdbId: number; seasons?: number[] | undefined },
): Resolved<AskPlan> {
  const title = String(detail.title ?? "untitled")
  const year = isNumber(detail.year) ? detail.year : undefined
  const label = `${title}${year !== undefined ? ` (${year})` : ""}, ${input.kind} TMDB ${input.tmdbId}`
  const open = own[0]
  if (open !== undefined) {
    throw new Error(
      `the request key's account has an open request ${String(open.id)} for ${label} (state ${String(open.state)}); a second would duplicate it. Nothing was written`,
    )
  }
  const state = objectField(detail, "request")
  if (state?.requestable !== true) {
    throw new Error(`${refusal(state, label)}. Nothing was written`)
  }
  const plan = {
    kind: input.kind,
    tmdbId: input.tmdbId,
    title,
    year,
    tvdbId: isNumber(detail.tvdb_id) ? detail.tvdb_id : undefined,
    imdbId: isString(detail.imdb_id) ? detail.imdb_id : undefined,
  }
  const warnings = [
    "Silo's routing rules choose the download server, quality profile, and folder, not this call",
    "the request counts against the request key account's quota and follows its approval rule, so it may wait for an admin",
  ]
  if (input.kind === "movie") {
    if (input.seasons !== undefined)
      throw new Error("seasons are for series only")
    return {
      state: { ...plan, seasons: undefined },
      summary: `Request ${label}`,
      effects: [{ kind: "request", target: label, detail: "the movie" }],
      warnings,
    }
  }
  const seasons = objectList(detail.seasons).flatMap((season) =>
    isNumber(season.season_number)
      ? [
          {
            number: season.season_number,
            availability: season.availability,
            requested: season.requested,
            airDate: isString(season.air_date) ? season.air_date : "",
            episodes: isNumber(season.episode_count) ? season.episode_count : 0,
          },
        ]
      : [],
  )
  const coverage = seasons.map(
    (season) =>
      `season ${season.number}: ${String(season.availability ?? "unknown")}${season.requested === true ? ", requested" : ""}`,
  )
  if (input.seasons === undefined) {
    // Silo's default (`internal/requests/seasons.go`): every season TMDB
    // lists as aired, with episodes, that is not complete in the library.
    // With none aired and the series not in the library, the whole series.
    const today = new Date().toISOString().slice(0, 10)
    const aired = seasons.filter(
      (season) =>
        season.airDate !== "" && season.episodes > 0 && season.airDate <= today,
    )
    const missing = aired.filter(
      (season) => season.availability !== "available",
    )
    const whole = aired.length === 0 && detail.availability !== "available"
    if (missing.length === 0 && !whole) {
      throw new Error(
        `every aired season of ${label} is complete in the library, so Silo's default asks for nothing; name an announced season in seasons to request it. Nothing was written`,
      )
    }
    return {
      state: { ...plan, seasons: undefined },
      summary: `Request ${label}`,
      effects: [
        {
          kind: "request",
          target: label,
          detail: [
            whole
              ? "the whole series: TMDB lists no aired season yet"
              : `Silo's default, every aired season not complete in the library: season ${missing.map((season) => season.number).join(", ")}`,
            ...coverage,
          ].join("; "),
        },
      ],
      warnings,
    }
  }
  const wanted = [...new Set(input.seasons)].toSorted((a, b) => a - b)
  const listed = new Set(seasons.map((season) => season.number))
  const unknown = wanted.filter((number) => !listed.has(number))
  if (unknown.length > 0) {
    throw new Error(
      `Silo lists no season ${unknown.join(", ")} for ${label}; it lists ${[...listed].join(", ") || "none"}. Nothing was written`,
    )
  }
  const asked = seasons.filter((season) => wanted.includes(season.number))
  const here = asked.filter((season) => season.availability === "available")
  if (here.length > 0) {
    throw new Error(
      `season ${here.map((season) => season.number).join(", ")} of ${label} is complete in the library; leave it out. Nothing was written`,
    )
  }
  const requested = asked.filter((season) => season.requested === true)
  if (requested.length > 0) {
    throw new Error(
      `season ${requested.map((season) => season.number).join(", ")} of ${label} is requested already. Nothing was written`,
    )
  }
  return {
    state: { ...plan, seasons: wanted },
    summary: `Request season${wanted.length > 1 ? "s" : ""} ${wanted.join(", ")} of ${label}`,
    effects: [
      {
        kind: "request",
        target: label,
        detail: [`asks for season ${wanted.join(", ")}`, ...coverage].join(
          "; ",
        ),
      },
    ],
    warnings,
  }
}

const kindParam = Type.Enum(TITLE_KINDS)

/**
 * The catalog as the request key's account sees it. Silo's requests are
 * TMDB titles; the account's limits decide what it may ask for.
 */
export function siloCatalogReads(account: SiloAccount) {
  return {
    catalog_search: resource({
      description:
        "Titles at TMDB for a name, as Silo's request search lists them, with whether each is in the library, has a request, or is open to one for the request key's account",
      params: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 256 }),
        kind: Type.Optional(kindParam),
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
                    objectList(response.results).map(compactRequestCard),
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
        "One TMDB title as a request sees it: whether it is in the library and under which content id, whether the request key's account may request it and why not, its open request, and for a series every season with its availability and whether a request covers it",
      params: Type.Object({ kind: kindParam, tmdbId: tmdbIdParam }),
      run: (params, signal) =>
        Effect.all(
          [
            requestDetail(account, params.kind, params.tmdbId, signal),
            ownRequests(account, params.kind, params.tmdbId, signal),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map(([detail, own]) => ({
            ...compactRequestDetail(detail),
            own_open_requests: own.map(compactOwnRequest),
          })),
        ),
    }),
  }
}

/**
 * Asking for a title through the request key's account. Silo applies that
 * account's limits: whether it may request, its quota, and its approval
 * rule. `POST /requests` is not idempotent, so a call checks for an open
 * request first and is never safe to replay.
 */
export function siloRequestActions(account: SiloAccount) {
  return {
    ask: action({
      description:
        "Request a movie, or a series or some of its seasons, from TMDB through the request key's Silo account, as Silo's request button does. " +
        "For a series, seasons names the regular seasons to add; without it Silo asks for every aired regular season not complete in the library. " +
        "There is no library choice and no flag for future seasons. A title with an open request is refused",
      params: Type.Object({
        kind: kindParam,
        tmdbId: tmdbIdParam,
        seasons: Type.Optional(
          Type.Array(Type.Integer({ minimum: 1, maximum: 9_999 }), {
            minItems: 1,
            maxItems: 100,
          }),
        ),
      }),
      lock: (params) => `ask:${params.kind}:${params.tmdbId}`,
      resolve: (params, signal) =>
        Effect.gen(function* () {
          const [detail, own] = yield* Effect.all(
            [
              requestDetail(account, params.kind, params.tmdbId, signal),
              ownRequests(account, params.kind, params.tmdbId, signal),
            ],
            { concurrency: "unbounded" },
          )
          return yield* toolCheck(() => planAsk(detail, own, params))
        }),
      write: (_params, state) =>
        profileCall(account, "/requests", {
          method: "POST",
          body: {
            media_type: state.kind,
            tmdb_id: state.tmdbId,
            title: state.title,
            ...(state.year !== undefined ? { year: state.year } : {}),
            ...(state.tvdbId !== undefined ? { tvdb_id: state.tvdbId } : {}),
            ...(state.imdbId !== undefined ? { imdb_id: state.imdbId } : {}),
            ...(state.seasons !== undefined ? { seasons: state.seasons } : {}),
          },
          timeoutMs: 60_000,
        }).pipe(
          Effect.map((request): JsonValue =>
            isJsonObject(request)
              ? { request: compactOwnRequest(request) }
              : null,
          ),
        ),
      verify: (_params, result, state) => {
        const created = isJsonObject(result)
          ? objectField(result, "request")
          : undefined
        const read = isString(created?.id)
          ? siloRecord(
              `request ${created.id}`,
              profileCall(account, `/requests/${segment(created.id)}`, {}),
            ).pipe(Effect.map((request) => [request]))
          : ownRequests(account, state.kind, state.tmdbId, undefined)
        return read.pipe(
          Effect.map((requests): JsonValue => {
            const request = requests[0]
            return request
              ? {
                  confirmed: "Silo has the request",
                  request: compactOwnRequest(request),
                }
              : {
                  warning:
                    "Silo shows no open request for the title; read it again",
                }
          }),
        )
      },
    }),
  }
}

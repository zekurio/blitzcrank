import { Effect } from "effect"
import { Type } from "typebox"

import {
  HttpError,
  jsonRequestEffect,
  type JsonRequestError,
  type JsonRequestOptions,
  type JsonValue,
  type Signal,
} from "../../http.ts"
import {
  isJsonObject,
  isString,
  objectList,
  type JsonObject,
} from "../../json.ts"
import {
  requireRecord,
  toolFail,
  type ToolFailure,
} from "../../tools/errors.ts"

/**
 * One Silo API key and what it must belong to. A key acts as the account
 * that owns it: the admin key as an admin, the request key as an ordinary
 * account, so its requests stay under that account's quota and approval
 * rule. Each key's account is checked before its first profile call.
 */
export interface SiloAccount {
  url: string
  apiKey: string
  /** Which env var holds the key, for error text. Never the key itself. */
  env: "SILO_API_KEY" | "SILO_REQUEST_API_KEY"
  role: "admin" | "requester"
}

export const TITLE_KINDS = ["movie", "series"] as const
export type TitleKind = (typeof TITLE_KINDS)[number]

/** Silo's own ids for files, libraries, requests, and jobs. */
const DECIMAL_ID = "^[1-9][0-9]{0,18}$"
/**
 * Deterministic content ids, `movie-tmdb-603`, `episode-tvdb-1-2-3`,
 * `local-<hex>`, and the plain decimal ids Silo still gives some seasons,
 * episodes, and anchorless items.
 */
const CONTENT_ID =
  "^(?:[1-9][0-9]{0,19}|(?:movie|series|season|episode|local)-[0-9A-Za-z-]{1,200})$"

export function decimalIdParam(description: string) {
  return Type.String({ pattern: DECIMAL_ID, description })
}

export function contentIdParam(description: string) {
  return Type.String({ pattern: CONTENT_ID, description })
}

export const tmdbIdParam = Type.Integer({
  minimum: 1,
  maximum: 2_147_483_647,
  description: "The TMDB id, as Radarr's tmdbId or a Silo request page has it",
})

export function segment(id: string): string {
  return encodeURIComponent(id)
}

/**
 * Silo answers a failure with an RFC 9457 problem document. The last segment
 * of `type` is the stable code; a 422 adds `errors[]` naming each field. The
 * error keeps its status, so a write still tells a refusal from a lost answer.
 */
function problemError(error: HttpError): Effect.Effect<HttpError> {
  return Effect.try({
    // SAFETY: only inspected through the JSON guards in describeProblem.
    try: () => JSON.parse(error.body) as JsonValue,
    catch: () => error,
  }).pipe(
    Effect.map((parsed) => describeProblem(error, parsed)),
    Effect.orElseSucceed(() => error),
  )
}

function describeProblem(error: HttpError, parsed: JsonValue): HttpError {
  if (!isJsonObject(parsed)) return error
  const code = isString(parsed.type)
    ? (parsed.type.split("/").findLast((part) => part !== "") ?? "")
    : ""
  const fields = objectList(parsed.errors)
    .slice(0, 8)
    .map((entry) =>
      [entry.location, entry.code, entry.detail]
        .filter((part) => isString(part) && part !== "")
        .join(" "),
    )
  const text = [
    [code, parsed.title]
      .filter((part) => isString(part) && part !== "")
      .join(" "),
    isString(parsed.detail) ? parsed.detail : "",
    fields.length > 0 ? `fields: ${fields.join("; ")}` : "",
  ]
    .filter((part) => part !== "")
    .join(": ")
  return text === "" ? error : new HttpError(error.status, error.url, text)
}

interface CallOptions extends JsonRequestOptions {
  /** The profile a profile-scoped route acts as. */
  profileId?: string | undefined
  /** The `ETag` a guarded write was read at. */
  ifMatch?: string | undefined
}

/**
 * One call to Silo's native API under `/api/v2`. The key goes in a header, so
 * no URL and no error message carries it.
 */
export function siloCall(
  account: SiloAccount,
  path: string,
  opts: CallOptions = {},
): Effect.Effect<JsonValue | undefined, JsonRequestError> {
  return jsonRequestEffect<JsonValue | undefined>(
    `${account.url}/api/v2`,
    path,
    {
      ...opts,
      headers: {
        Authorization: `Bearer ${account.apiKey}`,
        ...(opts.profileId !== undefined
          ? { "X-Profile-Id": opts.profileId }
          : {}),
        ...(opts.ifMatch !== undefined ? { "If-Match": opts.ifMatch } : {}),
      },
    },
  ).pipe(
    Effect.catchTag("HttpError", (error) =>
      problemError(error).pipe(
        Effect.flatMap((problem) => Effect.fail(problem)),
      ),
    ),
  )
}

/**
 * The profile each key acts as on profile-scoped routes, once its account
 * passed the role check. Kept for the life of the process; a failed lookup
 * is not kept, so the next call tries again.
 */
const profiles = new WeakMap<SiloAccount, string>()

function resolveProfile(
  account: SiloAccount,
  signal: Signal,
): Effect.Effect<string, ToolFailure> {
  const known = profiles.get(account)
  if (known !== undefined) return Effect.succeed(known)
  return Effect.gen(function* () {
    const me = yield* requireRecord(
      "silo",
      "account for the key",
      siloCall(account, "/account/me", { signal }),
    )
    if (account.role === "admin" && me.role !== "admin") {
      return yield* toolFail(
        `${account.env} belongs to a Silo account that is not an admin; the diagnose-and-fix tools need a key of an admin account`,
      )
    }
    // An admin account has no request quota, so a request made with its key
    // would skip the limits the request key exists to keep. Only the plain
    // user role passes, so a role Silo adds later fails closed.
    if (account.role === "requester" && me.role !== "user") {
      return yield* toolFail(
        `${account.env} belongs to a Silo account with role ${String(me.role)}, not an ordinary user; an admin has no request quota, so the request tools refuse it. Use a key of an ordinary account with the requests scope`,
      )
    }
    const listed = yield* requireRecord(
      "silo",
      "profile list",
      siloCall(account, "/profiles", { signal }),
    )
    const items = objectList(listed.items)
    // A profile key lists only the profile it is bound to.
    const chosen =
      account.role === "requester" && items.length === 1
        ? items[0]
        : items.find((profile) => profile.is_primary === true)
    if (!isString(chosen?.id)) {
      return yield* toolFail(
        `the Silo account of ${account.env} has no primary profile to act as`,
      )
    }
    profiles.set(account, chosen.id)
    return chosen.id
  })
}

/** A call on a profile-scoped route: `/catalog`, `/requests`, `/subtitles`. */
export function profileCall(
  account: SiloAccount,
  path: string,
  opts: JsonRequestOptions = {},
): Effect.Effect<JsonValue | undefined, ToolFailure> {
  return resolveProfile(account, opts.signal).pipe(
    Effect.flatMap((profileId) =>
      siloCall(account, path, { ...opts, profileId }),
    ),
  )
}

/** One record. A 404 is Silo saying the id does not exist. */
export function siloRecord(
  what: string,
  request: Effect.Effect<JsonValue | undefined, ToolFailure>,
): Effect.Effect<JsonObject, ToolFailure> {
  return request.pipe(
    Effect.catchTag("HttpError", (error): Effect.Effect<never, ToolFailure> =>
      error.status === 404
        ? toolFail(`silo has no ${what}`)
        : Effect.fail(error),
    ),
    Effect.flatMap((value) =>
      isJsonObject(value)
        ? Effect.succeed(value)
        : toolFail(`silo returned no record for ${what}`),
    ),
  )
}

/**
 * A collection page, `{items, page: {next_cursor, has_more}}`. A list is
 * evidence of what exists, so anything else is an error, not an empty page.
 */
export interface SiloPage {
  items: JsonObject[]
  nextCursor: string | undefined
  total: number | undefined
}

export function siloPage(
  what: string,
  request: Effect.Effect<JsonValue | undefined, ToolFailure>,
): Effect.Effect<SiloPage, ToolFailure> {
  return request.pipe(
    Effect.flatMap((response) => {
      if (!isJsonObject(response) || !Array.isArray(response.items)) {
        return toolFail(`silo returned no list of ${what}`)
      }
      const page = isJsonObject(response.page) ? response.page : undefined
      return Effect.succeed({
        items: objectList(response.items),
        nextCursor:
          page?.has_more === true && isString(page.next_cursor)
            ? page.next_cursor
            : undefined,
        total: typeof response.total === "number" ? response.total : undefined,
      })
    }),
  )
}

export function readItem(
  account: SiloAccount,
  contentId: string,
  signal: Signal,
  libraryId: string | undefined,
): Effect.Effect<JsonObject, ToolFailure> {
  return siloRecord(
    `item ${contentId}`,
    profileCall(account, `/catalog/items/${segment(contentId)}`, {
      query: { library_id: libraryId },
      signal,
    }),
  )
}

export function readLibraries(
  account: SiloAccount,
  signal: Signal,
): Effect.Effect<JsonObject[], ToolFailure> {
  return siloPage(
    "libraries",
    siloCall(account, "/libraries", { signal }),
  ).pipe(Effect.map((page) => page.items))
}

export function readJob(
  account: SiloAccount,
  jobId: string,
  signal: Signal,
): Effect.Effect<JsonObject, ToolFailure> {
  return siloRecord(
    `job ${jobId}`,
    siloCall(account, `/admin/jobs/${segment(jobId)}`, { signal }),
  )
}

/** `GET /requests/detail/{type}/{tmdb}`: a title at TMDB as a request sees it. */
export function requestDetail(
  account: SiloAccount,
  kind: TitleKind,
  tmdbId: number,
  signal: Signal,
): Effect.Effect<JsonObject, ToolFailure> {
  return siloRecord(
    `${kind} with TMDB id ${tmdbId}`,
    profileCall(account, `/requests/detail/${kind}/${tmdbId}`, {
      signal,
      timeoutMs: 45_000,
    }),
  )
}

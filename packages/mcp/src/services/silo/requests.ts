import { Effect } from "effect"

import type { Signal } from "../../http.ts"
import { isNumber, type JsonObject } from "../../json.ts"
import type { ToolFailure } from "../../tools/errors.ts"
import { siloCall, siloPage, type SiloAccount } from "./client.ts"

/** The admin queue's views, by what an admin does next. */
export const REQUEST_VIEWS = [
  "needs_approval",
  "in_progress",
  "failed",
  "done",
] as const
export type RequestView = (typeof REQUEST_VIEWS)[number]

/** Silo caps an admin request page at 50. */
const PAGE_SIZE = 50
/** How far back, newest first, a search walks the queue. */
const MAX_PAGES = 10

export interface QueueFilter {
  view?: RequestView | undefined
  /** A title substring, or a TMDB id, which Silo also matches exactly. */
  q?: string | undefined
  mediaType?: "movie" | "series" | undefined
}

export interface QueueSearch {
  matches: JsonObject[]
  pages: number
  /** Every request the filter selects was read. */
  complete: boolean
}

/**
 * The requests in the admin queue that `matches` picks, newest first. Silo
 * has no read of one request by id, so a search pages back until `enough`
 * holds or it reaches its limit.
 */
export function searchQueue(
  account: SiloAccount,
  filter: QueueFilter,
  matches: (request: JsonObject) => boolean,
  enough: (found: readonly JsonObject[]) => boolean,
  signal: Signal,
): Effect.Effect<QueueSearch, ToolFailure> {
  const walk = (
    cursor: string | undefined,
    pages: number,
    found: readonly JsonObject[],
  ): Effect.Effect<QueueSearch, ToolFailure> =>
    Effect.gen(function* () {
      const page = yield* siloPage(
        "requests",
        siloCall(account, "/admin/requests", {
          query: {
            view: filter.view,
            q: filter.q,
            media_type: filter.mediaType,
            limit: PAGE_SIZE,
            cursor,
          },
          signal,
          timeoutMs: 45_000,
        }),
      )
      const all = [...found, ...page.items.filter(matches)]
      const read = pages + 1
      if (page.nextCursor === undefined || read >= MAX_PAGES || enough(all)) {
        return {
          matches: all,
          pages: read,
          complete: page.nextCursor === undefined,
        }
      }
      return yield* walk(page.nextCursor, read, all)
    })
  return walk(undefined, 0, [])
}

/** One request by id, among those `view` selects or the whole queue. */
export function findRequest(
  account: SiloAccount,
  requestId: string,
  view: RequestView | undefined,
  signal: Signal,
): Effect.Effect<QueueSearch, ToolFailure> {
  return searchQueue(
    account,
    { view },
    (request) => request.id === requestId,
    (found) => found.length > 0,
    signal,
  )
}

export function searchedText(search: QueueSearch): string {
  return search.complete
    ? "every request the filter selects"
    : `the ${search.pages * PAGE_SIZE} newest requests the filter selects; an older one may be missed`
}

export function requestLabel(request: JsonObject): string {
  const year = isNumber(request.year) ? ` (${request.year})` : ""
  return `${String(request.title ?? "untitled")}${year}`
}

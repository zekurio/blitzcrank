import { TITLE_KINDS, type TitleKind } from "./client.ts"

/**
 * What a link to Silo's web app names, read from its path and query alone.
 * Nothing fetches the link: a call goes to the configured Silo origin with
 * the ids taken from it, so a link to another server names nothing here.
 */
export type LinkTarget =
  | {
      kind: "item"
      contentId: string
      fileId: string | undefined
      libraryId: string | undefined
    }
  | { kind: "catalog"; type: TitleKind; tmdbId: number }
  | { kind: "library"; libraryId: string }

// The routes in Silo's `web/src/App.tsx`. A prefix before them is allowed,
// for a server behind a sub-path.
const ITEM = /(?:^|\/)(?:item|watch)\/([0-9A-Za-z-]{1,256})\/?$/
const CATALOG = /(?:^|\/)(?:title|requests)\/(movie|series)\/(\d{1,10})\/?$/
const LIBRARY = /(?:^|\/)library\/([1-9]\d{0,18})\/?$/
const DECIMAL = /^[1-9]\d{0,18}$/

function decimal(value: string | null): string | undefined {
  return value !== null && DECIMAL.test(value) ? value : undefined
}

export function parseLink(link: string): LinkTarget {
  const trimmed = link.trim()
  const url = URL.canParse(trimmed)
    ? new URL(trimmed)
    : new URL(trimmed.replace(/^\/*/, "/"), "http://silo.invalid")
  const item = ITEM.exec(url.pathname)
  if (item?.[1]) {
    return {
      kind: "item",
      contentId: item[1],
      fileId: decimal(url.searchParams.get("fileId")),
      libraryId: decimal(url.searchParams.get("libraryId")),
    }
  }
  const catalog = CATALOG.exec(url.pathname)
  const type = TITLE_KINDS.find((entry) => entry === catalog?.[1])
  if (type && catalog?.[2]) {
    return { kind: "catalog", type, tmdbId: Number(catalog[2]) }
  }
  const library = LIBRARY.exec(url.pathname)
  if (library?.[1]) return { kind: "library", libraryId: library[1] }
  throw new Error(
    "the link is not a Silo item, player, title, or library page: those paths are /item/<content id>, /watch/<content id>?fileId=<id>, /title/<movie|series>/<tmdb id>, and /library/<id>",
  )
}

/**
 * The user-facing Silo page where a member can request a TMDB title, built
 * from `SILO_PUBLIC_URL`. Returns undefined when no public URL is configured,
 * so an internal `SILO_URL` never leaves the server.
 */
export function requestUrl(
  publicUrl: string | undefined,
  kind: TitleKind,
  tmdbId: number,
): string | undefined {
  return publicUrl === undefined
    ? undefined
    : `${publicUrl}/title/${kind}/${tmdbId}`
}

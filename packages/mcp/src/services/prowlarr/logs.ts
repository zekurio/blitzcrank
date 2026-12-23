import { isString, type JsonObject } from "../../json.ts"
import { scalars } from "../arr/compact.ts"
import type { Indexer } from "./indexers.ts"

export const MAX_MESSAGE_CHARS = 300

const URLS = /\bhttps?:\/\/[^\s"'<>\])}]+/gi
const EMAILS = /[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}/gi
/** Header-style authorization and cookie values outside URLs. */
const AUTH_HEADERS =
  /(\b(?:authorization\s*[:=]\s*(?:bearer|basic)\s+|bearer\s+))[^\s"',;}\]]+/gi
const COOKIE_HEADERS = /(\b(?:set-)?cookie\s*[:=]\s*"?)[^"\r\n\]]+/gi
/** `apikey=...`, `"passkey":"..."`, `X-Api-Key: ...`, and their relatives. */
const NAMED_ASSIGNMENT_SECRETS =
  /([\w-]*(?:key|token|pass|passwd|password|pwd|secret|cookie|uid|user|username)"?\s*(?:=|":)\s*"?)[^\s"&;,}\]]+/gi
const NAMED_COLON_SECRETS =
  /(\b[\w-]*(?:api[_-]?key|passkey|token|passwd|password|pwd|secret)\s*:\s*"?)[^\s"',;}\]]+/gi
/** UUID-formatted API keys outside URLs. */
const UUIDS =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
/** Long letter-and-digit runs, the shape of an API key or passkey. */
const KEY_SHAPED = /\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{20,}\b/gi
const IPV6_LITERAL =
  /\[[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(?:%[^\]\s]+)?\]|(?<![0-9A-Fa-f:])(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}:){1,6}:(?:(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){0,5})?|::(?:(?:ffff:)?(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[0-9A-Fa-f]{1,4}:){0,5}[0-9A-Fa-f]{1,4}))(?:\/\d{1,3})?(?![0-9A-Fa-f:.])/gi
const IPV4_LITERAL =
  /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\/\d{1,2})?\b/g

/**
 * Prowlarr logs the URL it requested, which carries the indexer's API key in
 * its query or path. It masks the keys it knows the shape of; this keeps no
 * more of any URL than its host, and masks keys, headers, emails, and IPs
 * elsewhere.
 */
export function redactLogText(text: string): string {
  return text
    .replace(URLS, (url) => URL.parse(url)?.hostname ?? "[url]")
    .replace(EMAILS, "[email]")
    .replace(AUTH_HEADERS, "$1[removed]")
    .replace(COOKIE_HEADERS, "$1[removed]")
    .replace(NAMED_ASSIGNMENT_SECRETS, "$1[removed]")
    .replace(NAMED_COLON_SECRETS, "$1[removed]")
    .replace(UUIDS, "[removed]")
    .replace(KEY_SHAPED, "[removed]")
    .replace(IPV6_LITERAL, "[ip]")
    .replace(IPV4_LITERAL, "[ip]")
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, MAX_MESSAGE_CHARS)
}

interface CollapsedLogEntry {
  latestTime: string | null
  firstTime: string | null
  level: string | null
  indexers: string[]
  message: string
  count: number
}

/**
 * The entries that name one of `indexers`, collapsed by `(level, indexers,
 * message)` in newest-first order so repeated RSS/search errors do not flood
 * the result. Entries that name no indexer stay in Prowlarr.
 */
export function indexerLogEntries(
  records: readonly JsonObject[],
  indexers: readonly Indexer[],
): JsonObject[] {
  const grouped = new Map<string, CollapsedLogEntry>()
  for (const record of records) {
    const message = isString(record.message) ? record.message : ""
    const named = indexers.filter((indexer) => mentions(message, indexer))
    if (named.length === 0) continue
    const clean = redactLogText(message)
    const meta = scalars(record, ["time", "level"])
    const time = isString(meta.time) ? meta.time : null
    const level = isString(meta.level) ? meta.level : null
    const names = named.map((indexer) => indexer.name)
    const key = `${level ?? ""}\0${names.join("\0")}\0${clean}`
    const existing = grouped.get(key)
    if (existing !== undefined) {
      existing.count += 1
      if (time !== null) existing.firstTime = time
      continue
    }
    grouped.set(key, {
      latestTime: time,
      firstTime: time,
      level,
      indexers: names,
      message: clean,
      count: 1,
    })
  }
  return [...grouped.values()].map((entry) => ({
    time: entry.latestTime,
    ...(entry.count > 1
      ? { firstTime: entry.firstTime, count: entry.count }
      : {}),
    level: entry.level,
    indexers: entry.indexers,
    message: entry.message,
  }))
}

function mentions(message: string, indexer: Indexer): boolean {
  const text = message.toLowerCase()
  return [indexer.name, ...indexer.hosts].some((term) =>
    containsWord(text, term.toLowerCase()),
  )
}

/** `term` with no letter or digit against it, so `abc` is not in `abcde`. */
function containsWord(text: string, term: string): boolean {
  if (term === "") return false
  const isWord = (char: string | undefined) =>
    char !== undefined && /[\p{L}\p{N}]/u.test(char)
  for (
    let at = text.indexOf(term);
    at !== -1;
    at = text.indexOf(term, at + 1)
  ) {
    if (!isWord(text[at - 1]) && !isWord(text[at + term.length])) return true
  }
  return false
}

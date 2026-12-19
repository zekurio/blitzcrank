import { Data, Effect } from "effect"

export class HttpError extends Data.TaggedError("HttpError")<{
  status: number
  url: string
  body: string
}> {
  constructor(status: number, url: string, body: string) {
    super({ status, url: redactUrl(url), body })
    this.message = `HTTP ${status} for ${this.url}: ${body.slice(0, 500)}`
  }
}

/** SABnzbd authenticates in the query string; never echo the key to the model. */
function redactUrl(url: string): string {
  return url.replace(/([?&](?:apikey|api_key|token)=)[^&]*/gi, "$1***")
}

export class HttpRequestError extends Data.TaggedError("HttpRequestError")<{
  cause: unknown
}> {
  override get message(): string {
    return this.cause instanceof Error
      ? this.cause.message
      : "Service request failed"
  }
}

export class HttpResponseError extends Data.TaggedError("HttpResponseError")<{
  url: string
  cause: unknown
}> {
  override get message(): string {
    return `Expected JSON from ${this.url}`
  }
}

export class HttpTimeoutError extends Data.TaggedError("HttpTimeoutError")<{
  timeoutMs: number
}> {
  override get message(): string {
    return `Service request timed out after ${this.timeoutMs}ms`
  }
}

export type JsonRequestError =
  | HttpError
  | HttpRequestError
  | HttpResponseError
  | HttpTimeoutError

export interface JsonRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | undefined
  headers?: Headers | Record<string, string> | undefined
  query?: Record<string, string | number | boolean | undefined> | undefined
  body?: JsonValue | undefined
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
  /**
   * Refuse a successful response that is not JSON before reading its body.
   * For paths the caller chose: a media stream would otherwise be buffered.
   */
  jsonOnly?: boolean | undefined
}

/** The abort signal a request runs under, when it has one. */
export type Signal = AbortSignal | undefined

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue | undefined }

function buildRequestUrl(
  baseUrl: string,
  path: string,
  query: JsonRequestOptions["query"],
): string {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
  const rel = path.startsWith("/") ? path.slice(1) : path
  if (rel.includes("..") || rel.includes("://")) {
    const url = new URL(rel, base)
    if (query !== undefined) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value))
      }
    }
    return url.toString()
  }
  const joined = `${base}${rel}`
  if (query === undefined) return joined
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value))
  }
  const encoded = params.toString()
  if (!encoded) return joined
  return `${joined}${joined.includes("?") ? "&" : "?"}${encoded}`
}

function buildRequestHeaders(
  input: JsonRequestOptions["headers"],
  hasBody: boolean,
): Headers | Record<string, string> {
  if (input instanceof Headers) {
    const headers = new Headers(input)
    headers.set("accept", "application/json")
    if (hasBody) headers.set("content-type", "application/json")
    return headers
  }
  return {
    ...input,
    accept: "application/json",
    ...(hasBody ? { "content-type": "application/json" } : {}),
  }
}

function isJsonRequestError(cause: unknown): cause is JsonRequestError {
  return (
    cause instanceof HttpError ||
    cause instanceof HttpRequestError ||
    cause instanceof HttpResponseError ||
    cause instanceof HttpTimeoutError
  )
}

/** No retries: even GET can mutate state in SABnzbd. */
export function jsonRequestEffect<T = JsonValue>(
  baseUrl: string,
  path: string,
  opts: JsonRequestOptions = {},
): Effect.Effect<T, JsonRequestError> {
  return Effect.tryPromise({
    try: async (effectSignal) => {
      const timeoutMs = opts.timeoutMs ?? 30_000
      const url = buildRequestUrl(baseUrl, path, opts.query)
      const hasBody = opts.body !== undefined
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const signal = opts.signal
        ? AbortSignal.any([effectSignal, opts.signal, timeoutSignal])
        : AbortSignal.any([effectSignal, timeoutSignal])
      const init: RequestInit = {
        method: opts.method ?? "GET",
        headers: buildRequestHeaders(opts.headers, hasBody),
        signal,
        ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
      }

      // Keep fetch and body consumption inside the same abort lifetime.
      const fetched = await fetch(url, init)
        .then(async (res) => {
          const type = res.headers.get("content-type") ?? "no content type"
          if (opts.jsonOnly === true && res.ok && !/json/i.test(type)) {
            await res.body?.cancel()
            throw new Error(`expected a JSON response, got ${type}`)
          }
          return { res, text: await res.text() }
        })
        .then(undefined, (cause: unknown) => {
          if (
            timeoutSignal.aborted &&
            !effectSignal.aborted &&
            !opts.signal?.aborted
          ) {
            throw new HttpTimeoutError({ timeoutMs })
          }
          throw new HttpRequestError({ cause })
        })

      if (!fetched.res.ok) {
        throw new HttpError(fetched.res.status, url, fetched.text)
      }
      if (!fetched.text) {
        // SAFETY: A successful empty body (204, empty 200) resolves to undefined
        // despite T. Callers that use the result must check for it.
        return undefined as T
      }
      return Promise.resolve(fetched.text)
        .then(
          // SAFETY: Each typed caller owns the response contract for its endpoint.
          (raw) => JSON.parse(raw) as T,
        )
        .then(undefined, (cause: unknown) => {
          throw new HttpResponseError({ url: redactUrl(url), cause })
        })
    },
    catch: (cause) =>
      isJsonRequestError(cause) ? cause : new HttpRequestError({ cause }),
  })
}

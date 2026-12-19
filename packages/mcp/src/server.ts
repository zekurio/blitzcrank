import { timingSafeEqual } from "node:crypto"

import { logEvent } from "./log.ts"
import { runTool, type ServerTool } from "./tools/tool.ts"

/** Tool arguments are small; nothing legitimate comes close. */
const MAX_BODY_BYTES = 1024 * 1024

/** Covers slow release searches and write verifications (up to 165s). */
const IDLE_TIMEOUT_SECONDS = 255

const STATELESS_PROTOCOL_VERSION = "2026-07-28"
const LATEST_PROTOCOL_VERSION = "2025-11-25"
const SUPPORTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  STATELESS_PROTOCOL_VERSION,
  LATEST_PROTOCOL_VERSION,
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
])

const RPC_PARSE_ERROR = -32700
const RPC_INVALID_REQUEST = -32600
const RPC_METHOD_NOT_FOUND = -32601
const RPC_INVALID_PARAMS = -32602
const RPC_INTERNAL_ERROR = -32603
const RPC_CONNECTION_CLOSED = -32000

const TEXT_HEADERS = { "content-type": "text/plain" }
const JSON_HEADERS = { "content-type": "application/json" }
const HEALTHZ_INIT: ResponseInit = { status: 200, headers: TEXT_HEADERS }
const NOT_FOUND_INIT: ResponseInit = { status: 404, headers: TEXT_HEADERS }
const UNAUTHORIZED_INIT: ResponseInit = {
  status: 401,
  headers: {
    "content-type": "text/plain",
    "www-authenticate": "Bearer",
  },
}
const JSON_OK_INIT: ResponseInit = { status: 200, headers: JSON_HEADERS }
const ACCEPTED_INIT: ResponseInit = { status: 202 }
const AUTH_DIGEST_SCRATCH = new Uint8Array(32)

export interface ServerOptions {
  host: string
  port: number
  token: string
  version: string
  tools: readonly ServerTool[]
}

interface Registry {
  tools: Map<string, ServerTool>
  /** Pre-serialized `tools/list` result payload, immutable for server lifetime. */
  listedJson: string
  /** Pre-serialized `server/discover` result payload for MCP 2026-07-28. */
  discoverJson: string
}

type JsonRpcId = string | number

interface JsonRpcRequest {
  jsonrpc: "2.0"
  id: JsonRpcId
  method: string
  params?: Record<string, unknown> | undefined
}

interface JsonRpcNotification {
  jsonrpc: "2.0"
  method: string
  params?: Record<string, unknown> | undefined
}

export type HttpServer = Bun.Server<undefined>

/**
 * The listener for `POST /mcp` and `GET /healthz`. Stateless Streamable HTTP
 * JSON-RPC server over the shared tool registry, with zero per-request server
 * or transport allocation and pre-serialized `tools/list` responses.
 */
export function startHttpServer(options: ServerOptions): HttpServer {
  const registry: Registry = {
    tools: new Map(options.tools.map((tool) => [tool.name, tool])),
    listedJson: JSON.stringify({
      tools: options.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      })),
    }),
    discoverJson: JSON.stringify({
      supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: { tools: {} },
      _meta: {
        "io.modelcontextprotocol/serverInfo": {
          name: "blitzcrank-mcp",
          version: options.version,
        },
      },
    }),
  }
  const expected = digest(options.token)
  return Bun.serve({
    hostname: options.host,
    port: options.port,
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    // Allow slightly over MAX_BODY_BYTES so we can return a JSON-RPC 413.
    maxRequestBodySize: MAX_BODY_BYTES + 64 * 1024,
    fetch(request) {
      const pathname = pathnameOf(request.url)
      if (pathname === "/healthz" && request.method === "GET") {
        return new Response("ok", HEALTHZ_INIT)
      }
      return handleMcpRequest(
        request,
        pathname,
        registry,
        expected,
        options.version,
      ).then(undefined, (cause: unknown) => {
        logEvent(
          "request.failed",
          { error: cause instanceof Error ? cause.name : "UnknownError" },
          "error",
        )
        return rpcErrorResponse(
          500,
          RPC_INTERNAL_ERROR,
          "Internal server error",
          null,
        )
      })
    },
  })
}

async function handleMcpRequest(
  request: Request,
  pathname: string,
  registry: Registry,
  expected: Uint8Array,
  version: string,
): Promise<Response> {
  if (pathname !== "/mcp") {
    return new Response("not found", NOT_FOUND_INIT)
  }
  if (!authorized(request.headers.get("authorization"), expected)) {
    return new Response("unauthorized", UNAUTHORIZED_INIT)
  }
  // No server-to-client stream and no session to delete.
  if (request.method !== "POST") {
    return rpcErrorResponse(
      405,
      RPC_CONNECTION_CLOSED,
      "Method not allowed.",
      null,
      { allow: "POST" },
    )
  }
  const contentType = request.headers.get("content-type") ?? ""
  if (!contentType.toLowerCase().includes("application/json")) {
    return rpcErrorResponse(
      415,
      RPC_CONNECTION_CLOSED,
      "Unsupported Media Type: Content-Type must be application/json",
      null,
    )
  }
  const read = await readJsonBody(request)
  if (!read.ok) return read.response
  const body = read.body
  const protocolHeader = request.headers.get("mcp-protocol-version")
  // Fast path: single JSON-RPC object (avoids array wrapping and filtering).
  if (!Array.isArray(body)) {
    const msg = parseMessage(body)
    if (msg === undefined) {
      return rpcErrorResponse(
        400,
        RPC_INVALID_REQUEST,
        "Invalid JSON-RPC 2.0 message",
        null,
      )
    }
    if (
      msg.method !== "initialize" &&
      msg.method !== "server/discover" &&
      protocolHeader !== null &&
      !SUPPORTED_PROTOCOL_VERSIONS.has(protocolHeader)
    ) {
      return rpcErrorResponse(
        400,
        RPC_INVALID_REQUEST,
        `Unsupported protocol version: ${protocolHeader}`,
        null,
      )
    }
    if (!isRequest(msg)) {
      return new Response(null, ACCEPTED_INIT)
    }
    const run = {
      runId: logHeader(request.headers.get("x-blitzcrank-run-id")),
      thread: logHeader(request.headers.get("x-blitzcrank-thread")),
    }
    const json = await dispatchRequest(
      msg,
      registry,
      version,
      run,
      request.signal,
    )
    return new Response(json, JSON_OK_INIT)
  }
  if (body.length === 0) {
    return rpcErrorResponse(
      400,
      RPC_INVALID_REQUEST,
      "Invalid Request: empty batch",
      null,
    )
  }
  const parsed: (JsonRpcRequest | JsonRpcNotification)[] = []
  for (const item of body) {
    const msg = parseMessage(item)
    if (msg === undefined) {
      return rpcErrorResponse(
        400,
        RPC_INVALID_REQUEST,
        "Invalid JSON-RPC 2.0 message",
        null,
      )
    }
    parsed.push(msg)
  }
  const isDiscovery = parsed.some(
    (msg) => msg.method === "initialize" || msg.method === "server/discover",
  )
  if (
    !isDiscovery &&
    protocolHeader !== null &&
    !SUPPORTED_PROTOCOL_VERSIONS.has(protocolHeader)
  ) {
    return rpcErrorResponse(
      400,
      RPC_INVALID_REQUEST,
      `Unsupported protocol version: ${protocolHeader}`,
      null,
    )
  }
  const run = {
    runId: logHeader(request.headers.get("x-blitzcrank-run-id")),
    thread: logHeader(request.headers.get("x-blitzcrank-thread")),
  }
  const requests = parsed.filter(isRequest)
  if (requests.length === 0) {
    return new Response(null, ACCEPTED_INIT)
  }
  const responses = await Promise.all(
    requests.map((req) =>
      dispatchRequest(req, registry, version, run, request.signal),
    ),
  )
  return new Response(`[${responses.join(",")}]`, JSON_OK_INIT)
}

async function dispatchRequest(
  request: JsonRpcRequest,
  registry: Registry,
  version: string,
  run: { runId: string | undefined; thread: string | undefined },
  signal: AbortSignal,
): Promise<string> {
  const idJson = JSON.stringify(request.id)
  if (request.method === "tools/list") {
    return `{"jsonrpc":"2.0","id":${idJson},"result":${registry.listedJson}}`
  }
  if (request.method === "server/discover") {
    return `{"jsonrpc":"2.0","id":${idJson},"result":${registry.discoverJson}}`
  }
  if (request.method === "initialize") {
    const requested = request.params?.protocolVersion
    const protocolVersion =
      typeof requested === "string" &&
      requested !== STATELESS_PROTOCOL_VERSION &&
      SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION
    return JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "blitzcrank-mcp", version },
      },
    })
  }
  if (request.method === "ping") {
    return `{"jsonrpc":"2.0","id":${idJson},"result":{}}`
  }
  if (request.method === "tools/call") {
    const params = request.params
    const name = params?.name
    if (typeof name !== "string") {
      return rpcErrorJson(
        RPC_INVALID_PARAMS,
        "tools/call requires a string tool name",
        request.id,
      )
    }
    const tool = registry.tools.get(name)
    if (tool === undefined) {
      return rpcErrorJson(
        RPC_INVALID_PARAMS,
        `Unknown tool: ${name}`,
        request.id,
      )
    }
    const rawArgs = params?.arguments
    if (
      rawArgs !== undefined &&
      (typeof rawArgs !== "object" ||
        rawArgs === null ||
        Array.isArray(rawArgs))
    ) {
      return rpcErrorJson(
        RPC_INVALID_PARAMS,
        "tools/call arguments must be an object",
        request.id,
      )
    }
    const started = performance.now()
    const fields = {
      ...run,
      tool: tool.name,
      requestId: String(request.id).slice(0, 128),
    }
    logEvent("tool.started", fields)
    const outcome = await runTool(tool, rawArgs ?? {}, signal)
    // Arguments may carry paths and titles; never log them.
    logEvent(
      "tool.completed",
      {
        ...fields,
        status: outcome.status,
        durationMs: Math.round(performance.now() - started),
      },
      outcome.status === "unknown"
        ? "error"
        : outcome.status === "error"
          ? "warn"
          : "info",
    )
    // A protocol error, not a result: the host must not hand an unknown write
    // outcome to the model as an ordinary failure.
    if (outcome.status === "unknown") {
      return rpcErrorJson(RPC_INTERNAL_ERROR, outcome.message, request.id)
    }
    return JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      result: outcome.result,
    })
  }
  return rpcErrorJson(
    RPC_METHOD_NOT_FOUND,
    `Method not found: ${request.method}`,
    request.id,
  )
}

function parseMessage(
  value: unknown,
): JsonRpcRequest | JsonRpcNotification | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined
  }
  const record = value as Record<string, unknown>
  if (record.jsonrpc !== "2.0" || typeof record.method !== "string") {
    return undefined
  }
  const params = record.params
  if (
    params !== undefined &&
    (typeof params !== "object" || params === null || Array.isArray(params))
  ) {
    return undefined
  }
  if (!("id" in record) || record.id === undefined) {
    return {
      jsonrpc: "2.0",
      method: record.method,
      ...(params !== undefined
        ? { params: params as Record<string, unknown> }
        : {}),
    }
  }
  if (typeof record.id !== "string" && typeof record.id !== "number") {
    return undefined
  }
  return {
    jsonrpc: "2.0",
    id: record.id,
    method: record.method,
    ...(params !== undefined
      ? { params: params as Record<string, unknown> }
      : {}),
  }
}

function isRequest(
  message: JsonRpcRequest | JsonRpcNotification,
): message is JsonRpcRequest {
  return "id" in message
}

function pathnameOf(rawUrl: string): string {
  const pathStart = rawUrl.indexOf("/", rawUrl.indexOf("://") + 3)
  if (pathStart === -1) return "/"
  const queryStart = rawUrl.indexOf("?", pathStart)
  return queryStart === -1
    ? rawUrl.slice(pathStart)
    : rawUrl.slice(pathStart, queryStart)
}

/** Correlation is supplied by an authenticated client, but is still bounded. */
function logHeader(value: string | null): string | undefined {
  return value !== null && /^[a-zA-Z0-9_:-]{1,160}$/.test(value)
    ? value
    : undefined
}

/** Hashing first makes the comparison constant-time for any token length. */
function authorized(header: string | null, expected: Uint8Array): boolean {
  if (header === null || header.length <= 7) return false
  const token = header.startsWith("Bearer ")
    ? header.slice(7).trimStart()
    : (/^Bearer +(.+)$/i.exec(header)?.[1] ?? "")
  if (!token) return false
  Bun.SHA256.hash(token, AUTH_DIGEST_SCRATCH)
  return timingSafeEqual(AUTH_DIGEST_SCRATCH, expected)
}

function digest(token: string): Uint8Array {
  const out = new Uint8Array(32)
  Bun.SHA256.hash(token, out)
  return out
}

type BodyResult =
  | { ok: true; body: unknown }
  | { ok: false; response: Response }

async function readJsonBody(request: Request): Promise<BodyResult> {
  const contentLength = Number(request.headers.get("content-length"))
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return {
      ok: false,
      response: rpcErrorResponse(
        413,
        RPC_INVALID_REQUEST,
        `Request body exceeds ${MAX_BODY_BYTES} bytes`,
        null,
      ),
    }
  }
  let text: string
  try {
    text = await request.text()
  } catch {
    return {
      ok: false,
      response: rpcErrorResponse(
        400,
        RPC_PARSE_ERROR,
        "Request body could not be read",
        null,
      ),
    }
  }
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
    return {
      ok: false,
      response: rpcErrorResponse(
        413,
        RPC_INVALID_REQUEST,
        `Request body exceeds ${MAX_BODY_BYTES} bytes`,
        null,
      ),
    }
  }
  try {
    return { ok: true, body: JSON.parse(text) as unknown }
  } catch {
    return {
      ok: false,
      response: rpcErrorResponse(
        400,
        RPC_PARSE_ERROR,
        "Parse error: request body is not JSON",
        null,
      ),
    }
  }
}

function rpcErrorJson(
  code: number,
  message: string,
  id: JsonRpcId | null,
): string {
  return JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id })
}

function rpcErrorResponse(
  status: number,
  code: number,
  message: string,
  id: JsonRpcId | null,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(rpcErrorJson(code, message, id), {
    status,
    headers: {
      ...JSON_HEADERS,
      ...extraHeaders,
    },
  })
}

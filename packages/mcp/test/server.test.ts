import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"

import { Effect } from "effect"

import { startHttpServer, type HttpServer } from "../src/server.ts"
import { WriteOutcomeUnknown } from "../src/tools/errors.ts"
import type { ServerTool } from "../src/tools/tool.ts"

const TOKEN = "test-secret-token"
const servers: HttpServer[] = []

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop(true)
  }
})

function startServer(tools: readonly ServerTool[]): HttpServer {
  const server = startHttpServer({
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    version: "0.1.0-test",
    tools,
  })
  servers.push(server)
  return server
}

function mcpUrl(server: HttpServer, path = "/mcp"): string {
  return `http://127.0.0.1:${server.port}${path}`
}

function postMcp(
  server: HttpServer,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(mcpUrl(server), {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}

test("healthz, auth, method, content-type, and body limits are enforced", async () => {
  const server = startServer([])

  const health = await fetch(mcpUrl(server, "/healthz"))
  assert.equal(health.status, 200)
  assert.equal(await health.text(), "ok")

  const notFound = await fetch(mcpUrl(server, "/other"))
  assert.equal(notFound.status, 404)

  const unauth = await fetch(mcpUrl(server), { method: "POST" })
  assert.equal(unauth.status, 401)
  assert.equal(unauth.headers.get("www-authenticate"), "Bearer")

  const wrongToken = await fetch(mcpUrl(server), {
    method: "POST",
    headers: { authorization: "Bearer wrong" },
  })
  assert.equal(wrongToken.status, 401)

  const getMcp = await fetch(mcpUrl(server), {
    method: "GET",
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  assert.equal(getMcp.status, 405)
  assert.equal(getMcp.headers.get("allow"), "POST")

  const badType = await fetch(mcpUrl(server), {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "text/plain",
    },
    body: "{}",
  })
  assert.equal(badType.status, 415)

  const badJson = await postMcp(server, "{invalid")
  assert.equal(badJson.status, 400)
  const badJsonBody = (await badJson.json()) as { error: { code: number } }
  assert.equal(badJsonBody.error.code, -32700)

  const huge = await postMcp(server, "x".repeat(1024 * 1024 + 64))
  assert.equal(huge.status, 413)
})

test("initialize, notifications/initialized, ping, tools/list, and tools/call work", async () => {
  const echoTool: ServerTool = {
    name: "test_echo",
    description: "Echo input",
    inputSchema: {
      type: "object",
      properties: { msg: { type: "string" } },
      required: ["msg"],
    },
    annotations: { readOnlyHint: true },
    execute: (args) =>
      Effect.succeed({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              echo: (args as { msg?: string }).msg ?? "",
            }),
          },
        ],
      }),
  }
  const uncertainWrite: ServerTool = {
    name: "test_uncertain",
    description: "Write with unknown outcome",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false },
    execute: () =>
      Effect.fail(new WriteOutcomeUnknown({ message: "read-back timed out" })),
  }
  const server = startServer([echoTool, uncertainWrite])

  const init = await postMcp(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  })
  assert.equal(init.status, 200)
  const initJson = (await init.json()) as {
    result: { protocolVersion: string; serverInfo: { name: string } }
  }
  assert.equal(initJson.result.protocolVersion, "2025-11-25")
  assert.equal(initJson.result.serverInfo.name, "blitzcrank-mcp")

  const discover = await postMcp(
    server,
    { jsonrpc: "2.0", id: 10, method: "server/discover" },
    { authorization: `bearer  ${TOKEN}` },
  )
  assert.equal(discover.status, 200)
  const discoverJson = (await discover.json()) as {
    result: {
      supportedVersions: string[]
      _meta: Record<string, { name: string }>
    }
  }
  assert.ok(discoverJson.result.supportedVersions.includes("2026-07-28"))
  assert.equal(
    discoverJson.result._meta["io.modelcontextprotocol/serverInfo"]?.name,
    "blitzcrank-mcp",
  )

  const notify = await postMcp(server, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  })
  assert.equal(notify.status, 202)

  const badProto = await postMcp(
    server,
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { "mcp-protocol-version": "1999-01-01" },
  )
  assert.equal(badProto.status, 400)

  const ping = await postMcp(server, { jsonrpc: "2.0", id: 3, method: "ping" })
  assert.equal(ping.status, 200)
  assert.deepEqual(await ping.json(), { jsonrpc: "2.0", id: 3, result: {} })

  const list = await postMcp(server, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/list",
  })
  assert.equal(list.status, 200)
  const listJson = (await list.json()) as {
    result: { tools: { name: string }[] }
  }
  assert.deepEqual(
    listJson.result.tools.map((t) => t.name),
    ["test_echo", "test_uncertain"],
  )

  const call = await postMcp(server, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "test_echo", arguments: { msg: "hello" } },
  })
  assert.equal(call.status, 200)
  const callJson = (await call.json()) as {
    result: { content: { type: string; text: string }[] }
  }
  assert.equal(callJson.result.content[0]?.text, '{"echo":"hello"}')

  const unknownTool = await postMcp(server, {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "missing_tool", arguments: {} },
  })
  const unknownJson = (await unknownTool.json()) as {
    error: { code: number; message: string }
  }
  assert.equal(unknownJson.error.code, -32602)

  const unknownOutcome = await postMcp(server, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "test_uncertain", arguments: {} },
  })
  const unknownOutcomeJson = (await unknownOutcome.json()) as {
    error: { code: number; message: string }
  }
  assert.equal(unknownOutcomeJson.error.code, -32603)
  assert.match(unknownOutcomeJson.error.message, /read-back timed out/)
})

test("client disconnect cancels reads but never cuts writes before read-back", async () => {
  let readAborted = false
  let writeFinished = false
  const readStarted = Promise.withResolvers<void>()
  const writeStarted = Promise.withResolvers<void>()
  const writeDone = Promise.withResolvers<void>()

  const slowRead: ServerTool = {
    name: "slow_read",
    description: "Read",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    execute: () =>
      Effect.sleep("5 seconds")
        .pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              readAborted = true
            }),
          ),
          Effect.tap(() => Effect.void),
          Effect.as({ content: [{ type: "text" as const, text: "done" }] }),
        )
        .pipe(
          Effect.tap(() => Effect.void),
          (eff) =>
            Effect.sync(() => readStarted.resolve()).pipe(Effect.andThen(eff)),
        ),
  }

  const slowWrite: ServerTool = {
    name: "slow_write",
    description: "Write",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false },
    execute: () =>
      Effect.sync(() => writeStarted.resolve()).pipe(
        Effect.andThen(Effect.sleep("80 millis")),
        Effect.tap(() =>
          Effect.sync(() => {
            writeFinished = true
            writeDone.resolve()
          }),
        ),
        Effect.as({ content: [{ type: "text" as const, text: "written" }] }),
      ),
  }

  const server = startServer([slowRead, slowWrite])

  const readAbort = new AbortController()
  const readFetch = fetch(mcpUrl(server), {
    method: "POST",
    signal: readAbort.signal,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "slow_read", arguments: {} },
    }),
  }).catch(() => undefined)
  await readStarted.promise
  readAbort.abort()
  await readFetch
  await Bun.sleep(50)
  assert.equal(readAborted, true)

  const writeAbort = new AbortController()
  const writeFetch = fetch(mcpUrl(server), {
    method: "POST",
    signal: writeAbort.signal,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "slow_write", arguments: {} },
    }),
  }).catch(() => undefined)
  await writeStarted.promise
  writeAbort.abort()
  await writeFetch
  await writeDone.promise
  assert.equal(writeFinished, true)
})

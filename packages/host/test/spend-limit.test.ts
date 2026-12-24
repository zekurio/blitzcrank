import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { Effect, Exit } from "effect"

import { ThreadRunner } from "../src/agent/runner.ts"
import { spendLimitOf } from "../src/agent/spend-limit.ts"
import type { Config } from "../src/config.ts"
import type { Channel, Inbound, Notice, Threads } from "../src/gateway.ts"
import { JobStore } from "../src/jobs.ts"
import { createHostModelRuntime } from "../src/model-runtime.ts"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

test("spendLimitOf tells spent credits and caps from every other error", () => {
  const cases: readonly [string, string | undefined][] = [
    [
      'OpenAI API error (429): {"message":"No credits","type":"insufficient_quota","code":"credit_balance_exhausted"}',
      "credit_balance_exhausted",
    ],
    [
      'OpenAI API error (429): {"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}',
      "insufficient_quota",
    ],
    [
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
      "credit balance is too low",
    ],
    [
      '429 {"type":"error","error":{"type":"rate_limit_error","details":{"error_code":"enforced_spend_limit_reached"}}}',
      "enforced_spend_limit_reached",
    ],
    ['402: {"message":"Insufficient account funds"}', "payment_required"],
    [
      'opencode API error (402): {"message":"Insufficient account funds"}',
      "payment_required",
    ],
    [
      '402: {"message":"Busy","metadata":{"limit_source":"openrouter_in_flight_budget"}}',
      undefined,
    ],
    [
      'OpenAI API error (429): {"message":"Rate limit reached","type":"tokens","code":"rate_limit_exceeded"}',
      undefined,
    ],
    ['500 {"message":"request 402 failed"}', undefined],
  ]
  for (const [error, expected] of cases)
    assert.equal(spendLimitOf(error), expected, error)
})

/** An OpenAI and an MCP endpoint with no tools, answering `replies` in turn. */
function serveStub(replies: (() => Response)[]) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      if (new URL(request.url).pathname !== "/mcp") return replies.shift()!()
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const call = (await request.json()) as {
        id?: number
        method: string
      }
      if (call.id === undefined) return new Response(null, { status: 202 })
      const results: Record<string, unknown> = {
        "server/discover": {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          ttlMs: 0,
          cacheScope: "private",
        },
        "tools/list": {
          resultType: "complete",
          tools: [],
          ttlMs: 0,
          cacheScope: "private",
        },
      }
      const result = results[call.method]
      return Response.json({
        jsonrpc: "2.0",
        id: call.id,
        ...(result === undefined
          ? { error: { code: -32601, message: "Method not found" } }
          : { result }),
      })
    },
  })
  cleanups.push(() => server.stop(true))
  return server.url.origin
}

function refusal(status: number, error: Record<string, string>) {
  return () => Response.json({ error }, { status })
}

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  }
  const events = [
    { type: "response.created", response: { id: "resp_1" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]
  return () =>
    new Response(
      events
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    )
}

test("a run out of credits says so in its thread, fails, and leaves the thread usable", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "blitzcrank-spend-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const previous = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = "sk-test-offline"
  cleanups.push(() => {
    if (previous === undefined) {
      delete process.env.OPENAI_API_KEY
      return
    }
    process.env.OPENAI_API_KEY = previous
  })
  const origin = serveStub([
    refusal(429, {
      message: "PROVIDER TEXT",
      type: "insufficient_quota",
      code: "credit_balance_exhausted",
    }),
    refusal(400, { message: "PROVIDER TEXT", type: "invalid_request_error" }),
    answer("Alles erledigt."),
  ])
  const modelsPath = path.join(dir, "models.json")
  await writeFile(
    modelsPath,
    JSON.stringify({ providers: { openai: { baseUrl: `${origin}/v1` } } }),
  )
  const config: Config = {
    port: 0,
    maxParallelRuns: 1,
    dataDir: dir,
    model: "openai/gpt-6.3-astra:medium",
    helperModel: "",
    gateModel: "",
    modelsPath,
    language: "German",
    webSearch: false,
    mcp: { url: `${origin}/mcp`, token: "test" },
  }
  const seen: (Notice | "retracted")[] = []
  const channel: Channel = {
    brief: "",
    contextEffect: () => Effect.succeed(""),
    showEffect: (marker, notice) =>
      Effect.sync(() => {
        marker.id ??= "status"
        assert.equal(marker.id, "status")
        seen.push(notice)
      }),
    retractEffect: () => Effect.sync(() => void seen.push("retracted")),
  }
  const threads = {
    channel: () => channel,
    sessionsDir: () => dir,
    sessionFile: () => path.join(dir, "thread.sqlite"),
  } satisfies Partial<Threads> as unknown as Threads
  const jobs = await JobStore.open(path.join(dir, "jobs.sqlite"))
  cleanups.push(() => Effect.runPromise(jobs.close()))
  const runner = new ThreadRunner(
    config,
    await createHostModelRuntime(config),
    { judgeEffect: () => Effect.die("no write to review") },
    jobs,
    threads,
  )
  const event: Inbound = {
    thread: { gateway: "test", id: "thread" },
    type: "MESSAGE",
    reply: false,
    title: undefined,
    text: "Film fehlt",
    admin: false,
    source: null,
  }
  const run = async () => {
    seen.length = 0
    const job = await Effect.runPromise(jobs.create({}))
    const exit = await Effect.runPromiseExit(
      jobs.runEffect(job.id, () =>
        runner.runEffect(event, { id: undefined }, job.id),
      ),
    )
    return {
      ok: Exit.isSuccess(exit),
      job: (await Effect.runPromise(jobs.get(job.id)))!,
    }
  }

  const spent = await run()
  assert.equal(spent.ok, false)
  assert.equal(spent.job.status, "failed")
  assert.match(spent.job.error ?? "", /credit_balance_exhausted/)
  assert.equal(seen.length, 2)
  const notice = seen[1]
  assert.ok(notice !== undefined && notice !== "retracted")
  assert.equal(notice.kind, "status")
  assert.match(notice.text, /Guthaben oder Ausgabenlimit/)
  assert.ok(!notice.text.includes("PROVIDER TEXT"))

  const broken = await run()
  assert.equal(broken.ok, false)
  assert.equal(seen.at(-1), "retracted")

  const later = await run()
  assert.equal(later.ok, true)
  const reply = seen.at(-1)
  assert.ok(reply !== undefined && reply !== "retracted")
  assert.equal(reply.kind, "reply")
  assert.equal(reply.text, "Alles erledigt.")
})

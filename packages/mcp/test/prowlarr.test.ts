import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"

import { Effect } from "effect"

import { loadConfig } from "../src/config.ts"
import { buildProwlarrTools } from "../src/services/prowlarr/index.ts"
import {
  MAX_MESSAGE_CHARS,
  redactLogText,
} from "../src/services/prowlarr/logs.ts"

const INDEXER_KEY = "0123456789abcdef0123456789abcdef"
const UUID_KEY = "550e8400-e29b-41d4-a716-446655440000"
const servers: Bun.Server<undefined>[] = []

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop(true)
})

const INDEXERS = [
  {
    id: 1,
    name: "NZBgeek",
    enable: true,
    protocol: "usenet",
    privacy: "private",
    priority: 25,
    supportsSearch: true,
    supportsRss: true,
    indexerUrls: ["https://api.nzbgeek.info"],
    fields: [
      { name: "baseUrl", value: "https://api.nzbgeek.info" },
      { name: "apiKey", value: INDEXER_KEY, privacy: "apiKey" },
    ],
  },
  {
    id: 2,
    name: "SceneNZBs",
    enable: true,
    protocol: "usenet",
    privacy: "private",
    priority: 10,
    supportsSearch: true,
    supportsRss: true,
    indexerUrls: ["https://scenenzbs.com"],
    fields: [{ name: "cookie", value: "session=hunter2" }],
  },
]

/** A Prowlarr under a URL base, with the requests it got. */
function startProwlarr(answers: Record<string, unknown> = {}) {
  const requests: URL[] = []
  const known: Record<string, unknown> = {
    "/prowlarr/api/v1/indexer": INDEXERS,
    "/prowlarr/api/v1/indexerstatus": [
      {
        id: 7,
        indexerId: 1,
        disabledTill: "2026-12-23T18:00:00Z",
        initialFailure: "2026-12-22T09:00:00Z",
        mostRecentFailure: "2026-12-23T12:00:00Z",
      },
    ],
    "/prowlarr/api/v1/health": [],
    ...answers,
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(url)
      if (request.headers.get("x-api-key") !== "prowlarr-key")
        return new Response("unauthorized", { status: 401 })
      return url.pathname in known
        ? Response.json(known[url.pathname])
        : new Response("not found", { status: 404 })
    },
  })
  servers.push(server)
  const tools = buildProwlarrTools({
    url: `http://127.0.0.1:${server.port}/prowlarr`,
    apiKey: "prowlarr-key",
  })
  return {
    requests,
    tools,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.find((entry) => entry.name === name)
      assert.ok(tool, `no tool ${name}`)
      const result = await Effect.runPromise(
        tool.execute(args, new AbortController().signal),
      )
      const block = result.content[0]
      assert.ok(block?.type === "text")
      return { text: block.text, value: JSON.parse(block.text) }
    },
  }
}

test("every Prowlarr tool is a read and eventType exposes a JSON Schema enum", () => {
  const { tools } = startProwlarr()
  assert.deepEqual(tools.map((tool) => tool.name).toSorted(), [
    "prowlarr_history",
    "prowlarr_indexers",
    "prowlarr_logs",
    "prowlarr_stats",
  ])
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint === true))
  const history = tools.find((tool) => tool.name === "prowlarr_history")!
  const properties = history.inputSchema.properties as Record<
    string,
    { enum?: unknown }
  >
  assert.deepEqual(properties.eventType?.enum, [
    "releaseGrabbed",
    "indexerQuery",
    "indexerRss",
    "indexerAuth",
  ])
})

test("Prowlarr needs both of its settings", () => {
  const env = { BLITZCRANK_MCP_TOKEN: "t", BLITZCRANK_MEDIA_ROOTS: "/media" }
  const url = "http://127.0.0.1:9696/prowlarr/"
  assert.equal(loadConfig({ ...env, PROWLARR_URL: url }).prowlarr, undefined)
  assert.deepEqual(
    loadConfig({ ...env, PROWLARR_URL: url, PROWLARR_API_KEY: "k" }).prowlarr,
    { url: "http://127.0.0.1:9696/prowlarr", apiKey: "k" },
  )
})

test("prowlarr_indexers includes redacted health checks and leaves settings out", async () => {
  const { text, value } = await startProwlarr({
    "/prowlarr/api/v1/health": [
      {
        source: "IndexerStatusCheck",
        type: "warning",
        message: `Indexers unavailable: NZBgeek (https://api.nzbgeek.info?apikey=${INDEXER_KEY})`,
        wikiUrl: "https://wiki.servarr.com/prowlarr/system",
      },
    ],
  }).call("prowlarr_indexers")
  assert.equal(value.items[0].heldBack, true)
  assert.equal(value.items[0].disabledTill, "2026-12-23T18:00:00Z")
  assert.equal(value.items[0].privacy, undefined)
  assert.equal(value.items[1].heldBack, false)
  assert.deepEqual(value.health, [
    {
      source: "IndexerStatusCheck",
      type: "warning",
      message: "Indexers unavailable: NZBgeek (api.nzbgeek.info)",
    },
  ])
  assert.ok(!text.includes(INDEXER_KEY))
  assert.ok(!text.includes("hunter2"))
  assert.ok(!text.includes("fields"))
  assert.ok(!text.includes("wikiUrl"))
})

test("prowlarr_history pages with next, defaults to 25, and drops noisy fields", async () => {
  const record = (query: string) => ({
    indexerId: 1,
    eventType: "indexerQuery",
    successful: false,
    date: "2026-12-23T12:00:00Z",
    data: {
      query,
      queryType: "tvsearch",
      queryResults: "0",
      source: "Sonarr",
      tvdbId: "81189",
      elapsedTime: "412",
      cached: "0",
      host: "192.168.1.20",
      url: `https://api.nzbgeek.info/api?t=tvsearch&apikey=${INDEXER_KEY}`,
    },
  })
  const prowlarr = startProwlarr({
    "/prowlarr/api/v1/history": {
      totalRecords: 5,
      records: [record("Crystal Lake"), record("Severance")],
    },
  })
  const first = await prowlarr.call("prowlarr_history", {
    indexerId: 1,
    eventType: "indexerQuery",
    failedOnly: true,
    pageSize: 2,
  })
  const query = prowlarr.requests.find((url) =>
    url.pathname.endsWith("/history"),
  )!.searchParams
  assert.equal(query.get("pageSize"), "2")
  assert.equal(query.get("eventType"), "2")
  assert.equal(query.get("successful"), "false")
  assert.equal(query.get("indexerIds"), "1")
  assert.equal(first.value.total, 5)
  assert.deepEqual(first.value.next, { page: 2, pageSize: 2 })
  assert.equal(first.value.items[0].indexer, "NZBgeek")
  assert.equal(first.value.items[0].query, "Crystal Lake")
  assert.equal(first.value.items[0].tvdbId, "81189")
  assert.equal(first.value.items[0].cached, undefined)
  assert.equal(first.value.items[0].elapsedTime, undefined)
  assert.equal(first.value.items[0].queryType, undefined)
  assert.ok(!first.text.includes(INDEXER_KEY))
  assert.ok(!first.text.includes("192.168.1.20"))

  const page2 = await prowlarr.call("prowlarr_history", {
    page: 2,
    pageSize: 2,
  })
  assert.equal(page2.value.total, 5)
  assert.deepEqual(page2.value.next, { page: 3, pageSize: 2 })

  const defaultCall = await prowlarr.call("prowlarr_history")
  const defaultQuery = prowlarr.requests.findLast((url) =>
    url.pathname.endsWith("/history"),
  )!.searchParams
  assert.equal(defaultQuery.get("pageSize"), "25")
  assert.equal(defaultCall.value.pageSize, 25)
  assert.equal(defaultCall.value.next, undefined)

  await assert.rejects(
    prowlarr.call("prowlarr_history", { pageSize: 2, pageOffset: 2 }),
    /below pageSize 2/,
  )
})

test("prowlarr_logs filters to indexers, collapses repeats, and respects limit", async () => {
  const entry = (time: string, message: string) => ({
    time,
    level: "warn",
    message,
    exception: `at something with ${INDEXER_KEY}`,
  })
  const prowlarr = startProwlarr({
    "/prowlarr/api/v1/log": {
      totalRecords: 5,
      records: [
        entry(
          "2026-12-23T12:15:00Z",
          `Invalid Credentials for NZBgeek [https://api.nzbgeek.info/api?apikey=${INDEXER_KEY}]: Wrong API key`,
        ),
        entry(
          "2026-12-23T12:00:00Z",
          `Invalid Credentials for NZBgeek [https://api.nzbgeek.info/api?apikey=${INDEXER_KEY}]: Wrong API key`,
        ),
        entry(
          "2026-12-23T11:45:00Z",
          `Unable to connect to indexer, possibly due to a timeout. [https://scenenzbs.com/api/${INDEXER_KEY}]`,
        ),
        entry(
          "2026-12-23T11:30:00Z",
          "Auth-Failure ip 192.168.1.20 username 'someone'",
        ),
        entry("2026-12-23T11:15:00Z", "NZBgeekish is not a configured indexer"),
      ],
    },
  })
  const all = await prowlarr.call("prowlarr_logs")
  assert.equal(all.value.scanned, 5)
  assert.equal(all.value.oldestScanned, "2026-12-23T11:15:00Z")
  assert.equal(all.value.total, 2)
  assert.deepEqual(all.value.items[0], {
    time: "2026-12-23T12:15:00Z",
    firstTime: "2026-12-23T12:00:00Z",
    count: 2,
    level: "warn",
    indexers: ["NZBgeek"],
    message:
      "Invalid Credentials for NZBgeek [api.nzbgeek.info]: Wrong API key",
  })
  assert.equal(all.value.items[1].count, undefined)
  assert.deepEqual(all.value.items[1].indexers, ["SceneNZBs"])
  assert.ok(!all.text.includes(INDEXER_KEY))
  assert.ok(!all.text.includes("someone"))

  const limited = await prowlarr.call("prowlarr_logs", { limit: 1 })
  assert.equal(limited.value.total, 2)
  assert.equal(limited.value.listed, 1)
  assert.equal(limited.value.truncated, true)

  const one = await prowlarr.call("prowlarr_logs", { indexerId: 2 })
  assert.equal(one.value.total, 1)
  await assert.rejects(
    prowlarr.call("prowlarr_logs", { indexerId: 9 }),
    /prowlarr has no indexer 9/,
  )
})

test("log text strips keys, headers, UUIDs, emails, and IPs and bounds length", () => {
  assert.equal(
    redactLogText(`retry with apikey=${INDEXER_KEY}&t=search`),
    "retry with apikey=[removed]&t=search",
  )
  assert.equal(
    redactLogText(`{"passkey":"abc123","code":100}`),
    `{"passkey":"[removed]","code":100}`,
  )
  assert.equal(
    redactLogText("X-Api-Key: shortsecret failed"),
    "X-Api-Key: [removed] failed",
  )
  assert.equal(
    redactLogText("Authorization: Bearer tok_12345 denied"),
    "Authorization: Bearer [removed] denied",
  )
  assert.equal(
    redactLogText("Cookie: sid=abc; theme=dark"),
    "Cookie: [removed]",
  )
  assert.equal(
    redactLogText(`key ${UUID_KEY} and ${INDEXER_KEY} refused`),
    "key [removed] and [removed] refused",
  )
  assert.equal(
    redactLogText(
      "connect 192.168.1.20 or [2001:db8::1] via https://user:pw@host.example/path?x=1 for me@example.com",
    ),
    "connect [ip] or [ip] via host.example for [email]",
  )
  assert.equal(
    redactLogText("Request Limit reached for NZBgeek. Disabled for 01:00:00"),
    "Request Limit reached for NZBgeek. Disabled for 01:00:00",
  )
  assert.equal(redactLogText("a".repeat(500)).length, MAX_MESSAGE_CHARS)
})

test("prowlarr_stats validates indexerId and omits zero optional counters", async () => {
  const prowlarr = startProwlarr({
    "/prowlarr/api/v1/indexerstats": {
      indexers: [
        {
          indexerId: 1,
          indexerName: "NZBgeek",
          numberOfQueries: 40,
          numberOfFailedQueries: 38,
          numberOfRssQueries: 10,
          numberOfFailedRssQueries: 0,
          numberOfGrabs: 0,
          numberOfFailedGrabs: 0,
          numberOfAuthQueries: 0,
          numberOfFailedAuthQueries: 0,
          averageResponseTime: 250,
          averageGrabResponseTime: 0,
        },
      ],
      hosts: [{ host: "192.168.1.20", numberOfQueries: 40 }],
    },
  })
  const stats = await prowlarr.call("prowlarr_stats", { days: 1 })
  assert.deepEqual(stats.value.items[0], {
    indexerId: 1,
    indexerName: "NZBgeek",
    numberOfQueries: 40,
    numberOfFailedQueries: 38,
    averageResponseTime: 250,
    numberOfRssQueries: 10,
  })
  assert.ok(!stats.text.includes("192.168.1.20"))

  const single = await prowlarr.call("prowlarr_stats", { indexerId: 1 })
  assert.equal(single.value.items.length, 1)

  await assert.rejects(
    prowlarr.call("prowlarr_stats", { indexerId: 9 }),
    /prowlarr has no indexer 9/,
  )
})

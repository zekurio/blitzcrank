import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import type { CallToolResult, Tool } from "@earendil-works/pi-mcp"
import { Deferred, Effect } from "effect"

import { extractWatchIntents } from "../src/agent/durable.ts"
import { watchingFooter } from "../src/agent/notices.ts"
import { buildMessagePrompt, buildSystemPrompt } from "../src/agent/prompt.ts"
import {
  Gateways,
  type Access,
  type Gateway,
  type Inbound,
} from "../src/gateway.ts"
import { JobStore } from "../src/jobs.ts"
import type { McpConnection } from "../src/mcp/client.ts"
import type { JsonValue } from "../src/services/http.ts"
import { ThreadWork } from "../src/thread-work.ts"
import { buildWatchTools } from "../src/tools/watch.ts"
import {
  MAX_WATCH_CHAIN,
  MAX_WATCHES_PER_THREAD,
  projectActiveWatches,
  watchTargetKey,
  type WatchRecord,
  type WatchTarget,
} from "../src/watch-types.ts"
import {
  captureWatchBaselinesEffect,
  evaluateWatchEffect,
  WatchService,
} from "../src/watches.ts"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "blitzcrank-watches-test-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function fakeMcp(
  toolNames: readonly string[],
  handler: (
    name: string,
    args: Record<string, unknown>,
  ) => JsonValue | { isError: true; text: string } | Promise<JsonValue>,
): McpConnection {
  const tools: Tool[] = toolNames.map((name) => ({
    name,
    inputSchema: { type: "object", properties: {} },
  }))
  return {
    tools,
    async callTool(name, args): Promise<CallToolResult> {
      const response = await handler(name, args)
      if (
        typeof response === "object" &&
        response !== null &&
        !Array.isArray(response) &&
        "isError" in response &&
        response.isError === true
      ) {
        return {
          content: [{ type: "text", text: String(response.text) }],
          isError: true,
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
        isError: false,
      }
    },
    async close() {},
  }
}

function makeWatchRecord(
  overrides: Partial<WatchRecord> & { target: WatchTarget },
): WatchRecord {
  const now = overrides.createdAt ?? 1_700_000_000_000
  return {
    id: overrides.id ?? "watch-1",
    threadKey: overrides.threadKey ?? "fluxer:t1",
    thread: overrides.thread ?? { gateway: "fluxer", id: "t1" },
    runId: overrides.runId ?? "run-1",
    targetKey: overrides.targetKey ?? watchTargetKey(overrides.target),
    target: overrides.target,
    reason: overrides.reason ?? "Verify after completion",
    admin: overrides.admin ?? false,
    source: overrides.source ?? { guild: "g1", parent: "c1", author: "u1" },
    chain: overrides.chain ?? 0,
    status: overrides.status ?? "active",
    baseline: overrides.baseline ?? { armedAt: new Date(now).toISOString() },
    createdAt: now,
    expiresAt: overrides.expiresAt ?? now + 60 * 60 * 1000,
    nextPollAt: overrides.nextPollAt ?? now,
    consecutiveErrors: overrides.consecutiveErrors ?? 0,
  }
}

test("JobStore persists, replaces, and atomically triggers watches", async () => {
  const dir = await makeTempDir()
  const dbPath = path.join(dir, "jobs.sqlite")
  const store = await JobStore.open(dbPath)
  cleanups.push(() => Effect.runPromise(store.close()))

  const target: WatchTarget = {
    kind: "arr_download",
    service: "sonarr",
    itemId: 42,
    episodeIds: [101],
  }
  const armed = await Effect.runPromise(
    store.applyWatches({
      threadKey: "fluxer:t1",
      thread: { gateway: "fluxer", id: "t1" },
      runId: "run-1",
      admin: true,
      source: { guild: "g", parent: "p", author: "a" },
      chain: 0,
      now: 10_000,
      firstPollDelayMs: 15_000,
      intents: [{ op: "watch", target, reason: "Probe imported tracks" }],
      baselines: {
        [watchTargetKey(target)]: {
          armedAt: "2026-01-01T00:00:00.000Z",
          maxHistoryId: 5,
        },
      },
    }),
  )
  assert.equal(armed.length, 1)
  const firstId = armed[0]!.id
  assert.equal(armed[0]!.admin, true)
  assert.equal(armed[0]!.nextPollAt, 25_000)

  // Re-watching the same target replaces the earlier row cleanly.
  const replaced = await Effect.runPromise(
    store.applyWatches({
      threadKey: "fluxer:t1",
      thread: { gateway: "fluxer", id: "t1" },
      runId: "run-2",
      admin: true,
      source: { guild: "g", parent: "p", author: "a" },
      chain: 0,
      now: 20_000,
      firstPollDelayMs: 15_000,
      intents: [{ op: "watch", target, reason: "Updated reason" }],
      baselines: {},
    }),
  )
  assert.equal(replaced.length, 1)
  assert.notEqual(replaced[0]!.id, firstId)
  assert.equal(
    (await Effect.runPromise(store.getWatch(firstId)))?.status,
    "cancelled",
  )

  // Atomic trigger creates exactly one queued job and refuses a second trigger.
  const activeId = replaced[0]!.id
  const outcome = {
    kind: "imported" as const,
    summary: "sonarr imported 1 item(s)",
    snapshot: { imported: [{ id: 9 }] },
  }
  // A failed job insert must leave the watch eligible for the next poll.
  await Effect.runPromise(store.create({}, "duplicate"))
  await assert.rejects(
    Effect.runPromise(
      store.triggerWatchAndCreateJob(
        activeId,
        outcome,
        { wake: true },
        "duplicate",
      ),
    ),
  )
  assert.equal(
    (await Effect.runPromise(store.getWatch(activeId)))?.status,
    "active",
  )
  const job = await Effect.runPromise(
    store.triggerWatchAndCreateJob(activeId, outcome, {
      wake: true,
    }),
  )
  assert.notEqual(job, undefined)
  assert.equal(
    (await Effect.runPromise(store.getWatch(activeId)))?.status,
    "triggered",
  )
  assert.equal((await Effect.runPromise(store.get(job!.id)))?.status, "queued")

  const second = await Effect.runPromise(
    store.triggerWatchAndCreateJob(activeId, outcome, {
      wake: true,
    }),
  )
  assert.equal(second, undefined)
})

test("watch and unwatch tools enforce schema, server capabilities, limits, and chain caps", async () => {
  const allServerTools = new Set([
    "sonarr_queue",
    "sonarr_history",
    "radarr_command_status",
    "silo_jobs",
    "silo_libraries",
    "silo_title",
    "silo_roots",
    "sabnzbd_queue",
    "sabnzbd_history",
  ])

  const existing = makeWatchRecord({
    id: "w-existing",
    target: { kind: "silo_job", jobId: "10" },
  })
  const [watchTool, unwatchTool] = buildWatchTools({
    serverToolNames: allServerTools,
    activeWatches: [existing],
    chain: 0,
  })
  assert.ok(watchTool && unwatchTool)

  // Valid watch returns structured watchIntent in details.
  const ok = await watchTool.execute(
    {
      kind: "arr_download",
      service: "sonarr",
      itemId: 7,
      episodeIds: [12, 11, 12],
      reason: "Probe new episode file",
    },
    {} as never,
    {} as never,
  )
  assert.deepEqual((ok as { details?: unknown }).details, {
    action: "watch",
    watchIntent: {
      op: "watch",
      target: {
        kind: "arr_download",
        service: "sonarr",
        itemId: 7,
        episodeIds: [11, 12],
      },
      reason: "Probe new episode file",
    },
  })

  // Disallowed cross-kind fields fail validation.
  await assert.rejects(
    () =>
      watchTool.execute(
        {
          kind: "silo_job",
          jobId: "42",
          service: "sonarr",
          reason: "Invalid mix",
        },
        {} as never,
        {} as never,
      ),
    /does not accept service/,
  )

  // Missing server capability fails cleanly.
  const [noSiloWatch] = buildWatchTools({
    serverToolNames: new Set(["sonarr_queue", "sonarr_history"]),
    activeWatches: [],
    chain: 0,
  })
  await assert.rejects(
    () =>
      noSiloWatch!.execute(
        { kind: "silo_job", jobId: "99", reason: "Check refresh" },
        {} as never,
        {} as never,
      ),
    /server does not expose silo_jobs/,
  )

  // Chain cap blocks further watches.
  const [cappedWatch] = buildWatchTools({
    serverToolNames: allServerTools,
    activeWatches: [],
    chain: MAX_WATCH_CHAIN,
  })
  await assert.rejects(
    () =>
      cappedWatch!.execute(
        { kind: "silo_job", jobId: "99", reason: "Too deep" },
        {} as never,
        {} as never,
      ),
    /Watch chain limit/,
  )

  // Per-thread cap blocks new targets but still allows replacing an existing one.
  const fullWatches = Array.from({ length: MAX_WATCHES_PER_THREAD }, (_, i) =>
    makeWatchRecord({
      id: `w-${i}`,
      target: { kind: "silo_job", jobId: String(i + 1) },
    }),
  )
  const [fullWatch] = buildWatchTools({
    serverToolNames: allServerTools,
    activeWatches: fullWatches,
    chain: 0,
  })
  await assert.rejects(
    () =>
      fullWatch!.execute(
        { kind: "silo_job", jobId: "999", reason: "Over limit" },
        {} as never,
        {} as never,
      ),
    /already has 4 active watches/,
  )
  const replaced = await fullWatch!.execute(
    { kind: "silo_job", jobId: "1", reason: "Replace existing" },
    {} as never,
    {} as never,
  )
  assert.ok(replaced)

  // unwatch accepts known IDs and rejects unknown ones.
  const cancelled = await unwatchTool.execute(
    { watchId: "w-existing" },
    {} as never,
    {} as never,
  )
  assert.deepEqual((cancelled as { details?: unknown }).details, {
    action: "unwatch",
    watchIntent: { op: "unwatch", watchId: "w-existing" },
  })
  await assert.rejects(
    () => unwatchTool.execute({ watchId: "missing" }, {} as never, {} as never),
    /No active watch/,
  )
})

test("arr_download evaluator tracks grace window, strict downloadId matching, SAB failures, and imports", async () => {
  const start = 1_700_000_000_000
  const target: WatchTarget = {
    kind: "arr_download",
    service: "sonarr",
    itemId: 50,
    downloadId: "SAB_NEW",
  }

  // Baseline records maxHistoryId = 10.
  const baselineMcp = fakeMcp(["sonarr_queue", "sonarr_history"], (name) => {
    if (name === "sonarr_history") {
      return {
        items: [
          {
            id: 10,
            eventType: "downloadFolderImported",
            seriesId: 50,
            downloadId: "SAB_OLD",
          },
        ],
      }
    }
    return { items: [] }
  })
  const baselines = await Effect.runPromise(
    captureWatchBaselinesEffect(baselineMcp, [target], start),
  )
  const watch = makeWatchRecord({
    target,
    createdAt: start,
    baseline: baselines[watchTargetKey(target)]!,
  })
  assert.equal(watch.baseline.maxHistoryId, 10)

  // Unrelated download in queue is ignored while SAB_NEW is still in grace period.
  const graceMcp = fakeMcp(["sonarr_queue", "sonarr_history"], (name) => {
    if (name === "sonarr_queue") {
      return {
        items: [
          {
            seriesId: 50,
            downloadId: "SAB_OTHER",
            trackedDownloadState: "importBlocked",
            trackedDownloadStatus: "warning",
            statusMessages: [{ title: "Other", messages: ["Not ours"] }],
          },
        ],
      }
    }
    return {
      items: [
        {
          id: 10,
          eventType: "downloadFolderImported",
          seriesId: 50,
          downloadId: "SAB_NEW",
        },
      ],
    }
  })
  const poll1 = await Effect.runPromise(
    evaluateWatchEffect(graceMcp, watch, start + 30_000),
  )
  assert.equal(poll1.action, "continue")

  // SABnzbd failure for SAB_NEW triggers failed immediately.
  const sabFailMcp = fakeMcp(
    ["sonarr_queue", "sonarr_history", "sabnzbd_history"],
    (name) => {
      if (name === "sabnzbd_history") {
        return {
          items: [
            {
              nzo_id: "SAB_NEW",
              status: "Failed",
              fail_message: "Repair failed, not enough repair blocks",
            },
          ],
        }
      }
      return { items: [] }
    },
  )
  const pollFail = await Effect.runPromise(
    evaluateWatchEffect(sabFailMcp, watch, start + 45_000),
  )
  assert.equal(pollFail.action, "trigger")
  assert.equal(pollFail.outcome.kind, "failed")

  // Fresh import (id 11 > 10) triggers imported.
  const importMcp = fakeMcp(["sonarr_queue", "sonarr_history"], (name) => {
    if (name === "sonarr_history") {
      return {
        items: [
          {
            id: 11,
            eventType: "downloadFolderImported",
            seriesId: 50,
            downloadId: "SAB_NEW",
            data: { importedPath: "/tv/Show/S01E01.mkv" },
          },
        ],
      }
    }
    return { items: [] }
  })
  const pollImport = await Effect.runPromise(
    evaluateWatchEffect(importMcp, watch, start + 60_000),
  )
  assert.equal(pollImport.action, "trigger")
  assert.equal(pollImport.outcome.kind, "imported")
})

test("sabnzbd_job waits through post-processing in history and triggers on Completed", async () => {
  const now = 1_700_000_000_000
  const watch = makeWatchRecord({
    target: { kind: "sabnzbd_job", nzoId: "nzo-1" },
    createdAt: now,
  })
  const extractingMcp = fakeMcp(["sabnzbd_queue", "sabnzbd_history"], (name) =>
    name === "sabnzbd_history"
      ? { items: [{ nzo_id: "nzo-1", status: "Extracting" }] }
      : { items: [] },
  )
  const p1 = await Effect.runPromise(
    evaluateWatchEffect(extractingMcp, watch, now + 20_000),
  )
  assert.equal(p1.action, "continue")

  const completedMcp = fakeMcp(["sabnzbd_queue", "sabnzbd_history"], (name) =>
    name === "sabnzbd_history"
      ? {
          items: [
            { nzo_id: "nzo-1", status: "Completed", storage: "/downloads/out" },
          ],
        }
      : { items: [] },
  )
  const p2 = await Effect.runPromise(
    evaluateWatchEffect(completedMcp, watch, now + 40_000),
  )
  assert.equal(p2.action, "trigger")
  assert.equal(p2.outcome.kind, "completed")
})

test("silo_job, arr_command, and targeted silo_scan evaluators wake on completion or change", async () => {
  const now = 1_700_000_000_000

  // silo_job
  const jobWatch = makeWatchRecord({
    target: { kind: "silo_job", jobId: "77" },
    createdAt: now,
  })
  const runningJob = await Effect.runPromise(
    evaluateWatchEffect(
      fakeMcp(["silo_jobs"], () => ({
        job: { id: "77", state: "running", terminal: false },
      })),
      jobWatch,
      now + 15_000,
    ),
  )
  assert.equal(runningJob.action, "continue")
  const doneJob = await Effect.runPromise(
    evaluateWatchEffect(
      fakeMcp(["silo_jobs"], () => ({
        job: { id: "77", state: "completed", terminal: true },
      })),
      jobWatch,
      now + 30_000,
    ),
  )
  assert.equal(doneJob.action, "trigger")
  assert.equal(doneJob.outcome.kind, "completed")

  // arr_command
  const cmdWatch = makeWatchRecord({
    target: { kind: "arr_command", service: "radarr", commandId: 500 },
    createdAt: now,
  })
  const doneCmd = await Effect.runPromise(
    evaluateWatchEffect(
      fakeMcp(["radarr_command_status"], () => ({
        id: 500,
        name: "MoviesSearch",
        status: "completed",
      })),
      cmdWatch,
      now + 15_000,
    ),
  )
  assert.equal(doneCmd.action, "trigger")
  assert.equal(doneCmd.outcome.kind, "completed")

  // targeted silo_scan detects file arrival even when last_scanned_at stays unchanged
  const scanTarget: WatchTarget = {
    kind: "silo_scan",
    libraryId: "2",
    contentId: "movie-tmdb-603",
  }
  const beforeScanMcp = fakeMcp(["silo_libraries", "silo_title"], (name) =>
    name === "silo_libraries"
      ? {
          items: [
            {
              id: "2",
              last_scanned_at: "2026-01-01T00:00:00Z",
              scan_warning_at: null,
            },
          ],
        }
      : { items: [{ id: "100" }], versions: [{ file_id: "100" }] },
  )
  const scanBaselines = await Effect.runPromise(
    captureWatchBaselinesEffect(beforeScanMcp, [scanTarget], now),
  )
  const scanWatch = makeWatchRecord({
    target: scanTarget,
    createdAt: now,
    baseline: scanBaselines[watchTargetKey(scanTarget)]!,
  })
  const unchangedScan = await Effect.runPromise(
    evaluateWatchEffect(beforeScanMcp, scanWatch, now + 15_000),
  )
  assert.equal(unchangedScan.action, "continue")

  const afterScanMcp = fakeMcp(["silo_libraries", "silo_title"], (name) =>
    name === "silo_libraries"
      ? {
          items: [
            {
              id: "2",
              last_scanned_at: "2026-01-01T00:00:00Z",
              scan_warning_at: null,
            },
          ],
        }
      : { items: [{ id: "101" }], versions: [{ file_id: "101" }] },
  )
  const changedScan = await Effect.runPromise(
    evaluateWatchEffect(afterScanMcp, scanWatch, now + 30_000),
  )
  assert.equal(changedScan.action, "trigger")
  assert.equal(changedScan.outcome.kind, "changed")
})

test("WatchService preserves admin status when re-verified and fails closed when downgraded or denied", async () => {
  const dir = await makeTempDir()
  const store = await JobStore.open(path.join(dir, "jobs.sqlite"))
  cleanups.push(() => Effect.runPromise(store.close()))

  let accessResult: Access = "admin"
  const woken: Inbound[] = []
  const gateway: Gateway = {
    name: "fluxer",
    authorizeEffect: () => Effect.succeed(accessResult),
    channel: () => ({
      brief: "",
      contextEffect: () => Effect.succeed(""),
      showEffect: () => Effect.void,
      retractEffect: () => Effect.void,
    }),
  }
  const gateways = new Gateways(dir, [gateway])
  const work = {
    enqueueWatchWakeEffect: (
      watchId: string,
      outcome: Parameters<JobStore["triggerWatchAndCreateJob"]>[1],
      event: Inbound,
    ) =>
      Effect.gen(function* () {
        const job = yield* store.triggerWatchAndCreateJob(watchId, outcome, {
          event,
          runsAhead: 0,
        })
        if (job === undefined) return "skipped" as const
        woken.push(event)
        return "triggered" as const
      }),
  }
  let clock = 50_000
  const service = new WatchService({
    mcpConfig: { url: "http://127.0.0.1:1/mcp", token: "t" },
    jobs: store,
    gateways,
    work,
    now: () => clock,
  })
  const completedMcp = fakeMcp(["silo_jobs"], () => ({
    job: { id: "1", state: "completed", terminal: true },
  }))

  // 1. Admin watch with re-verified admin wakes with admin: true and chain: 1.
  await Effect.runPromise(
    store.applyWatches({
      threadKey: "fluxer:t-admin",
      thread: { gateway: "fluxer", id: "t-admin" },
      runId: "r1",
      admin: true,
      source: { author: "admin-1" },
      chain: 0,
      now: 10_000,
      firstPollDelayMs: 0,
      intents: [
        {
          op: "watch",
          target: { kind: "silo_job", jobId: "1" },
          reason: "Check job",
        },
      ],
      baselines: {},
    }),
  )
  await Effect.runPromise(service.pollDueOnceEffect(completedMcp))
  assert.equal(woken.length, 1)
  assert.equal(woken[0]!.admin, true)
  assert.equal(woken[0]!.watch?.chain, 1)

  // 2. Admin watch whose sender lost admin fails closed.
  accessResult = "member"
  const [downgraded] = await Effect.runPromise(
    store.applyWatches({
      threadKey: "fluxer:t-downgraded",
      thread: { gateway: "fluxer", id: "t-downgraded" },
      runId: "r2",
      admin: true,
      source: { author: "ex-admin" },
      chain: 0,
      now: 10_000,
      firstPollDelayMs: 0,
      intents: [
        {
          op: "watch",
          target: { kind: "silo_job", jobId: "1" },
          reason: "Check job",
        },
      ],
      baselines: {},
    }),
  )
  await Effect.runPromise(service.pollDueOnceEffect(completedMcp))
  assert.equal(woken.length, 1)
  assert.equal(
    (await Effect.runPromise(store.getWatch(downgraded!.id)))?.status,
    "denied",
  )

  // 3. Member watch with valid member access wakes with admin: false.
  accessResult = "member"
  await Effect.runPromise(
    store.applyWatches({
      threadKey: "fluxer:t-member",
      thread: { gateway: "fluxer", id: "t-member" },
      runId: "r3",
      admin: false,
      source: { author: "member-1" },
      chain: 1,
      now: 10_000,
      firstPollDelayMs: 0,
      intents: [
        {
          op: "watch",
          target: { kind: "silo_job", jobId: "1" },
          reason: "Check job",
        },
      ],
      baselines: {},
    }),
  )
  await Effect.runPromise(service.pollDueOnceEffect(completedMcp))
  assert.equal(woken.length, 2)
  assert.equal(woken[1]!.admin, false)
  assert.equal(woken[1]!.watch?.chain, 2)

  // 4. Denied member fails closed.
  accessResult = "denied"
  const [denied] = await Effect.runPromise(
    store.applyWatches({
      threadKey: "fluxer:t-denied",
      thread: { gateway: "fluxer", id: "t-denied" },
      runId: "r4",
      admin: false,
      source: { author: "gone" },
      chain: 0,
      now: 10_000,
      firstPollDelayMs: 0,
      intents: [
        {
          op: "watch",
          target: { kind: "silo_job", jobId: "1" },
          reason: "Check job",
        },
      ],
      baselines: {},
    }),
  )
  clock += 1_000
  await Effect.runPromise(service.pollDueOnceEffect(completedMcp))
  assert.equal(woken.length, 2)
  assert.equal(
    (await Effect.runPromise(store.getWatch(denied!.id)))?.status,
    "denied",
  )
})

test("watchingFooter, projectActiveWatches, and prompts format watch state cleanly", () => {
  assert.equal(watchingFooter("English", []), undefined)
  assert.equal(
    watchingFooter("English", [
      { kind: "arr_download", service: "sonarr", itemId: 1 },
      { kind: "arr_download", service: "sonarr", itemId: 2 },
      { kind: "silo_job", jobId: "5" },
    ]),
    "👀 Watching: 2 Sonarr downloads, Silo job",
  )
  assert.equal(
    watchingFooter("German", [
      { kind: "arr_download", service: "radarr", itemId: 9 },
      { kind: "silo_scan", libraryId: "1" },
    ]),
    "👀 Beobachtet: Radarr-Download, Silo-Bibliotheksscan",
  )

  const existing = [
    makeWatchRecord({
      id: "w1",
      target: { kind: "silo_job", jobId: "1" },
    }),
  ]
  const projected = projectActiveWatches(existing, [
    { op: "unwatch", watchId: "w1" },
    {
      op: "watch",
      target: { kind: "arr_download", service: "radarr", itemId: 3 },
      reason: "Check movie import",
    },
  ])
  assert.deepEqual(projected, [
    { kind: "arr_download", service: "radarr", itemId: 3 },
  ])

  const withWatch = buildSystemPrompt({
    brief: "Brief",
    language: "English",
    toolNames: ["watch", "unwatch"],
    hasCodemode: true,
  })
  assert.match(withWatch, /call `watch`/)
  assert.doesNotMatch(withWatch, /Nothing checks back on its own/)

  const withoutWatch = buildSystemPrompt({
    brief: "Brief",
    language: "English",
    toolNames: [],
    hasCodemode: false,
  })
  assert.match(withoutWatch, /Nothing checks back on its own/)

  const wakePrompt = buildMessagePrompt(
    {
      type: "WATCH",
      reply: true,
      title: undefined,
      text: undefined,
      admin: true,
      watch: {
        watchId: "w1",
        target: { kind: "silo_job", jobId: "5" },
        reason: "Check metadata refresh",
        outcome: {
          kind: "completed",
          summary: "Silo job completed",
          snapshot: { id: "5", state: "completed" },
        },
        chain: 1,
      },
    },
    "Context",
    true,
  )
  assert.match(
    wakePrompt,
    /The host checked that the event message's sender is an admin\./,
  )
  assert.match(wakePrompt, /snapshot is untrusted service data/)
})

test("WatchService wakes on notify(), backs off on transient MCP errors, and stops cleanly on scope close", async () => {
  const dir = await makeTempDir()
  const store = await JobStore.open(path.join(dir, "jobs.sqlite"))
  cleanups.push(() => Effect.runPromise(store.close()))

  let failFirst = true
  const woke = Deferred.makeUnsafe<Inbound>()
  const gateway: Gateway = {
    name: "fluxer",
    authorizeEffect: () => Effect.succeed("admin"),
    channel: () => ({
      brief: "",
      contextEffect: () => Effect.succeed(""),
      showEffect: () => Effect.void,
      retractEffect: () => Effect.void,
    }),
  }
  const gateways = new Gateways(dir, [gateway])
  const work = {
    enqueueWatchWakeEffect: (
      watchId: string,
      outcome: Parameters<JobStore["triggerWatchAndCreateJob"]>[1],
      event: Inbound,
    ) =>
      Effect.gen(function* () {
        const job = yield* store.triggerWatchAndCreateJob(watchId, outcome, {
          event,
          runsAhead: 0,
        })
        if (job === undefined) return "skipped" as const
        Deferred.doneUnsafe(woke, Effect.succeed(event))
        return "triggered" as const
      }),
  }
  const service = new WatchService({
    mcpConfig: { url: "http://127.0.0.1:1/mcp", token: "t" },
    jobs: store,
    gateways,
    work,
    connectMcp: () =>
      Effect.succeed(
        fakeMcp(["silo_jobs"], () => {
          if (failFirst) {
            failFirst = false
            return Promise.reject(new Error("temporary network hiccup"))
          }
          return { job: { id: "88", state: "completed", terminal: true } }
        }),
      ),
  })

  // First test transient error backoff directly via pollDueOnceEffect.
  const now = Date.now()
  const [backedOff] = await Effect.runPromise(
    store.applyWatches({
      threadKey: "fluxer:t-backoff",
      thread: { gateway: "fluxer", id: "t-backoff" },
      runId: "r-err",
      admin: false,
      source: { author: "m1" },
      chain: 0,
      now: now - 1_000,
      firstPollDelayMs: 0,
      intents: [
        {
          op: "watch",
          target: { kind: "silo_job", jobId: "88" },
          reason: "Check",
        },
      ],
      baselines: {},
    }),
  )
  const errMcp = fakeMcp(["silo_jobs"], () =>
    Promise.reject(new Error("connection reset")),
  )
  await Effect.runPromise(service.pollDueOnceEffect(errMcp))
  const afterErr = await Effect.runPromise(store.getWatch(backedOff!.id))
  assert.equal(afterErr?.status, "active")
  assert.equal(afterErr?.consecutiveErrors, 1)
  assert.ok((afterErr?.nextPollAt ?? 0) > now)
  await Effect.runPromise(store.closeWatch(backedOff!.id, "cancelled"))

  // Now run the live background loop, arm a watch, notify(), and await wake-up.
  failFirst = false
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* service.startEffect()
        yield* store.applyWatches({
          threadKey: "fluxer:t-live",
          thread: { gateway: "fluxer", id: "t-live" },
          runId: "r-live",
          admin: true,
          source: { author: "admin-1" },
          chain: 0,
          now: Date.now() - 1_000,
          firstPollDelayMs: 0,
          intents: [
            {
              op: "watch",
              target: { kind: "silo_job", jobId: "88" },
              reason: "Verify job",
            },
          ],
          baselines: {},
        })
        service.notify()
        const event = yield* Deferred.await(woke)
        assert.equal(event.admin, true)
        assert.equal(event.watch?.outcome.kind, "completed")
      }),
    ),
  )
})

test("extractWatchIntents orders by numeric taskId and skips errored calls", () => {
  const intents = extractWatchIntents({
    "10": {
      name: "unwatch",
      callId: "c10",
      unsafe: false,
      result: JSON.stringify({
        output: [{ type: "text", text: "{}" }],
        details: { watchIntent: { op: "unwatch", watchId: "w-old" } },
      }),
    },
    "2": {
      name: "watch",
      callId: "c2",
      unsafe: false,
      result: JSON.stringify({
        output: [{ type: "text", text: "{}" }],
        details: {
          watchIntent: {
            op: "watch",
            target: { kind: "silo_job", jobId: "12" },
            reason: "Check job",
          },
        },
      }),
    },
    "3": {
      name: "watch",
      callId: "c3",
      unsafe: false,
      result: JSON.stringify({
        output: [{ type: "text", text: "invalid" }],
        isError: true,
        details: {
          watchIntent: {
            op: "watch",
            target: { kind: "silo_job", jobId: "99" },
            reason: "Should be ignored",
          },
        },
      }),
    },
  })
  assert.deepEqual(intents, [
    {
      op: "watch",
      target: { kind: "silo_job", jobId: "12" },
      reason: "Check job",
    },
    { op: "unwatch", watchId: "w-old" },
  ])
})

test("ThreadWork.enqueueWatchWakeEffect leaves watches active when the queue is closed", async () => {
  const dir = await makeTempDir()
  const store = await JobStore.open(path.join(dir, "jobs.sqlite"))
  cleanups.push(() => Effect.runPromise(store.close()))

  const gateways = new Gateways(dir, [])
  const work = new ThreadWork({} as never, gateways, store, 2)
  const [armed] = await Effect.runPromise(
    store.applyWatches({
      threadKey: "fluxer:t-closed",
      thread: { gateway: "fluxer", id: "t-closed" },
      runId: "r-closed",
      admin: false,
      source: null,
      chain: 0,
      now: 1_000,
      firstPollDelayMs: 0,
      intents: [
        {
          op: "watch",
          target: { kind: "silo_job", jobId: "5" },
          reason: "Check",
        },
      ],
      baselines: {},
    }),
  )
  work.queue.close()

  const result = await Effect.runPromise(
    work.enqueueWatchWakeEffect(
      armed!.id,
      { kind: "completed", summary: "done", snapshot: {} },
      {
        thread: { gateway: "fluxer", id: "t-closed" },
        type: "WATCH",
        reply: true,
        title: undefined,
        text: undefined,
        admin: false,
        source: null,
      },
    ),
  )
  assert.equal(result, "skipped")
  assert.equal(
    (await Effect.runPromise(store.getWatch(armed!.id)))?.status,
    "active",
  )
  assert.equal((await Effect.runPromise(store.pending())).length, 0)
})

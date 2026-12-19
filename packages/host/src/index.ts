import { Console } from "node:console"
import { mkdir } from "node:fs/promises"
import path from "node:path"

import type { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { McpAuthRequiredError } from "@earendil-works/pi-mcp"
import { runMain } from "@effect/platform-bun/BunRuntime"
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Latch,
  Option,
  Schedule,
  Scope,
} from "effect"

import { ThreadRunner } from "./agent/runner.ts"
import { createWriteJudge } from "./agent/write-gate.ts"
import { createHostModelRuntime } from "./auth.ts"
import { loadConfig, type Config } from "./config.ts"
import { Gateways, type GatewayHost, type Intake } from "./gateway.ts"
import {
  createCliGateway,
  readMessageEffect,
  writeEvent,
} from "./gateways/cli/gateway.ts"
import { loadFluxerConfig } from "./gateways/fluxer/config.ts"
import { createFluxerGateway } from "./gateways/fluxer/gateway.ts"
import { createHelper, resolveChatModel } from "./helper.ts"
import { JobStore } from "./jobs.ts"
import { connectMcpEffect } from "./mcp/client.ts"
import { startHealthServer, type HealthServer } from "./server.ts"
import { storageIO } from "./storage.ts"
import { ThreadWork } from "./thread-work.ts"

/**
 * Total shutdown budget. An active mutation gets time to finish and report,
 * but a stuck run cannot keep the service in `deactivating` indefinitely.
 */
const SHUTDOWN_GRACE_MS = 30_000

function providerIdsOfSpecs(specs: readonly string[]): string[] {
  return specs.flatMap((spec) => {
    const slash = spec.indexOf("/")
    return slash > 0 ? [spec.slice(0, slash)] : []
  })
}

/**
 * The model runtime, with the run model and the write review's model
 * resolved so a typo stops startup.
 */
function modelRuntimeEffect(config: Config, extraModelSpecs: string[] = []) {
  const providers = providerIdsOfSpecs([
    config.model,
    config.gateModel,
    ...extraModelSpecs,
  ])
  return Effect.tryPromise(() =>
    createHostModelRuntime(config, { providers }),
  ).pipe(
    Effect.flatMap((runtime) =>
      Effect.sync(() => {
        resolveChatModel(runtime, config.model, "BLITZCRANK_MODEL")
        return {
          runtime,
          judge: createWriteJudge(runtime, config.gateModel),
        }
      }),
    ),
  )
}

export function startServerEffect(): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const config = loadConfig()
    // Read before the model runtime exists, so a missing setting stops the
    // service before anything starts.
    const fluxer = loadFluxerConfig()
    const models = yield* modelRuntimeEffect(config, [
      config.helperModel,
      fluxer.triageModel,
    ])
    const runtime = models.runtime
    const judge = models.judge
    const host: GatewayHost = {
      runtime,
      language: config.language,
      helper: createHelper(runtime, config.helperModel),
    }
    const gateways = new Gateways(config.dataDir, [
      createFluxerGateway(fluxer, host),
    ])
    yield* checkMcpEffect(config)
    yield* storageIO(() => mkdir(config.dataDir, { recursive: true }))
    const jobs = new JobStore(path.join(config.dataDir, "jobs.sqlite"))
    const work = new ThreadWork(
      new ThreadRunner(config, runtime, judge, jobs, gateways),
      gateways,
      jobs,
      config.maxParallelRuns,
    )

    // Gateways that listen connect before recovery, so a platform that cannot
    // be reached stops the service before a recovered run starts. What they
    // hear waits on this until recovered work is queued and shutdown is in
    // place to stop admission.
    const admission = Latch.makeUnsafe(false)
    // The first gateway that stops listening for good completes this. It can
    // land before shutdown is in place, so it is kept until that is.
    const gatewayLost = yield* Deferred.make<Error>()
    const intake: Intake = {
      opened: admission.await,
      submit: (message) => work.enqueueEffect(message),
      lost: (error) => Deferred.succeed(gatewayLost, error).pipe(Effect.asVoid),
    }
    // Shutdown closes this scope to stop the gateways that listen before the
    // queue closes. A failed startup closes it too, rather than leaving its
    // connections to the process exit.
    const listening = yield* Scope.make()
    const server = yield* Effect.gen(function* () {
      yield* gateways.listenEffect(intake).pipe(Scope.provide(listening))
      yield* work.restoreEffect()
      const listener = startHealthServer({
        port: config.port,
        stats: () => ({ queued: work.queue.size }),
      })
      yield* admission.open
      return listener
    }).pipe(
      // Admission never opened, so every message still waiting on it is
      // interrupted before it could act.
      Effect.onError((cause) => Scope.close(listening, Exit.failCause(cause))),
    )

    // A host that cannot hear a platform it listens to stops with a failure,
    // so the service manager restarts it instead of leaving it deaf.
    // BunRuntime.runMain interrupts this await on SIGINT/SIGTERM, running the
    // graceful shutdown finalizer with the full grace budget.
    yield* Deferred.await(gatewayLost).pipe(
      Effect.flatMap((error) =>
        Effect.fail(new Error(`gateway lost (${error.message})`)),
      ),
      Effect.onExit((exit) => {
        const reason = Exit.isFailure(exit)
          ? Cause.hasInterruptsOnly(exit.cause)
            ? "signal received"
            : String(Cause.squash(exit.cause))
          : "stopped"
        return shutdownEffect(reason, server, listening, work, jobs, runtime)
      }),
    )
  })
}

/**
 * The `run` command: answers the one event on stdin through the cli gateway
 * and the same journal, queue, and runner as the service, writes the run's
 * events to stdout as JSON lines, and fails when the run does. The service
 * cannot share the data directory while it runs: the journal admits one
 * owner.
 */
export function runEventEffect(): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    // Stdout carries the run's events and nothing else. The host's log lines,
    // and anything a dependency prints, go to stderr.
    yield* Effect.sync(() => {
      Object.assign(globalThis, { console: new Console(process.stderr) })
    })
    const config = loadConfig()
    const gateways = new Gateways(config.dataDir, [createCliGateway()])
    const [event, models] = yield* Effect.all(
      [readMessageEffect(gateways), modelRuntimeEffect(config)],
      { concurrency: "unbounded" },
    )
    const runtime = models.runtime
    const judge = models.judge
    yield* storageIO(() => mkdir(config.dataDir, { recursive: true }))
    const jobs = yield* Effect.acquireRelease(
      Effect.try({
        try: () => new JobStore(path.join(config.dataDir, "jobs.sqlite")),
        catch: (cause) =>
          new Error(
            `Cannot open the journal in ${config.dataDir} (${cause instanceof Error ? cause.message : String(cause)}); one host process, the service included, may use a data directory at a time`,
            { cause },
          ),
      }),
      (store) => Effect.sync(() => store.close()),
    )
    const work = new ThreadWork(
      new ThreadRunner(config, runtime, judge, jobs, gateways),
      gateways,
      jobs,
      1,
    )
    const job = yield* work
      .runOnceEffect(event, (runId) =>
        Effect.sync(() =>
          writeEvent({ type: "run.started", runId, thread: event.thread.id }),
        ),
      )
      .pipe(Effect.ensuring(settleCredentialsEffect(runtime)))
    const completed = job.status === "completed"
    writeEvent({
      type: "run.finished",
      runId: job.id,
      status: completed ? "completed" : "failed",
      ...(completed ? {} : { error: job.error ?? job.status }),
    })
    if (!completed)
      return yield* Effect.fail(new Error(`Run ${job.id} ${job.status}`))
  }).pipe(Effect.scoped)
}

export function runServerMain(): void {
  runMain(startServerEffect(), {
    disableErrorReporting: true,
    teardown(exit, onExit) {
      if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
        onExit(0)
        return
      }
      console.error("fatal:", Cause.squash(exit.cause))
      onExit(1)
    },
  })
}

export function runEventMain(): void {
  runMain(runEventEffect(), {
    disableErrorReporting: true,
    teardown(exit, onExit) {
      if (Exit.isSuccess(exit)) {
        onExit(0)
        return
      }
      if (Cause.hasInterruptsOnly(exit.cause)) {
        onExit(130)
        return
      }
      const error = Cause.squash(exit.cause)
      console.error(error instanceof Error ? error.message : "Command failed.")
      onExit(1)
    },
  })
}

/** Startup waits this long for a server that is still coming up. */
const MCP_STARTUP_RETRIES = 10
const MCP_STARTUP_RETRY_SPACING = "2 seconds"

/**
 * Every run depends on the MCP server. A wrong URL or token should stop the
 * service at boot, not fail each run one by one. The server is a separate
 * unit that may still be binding its port, so an unreachable server is retried
 * briefly. A rejected token is not: waiting cannot fix it.
 */
function checkMcpEffect(config: Config) {
  return connectMcpEffect(config.mcp).pipe(
    Effect.tap((mcp) =>
      Effect.sync(() => {
        console.log(
          `[mcp] ${config.mcp.url} offers ${mcp.tools.length} tools: ${mcp.tools
            .map((tool) => tool.name)
            .join(", ")}`,
        )
      }),
    ),
    Effect.scoped,
    Effect.asVoid,
    Effect.tapError((error) =>
      Effect.sync(() => console.warn(`[mcp] ${error.message}`)),
    ),
    Effect.retry({
      times: MCP_STARTUP_RETRIES,
      schedule: Schedule.spaced(MCP_STARTUP_RETRY_SPACING),
      while: (error) => !(error.cause instanceof McpAuthRequiredError),
    }),
  )
}

/**
 * Waits for credential writes in flight, such as an OAuth refresh, so a
 * rotated token reaches the auth file before the process exits.
 */
function settleCredentialsEffect(runtime: ModelRuntime): Effect.Effect<void> {
  return Effect.tryPromise(() => runtime.settleCredentialWrites()).pipe(
    Effect.catch((cause) =>
      Effect.sync(() =>
        console.warn("[shutdown] credential writes did not settle:", cause),
      ),
    ),
  )
}

/**
 * Stops listening, the queue, and HTTP, gives runs the grace budget, and
 * settles credentials before the main fiber exits.
 */
function shutdownEffect(
  reason: string,
  server: HealthServer,
  listening: Scope.Closeable,
  work: ThreadWork,
  jobs: JobStore,
  runtime: ModelRuntime,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    console.log(`[shutdown] ${reason}; stopping`)
    const deadline = (yield* Clock.currentTimeMillis) + SHUTDOWN_GRACE_MS
    // Listening stops while the queue still takes work: a gateway that is
    // halfway through admitting a message, such as one that has opened its
    // Fluxer thread, gets to queue its run.
    yield* withDeadline(
      Scope.close(listening, Exit.void),
      deadline,
      "[shutdown] gateways did not stop listening in time",
    )
    work.queue.close()
    yield* withDeadline(
      Effect.promise(() => server.stop(false)),
      deadline,
      "[shutdown] http server did not close in time",
    )
    yield* withDeadline(
      work.queue.drainEffect(),
      deadline,
      "[shutdown] grace period expired with runs still in flight; exiting anyway",
    )
    // A deadline does not interrupt writes. Keep their journal open until the
    // process exits; closing it under an active tool would lose its outcome.
    if (work.queue.size === 0) jobs.close()
    yield* withDeadline(
      settleCredentialsEffect(runtime),
      deadline,
      "[shutdown] credential writes did not settle in time",
    )
    console.log("[shutdown] bye")
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        console.error("[shutdown] failed:", Cause.squash(cause))
      }),
    ),
    Effect.uninterruptible,
  )
}

function withDeadline(
  task: Effect.Effect<void, unknown>,
  deadline: number,
  timeoutLog: string,
) {
  return Effect.gen(function* () {
    const remaining = Math.max(deadline - (yield* Clock.currentTimeMillis), 0)
    const result = yield* task.pipe(Effect.timeoutOption(remaining))
    if (Option.isNone(result)) console.warn(timeoutLog)
  })
}

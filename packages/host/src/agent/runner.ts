import type { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { Cause, Effect, Fiber, Queue } from "effect"

import type { Config } from "../config.ts"
import {
  threadKey,
  type Channel,
  type Marker,
  type Inbound,
  type Notice,
  type ThreadRef,
  type Threads,
} from "../gateway.ts"
import { JobStore } from "../jobs.ts"
import { errorKind, logEvent } from "../log.ts"
import { connectMcpEffect } from "../mcp/client.ts"
import { isFileEffect } from "../storage.ts"
import { buildRunTools, type SessionFileRef } from "../tools/index.ts"
import { projectActiveWatches, type WatchBaseline } from "../watch-types.ts"
import { captureWatchBaselinesEffect, FIRST_POLL_DELAY_MS } from "../watches.ts"
import { buildWebTools } from "../web/index.ts"
import { SdkError } from "./effect.ts"
import {
  queuedMessage,
  spendLimitMessage,
  stepMessage,
  watchingFooter,
  workingMessage,
} from "./notices.ts"
import { buildMessagePrompt, buildSystemPrompt } from "./prompt.ts"
import {
  modelAnchor,
  resolveModel,
  runAgentTurnEffect,
  usageAnchor,
} from "./session.ts"
import { createWriteGate, type WriteJudge } from "./write-gate.ts"

/**
 * Runs one event of one thread. It reaches the outside only through the
 * thread's channel, so it does not know which gateway the thread belongs to.
 */
export class ThreadRunner {
  constructor(
    private readonly config: Config,
    private readonly modelRuntime: ModelRuntime,
    private readonly judge: WriteJudge,
    private readonly jobs: JobStore,
    private readonly threads: Threads,
    private readonly onWatchesChanged?: () => void,
  ) {}

  get anchor(): string {
    return modelAnchor(this.config.model)
  }

  /**
   * Shows a status line before a delayed run reaches the front of the serial
   * queue. The run adopts the returned marker, so its working line and its
   * reply rewrite this message instead of adding another.
   */
  notifyQueuedEffect(thread: ThreadRef, runsAhead: number) {
    const marker: Marker = { id: undefined }
    return showEffect(this.threads.channel(thread), marker, {
      text: queuedMessage(this.config.language, runsAhead),
      signature: this.anchor,
      kind: "status",
    })
  }

  runEffect(
    event: Inbound,
    status: Marker,
    runId: string,
  ): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const thread = event.thread
      const key = threadKey(thread)
      const channel = this.threads.channel(thread)
      return yield* Effect.gen({ self: this }, function* () {
        const sessionFileRef: SessionFileRef = { current: undefined }
        const storageFile = this.threads.sessionFile(thread)
        // Overlap MCP discovery, thread context, session-file check, and the
        // working notice. Putting MCP first launches its TCP request before
        // `working-notice` performs its synchronous SQLite fsyncs; recording
        // `status.id` inside `tap` ensures `onExit` retracts the notice if MCP
        // or context lookup fails.
        const [mcp, context, resuming] = yield* Effect.all(
          [
            connectMcpEffect(this.config.mcp, { runId, thread: key }),
            channel.contextEffect(),
            isFileEffect(storageFile),
            this.jobs
              .actionEffect(
                runId,
                "working-notice",
                showEffect(channel, status, {
                  text: workingMessage(this.config.language),
                  signature: this.anchor,
                  kind: "status",
                }),
              )
              .pipe(
                Effect.tap((shown) =>
                  Effect.sync(() => {
                    status.id = shown.id
                  }),
                ),
              ),
          ],
          { concurrency: "unbounded" },
        )
        // The line then follows the run's tool calls. A recovered run may
        // have begun publishing, and its line may carry the reply already.
        const steps = yield* Queue.sliding<string>(1)
        const replied = (yield* this.jobs.actions(runId)).some(
          (action) => action.key === "publish-reply",
        )
        const following = yield* (
          replied
            ? Effect.void
            : followStepsEffect(channel, status, steps, runId)
        ).pipe(Effect.forkScoped)
        const model = resolveModel(this.modelRuntime, this.config.model)
        const existingWatches = yield* this.jobs.activeWatches(key)
        const watchChain = event.watch?.chain ?? 0
        const runTools = buildRunTools({
          modelInput: model.input,
          mcp,
          history: this.threads.sessionsDir(thread),
          sessionFileRef,
          activeWatches: existingWatches,
          watchChain,
        })
        const tools = this.config.webSearch
          ? [...runTools.tools, ...buildWebTools(this.modelRuntime, model)]
          : runTools.tools
        const toolNames = [
          ...new Set([
            ...tools.map((tool) => tool.name),
            ...runTools.serverToolNames,
          ]),
        ]

        const prompt = yield* this.jobs.actionEffect(
          runId,
          "prompt",
          Effect.sync(() =>
            buildMessagePrompt(event, context, resuming, existingWatches),
          ),
          { replaySafe: true },
        )
        const turn = yield* runAgentTurnEffect({
          modelRuntime: this.modelRuntime,
          modelSpec: this.config.model,
          systemPrompt: buildSystemPrompt({
            brief: channel.brief,
            language: this.config.language,
            toolNames,
            hasCodemode: runTools.codemodeNamespaces.length > 0,
          }),
          tools,
          codemodeNamespaces: runTools.codemodeNamespaces,
          prompt,
          storageFile,
          requestId: runId,
          sessionFileRef,
          onToolStep: (step) => {
            channel.onToolStep?.(step)
            const text = stepMessage(this.config.language, step)
            if (text !== undefined) Queue.offerUnsafe(steps, text)
          },
          review: createWriteGate({
            judge: this.judge,
            mcp,
            admin: event.admin,
            runId,
            thread: key,
            onVerdict: channel.onWriteReview,
          }),
        })
        // Waits out a step edit in flight, so none lands over the reply. A run
        // that fails before this stops it when the scope closes, before the
        // line is retracted.
        yield* Fiber.interrupt(following)
        logEvent(
          "run.answer",
          {
            runId,
            thread: key,
            status:
              turn.failure?.kind ?? (turn.text.trim() ? "answered" : "empty"),
            threadInputTokens: turn.usage.inputTokens,
            threadOutputTokens: turn.usage.outputTokens,
            spendLimit: turn.failure?.spendLimit,
          },
          turn.failure ? "error" : "info",
        )
        // The run's one visible message, in place of a reply it will not
        // write. The run still fails.
        if (turn.failure?.spendLimit !== undefined)
          yield* this.jobs.actionEffect(
            runId,
            "publish-reply",
            publishEffect(channel, status, {
              text: spendLimitMessage(this.config.language),
              signature: this.anchor,
              kind: "status",
            }).pipe(Effect.as({ reply: null })),
          )
        if (turn.failure)
          return yield* Effect.fail(
            new SdkError({
              message: turn.failure.message,
              cause: turn.failure,
            }),
          )

        const reply = turn.text.trim()
        if (!reply) {
          logEvent("reply.empty", { runId, thread: key }, "warn")
        }
        // Only arm new watches when the run actually replies; unwatch intents
        // still apply even on an empty reply.
        const effectiveIntents = reply
          ? turn.watchIntents
          : turn.watchIntents.filter((intent) => intent.op === "unwatch")
        const newTargets = effectiveIntents.flatMap((intent) =>
          intent.op === "watch" ? [intent.target] : [],
        )
        const baselines: Record<string, WatchBaseline> =
          newTargets.length > 0
            ? yield* this.jobs.actionEffect(
                runId,
                "watch-baselines",
                captureWatchBaselinesEffect(mcp, newTargets, Date.now()),
                { replaySafe: true },
              )
            : {}
        const projectedTargets = projectActiveWatches(
          existingWatches,
          effectiveIntents,
        )
        const watchingText = watchingFooter(
          this.config.language,
          projectedTargets,
        )
        // Once publication begins its outcome can be uncertain. Never retract
        // a marker that might now carry the reply after a crash.
        yield* this.jobs.actionEffect(
          runId,
          "publish-reply",
          publishEffect(
            channel,
            status,
            reply
              ? {
                  text: reply,
                  signature: usageAnchor(this.config.model, turn.usage),
                  kind: "reply",
                  usage: turn.usage,
                  ...(watchingText !== undefined
                    ? {
                        watching: {
                          text: watchingText,
                          targets: projectedTargets,
                        },
                      }
                    : {}),
                }
              : undefined,
          ).pipe(Effect.as({ reply: reply || null })),
        )
        if (effectiveIntents.length > 0) {
          yield* this.jobs.actionEffect(
            runId,
            "arm-watches",
            Effect.gen({ self: this }, function* () {
              const active = yield* this.jobs.applyWatches({
                threadKey: key,
                thread,
                runId,
                admin: event.admin,
                source: event.source,
                chain: watchChain,
                now: Date.now(),
                firstPollDelayMs: FIRST_POLL_DELAY_MS,
                intents: effectiveIntents,
                baselines,
              })
              this.onWatchesChanged?.()
              return { active: active.length }
            }),
            { replaySafe: true },
          )
        }
      }).pipe(
        // Releases the MCP connection when the run exits.
        Effect.scoped,
        Effect.onExit(() =>
          Effect.gen({ self: this }, function* () {
            // Once publication began, nothing may retract the status line;
            // skip journaling a no-op `retract-status` action.
            if (
              (yield* this.jobs.actions(runId)).some(
                (action) => action.key === "publish-reply",
              )
            ) {
              return
            }
            return yield* this.jobs.actionEffect(
              runId,
              "retract-status",
              this.retractStatusEffect(thread, status, runId),
            )
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                logEvent(
                  "reply.retract_failed",
                  {
                    runId,
                    thread: key,
                    error: errorKind(Cause.squash(cause)),
                  },
                  "error",
                )
              }),
            ),
          ),
        ),
      )
    }).pipe(Effect.uninterruptible)
  }

  /** Recovery of a cancelled job stops its Durable work and never calls the model. */
  cancelEffect(
    event: Inbound,
    status: Marker,
    requestId: string,
  ): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const thread = event.thread
      const storageFile = this.threads.sessionFile(thread)
      const actions = yield* this.jobs.actions(requestId)
      // The run may have replaced the queue notice's marker with its own. An
      // unrecorded working line fails here for review.
      if (actions.some((action) => action.key === "working-notice")) {
        const shown = yield* this.jobs.actionEffect<Marker, Error>(
          requestId,
          "working-notice",
          Effect.fail(new Error("Missing recorded working notice")),
        )
        status.id = shown.id
      }
      // Only a job that reached the model can have left work in the
      // conversation. An earlier job of this thread may still own the rest.
      const began = actions.some(
        (action) => action.key === "prompt" && action.completed,
      )
      const exists = yield* isFileEffect(storageFile)
      // An aborted turn opens the conversation only to abort what this job
      // left pending, so the thread's next run does not find it.
      if (began && exists)
        yield* runAgentTurnEffect({
          modelRuntime: this.modelRuntime,
          modelSpec: this.config.model,
          storageFile,
          requestId,
          systemPrompt: "This host job was cancelled. Do not execute work.",
          prompt: "",
          tools: [],
          builtinRead: false,
          sessionFileRef: undefined,
          signal: AbortSignal.abort(),
        })
      yield* this.jobs.actionEffect(
        requestId,
        "retract-status",
        this.retractStatusEffect(thread, status, requestId),
      )
    }).pipe(Effect.uninterruptible)
  }

  retractStatusEffect(thread: ThreadRef, status: Marker, requestId: string) {
    return Effect.gen({ self: this }, function* () {
      // Consult durable intent, not a flag in this process: even initialization
      // can fail while recovering a job whose reply was already published.
      if (
        (yield* this.jobs.actions(requestId)).some(
          (action) => action.key === "publish-reply",
        )
      )
        return
      return yield* publishEffect(
        this.threads.channel(thread),
        status,
        undefined,
      )
    })
  }
}

/** Shows a notice and returns the marker it now lives under, for the journal. */
function showEffect(channel: Channel, marker: Marker, notice: Notice) {
  return channel.showEffect(marker, notice).pipe(
    Effect.map((): Marker => ({ id: marker.id })),
    Effect.uninterruptible,
  )
}

/** The least time between two step edits, to stay clear of rate limits. */
const STEP_GAP = "3 seconds"

/**
 * Rewrites the status line with the latest step, one edit per `STEP_GAP` at
 * most. An edit in flight finishes before an interruption lands, so stopping
 * this waits for it. A failed edit is logged and never fails the run.
 */
function followStepsEffect(
  channel: Channel,
  marker: Marker,
  steps: Queue.Dequeue<string>,
  runId: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (channel.progressEffect === undefined) return
    const shown = { text: "" }
    for (;;) {
      const text = yield* Queue.take(steps)
      if (text === shown.text) continue
      shown.text = text
      yield* channel.progressEffect(marker, text).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            logEvent(
              "status.step_failed",
              { runId, error: errorKind(Cause.squash(cause)) },
              "warn",
            )
          }),
        ),
        Effect.uninterruptible,
      )
      yield* Effect.sleep(STEP_GAP)
    }
  })
}

/**
 * Publishes the run's one visible message over its status line, or removes
 * the line when there is nothing to say. The marker is cleared on success: it
 * is gone, or now carries the reply, so a run failing after this point must
 * not retract it.
 */
export function publishEffect(
  channel: Pick<Channel, "showEffect" | "retractEffect">,
  marker: Marker,
  notice: Notice | undefined,
) {
  return (
    notice === undefined
      ? channel.retractEffect(marker)
      : channel.showEffect(marker, notice)
  ).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        marker.id = undefined
      }),
    ),
    Effect.uninterruptible,
  )
}

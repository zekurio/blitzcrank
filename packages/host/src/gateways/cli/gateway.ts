import { Effect } from "effect"

import type { ReviewRule } from "../../agent/write-gate.ts"
import type { Gateway, Inbound, Threads } from "../../gateway.ts"
import { isFileEffect, storageIO } from "../../storage.ts"
import type { WatchTarget } from "../../watch-types.ts"

const NAME = "cli"

/** Names a thread's files, so it stays within `ThreadRef.id`'s characters. */
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/

const USAGE =
  'stdin must hold one JSON event: {"thread":"<id>","text":"<message>"}, with "admin":true for an admin\'s message'

const FIELDS: ReadonlySet<string> = new Set(["thread", "text", "admin"])

// Worded like the Fluxer gateway's brief without the platform, so a run here
// behaves as it would in a Fluxer thread.
const BRIEF =
  "Each conversation is one chat thread with a member allowed to use the bot. " +
  "Every event is that member's latest message and comes with nothing else; earlier messages and your prior replies are in this conversation. " +
  "Your final message is posted in the thread. Keep it under 1,500 characters. The member answers by writing in the thread. " +
  "The member's name is not given, and no name identifies a Silo account; never match one by name."

/** One line the `run` command writes to stdout. */
export type CliEvent =
  | { type: "run.started"; runId: string; thread: string }
  | { type: "step"; tool: string; write: boolean }
  | { type: "review"; tool: string; allowed: boolean; rule: ReviewRule }
  | { type: "reply"; text: string }
  | { type: "watching"; text: string; targets: readonly WatchTarget[] }
  | {
      type: "usage"
      /** Totals over every run of the thread, not this run alone. */
      inputTokens: number
      outputTokens: number
      costUsd: number
    }
  | {
      type: "run.finished"
      runId: string
      status: "completed" | "failed"
      error?: string
    }

/** Stdout carries these lines and nothing else. */
export function writeEvent(event: CliEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

/**
 * One event read from stdin, written straight back to stdout: the operator's
 * terminal, or a harness standing in for a chat thread. The sender is the
 * local operator, who already holds the data directory and every credential
 * the run uses, so the sender check passes by construction. The event stands
 * for a member's message unless it says `"admin": true`. It shows no status
 * line: each tool call is a `step` line instead, and the reply is the one
 * message a run shows.
 */
export function createCliGateway(): Gateway {
  return {
    name: NAME,
    // Stdin is gone once the run starts, so nothing can find an admin again.
    authorizeEffect: () => Effect.succeed("member"),
    channel: () => ({
      brief: BRIEF,
      contextEffect: () => Effect.succeed(""),
      showEffect: (_marker, notice) =>
        Effect.sync(() => {
          if (notice.kind !== "reply") return
          writeEvent({ type: "reply", text: notice.text })
          if (notice.watching !== undefined) {
            writeEvent({
              type: "watching",
              text: notice.watching.text,
              targets: notice.watching.targets,
            })
          }
          writeEvent({
            type: "usage",
            inputTokens: notice.usage.inputTokens,
            outputTokens: notice.usage.outputTokens,
            costUsd: notice.usage.costUsd,
          })
        }),
      onToolStep: (step) =>
        writeEvent({ type: "step", tool: step.tool, write: step.write }),
      onWriteReview: (verdict) =>
        writeEvent({
          type: "review",
          tool: verdict.tool,
          allowed: verdict.allowed,
          rule: verdict.rule,
        }),
      retractEffect: () => Effect.void,
    }),
  }
}

/**
 * The event on stdin as a message in its thread. A thread that has a
 * conversation already takes it as a follow-up, as a later message in a chat
 * thread is.
 */
export function readMessageEffect(
  threads: Pick<Threads, "sessionFile">,
): Effect.Effect<Inbound, Error> {
  return Effect.gen(function* () {
    const body = yield* storageIO(() => Bun.stdin.text())
    const value = yield* Effect.try({
      try: (): unknown => JSON.parse(body),
      catch: () => new Error(USAGE),
    })
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return yield* Effect.fail(new Error(USAGE))
    const unknown = Object.keys(value).filter((key) => !FIELDS.has(key))
    if (unknown.length > 0)
      return yield* Effect.fail(
        new Error(`Unknown event field ${unknown.join(", ")}; ${USAGE}`),
      )
    const id = "thread" in value ? value.thread : undefined
    if (typeof id !== "string" || !THREAD_ID.test(id))
      return yield* Effect.fail(
        new Error(
          "thread must be 1 to 64 letters, digits, underscores, or hyphens",
        ),
      )
    const message = "text" in value ? value.text : undefined
    if (typeof message !== "string" || message.trim() === "")
      return yield* Effect.fail(new Error("text must be a non-empty string"))
    const admin = "admin" in value ? value.admin : false
    if (typeof admin !== "boolean")
      return yield* Effect.fail(new Error("admin must be true or false"))
    const thread = { gateway: NAME, id }
    return {
      thread,
      type: "MESSAGE",
      reply: yield* isFileEffect(threads.sessionFile(thread)),
      title: undefined,
      text: message.trim(),
      admin,
      source: null,
    }
  })
}

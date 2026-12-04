import { createHash } from "node:crypto"
import { mkdir, realpath } from "node:fs/promises"
import path from "node:path"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { copyJson, type JsonValue } from "@earendil-works/chord/json"
import { CodemodeSandbox } from "@earendil-works/pi-codemode"
import {
  AssistantEntry,
  createRegistry,
  defineDocFamily,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  MemoryStorage,
  ToolTask,
  UserEntry,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Extension,
  type HookApi,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable"
import {
  CODEMODE_TOOL_NAME,
  createCodemodeExtension,
} from "@earendil-works/pi-durable/codemode"
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node"
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite"
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node"
import { createReadTool } from "@earendil-works/pi-durable/tools"

import { errorKind, logEvent } from "../log.ts"
import { HttpError } from "../services/http.ts"
import { ToolError } from "../tools/common.ts"
import {
  guardModelRequests,
  parseModelSpec,
  resolveModel,
} from "./durable-model.ts"
import type {
  AgentTurnOptions,
  AgentTurnResult,
  ConversationTurn,
  DurableTurnFailure,
  PendingCall,
  ThreadUsage,
  WriteReview,
} from "./session.ts"

const context = BACKGROUND_CONTEXT

/** What the write review sees of the prompt a run answers. */
const REVIEW_PROMPT_CHARS = 16_000
/** What it sees of the turns before, newest kept first. */
const REVIEW_EARLIER_CHARS = 16_000
const REVIEW_SCAN_PAGE = 100

/** Host documents are not registered as agent-writable tools. */
export const DurableRunDoc = defineDocFamily({
  kind: "blitzcrank.run",
  version: 1,
  scope: "session",
  family: true,
  initial: (policy: string) => ({
    policy,
    operations: {} as Record<
      string,
      { name: string; callId: string; unsafe: boolean; result: string | null }
    >,
    failure: "",
  }),
  // Small and rewritten per call: deltas, never a stored base.
  checkpointWhen: () => false,
})

export async function openDurableStorage(file: string | undefined) {
  if (file === undefined) return new MemoryStorage()
  await mkdir(path.dirname(file), { recursive: true })
  const database = await openNodeSqliteDatabase(file)
  await database.exec("PRAGMA synchronous = FULL")
  return SqliteStorage.open(database)
}

/** Ceiling for a single codemode script run (covers slow release searches). */
const CODEMODE_TIMEOUT_MS = 180_000
/** Nested task depth limit when walking back to the issuing assistant turn. */
const MAX_NESTED_DEPTH = 4

export function durablePolicyFingerprint(
  opts: Pick<
    AgentTurnOptions,
    "modelSpec" | "systemPrompt" | "prompt" | "codemodeNamespaces"
  >,
  tools: readonly ToolRegistration[],
) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        model: opts.modelSpec,
        systemPrompt: opts.systemPrompt,
        prompt: opts.prompt,
        namespaces: (opts.codemodeNamespaces ?? []).map((ns) => ({
          name: ns.name,
          description: ns.description,
        })),
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          replay: tool.replay ?? "unsafe",
          callers: tool.callers ?? ["model", "tools"],
        })),
      }),
    )
    .digest("hex")
}

/** Native intents/results decide replay; uncertain writes stop model continuation. */
export async function runDurableTurn(
  opts: AgentTurnOptions & { skillsDir: string },
): Promise<AgentTurnResult> {
  const registry = createRegistry()
  const nativeRead = createReadTool()
  const read = {
    ...nativeRead,
    description: "Read one deployment skill file listed in the system prompt.",
    callers: ["model"] as const,
    replay: "safe" as const,
    async execute(
      args: Parameters<typeof nativeRead.execute>[0],
      api: Parameters<typeof nativeRead.execute>[1],
      invocation: Parameters<typeof nativeRead.execute>[2],
    ) {
      const root = await realpath(opts.skillsDir)
      const target = await realpath(path.resolve(root, args.path as string))
      if (!target.startsWith(`${root}${path.sep}`))
        throw new Error("read is restricted to deployment skills")
      return nativeRead.execute({ ...args, path: target }, api, invocation)
    },
  }
  const directTools = [
    ...opts.tools,
    ...(opts.builtinRead === false ? [] : [read]),
  ]
  const namespaces = (opts.codemodeNamespaces ?? []).filter(
    (ns) => ns.tools.length > 0,
  )
  const sandbox =
    namespaces.length > 0
      ? new CodemodeSandbox({ timeoutMs: CODEMODE_TIMEOUT_MS })
      : undefined
  const rawCodemode = sandbox
    ? createCodemodeExtension({ sandbox, models: false, inlineBudget: 0 })
    : undefined
  const allTools: ToolRegistration[] = [
    ...directTools,
    ...(rawCodemode?.tools ?? []),
    ...namespaces.flatMap((ns) => ns.tools),
  ]
  if (new Set(allTools.map((tool) => tool.name)).size !== allTools.length)
    throw new Error("duplicate trusted tool registration")
  const policy = durablePolicyFingerprint(opts, allTools)
  const storage = await openDurableStorage(opts.storageFile)
  let harness: Harness | undefined
  let stopping = opts.signal?.aborted ?? false
  let active = 0
  let releaseActive: (() => void) | undefined
  let stopPromise: Promise<void> | undefined
  let stopError: unknown
  let failure: DurableTurnFailure | undefined
  const runSnapshot = () =>
    harness!.snapshot(DurableRunDoc, opts.requestId, context)

  // Durable reports hook exceptions and may still send the request. Enforce
  // the stop at the actual provider boundary, not only in beforeRequest.
  const models = guardModelRequests(opts.modelRuntime, () => {
    if (failure || stopping)
      throw new Error(failure?.message ?? "Durable run stopped")
  })

  async function gate(api: HookApi | ToolExecutionApi) {
    const state = await runSnapshot()
    if (stopping) return "Run stopped"
    if (failure || state?.failure) return "Run requires operator review"
    if (state?.policy !== policy) return "Durable policy changed"
    const uncertain = Object.values(state.operations).filter(
      (operation) => operation.unsafe && operation.result === null,
    )
    if (uncertain.length > 0) {
      failure = {
        kind: "unsafe-interrupted",
        message: "A prior write may have run. Operator review is required.",
        toolNames: uncertain.map((operation) => operation.name),
      }
      return failure.message
    }
    if ((await roundOf(api)) === undefined)
      return "Missing tool-round authority"
    return undefined
  }

  /** The assistant response a tool call (direct or nested in codemode) came in. */
  async function roundOf(api: HookApi | ToolExecutionApi) {
    let current = await harness!.getTask(api.taskId, context)
    for (let depth = 0; depth < MAX_NESTED_DEPTH && current; depth += 1) {
      const input = current.input
      if (
        input !== null &&
        typeof input === "object" &&
        !Array.isArray(input)
      ) {
        if (typeof input.assistant === "number") {
          const assistant = await storage.entry(
            input.assistant as EntryId,
            context,
          )
          const message = assistant?.entry.model?.[0]
          if (assistant === undefined || message?.role !== "assistant")
            return undefined
          return { entry: assistant.entry, message, nested: depth > 0 }
        }
        if (typeof input.parent === "number") {
          current = await harness!.getTask(input.parent as TaskId, context)
          continue
        }
      }
      return undefined
    }
    return undefined
  }

  /**
   * Asks the review about one call, with every call of its response (or just
   * this call when invoked inside codemode) and the conversation as the
   * transcript has it. A review that fails holds the call: nothing unreviewed
   * runs.
   */
  async function reviewCall(
    review: WriteReview,
    tool: string,
    args: Parameters<ToolRegistration["execute"]>[0],
    api: ToolExecutionApi,
  ): Promise<string | undefined> {
    const round = await roundOf(api)
    if (round === undefined) return "Missing tool-round authority"
    // SAFETY: Durable checked the arguments against the tool's object
    // schema before it called this.
    const call: PendingCall = {
      id: api.callId,
      tool,
      arguments:
        typeof args === "object" && args !== null && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {},
    }
    const calls = round.nested
      ? [call]
      : round.message.content.flatMap((block): PendingCall[] =>
          block.type === "toolCall"
            ? [{ id: block.id, tool: block.name, arguments: block.arguments }]
            : [],
        )
    const turns = await conversationTurns(
      storage,
      round.entry.conversationId,
      round.entry.id,
    )
    return review
      .check({
        call,
        round: calls.map((other) => (other.id === call.id ? call : other)),
        prompt: turns.prompt,
        earlier: turns.earlier,
        signal: opts.signal,
      })
      .then(undefined, (cause: unknown) => {
        logEvent(
          "review.failed",
          { runId: opts.requestId, tool, error: errorKind(cause) },
          "error",
        )
        return "The host could not review this write, so it did not run. Nothing was written."
      })
  }

  async function execute(
    tool: ToolRegistration,
    args: Parameters<ToolRegistration["execute"]>[0],
    api: ToolExecutionApi,
    invocation: Parameters<ToolRegistration["execute"]>[2],
  ) {
    const blocked = await gate(api)
    if (blocked) throw new Error(blocked)
    const prior = (await runSnapshot())?.operations[String(api.taskId)]
    if (prior?.result !== null && prior?.result !== undefined) {
      logEvent("tool.replayed", {
        runId: opts.requestId,
        tool: tool.name,
        callId: api.callId,
      })
      return JSON.parse(prior.result) as ToolExecutionResult
    }
    if (prior?.unsafe)
      throw new Error("Uncertain prior write requires operator review")
    if (stopping) throw new Error("Run stopped")
    // Before the start is journaled too: a held call never ran, so nothing
    // about it is uncertain, and recovery reviews it again.
    if (opts.review?.reviews(tool.name)) {
      const held = await reviewCall(opts.review, tool.name, args, api)
      if (held !== undefined) {
        logEvent(
          "tool.held",
          { runId: opts.requestId, tool: tool.name, callId: api.callId },
          "warn",
        )
        return errorResult(held)
      }
      if (stopping) throw new Error("Run stopped")
    }
    // Before the start is journaled: a listener that throws stops the call
    // with nothing recorded, so it can never leave a write uncertain.
    opts.onToolStep?.({ tool: tool.name, write: tool.replay !== "safe" })
    // Track leaf tools (including nested writes inside codemode), not the
    // outer codemode container itself: an abort can stop JS computation right
    // away while still letting an in-flight write finish its read-back.
    const tracked = tool.name !== CODEMODE_TOOL_NAME
    if (tracked) active += 1
    const started = performance.now()
    try {
      await api.commit(async (tx) => {
        const run = await tx.doc(DurableRunDoc, opts.requestId, policy)
        run.operations[String(api.taskId)] = {
          name: tool.name,
          callId: api.callId,
          // Unsafe unless the tool declares that a rerun cannot write.
          unsafe: tool.replay !== "safe",
          result: null,
        }
      }, context)
      logEvent("tool.started", {
        runId: opts.requestId,
        tool: tool.name,
        callId: api.callId,
        replaySafe: tool.replay === "safe",
      })
      // The host does not cancel the invocation until write and read-back end.
      const returned = await tool
        .execute(args, api, invocation)
        .then(undefined, (cause: unknown) => {
          // The service answered, so nothing is uncertain: hand the error to
          // the model. A gateway 502/504 is the proxy talking, not the service.
          if (
            cause instanceof HttpError &&
            cause.status !== 502 &&
            cause.status !== 504
          )
            return errorResult(cause.message)
          // A ToolError comes from validation before a host tool acts, so it
          // never marks an uncertain write. MCP tools report domain failures
          // as results; a rejection from them stays uncertain.
          if (cause instanceof ToolError) return errorResult(cause.message)
          logEvent(
            "tool.rejected",
            {
              runId: opts.requestId,
              tool: tool.name,
              callId: api.callId,
              status: tool.replay === "safe" ? "failed" : "review_required",
              durationMs: Math.round(performance.now() - started),
              error: errorKind(cause),
            },
            "error",
          )
          throw cause
        })
      // No host or server tool parks. A park would be journaled as a result,
      // so it stops the call, uncertain unless the tool is replay-safe.
      if (returned.kind !== undefined)
        throw new Error(`${tool.name} parked, which the host does not support`)
      const result: ToolExecutionResult = returned
      await api.commit(async (tx) => {
        const run = await tx.doc(DurableRunDoc, opts.requestId, policy)
        run.operations[String(api.taskId)]!.result = JSON.stringify(
          copyJson(result as JsonValue, { omitUndefinedProperties: true }),
        )
        if (failure) run.failure = JSON.stringify(failure)
      }, context)
      if (opts.review?.reviews(tool.name))
        opts.review.settled(api.callId, result.isError === true)
      logEvent(
        "tool.completed",
        {
          runId: opts.requestId,
          tool: tool.name,
          callId: api.callId,
          status: result.isError ? "error" : "ok",
          durationMs: Math.round(performance.now() - started),
        },
        result.isError ? "warn" : "info",
      )
      return result
    } finally {
      if (tracked) {
        active -= 1
        if (active === 0) releaseActive?.()
      }
    }
  }

  const wrapTool = (tool: ToolRegistration): ToolRegistration => ({
    ...tool,
    executionMode:
      tool.executionMode ??
      (tool.replay === "safe" ? "parallel" : "sequential"),
    execute: (args, api, invocation) => execute(tool, args, api, invocation),
  })

  const extension = defineExtension({
    name: "blitzcrank",
    tools: directTools.map(wrapTool),
    hooks: [
      hook(ToolTask, {
        beforeTool: async (_call, api) => {
          const block = await gate(api)
          return block ? { block } : undefined
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async (_request, api) => {
          const state = await runSnapshot()
          const uncertain = Object.values(state?.operations ?? {}).filter(
            (operation) => operation.unsafe && operation.result === null,
          )
          if (uncertain.length > 0)
            failure = {
              kind: "unsafe-interrupted",
              message:
                "A prior write may have run. Operator review is required.",
              toolNames: uncertain.map((operation) => operation.name),
            }
          if (failure || state?.policy !== policy || stopping)
            throw new Error(failure?.message ?? "Durable run stopped")
          logEvent("model.started", {
            runId: opts.requestId,
            taskId: String(api.taskId),
            model: opts.modelSpec,
          })
          return undefined
        },
        afterResponse: (message, api) => {
          logEvent(
            "model.completed",
            {
              runId: opts.requestId,
              taskId: String(api.taskId),
              status: message.stopReason,
              durationMs: message.durationMs,
              inputTokens: message.usage.input,
              outputTokens: message.usage.output,
              cacheReadTokens: message.usage.cacheRead,
              cacheWriteTokens: message.usage.cacheWrite,
              reasoningTokens: message.usage.reasoning,
            },
            message.stopReason === "error" ? "error" : "info",
          )
        },
      }),
    ],
  })
  const extensions: Extension[] = [
    extension,
    ...(rawCodemode
      ? [
          defineExtension({
            name: rawCodemode.name,
            tools: (rawCodemode.tools ?? []).map(wrapTool),
            ...(rawCodemode.sections ? { sections: rawCodemode.sections } : {}),
          }),
        ]
      : []),
    ...namespaces.map((ns) =>
      defineExtension({
        name: `mcp.${ns.name}`,
        namespace: { name: ns.name, description: ns.description },
        tools: ns.tools.map(wrapTool),
      }),
    ),
  ]
  for (const ext of extensions) registry.install(ext)

  try {
    harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: {
          // Read-only rounds run concurrently; any unsafe tool sets
          // `executionMode: "sequential"`, which serializes its whole round.
          toolExecution: "parallel",
          // No background task may outlive this submission's Harness.
          compaction: { enabled: true, backgroundTokens: 0 },
        },
        env: () => new NodeExecutionEnv({ cwd: opts.skillsDir }),
      },
      context,
    )
    const conversation = await harness.root(context)
    const existing = await storage.submissionByRequest(
      conversation.id,
      opts.requestId,
      context,
    )
    const prior = await runSnapshot()
    const auth = await opts.modelRuntime.checkAuth(
      parseModelSpec(opts.modelSpec).provider,
    )
    const inspected = await harness.inspect(context)
    if (inspected.tasks.length > 0) {
      if (!prior || prior.policy !== policy)
        failure = {
          kind: "policy-changed",
          message: "Pending durable work has a different execution policy.",
          toolNames: [],
        }
      const unsafe = inspected.tasks.filter(
        (task) =>
          task.record.kind === ToolTask.definition.name &&
          task.record.state.status !== "terminal" &&
          task.record.state.status !== "completing" &&
          task.record.state.checkpoint !== null &&
          typeof task.record.state.checkpoint === "object" &&
          !Array.isArray(task.record.state.checkpoint) &&
          task.record.state.checkpoint.replay === "unsafe",
      )
      if (unsafe.length > 0)
        failure = {
          kind: "unsafe-interrupted",
          message:
            "An interrupted tool may have written. Operator review is required.",
          toolNames: Object.values(prior?.operations ?? {})
            .filter((operation) => operation.unsafe)
            .map((operation) => operation.name),
        }
    }
    if (prior?.failure)
      failure = JSON.parse(prior.failure) as DurableTurnFailure
    await harness.commit(async (tx) => {
      const run = await tx.doc(DurableRunDoc, opts.requestId, policy)
      if (failure) run.failure = JSON.stringify(failure)
    }, context)
    if (opts.sessionFileRef) opts.sessionFileRef.current = opts.storageFile
    const stop = () => {
      stopping = true
      stopPromise ??= (async () => {
        if (active > 0)
          await new Promise<void>((resolve) => {
            releaseActive = resolve
          })
        await conversation.abort(context)
      })().then(undefined, (cause: unknown) => {
        stopError = cause
      })
    }
    opts.signal?.addEventListener("abort", stop, { once: true })
    // AbortSignal does not replay an event that arrived during async startup.
    if (opts.signal?.aborted) stop()
    try {
      if (failure || stopping) {
        stop()
        await stopPromise
      }
      if (!existing && !failure && !stopping) {
        const parsed = parseModelSpec(opts.modelSpec)
        resolveModel(opts.modelRuntime, opts.modelSpec)
        await conversation.configure(
          {
            model: { provider: parsed.provider, modelId: parsed.modelId },
            thinkingLevel: parsed.thinkingLevel,
            instructions: opts.systemPrompt,
            extensions,
            tools: null,
            modelTools: null,
          },
          context,
        )
      }
      const submission = existing
        ? await harness.submission(existing.id, context)
        : !failure && !stopping
          ? await conversation.submit(
              {
                type: "input",
                // Persist the time with this submission, outside the cached
                // system prefix. Recovery reuses this input and its timestamp.
                content: `Current date and time at run submission: ${new Date().toISOString()} (UTC).\n\n${opts.prompt}`,
                requestId: opts.requestId,
              },
              context,
            )
          : undefined
      const receipt = submission ? await submission.wait(context) : undefined
      if (stopPromise) await stopPromise
      if (failure)
        await harness.commit(async (tx) => {
          const run = await tx.doc(DurableRunDoc, opts.requestId, policy)
          run.failure = JSON.stringify(failure)
        }, context)
      const answer =
        receipt?.type === "input" && receipt.status === "done"
          ? (await storage.entry(receipt.answer, context))?.entry
          : undefined
      const message =
        answer && AssistantEntry.is(answer) ? answer.model?.[0] : undefined
      const usage = await threadUsage(harness, auth?.type === "api_key")
      if (stopPromise) await stopPromise
      if (stopError !== undefined) throw stopError
      const completed = !stopping && !failure && message?.role === "assistant"
      return {
        // Only the exact answer entry is the reply, never a later assistant
        // entry in the conversation.
        text: completed
          ? message.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("")
          : "",
        usage,
        ...(failure
          ? { failure }
          : receipt?.status === "unanswered" && !stopping
            ? {
                failure: {
                  kind: "unanswered" as const,
                  message: receipt.reason,
                  toolNames: [],
                },
              }
            : {}),
      }
    } finally {
      opts.signal?.removeEventListener("abort", stop)
      if (stopPromise) await stopPromise
    }
  } finally {
    if (harness) await harness.close(context)
    else await storage.close(context)
    if (sandbox) await sandbox.close()
  }
}

function errorResult(text: string): ToolExecutionResult {
  return { output: [{ type: "text", text }], isError: true }
}

/**
 * The prompt of the run a response belongs to, and the prompts and final
 * replies before it, newest first until the budget runs out. Read from the
 * transcript, which keeps every entry through compaction.
 */
async function conversationTurns(
  storage: Awaited<ReturnType<typeof openDurableStorage>>,
  conversationId: ConversationId,
  upTo: EntryId,
): Promise<{ prompt: string; earlier: ConversationTurn[] }> {
  const newestFirst: ConversationTurn[] = []
  const budget = { chars: REVIEW_EARLIER_CHARS }
  const page = (cursor: Cursor | undefined) =>
    storage.scanEntries(
      { conversationId, maxEntryId: upTo, order: "descending" },
      REVIEW_SCAN_PAGE,
      cursor,
      context,
    )
  const scan = async (cursor: Cursor | undefined): Promise<void> => {
    const found = await page(cursor)
    for (const entry of found.items) {
      const turn = turnOf(entry)
      if (turn === undefined) continue
      // Only prompts count before this run's own prompt is found; its
      // responses are the agent's, not the conversation's.
      if (newestFirst.length === 0 && turn.role !== "prompt") continue
      if (newestFirst.length > 0 && budget.chars <= 0) return
      newestFirst.push(turn)
      if (newestFirst.length > 1) budget.chars -= turn.text.length
    }
    if (found.next !== undefined) return scan(found.next)
  }
  await scan(undefined)
  const prompt = newestFirst[0]?.text ?? ""
  return {
    prompt: clip(prompt, REVIEW_PROMPT_CHARS),
    earlier: newestFirst
      .slice(1)
      .toReversed()
      .map((turn) => ({
        ...turn,
        text: clip(turn.text, REVIEW_EARLIER_CHARS),
      })),
  }
}

/** A user entry's prompt, or an answer with no tool call in it. */
function turnOf(entry: EntryRecord): ConversationTurn | undefined {
  const message = entry.model?.[0]
  if (UserEntry.is(entry) && message?.role === "user") {
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n")
    return text.trim() ? { role: "prompt", text } : undefined
  }
  if (!AssistantEntry.is(entry) || message?.role !== "assistant")
    return undefined
  if (message.content.some((block) => block.type === "toolCall"))
    return undefined
  const text = message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("")
  return text.trim() ? { role: "reply", text } : undefined
}

function clip(text: string, chars: number): string {
  return text.length <= chars
    ? text
    : `${text.slice(0, chars)} [cut ${text.length - chars} chars]`
}

/**
 * Durable keeps the conversation's usage itself and adds to it in the commit
 * that records each response, so a replayed run cannot be counted twice. The
 * ledger also covers compaction and failed attempts, which leave no
 * transcript entry.
 */
async function threadUsage(
  harness: Harness,
  apiPricing: boolean,
): Promise<ThreadUsage> {
  const models = Object.values((await harness.usage(context)).models)
  return {
    inputTokens: models.reduce(
      (sum, model) => sum + model.input + model.cacheWrite,
      0,
    ),
    outputTokens: models.reduce((sum, model) => sum + model.output, 0),
    costUsd: apiPricing
      ? models.reduce((sum, model) => sum + model.cost.total, 0)
      : undefined,
  }
}

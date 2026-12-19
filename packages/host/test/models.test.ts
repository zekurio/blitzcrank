import { Database } from "bun:sqlite"
import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { getModelType, InMemoryModelsStore } from "@earendil-works/pi-ai"
import type { ModelRuntime } from "@earendil-works/pi-coding-agent"
import {
  AssistantEntry,
  createRegistry,
  Harness,
  ROOT_CONVERSATION_ID,
  UserEntry,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable"

import { parseModelSpec, resolveModel } from "../src/agent/durable-model.ts"
import { openDurableStorage } from "../src/agent/durable.ts"
import { createHostModelRuntime, modelRuntimeOptions } from "../src/auth.ts"
import { createTriage } from "../src/gateways/fluxer/triage.ts"
import { resolveChatModel } from "../src/helper.ts"
import { buildHistoryTool } from "../src/tools/history.ts"

const HOST_PACKAGE_JSON = fileURLToPath(
  new URL("../package.json", import.meta.url),
)

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "blitzcrank-test-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function makeReadOnlyModelsFile(content: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "blitzcrank-models-"))
  const file = path.join(dir, "models.json")
  await writeFile(file, content)
  await chmod(file, 0o444)
  await chmod(dir, 0o555)
  cleanups.push(async () => {
    await chmod(dir, 0o755)
    await chmod(file, 0o644)
    await rm(dir, { recursive: true, force: true })
  })
  return file
}

function withEnv(
  overrides: Readonly<Record<string, string | undefined>>,
): void {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) {
      delete process.env[key]
      continue
    }
    process.env[key] = value
  }
  cleanups.push(() => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key]
        continue
      }
      process.env[key] = value
    }
  })
}

function assertNoDuplicateModels(runtime: ModelRuntime): void {
  const seen = new Set<string>()
  for (const model of runtime.getAllModels()) {
    const key = `${getModelType(model)}\0${model.provider}\0${model.id}`
    assert.equal(seen.has(key), false, `Duplicate catalog model: ${key}`)
    seen.add(key)
  }
}

test("Pi SDK packages stay pinned exact and in lockstep", async () => {
  const manifest = JSON.parse(await readFile(HOST_PACKAGE_JSON, "utf8")) as {
    dependencies: Record<string, string>
  }
  const piDeps = Object.entries(manifest.dependencies).filter(([name]) =>
    name.startsWith("@earendil-works/"),
  )
  assert.ok(piDeps.length > 0)
  const versions = new Set<string>()
  for (const [name, version] of piDeps) {
    assert.match(
      version,
      /^\d+\.\d+\.\d+$/,
      `${name} must use an exact version pin, got ${version}`,
    )
    versions.add(version)
  }
  assert.equal(
    versions.size,
    1,
    `All @earendil-works/* dependencies must share one version, got ${[...versions].join(", ")}`,
  )
})

test("parseModelSpec parses thinking suffixes and rejects malformed specs", () => {
  assert.deepEqual(parseModelSpec("openai/gpt-6.3-astra:medium"), {
    provider: "openai",
    modelId: "gpt-6.3-astra",
    thinkingLevel: "medium",
  })
  assert.deepEqual(parseModelSpec("openai/gpt-6.3-astra"), {
    provider: "openai",
    modelId: "gpt-6.3-astra",
    thinkingLevel: "medium",
  })
  assert.deepEqual(parseModelSpec("openai/gpt-6-luna:off"), {
    provider: "openai",
    modelId: "gpt-6-luna",
    thinkingLevel: "off",
  })
  assert.throws(() => parseModelSpec("gpt-6.3-astra"))
  assert.throws(() => parseModelSpec("/gpt-6.3-astra"))
  assert.throws(() => parseModelSpec("openai/"))
})

test("modelRuntimeOptions enforces offline reproducible catalog defaults", async () => {
  const dir = await makeTempDir()
  const options = modelRuntimeOptions({ dataDir: dir })
  assert.equal(options.authPath, path.join(dir, "auth.json"))
  assert.equal(options.modelsPath, null)
  assert.equal(options.allowModelNetwork, false)
  assert.ok(options.modelsStore instanceof InMemoryModelsStore)
})

test("built-in catalog supports openai/gpt-6.3-astra:medium with no duplicate models", async () => {
  const dir = await makeTempDir()
  withEnv({ OPENAI_API_KEY: "sk-test-offline" })
  const runtime = await createHostModelRuntime({ dataDir: dir })
  assertNoDuplicateModels(runtime)

  const astra = resolveModel(runtime, "openai/gpt-6.3-astra:medium")
  assert.equal(astra.provider, "openai")
  assert.equal(astra.id, "gpt-6.3-astra")
  assert.equal(astra.api, "openai-responses")
  assert.equal(astra.reasoning, true)
  assert.deepEqual(astra.input, ["text", "image"])
  assert.equal(astra.thinkingLevelMap?.medium, "medium")
  assert.equal(astra.thinkingLevelMap?.off, null)

  const codexAstra = resolveModel(runtime, "openai-codex/gpt-6.3-astra:medium")
  assert.equal(codexAstra.provider, "openai-codex")
  assert.equal(codexAstra.id, "gpt-6.3-astra")

  const resolved = resolveChatModel(
    runtime,
    "openai/gpt-6.3-astra:medium",
    "BLITZCRANK_MODEL",
  )
  assert.equal(resolved.model.id, "gpt-6.3-astra")
  assert.deepEqual(resolved.thinking, { reasoning: "medium" })

  assert.throws(
    () => createTriage(runtime, "openai/gpt-6.3-astra"),
    /is a chat model; triage needs a classifier/,
  )
})

test("chat and classifier resolution stay distinct including Luna Decisions", async () => {
  const dir = await makeTempDir()
  withEnv({
    OPENAI_API_KEY: "sk-test-offline",
    OPENCODE_API_KEY: "oc-test-offline",
  })
  const runtime = await createHostModelRuntime({ dataDir: dir })

  const lunaChat = resolveChatModel(
    runtime,
    "openai/gpt-6-luna:off",
    "BLITZCRANK_HELPER_MODEL",
  )
  assert.equal(lunaChat.model.api, "openai-responses")
  assert.deepEqual(lunaChat.thinking, {})

  const lunaDecisions = runtime.getModelOfType(
    "classifier",
    "openai",
    "gpt-6-luna",
  )
  assert.ok(lunaDecisions)
  assert.equal(lunaDecisions.api, "openai-decisions")
  assert.equal(typeof createTriage(runtime, "openai/gpt-6-luna"), "function")

  const availableOpenAiChat = await runtime.getAvailable("openai")
  assert.ok(availableOpenAiChat.some((model) => model.id === "gpt-6.3-astra"))
  assert.ok(availableOpenAiChat.some((model) => model.id === "gpt-6-luna"))
  const availableOpenAiClassifiers = await runtime.getAvailableOfType(
    "classifier",
    "openai",
  )
  assert.ok(
    availableOpenAiClassifiers.some(
      (model) => model.id === "gpt-6-luna" && model.api === "openai-decisions",
    ),
  )

  const opencodeLuna = runtime.getModelOfType(
    "classifier",
    "opencode",
    "gpt-6-luna-decision",
  )
  assert.ok(opencodeLuna)
  assert.equal(opencodeLuna.api, "typesafe-system-one")
  assert.equal(
    typeof createTriage(runtime, "opencode/gpt-6-luna-decision"),
    "function",
  )
  assert.equal(
    typeof createTriage(runtime, "opencode-go/gpt-6-luna-decision"),
    "function",
  )
  assert.equal(typeof createTriage(runtime, "opencode/jev-1.13"), "function")
  assert.equal(typeof createTriage(runtime, "opencode/jev-1.14"), "function")

  assert.throws(
    () =>
      resolveChatModel(
        runtime,
        "opencode/gpt-6-luna-decision",
        "BLITZCRANK_MODEL",
      ),
    /is a classifier; it needs a chat model/,
  )
})

test("startup resolution rejects missing provider credentials", async () => {
  const dir = await makeTempDir()
  withEnv({ OPENAI_API_KEY: undefined, OPENCODE_API_KEY: undefined })
  const runtime = await createHostModelRuntime({ dataDir: dir })

  assert.throws(
    () =>
      resolveChatModel(
        runtime,
        "openai/gpt-6.3-astra:medium",
        "BLITZCRANK_MODEL",
      ),
    /has no credentials/,
  )
  assert.throws(
    () => createTriage(runtime, "openai/gpt-6-luna"),
    /has no credentials/,
  )
})

test("custom BLITZCRANK_MODELS_PATH preserves built-in chat, Luna Decisions, and avoids duplicates", async () => {
  const dir = await makeTempDir()
  // Simulate a read-only Nix store config path.
  const modelsPath = await makeReadOnlyModelsFile(
    JSON.stringify({
      providers: {
        openai: {
          baseUrl: "https://proxy.example.invalid/v1",
          modelOverrides: {
            "gpt-6.3-astra": { contextWindow: 400000 },
          },
          models: [
            {
              id: "gpt-6.3-astra",
              api: "openai-responses",
              reasoning: true,
              input: ["text", "image"],
              contextWindow: 272000,
              maxTokens: 128000,
            },
            {
              id: "gpt-6.3-astra-preview",
              api: "openai-responses",
              reasoning: true,
              input: ["text", "image"],
              contextWindow: 272000,
              maxTokens: 128000,
            },
          ],
        },
        "local-vllm": {
          baseUrl: "http://127.0.0.1:8000/v1",
          api: "openai-completions",
          apiKey: "dummy-key",
          models: [{ id: "qwen-local" }],
        },
      },
    }),
  )
  withEnv({ OPENAI_API_KEY: "sk-test-offline" })
  const runtime = await createHostModelRuntime({ dataDir: dir, modelsPath })
  assertNoDuplicateModels(runtime)

  const astra = resolveChatModel(
    runtime,
    "openai/gpt-6.3-astra:medium",
    "BLITZCRANK_MODEL",
  )
  assert.equal(astra.model.baseUrl, "https://proxy.example.invalid/v1")
  assert.equal(astra.model.contextWindow, 400000)

  const customOpenAi = resolveChatModel(
    runtime,
    "openai/gpt-6.3-astra-preview:medium",
    "BLITZCRANK_MODEL",
  )
  assert.equal(customOpenAi.model.baseUrl, "https://proxy.example.invalid/v1")

  const localModel = resolveChatModel(
    runtime,
    "local-vllm/qwen-local:off",
    "BLITZCRANK_HELPER_MODEL",
  )
  assert.equal(localModel.model.api, "openai-completions")

  const lunaChat = resolveChatModel(
    runtime,
    "openai/gpt-6-luna:off",
    "BLITZCRANK_HELPER_MODEL",
  )
  assert.equal(lunaChat.model.api, "openai-responses")
  assert.equal(lunaChat.model.baseUrl, "https://proxy.example.invalid/v1")

  const lunaDecisions = runtime.getModelOfType(
    "classifier",
    "openai",
    "gpt-6-luna",
  )
  assert.ok(lunaDecisions)
  assert.equal(lunaDecisions.api, "openai-decisions")
  assert.equal(lunaDecisions.baseUrl, "https://proxy.example.invalid/v1")
  assert.equal(typeof createTriage(runtime, "openai/gpt-6-luna"), "function")
})

test("createHostModelRuntime fails fast on malformed BLITZCRANK_MODELS_PATH", async () => {
  const dir = await makeTempDir()
  const modelsPath = path.join(dir, "broken-models.json")
  await writeFile(modelsPath, "{ not valid json")
  await assert.rejects(
    () => createHostModelRuntime({ dataDir: dir, modelsPath }),
    /Invalid model configuration/,
  )
})

test("thread_history_search reads Durable SQLite schema v3 transcripts", async () => {
  const dir = await makeTempDir()
  const sessionsDir = path.join(dir, "sessions")
  const sessionFile = path.join(sessionsDir, "thread-v3.sqlite")
  const runtime = await createHostModelRuntime({ dataDir: dir })
  const storage = await openDurableStorage(sessionFile)
  const harness = await Harness.open(
    storage,
    { models: runtime, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )
  await harness.root(BACKGROUND_CONTEXT)
  await harness.commit(async (tx) => {
    await tx.appendEntry(UserEntry, ROOT_CONVERSATION_ID, {
      model: [
        {
          role: "user",
          content: "Crystal Lake episode 6 has wrong audio",
          timestamp: Date.now(),
        },
      ],
    })
    await tx.appendEntry(AssistantEntry, ROOT_CONVERSATION_ID, {
      model: [
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Replaced the mislabelled Crystal Lake release.",
            },
          ],
          api: "openai-responses",
          provider: "openai",
          model: "gpt-6.3-astra",
          usage: {
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        },
      ],
    })
  }, BACKGROUND_CONTEXT)
  await harness.close(BACKGROUND_CONTEXT)

  const db = new Database(sessionFile, { readonly: true })
  const schema = db
    .query<{ version: number }, []>(
      "SELECT version FROM durable_schema WHERE singleton = 1",
    )
    .get()
  db.close()
  assert.equal(schema?.version, 3)

  const tool = buildHistoryTool(sessionsDir, { current: undefined })
  const result = await tool.execute(
    { query: "crystal lake" },
    {} as ToolExecutionApi,
    BACKGROUND_CONTEXT,
  )
  assert.equal(result.kind, undefined)
  if (result.kind !== undefined) return
  const text = (result.output ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
  const payload = JSON.parse(text) as {
    skipped: number
    results: Array<{ snippet: string }>
  }
  assert.equal(payload.skipped, 0)
  assert.equal(payload.results.length, 1)
  assert.match(payload.results[0]!.snippet, /Crystal Lake/i)
})

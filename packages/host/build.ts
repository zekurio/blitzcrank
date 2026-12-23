import { existsSync } from "node:fs"
import { readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"

const root = import.meta.dir
const outdir = path.join(root, "dist")
const srcDir = path.join(root, "src")

await rm(outdir, { recursive: true, force: true })

// Narrow `@earendil-works/pi-coding-agent` to `core/model-runtime.js` (~3.5 MB
// of interactive TUI/highlight.js/mermaid/photon WASM dropped) and narrow
// `@earendil-works/pi-durable/tools` to `tools/read.js` (drops bash/edit/write
// and the `diff` library, since the host never enables write tools).
const codingAgentEntry = Bun.resolveSync(
  "@earendil-works/pi-coding-agent",
  srcDir,
)
const modelRuntimePath = path.join(
  path.dirname(codingAgentEntry),
  "core/model-runtime.js",
)
const durableEntry = Bun.resolveSync("@earendil-works/pi-durable", srcDir)
const durableReadToolPath = path.join(
  path.dirname(durableEntry),
  "tools/read.js",
)

const piAiEntry = Bun.resolveSync("@earendil-works/pi-ai", srcDir)
const piAiDistDir = path.dirname(piAiEntry)
const piAiRequire = createRequire(piAiEntry)

const codemodeEntry = Bun.resolveSync("@earendil-works/pi-codemode", srcDir)
const quickJsWasmPath = createRequire(codemodeEntry).resolve(
  "quickjs-wasi/quickjs.wasm",
)

const typeboxValuePath = Bun.resolveSync("typebox/value", srcDir)
const providerScopePath = path.join(srcDir, "provider-scope.ts")

const OAUTH_FLOWS: ReadonlyArray<{
  loader: string
  bundledKey: string
  file: string
  exportName: string
  callWithArg?: boolean
}> = [
  {
    loader: "loadAnthropicOAuth",
    bundledKey: "anthropic",
    file: "anthropic.js",
    exportName: "anthropicOAuth",
  },
  {
    loader: "loadOpenAICodexOAuth",
    bundledKey: "openaiCodex",
    file: "openai-codex.js",
    exportName: "openaiCodexOAuth",
  },
  {
    loader: "loadOpenAIChatGPTOAuth",
    bundledKey: "openaiChatGPT",
    file: "openai-chatgpt.js",
    exportName: "openaiChatGPTOAuth",
  },
  {
    loader: "loadGitHubCopilotOAuth",
    bundledKey: "githubCopilot",
    file: "github-copilot.js",
    exportName: "githubCopilotOAuth",
  },
  {
    loader: "loadGoogleAiUltraOAuth",
    bundledKey: "googleAiUltra",
    file: "google-ai-ultra.js",
    exportName: "createGoogleAiUltraOAuth",
    callWithArg: true,
  },
  {
    loader: "loadOpenRouterOAuth",
    bundledKey: "openrouter",
    file: "openrouter.js",
    exportName: "openRouterOAuth",
  },
  {
    loader: "loadKimiCodingOAuth",
    bundledKey: "kimiCoding",
    file: "kimi-coding.js",
    exportName: "kimiCodingOAuth",
  },
  {
    loader: "loadMetaOAuth",
    bundledKey: "meta",
    file: "meta.js",
    exportName: "metaOAuth",
  },
  {
    loader: "loadXaiOAuth",
    bundledKey: "xai",
    file: "xai.js",
    exportName: "xaiOAuth",
  },
  {
    loader: "loadRadiusOAuth",
    bundledKey: "radius",
    file: "radius.js",
    exportName: "createRadiusOAuth",
    callWithArg: true,
  },
]

interface BuiltinProviderSpec {
  id: string
  fnName: string
  srcPath: string
}

async function discoverBuiltinProviders(): Promise<BuiltinProviderSpec[]> {
  const allPath = path.join(piAiDistDir, "providers/all.js")
  const allSrc = await readFile(allPath, "utf8")
  const importMap = new Map<string, string>()
  for (const match of allSrc.matchAll(
    /import\s*\{\s*(\w+)\s*\}\s*from\s*"(\.\/[^"]+)"/g,
  )) {
    importMap.set(match[1]!, match[2]!)
  }
  const specs: BuiltinProviderSpec[] = []
  for (const match of allSrc.matchAll(/(\w+Provider)\(\)/g)) {
    const fnName = match[1]!
    const rel = importMap.get(fnName)
    if (rel === undefined) continue
    const srcPath = path.join(piAiDistDir, "providers", rel)
    const mod = (await import(srcPath)) as Record<string, () => { id: string }>
    const provider = mod[fnName]!()
    specs.push({ id: provider.id, fnName, srcPath })
  }
  return specs
}

const builtinProviders = await discoverBuiltinProviders()
const manifestJson = JSON.parse(
  await readFile(
    path.join(piAiDistDir, "providers/data/.manifest.json"),
    "utf8",
  ),
) as { generatedAt?: string }
const generatedAtMs = manifestJson.generatedAt
  ? Date.parse(manifestJson.generatedAt)
  : Number.NaN

function generateOAuthLoadShim(): string {
  const lines = [
    "let bundledLoaders;",
    "export function registerBundledOAuthFlowLoaders(loaders) { bundledLoaders = loaders; }",
  ]
  for (const flow of OAUTH_FLOWS) {
    const abs = path.join(piAiDistDir, "auth/oauth", flow.file)
    const req = `require(${JSON.stringify(abs)})`
    if (flow.callWithArg) {
      lines.push(
        `export const ${flow.loader} = async (arg) => bundledLoaders ? bundledLoaders.${flow.bundledKey}(arg) : ${req}.${flow.exportName}(arg);`,
      )
    } else {
      lines.push(
        `export const ${flow.loader} = async () => bundledLoaders ? bundledLoaders.${flow.bundledKey}() : ${req}.${flow.exportName};`,
      )
    }
  }
  return lines.join("\n")
}

/**
 * Minimal `@earendil-works/pi-ai/compat` shim for `provider-composer.js`.
 * Upstream `compat.js` eagerly instantiates `builtinModels()` (all 43 providers
 * + 1.08 MB JSON) at module evaluation time solely to serve legacy `stream()`,
 * whereas `provider-composer.js` only reads `getApiProvider`,
 * `getClassifierApiProvider`, and `getImagesApiProvider`.
 */
function generateCompatShim(): string {
  const apiImports = [
    [
      "anthropic-messages",
      "anthropicMessagesApi",
      "anthropic-messages.lazy.js",
    ],
    [
      "openai-completions",
      "openAICompletionsApi",
      "openai-completions.lazy.js",
    ],
    ["openai-responses", "openAIResponsesApi", "openai-responses.lazy.js"],
    [
      "openai-codex-responses",
      "openAICodexResponsesApi",
      "openai-codex-responses.lazy.js",
    ],
    [
      "azure-openai-responses",
      "azureOpenAIResponsesApi",
      "azure-openai-responses.lazy.js",
    ],
    [
      "google-generative-ai",
      "googleGenerativeAIApi",
      "google-generative-ai.lazy.js",
    ],
    ["google-vertex", "googleVertexApi", "google-vertex.lazy.js"],
    [
      "google-interactions",
      "googleInteractionsApi",
      "google-interactions.lazy.js",
    ],
    [
      "mistral-conversations",
      "mistralConversationsApi",
      "mistral-conversations.lazy.js",
    ],
    [
      "bedrock-converse-stream",
      "bedrockConverseStreamApi",
      "bedrock-converse-stream.lazy.js",
    ],
    ["pi-messages", "piMessagesApi", "pi-messages.lazy.js"],
  ] as const

  const imports = apiImports.map(
    ([, fn, file]) =>
      `import { ${fn} } from ${JSON.stringify(path.join(piAiDistDir, "api", file))};`,
  )
  const entries = apiImports.map(
    ([api, fn]) => `  [${JSON.stringify(api)}, ${fn}],`,
  )
  const extra: string[] = []
  const classifierRegistryPath = path.join(
    piAiDistDir,
    "classifier-api-registry.js",
  )
  const classifierBuiltinsPath = path.join(
    piAiDistDir,
    "providers/classifiers/register-builtins.js",
  )
  if (
    existsSync(classifierRegistryPath) &&
    existsSync(classifierBuiltinsPath)
  ) {
    extra.push(
      "let classifierApisReady = false;",
      "export function getClassifierApiProvider(api) {",
      "  if (!classifierApisReady) {",
      `    require(${JSON.stringify(classifierBuiltinsPath)});`,
      "    classifierApisReady = true;",
      "  }",
      `  return require(${JSON.stringify(classifierRegistryPath)}).getClassifierApiProvider(api);`,
      "}",
    )
  }
  const imagesRegistryPath = path.join(piAiDistDir, "images-api-registry.js")
  const imagesBuiltinsPath = path.join(
    piAiDistDir,
    "providers/images/register-builtins.js",
  )
  if (existsSync(imagesRegistryPath) && existsSync(imagesBuiltinsPath)) {
    extra.push(
      "let imageApisReady = false;",
      "export function getImagesApiProvider(api) {",
      "  if (!imageApisReady) {",
      `    require(${JSON.stringify(imagesBuiltinsPath)});`,
      "    imageApisReady = true;",
      "  }",
      `  return require(${JSON.stringify(imagesRegistryPath)}).getImagesApiProvider(api);`,
      "}",
    )
  }
  return [
    ...imports,
    "const factories = new Map([",
    ...entries,
    "]);",
    "const cache = new Map();",
    "export function getApiProvider(api) {",
    "  const cached = cache.get(api);",
    "  if (cached !== undefined) return cached;",
    "  const factory = factories.get(api);",
    "  if (factory === undefined) return undefined;",
    "  const streams = factory();",
    "  const provider = { api, stream: streams.stream, streamSimple: streams.streamSimple };",
    "  cache.set(api, provider);",
    "  return provider;",
    "}",
    ...extra,
  ].join("\n")
}

/**
 * Lazy `@earendil-works/pi-ai/providers/all` catalog. Each built-in provider
 * stays inside a lazy CJS `require()` factory in `/$bunfs` and is only
 * evaluated when requested by `withProviderFilter` (or all when unscoped).
 */
function generateProvidersAllShim(): string {
  const googleUltraPath = path.join(piAiDistDir, "providers/google-ai-ultra.js")
  const radiusPath = path.join(piAiDistDir, "providers/radius.js")
  const loaders = builtinProviders.map(
    (spec) =>
      `  [${JSON.stringify(spec.id)}, () => require(${JSON.stringify(spec.srcPath)}).${spec.fnName}()],`,
  )
  return [
    `import { activeProviderFilter } from ${JSON.stringify(providerScopePath)};`,
    `import { googleAiUltraProvider } from ${JSON.stringify(googleUltraPath)};`,
    "export { googleAiUltraProvider };",
    `export function radiusProvider(options) { return require(${JSON.stringify(radiusPath)}).radiusProvider(options); }`,
    `export function getBuiltinModelDataGeneratedAt() { return ${Number.isNaN(generatedAtMs) ? "undefined" : String(generatedAtMs)}; }`,
    "const LOADERS = [",
    ...loaders,
    "];",
    "export function builtinProviders() {",
    "  const filter = activeProviderFilter();",
    "  if (filter === undefined) return LOADERS.map(([, load]) => load());",
    "  const out = [];",
    "  for (const [id, load] of LOADERS) {",
    "    if (filter.has(id)) out.push(load());",
    "  }",
    "  return out;",
    "}",
  ].join("\n")
}

const hostCompilePlugin: Bun.BunPlugin = {
  name: "host-compile-opt",
  setup(build) {
    // `effect/dist/ConfigProvider.js` checks `import.meta?.env` for Vite; in
    // CJS bytecode mode that syntax aborts JSC bytecode compilation.
    build.onLoad(
      { filter: /\/effect\/dist\/ConfigProvider\.js$/ },
      async (args) => ({
        contents: (await readFile(args.path, "utf8")).replaceAll(
          "import.meta?.env",
          "undefined",
        ),
        loader: "js",
      }),
    )

    // Store the 45 built-in provider JSON catalogs as minified `JSON.parse(...)`
    // strings rather than JS object-literal ASTs so JSC does not compile
    // ~50k object-literal opcodes into the binary's startup bytecode header.
    build.onLoad(
      { filter: /\/pi-ai\/dist\/providers\/data\/[^.]+\.json$/ },
      async (args) => {
        const minified = JSON.stringify(
          JSON.parse(await readFile(args.path, "utf8")),
        )
        return {
          contents: `export default JSON.parse(${JSON.stringify(minified)});`,
          loader: "js",
        }
      },
    )

    // Narrow heavy barrels.
    build.onResolve({ filter: /^@earendil-works\/pi-coding-agent$/ }, () => ({
      path: modelRuntimePath,
    }))
    build.onResolve({ filter: /^@earendil-works\/pi-durable\/tools$/ }, () => ({
      path: durableReadToolPath,
    }))

    // Deduplicate `typebox` (pi-* depends on 1.3.x while host uses 1.4.x).
    // Replace `typebox/compile` (used once at startup by `model-config.js`)
    // with direct `typebox/value` Check/Errors to skip ~8 ms JIT codegen.
    build.onResolve({ filter: /^typebox\/compile$/ }, () => ({
      path: "virtual:typebox-compile-shim",
      namespace: "host-shim",
    }))
    build.onLoad(
      { filter: /^virtual:typebox-compile-shim$/, namespace: "host-shim" },
      () => ({
        contents: [
          `import { Check, Errors } from ${JSON.stringify(typeboxValuePath)};`,
          "export function Compile(schema) {",
          "  return {",
          "    Check: (value) => Check(schema, value),",
          "    Errors: (value) => [...Errors(schema, value)],",
          "  };",
          "}",
        ].join("\n"),
        loader: "js",
      }),
    )
    build.onResolve({ filter: /^typebox(\/.*)?$/ }, (args) => ({
      path: Bun.resolveSync(args.path, srcDir),
    }))

    // Resolve heavy provider SDKs to their native CJS entrypoints so lazy
    // `require()` inside API modules keeps `new OpenAI(...)` constructors clean.
    build.onResolve(
      { filter: /^(openai|@anthropic-ai\/sdk|@google\/genai)$/ },
      (args) => ({ path: piAiRequire.resolve(args.path) }),
    )

    // Keep CLI subcommands (`server`, `run`, `auth`) inside lazy CJS `require()`
    // factories so `--help` and `auth status` never evaluate Durable/Fluxer.
    build.onLoad({ filter: /\/src\/cli\.ts$/ }, async (args) => {
      const source = await readFile(args.path, "utf8")
      const rewritten = source
        .replace(
          'const server = await import("./index.ts")',
          'const server = require("./index.ts")',
        )
        .replace(
          'const host = await import("./index.ts")',
          'const host = require("./index.ts")',
        )
        .replace(
          'const auth = await import("./auth.ts")',
          'const auth = require("./auth.ts")',
        )
      return { contents: rewritten, loader: "ts" }
    })

    // Defer evaluating `codemode-runtime.ts` (InlineCodemodeSandbox +
    // quickjs-wasi) until the first `codemode` tool call actually executes.
    build.onLoad({ filter: /\/src\/agent\/durable\.ts$/ }, async (args) => {
      const source = await readFile(args.path, "utf8")
      const rewritten = source.replace(
        'import { createInlineCodemodeSandbox } from "./codemode-runtime.ts"',
        'const createInlineCodemodeSandbox = (timeoutMs: number) => require("./codemode-runtime.ts").createInlineCodemodeSandbox(timeoutMs)',
      )
      return { contents: rewritten, loader: "ts" }
    })

    // Embed `quickjs.wasm` directly in `/$bunfs` via Bun's file asset loader.
    build.onLoad(
      { filter: /\/src\/agent\/codemode-runtime\.ts$/ },
      async (args) => {
        const source = await readFile(args.path, "utf8")
        const rewritten =
          `import embeddedQuickJsWasm from ${JSON.stringify(quickJsWasmPath)} with { type: "file" };\n` +
          source.replace(
            "function resolveQuickJsWasmPath(): string | undefined {",
            "function resolveQuickJsWasmPath(): string | undefined { if (embeddedQuickJsWasm) return embeddedQuickJsWasm;",
          )
        return { contents: rewritten, loader: "ts" }
      },
    )

    // Keep all 19 `pi-ai/dist/api/*.lazy.js` implementations behind lazy CJS
    // `require()` factories so unused provider APIs and SDKs never evaluate.
    build.onLoad(
      { filter: /\/pi-ai\/dist\/api\/.+\.lazy\.js$/ },
      async (args) => {
        const source = await readFile(args.path, "utf8")
        const rewritten = source
          .replaceAll(
            /import\("\.\/([^"]+)\.js"\)/g,
            (_, name: string) =>
              `Promise.resolve(require(${JSON.stringify(path.join(piAiDistDir, "api", `${name}.js`))}))`,
          )
          .replaceAll(
            /importNodeOnlyApi\("\.\/([^"]+)\.(?:js|ts)"\)/g,
            (_, name: string) =>
              `Promise.resolve(require(${JSON.stringify(path.join(piAiDistDir, "api", `${name}.js`))}))`,
          )
        return { contents: rewritten, loader: "js" }
      },
    )

    // Keep all 10 OAuth login flows behind lazy CJS `require()` factories so
    // `auth login` works self-contained from `/$bunfs` with zero startup cost.
    build.onLoad({ filter: /\/pi-ai\/dist\/auth\/oauth\/load\.js$/ }, () => ({
      contents: generateOAuthLoadShim(),
      loader: "js",
    }))

    // Replace eager `compat.js`, `providers/all.js`, and `providers/openrouter.js`
    // with lazy CJS `require()` loaders scoped by `withProviderFilter`.
    build.onResolve({ filter: /^@earendil-works\/pi-ai\/compat$/ }, () => ({
      path: "virtual:pi-ai-compat-shim",
      namespace: "host-shim",
    }))
    build.onLoad(
      { filter: /^virtual:pi-ai-compat-shim$/, namespace: "host-shim" },
      () => ({ contents: generateCompatShim(), loader: "js" }),
    )

    build.onResolve(
      { filter: /^@earendil-works\/pi-ai\/providers\/all$/ },
      () => ({
        path: "virtual:pi-ai-providers-all-shim",
        namespace: "host-shim",
      }),
    )
    build.onLoad(
      {
        filter: /^virtual:pi-ai-providers-all-shim$/,
        namespace: "host-shim",
      },
      () => ({ contents: generateProvidersAllShim(), loader: "js" }),
    )

    build.onResolve(
      { filter: /^@earendil-works\/pi-ai\/providers\/openrouter$/ },
      () => ({
        path: "virtual:pi-ai-openrouter-shim",
        namespace: "host-shim",
      }),
    )
    build.onLoad(
      { filter: /^virtual:pi-ai-openrouter-shim$/, namespace: "host-shim" },
      () => ({
        contents: `export async function personalizeOpenRouterCatalog(...args) { return require(${JSON.stringify(path.join(piAiDistDir, "providers/openrouter.js"))}).personalizeOpenRouterCatalog(...args); }`,
        loader: "js",
      }),
    )
  },
}

// Compile to a standalone native bytecode executable (`dist/blitzcrank`) with
// every lazy module, provider, API, OAuth flow, SDK, and `quickjs.wasm` inside
// `/$bunfs`. Eliminates filesystem walks and `/nix/store` getdents64 on NixOS.
const result = await Bun.build({
  entrypoints: [path.join(srcDir, "cli.ts")],
  compile: {
    outfile: path.join(outdir, "blitzcrank"),
    autoloadDotenv: false,
    autoloadBunfig: false,
    autoloadPackageJson: false,
  },
  target: "bun",
  format: "cjs",
  minify: true,
  bytecode: true,
  plugins: [hostCompilePlugin],
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
for (const log of result.logs) {
  if (log.level === "error") {
    console.error(log)
    process.exit(1)
  }
}

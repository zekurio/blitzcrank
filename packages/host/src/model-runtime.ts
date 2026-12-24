import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai"
import {
  ModelRuntime,
  type CreateModelRuntimeOptions,
} from "@earendil-works/pi-coding-agent"

import { withProviderFilter } from "./provider-scope.ts"

interface RuntimePaths {
  modelsPath?: string | undefined
}

/** The host's own settings for the SDK, never ambient Pi files. */
export function modelRuntimeOptions(paths: RuntimePaths) {
  return {
    // Always empty: with nothing stored, a provider's API key can only come
    // from the environment, and no OAuth login exists to be used.
    credentials: new InMemoryCredentialStore(),
    modelsPath: paths.modelsPath ? resolve(paths.modelsPath) : null,
    // A custom models.json may be read-only, including in the Nix store.
    modelsStore: new InMemoryModelsStore(),
    // Keep catalogs pinned to the installed @earendil-works/pi-ai release (plus
    // any explicit BLITZCRANK_MODELS_PATH) so startup is reproducible offline.
    allowModelNetwork: false,
  } satisfies CreateModelRuntimeOptions
}

export interface CreateHostModelRuntimeOptions {
  /**
   * Provider IDs the caller can actually invoke. When set, bundled builds only
   * load matching built-in provider catalogs (plus any provider keys present in
   * `modelsPath`). Omit to load the full built-in catalog.
   */
  providers?: readonly string[] | undefined
}

/**
 * Reads provider IDs declared in a JSON `modelsPath` so overlays on built-in
 * providers always load their base provider. Returns `undefined` when the file
 * exists but is not plain JSON (e.g. JSONC or syntax error) so the full
 * catalog loads and `ModelConfig.load` produces the exact diagnostic.
 */
async function configuredModelsProviders(
  modelsPath: string | null,
): Promise<string[] | undefined> {
  if (modelsPath === null) return []
  const text = await readFile(modelsPath, "utf8").then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) =>
      isFileError(error, "ENOENT")
        ? { ok: true as const, value: null }
        : { ok: false as const },
  )
  if (!text.ok) return undefined
  if (text.value === null) return []
  return Promise.resolve(text.value)
    .then((raw) => JSON.parse(raw) as unknown)
    .then((parsed) => {
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        !("providers" in parsed)
      ) {
        return []
      }
      const providers = (parsed as { providers?: unknown }).providers
      if (
        typeof providers !== "object" ||
        providers === null ||
        Array.isArray(providers)
      ) {
        return []
      }
      return Object.keys(providers)
    })
    .then(undefined, () => undefined)
}

async function resolveProviderFilter(
  providers: readonly string[] | undefined,
  modelsPath: string | null,
): Promise<ReadonlySet<string> | undefined> {
  if (providers === undefined) return undefined
  const fromModels = await configuredModelsProviders(modelsPath)
  if (fromModels === undefined) return undefined
  return new Set([...providers, ...fromModels])
}

/** Load the host's model runtime, failing startup on a broken BLITZCRANK_MODELS_PATH. */
export async function createHostModelRuntime(
  paths: RuntimePaths,
  options?: CreateHostModelRuntimeOptions,
): Promise<ModelRuntime> {
  const runtimeOptions = modelRuntimeOptions(paths)
  const filter = await resolveProviderFilter(
    options?.providers,
    runtimeOptions.modelsPath,
  )
  const runtime = await withProviderFilter(filter, () =>
    ModelRuntime.create(runtimeOptions),
  )
  const configError = runtime.getError()
  if (configError) {
    throw new Error(`Invalid model configuration: ${configError}`)
  }
  return runtime
}

function isFileError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

/**
 * Environment variables the SDK takes in place of an API key. They carry a
 * login, a subscription's among them, so the host refuses them.
 */
const LOGIN_TOKENS: ReadonlySet<string> = new Set([
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "COPILOT_GITHUB_TOKEN",
])

/**
 * Fails startup unless the provider of the model in `variable` has an API
 * key. A subscription-only provider never has one.
 */
export function requireApiKey(
  runtime: ModelRuntime,
  provider: string,
  spec: string,
  variable: string,
): void {
  const status = runtime.getProviderAuthStatus(provider)
  if (!status.configured) {
    throw new Error(
      `${variable} ${spec} has no credentials; set an API key for ${provider} in the environment or a key file. Subscription logins do not work`,
    )
  }
  if (status.label !== undefined && LOGIN_TOKENS.has(status.label)) {
    throw new Error(
      `${variable} ${spec} would use ${status.label}, which is a login and not an API key; unset it and use an API key`,
    )
  }
}

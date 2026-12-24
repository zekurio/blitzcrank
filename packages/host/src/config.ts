import path from "node:path"

import { loadKeyFiles } from "./api-keys.ts"

export interface McpConfig {
  /** Streamable HTTP endpoint, e.g. http://127.0.0.1:8485/mcp. */
  url: string
  /** Bearer token the server checks on every request. */
  token: string
}

/**
 * The host's own settings. The Fluxer gateway reads its own in
 * `gateways/fluxer/config.ts`, so none of them appear here.
 */
export interface Config {
  port: number
  /** How many threads may run at once. A thread never runs twice at once. */
  maxParallelRuns: number
  /** Persistent state (session transcripts) lives here. */
  dataDir: string
  /**
   * Required model for every run, e.g. "anthropic/claude-sonnet-4-5".
   * blitzcrank deliberately ships no built-in model default.
   */
  model: string
  /**
   * Required chat model for small text jobs outside a run, such as naming a
   * chat thread, as provider/model[:thinking]. No default, as for `model`.
   */
  helperModel: string
  /**
   * Required chat model that reviews each destructive write before it runs,
   * as provider/model[:thinking]. No default, as for `model`.
   */
  gateModel: string
  /**
   * Explicit pi models.json declaring custom providers. Only this path is
   * loaded; unset loads no models file rather than discovering one.
   */
  modelsPath: string | undefined
  /**
   * Fallback language of replies, for when no message of the reporter's shows
   * one, and the language of the host's own notices (default German, matching
   * the deployment).
   */
  language: string
  /** Allow the run model to search through its own provider. */
  webSearch: boolean
  /** The MCP server every agent-facing service read and write goes through. */
  mcp: McpConfig
}

/** A port that silently becomes NaN would bind nowhere useful. */
function number(
  name: string,
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined || value.trim() === "") return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative number, got "${value}"`)
  }
  return parsed
}

/** Zero would accept every event and run none of them. */
function maxParallelRuns(): number {
  const value = number(
    "BLITZCRANK_MAX_PARALLEL_RUNS",
    process.env.BLITZCRANK_MAX_PARALLEL_RUNS,
    4,
  )
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `BLITZCRANK_MAX_PARALLEL_RUNS must be a whole number of at least 1, got "${value}"`,
    )
  }
  return value
}

/**
 * The operator's model choices are mandatory: a built-in default would let
 * an upgrade silently change which model runs the deployment.
 */
function requiredModel(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`${name} must name a model, e.g. provider/model[:thinking]`)
  }
  return value
}

/**
 * The agent reaches Silo, Sonarr, Radarr, SABnzbd, Prowlarr, and media files
 * only through the MCP server, which also holds their credentials. Without it
 * every run could only fail, so both values are mandatory.
 */
function mcp(): McpConfig {
  const url = process.env.BLITZCRANK_MCP_URL
  const token = process.env.BLITZCRANK_MCP_TOKEN
  if (!url || !token) {
    throw new Error("BLITZCRANK_MCP_URL and BLITZCRANK_MCP_TOKEN are required")
  }
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    throw new Error(`BLITZCRANK_MCP_URL must be an http(s) URL, got "${url}"`)
  }
  return { url, token }
}

/** An API key alone never grants external search. */
function webSearch(): boolean {
  const value = process.env.BLITZCRANK_WEB_SEARCH ?? "false"
  if (value === "true") return true
  if (value === "false") return false
  throw new Error("BLITZCRANK_WEB_SEARCH must be true or false")
}

export function loadConfig(): Config {
  loadKeyFiles()
  return {
    port: number("BLITZCRANK_PORT", process.env.BLITZCRANK_PORT, 8484),
    maxParallelRuns: maxParallelRuns(),
    dataDir: path.join(process.env.BLITZCRANK_DATA_DIR ?? "data", "0.0.1"),
    model: requiredModel("BLITZCRANK_MODEL"),
    helperModel: requiredModel("BLITZCRANK_HELPER_MODEL"),
    gateModel: requiredModel("BLITZCRANK_GATE_MODEL"),
    modelsPath: process.env.BLITZCRANK_MODELS_PATH,
    language: process.env.BLITZCRANK_LANGUAGE ?? "German",
    webSearch: webSearch(),
    mcp: mcp(),
  }
}

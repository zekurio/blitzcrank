import path from "node:path"

export interface ServiceConfig {
  url: string
  apiKey: string
}

/**
 * Silo takes two keys. `apiKey` is an unscoped key of an admin account and
 * turns on the diagnose-and-fix tools; `requestApiKey` is a key of an
 * ordinary account with the `requests` scope and turns on the request tools.
 */
export interface SiloConfig {
  url: string
  apiKey: string | undefined
  requestApiKey: string | undefined
}

export interface Config {
  /** Bearer token the host presents on every `/mcp` request. */
  token: string
  host: string
  port: number
  silo: SiloConfig | undefined
  sonarr: ServiceConfig | undefined
  radarr: ServiceConfig | undefined
  sabnzbd: ServiceConfig | undefined
  /** Absolute roots the media tools may read. Empty disables them. */
  mediaRoots: string[]
}

type Env = Record<string, string | undefined>

export function loadConfig(env: Env = process.env): Config {
  const config: Config = {
    token: requiredToken(env),
    host: env.BLITZCRANK_MCP_HOST?.trim() || "127.0.0.1",
    port: integer(env, "BLITZCRANK_MCP_PORT", 8485, 0, 65_535),
    silo: silo(env),
    sonarr: service(env, "SONARR"),
    radarr: service(env, "RADARR"),
    sabnzbd: service(env, "SABNZBD"),
    mediaRoots: mediaRoots(env),
  }
  const services = [
    config.silo,
    config.sonarr,
    config.radarr,
    config.sabnzbd,
  ].filter((entry) => entry !== undefined)
  if (services.length === 0 && config.mediaRoots.length === 0) {
    throw new Error(
      "nothing to serve: set at least one <SERVICE>_URL and <SERVICE>_API_KEY pair, SILO_URL with a Silo key, or BLITZCRANK_MEDIA_ROOTS",
    )
  }
  return config
}

/** An empty token would authenticate every request that sends `Bearer `. */
function requiredToken(env: Env): string {
  const token = env.BLITZCRANK_MCP_TOKEN?.trim()
  if (!token) throw new Error("BLITZCRANK_MCP_TOKEN is required")
  return token
}

/** A pair with only one half set registers nothing. */
function service(env: Env, prefix: string): ServiceConfig | undefined {
  const url = env[`${prefix}_URL`]?.trim()
  const apiKey = env[`${prefix}_API_KEY`]?.trim()
  if (!url || !apiKey) return undefined
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    throw new Error(`${prefix}_URL must be an http(s) URL`)
  }
  return { url: url.replace(/\/+$/, ""), apiKey }
}

/**
 * `SILO_URL` with at least one of the two keys. The request key must differ
 * from the admin key: requests made with an admin's key skip the quota and
 * approval rule the request key exists to keep.
 */
function silo(env: Env): SiloConfig | undefined {
  const url = env.SILO_URL?.trim()
  const apiKey = env.SILO_API_KEY?.trim() || undefined
  const requestApiKey = env.SILO_REQUEST_API_KEY?.trim() || undefined
  if (!url || (apiKey === undefined && requestApiKey === undefined)) {
    return undefined
  }
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    throw new Error("SILO_URL must be an http(s) URL")
  }
  if (apiKey !== undefined && apiKey === requestApiKey) {
    throw new Error(
      "SILO_REQUEST_API_KEY must be a key of a non-admin account, not the SILO_API_KEY admin key",
    )
  }
  return { url: url.replace(/\/+$/, ""), apiKey, requestApiKey }
}

/** A port that silently becomes NaN would bind nowhere useful. */
function integer(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = env[name]
  if (value === undefined || value.trim() === "") return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(
      `${name} must be an integer between ${min} and ${max}, got "${value}"`,
    )
  }
  return parsed
}

/** `/` as a root would turn the media tools into a whole-host file reader. */
function mediaRoots(env: Env): string[] {
  const roots = (env.BLITZCRANK_MEDIA_ROOTS ?? "")
    .split(":")
    .map((root) => root.trim())
    .filter((root) => root !== "")
    .map((root) => path.normalize(root).replace(/(?<=.)\/+$/, ""))
  for (const root of roots) {
    if (!path.isAbsolute(root) || root === "/") {
      throw new Error(
        `BLITZCRANK_MEDIA_ROOTS entries must be absolute paths other than /, got "${root}"`,
      )
    }
  }
  return [...new Set(roots)]
}

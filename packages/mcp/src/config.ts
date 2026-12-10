import path from "node:path"

export interface ServiceConfig {
  url: string
  apiKey: string
}

/**
 * Silo uses one unscoped admin key (`SILO_API_KEY`). `publicUrl` is the
 * optional user-facing origin (`SILO_PUBLIC_URL`) used to build request links
 * without ever exposing an internal `SILO_URL`.
 */
export interface SiloConfig extends ServiceConfig {
  publicUrl: string | undefined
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
      "nothing to serve: set at least one <SERVICE>_URL and <SERVICE>_API_KEY pair or BLITZCRANK_MEDIA_ROOTS",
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
 * `SILO_URL` and `SILO_API_KEY`, plus an optional `SILO_PUBLIC_URL` for
 * user-facing links to Silo's request pages.
 */
function silo(env: Env): SiloConfig | undefined {
  const base = service(env, "SILO")
  if (base === undefined) return undefined
  return { ...base, publicUrl: publicUrl(env, "SILO_PUBLIC_URL") }
}

/** A user-facing http(s) base URL, with no credentials, query, or fragment. */
function publicUrl(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim()
  if (!raw) return undefined
  const parsed = URL.parse(raw)
  if (
    parsed === null ||
    !/^https?:$/.test(parsed.protocol) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(
      `${name} must be an http(s) URL without credentials, query, or fragment`,
    )
  }
  return raw.replace(/\/+$/, "")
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

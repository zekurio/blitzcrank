import { runMain } from "@effect/platform-bun/BunRuntime"
import { Cause, Effect, Exit } from "effect"

import manifest from "../package.json" with { type: "json" }
import { loadConfig, type Config } from "./config.ts"
import { buildMediaFramesTool } from "./media/frames.ts"
import { buildMediaProbeTool } from "./media/probe.ts"
import { startHttpServer } from "./server.ts"
import { buildProwlarrTools } from "./services/prowlarr/index.ts"
import { buildRadarrTools } from "./services/radarr/index.ts"
import { buildSabnzbdTools } from "./services/sabnzbd/index.ts"
import { buildSiloTools } from "./services/silo/index.ts"
import { buildSonarrTools } from "./services/sonarr/index.ts"
import { buildWritePreviewTool } from "./tools/preview.ts"
import type { ServerTool } from "./tools/tool.ts"

/**
 * Tools for the configured services only; the rest are never declared.
 * `write_preview` covers every write among them.
 */
function buildTools(config: Config): ServerTool[] {
  const tools = serviceTools(config)
  const preview = buildWritePreviewTool(tools)
  return preview === undefined ? tools : [...tools, preview]
}

function serviceTools(config: Config): ServerTool[] {
  return [
    ...(config.silo ? buildSiloTools(config.silo) : []),
    ...(config.sonarr ? buildSonarrTools(config.sonarr) : []),
    ...(config.radarr ? buildRadarrTools(config.radarr) : []),
    ...(config.sabnzbd ? buildSabnzbdTools(config.sabnzbd) : []),
    ...(config.prowlarr ? buildProwlarrTools(config.prowlarr) : []),
    ...(config.mediaRoots.length > 0
      ? [
          buildMediaProbeTool(config.mediaRoots),
          buildMediaFramesTool(config.mediaRoots),
        ]
      : []),
  ]
}

const main = Effect.gen(function* () {
  const config = loadConfig()
  const tools = buildTools(config)
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      startHttpServer({
        host: config.host,
        port: config.port,
        token: config.token,
        version: manifest.version,
        tools,
      }),
    ),
    (listener) =>
      Effect.sync(() => {
        console.log("[mcp] closing the listener")
      }).pipe(
        // Stops accepting. A call still in flight finishes, a write included;
        // the process ends once nothing is left running.
        Effect.andThen(Effect.promise(() => listener.stop(false))),
      ),
  )
  console.log(
    `[mcp] listening on ${server.hostname}:${server.port} with ${tools.length} tools: ${tools.map((tool) => tool.name).join(", ")}`,
  )
  yield* Effect.never
}).pipe(Effect.scoped)

runMain(main, {
  disableErrorReporting: true,
  teardown(exit, onExit) {
    if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
      onExit(0)
      return
    }
    const error = Cause.squash(exit.cause)
    console.error(
      "fatal:",
      error instanceof Error ? error.message : String(error),
    )
    onExit(1)
  },
})

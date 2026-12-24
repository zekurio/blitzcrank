import type { ToolRegistration } from "@earendil-works/pi-durable"

import type { McpConnection } from "../mcp/client.ts"
import { buildMcpTools, type McpNamespace } from "../mcp/tools.ts"
import type { WatchRecord } from "../watch-types.ts"
import { buildHistoryTool } from "./history.ts"
import { buildWatchTools } from "./watch.ts"

export interface SessionFileRef {
  current: string | undefined
}

export interface RunToolDeps {
  modelInput?: readonly ("text" | "image")[]
  /** This run's MCP connection; every service read and write goes through it. */
  mcp: McpConnection
  /** Where the gateway's threads keep their conversations. */
  history: string
  sessionFileRef: SessionFileRef
  /** Active host watches already armed on this thread. */
  activeWatches?: readonly WatchRecord[] | undefined
  /** Consecutive watch wake-up count for this run (0 for a human message). */
  watchChain?: number | undefined
}

export interface RunTools {
  /** Direct model-callable tools (history search, watch/unwatch, media_frames). */
  tools: ToolRegistration[]
  /** MCP tools exposed through `codemode`, grouped by service namespace. */
  codemodeNamespaces: McpNamespace[]
  /** Every server tool name in this run, for prompt capability checks. */
  serverToolNames: string[]
}

/**
 * A run's tools: history search, host watch tools when watchable services are
 * exposed, any direct image MCP tool (`media_frames`), and all other MCP server
 * tools exposed inside `codemode` by service namespace so schemas stay out of
 * the model's tool list and intermediate read results stay inside the QuickJS
 * sandbox.
 */
export function buildRunTools(deps: RunToolDeps): RunTools {
  const viewsImages = deps.modelInput?.includes("image") === true
  const mcp = buildMcpTools(deps.mcp, viewsImages)
  const watchTools = buildWatchTools({
    serverToolNames: new Set(mcp.allNames),
    activeWatches: deps.activeWatches ?? [],
    chain: deps.watchChain ?? 0,
  })
  return {
    tools: [
      buildHistoryTool(deps.history, deps.sessionFileRef),
      ...watchTools,
      ...mcp.direct,
    ],
    codemodeNamespaces: mcp.namespaces,
    serverToolNames: mcp.allNames,
  }
}

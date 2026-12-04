import type { ToolRegistration } from "@earendil-works/pi-durable"

import type { McpConnection } from "../mcp/client.ts"
import { buildMcpTools, type McpNamespace } from "../mcp/tools.ts"
import { buildHistoryTool } from "./history.ts"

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
}

export interface RunTools {
  /** Direct model-callable tools (history search, media_frames). */
  tools: ToolRegistration[]
  /** MCP tools exposed through `codemode`, grouped by service namespace. */
  codemodeNamespaces: McpNamespace[]
  /** Every server tool name in this run, for prompt capability checks. */
  serverToolNames: string[]
}

/**
 * A run's tools: history search, any direct image MCP tool (`media_frames`),
 * and all other MCP server tools exposed inside `codemode` by service
 * namespace so schemas stay out of the model's tool list and intermediate read
 * results stay inside the QuickJS sandbox.
 */
export function buildRunTools(deps: RunToolDeps): RunTools {
  const viewsImages = deps.modelInput?.includes("image") === true
  const mcp = buildMcpTools(deps.mcp, viewsImages)
  return {
    tools: [buildHistoryTool(deps.history, deps.sessionFileRef), ...mcp.direct],
    codemodeNamespaces: mcp.namespaces,
    serverToolNames: mcp.allNames,
  }
}

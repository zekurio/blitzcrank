import type { ServiceConfig } from "../../config.ts"
import { defineReads } from "../../tools/reads.ts"
import type { ServerTool } from "../../tools/tool.ts"
import { prowlarrReads } from "./reads.ts"

/** Reads only: indexers are fixed in Prowlarr, by the operator. */
export function buildProwlarrTools(cfg: ServiceConfig): ServerTool[] {
  return defineReads(
    { name: "prowlarr", label: "Prowlarr (indexers)" },
    prowlarrReads({ service: "prowlarr", cfg }),
  )
}

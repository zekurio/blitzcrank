import type { SiloConfig } from "../../config.ts"
import { defineReads } from "../../tools/reads.ts"
import type { ServerTool } from "../../tools/tool.ts"
import { defineWrites } from "../../tools/writes.ts"
import { siloCatalogReads, siloRequestActions } from "./ask.ts"
import type { SiloAccount } from "./client.ts"
import { siloDiagnosticActions, siloDiagnosticReads } from "./diagnostics.ts"
import { siloIssueActions, siloIssueReads } from "./issues.ts"
import { siloReads } from "./reads.ts"
import { siloActions } from "./writes.ts"

/**
 * Two Silo keys, two jobs. The admin key diagnoses and repairs; Silo gives
 * an unscoped admin key everything an admin can do, so this table is its
 * only limit. The request key asks for titles as an ordinary account, under
 * that account's quota and approval rule, and is never replaced by the
 * admin key.
 */
export function buildSiloTools(cfg: SiloConfig): ServerTool[] {
  const service = { name: "silo", label: "Silo (media server)" }
  const admin: SiloAccount | undefined =
    cfg.apiKey === undefined
      ? undefined
      : { url: cfg.url, apiKey: cfg.apiKey, env: "SILO_API_KEY", role: "admin" }
  const requester: SiloAccount | undefined =
    cfg.requestApiKey === undefined
      ? undefined
      : {
          url: cfg.url,
          apiKey: cfg.requestApiKey,
          env: "SILO_REQUEST_API_KEY",
          role: "requester",
        }
  return [
    ...(admin
      ? [
          ...defineReads(service, siloReads(admin)),
          ...defineReads(service, siloDiagnosticReads(admin)),
          ...defineWrites(service, siloActions(admin)),
          ...defineWrites(service, siloDiagnosticActions(admin)),
          ...defineReads(service, siloIssueReads(admin)),
          ...defineWrites(service, siloIssueActions(admin)),
        ]
      : []),
    ...(requester
      ? [
          ...defineReads(service, siloCatalogReads(requester)),
          ...defineWrites(service, siloRequestActions(requester)),
        ]
      : []),
  ]
}

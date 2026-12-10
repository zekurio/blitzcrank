import type { SiloConfig } from "../../config.ts"
import { defineReads } from "../../tools/reads.ts"
import type { ServerTool } from "../../tools/tool.ts"
import { defineWrites } from "../../tools/writes.ts"
import type { SiloAccount } from "./client.ts"
import { siloDiagnosticActions, siloDiagnosticReads } from "./diagnostics.ts"
import { siloIssueActions, siloIssueReads } from "./issues.ts"
import { siloReads } from "./reads.ts"
import { siloActions } from "./writes.ts"

/**
 * One Silo admin key for all Silo reads and repairs. Silo gives an unscoped
 * admin key everything an admin can do, so this table is its only limit.
 * Blitzcrank never submits new requests; `silo_catalog_*` only resolves TMDB
 * titles and builds user-facing request links when `SILO_PUBLIC_URL` is set.
 */
export function buildSiloTools(cfg: SiloConfig): ServerTool[] {
  const service = { name: "silo", label: "Silo (media server)" }
  const account: SiloAccount = {
    url: cfg.url,
    apiKey: cfg.apiKey,
    publicUrl: cfg.publicUrl,
  }
  return [
    ...defineReads(service, siloReads(account)),
    ...defineReads(service, siloDiagnosticReads(account)),
    ...defineWrites(service, siloActions(account)),
    ...defineWrites(service, siloDiagnosticActions(account)),
    ...defineReads(service, siloIssueReads(account)),
    ...defineWrites(service, siloIssueActions(account)),
  ]
}

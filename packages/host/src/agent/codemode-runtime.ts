import { existsSync } from "node:fs"
import path from "node:path"

import { loadQuickJSWasm } from "@earendil-works/pi-codemode"
import { InlineCodemodeSandbox } from "@earendil-works/pi-codemode/portable"

/**
 * Interrupt budget for inline QuickJS execution (~600–900 ms of tight sync JS
 * compute, orders of magnitude above normal JSON filtering while ensuring a
 * runaway loop aborts promptly without blocking the host event loop).
 */
const CODEMODE_INTERRUPT_BUDGET = 25_000

function resolveQuickJsWasmPath(): string | undefined {
  const bundled = path.join(path.dirname(Bun.main), "quickjs.wasm")
  return existsSync(bundled) ? bundled : undefined
}

/**
 * Creates an in-process QuickJS WASM sandbox (`InlineCodemodeSandbox`).
 * Loaded lazily on the first `codemode` tool call so turns that never invoke
 * `codemode` pay zero `quickjs-wasi` JS or WASM startup cost, and `codemode`
 * turns avoid spawning a separate worker thread and JSC VM.
 */
export function createInlineCodemodeSandbox(
  timeoutMs: number,
): InlineCodemodeSandbox {
  return new InlineCodemodeSandbox({
    timeoutMs,
    interruptBudget: CODEMODE_INTERRUPT_BUDGET,
    wasm: loadQuickJSWasm(resolveQuickJsWasmPath()),
  })
}

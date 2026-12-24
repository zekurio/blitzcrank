import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"

import type { ModelRuntime } from "@earendil-works/pi-coding-agent"
import type { ToolRegistration } from "@earendil-works/pi-durable"
import { Effect } from "effect"

import { SIGNATURE_PREFIX } from "../gateway.ts"
import type { McpNamespace } from "../mcp/tools.ts"
import type { WatchIntent } from "../watch-types.ts"
import { parseModelSpec } from "./durable-model.ts"
import { runDurableTurn } from "./durable.ts"
import { SdkError } from "./effect.ts"

export {
  parseModelSpec,
  resolveModel,
  type ParsedModelSpec,
} from "./durable-model.ts"

export function modelAnchor(spec: string): string {
  const parsed = parseModelSpec(spec)
  return `${SIGNATURE_PREFIX} ${parsed.modelId}:${parsed.thinkingLevel}]`
}
/** A thread's totals over every run, from Durable's ledger of its conversation. */
export interface ThreadUsage {
  /** Fresh input and cache writes. Cache reads are left out. */
  inputTokens: number
  outputTokens: number
  /** At list prices. */
  costUsd: number
}
function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return String(count)
}
function formatCost(costUsd: number): string {
  return `$${costUsd.toFixed(costUsd < 0.01 ? 4 : 2)}`
}
export function usageAnchor(spec: string, usage: ThreadUsage): string {
  const prefix = modelAnchor(spec).slice(0, -1)
  return `${prefix} · ${formatTokens(usage.inputTokens)} in · ${formatTokens(usage.outputTokens)} out · ${formatCost(usage.costUsd)}]`
}
/** A tool call a run starts, for the thread's live status line. */
export interface ToolStep {
  tool: string
  /** Whether the call may write: true unless the tool is safe to replay. */
  write: boolean
}
/** One tool call as the model sent it. */
export interface PendingCall {
  id: string
  tool: string
  arguments: Readonly<Record<string, unknown>>
}
/** An earlier turn of the conversation, as the transcript holds it. */
export interface ConversationTurn {
  /** `prompt` is a turn the host built around a message, `reply` a final answer. */
  role: "prompt" | "reply"
  text: string
}
export interface WriteReviewRequest {
  call: PendingCall
  /** Every call of the response `call` came in, itself included, in order. */
  round: readonly PendingCall[]
  /** The prompt this run answers, as the transcript holds it. */
  prompt: string
  /** Earlier prompts and replies, oldest first, cut from the oldest end. */
  earlier: readonly ConversationTurn[]
  signal: AbortSignal | undefined
}
/**
 * Reviews a write before it starts. A call it blocks never runs, and its
 * reason goes back to the model as an error result.
 */
export interface WriteReview {
  /** Whether calls of this tool wait for `check`. */
  reviews(tool: string): boolean
  /** Undefined lets the call run; a string says why it may not. */
  check(request: WriteReviewRequest): Promise<string | undefined>
  /** Hears how an allowed call ended, once its result is journaled. */
  settled(callId: string, failed: boolean): void
}
export interface AgentTurnOptions {
  modelRuntime: ModelRuntime
  modelSpec: string
  systemPrompt: string
  tools: ToolRegistration[]
  /**
   * Server tools exposed inside `codemode`, grouped by service namespace.
   */
  codemodeNamespaces?: readonly McpNamespace[] | undefined
  prompt: string
  storageFile: string | undefined
  requestId: string
  sessionFileRef: { current: string | undefined } | undefined
  builtinRead?: boolean
  signal?: AbortSignal | undefined
  /**
   * Hears each tool call before it starts, never one replayed from the
   * journal. It runs inside tool execution, so it must return at once.
   */
  onToolStep?: ((step: ToolStep) => void) | undefined
  /**
   * Reviews each call of the tools it names before it is journaled, so a
   * call it holds up never leaves a write uncertain. Never a replayed call.
   */
  review?: WriteReview | undefined
}
export interface DurableTurnFailure {
  kind: "unsafe-interrupted" | "policy-changed" | "unanswered"
  message: string
  toolNames: string[]
  /** Names the spent credits or spending limit that ended the run, if one did. */
  spendLimit?: string
}
export interface AgentTurnResult {
  /** The message that ended the run, from the submission's answer entry. */
  text: string
  usage: ThreadUsage
  /** Ordered watch/unwatch intents journaled by completed host tool calls. */
  watchIntents: WatchIntent[]
  failure?: DurableTurnFailure
}
function resolveSkillsDir(): string {
  const execDir = path.dirname(process.execPath)
  const mainDir = path.dirname(Bun.main)
  const candidates = [
    path.resolve(execDir, "../skills"),
    path.resolve(execDir, "../lib/blitzcrank/skills"),
    path.resolve(mainDir, "../skills"),
    path.resolve(mainDir, "skills"),
    path.resolve(mainDir, "../../skills"),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!
}

const SKILLS_DIR = resolveSkillsDir()

interface DeploymentSkill {
  name: string
  description: string
  filePath: string
}

/**
 * The deployment's skills, loaded lazily on first run and filtered per run to
 * the services actually configured on the MCP server. Reads the flat
 * `skills/<name>/SKILL.md` frontmatter directly without pulling in `yaml` or
 * the coding-agent CLI.
 */
let cachedDeploymentSkills: DeploymentSkill[] | undefined

function deploymentSkills(): DeploymentSkill[] {
  if (cachedDeploymentSkills !== undefined) return cachedDeploymentSkills
  if (!existsSync(SKILLS_DIR)) {
    cachedDeploymentSkills = []
    return cachedDeploymentSkills
  }
  const loaded: DeploymentSkill[] = []
  const entries = readdirSync(SKILLS_DIR, { withFileTypes: true }).sort(
    (a, b) => a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillPath = path.join(SKILLS_DIR, entry.name, "SKILL.md")
    if (!existsSync(skillPath)) continue
    const parsed = parseSkillFrontmatter(readFileSync(skillPath, "utf8"))
    if (parsed === undefined) continue
    loaded.push({
      name: parsed.name,
      description: parsed.description,
      // Nix store paths change on rebuild. Skill locations are relative to
      // the read tool's fixed deployment root.
      filePath: path.posix.join(entry.name, "SKILL.md"),
    })
  }
  cachedDeploymentSkills = loaded
  return loaded
}

function parseSkillFrontmatter(
  content: string,
): { name: string; description: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (!match?.[1]) return undefined
  let name: string | undefined
  let description: string | undefined
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const raw = line.slice(colon + 1).trim()
    const value =
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw
    if (key === "name") name = value
    if (key === "description") description = value
  }
  if (!name || !description) return undefined
  return { name, description }
}

function formatSkillsPrompt(skills: readonly DeploymentSkill[]): string {
  if (skills.length === 0) return ""
  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
  ]
  for (const skill of skills) {
    lines.push("  <skill>")
    lines.push(`    <name>${escapeXml(skill.name)}</name>`)
    lines.push(`    <description>${escapeXml(skill.description)}</description>`)
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`)
    lines.push("  </skill>")
  }
  lines.push("</available_skills>")
  return lines.join("\n")
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

function skillsPromptFor(opts: AgentTurnOptions): string {
  if (opts.builtinRead === false) return ""
  const names = new Set([
    ...opts.tools.map((tool) => tool.name),
    ...(opts.codemodeNamespaces ?? []).flatMap((ns) =>
      ns.tools.map((tool) => tool.name),
    ),
  ])
  const hasPrefix = (prefix: string) =>
    [...names].some((name) => name.startsWith(prefix))
  const relevant = deploymentSkills().filter((skill) => {
    if (skill.name === "silo") return hasPrefix("silo_")
    if (skill.name === "sonarr") return hasPrefix("sonarr_")
    if (skill.name === "radarr") return hasPrefix("radarr_")
    if (skill.name === "sabnzbd") return hasPrefix("sabnzbd_")
    if (skill.name === "prowlarr") return hasPrefix("prowlarr_")
    if (skill.name === "media-probe")
      return names.has("media_probe") || names.has("media_frames")
    return true
  })
  return formatSkillsPrompt(relevant)
}

/** Coding-agent supplies API keys and discovery, never execution. */
export function runAgentTurnEffect(
  opts: AgentTurnOptions,
): Effect.Effect<AgentTurnResult, SdkError> {
  return Effect.callback<AgentTurnResult, SdkError>((resume, interruption) => {
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, interruption])
      : interruption
    const skills = skillsPromptFor(opts)
    const completion = runDurableTurn({
      ...opts,
      signal,
      systemPrompt: skills
        ? `${opts.systemPrompt}\n${skills}`
        : opts.systemPrompt,
      skillsDir: SKILLS_DIR,
    }).then(
      (result) => resume(Effect.succeed(result)),
      (cause: unknown) =>
        resume(
          Effect.fail(
            new SdkError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
          ),
        ),
    )
    // Interrupting the waiter requests a graceful stop, then joins the owned
    // invocation. It cannot dispose a tool between its write and read-back.
    return Effect.promise(() => completion).pipe(Effect.uninterruptible)
  })
}

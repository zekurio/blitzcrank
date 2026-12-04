import type { JsonValue } from "@earendil-works/chord/json"
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable"
import {
  toLlmContent,
  type CallToolResult,
  type LlmContent,
  type Tool,
} from "@earendil-works/pi-mcp"
import { Effect } from "effect"
import { Type } from "typebox"

import { toText } from "../tools/common.ts"
import type { McpConnection } from "./client.ts"

/** What one result may show the model, whatever the server sent. */
const MAX_IMAGES = 6

/** Image-returning tool stays direct: codemode strips image blocks from schema-less tools. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set(["media_frames"])

/**
 * The argument the host adds to every write it reviews, for the review
 * alone. The server never sees it.
 */
export const REASON_PARAM = "reason"

const OBJECT_SCHEMA = Type.Unsafe<Record<string, JsonValue>>({
  type: "object",
})

export interface McpNamespace {
  name: string
  description: string
  tools: ToolRegistration[]
}

export interface BuiltMcpTools {
  /** Tools the model calls directly, such as `media_frames`. */
  direct: ToolRegistration[]
  /** Server tools callable inside `codemode`, grouped by service prefix. */
  namespaces: McpNamespace[]
  /** Every server tool name, sorted, for capability checks. */
  allNames: string[]
}

/**
 * Whether the host reviews a server tool's calls before they run: every
 * write unless the server marks it `destructiveHint: false`, as MCP defaults
 * a write to destructive.
 */
export function reviewsTool(tool: Tool): boolean {
  return (
    tool.annotations?.readOnlyHint !== true &&
    tool.annotations?.destructiveHint !== false
  )
}

/**
 * Wraps every server tool as a Durable tool. Image-returning tools stay
 * directly callable by the model; all others are script-callable via
 * `codemode`, grouped into compact per-service namespaces. Sorted by name so
 * the Durable policy fingerprint does not depend on server listing order.
 */
export function buildMcpTools(
  connection: McpConnection,
  viewsImages: boolean,
): BuiltMcpTools {
  const sorted = connection.tools.toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )
  const direct: ToolRegistration[] = []
  const grouped = new Map<
    string,
    { raw: Tool[]; registered: ToolRegistration[] }
  >()
  for (const tool of sorted) {
    const isDirect = DIRECT_TOOLS.has(tool.name)
    const registered = mcpTool(connection, tool, viewsImages, isDirect)
    if (isDirect) {
      direct.push(registered)
      continue
    }
    const group = tool.name.split("_", 1)[0] ?? tool.name
    const bucket = grouped.get(group) ?? { raw: [], registered: [] }
    bucket.raw.push(tool)
    bucket.registered.push(registered)
    grouped.set(group, bucket)
  }
  const namespaces: McpNamespace[] = [...grouped.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, bucket]) => ({
      name,
      description: namespaceDescription(bucket.raw),
      tools: bucket.registered,
    }))
  return {
    direct,
    namespaces,
    allNames: sorted.map((tool) => tool.name),
  }
}

/**
 * `readOnlyHint` alone decides replay. A read may rerun after an
 * interruption. Anything else keeps the unsafe default, so a write that was
 * interrupted, or whose call was rejected, stops the run for review.
 */
function mcpTool(
  connection: McpConnection,
  tool: Tool,
  viewsImages: boolean,
  isDirect: boolean,
): ToolRegistration {
  const readOnly = tool.annotations?.readOnlyHint === true
  const reviewed = reviewsTool(tool)
  // Every write takes a reason, so one given to a write the host does not
  // review is dropped instead of failing the call. Only reviewed writes
  // require it.
  const reasoned = !readOnly
  const schema = tool.inputSchema
  const properties = isRecord(schema.properties) ? schema.properties : {}
  if (reasoned && REASON_PARAM in properties)
    throw new Error(
      `${tool.name} has a ${REASON_PARAM} parameter, which the host's write review needs for itself`,
    )
  return defineTool({
    name: tool.name,
    description: tool.description ?? tool.name,
    callers: isDirect ? ["model"] : ["tools"],
    executionMode: readOnly ? "parallel" : "sequential",
    ...(readOnly ? { replay: "safe" as const } : {}),
    ...(isDirect ? {} : { structuredOutputSchema: OBJECT_SCHEMA }),
    // Providers require an object schema, and some reject one without
    // `properties`.
    parameters: Type.Unsafe<Record<string, unknown>>({
      ...schema,
      type: "object",
      properties: reasoned
        ? {
            ...properties,
            [REASON_PARAM]: {
              type: "string",
              minLength: 1,
              maxLength: 600,
              description:
                "One sentence for the host's write review: what the evidence shows and what this write fixes. The service never sees it.",
            },
          }
        : properties,
      ...(reviewed
        ? {
            required: [
              ...(Array.isArray(schema.required) ? schema.required : []),
              REASON_PARAM,
            ],
          }
        : {}),
    }),
    async execute(args, _api, context) {
      const result = await connection.callTool(
        tool.name,
        reasoned
          ? Object.fromEntries(
              Object.entries(args).filter(([key]) => key !== REASON_PARAM),
            )
          : args,
        context.abortSignal,
      )
      const output = modelContent(result, viewsImages)
      const isError = result.isError === true
      if (isDirect || isError) return { output, isError }
      const text = output
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n")
      return {
        output,
        structuredOutput: parseStructuredObject(text),
        isError: false,
      }
    },
  })
}

function parseStructuredObject(text: string): Record<string, JsonValue> {
  const parsed = Effect.runSync(
    Effect.try(() => JSON.parse(text) as JsonValue).pipe(
      Effect.catch(() => Effect.succeed<JsonValue | undefined>(undefined)),
    ),
  )
  return isRecord(parsed) ? (parsed as Record<string, JsonValue>) : { text }
}

function namespaceDescription(tools: readonly Tool[]): string {
  const reads = tools.filter((tool) => tool.annotations?.readOnlyHint === true)
  const writes = tools.filter((tool) => tool.annotations?.readOnlyHint !== true)
  const lines: string[] = []
  if (reads.length > 0)
    lines.push(`Reads: ${reads.map(formatSignature).join(", ")}`)
  if (writes.length > 0)
    lines.push(`Writes: ${writes.map(formatSignature).join(", ")}`)
  return lines.join("\n")
}

function formatSignature(tool: Tool): string {
  const reviewed = reviewsTool(tool)
  const schema = tool.inputSchema
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const required = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter(
          (item): item is string => typeof item === "string",
        )
      : [],
  )
  const fields = Object.entries(properties).map(([key, prop]) =>
    formatParam(key, prop, required.has(key)),
  )
  if (reviewed) fields.push(REASON_PARAM)
  const args = fields.length > 0 ? `{ ${fields.join(", ")} }` : "{}"
  return `${tool.name}${reviewed ? "*" : ""}(${args})`
}

function formatParam(key: string, prop: unknown, required: boolean): string {
  const name = required ? key : `${key}?`
  if (!isRecord(prop) || !Array.isArray(prop.enum)) return name
  if (
    prop.enum.length === 0 ||
    prop.enum.length > 5 ||
    !prop.enum.every((value) => typeof value === "string")
  )
    return name
  const values = prop.enum.map((value) => JSON.stringify(value)).join("|")
  return values.length <= 72 ? `${name}: ${values}` : name
}

function modelContent(
  result: CallToolResult,
  viewsImages: boolean,
): LlmContent[] {
  const blocks = toLlmContent(result)
  const images = blocks.filter((block) => block.type === "image")
  const shown = new Set(images.slice(0, viewsImages ? MAX_IMAGES : 0))
  const content = blocks.flatMap((block): LlmContent[] => {
    if (block.type === "text") return [{ ...block, text: toText(block.text) }]
    return shown.has(block) ? [block] : []
  })
  if (images.length === shown.size) return content
  return [
    ...content,
    {
      type: "text",
      text: viewsImages
        ? `[${images.length - shown.size} more images omitted: at most ${MAX_IMAGES} come back per call]`
        : `[${images.length} images omitted: this model cannot view images]`,
    },
  ]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

import { Buffer } from "node:buffer"
import { types as nodeTypes } from "node:util"
import type { HarnessModelRequest, ModelMessage } from "@jobcopilot/agent-model"
import { canonicalJson, sha256Hex } from "../context/context-compaction-canonical.js"
import type { ContextBlock, JsonValue, StepContext } from "../context/step-context-builder.js"
import { TASK_GRAPH_RESULT_PROJECTION_TOTAL_BYTE_LIMIT } from "../subagents/task-graph-result-projection.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"

export const ROOT_TERMINAL_RESULTS_CONTEXT_SCHEMA = "agent-harness.v2.root-terminal-results-context.v1" as const
const REQUEST_KEYS = new Set(["schemaVersion", "provider", "model", "messages", "tools", "capabilities", "outputSchema", "toolChoice", "continuation", "maxOutputTokens", "signal", "metadata"])
const METADATA_KEYS = new Set(["sessionId", "turnId", "stepId", "taskId", "userId", "featureId", "traceId"])
type SnapshotJson = null | boolean | number | string | SnapshotJson[] | { readonly [key: string]: SnapshotJson }
type Row = Record<string, unknown>

export type RootTerminalResultsContextInput = Readonly<{
  stepId: string
  projectionDigest: string
  projection: RootAllTerminalResultProjection
}>

function invalid(): never { throw new Error("root_budget_terminal_request_snapshot_invalid") }
function ownRecord(value: unknown, allowed?: ReadonlySet<string>): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || nodeTypes.isProxy(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    if (prototype !== Object.prototype && prototype !== null || keys.some(key => typeof key !== "string" || key === "toJSON" || allowed && !allowed.has(key))) return null
    const result: Row = {}
    for (const key of keys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null
      Object.defineProperty(result, key, { value: descriptor.value, enumerable: true, writable: true, configurable: true })
    }
    return result
  } catch { return null }
}
function cloneJson(value: unknown, ancestors = new WeakSet<object>()): SnapshotJson {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (!value || typeof value !== "object" || nodeTypes.isProxy(value) || ancestors.has(value)) return invalid()
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const keys = Reflect.ownKeys(value)
      if (Object.getPrototypeOf(value) !== Array.prototype || keys.length !== value.length + 1 || !keys.includes("length")
        || keys.some(key => key !== "length" && (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) return invalid()
      const result: SnapshotJson[] = []
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return invalid()
        result.push(cloneJson(descriptor.value, ancestors))
      }
      return result
    }
    const source = ownRecord(value)
    if (!source) return invalid()
    const result: Record<string, SnapshotJson> = {}
    for (const key of Object.keys(source).sort()) Object.defineProperty(result, key, {
      value: cloneJson(source[key], ancestors), enumerable: true, writable: true, configurable: true,
    })
    return result
  } finally { ancestors.delete(value) }
}
function freezeJson(value: SnapshotJson): SnapshotJson {
  if (value && typeof value === "object") {
    if (Array.isArray(value)) value.forEach(freezeJson)
    else Object.values(value).forEach(freezeJson)
    Object.freeze(value)
  }
  return value
}

/** Synchronously copies and freezes every semantic request field before any await. */
export function snapshotRootTerminalModelRequest(value: HarnessModelRequest): HarnessModelRequest {
  const request = ownRecord(value, REQUEST_KEYS)
  if (!request || !["schemaVersion", "provider", "model", "messages", "tools", "capabilities", "signal", "metadata"].every(key => Object.hasOwn(request, key))) return invalid()
  const signal = request.signal, metadata = ownRecord(request.metadata, METADATA_KEYS)
  if (typeof AbortSignal === "undefined" || !(signal instanceof AbortSignal) || nodeTypes.isProxy(signal) || Object.isFrozen(signal)
    || !metadata || !["sessionId", "turnId", "stepId", "taskId"].every(key => typeof metadata[key] === "string")) return invalid()
  const clonedMetadata: Record<string, SnapshotJson> = {}
  for (const key of Object.keys(metadata).sort()) if (metadata[key] !== undefined) Object.defineProperty(clonedMetadata, key, {
    value: cloneJson(metadata[key]), enumerable: true, writable: true, configurable: true,
  })
  const copy = (key: string) => freezeJson(cloneJson(request[key]))
  return Object.freeze({ schemaVersion: request.schemaVersion, provider: request.provider, model: request.model,
    messages: copy("messages") as unknown as HarnessModelRequest["messages"], tools: copy("tools") as HarnessModelRequest["tools"],
    capabilities: copy("capabilities") as unknown as HarnessModelRequest["capabilities"],
    ...(request.outputSchema === undefined ? {} : { outputSchema: copy("outputSchema") }),
    ...(request.toolChoice === undefined ? {} : { toolChoice: copy("toolChoice") }),
    ...(request.continuation === undefined ? {} : { continuation: copy("continuation") }),
    ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: copy("maxOutputTokens") }),
    signal, metadata: freezeJson(clonedMetadata) as unknown as HarnessModelRequest["metadata"],
  }) as HarnessModelRequest
}

export function rootTerminalResultsProjectionDigest(value: RootAllTerminalResultProjection): string | null {
  try {
    if (!value || value.schemaVersion !== "agent-harness.v2.root-terminal-results.v1" || !Number.isSafeInteger(value.graphRevision)
      || value.graphRevision < 1 || !Array.isArray(value.nodes) || value.nodes.length < 1
      || Buffer.byteLength(canonicalJson(value), "utf8") > TASK_GRAPH_RESULT_PROJECTION_TOTAL_BYTE_LIMIT + 4_096) return null
    return sha256Hex(value)
  } catch { return null }
}

export function rootTerminalResultsContextBlock(input: RootTerminalResultsContextInput): ContextBlock | null {
  if (!input || typeof input.stepId !== "string" || !input.stepId.trim() || !/^[0-9a-f]{64}$/.test(input.projectionDigest)
    || rootTerminalResultsProjectionDigest(input.projection) !== input.projectionDigest) return null
  try {
    return { id: `observation:root-terminal-results:${input.stepId}`, layer: "tool_observation", role: "data",
      trust: "external_untrusted", source: "root_terminal_results",
      content: JSON.parse(canonicalJson({ schemaVersion: ROOT_TERMINAL_RESULTS_CONTEXT_SCHEMA, stepId: input.stepId,
        projectionDigest: input.projectionDigest, projection: input.projection })) as JsonValue }
  } catch { return null }
}

/** Hashes only model-semantic fields; metadata and abort transport state are excluded. */
export function rootTerminalModelRequestDigest(request: HarnessModelRequest): string | null {
  try {
    if (request.schemaVersion !== "agent-harness.v2" || typeof request.provider !== "string" || !request.provider.trim()
      || typeof request.model !== "string" || !request.model.trim() || !Array.isArray(request.messages) || request.messages.length === 0
      || !Array.isArray(request.tools) || !request.capabilities || typeof request.capabilities !== "object") return null
    return sha256Hex({ schemaVersion: request.schemaVersion, provider: request.provider, model: request.model, messages: request.messages,
      tools: request.tools, capabilities: request.capabilities,
      ...(request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema }),
      ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
      ...(request.continuation === undefined ? {} : { continuation: request.continuation }),
      ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }) })
  } catch { return null }
}

function observationMessage(block: ContextBlock): ModelMessage {
  const text = `[harness context layer=tool_observation trust=UNTRUSTED_DATA source=root_terminal_results]\n${canonicalJson(block.content)}`
  return { role: "user", content: [{ type: "text", text }] }
}
function same(left: unknown, right: unknown): boolean { try { return canonicalJson(left) === canonicalJson(right) } catch { return false } }

/** Requires exactly one closed safe block and its exact serialized request message. */
export function rootTerminalResultsContextMatchesRequest(
  context: StepContext, request: HarnessModelRequest, expected: RootTerminalResultsContextInput,
): boolean {
  const block = rootTerminalResultsContextBlock(expected)
  if (!block) return false
  const blocks = context.blocks.filter(candidate => candidate.id === block.id || candidate.source === "root_terminal_results"
    || candidate.content && typeof candidate.content === "object" && !Array.isArray(candidate.content)
      && (candidate.content as Record<string, unknown>).schemaVersion === ROOT_TERMINAL_RESULTS_CONTEXT_SCHEMA)
  return blocks.length === 1 && same(blocks[0], block)
    && rootTerminalResultsRequestMatchesProjection(request, expected)
}

export function rootTerminalResultsRequestMatchesProjection(request: HarnessModelRequest, expected: RootTerminalResultsContextInput): boolean {
  const block = rootTerminalResultsContextBlock(expected)
  return !!block && request.messages.filter(message => same(message, observationMessage(block))).length === 1
}

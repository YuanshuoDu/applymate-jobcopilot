import { types as nodeTypes } from "node:util"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { redactSensitiveValue } from "@jobcopilot/shared"
import { Value } from "@sinclair/typebox/value"
import { ListOutputSchema } from "./agent-list-tool.js"
import { isSubagentTaskId, prepareLifecycleValue, prepareSafeValue, type PreparedLifecycleValue } from "./redaction.js"

const MAX_COPY_DEPTH = 64
const MAX_COPY_NODES = 100_000
const MAX_COPY_BYTES = 4 * 1024 * 1024

type AgentListIdentity = Readonly<{ turnId: string; taskId?: string; rootTaskId?: string }>
type CopyState = { nodes: number; bytes: number }
type TrustedTaskRow = Record<string, RepositoryJsonValue> & {
  taskId: string; rootTaskId: string; parentTaskId: string | null; depth: number
}

/** Restores generated IDs only for an exact, bounded legacy agent.list response. */
export function prepareAgentListLifecycleOutput(value: unknown, identity: AgentListIdentity): PreparedLifecycleValue {
  let copied: RepositoryJsonValue
  try { copied = copyJson(value, new Set(), { nodes: 0, bytes: 0 }, 0) }
  catch { throw invalidOutput() }

  if (!Value.Check(ListOutputSchema, copied) || !trustedListing(copied, identity)) return prepareLifecycleValue(copied)

  const redacted = redactSensitiveValue(copied)
  if (redacted === null || typeof redacted !== "object" || Array.isArray(redacted)) throw invalidOutput()
  const output = redacted as Record<string, RepositoryJsonValue>
  if (!Array.isArray(output.tasks)) throw invalidOutput()
  const rows = output.tasks.map((row, index) => {
    const source = copied.tasks[index]
    if (!source || row === null || typeof row !== "object" || Array.isArray(row)) throw invalidOutput()
    return { ...(row as Record<string, RepositoryJsonValue>), taskId: source.taskId,
      rootTaskId: source.rootTaskId, parentTaskId: source.parentTaskId }
  })
  return prepareSafeValue({ ...output, tasks: rows })
}

function trustedListing(value: RepositoryJsonValue, identity: AgentListIdentity): value is RepositoryJsonValue & { tasks: TrustedTaskRow[] } {
  const rootTaskId = identity.rootTaskId
  if (!generatedTaskId(rootTaskId, identity.turnId)
    || (identity.taskId !== undefined && !generatedTaskId(identity.taskId, identity.turnId))) return false
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const rawRows = (value as Record<string, RepositoryJsonValue>).tasks
  if (!Array.isArray(rawRows)) return false
  const rows: TrustedTaskRow[] = []
  const taskIds = new Set<string>()
  for (const candidate of rawRows as unknown[]) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return false
    const row = candidate as Record<string, RepositoryJsonValue>
    if (typeof row.taskId !== "string" || !generatedTaskId(row.taskId, identity.turnId)
      || row.taskId === identity.taskId || row.rootTaskId !== rootTaskId
      || typeof row.depth !== "number" || !Number.isSafeInteger(row.depth) || row.depth < 0
      || (row.taskId === rootTaskId ? row.parentTaskId !== null || row.depth !== 0 : row.depth < 1)
      || (row.parentTaskId !== null && (typeof row.parentTaskId !== "string"
        || !generatedTaskId(row.parentTaskId, identity.turnId) || row.parentTaskId === row.taskId))
      || (row.taskId !== rootTaskId && row.parentTaskId === null)) return false
    if (taskIds.has(row.taskId)) return false
    taskIds.add(row.taskId)
    rows.push(row as TrustedTaskRow)
  }
  return rows.every(row => {
    if (row.parentTaskId === null) return row.taskId === rootTaskId
    const parent = rows.find(candidate => candidate.taskId === row.parentTaskId)
    return !parent || (parent.rootTaskId === row.rootTaskId && row.depth === parent.depth + 1)
  })
}

function generatedTaskId(value: unknown, turnId: string): value is string {
  return typeof turnId === "string" && turnId.length > 0 && turnId.length <= 256
    && (value === `root-${turnId}` || isSubagentTaskId(value))
}

function copyJson(value: unknown, ancestors: Set<object>, state: CopyState, depth: number): RepositoryJsonValue {
  if (depth > MAX_COPY_DEPTH || ++state.nodes > MAX_COPY_NODES) throw invalidOutput()
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "string") {
    addBytes(state, Buffer.byteLength(value, "utf8"))
    return value
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidOutput()
    addBytes(state, Buffer.byteLength(String(value), "utf8"))
    return value
  }
  if (typeof value !== "object" || isProxy(value) || ancestors.has(value)) throw invalidOutput()
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_COPY_NODES) throw invalidOutput()
      const keys = Reflect.ownKeys(value)
      if (keys.length !== value.length + 1 || keys.some(key => key !== "length"
        && (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) throw invalidOutput()
      return Array.from({ length: value.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (!descriptor?.enumerable || !("value" in descriptor)) throw invalidOutput()
        return copyJson(descriptor.value, ancestors, state, depth + 1)
      })
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw invalidOutput()
    const entries: Array<[string, RepositoryJsonValue]> = []
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") throw invalidOutput()
      addBytes(state, Buffer.byteLength(key, "utf8"))
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) throw invalidOutput()
      entries.push([key, copyJson(descriptor.value, ancestors, state, depth + 1)])
    }
    return Object.fromEntries(entries) as RepositoryJsonValue
  } catch { throw invalidOutput() }
  finally { ancestors.delete(value) }
}

function addBytes(state: CopyState, bytes: number): void {
  state.bytes += bytes
  if (state.bytes > MAX_COPY_BYTES) throw invalidOutput()
}

function isProxy(value: object): boolean {
  return nodeTypes.isProxy(value)
}

function invalidOutput(): Error { return new Error("agent_list_lifecycle_output_invalid") }

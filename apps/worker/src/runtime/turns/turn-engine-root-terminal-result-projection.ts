import { Buffer } from "node:buffer"
import type pg from "pg"
import { currentTaskGraph, loadTaskGraph, type GraphIdentityScope } from "../subagents/task-graph-pg-state.js"
import { TASK_GRAPH_LIMITS } from "../planning/task-graph.js"
import type { TaskGraphResultProjection } from "../subagents/task-graph-command-port.js"
import type { TaskGraphExecutionFailureCategory } from "../subagents/task-graph-failure-category.js"
import type { TaskGraphStructuredOutputFailureCategory } from "../subagents/task-graph-structured-failure-category.js"
import { TASK_GRAPH_RESULT_PROJECTION_TOTAL_BYTE_LIMIT } from "../subagents/task-graph-result-projection.js"
import { readNativeVerificationTerminalReceipts, type NativeVerificationTerminalReceipt } from "../subagents/native-verification-pg-terminal-receipt.js"

export const ROOT_TERMINAL_RESULT_PROJECTION_SCHEMA = "agent-harness.v2.root-terminal-results.v1" as const
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "closed"])
const MAX_FAMILY_ROWS = 256
type QueryClient = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type TerminalStatus = "completed" | "failed" | "interrupted" | "cancelled" | "closed"
type FailureCode = TaskGraphExecutionFailureCategory | TaskGraphStructuredOutputFailureCategory | "child_failed"
export type RootTerminalResultEntry = Readonly<{
  slot: number; key: string; status: TerminalStatus
  result?: TaskGraphResultProjection
  failureCode?: FailureCode
}>
export type RootAllTerminalResultProjection = Readonly<{
  schemaVersion: typeof ROOT_TERMINAL_RESULT_PROJECTION_SCHEMA
  graphRevision: number
  nodes: readonly RootTerminalResultEntry[]
  nativeControls?: readonly NativeVerificationTerminalReceipt[]
}>

function unavailable(): never { throw new Error("root_budget_terminal_result_unavailable") }
function record(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Row : null }
  catch { return null }
}
function safeText(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.trim() === value }
function terminalStatus(value: unknown): value is TerminalStatus { return typeof value === "string" && TERMINAL.has(value) }
function failureCode(value: unknown): FailureCode {
  return value === "execution_setup_unavailable" || value === "resume_state_unavailable"
    || value === "structured_output_invalid" || value === "execution_deadline_exceeded"
    || value === "missing_final_output" || value === "result_too_large" || value === "result_shape_invalid"
    || value === "evidence_binding_invalid" ? value : "child_failed"
}

/** Reads only a bounded safe result view from the exact current TaskGraph and its complete terminal child tree. */
export async function readRootAllTerminalResultProjection(
  client: QueryClient,
  input: Readonly<{ scope: GraphIdentityScope; expectedDescendantCount: number }>,
): Promise<RootAllTerminalResultProjection> {
  const { scope, expectedDescendantCount } = input
  if (![scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId].every(safeText)
    || scope.parentTaskId !== scope.rootTaskId || !Number.isSafeInteger(expectedDescendantCount)
    || expectedDescendantCount < 1 || expectedDescendantCount > MAX_FAMILY_ROWS) return unavailable()
  let loaded: Awaited<ReturnType<typeof loadTaskGraph>>
  try { loaded = await loadTaskGraph(client, scope, false) } catch { return unavailable() }
  if (!loaded.item || !loaded.snapshot || !loaded.state || loaded.rootTaskId !== scope.rootTaskId
    || loaded.snapshot.nodes.length < 1 || loaded.snapshot.nodes.length > TASK_GRAPH_LIMITS.maxPersistedNodes) return unavailable()
  const family = await client.query<Row>(`SELECT task."id", task."parentTaskId", task."rootTaskId", task."sessionId", task."turnId",
      task."status", session."userId" AS "userId"
    FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
    WHERE task."sessionId" = $1 AND task."turnId" = $2 AND turn."userId" = $3 AND session."userId" = $3
      AND (task."id" = $4 OR task."rootTaskId" = $4)
    ORDER BY task."id" LIMIT $5`, [scope.sessionId, scope.turnId, scope.userId, scope.rootTaskId, MAX_FAMILY_ROWS + 1])
  if (family.rows.length !== expectedDescendantCount + 1 || family.rows.length > MAX_FAMILY_ROWS + 1) return unavailable()
  const rows = new Map<string, Row>()
  for (const raw of family.rows) {
    const row = record(raw)
    if (!row || !safeText(row.id) || rows.has(row.id) || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId
      || row.userId !== scope.userId || row.rootTaskId !== scope.rootTaskId) return unavailable()
    rows.set(row.id, row)
  }
  const root = rows.get(scope.rootTaskId)
  if (!root || root.parentTaskId != null) return unavailable()
  const directIds = new Set<string>()
  for (const [id, row] of rows) {
    if (id === scope.rootTaskId) continue
    if (!safeText(row.parentTaskId) || !terminalStatus(row.status)) return unavailable()
    if (row.parentTaskId === scope.rootTaskId) directIds.add(id)
    let parentId = row.parentTaskId
    if (!safeText(parentId)) return unavailable()
    const visited = new Set<string>([id])
    while (parentId !== scope.rootTaskId) {
      if (!safeText(parentId) || visited.has(parentId)) return unavailable()
      visited.add(parentId)
      const parent = rows.get(parentId)
      if (!parent || !terminalStatus(parent.status)) return unavailable()
      if (parent.parentTaskId === scope.rootTaskId) parentId = scope.rootTaskId
      else {
        if (!safeText(parent.parentTaskId)) return unavailable()
        parentId = parent.parentTaskId
      }
    }
  }
  const graphIds = loaded.snapshot.nodes.map(node => node.taskId)
  if (graphIds.some(id => !directIds.has(id))) return unavailable()
  let nativeControls: readonly NativeVerificationTerminalReceipt[]
  try { nativeControls = await readNativeVerificationTerminalReceipts(client, scope, [...directIds], graphIds, [...rows.keys()]) } catch { return unavailable() }
  const controlIds = new Set(nativeControls.map(control => control.taskId))
  for (const [id, row] of rows) {
    if (id === scope.rootTaskId) continue
    let parentId = row.parentTaskId
    const visited = new Set<string>([id])
    while (parentId !== scope.rootTaskId) {
      if (!safeText(parentId) || visited.has(parentId)) return unavailable()
      if (controlIds.has(parentId)) return unavailable()
      visited.add(parentId)
      parentId = rows.get(parentId)?.parentTaskId
    }
  }
  let current
  try { current = currentTaskGraph(loaded) } catch { return unavailable() }
  if (current.revision !== loaded.state.revision || current.nodes.length !== loaded.snapshot.nodes.length) return unavailable()
  const entries: RootTerminalResultEntry[] = []
  for (const [slot, node] of current.nodes.entries()) {
    const familyRow = rows.get(node.taskId), task = loaded.tasks.get(node.taskId)
    if (!familyRow || !task || familyRow.status !== node.status || task.status !== node.status || !terminalStatus(node.status)) return unavailable()
    if (node.status === "completed") {
      if (node.resultProjection?.availability !== "available") return unavailable()
      entries.push({ slot, key: node.key, status: node.status, result: node.resultProjection })
    } else if (node.status === "failed") {
      entries.push({ slot, key: node.key, status: node.status,
        failureCode: failureCode(node.executionFailureCategory ?? node.structuredOutputFailureCategory) })
    } else entries.push({ slot, key: node.key, status: node.status })
  }
  const projection = Object.freeze({ schemaVersion: ROOT_TERMINAL_RESULT_PROJECTION_SCHEMA,
    graphRevision: current.revision, nodes: Object.freeze(entries.map(entry => Object.freeze(entry))),
    ...(nativeControls.length ? { nativeControls } : {}) })
  let bytes: number
  try { bytes = Buffer.byteLength(JSON.stringify(projection), "utf8") } catch { return unavailable() }
  if (bytes > TASK_GRAPH_RESULT_PROJECTION_TOTAL_BYTE_LIMIT + 4_096) return unavailable()
  return projection
}

import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { RepairRepetitionPrior } from "../subagents/task-graph-repair-restart.js"
import type { CanonicalTurnState } from "../canonical-turn-state.js"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
const priorByState = new WeakMap<object, RepairRepetitionPrior>()

function value(row: Row, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(row, key)
  return descriptor?.enumerable && "value" in descriptor ? descriptor.value : undefined
}
function eventSequence(row: Row): bigint | undefined {
  const sequence = value(row, "sequence")
  if (typeof sequence === "bigint" && sequence > 0n) return sequence
  if (typeof sequence === "string" && /^[1-9][0-9]*$/.test(sequence)) {
    try { return BigInt(sequence) } catch { return undefined }
  }
  return undefined
}
function eventId(row: Row): string | undefined { const id = value(row, "id"); return typeof id === "string" && id.length > 0 && id.trim() === id ? id : undefined }

export function validRepairRepetitionEventSet(events: readonly Row[], scope: Scope): boolean {
  if (events.length > 4096) return false
  const ids = new Set<string>(), sequences = new Set<bigint>()
  for (const row of events) {
    const id = eventId(row), sequence = eventSequence(row)
    if (!id || sequence === undefined || ids.has(id) || sequences.has(sequence)
      || value(row, "userId") !== scope.userId || value(row, "sessionId") !== scope.sessionId
      || value(row, "turnId") !== scope.turnId || value(row, "taskId") !== null && value(row, "taskId") !== scope.rootTaskId
      || typeof value(row, "type") !== "string" || typeof value(row, "idempotencyKey") !== "string") return false
    ids.add(id); sequences.add(sequence)
  }
  return true
}

export function uniqueRepairRepetitionEvent(events: readonly Row[], scope: Scope, type: string, correlationId: string, itemId: string | null): Row | undefined {
  const rows = events.filter(row => value(row, "type") === type && value(row, "correlationId") === correlationId && value(row, "itemId") === itemId)
  if (rows.length !== 1) return undefined
  const row = rows[0]!
  return value(row, "userId") === scope.userId && value(row, "sessionId") === scope.sessionId
    && value(row, "turnId") === scope.turnId && value(row, "taskId") === scope.rootTaskId
    && value(row, "actor") === "orchestrator" && eventId(row) && eventSequence(row) !== undefined ? row : undefined
}

/** Reads only the complete fixed writer chains for optional pre-tool reasoning and commentary. */
export function readRepairRepetitionTextItemEvents(events: readonly Row[], scope: Scope, stepId: string, excluded: ReadonlySet<string>): Row[] | undefined {
  const related = events.filter(row => ["item.started", "item.delta", "item.completed"].includes(String(value(row, "type")))
    && (value(row, "eventItemStepId") === stepId || value(row, "correlationId") === stepId))
  const groups = new Map<string, Row[]>()
  for (const row of related) {
    const itemId = value(row, "itemId")
    if (typeof itemId !== "string") return undefined
    if (excluded.has(itemId)) continue
    groups.set(itemId, [...groups.get(itemId) ?? [], row])
  }
  let reasoning: readonly Row[] | undefined, commentary: readonly Row[] | undefined
  for (const [itemId, group] of groups) {
    if (group.length !== 3) return undefined
    const kind = value(group[0]!, "eventItemType")
    const prefix = kind === "reasoning_summary" ? "reasoning" : kind === "agent_message" ? "commentary" : undefined
    const start = group.find(row => value(row, "type") === "item.started")
    const delta = group.find(row => value(row, "type") === "item.delta")
    const complete = group.find(row => value(row, "type") === "item.completed")
    if (!prefix || !start || !delta || !complete || group.some(row => value(row, "eventItemType") !== kind
      || value(row, "eventItemStepId") !== stepId || value(row, "eventItemTaskId") !== scope.rootTaskId
      || value(row, "userId") !== scope.userId || value(row, "sessionId") !== scope.sessionId || value(row, "turnId") !== scope.turnId
      || value(row, "taskId") !== scope.rootTaskId || value(row, "actor") !== "orchestrator"
      || value(row, "itemId") !== itemId || !eventId(row) || eventSequence(row) === undefined
      || value(row, "correlationId") !== (row === start ? stepId : itemId))) return undefined
    if (value(start, "idempotencyKey") !== `turn:${scope.turnId}:event:item-started:${itemId}`
      || value(delta, "idempotencyKey") !== `turn:${scope.turnId}:event:${prefix}-delta:${itemId}:1`
      || value(complete, "idempotencyKey") !== `turn:${scope.turnId}:event:${prefix}-completed:${itemId}:2`
      || value(delta, "causationId") !== eventId(start) || value(complete, "causationId") !== eventId(delta)
      || eventSequence(start)! >= eventSequence(delta)! || eventSequence(delta)! >= eventSequence(complete)!) return undefined
    if (kind === "reasoning_summary") { if (reasoning) return undefined; reasoning = [start, delta, complete] }
    else { if (commentary) return undefined; commentary = [start, delta, complete] }
  }
  if (reasoning && commentary && eventSequence(reasoning[2]!)! >= eventSequence(commentary[0]!)!) return undefined
  return [...(reasoning ?? []), ...(commentary ?? [])]
}

/** Binds a sealed prior to the exact canonical state object without exposing it in state or prompt. */
export function bindRepairRepetitionPrior(state: CanonicalTurnState, scope: Scope, prior?: RepairRepetitionPrior): void {
  try {
    if (!prior || priorByState.has(state) || state.source !== "user" || state.ordinaryObjectiveContextBinding !== true
      || state.intent?.kind !== OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
      || state.intent.version !== OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version || state.rootTaskId !== scope.rootTaskId
      || state.scope.userId !== scope.userId || (state.pendingToolCalls?.length ?? 0) !== 0 || !state.resume) return
    priorByState.set(state, prior)
  } catch { return }
}

/** Consumes the opaque recovered denial once during canonical runtime setup. */
export function takeRepairRepetitionPrior(state: object): RepairRepetitionPrior | undefined {
  const prior = priorByState.get(state)
  if (!prior) return undefined
  priorByState.delete(state)
  return prior
}

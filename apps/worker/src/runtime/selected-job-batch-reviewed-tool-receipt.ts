import type { PoolClient } from "pg"
import type { TaskGraphArtifactProjectionReference } from "./subagents/task-graph-command-port.js"
import { redactPrivateModelText } from "./subagents/child-private-model-text.js"
import { restoreToolCallState } from "./turns/persisted-tool-call-state.js"
import { stableJson } from "./turns/turn-engine-replay.js"

const SHA = /^sha256:[a-f0-9]{64}$/
type Scope = Readonly<{ sessionId: string; sourceTurnId: string }>
type Role = "writer" | "passed" | "needs_revision"
type Row = Record<string, unknown>

/** Prove the same completed call, result and lifecycle event on the caller's transaction. */
export async function readSelectedJobBatchToolReceipt(
  client: Pick<PoolClient, "query">, scope: Scope, taskId: string, toolCallId: string,
  role: Role, ref: TaskGraphArtifactProjectionReference,
): Promise<boolean> {
  if (!text(taskId) || !text(toolCallId)) return false
  const params = [scope.sessionId, scope.sourceTurnId, taskId, toolCallId]
  const toolName = role === "writer" ? "cover_letter.draft" : "artifact.review"
  const items = await client.query(`SELECT "id", "stepId", "type", "status", "revision", "content" FROM "agent_items"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type" IN ('tool_call','tool_result')
      AND "content"->>'toolCallId'=$4 LIMIT 3`, params)
  if (items.rows.length !== 2) return false
  const callRow = record(items.rows.find(row => row.type === "tool_call"))
  const resultRow = record(items.rows.find(row => row.type === "tool_result"))
  if (!callRow || !text(callRow.id) || !resultRow || !text(resultRow.id) || !text(callRow.stepId)
    || callRow.stepId !== resultRow.stepId) return false
  const attempt = attemptFromItemId(callRow.id)
  if (attempt === null || attemptFromItemId(resultRow.id) !== attempt
    || callRow.id !== `task:${taskId}:item:tool-call:${toolCallId}:attempt:${attempt}`
    || resultRow.id !== `task:${taskId}:item:tool-result:${toolCallId}:attempt:${attempt}`) return false
  const eventKeys = [
    `task:${taskId}:event:item-started:${callRow.id}`,
    `task:${taskId}:event:tool-started:${toolCallId}`,
    `task:${taskId}:event:tool-call-completed:${toolCallId}:${callRow.id}:1`,
    `task:${taskId}:event:tool-finished:${toolCallId}`,
    `task:${taskId}:event:item-started:${resultRow.id}`,
    `task:${taskId}:event:tool-result-completed:${toolCallId}:${resultRow.id}:1`,
  ]
  if (new Set(eventKeys).size !== eventKeys.length) return false
  const events = await client.query(`SELECT "id", "sessionId", "turnId", "taskId", "actor", "itemId", "type", "correlationId", "causationId", "idempotencyKey", "sequence", "payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "idempotencyKey"=ANY($4::text[]) LIMIT 7`,
  [scope.sessionId, scope.sourceTurnId, taskId, eventKeys])
  if (events.rows.length !== eventKeys.length) return false
  const byKey = new Map<string, Row>()
  for (const raw of events.rows) {
    const event = record(raw), key = event?.idempotencyKey
    // These are exact derived keys; real task/call/item IDs compose into long keys.
    // Do not apply the generic identifier length bound to the composite key.
    if (!event || typeof key !== "string" || !eventKeys.includes(key) || byKey.has(key)) return false
    byKey.set(key, event)
  }
  if (byKey.size !== eventKeys.length) return false

  // Count only nearby lifecycle rows without loading their payloads. Extra records under a new
  // key still invalidate the closed six-event chain.
  const relatedItems = [callRow.id, resultRow.id]
  const lifecycle = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
      AND "type" IN ('tool_call.started', 'tool_call.completed', 'tool_call.failed', 'item.started', 'item.completed', 'item.delta', 'item.failed')
      AND (("type" IN ('tool_call.started', 'tool_call.completed', 'tool_call.failed')
          AND ("correlationId"=$4 OR "itemId"=ANY($5::text[]) OR "payload"->>'toolCallId'=$4))
        OR ("type" IN ('item.started', 'item.completed', 'item.delta', 'item.failed')
          AND ("itemId"=ANY($5::text[]) OR "payload"->>'itemId'=ANY($5::text[])
            OR "payload"->>'toolCallId'=$4 OR "payload"->'content'->>'toolCallId'=$4))) LIMIT 7`,
  [scope.sessionId, scope.sourceTurnId, taskId, toolCallId, relatedItems])
  const expectedIds = new Set([...byKey.values()].map(event => event.id))
  const lifecycleIds = lifecycle.rows.map(raw => record(raw)?.id)
  if (lifecycleIds.length !== eventKeys.length || expectedIds.size !== eventKeys.length
    || lifecycleIds.some(id => typeof id !== "string" || !expectedIds.has(id)) || new Set(lifecycleIds).size !== eventKeys.length) return false
  const [callStartedItem, callStarted, callCompleted, terminal, resultStartedItem, resultCompleted] = eventKeys.map(key => byKey.get(key))
  const call = record(callRow.content)
  const input = record(call?.input), result = record(resultRow?.content), output = record(result?.output)
  if (!call || !result || !callStartedItem || !callStarted || !callCompleted || !terminal || !resultStartedItem || !resultCompleted
    || callRow.status !== "completed" || callRow.revision !== 1 || resultRow.status !== "completed" || resultRow.revision !== 1
    || !eventMatches(callStartedItem, scope, taskId, "item.started", callRow.id, callRow.stepId, eventKeys[0]!,
      attempt, { itemId: callRow.id, type: "tool_call", phase: null })
    || !eventMatches(callStarted, scope, taskId, "tool_call.started", callRow.id, toolCallId, eventKeys[1]!,
      attempt, { toolCallId, toolName, taskId }, callStartedItem)
    || !eventMatches(callCompleted, scope, taskId, "item.completed", callRow.id, callRow.id, eventKeys[2]!,
      attempt, privateItemCompletionPayload(callRow.id, call), callStarted)
    || !eventMatches(terminal, scope, taskId, "tool_call.completed", callRow.id, toolCallId, eventKeys[3]!,
      attempt, { toolCallId, toolName, status: "completed", errorCode: null, taskId }, callCompleted)
    || !eventMatches(resultStartedItem, scope, taskId, "item.started", resultRow.id, resultRow.stepId, eventKeys[4]!,
      attempt, { itemId: resultRow.id, type: "tool_result", phase: null }, terminal)
    || !eventMatches(resultCompleted, scope, taskId, "item.completed", resultRow.id, resultRow.id, eventKeys[5]!,
      attempt, privateItemCompletionPayload(resultRow.id, result), resultStartedItem)
    || !inSequence([callStartedItem, callStarted, callCompleted, terminal, resultStartedItem, resultCompleted])
    || !call || !keys(call, "errorCode,input,status,toolCallId,toolName,toolVersion") || call.toolCallId !== toolCallId
    || call.toolName !== toolName || call.toolVersion !== "1" || call.status !== "completed" || call.errorCode !== null
    || !input || !result || !keys(result, "errorCode,output,toolCallId") || result.toolCallId !== toolCallId
    || result.errorCode !== null || !output || !keys(output, "artifactRef") || !sameRef(output.artifactRef, ref)) return false
  let restored: ReturnType<typeof restoreToolCallState>
  try { restored = restoreToolCallState([callRow, resultRow], [...byKey.values()]) } catch { return false }
  const observation = record(restored.observations[0]?.content)
  if (restored.pending.length || restored.observations.length !== 1 || !observation || observation.toolCallId !== toolCallId
    || observation.toolName !== toolName || observation.status !== "completed" || observation.errorCode !== null
    || !sameJson(observation.input, input) || !sameJson(observation.output, output)) return false
  if (role === "writer") return text(input.baseArtifactId) && typeof input.baseHash === "string" && SHA.test(input.baseHash)
    && Object.keys(input).every(key => ["baseArtifactId", "baseHash", "expectedPreviousHash", "expectedPreviousVersion"].includes(key))
  return keys(input, "artifactRef,decision,findings") && input.decision === role
    && Array.isArray(input.findings) && sameRef(input.artifactRef, ref)
}

function sameRef(value: unknown, ref: TaskGraphArtifactProjectionReference): boolean {
  const row = record(value)
  return !!row && keys(row, "artifactId,contentHash,sourceDigest,version") && row.artifactId === ref.artifactId
    && row.version === ref.version && row.contentHash === ref.contentHash && row.sourceDigest === ref.sourceDigest
}
function privateItemCompletionPayload(itemId: string, content: Row): unknown {
  return { itemId, status: "completed", content: redactPrivateModelText(content, "content") }
}
function eventMatches(event: Row, scope: Scope, taskId: string, type: string, itemId: string, correlationId: string,
  expectedKey: string, attempt: number, payload: unknown, cause?: Row): boolean {
  return eventIdMatches(event.id, expectedKey, attempt) && event.sessionId === scope.sessionId && event.turnId === scope.sourceTurnId && event.taskId === taskId
    && event.actor === "subagent" && event.itemId === itemId && event.type === type && event.correlationId === correlationId
    && event.idempotencyKey === expectedKey && (cause === undefined || eventIdMatches(cause.id, cause.idempotencyKey, attempt)
      && event.causationId === cause.id)
    && sameJson(event.payload, payload)
}
function eventIdMatches(value: unknown, key: unknown, attempt: number): boolean {
  return typeof key === "string" && typeof value === "string" && value === `${key}:attempt:${attempt}`
}
function attemptFromItemId(value: string): number | null {
  const suffix = /:attempt:([1-9]\d{0,14})$/.exec(value)?.[1]
  if (!suffix) return null
  const attempt = Number(suffix)
  return Number.isSafeInteger(attempt) && attempt > 0 ? attempt : null
}
function inSequence(events: readonly Row[]): boolean {
  let previous: bigint | null = null
  for (const event of events) {
    const current = sequence(event.sequence)
    if (current === null || previous !== null && current <= previous) return false
    previous = current
  }
  return true
}
function sequence(value: unknown): bigint | null {
  try {
    if (typeof value === "bigint" && value > 0n) return value
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return BigInt(value)
    if (typeof value === "string" && /^\d{1,20}$/.test(value)) { const parsed = BigInt(value); return parsed > 0n ? parsed : null }
  } catch { return null }
  return null
}
function sameJson(left: unknown, right: unknown): boolean {
  try { return stableJson(left) === stableJson(right) } catch { return false }
}
function text(value: unknown): value is string { return typeof value === "string" && value.length <= 256 && value.trim().length > 0 }
function keys(row: Record<string, unknown>, expected: string): boolean { return Object.keys(row).sort().join(",") === expected }
function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") { try { value = JSON.parse(value) as unknown } catch { return null } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const proto = Object.getPrototypeOf(value), descriptors = Object.getOwnPropertyDescriptors(value)
    if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(value).some(key => typeof key !== "string"
      || !descriptors[key]?.enumerable || !("value" in descriptors[key]!))) return null
    return value as Record<string, unknown>
  } catch { return null }
}

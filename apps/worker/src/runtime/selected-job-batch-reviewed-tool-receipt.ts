import type { PoolClient } from "pg"
import type { TaskGraphArtifactProjectionReference } from "./subagents/task-graph-command-port.js"
import { restoreToolCallState } from "./turns/persisted-tool-call-state.js"

const SHA = /^sha256:[a-f0-9]{64}$/
type Scope = Readonly<{ sessionId: string; sourceTurnId: string }>
type Role = "writer" | "passed" | "needs_revision"

/** Prove the same completed call, result and lifecycle event on the caller's transaction. */
export async function readSelectedJobBatchToolReceipt(
  client: Pick<PoolClient, "query">, scope: Scope, taskId: string, toolCallId: string,
  role: Role, ref: TaskGraphArtifactProjectionReference,
): Promise<boolean> {
  const params = [scope.sessionId, scope.sourceTurnId, taskId, toolCallId]
  const toolName = role === "writer" ? "cover_letter.draft" : "artifact.review"
  const items = await client.query(`SELECT "id", "stepId", "type", "status", "revision", "content" FROM "agent_items"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "type" IN ('tool_call','tool_result')
      AND "content"->>'toolCallId'=$4 LIMIT 3`, params)
  const events = await client.query(`SELECT "id", "sessionId", "turnId", "taskId", "actor", "itemId", "type", "correlationId", "payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "correlationId"=$4
      AND "type" IN ('tool_call.completed','tool_call.failed') LIMIT 3`, params)
  if (items.rows.length !== 2 || events.rows.length !== 1) return false
  const callRow = record(items.rows.find(row => row.type === "tool_call"))
  const resultRow = record(items.rows.find(row => row.type === "tool_result"))
  const event = record(events.rows[0]), payload = record(event?.payload), call = record(callRow?.content)
  const input = record(call?.input), result = record(resultRow?.content), output = record(result?.output)
  if (!callRow || !text(callRow.id) || !resultRow || !text(resultRow.id) || !event || !text(event.id)
    || callRow.status !== "completed" || resultRow.status !== "completed" || callRow.id !== event.itemId
    || callRow.stepId !== resultRow.stepId || !text(callRow.stepId) || event.sessionId !== scope.sessionId
    || event.turnId !== scope.sourceTurnId || event.taskId !== taskId || event.actor !== "subagent"
    || event.correlationId !== toolCallId || event.type !== "tool_call.completed"
    || !payload || !keys(payload, "errorCode,status,taskId,toolCallId,toolName") || payload.errorCode !== null
    || payload.status !== "completed" || payload.taskId !== taskId || payload.toolCallId !== toolCallId || payload.toolName !== toolName
    || !call || !keys(call, "errorCode,input,status,toolCallId,toolName,toolVersion") || call.toolCallId !== toolCallId
    || call.toolName !== toolName || call.toolVersion !== "1" || call.status !== "completed" || call.errorCode !== null
    || !input || !result || !keys(result, "errorCode,output,toolCallId") || result.toolCallId !== toolCallId
    || result.errorCode !== null || !output || !keys(output, "artifactRef") || !sameRef(output.artifactRef, ref)) return false
  const restored = restoreToolCallState([callRow, resultRow], [event])
  if (restored.pending.length || restored.observations.length !== 1) return false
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

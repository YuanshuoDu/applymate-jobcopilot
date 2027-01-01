import type pg from "pg"
import { NATIVE_VERIFICATION_CONTROL_SCHEMA, NATIVE_VERIFICATION_PACKET_CONTEXT_KEY, canonicalNativeVerificationJson, digestNativeVerificationValue,
  type NativeVerificationReport } from "./native-verification-contract.js"
import { readNativeVerificationControlProofs, type NativeVerificationControlProof } from "./native-verification-pg-readback.js"
import { parseNativeVerificationReport } from "./native-verification-report.js"
import type { NativeVerificationReadScope } from "./native-verification-pg-request.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type TerminalStatus = "completed" | "failed" | "interrupted" | "cancelled" | "closed"
export const NATIVE_VERIFICATION_TERMINAL_RECEIPT_SCHEMA = "agent-harness.v2.native-verification-terminal-receipt.v1" as const
export type NativeVerificationTerminalReceipt = Readonly<{
  schemaVersion: typeof NATIVE_VERIFICATION_TERMINAL_RECEIPT_SCHEMA
  taskId: string; status: TerminalStatus; disposition: NativeVerificationReport["disposition"]
  requestReceiptDigest: string; evidencePacketDigest: string; reportDigest: string | null
}>
const TERMINAL = new Set<TerminalStatus>(["completed", "failed", "interrupted", "cancelled", "closed"])
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MAX_ROOT_FAMILY_ROWS = 257
const CONTROL_MARKER_KEYS = ["controlOperationId", "controlTaskId", "owner", "target", "goalDigest", "criteriaDigest", "evidencePacketDigest"]
function unavailable(): never { throw new Error("root_terminal_native_control_unavailable") }
function record(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { const prototype = Object.getPrototypeOf(parsed); return prototype === Object.prototype || prototype === null ? parsed as Row : null } catch { return null }
}
function same(left: unknown, right: unknown): boolean {
  try { return canonicalNativeVerificationJson(left) === canonicalNativeVerificationJson(right) } catch { return false }
}
function sequence(value: unknown): string | null {
  const text = typeof value === "bigint" ? value.toString() : String(value ?? "")
  if (!/^[1-9][0-9]{0,18}$/.test(text)) return null
  try { return BigInt(text) <= 9_223_372_036_854_775_807n ? text : null } catch { return null }
}
function exactKeys(value: Row | null, keys: readonly string[]): boolean {
  return !!value && Object.keys(value).sort().join(",") === [...keys].sort().join(",")
}
function receipt(proof: NativeVerificationControlProof) {
  const { control } = proof.task
  return { schemaVersion: "agent-harness.v2.native-verification-request.v1",
    controlOperationId: control.controlOperationId, controlTaskId: control.controlTaskId,
    ownerDigest: digestNativeVerificationValue(control.owner), targetDigest: digestNativeVerificationValue(control.target),
    goalDigest: control.goalDigest, criteriaDigest: control.criteriaDigest, evidencePacketDigest: control.evidencePacketDigest }
}
function packetTargetMatchesControl(proof: NativeVerificationControlProof): boolean {
  const { control } = proof.task, target = proof.task.packet.target
  if (control.target.kind === "child") return target.kind === "child" && target.taskId === control.target.taskId
    && target.attempt === control.target.attempt && target.resultDigest === control.target.resultDigest
  if (target.kind !== "root_goal" || target.candidateDigest !== control.target.candidateDigest) return false
  const bindings = proof.task.packet.evidence.filter(item => item.kind === "child_binding_set")
  if (bindings.length !== 1) return false
  return bindings[0]?.summary === JSON.stringify({ kind: "current_child_binding_set", digest: control.target.childBindingSetDigest })
}
function expectedEventEnvelope(event: Row, scope: NativeVerificationReadScope, taskId: string, key: string, payload: Row, seq: string) {
  return { eventId: event.id, sessionId: scope.sessionId, turnId: scope.turnId, itemId: null, taskId, sequence: seq,
    type: "native_verification.requested", actor: "orchestrator", correlationId: scope.turnId,
    causationId: event.causationId, idempotencyKey: key, payload }
}

/** Proves every direct graph-out Root task from its native issuance receipt and current private result. */
export async function readNativeVerificationTerminalReceipts(
  client: Queryable, scope: NativeVerificationReadScope, directIds: readonly string[], graphIds: readonly string[], familyIds: readonly string[],
): Promise<readonly NativeVerificationTerminalReceipt[]> {
  const direct = new Set(directIds), graph = new Set(graphIds)
  const family = new Set(familyIds)
  if (family.size !== familyIds.length || family.size < direct.size + 1 || family.size > MAX_ROOT_FAMILY_ROWS
    || !family.has(scope.rootTaskId) || direct.size !== directIds.length || graph.size !== graphIds.length
    || direct.has(scope.rootTaskId) || directIds.some(id => !family.has(id)) || graphIds.some(id => !direct.has(id))) return unavailable()
  const graphOut = directIds.filter(id => !graph.has(id))
  if (graphOut.some(id => graph.has(id))) return unavailable()
  const candidates = await readFamilyControlCandidates(client, scope, familyIds)
  const proofs = await readNativeVerificationControlProofs(client, scope)
  const proofIds = proofs.map(item => item.task.taskId), operations = proofs.map(item => item.task.control.controlOperationId)
  if (!sameSet(candidates, proofIds) || !sameSet(await readRequestEventTaskIds(client, scope), proofIds)
    || proofs.length !== graphOut.length || new Set(proofIds).size !== proofs.length
    || new Set(operations).size !== proofs.length || proofs.some(item => !graphOut.includes(item.task.taskId))) return unavailable()
  const output: NativeVerificationTerminalReceipt[] = []
  for (const proof of proofs) output.push(await verifyControl(client, scope, proof))
  if (new Set(output.map(item => item.taskId)).size !== graphOut.length
    || graphOut.some(id => !output.some(item => item.taskId === id))) return unavailable()
  return Object.freeze(output.sort((left, right) => left.taskId.localeCompare(right.taskId)))
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && new Set(left).size === left.length && new Set(right).size === right.length
    && left.every(id => right.includes(id))
}

function controlCandidate(row: Row): boolean {
  const marker = record(row.expectedOutputSchema)
  const context = record(row.context)
  return row.role === "auditor" || row.taskType === "native_verification"
    || marker?.schemaVersion === NATIVE_VERIFICATION_CONTROL_SCHEMA
    || CONTROL_MARKER_KEYS.some(key => marker && Object.hasOwn(marker, key))
    || context !== null && Object.hasOwn(context, NATIVE_VERIFICATION_PACKET_CONTEXT_KEY)
}

async function readFamilyControlCandidates(client: Queryable, scope: NativeVerificationReadScope, familyIds: readonly string[]): Promise<string[]> {
  const result = await client.query<Row>(`SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId",
      task."role", task."taskType", task."expectedOutputSchema", task."context", session."userId" AS "userId",
      turn."userId" AS "turnUserId", turn."rootTaskId" AS "turnRootTaskId"
    FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
    WHERE task."id" = ANY($1::text[])
      AND (task."role" = 'auditor' OR task."taskType" = 'native_verification'
        OR task."expectedOutputSchema"->>'schemaVersion' = $2 OR task."expectedOutputSchema" ?| $3::text[]
        OR task."context" ? $4)
    ORDER BY task."id" LIMIT $5 FOR SHARE OF task`,
  [familyIds, NATIVE_VERIFICATION_CONTROL_SCHEMA, CONTROL_MARKER_KEYS, NATIVE_VERIFICATION_PACKET_CONTEXT_KEY,
    MAX_ROOT_FAMILY_ROWS + 1])
  if (result.rows.length > MAX_ROOT_FAMILY_ROWS) return unavailable()
  const candidates: string[] = []
  for (const raw of result.rows) {
    const row = record(raw)
    if (!row || !ID.test(String(row.id ?? "")) || !familyIds.includes(String(row.id))
      || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId || row.rootTaskId !== scope.rootTaskId
      || row.userId !== scope.userId || row.turnUserId !== scope.userId || row.turnRootTaskId !== scope.rootTaskId
      || row.parentTaskId !== scope.rootTaskId
      || !controlCandidate(row)) return unavailable()
    candidates.push(String(row.id))
  }
  if (new Set(candidates).size !== candidates.length) return unavailable()
  return candidates
}

async function readRequestEventTaskIds(client: Queryable, scope: NativeVerificationReadScope): Promise<string[]> {
  const result = await client.query<Row>(`SELECT event."taskId" FROM "agent_events" AS event
    JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" = 'native_verification.requested'
      AND turn."rootTaskId" = $3 AND session."userId" = $4 AND turn."userId" = $4
    ORDER BY event."sequence" LIMIT $5 FOR SHARE OF event`,
  [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, MAX_ROOT_FAMILY_ROWS + 1])
  if (result.rows.length > MAX_ROOT_FAMILY_ROWS) return unavailable()
  const taskIds: string[] = []
  for (const row of result.rows) {
    if (!row || !ID.test(String(row.taskId ?? ""))) return unavailable()
    taskIds.push(String(row.taskId))
  }
  if (new Set(taskIds).size !== taskIds.length) return unavailable()
  return taskIds
}

async function verifyControl(client: Queryable, scope: NativeVerificationReadScope, proof: NativeVerificationControlProof): Promise<NativeVerificationTerminalReceipt> {
  const { task } = proof, { control, packet } = task, key = `native-verification-request:${control.controlOperationId}`
  if (!ID.test(task.taskId) || task.taskId !== control.controlTaskId || !ID.test(control.controlOperationId)
    || control.owner.userId !== scope.userId || control.owner.sessionId !== scope.sessionId || control.owner.turnId !== scope.turnId
    || control.owner.rootTaskId !== scope.rootTaskId || control.owner.parentTaskId !== scope.rootTaskId
    || !packetTargetMatchesControl(proof) || digestNativeVerificationValue(packet) !== control.evidencePacketDigest
    || digestNativeVerificationValue(packet.goal) !== control.goalDigest || digestNativeVerificationValue(packet.criteria) !== control.criteriaDigest
    || !TERMINAL.has(task.status as TerminalStatus)) return unavailable()
  const minimumAttemptCount = task.status === "completed" ? 1 : 0
  if (!Number.isSafeInteger(task.attemptCount) || task.attemptCount < minimumAttemptCount) return unavailable()
  const request = receipt(proof)
  const events = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."itemId", event."taskId", event."sequence",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
    WHERE event."sessionId" = $1 AND session."userId" = $2 AND turn."userId" = $2 AND turn."rootTaskId" = $3
      AND (event."idempotencyKey" = $4 OR (event."type" = 'native_verification.requested' AND event."taskId" = $5))
    ORDER BY event."sequence" FOR SHARE OF event`, [scope.sessionId, scope.userId, scope.rootTaskId, key, task.taskId])
  if (events.rows.length !== 1) return unavailable()
  const event = events.rows[0]!, seq = sequence(event.sequence), cause = event.causationId
  if (!seq || !UUID.test(String(event.id ?? "")) || event.sessionId !== scope.sessionId || event.turnId !== scope.turnId
    || event.itemId !== null || event.taskId !== task.taskId || event.type !== "native_verification.requested"
    || event.actor !== "orchestrator" || event.correlationId !== scope.turnId || !ID.test(String(cause ?? ""))
    || event.idempotencyKey !== key || !same(event.payload, request)) return unavailable()
  const causeStep = await client.query<Row>(`SELECT step."id", step."status", step."attempt", step."taskId", root."attemptCount"
    FROM "agent_steps" AS step JOIN "sub_agent_tasks" AS root ON root."id" = step."taskId"
      AND root."sessionId" = step."sessionId" AND root."turnId" = step."turnId"
    JOIN "agent_sessions" AS session ON session."id" = step."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
    WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4
      AND root."rootTaskId" = $4 AND root."parentTaskId" IS NULL AND session."userId" = $5 AND turn."userId" = $5
    FOR SHARE OF step, root`, [cause, scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId])
  if (causeStep.rows.length !== 1 || !Number.isSafeInteger(causeStep.rows[0]?.attempt) || Number(causeStep.rows[0]?.attempt) < 1
    || !Number.isSafeInteger(causeStep.rows[0]?.attemptCount) || Number(causeStep.rows[0]?.attempt) > Number(causeStep.rows[0]?.attemptCount)
    || !["streaming", "completed"].includes(String(causeStep.rows[0]?.status))) return unavailable()
  const eventOutbox = expectedEventEnvelope(event, scope, task.taskId, key, request, seq)
  const outboxes = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox"
    WHERE "idempotencyKey" = ANY($1::text[]) OR ("aggregateId" = $2 AND (
      ("topic" = 'agent.session.event' AND "payload"->>'eventId' = $3)
      OR ("topic" = 'agent.subagent.dispatch' AND "payload"->>'taskId' = $4))) ORDER BY "id" FOR SHARE`,
  [[`agent-event:${event.id}`, `subagent-dispatch:${task.taskId}`], scope.sessionId, event.id, task.taskId])
  if (outboxes.rows.length !== 2) return unavailable()
  const dispatch = outboxes.rows.find(row => row.topic === "agent.subagent.dispatch")
  const eventRow = outboxes.rows.find(row => row.topic === "agent.session.event")
  const dispatchPayload = record(dispatch?.payload), eventPayload = record(eventRow?.payload)
  if (!dispatch || !eventRow || !/^subagent-dispatch-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(dispatch.id ?? ""))
    || eventRow.id !== `agent-outbox-${event.id}`
    || dispatch.aggregateId !== scope.sessionId || dispatch.idempotencyKey !== `subagent-dispatch:${task.taskId}`
    || !exactKeys(dispatchPayload, ["taskId", "sessionId", "rootTaskId", "ownerId"])
    || dispatchPayload?.taskId !== task.taskId || dispatchPayload.sessionId !== scope.sessionId || dispatchPayload.rootTaskId !== scope.rootTaskId
    || typeof dispatchPayload.ownerId !== "string" || !dispatchPayload.ownerId.startsWith("coordination-")
    || !UUID.test(dispatchPayload.ownerId.slice("coordination-".length))
    || eventRow.topic !== "agent.session.event" || eventRow.aggregateId !== scope.sessionId
    || eventRow.idempotencyKey !== `agent-event:${event.id}` || !same(eventPayload, eventOutbox)) return unavailable()
  let disposition: NativeVerificationReport["disposition"] = "uncertain"
  let reportDigest: string | null = null
  if (task.status === "completed") {
    const result = record(task.result), rawReport = result?.nativeVerificationReport
    const report = rawReport === undefined ? null : parseNativeVerificationReport(rawReport, control, packet, task.attemptCount)
    if (task.failureReason !== null || !report || !proof.report || !proof.reportDigest || !same(proof.report, report)
      || digestNativeVerificationValue(report) !== proof.reportDigest) return unavailable()
    disposition = report.disposition
    reportDigest = digestNativeVerificationValue(report)
  } else {
    const result = record(task.result)
    if (task.result !== null && (!result || Object.hasOwn(result, "nativeVerificationReport"))) return unavailable()
  }
  return Object.freeze({ schemaVersion: NATIVE_VERIFICATION_TERMINAL_RECEIPT_SCHEMA, taskId: task.taskId,
    status: task.status as TerminalStatus, disposition,
    requestReceiptDigest: digestNativeVerificationValue(request), evidencePacketDigest: control.evidencePacketDigest, reportDigest })
}

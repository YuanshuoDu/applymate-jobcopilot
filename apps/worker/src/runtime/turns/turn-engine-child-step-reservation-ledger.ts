import { randomUUID } from "node:crypto"
import type pg from "pg"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { parseTaskGraphSnapshot, taskGraphItemId, type StoredTaskGraphNode } from "../subagents/task-graph-snapshot.js"
import { taskGraphProposalKey } from "../subagents/task-graph-receipt-keys.js"
import { validateTaskGraphVerificationContract } from "../planning/task-graph-verification-contract.js"
type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type ChildStepScope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
export const CHILD_STEP_RESERVATION_POLICY = "task_graph_scout_jobs_search_v1" as const
export type ChildStepReservationPolicy = typeof CHILD_STEP_RESERVATION_POLICY
export const CHILD_STEP_RESERVATION_LIMIT = 2
const SCOUT_ACTIONS = TASK_GRAPH_TEMPLATES.scout.allowedActions
export type InitialChildStepReservationBinding = Readonly<{ taskId: string; nodeKey: string; policy: ChildStepReservationPolicy }>
export type ChildStepReservationProjection = Readonly<{
  reservedSteps: number
  currentAttemptReservedSteps: number
  currentAttemptPolicy: ChildStepReservationPolicy | null
  ledgerTaskIds: readonly string[]
}>
function invalid(): never { throw new Error("root_child_step_reservation_history_invalid") }
function obj(value: unknown): Row | null { const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value; return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : null }
function count(value: unknown): number {
  const parsed = typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(parsed) || parsed < 0) return invalid(); return parsed
}
function strings(value: unknown): string[] | null { const parsed = obj({ value })?.value; return Array.isArray(parsed) && parsed.every(item => typeof item === "string") ? parsed as string[] : null }
function exactActions(value: unknown): boolean { const actual = strings(value); return !!actual && actual.length === SCOUT_ACTIONS.length && [...actual].sort().join("\0") === [...SCOUT_ACTIONS].sort().join("\0") }
function directScoutSearch(role: unknown, taskType: unknown, actions: unknown): boolean { const parsed = strings(actions); return role === "scout" && taskType === "job_discovery" && !!parsed?.includes("jobs.search") }
export function childStepReservationRequired(role: unknown, taskType: unknown, _actions: unknown): boolean { /* Changed direct Scout contracts fail closed instead of downgrading. */ return role === "scout" && taskType === "job_discovery" }
export function taskGraphChildStepReservationPolicy(templateId: string, template: { role: string; taskType: string; allowedActions: readonly string[] },
  proof?: Pick<StoredTaskGraphNode, "verificationDisposition" | "verification" | "registeredScoutEnvelope">): ChildStepReservationPolicy | null {
  const envelope = proof?.registeredScoutEnvelope
  return templateId === "scout" && template.role === "scout" && template.taskType === "job_discovery" && exactActions(template.allowedActions)
    && proof?.verificationDisposition === "typed" && validateTaskGraphVerificationContract(proof?.verification, "scout").ok
    && proof?.verification?.role === "scout" && (proof.verification?.criteria.length ?? 0) > 0
    && envelope?.role === TASK_GRAPH_TEMPLATES.scout.role && envelope.taskType === TASK_GRAPH_TEMPLATES.scout.taskType && envelope.expectedOutputSchema.schemaVersion === TASK_GRAPH_TEMPLATES.scout.expectedOutputSchema.schemaVersion
    && envelope.expectedOutputSchema.role === TASK_GRAPH_TEMPLATES.scout.role && exactActions(envelope.allowedActions)
    ? CHILD_STEP_RESERVATION_POLICY : null
}
function validReceipt(row: Row, scope: ChildStepScope, bindings: readonly InitialChildStepReservationBinding[], complete = false): boolean {
  const payload = obj(row.receiptPayload), receipt = obj(payload?.receipt), item = obj(payload?.item)
  if (!payload || !receipt || !item || row.eventType !== "item.started" || row.eventActor !== "orchestrator" || row.eventTaskId !== scope.rootTaskId) return false
  if (row.eventItemId !== taskGraphItemId(scope.rootTaskId) || row.graphItemId !== item.id || row.graphItemId !== taskGraphItemId(scope.rootTaskId)
    || Number(row.graphRevision) !== 1 || Number(item.revision) !== Number(row.graphRevision) || row.eventCausationId !== row.planStepId
    || row.eventKey !== taskGraphProposalKey(scope.rootTaskId, 0) || row.eventId !== row.receiptEventId || String(row.eventSequence) !== String(row.receiptSequence)
    || payload.kind !== "proposal" || payload.fingerprint !== row.planFingerprint || Number(payload.revision) !== 1
    || receipt.status !== "accepted" || Number(receipt.revision) !== 1) return false
  let graph; try { graph = parseTaskGraphSnapshot(item.content) } catch { return false }
  const parsedReceiptNodes = (Array.isArray(receipt.nodes) ? receipt.nodes : []).map(obj); if (!graph.nodes.length || parsedReceiptNodes.length !== graph.nodes.length) return false
  for (const node of graph.nodes) {
    const matches = parsedReceiptNodes.filter(receiptNode => receiptNode?.key === node.key && receiptNode.taskId === node.taskId)
    if (matches.length !== 1 || !["queued", "waiting"].includes(String(matches[0]?.status))) return false
  }
  return (!complete || graph.nodes.filter(node => node.templateId === "scout").length === bindings.length) && bindings.every(binding => {
    const node = graph.nodes.find(candidate => candidate.templateId === "scout" && candidate.key === binding.nodeKey && candidate.taskId === binding.taskId)
    return binding.policy === CHILD_STEP_RESERVATION_POLICY && !!node
      && taskGraphChildStepReservationPolicy(node.templateId, TASK_GRAPH_TEMPLATES.scout, node) === CHILD_STEP_RESERVATION_POLICY
  })
}
/** Inserts the first attempt only after the accepted initial plan event and both outboxes exist in this transaction. */
export async function recordInitialChildStepReservations(client: Queryable, scope: ChildStepScope, event: { id: string; sequence: string },
  stepId: string, fingerprint: string, bindings: readonly InitialChildStepReservationBinding[]): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(fingerprint) || !event.id || !/^[1-9][0-9]{0,18}$/.test(event.sequence) || !stepId) invalid()
  const found = await client.query<Row>(`SELECT event."id" AS "eventId", event."sequence"::text AS "eventSequence", event."type" AS "eventType",
      event."actor" AS "eventActor", event."itemId" AS "eventItemId", event."taskId" AS "eventTaskId",
      event."causationId" AS "eventCausationId", event."idempotencyKey" AS "eventKey", event."payload" AS "receiptPayload",
      graphItem."id" AS "graphItemId", graphItem."revision" AS "graphRevision",
      step."id" AS "planStepId", step."taskId" AS "stepTaskId", step."attempt" AS "stepAttempt",
      (SELECT COUNT(*)::text FROM "agent_events" AS duplicate
        WHERE duplicate."sessionId" = $2 AND duplicate."turnId" = $3 AND duplicate."itemId" = $8
          AND duplicate."taskId" = $4 AND duplicate."idempotencyKey" = $9) AS "receiptCount",
      (SELECT COUNT(*)::text FROM "agent_outbox" AS outbox WHERE outbox."topic" = 'agent.session.event'
        AND outbox."aggregateId" = $2 AND outbox."idempotencyKey" = 'agent-event:' || event."id") AS "eventOutboxCount"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $1
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $1
    JOIN "agent_items" AS graphItem ON graphItem."id" = $8 AND graphItem."sessionId" = event."sessionId" AND graphItem."turnId" = event."turnId"
      AND graphItem."taskId" = $4 AND graphItem."type" = 'task_graph' AND graphItem."revision" = 1
      AND graphItem."stepId" = $7 AND graphItem."content" = event."payload"->'item'->'content'
    JOIN "agent_steps" AS step ON step."id" = $7 AND step."sessionId" = event."sessionId" AND step."turnId" = event."turnId"
    WHERE event."id" = $5 AND event."sessionId" = $2 AND event."turnId" = $3 AND turn."rootTaskId" = $4`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, event.id, event.sequence, stepId, taskGraphItemId(scope.rootTaskId), taskGraphProposalKey(scope.rootTaskId, 0)])
  const proof = found.rows[0]
  if (found.rows.length !== 1 || !proof || proof.eventSequence !== event.sequence || proof.stepTaskId !== scope.rootTaskId
    || Number(proof.stepAttempt) !== 1 || count(proof.receiptCount) !== 1 || count(proof.eventOutboxCount) !== 1
    || !validReceipt({ ...proof, receiptEventId: event.id, receiptSequence: event.sequence, planFingerprint: fingerprint }, scope, bindings, true)) invalid()
  const seen = new Set<string>()
  const validated: InitialChildStepReservationBinding[] = []
  for (const binding of bindings) {
    if (!binding.taskId || !binding.nodeKey || binding.policy !== CHILD_STEP_RESERVATION_POLICY || seen.has(binding.taskId)) invalid()
    seen.add(binding.taskId)
    const task = await client.query<Row>(`SELECT task."id", task."status", task."attemptCount", task."role", task."taskType",
        task."allowedActions", task."parentTaskId", task."rootTaskId", task."turnId"
      FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $6
      JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId" AND turn."userId" = $6
      WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4
        AND task."parentTaskId" = $5 AND turn."rootTaskId" = $4`,
    [binding.taskId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.rootTaskId, scope.userId])
    const taskRow = task.rows[0]
    if (task.rows.length !== 1 || !taskRow || !["queued", "waiting"].includes(String(taskRow.status))
      || Number(taskRow.attemptCount) !== 0 || !directScoutSearch(taskRow.role, taskRow.taskType, taskRow.allowedActions)
      || !exactActions(taskRow.allowedActions)) invalid()
    const dispatch = await client.query<Row>(`SELECT "id", "payload" FROM "agent_outbox" WHERE "topic" = 'agent.subagent.dispatch'
      AND "aggregateId" = $1 AND "idempotencyKey" = $2`, [scope.sessionId, `subagent-dispatch:${binding.taskId}`])
    const dispatchPayload = obj(dispatch.rows[0]?.payload)
    if (dispatch.rows.length !== 1 || dispatchPayload?.taskId !== binding.taskId || dispatchPayload.sessionId !== scope.sessionId
      || dispatchPayload.rootTaskId !== scope.rootTaskId) invalid()
    validated.push(binding)
  }
  for (const binding of validated) {
    const inserted = await client.query(`INSERT INTO "agent_child_step_reservations"
      ("id", "userId", "sessionId", "turnId", "rootTaskId", "taskId", "attempt", "policyVersion", "policy", "reservedSteps",
       "state", "receiptEventId", "receiptSequence", "graphItemId", "graphRevision", "nodeKey", "planStepId", "planFingerprint")
      VALUES ($1, $2, $3, $4, $5, $6, 1, 1, $7, 2, 'reserved', $8, $9, $10, 1, $11, $12, $13) ON CONFLICT DO NOTHING`,
    [`child-step-reservation-${randomUUID()}`, scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, binding.taskId,
      binding.policy, event.id, event.sequence, taskGraphItemId(scope.rootTaskId), binding.nodeKey, stepId, fingerprint])
    if (inserted.rowCount !== 1) invalid()
  }
}
/** Reads only transaction-bound receipt rows; exact Step counts consume credits without refunds or replay writes. */
export async function readChildStepReservationProjection(client: Queryable, scope: ChildStepScope, currentTaskId?: string,
  currentAttempt?: number): Promise<ChildStepReservationProjection> {
  const result = await client.query<Row>(`SELECT reservation.*, event."id" AS "eventId", event."sequence"::text AS "eventSequence",
      event."type" AS "eventType", event."actor" AS "eventActor", event."itemId" AS "eventItemId", event."taskId" AS "eventTaskId",
      event."causationId" AS "eventCausationId", event."idempotencyKey" AS "eventKey", event."payload" AS "receiptPayload",
      step."id" AS "stepId", step."taskId" AS "stepTaskId", step."attempt" AS "stepAttempt",
      task."parentTaskId", task."role", task."taskType", task."allowedActions", task."attemptCount" AS "taskAttempt",
      task."status" AS "taskStatus", task."completedAt", task."leaseOwner", task."leaseExpiresAt",
      (SELECT COUNT(*)::text FROM "agent_steps" AS physical WHERE physical."sessionId" = reservation."sessionId"
        AND physical."turnId" = reservation."turnId" AND physical."taskId" = reservation."taskId"
        AND physical."attempt" = reservation."attempt") AS "physicalSteps"
    FROM "agent_child_step_reservations" AS reservation
    JOIN "agent_sessions" AS session ON session."id" = reservation."sessionId" AND session."userId" = reservation."userId"
    JOIN "agent_turns" AS turn ON turn."id" = reservation."turnId" AND turn."sessionId" = reservation."sessionId" AND turn."userId" = reservation."userId"
    JOIN "sub_agent_tasks" AS root ON root."id" = reservation."rootTaskId" AND root."sessionId" = reservation."sessionId" AND root."turnId" = reservation."turnId"
    JOIN "sub_agent_tasks" AS task ON task."id" = reservation."taskId" AND task."sessionId" = reservation."sessionId" AND task."turnId" = reservation."turnId"
    LEFT JOIN "agent_events" AS event ON event."id" = reservation."receiptEventId"
      AND event."sessionId" = reservation."sessionId" AND event."turnId" = reservation."turnId"
    LEFT JOIN "agent_steps" AS step ON step."id" = reservation."planStepId"
      AND step."sessionId" = reservation."sessionId" AND step."turnId" = reservation."turnId"
    WHERE reservation."userId" = $1 AND reservation."sessionId" = $2 AND reservation."turnId" = $3
      AND reservation."rootTaskId" = $4 AND turn."rootTaskId" = $4 AND root."rootTaskId" = $4
    ORDER BY reservation."taskId", reservation."attempt"`, [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId])
  const taskIds = new Set<string>(), byTask = new Map<string, Row[]>(); let reservedSteps = 0, currentRemaining = 0, currentPolicy: ChildStepReservationPolicy | null = null
  for (const row of result.rows) {
    const taskId = String(row.taskId), attempt = count(String(row.attempt)), physical = count(row.physicalSteps)
    if (!taskId || taskIds.has(`${taskId}:${attempt}`) || row.state !== "reserved" && row.state !== "terminal" && row.state !== "held"
      || Number(row.policyVersion) !== 1 || row.policy !== CHILD_STEP_RESERVATION_POLICY || Number(row.reservedSteps) !== CHILD_STEP_RESERVATION_LIMIT
      || attempt < 1 || physical > CHILD_STEP_RESERVATION_LIMIT
      || row.parentTaskId !== scope.rootTaskId || !directScoutSearch(row.role, row.taskType, row.allowedActions) || !exactActions(row.allowedActions)
      || row.eventId !== row.receiptEventId || row.stepId !== row.planStepId || row.stepTaskId !== scope.rootTaskId || Number(row.stepAttempt) !== 1
      || !validReceipt(row, scope, [{ taskId, nodeKey: String(row.nodeKey), policy: CHILD_STEP_RESERVATION_POLICY }])
      || Number(row.graphRevision) !== 1 || !/^[0-9a-f]{64}$/.test(String(row.planFingerprint))) invalid()
    taskIds.add(`${taskId}:${attempt}`); const records = byTask.get(taskId) ?? []; records.push(row); byTask.set(taskId, records)
    const status = String(row.taskStatus), taskAttempt = count(String(row.taskAttempt)), claimed = row.claimedAt != null
    const remaining = Math.max(0, CHILD_STEP_RESERVATION_LIMIT - physical)
    if (row.state === "reserved") {
      if (row.terminalAt != null || row.heldAt != null || (claimed && attempt > taskAttempt) || (!claimed && (attempt !== taskAttempt + 1 || !["queued", "waiting"].includes(status)))) invalid()
      if (!["queued", "running", "retrying", "waiting", "waiting_for_user"].includes(status) && row.completedAt == null) invalid()
      reservedSteps += remaining
      if (taskId === currentTaskId && attempt === currentAttempt && claimed) { currentRemaining = remaining; currentPolicy = CHILD_STEP_RESERVATION_POLICY }
    } else if (row.state === "terminal") {
      if (row.terminalAt == null || !["completed", "failed", "interrupted", "cancelled", "closed"].includes(String(row.terminalStatus)) || attempt > taskAttempt) invalid()
    } else {
      if (row.heldAt == null || row.heldReason !== "lease_expired" || row.terminalAt != null || attempt !== taskAttempt || row.completedAt == null) invalid()
      reservedSteps += remaining
    }
  }
  for (const [taskId, rows] of byTask) {
    rows.sort((a, b) => Number(a.attempt) - Number(b.attempt))
    for (let index = 0; index < rows.length; index++) if (Number(rows[index]?.attempt) !== index + 1) invalid()
    const taskRow = rows[rows.length - 1]!
    const active = rows.filter(row => row.state !== "terminal")
    if (active.length > 1 || active.length === 1 && Number(active[0]?.attempt) < Number(taskRow.taskAttempt)) invalid()
    const taskStatus = String(taskRow.taskStatus), taskAttempt = count(String(taskRow.taskAttempt))
    if (active.length === 0 && !["completed", "failed", "interrupted", "cancelled", "closed"].includes(taskStatus)) invalid()
    if (active.length === 1) {
      const current = active[0]!, currentAttempt = Number(current.attempt), claimed = current.claimedAt != null
      if (current.state === "held") {
        if (!["failed", "interrupted", "cancelled", "closed"].includes(taskStatus)) invalid()
      } else if (claimed) {
        if (currentAttempt !== taskAttempt || !["running", "queued", "waiting", "waiting_for_user"].includes(taskStatus)) invalid()
      } else if (currentAttempt !== taskAttempt + 1 || (taskStatus !== "queued" && taskStatus !== "waiting")) invalid()
    }
    if (taskId === currentTaskId && !currentPolicy && active.some(row => Number(row.attempt) === currentAttempt)) invalid()
  }
  const missing = await client.query<Row>(`SELECT task."id" FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $1
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId" AND turn."userId" = $1
    WHERE task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4 AND task."parentTaskId" = $4
      AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
      AND task."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')
      AND turn."rootTaskId" = $4 AND NOT EXISTS (SELECT 1 FROM "agent_child_step_reservations" AS reservation
        WHERE reservation."taskId" = task."id" AND reservation."sessionId" = task."sessionId" AND reservation."turnId" = task."turnId")`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId])
  if (missing.rows.length) invalid()
  return { reservedSteps, currentAttemptReservedSteps: currentRemaining, currentAttemptPolicy: currentPolicy, ledgerTaskIds: [...byTask.keys()] }
}
export async function markChildStepAttemptClaimed(client: Queryable, scope: ChildStepScope, taskId: string, attempt: number,
  resumeSameAttempt: boolean): Promise<boolean> {
  const row = await client.query<Row>(`SELECT reservation."state", reservation."claimedAt", task."attemptCount", task."status",
      task."rootTaskId", task."parentTaskId", task."role", task."taskType", task."allowedActions"
    FROM "agent_child_step_reservations" AS reservation JOIN "sub_agent_tasks" AS task
      ON task."id" = reservation."taskId" AND task."sessionId" = reservation."sessionId" AND task."turnId" = reservation."turnId"
    WHERE reservation."userId" = $1 AND reservation."sessionId" = $2 AND reservation."turnId" = $3
      AND reservation."rootTaskId" = $4 AND reservation."taskId" = $5 AND reservation."attempt" = $6 FOR UPDATE OF reservation`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, taskId, attempt])
  if (!row.rows.length) return false
  const value = row.rows[0]!
  if (row.rows.length !== 1 || value.state !== "reserved" || Number(value.attemptCount) !== attempt
    || value.status !== "running" || value.rootTaskId !== scope.rootTaskId || value.parentTaskId !== scope.rootTaskId
    || !directScoutSearch(value.role, value.taskType, value.allowedActions) || !exactActions(value.allowedActions)
    || (value.claimedAt != null) !== resumeSameAttempt) invalid()
  if (resumeSameAttempt) return true
  const updated = await client.query(`UPDATE "agent_child_step_reservations" SET "claimedAt" = clock_timestamp()
    WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4
      AND "taskId" = $5 AND "attempt" = $6 AND "state" = 'reserved' AND "claimedAt" IS NULL`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, taskId, attempt])
  if (updated.rowCount !== 1) invalid()
  return true
}
export async function finishChildStepAttempt(client: Queryable, scope: ChildStepScope, taskId: string, attempt: number,
  status: string, retryAttempt?: number): Promise<void> {
  if (!["completed", "failed", "interrupted", "cancelled", "closed"].includes(status)) invalid()
  const updated = await client.query(`UPDATE "agent_child_step_reservations" SET "state" = 'terminal', "terminalAt" = clock_timestamp(), "terminalStatus" = $7
    WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4
      AND "taskId" = $5 AND "attempt" = $6 AND "state" = 'reserved' AND "claimedAt" IS NOT NULL`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, taskId, attempt, status])
  if (updated.rowCount !== 1) invalid()
  if (retryAttempt === undefined) return
  if (retryAttempt !== attempt + 1) invalid()
  const next = await client.query(`INSERT INTO "agent_child_step_reservations"
      ("id", "userId", "sessionId", "turnId", "rootTaskId", "taskId", "attempt", "policyVersion", "policy", "reservedSteps",
       "state", "receiptEventId", "receiptSequence", "graphItemId", "graphRevision", "nodeKey", "planStepId", "planFingerprint")
    SELECT $7, "userId", "sessionId", "turnId", "rootTaskId", "taskId", $8, "policyVersion", "policy", "reservedSteps",
      'reserved', "receiptEventId", "receiptSequence", "graphItemId", "graphRevision", "nodeKey", "planStepId", "planFingerprint"
    FROM "agent_child_step_reservations" WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3
      AND "rootTaskId" = $4 AND "taskId" = $5 AND "attempt" = $6 AND "state" = 'terminal'`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, taskId, attempt, `child-step-reservation-${randomUUID()}`, retryAttempt])
  if (next.rowCount !== 1) invalid()
}
export async function holdExpiredChildStepAttempt(client: Queryable, scope: ChildStepScope, taskId: string, attempt: number): Promise<void> {
  const updated = await client.query(`UPDATE "agent_child_step_reservations" SET "state" = 'held', "heldAt" = clock_timestamp(), "heldReason" = 'lease_expired'
    WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4
      AND "taskId" = $5 AND "attempt" = $6 AND "state" = 'reserved' AND "claimedAt" IS NOT NULL`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, taskId, attempt])
  if (updated.rowCount !== 1) invalid()
}

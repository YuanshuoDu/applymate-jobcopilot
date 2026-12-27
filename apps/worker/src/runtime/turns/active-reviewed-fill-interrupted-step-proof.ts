import type { PoolClient } from "pg"
import { canonicalJson } from "@jobcopilot/shared"
import type { ActiveReviewedFillReclaimRecord } from "./active-reviewed-fill-reclaim-receipt.js"
import { readActiveReviewedFillStepOriginWithClient, type ActiveReviewedFillStepOriginRecord } from "./active-reviewed-fill-step-origin.js"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import type { TurnLease } from "./lease.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey, parseCognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { matchesAgentOutboxIdentity, type AgentOutboxIdentity, type AgentOutboxPayload } from "../outbox-identity.js"
import { toRepositoryJson } from "./turn-engine-types.js"

type Row = Record<string, unknown>
type Client = Pick<PoolClient, "query">
type TimelineRead = Readonly<{ ok: true; stepStarted: Row; modelStarted: Row }> | Readonly<{ ok: false; stage:
  | "model_step_started" | "model_event_window" | "model_turn_started" | "model_agenda" | "model_started" | "event_outbox" }>
const ROOT_STEP_TERMINAL = ["completed", "failed", "interrupted", "waiting_for_tool", "waiting_for_approval", "waiting_for_user"]
export type ActiveReviewedFillInterruptedStepProofStage = "identity" | "owner_scope" | "step_rows" | "step_origin"
  | "late_input" | "step_effects" | "model_step_started" | "model_event_window" | "model_turn_started"
  | "model_agenda" | "model_started" | "event_outbox"
type Observe = (stage: ActiveReviewedFillInterruptedStepProofStage) => void
export type ActiveReviewedFillInterruptedStepProof = Readonly<{
  origin: ActiveReviewedFillStepOriginRecord
  stepId: string; stepOrdinal: number; stepAttempt: number; inputThroughSequence: string
  stepCount: number; toolCallCount: number
  accountingSteps: readonly Readonly<Row>[]
  stepUsage: Readonly<{ inputTokens: unknown; outputTokens: unknown; estimatedCostUsd: unknown }>
  turnUsage: Readonly<{ inputTokens: unknown; outputTokens: unknown; estimatedCostUsd: unknown }>
  stepStartedEventId: string; modelStartedEventId: string; recordedAt: string
}>

/** Reads only the exact old Step whose model request started but has no durable outcome. */
export async function readActiveReviewedFillInterruptedStepProof(client: Client, input: Readonly<{
  lease: TurnLease; reclaim: ActiveReviewedFillReclaimRecord; settled: ApprovedFillSettledTerminalProof
}>, observe?: Observe): Promise<ActiveReviewedFillInterruptedStepProof | null> {
  const { lease, reclaim, settled } = input, r = reclaim.receipt
  if (!matchesApprovedAttempt(lease, r, settled)) return unavailable(observe, "identity")
  const current = await client.query<Row>(`SELECT session."id" AS "sessionId",session."userId",session."status" AS "sessionStatus",
      turn."id" AS "turnId",turn."rootTaskId",turn."source",turn."executionMode",turn."status" AS "turnStatus",
      turn."leaseOwnerId",turn."leaseVersion",turn."leaseStartedAt",turn."leaseExpiresAt",turn."revision",
      turn."completedAt",turn."error",turn."finalResponse",turn."inputTokens" AS "turnInputTokens",
      turn."outputTokens" AS "turnOutputTokens",turn."estimatedCostUsd" AS "turnEstimatedCostUsd",
      root."status" AS "rootStatus",root."attemptCount",root."leaseOwner" AS "rootLeaseOwner",
      root."leaseExpiresAt" AS "rootLeaseExpiresAt",root."absoluteDeadlineAt",root."interruptRequestedAt",
      root."failureReason",root."completedAt" AS "rootCompletedAt",root."closedAt",root."nextAttemptAt",
      clock_timestamp() AS "checkedAt"
    FROM "agent_sessions" session JOIN "agent_turns" turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
    JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId" AND root."rootTaskId"=root."id"
      AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
    WHERE session."id"=$1 AND session."userId"=$2 AND session."status"='running'
      AND turn."id"=$3 AND turn."rootTaskId"=$4 AND turn."source"='user' AND turn."executionMode"='canonical_task_graph'
      AND turn."status"='in_progress' AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6
      AND turn."leaseStartedAt"=$7 AND turn."leaseExpiresAt"=$8 AND turn."revision"=$9
      AND turn."completedAt" IS NULL AND turn."error" IS NULL AND turn."finalResponse" IS NULL
      AND turn."leaseExpiresAt">clock_timestamp() AND root."status"='running' AND root."attemptCount"=$10
      AND root."leaseOwner"=$5 AND root."leaseExpiresAt"=turn."leaseExpiresAt"
      AND root."leaseExpiresAt">clock_timestamp() AND (root."absoluteDeadlineAt" IS NULL OR root."absoluteDeadlineAt">clock_timestamp())
      AND root."interruptRequestedAt" IS NULL AND root."failureReason" IS NULL AND root."completedAt" IS NULL
      AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "agent_events" stopped WHERE stopped."sessionId"=$1 AND stopped."turnId"=$3
        AND stopped."type"='turn.interrupted')
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" stopped WHERE stopped."idempotencyKey"=$11)
      AND NOT EXISTS (SELECT 1 FROM "agent_events" pause WHERE pause."sessionId"=$1 AND pause."turnId"=$3
        AND pause."type"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM "agent_events" resumed
          WHERE resumed."sessionId"=$1 AND resumed."turnId"=$3 AND resumed."type"='session.resume_requested'
            AND resumed."sequence">pause."sequence"))`,
  [lease.sessionId, lease.userId, lease.turnId, r.rootTaskId, lease.ownerId, lease.leaseVersion, lease.leaseStartedAt,
    lease.leaseExpiresAt, r.queuedRevision + 1, r.rootAttemptCount, "agent-task-graph-stop:" + lease.sessionId + ":" + lease.turnId])
  const scope = current.rows[0]
  if (current.rows.length !== 1 || !scope || scope.sessionId !== lease.sessionId || scope.userId !== lease.userId
    || scope.sessionStatus !== "running" || scope.turnId !== lease.turnId || scope.rootTaskId !== r.rootTaskId
    || scope.turnStatus !== "in_progress" || scope.source !== "user" || scope.executionMode !== "canonical_task_graph"
    || scope.leaseOwnerId !== lease.ownerId || scope.leaseVersion !== lease.leaseVersion
    || !sameDate(scope.leaseStartedAt, lease.leaseStartedAt) || !sameDate(scope.leaseExpiresAt, lease.leaseExpiresAt)
    || scope.revision !== r.queuedRevision + 1 || scope.completedAt != null || scope.error != null || scope.finalResponse != null
    || scope.rootStatus !== "running" || scope.attemptCount !== r.rootAttemptCount || scope.rootLeaseOwner !== lease.ownerId
    || !sameDate(scope.rootLeaseExpiresAt, lease.leaseExpiresAt) || scope.interruptRequestedAt != null
    || scope.failureReason != null || scope.rootCompletedAt != null || scope.closedAt != null || scope.nextAttemptAt != null
    || !date(scope.checkedAt) || !counter(scope.turnInputTokens) || !counter(scope.turnOutputTokens)
    || !decimal(scope.turnEstimatedCostUsd)) return unavailable(observe, "owner_scope")

  const steps = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","ordinal","attempt","status",
      "inputThroughSequence","consumedInputIds","inputTokens","outputTokens","estimatedCostUsd","finishReason","errorCode",
      "startedAt","completedAt" FROM "agent_steps" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
    ORDER BY "ordinal" ASC,"attempt" ASC LIMIT 65 FOR UPDATE`, [lease.sessionId, lease.turnId, r.rootTaskId])
  if (steps.rows.length < 1 || steps.rows.length > 64) return unavailable(observe, "step_rows")
  const last = steps.rows[steps.rows.length - 1]!, stepId = last.id
  if (!validId(stepId) || last.sessionId !== lease.sessionId || last.turnId !== lease.turnId || last.taskId !== r.rootTaskId
    || !counter(last.ordinal) || !counter(last.attempt) || last.status !== "streaming" || last.completedAt != null
    || last.finishReason != null || last.errorCode != null || !validIds(last.consumedInputIds) || !date(last.startedAt)
    || !counter(last.inputTokens) || !counter(last.outputTokens) || !decimal(last.estimatedCostUsd)) return unavailable(observe, "step_rows")
  if (!steps.rows.every((step, index) => counter(step.ordinal) && counter(step.inputTokens) && counter(step.outputTokens)
    && typeof step.estimatedCostUsd === "string" && /^\d+(?:\.\d+)?$/.test(step.estimatedCostUsd)
    && /^\d{1,19}$/.test(String(step.inputThroughSequence))
    && (index === steps.rows.length - 1 ? step === last && step.status === "streaming" && step.completedAt == null
      : ROOT_STEP_TERMINAL.includes(String(step.status)) && date(step.completedAt)))) return unavailable(observe, "step_rows")
  const origin = await readActiveReviewedFillStepOriginWithClient(client, {
    userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: r.rootTaskId, stepId,
  })
  if (!origin || !matchesOrigin(origin, lease, reclaim, settled) || origin.origin.stepOrdinal !== last.ordinal
    || origin.origin.stepAttempt !== last.attempt || origin.origin.inputThroughSequence !== String(last.inputThroughSequence)) return unavailable(observe, "step_origin")
  const pending = await client.query<Row>(`SELECT "id" FROM "agent_inputs" WHERE "sessionId"=$1 AND "userId"=$2
      AND "targetTurnId"=$3 AND "delivery"='steer' AND "status" IN ('accepted','queued','consumed')
      AND "cancelledAt" IS NULL AND "acceptedSequence">$4::bigint LIMIT 1 FOR SHARE`,
  [lease.sessionId, lease.userId, lease.turnId, origin.origin.inputThroughSequence])
  if (pending.rows.length !== 0) return unavailable(observe, "late_input")

  const [items, waits, tools] = await Promise.all([
    client.query<Row>(`SELECT "id" FROM "agent_items" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
      AND "stepId"=$4 LIMIT 1 FOR SHARE`, [lease.sessionId, lease.turnId, r.rootTaskId, stepId]),
    client.query<Row>(`SELECT "id" FROM "agent_wait_conditions" WHERE "userId"=$1 AND "sessionId"=$2 AND "turnId"=$3
      AND "parentTaskId"=$4 AND "stepId"=$5 LIMIT 1 FOR SHARE`, [lease.userId, lease.sessionId, lease.turnId, r.rootTaskId, stepId]),
    client.query<Row>(`SELECT COUNT(*) FILTER (WHERE "type"='tool_call')::int AS "toolCallCount",
      COUNT(*) FILTER (WHERE "status" NOT IN ('completed','failed','interrupted'))::int AS "openCount"
      FROM "agent_items" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
        AND "type" IN ('tool_call','tool_result')`, [lease.sessionId, lease.turnId, r.rootTaskId]),
  ])
  const toolCount = tools.rows[0]
  if (items.rows.length !== 0 || waits.rows.length !== 0 || tools.rows.length !== 1
    || !counter(toolCount?.toolCallCount) || toolCount?.openCount !== 0) return unavailable(observe, "step_effects")
  const timeline = await readModelTimeline(client, lease, r.rootTaskId, stepId, Number(last.ordinal))
  if (!timeline.ok) return unavailable(observe, timeline.stage)
  if (!validId(timeline.stepStarted.id)) return unavailable(observe, "model_step_started")
  if (!validId(timeline.modelStarted.id)) return unavailable(observe, "model_started")
  return Object.freeze({ origin, stepId, stepOrdinal: Number(last.ordinal), stepAttempt: Number(last.attempt),
    inputThroughSequence: origin.origin.inputThroughSequence, stepCount: steps.rows.length, toolCallCount: toolCount.toolCallCount,
    accountingSteps: Object.freeze(steps.rows.map(step => Object.freeze({ ...step }))),
    stepUsage: Object.freeze({ inputTokens: last.inputTokens, outputTokens: last.outputTokens, estimatedCostUsd: last.estimatedCostUsd }),
    turnUsage: Object.freeze({ inputTokens: scope.turnInputTokens, outputTokens: scope.turnOutputTokens, estimatedCostUsd: scope.turnEstimatedCostUsd }),
    stepStartedEventId: timeline.stepStarted.id, modelStartedEventId: timeline.modelStarted.id,
    recordedAt: date(scope.checkedAt)!.toISOString() })
}

function unavailable(observe: Observe | undefined, stage: ActiveReviewedFillInterruptedStepProofStage): null {
  try { observe?.(stage) } catch { /* Diagnostics cannot affect proof decisions. */ }
  return null
}

async function readModelTimeline(client: Client, lease: TurnLease, rootTaskId: string, stepId: string, ordinal: number): Promise<TimelineRead> {
  const startKey = "turn:" + lease.turnId + ":event:step-started:" + stepId
  const started = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","itemId","sequence","type","actor",
      "correlationId","causationId","idempotencyKey","payload" FROM "agent_events"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND "idempotencyKey"=$3 LIMIT 2 FOR SHARE`, [lease.sessionId, lease.turnId, startKey])
  const stepEvent = started.rows[0], stepSeq = sequence(stepEvent?.sequence)
  if (started.rows.length !== 1 || !stepEvent || !stepSeq || !eventBase(stepEvent, lease, rootTaskId, stepId, "step.started", startKey)
    || !exactJson(stepEvent.payload, { stepId, ordinal, taskId: rootTaskId })) return { ok: false, stage: "model_step_started" }
  const timeline = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","itemId","sequence","type","actor",
      "correlationId","causationId","idempotencyKey","payload" FROM "agent_events"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND "sequence">=$3::bigint AND "taskId"=$4
    ORDER BY "sequence" ASC LIMIT 5 FOR SHARE`, [lease.sessionId, lease.turnId, stepSeq, rootTaskId])
  if (timeline.rows.length < 2 || timeline.rows.length > 3 || timeline.rows.length === 5 || timeline.rows[0]?.id !== stepEvent.id)
    return { ok: false, stage: "model_event_window" }
  const turnKey = "turn:" + lease.turnId + ":event:turn-started"
  const turnStarts = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","itemId","sequence","type","actor",
      "correlationId","causationId","idempotencyKey","payload" FROM "agent_events"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND "idempotencyKey"=$3 LIMIT 2 FOR SHARE`, [lease.sessionId, lease.turnId, turnKey])
  const turnStart = turnStarts.rows[0]
  if (turnStarts.rows.length !== 1 || !turnStart || !eventBase(turnStart, lease, rootTaskId, lease.turnId, "turn.started", turnKey)
    || turnStart.causationId !== null || !object(turnStart.payload) || object(turnStart.payload)!.taskId !== rootTaskId
    || object(turnStart.payload)!.rootTaskId !== rootTaskId || stepEvent.causationId !== turnStart.id) return { ok: false, stage: "model_turn_started" }
  let modelIndex = 1
  if (timeline.rows.length === 3) {
    const agenda = timeline.rows[1]!, agendaSuffix = cognitiveAgendaReceiptIdempotencyKey(stepId)
    const agendaKey = agendaSuffix ? `turn:${lease.turnId}:event:${agendaSuffix}` : null
    if (!agendaKey || !eventBase(agenda, lease, rootTaskId, stepId, COGNITIVE_AGENDA_EVENT_TYPE, agendaKey)
      || agenda.causationId !== stepEvent.id || !parseCognitiveAgendaReceipt(agenda.payload, {
        sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootTaskId, stepId,
      })) return { ok: false, stage: "model_agenda" }
    modelIndex = 2
  }
  const modelStarted = timeline.rows[modelIndex]!, modelKey = "turn:" + lease.turnId + ":event:model-started:" + stepId
  const model = object(modelStarted.payload)
  if (!eventBase(modelStarted, lease, rootTaskId, stepId, "model.started", modelKey)
    || modelStarted.causationId !== timeline.rows[modelIndex - 1]!.id || !model
    || Object.keys(model).sort().join(",") !== "model,provider,taskId" || model.taskId !== rootTaskId
    || !validText(model.provider) || !validText(model.model)) return { ok: false, stage: "model_started" }
  for (const event of [stepEvent, ...(modelIndex === 2 ? [timeline.rows[1]!] : []), modelStarted]) {
    if (!await hasEventOutbox(client, event)) return { ok: false, stage: "event_outbox" }
  }
  return { ok: true, stepStarted: stepEvent, modelStarted }
}

async function hasEventOutbox(client: Client, event: Row): Promise<boolean> {
  const owner = { sessionId: String(event.sessionId), turnId: String(event.turnId), taskId: String(event.taskId) }
  const payload = { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId, itemId: event.itemId,
    sequence: String(event.sequence), type: event.type, actor: event.actor, correlationId: event.correlationId,
    causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: toRepositoryJson(event.payload) }
  const expectedPayload: AgentOutboxPayload = { eventId: String(event.id), sessionId: owner.sessionId, turnId: owner.turnId,
    taskId: owner.taskId, itemId: event.itemId as string | null, sequence: String(event.sequence), type: String(event.type),
    actor: String(event.actor), correlationId: String(event.correlationId), causationId: event.causationId as string | null,
    idempotencyKey: String(event.idempotencyKey), payload: toRepositoryJson(event.payload) }
  const expected: AgentOutboxIdentity = { id: "agent-outbox-" + String(event.id), topic: "agent.events", aggregateId: owner.sessionId,
    idempotencyKey: "agent-event:" + String(event.id), payload: expectedPayload }
  const rows = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload"
    FROM "agent_outbox" WHERE "idempotencyKey"=$1 OR "id"=$2 LIMIT 2 FOR SHARE`, [expected.idempotencyKey, expected.id])
  return rows.rows.length === 1 && matchesAgentOutboxIdentity(rows.rows[0], expected)
}

function matchesApprovedAttempt(lease: TurnLease, r: ActiveReviewedFillReclaimRecord["receipt"], p: ApprovedFillSettledTerminalProof): boolean {
  return p.schemaVersion === "agent-harness.v2.approved-fill-settled-terminal-proof.v1" && p.terminalState === "completed"
    && p.submittedResponsePresent === true && p.userId === r.userId && p.sessionId === r.sessionId && p.fillTurnId === r.fillTurnId
    && p.rootTaskId === r.rootTaskId && p.applicationTaskId === r.applicationTaskId && p.jobId === r.jobId
    && p.workerTaskId === r.workerTaskId && p.approvalId === r.approvalId && p.approvalScopeHash === r.constraintHash
    && p.approvalConsumedAt === r.consumedAt && p.submissionAttemptId === r.reservationId && p.artifactHash === r.artifactHash
    && p.executionId === r.executionId && p.startedEventId === r.startEventId && !!p.settledEventId && !!p.terminalEventId
    && p.turnOwnerId === lease.ownerId && p.turnLeaseVersion === lease.leaseVersion
    && p.turnLeaseStartedAt === lease.leaseStartedAt.toISOString() && p.turnLeaseExpiresAt === lease.leaseExpiresAt.toISOString()
}
function matchesOrigin(origin: ActiveReviewedFillStepOriginRecord, lease: TurnLease, record: ActiveReviewedFillReclaimRecord,
  proof: ApprovedFillSettledTerminalProof): boolean {
  const o = origin.origin, r = record.receipt
  const oldExpiry = Date.parse(o.turnLeaseExpiresAt), generationExpiry = Date.parse(r.generationLeaseExpiresAt)
  const reclaimedExpiry = Date.parse(r.effectiveLeaseExpiresAt), oldRootExpiry = Date.parse(o.rootLeaseExpiresAt)
  const recordedAt = Date.parse(o.recordedAt), consumedAt = Date.parse(proof.approvalConsumedAt)
  return o.userId === lease.userId && o.sessionId === lease.sessionId && o.turnId === lease.turnId
    && o.rootTaskId === r.rootTaskId && o.turnOwnerId === r.turnOwnerId && o.turnLeaseVersion === r.turnLeaseVersion
    && o.turnLeaseStartedAt === r.turnLeaseStartedAt && o.turnRevision === r.turnRevision
    && o.rootAttemptCount === r.rootAttemptCount && o.rootLeaseOwnerId === r.rootLeaseOwnerId
    && Number.isFinite(oldExpiry) && Number.isFinite(generationExpiry) && Number.isFinite(reclaimedExpiry)
    && Number.isFinite(oldRootExpiry) && oldExpiry <= generationExpiry && generationExpiry <= reclaimedExpiry
    && oldRootExpiry <= Date.parse(r.effectiveRootLeaseExpiresAt) && recordedAt <= consumedAt && o.turnOwnerId === r.rootLeaseOwnerId
}
function eventBase(row: Row, lease: TurnLease, taskId: string, correlationId: string, type: string, key: string): boolean {
  return validId(row.id) && row.sessionId === lease.sessionId && row.turnId === lease.turnId && row.taskId === taskId
    && row.itemId === null && row.type === type && row.actor === "orchestrator" && row.correlationId === correlationId
    && row.idempotencyKey === key && sequence(row.sequence) !== null
}
function validIds(value: unknown): boolean {
  const rows = Array.isArray(value) ? value : typeof value === "string" ? parseArray(value) : null
  return !!rows && rows.length <= 64 && rows.every(item => validId(item)) && new Set(rows).size === rows.length
}
function parseArray(value: string): unknown[] | null { try { const parsed = JSON.parse(value) as unknown; return Array.isArray(parsed) ? parsed : null } catch { return null } }
function exactJson(value: unknown, expected: unknown): boolean { try { return canonicalJson(value) === canonicalJson(expected) } catch { return false } }
function object(value: unknown): Row | null {
  let parsed = value
  if (typeof parsed === "string") { try { parsed = JSON.parse(parsed) as unknown } catch { return null } }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : null
}
function validText(value: unknown): value is string { return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256 }
function validId(value: unknown): value is string { return validText(value) && !/[\u0000-\u001f\u007f]/.test(value) }
function counter(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 }
function decimal(value: unknown): boolean {
  return typeof value === "string" ? /^[0-9]+(?:\.[0-9]+)?$/.test(value) : typeof value === "number" && Number.isFinite(value) && value >= 0
}
function date(value: unknown): Date | null { const d = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null; return d && Number.isFinite(d.getTime()) ? d : null }
function sameDate(left: unknown, right: Date): boolean { const d = date(left); return d !== null && d.getTime() === right.getTime() }
function sequence(value: unknown): bigint | null { try { const n = BigInt(String(value)); return n > 0n ? n : null } catch { return null } }

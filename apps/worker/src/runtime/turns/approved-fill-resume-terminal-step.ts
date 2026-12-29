import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { canonicalJson } from "@jobcopilot/shared"
import {
  readCanonicalApprovedApplicationSubmitResumeProof, sameCanonicalApprovedApplicationSubmitResumeProof,
  type CanonicalApprovedApplicationSubmitResumeProof,
} from "../canonical-approved-application-submit-resume-proof.js"
import { readApprovedFillSettledTerminalProof, type ApprovedFillSettledTerminalProof, type ApprovedFillSettledApprovalInspector } from "./approved-fill-settled-terminal-proof.js"
import { readRootTaskHistoryChronologyWitness, type RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { matchesAgentOutboxIdentity } from "../outbox-identity.js"
import { getApprovedFillTerminalClaim, type ApprovedFillTerminalProof } from "./approved-fill-terminal-claim.js"
import type { TurnLease } from "./lease.js"
import { enforceRootStepAndUsageBudgets } from "./turn-engine-root-budget.js"
import type { AtomicTurnCompletionInput, TurnEngineEvent, TurnEngineEventInput } from "./turn-engine-types.js"

type Client = PoolClient
type Row = Record<string, unknown>
const descriptorBrand: unique symbol = Symbol("ApprovedFillResumeTerminalStep")
export type ApprovedFillResumeTerminalStepDescriptor = Readonly<{ [descriptorBrand]: true }>
type CommonDescriptorInput = Readonly<{
  lease: TurnLease; rootTaskId: string
  ordinal: number; inputThroughSequence: bigint; modelProfileSnapshot: RepositoryJsonValue
  stepCount: number; toolCallCount: number
}>
type DescriptorInput = CommonDescriptorInput & Readonly<{ proof: CanonicalApprovedApplicationSubmitResumeProof; approvals?: never }>
  | CommonDescriptorInput & Readonly<{ proof: ApprovedFillSettledTerminalProof; approvals: ApprovedFillSettledApprovalInspector }>
type DescriptorData = Omit<CommonDescriptorInput, "modelProfileSnapshot"> & Readonly<{ stepId: string; modelProfileSnapshot: string }>
  & (Readonly<{ proof: CanonicalApprovedApplicationSubmitResumeProof; approvals?: never }>
    | Readonly<{ proof: ApprovedFillSettledTerminalProof; approvals: ApprovedFillSettledApprovalInspector }>)
const descriptors = new WeakMap<object, DescriptorData>()

export function approvedFillResumeTerminalStepId(lease: TurnLease, ordinal: number): string {
  const turnHash = createHash("sha256").update(lease.turnId, "utf8").digest("hex")
  return `approved-fill-resume:${turnHash}:${lease.leaseVersion}:${ordinal}`
}

/** Plans one terminal Step using only the receipt on the exact in-process claimed lease. */
export function createApprovedFillResumeTerminalStepDescriptor(input: DescriptorInput): ApprovedFillResumeTerminalStepDescriptor {
  const { proof, lease, rootTaskId, ordinal, inputThroughSequence, stepCount, toolCallCount } = input
  if (!proof || getApprovedFillTerminalClaim(lease) !== proof || !sameLease(proof, lease)
    || proof.rootTaskId !== rootTaskId || !validId(rootTaskId) || !Number.isSafeInteger(ordinal) || ordinal < 1
    || typeof inputThroughSequence !== "bigint" || inputThroughSequence < 0n
    || !Number.isSafeInteger(stepCount) || stepCount < 1 || !Number.isSafeInteger(toolCallCount) || toolCallCount < 0) {
    throw new Error("approved_fill_terminal_descriptor_invalid")
  }
  const stepId = approvedFillResumeTerminalStepId(lease, ordinal)
  const token = Object.freeze({ [descriptorBrand]: true as const })
  descriptors.set(token, Object.freeze({ ...input, stepId, modelProfileSnapshot: canonicalJson(input.modelProfileSnapshot) }))
  return token
}

export function approvedFillResumeTerminalStepData(value: unknown): DescriptorData | undefined {
  return value && typeof value === "object" ? descriptors.get(value) : undefined
}

/** The caller owns the source fence, history lock, owner row locks and commit or rollback. */
export async function writeApprovedFillResumeTerminalStep(input: Readonly<{
  client: Client; owner: TurnExecutionOwnerFence; terminal: AtomicTurnCompletionInput
  descriptor: ApprovedFillResumeTerminalStepDescriptor; now: Date; alreadyCommitted: boolean
  chronologyLock: RootTaskHistoryChronologyLock
  appendEvent: (client: Client, event: TurnEngineEventInput) => Promise<TurnEngineEvent>
}>): Promise<string> {
  const { client, owner, terminal, chronologyLock, now } = input
  const data = approvedFillResumeTerminalStepData(input.descriptor)
  if (!data || !matchesOwner(data, owner, terminal) || !validDate(now) || chronologyLock?.userId !== owner.userId) throw conflict()
  const transaction = await client.query<Row>(`SELECT pg_current_xact_id()::text AS "xid8", current_setting('app.user_id', true) AS "userId"`)
  if (transaction.rows.length !== 1 || transaction.rows[0]?.xid8 !== chronologyLock.xid8 || transaction.rows[0]?.userId !== owner.userId) throw conflict()
  if (!input.alreadyCommitted) {
    const checkedAt = await liveOwnerTime(client, owner, "schemaVersion" in data.proof)
    const current = await readCurrentProof(client, data, checkedAt)
    if (!current || !sameApprovedFillTerminalProof(data.proof, current)) throw conflict()
  }

  const start = await readTurnStarted(client, owner)
  const witness = await readRootTaskHistoryChronologyWitness(client, { userId: owner.userId, sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, boundary: "turn_start", boundaryEventId: start.id })
  if (!witness) throw conflict()
  const { stepId, ordinal } = data
  const started = stepEvent(owner, stepId, "started", start.id, { stepId, ordinal, taskId: owner.taskId })
  const completed = stepEvent(owner, stepId, "completed", started.id, { stepId, status: "completed", taskId: owner.taskId })
  if (input.alreadyCommitted) return verifyStepReceipt(client, data, start.sequence, started, completed)

  await enforceRootStepAndUsageBudgets(client, owner)
  const next = await client.query<Row>(`SELECT COALESCE(MAX("ordinal"), -1) + 1 AS "ordinal" FROM "agent_steps"
    WHERE "sessionId"=$1 AND "turnId"=$2`, [owner.sessionId, owner.turnId])
  if (next.rows.length !== 1 || next.rows[0]?.ordinal !== ordinal) throw conflict()
  const eventKeys = [started.idempotencyKey, completed.idempotencyKey]
  const prior = await client.query<Row>(`SELECT "id" FROM "agent_steps" WHERE "id"=$1 LIMIT 2`, [stepId])
  const priorEvents = await client.query<Row>(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "idempotencyKey"=ANY($2::text[]) LIMIT 3`,
    [owner.sessionId, eventKeys])
  const priorOutbox = await client.query<Row>(`SELECT "id" FROM "agent_outbox" WHERE "idempotencyKey"=ANY($1::text[]) OR "id"=ANY($2::text[]) LIMIT 3`,
    [eventKeys.map(key => `agent-event:${key}`), eventKeys.map(key => `agent-outbox-${key}`)])
  if (prior.rows.length || priorEvents.rows.length || priorOutbox.rows.length) throw conflict()

  const inserted = await client.query(`INSERT INTO "agent_steps"
    ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot","startedAt")
    VALUES ($1,$2,$3,$4,$5,1,'streaming',$6,'[]'::jsonb,$7::jsonb,$8)`,
  [stepId, owner.sessionId, owner.turnId, owner.taskId, ordinal, data.inputThroughSequence.toString(), data.modelProfileSnapshot, now])
  if (inserted.rowCount !== 1 || (await input.appendEvent(client, started)).id !== started.id) throw conflict()
  const updated = await client.query(`UPDATE "agent_steps" SET "status"='completed',"finishReason"='stop',"errorCode"=NULL,
    "inputTokens"=0,"outputTokens"=0,"estimatedCostUsd"=0,"completedAt"=$1
    WHERE "id"=$2 AND "sessionId"=$3 AND "turnId"=$4 AND "taskId"=$5 AND "ordinal"=$6 AND "attempt"=1 AND "status"='streaming'`,
  [now, stepId, owner.sessionId, owner.turnId, owner.taskId, ordinal])
  if (updated.rowCount !== 1 || (await input.appendEvent(client, completed)).id !== completed.id) throw conflict()
  return verifyStepReceipt(client, data, start.sequence, started, completed)
}

function matchesOwner(data: DescriptorData, owner: TurnExecutionOwnerFence, terminal: AtomicTurnCompletionInput): boolean {
  return getApprovedFillTerminalClaim(data.lease) === data.proof && owner.kind === "turn" && owner.taskId === data.rootTaskId
    && owner.rootTaskId === data.rootTaskId && sameLease(data.proof, data.lease)
    && owner.userId === data.proof.userId && owner.sessionId === data.proof.sessionId
    && owner.turnId === data.lease.turnId && owner.ownerId === data.proof.turnOwnerId && owner.leaseVersion === data.proof.turnLeaseVersion
    && terminal.stepId === data.stepId && terminal.stepCount === data.stepCount && terminal.toolCallCount === data.toolCallCount
}

export function sameApprovedFillTerminalProof(left: ApprovedFillTerminalProof, right: ApprovedFillTerminalProof): boolean {
  if ("schemaVersion" in left || "schemaVersion" in right) return isDeepStrictEqual(left, right)
  return sameCanonicalApprovedApplicationSubmitResumeProof(left as CanonicalApprovedApplicationSubmitResumeProof,
    right as CanonicalApprovedApplicationSubmitResumeProof)
}

async function readCurrentProof(client: Client, data: DescriptorData, now: Date): Promise<ApprovedFillTerminalProof | null> {
  if ("schemaVersion" in data.proof) {
    if (!data.approvals) return null
    return readApprovedFillSettledTerminalProof(client, { lease: data.lease, rootTaskId: data.rootTaskId,
      applicationTaskId: data.proof.applicationTaskId, approvalId: data.proof.approvalId, approvals: data.approvals })
  }
  return readCanonicalApprovedApplicationSubmitResumeProof(client, { lease: data.lease, rootTaskId: data.rootTaskId, now })
}

function sameLease(proof: ApprovedFillTerminalProof, lease: TurnLease): boolean {
  return proof.userId === lease.userId && proof.sessionId === lease.sessionId
    && ("schemaVersion" in proof ? proof.fillTurnId === lease.turnId : proof.turnId === lease.turnId)
    && proof.turnOwnerId === lease.ownerId && proof.turnLeaseVersion === lease.leaseVersion
}

async function liveOwnerTime(client: Client, owner: TurnExecutionOwnerFence, allowCompletedSession: boolean): Promise<Date> {
  const result = await client.query<Row>(`SELECT turn."id", clock_timestamp() AS "checkedAt" FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."rootTaskId"=root."id"
      AND root."turnId"=turn."id" AND root."sessionId"=turn."sessionId"
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4
      AND (session."status" IN ('running','waiting_for_user') OR ($8::boolean AND session."status"='completed'))
      AND turn."status"='in_progress'
      AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."leaseExpiresAt" > clock_timestamp()
      AND root."status"='running' AND root."leaseOwner"=$5 AND root."attemptCount"=1
      AND root."leaseExpiresAt" > clock_timestamp() AND root."interruptRequestedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=$2 AND stopped."turnId"=$1 AND stopped."type"='turn.interrupted')
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$7)
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS pause WHERE pause."sessionId"=$2 AND pause."turnId"=$1 AND pause."type"='session.pause_requested'
        AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed WHERE resumed."sessionId"=$2 AND resumed."turnId"=$1
          AND resumed."type"='session.resume_requested' AND resumed."sequence" > pause."sequence")) LIMIT 2`,
  [owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion,
    `agent-task-graph-stop:${owner.sessionId}:${owner.turnId}`, allowCompletedSession])
  const row = result.rows[0]
  if (result.rows.length !== 1 || row?.id !== owner.turnId || !validDate(row.checkedAt)) throw conflict()
  return row.checkedAt
}

async function readTurnStarted(client: Client, owner: TurnExecutionOwnerFence): Promise<{ id: string; sequence: bigint }> {
  const key = `turn:${owner.turnId}:event:turn-started`
  const result = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","itemId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "idempotencyKey"=$4 LIMIT 2 FOR SHARE`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, key])
  const row = result.rows[0], payload = row?.payload as Row | undefined
  const startSequence = sequence(row?.sequence)
  if (result.rows.length !== 1 || !row || !validId(row.id) || row.sessionId !== owner.sessionId || row.turnId !== owner.turnId
    || row.taskId !== owner.rootTaskId || row.itemId !== null || row.type !== "turn.started" || row.actor !== "orchestrator"
    || row.correlationId !== owner.turnId || row.causationId !== null || row.idempotencyKey !== key
    || payload?.taskId !== owner.rootTaskId || payload.rootTaskId !== owner.rootTaskId || startSequence === null) throw conflict()
  return { id: row.id, sequence: startSequence }
}

async function verifyStepReceipt(
  client: Client, data: DescriptorData, after: bigint, started: TurnEngineEventInput, completed: TurnEngineEventInput,
): Promise<string> {
  const { owner } = started
  const step = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence",
    "consumedInputIds","modelProfileSnapshot","finishReason","errorCode","inputTokens","outputTokens","estimatedCostUsd","startedAt","completedAt",
    "providerResponseId","providerConversationId","parentStepId","inputSnapshotId"
    FROM "agent_steps" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 LIMIT 2 FOR SHARE`, [data.stepId, owner.sessionId, owner.turnId])
  const events = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","itemId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "idempotencyKey" IN ($3,$4) ORDER BY "sequence" ASC LIMIT 3 FOR SHARE`,
  [owner.sessionId, owner.turnId, started.idempotencyKey, completed.idempotencyKey])
  const row = step.rows[0], first = events.rows[0], last = events.rows[1]
  if (step.rows.length !== 1 || events.rows.length !== 2 || !row || !first || !last || row.id !== data.stepId
    || row.sessionId !== owner.sessionId || row.turnId !== owner.turnId || row.taskId !== owner.taskId
    || row.ordinal !== data.ordinal || row.attempt !== 1 || row.status !== "completed" || row.finishReason !== "stop" || row.errorCode !== null
    || String(row.inputThroughSequence) !== data.inputThroughSequence.toString() || !exactJson(row.consumedInputIds, "[]")
    || !exactJson(row.modelProfileSnapshot, data.modelProfileSnapshot) || row.inputTokens !== 0 || row.outputTokens !== 0
    || row.estimatedCostUsd === null || Number(row.estimatedCostUsd) !== 0 || row.providerResponseId !== null
    || row.providerConversationId !== null || row.parentStepId !== null || row.inputSnapshotId !== null
    || !validDate(row.startedAt) || !validDate(row.completedAt)
    || row.startedAt.getTime() !== row.completedAt.getTime() || !matchesEvent(first, started) || !matchesEvent(last, completed)) throw conflict()
  const firstSequence = sequence(first.sequence), lastSequence = sequence(last.sequence)
  if (firstSequence === null || lastSequence === null || after >= firstSequence || firstSequence >= lastSequence) throw conflict()
  await verifyEventOutbox(client, started, firstSequence)
  await verifyEventOutbox(client, completed, lastSequence)
  return completed.id
}

function stepEvent(owner: TurnExecutionOwnerFence, stepId: string, phase: "started" | "completed", causationId: string, payload: RepositoryJsonValue): TurnEngineEventInput {
  const id = `turn:${owner.turnId}:event:step-${phase}:${stepId}`
  return { owner, id, itemId: null, type: `step.${phase}`, correlationId: stepId, causationId, idempotencyKey: id, payload }
}

function matchesEvent(row: Row, event: TurnEngineEventInput): boolean {
  return row.id === event.id && row.sessionId === event.owner.sessionId && row.turnId === event.owner.turnId && row.taskId === event.owner.taskId
    && row.actor === "orchestrator" && row.itemId === null && row.type === event.type && row.correlationId === event.correlationId
    && row.causationId === event.causationId && row.idempotencyKey === event.idempotencyKey && exactJson(row.payload, canonicalJson(event.payload))
}

async function verifyEventOutbox(client: Client, event: TurnEngineEventInput, eventSequence: bigint): Promise<void> {
  const { owner } = event
  const expected = { id: `agent-outbox-${event.id}`, topic: "agent.events", aggregateId: owner.sessionId, idempotencyKey: `agent-event:${event.id}`,
    payload: { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId, itemId: null,
      sequence: String(eventSequence), type: event.type, actor: "orchestrator", correlationId: event.correlationId,
      causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: event.payload } }
  const rows = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"
    WHERE "idempotencyKey"=$1 OR "id"=$2 LIMIT 2 FOR SHARE`, [expected.idempotencyKey, expected.id])
  if (rows.rows.length !== 1 || !matchesAgentOutboxIdentity(rows.rows[0], expected)) throw conflict()
}

function sequence(value: unknown): bigint | null {
  const text = typeof value === "bigint" || typeof value === "number" || typeof value === "string" ? String(value) : ""
  return /^[1-9][0-9]{0,18}$/.test(text) ? BigInt(text) : null
}

function exactJson(value: unknown, expected: string): boolean {
  try { return canonicalJson(value) === expected } catch { return false }
}

function validId(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value.trim() === value && value.length <= 256 }
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
function conflict(): Error { return Object.assign(new Error("approved_application_fill_terminal_step_conflict"), { name: "TurnEnginePersistenceConflict" }) }

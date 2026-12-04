import { createHash } from "node:crypto"
import type { AgentApproval, RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { canonicalJson } from "@jobcopilot/shared"
import type { PoolClient } from "pg"
import { finalizeTurn, serializeFinalResponse } from "../finalizer.js"
import { verifyCandidateFinal } from "../verifier.js"
import { readRootTaskHistoryChronologyWitness, type RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { ApplicationSubmitIdentity } from "../../queue/application-submit-fence.js"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import type { TurnLease } from "./lease.js"
import { enforceRootStepAndUsageBudgets } from "./turn-engine-root-budget.js"
import { toRepositoryJson, type AtomicTurnCompletionInput, type TurnEngineEvent, type TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnUsage } from "../budget.js"
import { matchesAgentOutboxIdentity } from "../outbox-identity.js"

type Client = PoolClient
type Row = Record<string, unknown>
const descriptorBrand: unique symbol = Symbol("SettledApprovedFillTerminalAdmission")
export type SettledApprovedFillTerminalAdmission = Readonly<{ [descriptorBrand]: true }>
type ApprovalInspector = Readonly<{ inspectSubmissionInTransaction(client: PoolClient, id: string, expected: ApplicationSubmitIdentity, now?: Date): Promise<AgentApproval | null> }>
export const SETTLED_FILL_NOMINATED_PROOF_KEYS = Object.freeze(["applicationTaskId", "jobId", "fillerTaskId", "fillerAttemptCount", "sourceTurnId", "sourceGraphRevision",
  "sourceRootTaskId", "writerTaskId", "reviewerTaskId", "reviewerToolCallId", "reviewHash", "reviewedArtifactId", "reviewedArtifactVersion",
  "reviewedContentHash", "sourceDigest", "artifactHash", "approvalId", "approvalRevision", "approvalScopeHash", "approvalConsumedAt",
  "materialHash", "answersHash", "workerTaskId", "outboxId", "outboxPublishedAt", "queuedEventId", "submissionAttemptId", "executionId",
  "startedEventId", "settledEventId", "terminalEventId", "terminalState", "attemptsMade", "attempts"] as const satisfies readonly (keyof ApprovedFillSettledTerminalProof)[])
const NOMINATION_KEYS = ["schemaVersion", ...SETTLED_FILL_NOMINATED_PROOF_KEYS].sort()
export type SettledApprovedFillTerminalNomination = Readonly<{
  schemaVersion: "agent-harness.v2.approved-fill-terminal-nomination.v1"
} & Pick<ApprovedFillSettledTerminalProof, typeof SETTLED_FILL_NOMINATED_PROOF_KEYS[number]>>
type Input = Readonly<{
  nomination: SettledApprovedFillTerminalNomination; lease: TurnLease; rootTaskId: string; approvals: ApprovalInspector
  ordinal: number; inputThroughSequence: bigint; stepCount: number; toolCallCount: number; usage: TurnUsage; handoffHash?: string
}>
type Data = Input & Readonly<{ stepId: string; finalItemId: string; response: string; terminal: AtomicTurnCompletionInput }>
const descriptors = new WeakMap<object, Data>()
const RESPONSE = "The Worker recorded the application submission as completed."
const GOAL = "Record the approved application submission outcome."
const EVIDENCE = "approved-fill-settled-worker-outcome"

/** Makes an opaque capability from trusted prior coordinates and the original exact lease. */
export function createSettledApprovedFillTerminalAdmission(input: Input): SettledApprovedFillTerminalAdmission {
  const { nomination, lease } = input
  if (!validNomination(nomination) || !validId(input.rootTaskId) || !validDate(lease.leaseStartedAt) || !validDate(lease.leaseExpiresAt)
    || lease.leaseExpiresAt <= lease.leaseStartedAt || ![lease.userId, lease.sessionId, lease.turnId, lease.ownerId].every(validId)
    || !Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1
    || !Number.isSafeInteger(input.ordinal) || input.ordinal < 1 || typeof input.inputThroughSequence !== "bigint" || input.inputThroughSequence < 0n
    || !Number.isSafeInteger(input.stepCount) || input.stepCount < 0 || !Number.isSafeInteger(input.toolCallCount) || input.toolCallCount < 0
    || !validUsage(input.usage) || typeof input.approvals?.inspectSubmissionInTransaction !== "function"
    || (input.handoffHash !== undefined && (typeof input.handoffHash !== "string" || !/^[a-f0-9]{64}$/.test(input.handoffHash)))) throw conflict()
  const stepCount = input.stepCount + 1
  if (!Number.isSafeInteger(stepCount)) throw conflict()
  const stepId = settledStepId(lease, input.rootTaskId, nomination, input.ordinal, input.handoffHash)
  const finalItemId = `turn:${lease.turnId}:item:final:${stepId}`
  const verification = verifyCandidateFinal({ goal: GOAL, candidate: { text: RESPONSE, finishReason: "stop", evidenceRefs: [EVIDENCE] },
    evidence: [{ id: EVIDENCE, status: "verified" }] })
  if (!verification.ok) throw conflict()
  const final = finalizeTurn({ goal: GOAL, verification, terminalReason: "goal_satisfied", response: RESPONSE,
    summaryOverride: RESPONSE, usage: input.usage, stepCount, toolCallCount: input.toolCallCount })
  const terminal: AtomicTurnCompletionInput = { stepId, finalItemId, stepCount, toolCallCount: input.toolCallCount,
    usage: input.usage, finalContent: toRepositoryJson({ text: RESPONSE, final: toRepositoryJson(final) }) }
  deepFreeze(terminal.finalContent)
  const approvals = Object.freeze({ inspectSubmissionInTransaction: input.approvals.inspectSubmissionInTransaction.bind(input.approvals) })
  const frozenLease = Object.freeze({ ...lease }), frozenNomination = Object.freeze({ ...nomination }), frozenUsage = Object.freeze({ ...input.usage })
  const frozenTerminal = Object.freeze({ ...terminal, usage: frozenUsage })
  const descriptor = Object.freeze({ [descriptorBrand]: true as const })
  descriptors.set(descriptor, Object.freeze({ ...input, lease: frozenLease, approvals, nomination: frozenNomination, usage: frozenUsage,
    stepId, finalItemId, response: serializeFinalResponse(final), terminal: frozenTerminal }))
  return descriptor
}

export function settledApprovedFillTerminalAdmissionData(value: unknown): Data | undefined {
  return value && typeof value === "object" ? descriptors.get(value) : undefined
}

type TerminalRequest = AtomicTurnCompletionInput & Partial<{ owner: TurnExecutionOwnerFence; response: string; now: Date }>
export function settledApprovedFillTerminalInputMatches(value: unknown, terminal: TerminalRequest, response: string): boolean {
  const data = settledApprovedFillTerminalAdmissionData(value), row = object(terminal)
  if (!data || !row || data.response !== response || Object.getOwnPropertySymbols(row).length) return false
  const keys = Object.keys(row).sort().join(",")
  const core: AtomicTurnCompletionInput = { stepId: terminal.stepId, finalItemId: terminal.finalItemId, finalContent: terminal.finalContent,
    stepCount: terminal.stepCount, toolCallCount: terminal.toolCallCount, usage: terminal.usage }
  if (keys === "finalContent,finalItemId,stepCount,stepId,toolCallCount,usage") return sameJson(data.terminal, core)
  return keys === "finalContent,finalItemId,now,owner,response,stepCount,stepId,toolCallCount,usage"
    && terminal.response === response && validDate(terminal.now) && !!terminal.owner && matchesOwner(data, terminal.owner, core, response)
    && sameJson(data.terminal, core)
}

export function matchesSettledApprovedFillTerminalNomination(
  nomination: SettledApprovedFillTerminalNomination, proof: ApprovedFillSettledTerminalProof, lease: TurnLease, rootTaskId: string,
): boolean {
  return validNomination(nomination) && validProof(proof) && proof.userId === lease.userId && proof.sessionId === lease.sessionId
    && proof.fillTurnId === lease.turnId && proof.rootTaskId === rootTaskId && proof.turnOwnerId === lease.ownerId
    && proof.turnLeaseVersion === lease.leaseVersion && proof.turnLeaseStartedAt === iso(lease.leaseStartedAt)
    && proof.turnLeaseExpiresAt === iso(lease.leaseExpiresAt)
    && SETTLED_FILL_NOMINATED_PROOF_KEYS.every(key => nomination[key] === proof[key])
}

export async function writeSettledApprovedFillTerminalStep(input: Readonly<{
  client: Client; owner: TurnExecutionOwnerFence; terminal: AtomicTurnCompletionInput; response: string
  descriptor: SettledApprovedFillTerminalAdmission; now: Date; alreadyCommitted: boolean
  chronologyLock: RootTaskHistoryChronologyLock; appendEvent(client: Client, event: TurnEngineEventInput): Promise<TurnEngineEvent>
}>): Promise<string> {
  const { client, owner, terminal, chronologyLock, now } = input
  const data = settledApprovedFillTerminalAdmissionData(input.descriptor)
  if (!data || !matchesOwner(data, owner, terminal, input.response) || !validDate(now) || chronologyLock?.userId !== owner.userId) throw conflict()
  const transaction = await client.query<Row>(`SELECT pg_current_xact_id()::text AS "xid8", current_setting('app.user_id', true) AS "userId"`)
  if (transaction.rows.length !== 1 || transaction.rows[0]?.xid8 !== chronologyLock.xid8 || transaction.rows[0]?.userId !== owner.userId) throw conflict()
  const start = await readTurnStarted(client, owner)
  if (!await readRootTaskHistoryChronologyWitness(client, { userId: owner.userId, sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, boundary: "turn_start", boundaryEventId: start.id })) throw conflict()
  const started = stepEvent(owner, data.stepId, "started", start.id, { stepId: data.stepId, ordinal: data.ordinal, taskId: owner.taskId })
  const completed = stepEvent(owner, data.stepId, "completed", started.id, { stepId: data.stepId, status: "completed", taskId: owner.taskId })
  if (input.alreadyCommitted) return verifyStepReceipt(client, data, start.sequence, started, completed)
  await enforceRootStepAndUsageBudgets(client, owner)
  const next = await client.query<Row>(`SELECT COALESCE(MAX("ordinal"), -1) + 1 AS "ordinal" FROM "agent_steps" WHERE "sessionId"=$1 AND "turnId"=$2`, [owner.sessionId, owner.turnId])
  if (next.rows.length !== 1 || next.rows[0]?.ordinal !== data.ordinal) throw conflict()
  const eventKeys = [started.idempotencyKey, completed.idempotencyKey]
  const prior = await client.query<Row>(`SELECT "id" FROM "agent_steps" WHERE "id"=$1 LIMIT 2`, [data.stepId])
  const events = await client.query<Row>(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "idempotencyKey"=ANY($2::text[]) LIMIT 3`, [owner.sessionId, eventKeys])
  const outboxes = await client.query<Row>(`SELECT "id" FROM "agent_outbox" WHERE "idempotencyKey"=ANY($1::text[]) OR "id"=ANY($2::text[]) LIMIT 3`,
    [eventKeys.map(key => `agent-event:${key}`), eventKeys.map(key => `agent-outbox-${key}`)])
  if (prior.rows.length || events.rows.length || outboxes.rows.length) throw conflict()
  const inserted = await client.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot","startedAt")
    VALUES ($1,$2,$3,$4,$5,1,'streaming',$6,'[]'::jsonb,$7::jsonb,$8)`,
  [data.stepId, owner.sessionId, owner.turnId, owner.taskId, data.ordinal, data.inputThroughSequence.toString(), "{}", now])
  if (inserted.rowCount !== 1 || (await input.appendEvent(client, started)).id !== started.id) throw conflict()
  const updated = await client.query(`UPDATE "agent_steps" SET "status"='completed',"finishReason"='stop',"errorCode"=NULL,"inputTokens"=0,"outputTokens"=0,"estimatedCostUsd"=0,"completedAt"=$1
    WHERE "id"=$2 AND "sessionId"=$3 AND "turnId"=$4 AND "taskId"=$5 AND "ordinal"=$6 AND "attempt"=1 AND "status"='streaming'`,
  [now, data.stepId, owner.sessionId, owner.turnId, owner.taskId, data.ordinal])
  if (updated.rowCount !== 1 || (await input.appendEvent(client, completed)).id !== completed.id) throw conflict()
  return verifyStepReceipt(client, data, start.sequence, started, completed)
}

function matchesOwner(data: Data, owner: TurnExecutionOwnerFence, terminal: AtomicTurnCompletionInput, response: string): boolean {
  return owner.kind === "turn" && owner.taskId === data.rootTaskId && owner.rootTaskId === data.rootTaskId
    && owner.userId === data.lease.userId && owner.sessionId === data.lease.sessionId && owner.turnId === data.lease.turnId
    && owner.ownerId === data.lease.ownerId && owner.leaseVersion === data.lease.leaseVersion
    && owner.leaseExpiresAt.getTime() === data.lease.leaseExpiresAt.getTime()
    && data.response === response && settledApprovedFillTerminalInputMatchesFromData(data, terminal)
}
function settledApprovedFillTerminalInputMatchesFromData(data: Data, terminal: AtomicTurnCompletionInput): boolean {
  return data.stepId === terminal.stepId && data.finalItemId === terminal.finalItemId && data.terminal.stepCount === terminal.stepCount
    && data.terminal.toolCallCount === terminal.toolCallCount && sameJson(data.terminal.finalContent, terminal.finalContent)
    && sameJson(data.terminal.usage, terminal.usage) && !Object.hasOwn(terminal, "interactiveDiscoveryShortlist")
    && Object.getOwnPropertySymbols(terminal).length === 0
}
async function readTurnStarted(client: Client, owner: TurnExecutionOwnerFence): Promise<{ id: string; sequence: bigint }> {
  const key = `turn:${owner.turnId}:event:turn-started`
  const result = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","itemId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "idempotencyKey"=$4 LIMIT 2 FOR SHARE`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, key])
  const row = result.rows[0], payload = row?.payload as Row | undefined, sequence = parseSequence(row?.sequence)
  if (result.rows.length !== 1 || !row || !validId(row.id) || row.sessionId !== owner.sessionId || row.turnId !== owner.turnId
    || row.taskId !== owner.rootTaskId || row.itemId !== null || row.type !== "turn.started" || row.actor !== "orchestrator"
    || row.correlationId !== owner.turnId || row.causationId !== null || row.idempotencyKey !== key
    || payload?.taskId !== owner.rootTaskId || payload.rootTaskId !== owner.rootTaskId || sequence === null) throw conflict()
  return { id: row.id, sequence }
}
async function verifyStepReceipt(client: Client, data: Data, after: bigint, started: TurnEngineEventInput, completed: TurnEngineEventInput): Promise<string> {
  const { owner } = started
  const step = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot",
    "finishReason","errorCode","inputTokens","outputTokens","estimatedCostUsd","startedAt","completedAt","providerResponseId","providerConversationId","parentStepId","inputSnapshotId"
    FROM "agent_steps" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 LIMIT 2 FOR SHARE`, [data.stepId, owner.sessionId, owner.turnId])
  const events = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","itemId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "idempotencyKey" IN ($3,$4) ORDER BY "sequence" ASC LIMIT 3 FOR SHARE`,
  [owner.sessionId, owner.turnId, started.idempotencyKey, completed.idempotencyKey])
  const row = step.rows[0], first = events.rows[0], last = events.rows[1]
  if (step.rows.length !== 1 || events.rows.length !== 2 || !row || !first || !last || row.id !== data.stepId
    || row.sessionId !== owner.sessionId || row.turnId !== owner.turnId || row.taskId !== owner.taskId || row.ordinal !== data.ordinal
    || row.attempt !== 1 || row.status !== "completed" || row.finishReason !== "stop" || row.errorCode !== null
    || String(row.inputThroughSequence) !== data.inputThroughSequence.toString() || !exactJson(row.consumedInputIds, "[]")
    || !exactJson(row.modelProfileSnapshot, "{}") || row.inputTokens !== 0 || row.outputTokens !== 0 || row.estimatedCostUsd === null || Number(row.estimatedCostUsd) !== 0
    || !validDate(row.startedAt) || !validDate(row.completedAt) || row.startedAt.getTime() !== row.completedAt.getTime()
    || row.providerResponseId !== null || row.providerConversationId !== null || row.parentStepId !== null || row.inputSnapshotId !== null
    || !matchesEvent(first, started) || !matchesEvent(last, completed)) throw conflict()
  const firstSequence = parseSequence(first.sequence), lastSequence = parseSequence(last.sequence)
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
async function verifyEventOutbox(client: Client, event: TurnEngineEventInput, sequence: bigint): Promise<void> {
  const expected = { id: `agent-outbox-${event.id}`, topic: "agent.events", aggregateId: event.owner.sessionId, idempotencyKey: `agent-event:${event.id}`,
    payload: { eventId: event.id, sessionId: event.owner.sessionId, turnId: event.owner.turnId, taskId: event.owner.taskId, itemId: null,
      sequence: String(sequence), type: event.type, actor: "orchestrator", correlationId: event.correlationId, causationId: event.causationId,
      idempotencyKey: event.idempotencyKey, payload: event.payload } }
  const result = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox" WHERE "idempotencyKey"=$1 OR "id"=$2 LIMIT 2 FOR SHARE`,
  [expected.idempotencyKey, expected.id])
  if (result.rows.length !== 1 || !matchesAgentOutboxIdentity(result.rows[0], expected)) throw conflict()
}
function validProof(value: unknown): value is ApprovedFillSettledTerminalProof {
  const row = object(value)
  if (!row || Object.keys(row).sort().join(",") !== proofKeys().join(",")
    || row.schemaVersion !== "agent-harness.v2.approved-fill-settled-terminal-proof.v1" || row.terminalState !== "completed"
    || row.submittedResponsePresent !== true || row.rootAttemptCount !== 1 || !Number.isSafeInteger(row.turnLeaseVersion) || Number(row.turnLeaseVersion) < 1
    || !["fillerAttemptCount","sourceGraphRevision","reviewedArtifactVersion","approvalRevision","attempts"].every(key => Number.isSafeInteger(row[key]) && Number(row[key]) >= 1)
    || !Number.isSafeInteger(row.attemptsMade) || Number(row.attemptsMade) < 0) return false
  if (!ID_KEYS.every(key => validId(row[key])) || !validHashes(row)) return false
  return ["turnLeaseStartedAt","turnLeaseExpiresAt","approvalConsumedAt","outboxPublishedAt"].every(key => canonicalDate(row[key]))
    && new Date(row.turnLeaseStartedAt as string) < new Date(row.turnLeaseExpiresAt as string)
}
function validNomination(value: unknown): value is SettledApprovedFillTerminalNomination {
  const row = object(value)
  if (!row || Object.keys(row).sort().join(",") !== NOMINATION_KEYS.join(",")
    || row.schemaVersion !== "agent-harness.v2.approved-fill-terminal-nomination.v1") return false
  if (!SETTLED_FILL_NOMINATED_PROOF_KEYS.filter(key => ID_KEYS.includes(key)).every(key => validId(row[key])) || !validHashes(row)
    || row.terminalState !== "completed" || !Number.isSafeInteger(row.attemptsMade) || Number(row.attemptsMade) < 0) return false
  return ["fillerAttemptCount", "sourceGraphRevision", "reviewedArtifactVersion", "approvalRevision", "attempts"].every(key => Number.isSafeInteger(row[key]) && Number(row[key]) >= 1)
    && ["approvalConsumedAt", "outboxPublishedAt"].every(key => canonicalDate(row[key]))
}
function proofKeys(): string[] { return `schemaVersion userId sessionId fillTurnId rootTaskId applicationTaskId jobId turnOwnerId turnLeaseVersion turnLeaseStartedAt turnLeaseExpiresAt rootAttemptCount fillerTaskId fillerAttemptCount sourceTurnId sourceGraphRevision sourceRootTaskId writerTaskId reviewerTaskId reviewerToolCallId reviewHash reviewedArtifactId reviewedArtifactVersion reviewedContentHash sourceDigest artifactHash approvalId approvalRevision approvalScopeHash approvalConsumedAt materialHash answersHash workerTaskId outboxId submissionAttemptId outboxPublishedAt queuedEventId executionId startedEventId settledEventId terminalEventId terminalState attemptsMade attempts submittedResponsePresent`.split(" ").sort() }
const ID_KEYS = ["userId","sessionId","fillTurnId","rootTaskId","applicationTaskId","jobId","turnOwnerId","fillerTaskId","sourceTurnId","sourceRootTaskId","writerTaskId","reviewerTaskId","reviewerToolCallId","reviewedArtifactId","approvalId","workerTaskId","outboxId","submissionAttemptId","queuedEventId","executionId","startedEventId","settledEventId","terminalEventId"]
function validHashes(row: Row): boolean {
  return ["reviewHash","reviewedContentHash","sourceDigest"].every(key => typeof row[key] === "string" && /^sha256:[a-f0-9]{64}$/.test(row[key]))
    && ["artifactHash","approvalScopeHash","materialHash","answersHash"].every(key => typeof row[key] === "string" && /^[a-f0-9]{64}$/.test(row[key]))
}
function settledStepId(lease: TurnLease, rootTaskId: string, nomination: SettledApprovedFillTerminalNomination, ordinal: number, handoffHash?: string): string {
  const identity = { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, ownerId: lease.ownerId,
    leaseVersion: lease.leaseVersion, leaseStartedAt: iso(lease.leaseStartedAt), leaseExpiresAt: iso(lease.leaseExpiresAt), rootTaskId, nomination, ordinal }
  return settledFillTerminalStepId(lease, ordinal, handoffHash ?? createHash("sha256").update(canonicalJson(identity), "utf8").digest("hex"))
}
export function settledFillTerminalStepId(lease: Pick<TurnLease, "turnId" | "leaseVersion">, ordinal: number, evidence: string): string {
  return `settled-fill:${createHash("sha256").update(lease.turnId, "utf8").digest("hex")}:${lease.leaseVersion}:${evidence}:${ordinal}`
}
function deepFreeze(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return
  for (const child of Object.values(value)) deepFreeze(child)
  Object.freeze(value)
}
function validUsage(value: TurnUsage): boolean { return Number.isSafeInteger(value.inputTokens) && value.inputTokens >= 0
  && Number.isSafeInteger(value.outputTokens) && value.outputTokens >= 0 && Number.isFinite(value.estimatedCostUsd) && value.estimatedCostUsd >= 0 }
function exactJson(value: unknown, expected: string): boolean { try { return canonicalJson(value) === expected } catch { return false } }
function sameJson(left: unknown, right: unknown): boolean { try { return canonicalJson(left) === canonicalJson(right) } catch { return false } }
function parseSequence(value: unknown): bigint | null { const text = String(value ?? ""); return /^[1-9][0-9]{0,18}$/.test(text) ? BigInt(text) : null }
function canonicalDate(value: unknown): boolean { if (typeof value !== "string") return false; const parsed = new Date(value); return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value }
function iso(value: Date): string { return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : "" }
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
function validId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) }
function object(value: unknown): Row | null { if (!value || typeof value !== "object" || Array.isArray(value)) return null; try { return Object.getPrototypeOf(value) === Object.prototype ? value as Row : null } catch { return null } }
function conflict(): Error { return Object.assign(new Error("Settled approved Fill terminal admission is invalid."), { name: "TurnEnginePersistenceConflict" }) }

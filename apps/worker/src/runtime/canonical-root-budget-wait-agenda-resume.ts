import type pg from "pg"
import { IdSchema, InputContentPartSchema, validate } from "@jobcopilot/agent-protocol"
import type { CognitiveAgendaReceipt } from "./turns/cognitive-agenda-receipt.js"
import { COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION } from "./turns/cognitive-agenda-receipt.js"
import type { TurnLease } from "./turns/lease.js"
import { executionOwnerFence, type TurnExecutionOwnerFence } from "./execution-owner.js"
import { assertSessionWorkAdmission } from "./session-gate.js"
import { assertLatestRootBudgetWait, outcomeFromRootBudgetWaitRow, validateRootBudgetWaitAnchor, type RootBudgetWaitRow } from "./subagents/root-budget-wait-db.js"
import { parseRootChildPendingBudgetWaitHandoffEvidence, parseRootBudgetWaitAnchor, rootBudgetWaitCandidateStepId, rootBudgetWaitIdentity } from "./subagents/root-budget-wait-protocol.js"
import { assertRootBudgetWaitEventOutbox, readRootBudgetWaitResumeEventReceipt, readRootBudgetWaitStepStartedCause } from "./turns/root-budget-wait-event-fence.js"
import { readRootBudgetWakeAgendaEvent } from "./turns/root-budget-wait-agenda-event-fence.js"
import { readRootStepReservations } from "./turns/turn-engine-root-step-reservations.js"
import { sameRootBudgetWaitReservationSnapshot, sameRootBudgetWaitResumeAnchor, sameRootBudgetWaitResumeFence,
  rebindCanonicalRootBudgetWaitCandidateRoot, validatesCanonicalRootBudgetWaitCandidate, isCanonicalTurnLeaseLiveAfterLock }
  from "./canonical-root-budget-wait-candidate-proof.js"
import { hasCanonicalRootBudgetWaitRootStepOrder, matchesCanonicalRootBudgetWaitRootStepReadback,
  provesCanonicalRootBudgetWaitChildStepGaps } from "./canonical-root-budget-wait-step-gap.js"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type Step = Readonly<Row & { id: string; taskId: string | null; ordinal: number; attempt: number; status: string }>
type Client = Pick<pg.PoolClient, "query">
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const text = (value: unknown): value is string => typeof value === "string" && ID.test(value)
export type CanonicalRootBudgetWaitResumeFailureStage =
  | "input" | "prior_step" | "owner_fence" | "reservation_before" | "wait_identity" | "turn_lease"
  | "root_task" | "root_steps" | "wait_row" | "wait_anchor" | "wait_outcome" | "reservation_after"
  | "handoff_events" | "completed_sequence" | "prior_step_start" | "prior_agenda" | "wait_step_start"
  | "wait_step_outbox" | "resume_event" | "candidate_phase"
export type CanonicalRootBudgetWaitResumeGateStage =
  | "fence_validation_entered" | "current_fence" | "steer_resume_accepted" | "ordinary_scope_missing"
  | "resume_capability_missing" | "root_step_pair_missing" | "prior_root_step_invalid" | "prior_close_missing"
  | "candidate_phase_detected" | "proof_started" | "proof_accepted" | "proof_rejected"
export function reportCanonicalRootBudgetWaitResumeGateStage(stage: CanonicalRootBudgetWaitResumeGateStage): void {
  if (process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS !== "1") return
  try { process.stderr.write(`ROOT_WAIT_RESUME_GATE_STAGE ${stage}\n`) }
  catch { /* Test diagnostics must not change the proof's fail-closed behavior. */ }
}
export function reportCanonicalRootBudgetWaitResumeFailure(stage: CanonicalRootBudgetWaitResumeFailureStage): void {
  reportCanonicalRootBudgetWaitResumeGateStage("proof_rejected")
  if (process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS !== "1") return
  try { process.stderr.write(`ROOT_WAIT_RESUME_PROOF_STAGE ${stage}\n`) }
  catch { /* Test diagnostics must not change the proof's fail-closed behavior. */ }
}
function reject(input: Readonly<{ onFailure?: (stage: CanonicalRootBudgetWaitResumeFailureStage) => void }>, stage: CanonicalRootBudgetWaitResumeFailureStage): false { input.onFailure?.(stage); return false }
function traced<T>(stage: CanonicalRootBudgetWaitResumeFailureStage, operation: () => Promise<T>): Promise<T> {
  const report = (phase: "entered" | "returned") => { if (process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS === "1") try { process.stderr.write(`ROOT_WAIT_RESUME_PROOF_OPERATION_STAGE ${stage} ${phase}\n`) } catch { /* Diagnostics cannot affect proof behavior. */ } }
  if (process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS !== "1") return operation(); report("entered"); return Promise.resolve(operation()).then(value => { report("returned"); return value })
}
export function canonicalRootBudgetWaitResumeCapability(input: Readonly<{
  eligibleRootScope: boolean; consumeWaitOutcomes: boolean; featureEnabled: boolean; lease: TurnLease; now: Date
}>): Readonly<{ lease: TurnLease; now: Date }> | undefined {
  return input.eligibleRootScope && input.consumeWaitOutcomes && input.featureEnabled ? { lease: input.lease, now: input.now } : undefined
}
function object(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : null
}
export function isCanonicalGenericRootBudgetWaitUserEnvelope(input: Readonly<{ source: unknown; executionMode: unknown; turnInput: unknown }>): boolean {
  if (input.source !== "user" || (input.executionMode !== null && input.executionMode !== "canonical_task_graph")) return false
  const raw = input.turnInput
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const envelope = raw as Row, keys = Object.keys(envelope)
  if (keys.length !== 3 || !["goal", "content", "clientMessageId"].every(key => Object.hasOwn(envelope, key))) return false
  const content = envelope.content
  if (!Array.isArray(content) || content.length < 1 || content.length > 32
    || !content.every(part => validate(InputContentPartSchema, part))) return false
  if (content.filter(part => object(part)?.type === "attachment_ref").length > 8) return false
  const textGoal = content.flatMap(part => {
    const value = object(part)
    return value?.type === "text" && typeof value.text === "string" ? [value.text] : []
  }).join("\n").trim()
  const expectedGoal = textGoal || "Process the provided content"
  return envelope.goal === expectedGoal && validate(IdSchema, envelope.clientMessageId)
}
function sequence(value: unknown): bigint | null {
  const raw = typeof value === "bigint" ? value.toString() : String(value ?? "")
  if (!/^(0|[1-9][0-9]{0,18})$/.test(raw)) return null
  try { const parsed = BigInt(raw); return parsed <= 9_223_372_036_854_775_807n ? parsed : null } catch { return null }
}
function ownedRootLifecycleEvent(event: Row, scope: Scope, stepId: string, type: "final.rejected" | "step.completed"): boolean {
  const parsedSequence = sequence(event.sequence)
  return text(event.id) && event.userId === scope.userId && event.sessionId === scope.sessionId && event.turnId === scope.turnId
    && event.taskId === scope.rootTaskId && event.itemId === null && event.type === type && event.actor === "orchestrator"
    && event.correlationId === stepId && event.idempotencyKey === `turn:${scope.turnId}:event:${type.replace(".", "-")}:${stepId}` && parsedSequence !== null && parsedSequence > 0n
}

function date(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}
async function assertStepStartedOutbox(client: Client, owner: TurnExecutionOwnerFence, stepId: string,
  receipt: { eventId: string; causationId: string; sequence: string }): Promise<boolean> {
  const rows = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."taskId", event."itemId", event."sequence",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
    WHERE event."id" = $1 AND event."sessionId" = $2 AND event."turnId" = $3 AND event."taskId" = $4 AND session."userId" = $5
    FOR SHARE OF event, session`, [receipt.eventId, owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId])
  const event = rows.rows[0], payload = object(event?.payload)
  if (rows.rows.length !== 1 || !event || event.id !== receipt.eventId || event.sessionId !== owner.sessionId
    || event.turnId !== owner.turnId || event.userId !== owner.userId || event.taskId !== owner.rootTaskId || event.itemId !== null
    || event.type !== "step.started" || event.actor !== "orchestrator" || event.correlationId !== stepId
    || event.causationId !== receipt.causationId || event.idempotencyKey !== `turn:${owner.turnId}:event:step-started:${stepId}`
    || String(event.sequence) !== receipt.sequence || !payload || Object.keys(payload).sort().join(",") !== "ordinal,stepId,taskId"
    || payload.stepId !== stepId || payload.taskId !== owner.rootTaskId) return false
  await assertRootBudgetWaitEventOutbox(client, owner, event)
  return true
}

/** Proves the only supported completed-Step → server Root Wait → resumed-Turn agenda exception. */
export async function validatesCanonicalRootBudgetWaitAgendaResume(input: Readonly<{
  client: Client; lease: TurnLease; scope: Scope; receipt: CognitiveAgendaReceipt | undefined; steps: readonly Row[];
  previousCompletedSequence: string; now: Date; candidatePhase?: boolean; onFailure?: (stage: CanonicalRootBudgetWaitResumeFailureStage) => void
}>): Promise<boolean> {
  const rootSteps = input.steps.filter((step): step is Step => step.taskId === input.scope.rootTaskId)
  const candidate = input.candidatePhase ? rootSteps.at(-1) : undefined
  const previous = rootSteps.at(input.candidatePhase ? -3 : -2), waitStep = rootSteps.at(input.candidatePhase ? -2 : -1), receipt = input.receipt
  const orderedRootSteps = hasCanonicalRootBudgetWaitRootStepOrder(rootSteps)
  if (input.lease.userId !== input.scope.userId || input.lease.sessionId !== input.scope.sessionId || input.lease.turnId !== input.scope.turnId
    || !Number.isSafeInteger(input.lease.leaseVersion) || input.lease.leaseVersion < 1 || !date(input.now)
    || !orderedRootSteps || !previous || !waitStep || input.candidatePhase && !candidate || !receipt?.resumeFence
    || receipt.schemaVersion !== COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION) return reject(input, "input")
  if (previous.status !== "completed" || previous.errorCode !== null || waitStep.status !== "waiting_for_dependency"
    || waitStep.errorCode !== null || Number(previous.attempt) !== 1 || Number(waitStep.attempt) !== 1
    || !sameRootBudgetWaitResumeFence(receipt, previous)) return reject(input, "prior_step")
  const owner = executionOwnerFence({ kind: "turn", taskId: input.scope.rootTaskId, lease: input.lease })
  if (owner.kind !== "turn" || owner.taskId !== input.scope.rootTaskId || owner.rootTaskId !== input.scope.rootTaskId) return reject(input, "owner_fence")
  await traced("owner_fence", () => assertSessionWorkAdmission(input.client as pg.PoolClient, input.scope))
  const before = await traced("reservation_before", () => readRootStepReservations(input.client, owner))
  const anchor = before.continuationAnchor
  const expectedPhase = input.candidatePhase ? "wake_candidate" : "wake_pending"
  const expectedRemaining = input.candidatePhase ? 0 : 1
  if (!anchor || anchor.kind !== "task_graph" || before.rootContinuationPhase !== expectedPhase || before.rootContinuations !== expectedRemaining
    || !before.rootContinuationWaitId || before.rootContinuationStepId !== (input.candidatePhase ? candidate?.id : undefined)
    || before.usedSteps + before.childFirstSteps + before.rootContinuations > before.stepLimit) return reject(input, "reservation_before")
  const expectedWaitId = rootBudgetWaitIdentity(input.scope.rootTaskId, waitStep.id, anchor.receiptEventId), expectedCandidateId = expectedWaitId && rootBudgetWaitCandidateStepId(expectedWaitId)
  if (before.rootContinuationWaitId !== expectedWaitId || input.candidatePhase && (!expectedCandidateId || candidate?.id !== expectedCandidateId)) {
    return reject(input, input.candidatePhase ? "candidate_phase" : "wait_identity")
  }

  const turnRows = await traced("turn_lease", () => input.client.query<Row>(`SELECT "id", "userId", "sessionId", "rootTaskId", "status", "leaseOwnerId", "leaseVersion", "leaseStartedAt", "leaseExpiresAt"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "rootTaskId" = $4 FOR UPDATE`,
  [input.scope.turnId, input.scope.sessionId, input.scope.userId, input.scope.rootTaskId]))
  const turn = turnRows.rows[0], expiresAt = date(turn?.leaseExpiresAt), startedAt = date(turn?.leaseStartedAt)
  const expectedExpiresAt = date(input.lease.leaseExpiresAt), expectedStartedAt = date(input.lease.leaseStartedAt)
  if (turnRows.rows.length !== 1 || !turn || turn.id !== input.scope.turnId || turn.sessionId !== input.scope.sessionId || turn.userId !== input.scope.userId
    || turn.rootTaskId !== input.scope.rootTaskId || turn.status !== "in_progress" || turn.leaseOwnerId !== input.lease.ownerId
    || Number(turn.leaseVersion) !== input.lease.leaseVersion || !expiresAt || !startedAt || !expectedExpiresAt || !expectedStartedAt
    || expiresAt.getTime() < expectedExpiresAt.getTime() || startedAt.getTime() !== expectedStartedAt.getTime()
    || startedAt > input.now || expiresAt <= input.now) return reject(input, "turn_lease")
  const rootRows = await traced("root_task", () => input.client.query<Row>(`SELECT "id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "role", "taskType", "status",
      "leaseOwner", "leaseExpiresAt", "attemptCount", "maxAttempts", "interruptRequestedAt", "completedAt", "closedAt", "failureReason", "nextAttemptAt"
    FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1
      AND "parentTaskId" IS NULL AND "role" = 'orchestrator' AND "taskType" = 'root' AND "attemptCount" = 1 FOR UPDATE`,
  [input.scope.rootTaskId, input.scope.sessionId, input.scope.turnId]))
  const root = rootRows.rows[0]
  const rootExpiresAt = date(root?.leaseExpiresAt), rootOwner = root?.leaseOwner
  const currentRootLease = input.candidatePhase && root?.status === "running" && rootOwner === input.lease.ownerId
    && !!rootExpiresAt && rootExpiresAt.getTime() === expiresAt?.getTime() && rootExpiresAt > input.now
  const staleRootLease = input.candidatePhase && root?.status === "running" && typeof rootOwner === "string" && !!rootOwner.trim()
    && !!rootExpiresAt && !!startedAt && rootExpiresAt <= startedAt
  const rootNeedsRebind = staleRootLease && !currentRootLease
  const rootLeaseValid = input.candidatePhase ? currentRootLease || staleRootLease
    : root?.status === "waiting" && root.leaseOwner == null && root.leaseExpiresAt == null
  if (rootRows.rows.length !== 1 || !root || root.id !== input.scope.rootTaskId || root.sessionId !== input.scope.sessionId || root.turnId !== input.scope.turnId
    || root.rootTaskId !== input.scope.rootTaskId || root.parentTaskId !== null || root.role !== "orchestrator" || root.taskType !== "root"
    || Number(root.attemptCount) !== 1 || Number(root.maxAttempts) !== 1 || !rootLeaseValid || root.interruptRequestedAt != null
    || root.completedAt != null || root.closedAt != null || root.failureReason != null || root.nextAttemptAt != null) return reject(input, "root_task")
  const waitRows = await traced("wait_row", () => input.client.query<RootBudgetWaitRow>(`SELECT * FROM "agent_root_budget_waits"
    WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "rootTaskId" = $5 FOR SHARE`,
  [expectedWaitId, input.scope.userId, input.scope.sessionId, input.scope.turnId, input.scope.rootTaskId]))
  const wait = waitRows.rows[0]

  const stepRows = await traced("root_steps", () => input.client.query<Step>(`SELECT "id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "errorCode",
      "startedAt", "completedAt", "finishReason", "providerResponseId", "providerConversationId", "inputTokens", "outputTokens", "estimatedCostUsd",
      "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"
    FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = ANY($4::text[])
    ORDER BY "ordinal", "attempt" FOR SHARE`, [input.scope.sessionId, input.scope.turnId, input.scope.rootTaskId, [previous.id, waitStep.id]]))
  if (stepRows.rows.length !== 2) return reject(input, "root_steps")
  const [previousRow, waitRow] = stepRows.rows
  if (!previousRow || !waitRow || !matchesCanonicalRootBudgetWaitRootStepReadback({ previous: previousRow, wait: waitRow, expectedPrevious: previous,
    expectedWait: waitStep, ...input.scope }) || previousRow.status !== "completed" || previousRow.errorCode !== null
    || !date(previousRow.completedAt) || waitRow.status !== "waiting_for_dependency" || waitRow.errorCode !== null || waitRow.completedAt != null
    || !date(waitRow.startedAt) || waitRow.finishReason != null || waitRow.providerResponseId != null || waitRow.providerConversationId != null
    || Number(waitRow.inputTokens) !== 0 || Number(waitRow.outputTokens) !== 0 || Number(waitRow.estimatedCostUsd) !== 0
    || !sameRootBudgetWaitResumeFence(receipt, previousRow)) return reject(input, "root_steps")
  if (waitRows.rows.length !== 1 || !wait || wait.id !== expectedWaitId || wait.userId !== input.scope.userId || wait.sessionId !== input.scope.sessionId
    || wait.turnId !== input.scope.turnId || wait.rootTaskId !== input.scope.rootTaskId || wait.stepId !== waitRow.id
    || wait.idempotencyKey !== wait.id || Number(wait.protocolVersion) !== 1 || wait.status !== "ready" || wait.errorCode != null
    || wait.consumedAt != null || !date(wait.suspendedAt) || !date(wait.resolvedAt)) return reject(input, "wait_row")
  const waitAnchor = parseRootBudgetWaitAnchor({ kind: wait.anchorKind, receiptEventId: wait.anchorReceiptEventId,
    stepId: wait.anchorStepId, stepOrdinal: Number(wait.anchorStepOrdinal), revision: wait.anchorRevision == null ? null : Number(wait.anchorRevision) })
  if (!waitAnchor || !sameRootBudgetWaitResumeAnchor(waitAnchor, anchor)
    || !await traced("wait_anchor", () => validateRootBudgetWaitAnchor(input.client, wait))) return reject(input, "wait_anchor")
  await traced("wait_row", () => assertLatestRootBudgetWait(input.client, wait))
  const outcome = outcomeFromRootBudgetWaitRow(wait)
  if (outcome.status !== "ready" || outcome.errorCode !== null) return reject(input, "wait_outcome")
  if (input.candidatePhase && (!candidate || !await traced("candidate_phase", () => validatesCanonicalRootBudgetWaitCandidate({
    client: input.client, scope: input.scope, waitId: expectedWaitId, previous: previousRow, waitStep: waitRow, candidate,
  })))) return reject(input, "candidate_phase")
  const frameOrdinals = candidate ? [previousRow.ordinal, waitRow.ordinal, candidate.ordinal] : [previousRow.ordinal, waitRow.ordinal]
  if (!await traced("root_steps", () => provesCanonicalRootBudgetWaitChildStepGaps({ client: input.client, sessionId: input.scope.sessionId,
    turnId: input.scope.turnId, rootTaskId: input.scope.rootTaskId, ordinals: frameOrdinals, stepLimit: before.stepLimit }))) return reject(input, "root_steps")

  const after = await traced("reservation_after", () => readRootStepReservations(input.client, owner))
  if (!sameRootBudgetWaitReservationSnapshot(before, after) || after.rootContinuationPhase !== expectedPhase || after.rootContinuationWaitId !== expectedWaitId
    || after.rootContinuations !== expectedRemaining || after.rootContinuationStepId !== (input.candidatePhase ? expectedCandidateId : undefined) || !after.continuationAnchor
    || !sameRootBudgetWaitResumeAnchor(after.continuationAnchor, anchor)
    || after.usedSteps + after.childFirstSteps + after.rootContinuations > after.stepLimit) return reject(input, "reservation_after")

  const candidates = await traced("handoff_events", () => input.client.query<Row>(`SELECT event."id", session."userId", event."sessionId", event."turnId", event."taskId", event."itemId",
      event."sequence", event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3 AND session."userId" = $4
      AND event."type" IN ('final.rejected', 'step.completed')
      AND (event."correlationId" = $5 OR event."payload"->>'stepId' = $5 OR event."idempotencyKey" IN ($6, $7))
    ORDER BY event."sequence" FOR SHARE OF event, session`, [input.scope.sessionId, input.scope.turnId, input.scope.rootTaskId,
    input.scope.userId, previousRow.id, `turn:${input.scope.turnId}:event:final-rejected:${previousRow.id}`,
    `turn:${input.scope.turnId}:event:step-completed:${previousRow.id}`]))
  if (parseRootChildPendingBudgetWaitHandoffEvidence(previousRow, candidates.rows,
    { sessionId: input.scope.sessionId, turnId: input.scope.turnId, rootTaskId: input.scope.rootTaskId }, previousRow.id) !== "valid") return reject(input, "handoff_events")
  const completed = candidates.rows.find(event => event.type === "step.completed")
  const rejected = candidates.rows.find(event => event.type === "final.rejected")
  if (!completed || !rejected || !ownedRootLifecycleEvent(completed, input.scope, previousRow.id, "step.completed")
    || !ownedRootLifecycleEvent(rejected, input.scope, previousRow.id, "final.rejected")) return reject(input, "handoff_events")
  await traced("handoff_events", () => assertRootBudgetWaitEventOutbox(input.client, owner, rejected))
  await traced("handoff_events", () => assertRootBudgetWaitEventOutbox(input.client, owner, completed))
  const completeSequence = sequence(completed.sequence)
  if (!completeSequence || completeSequence.toString() !== sequence(input.previousCompletedSequence)?.toString()) return reject(input, "completed_sequence")
  const priorStarted = await traced("prior_step_start", () => readRootBudgetWaitStepStartedCause(input.client, owner, { stepId: previousRow.id, ordinal: Number(previousRow.ordinal) }))
  if (!priorStarted || !await traced("prior_step_start", () => assertStepStartedOutbox(input.client, owner, previousRow.id, priorStarted))) return reject(input, "prior_step_start")
  const agenda = await traced("prior_agenda", () => readRootBudgetWakeAgendaEvent(input.client, owner, { stepId: previousRow.id,
    stepStartedEventId: priorStarted.eventId, stepStartedSequence: priorStarted.sequence }))
  const agendaSequence = sequence(agenda.sequence)
  if (!text(agenda.eventId) || !agendaSequence || agendaSequence >= completeSequence) return reject(input, "prior_agenda")
  const waitStart = await traced("wait_step_start", () => readRootBudgetWaitStepStartedCause(input.client, owner, { stepId: waitRow.id, ordinal: Number(waitRow.ordinal) }))
  const waitStartSequence = sequence(waitStart?.sequence)
  if (!completeSequence || !waitStart || !waitStartSequence || waitStart.causationId !== completed.id || waitStartSequence <= completeSequence) return reject(input, "wait_step_start")
  if (!await traced("wait_step_start", () => assertStepStartedOutbox(input.client, owner, waitRow.id, waitStart))) return reject(input, "wait_step_outbox")
  const resumed = await traced("resume_event", () => readRootBudgetWaitResumeEventReceipt(input.client, owner, expectedWaitId))
  const resumeSequence = sequence(resumed.sequence)
  if (!resumeSequence || resumeSequence <= waitStartSequence) return reject(input, "resume_event")
  if (rootNeedsRebind && (!rootOwner || !rootExpiresAt || !startedAt || !expiresAt
    || !await traced("root_task", () => rebindCanonicalRootBudgetWaitCandidateRoot({ client: input.client, scope: input.scope, lease: input.lease,
      now: input.now, turnStartedAt: startedAt, turnExpiresAt: expiresAt, priorRootOwner: rootOwner, priorRootExpiresAt: rootExpiresAt })))) {
    return reject(input, "root_task")
  }
  if (input.candidatePhase && !await traced("turn_lease", () => isCanonicalTurnLeaseLiveAfterLock({ client: input.client, lease: input.lease, now: input.now }))) return reject(input, "turn_lease")
  return true
}

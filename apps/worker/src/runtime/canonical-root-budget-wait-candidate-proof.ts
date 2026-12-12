import type pg from "pg"
import type { CognitiveAgendaReceipt } from "./turns/cognitive-agenda-receipt.js"
import type { RootStepReservations } from "./turns/turn-engine-root-step-reservations.js"
import type { TurnLease } from "./turns/lease.js"
import { rootBudgetWaitCandidateStepId } from "./subagents/root-budget-wait-protocol.js"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type Step = Readonly<{ id: string; taskId: string | null; ordinal: number; attempt: number; status: string;
  inputThroughSequence?: unknown; consumedInputIds?: unknown }>
type Client = Pick<pg.PoolClient, "query">
type Anchor = NonNullable<RootStepReservations["continuationAnchor"]>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/

export function sameRootBudgetWaitResumeFence(receipt: CognitiveAgendaReceipt | undefined, previous: Step): boolean {
  const fence = receipt?.resumeFence
  return !!fence && receipt.stepId === previous.id && String(previous.inputThroughSequence ?? "") === fence.inputThroughSequence
    && Array.isArray(previous.consumedInputIds) && JSON.stringify(previous.consumedInputIds) === JSON.stringify(fence.consumedInputIds)
}
export function sameRootBudgetWaitResumeAnchor(actual: Anchor | null | undefined, expected: Anchor | null | undefined): boolean {
  return !!actual && !!expected && actual.kind === expected.kind && actual.receiptEventId === expected.receiptEventId
    && actual.stepId === expected.stepId && Number(actual.stepOrdinal) === expected.stepOrdinal
    && (actual.revision == null ? null : Number(actual.revision)) === expected.revision
}
export function sameRootBudgetWaitReservationSnapshot(left: RootStepReservations, right: RootStepReservations): boolean {
  return !!left.continuationAnchor && !!right.continuationAnchor && left.stepLimit === right.stepLimit && left.usedSteps === right.usedSteps
    && left.childFirstSteps === right.childFirstSteps && left.rootWaitableTargetRoots === right.rootWaitableTargetRoots
    && left.currentChildFirstStep === right.currentChildFirstStep && left.rootRemaining === right.rootRemaining
    && left.rootContinuations === right.rootContinuations && left.rootContinuationPhase === right.rootContinuationPhase
    && left.rootContinuationWaitId === right.rootContinuationWaitId && left.rootContinuationStepId === right.rootContinuationStepId
    && sameRootBudgetWaitResumeAnchor(left.continuationAnchor, right.continuationAnchor)
}

export function rootBudgetWaitAgendaResumeFrame<T extends Readonly<{ id: string; taskId: string | null }>>(rootSteps: readonly T[]): Readonly<{
  candidatePhase: boolean; previous?: T; waitStep?: T; candidate?: T
}> {
  const last = rootSteps.at(-1), candidatePhase = last?.id.startsWith("root-budget-wake:") === true
  return { candidatePhase, previous: rootSteps.at(candidatePhase ? -3 : -2), waitStep: rootSteps.at(candidatePhase ? -2 : -1),
    ...(candidatePhase && last ? { candidate: last } : {}) }
}

/** Rechecks expiry only after the caller has acquired the exact Turn row lock. */
export async function isCanonicalTurnLeaseLiveAfterLock(input: Readonly<{
  client: Client; lease: TurnLease; now: Date
}>): Promise<boolean> {
  const { client, lease, now } = input
  if (!Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1 || !Number.isFinite(now.getTime())) return false
  const live = await client.query<Row>(`SELECT "id", "leaseExpiresAt" > GREATEST($6::timestamptz, clock_timestamp()) AS "leaseLive"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
      AND "status" = 'in_progress' AND "leaseOwnerId" = $4 AND "leaseVersion" = $5 AND "leaseStartedAt" = $7`,
  [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, now, lease.leaseStartedAt])
  return live.rows.length === 1 && live.rows[0]?.id === lease.turnId && live.rows[0]?.leaseLive === true
}

/** Locks only the exact current Root row; candidate authority is proved later in the same transaction. */
export async function lockCanonicalRootBudgetWakeCandidateRoot(input: Readonly<{
  client: Client; scope: Scope; lease: TurnLease; steps: readonly Row[]; now: Date
}>): Promise<boolean> {
  const { client, scope, lease, steps, now } = input
  const latest = steps.filter(step => step.taskId === scope.rootTaskId).at(-1)
  if (typeof latest?.id !== "string" || !latest.id.startsWith("root-budget-wake:")) return true
  if (lease.userId !== scope.userId || lease.sessionId !== scope.sessionId || lease.turnId !== scope.turnId
    || !Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1 || !Number.isFinite(now.getTime())) return false
  const rows = await client.query<Row>(`SELECT candidate_root."id" FROM "sub_agent_tasks" AS candidate_root
    JOIN "agent_turns" AS turn ON turn."id" = candidate_root."turnId" AND turn."sessionId" = candidate_root."sessionId"
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
      AND turn."status" = 'in_progress' AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6
      AND turn."leaseStartedAt" = $7
      AND session."status" NOT IN ('aborted', 'archived')
      AND candidate_root."id" = $4 AND candidate_root."rootTaskId" = $4 AND candidate_root."parentTaskId" IS NULL
      AND candidate_root."role" = 'orchestrator' AND candidate_root."taskType" = 'root'
    FOR UPDATE OF candidate_root`, [scope.turnId, scope.sessionId, scope.userId, scope.rootTaskId, lease.ownerId,
    lease.leaseVersion, lease.leaseStartedAt])
  if (rows.rowCount !== 1 || rows.rows.length !== 1 || rows.rows[0]?.id !== scope.rootTaskId) return false
  return isCanonicalTurnLeaseLiveAfterLock({ client, lease, now })
}

function sequence(value: unknown): bigint | null {
  const raw = typeof value === "bigint" ? value.toString() : String(value ?? "")
  if (!/^(0|[1-9][0-9]{0,18})$/.test(raw)) return null
  const parsed = BigInt(raw)
  return parsed <= 9_223_372_036_854_775_807n ? parsed : null
}

/** Proves a crash-left candidate is still the exact unstarted, unbound queued Root Step. */
export async function validatesCanonicalRootBudgetWaitCandidate(input: Readonly<{
  client: Client; scope: Scope; waitId: string; waitStep: Step; candidate: Step
}>): Promise<boolean> {
  const candidateId = rootBudgetWaitCandidateStepId(input.waitId)
  if (!candidateId || input.candidate.id !== candidateId || input.candidate.taskId !== input.scope.rootTaskId
    || input.candidate.status !== "queued" || input.candidate.attempt !== 1 || !Number.isSafeInteger(input.candidate.ordinal)
    || input.candidate.ordinal <= input.waitStep.ordinal || input.waitStep.taskId !== input.scope.rootTaskId) return false
  const waitCursor = sequence((input.waitStep as Row).inputThroughSequence)
  if (waitCursor === null) return false

  const rows = await input.client.query<Row>(`SELECT step."id", step."sessionId", step."turnId", step."taskId", step."ordinal", step."attempt", step."status",
      step."errorCode", step."startedAt", step."completedAt", step."finishReason", step."providerResponseId", step."providerConversationId",
      step."inputTokens", step."outputTokens", step."estimatedCostUsd", step."inputThroughSequence", step."consumedInputIds",
      (step."modelProfileSnapshot" = turn."modelProfileSnapshot") AS "profileMatchesTurn",
      (step."inputThroughSequence" <= session."eventSequence") AS "cursorWithinSession",
      NOT EXISTS (SELECT 1 FROM "agent_root_budget_wait_bindings" AS binding
        WHERE binding."waitId" = $4 OR binding."stepId" = step."id") AS "unbound",
      NOT EXISTS (SELECT 1 FROM "agent_events" AS event WHERE event."sessionId" = step."sessionId" AND event."turnId" = step."turnId"
        AND (event."correlationId" = step."id" OR event."payload"->>'stepId' = step."id"
          OR event."idempotencyKey" LIKE 'turn:' || step."turnId" || ':event:%' || step."id"))
        AND NOT EXISTS (SELECT 1 FROM "agent_items" AS item WHERE item."sessionId" = step."sessionId" AND item."turnId" = step."turnId" AND item."stepId" = step."id")
        AND NOT EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait WHERE wait."sessionId" = step."sessionId" AND wait."turnId" = step."turnId" AND wait."stepId" = step."id")
        AND NOT EXISTS (SELECT 1 FROM "agent_tool_result_references" AS reference WHERE reference."sessionId" = step."sessionId" AND reference."turnId" = step."turnId" AND reference."stepId" = step."id")
        AND NOT EXISTS (SELECT 1 FROM "agent_tool_source_proofs" AS proof WHERE proof."sessionId" = step."sessionId" AND proof."turnId" = step."turnId" AND proof."stepId" = step."id") AS "noEffects",
      NOT EXISTS (SELECT 1 FROM "agent_steps" AS later WHERE later."sessionId" = step."sessionId" AND later."turnId" = step."turnId"
        AND later."ordinal" >= step."ordinal" AND later."id" <> step."id") AS "latest",
      NOT EXISTS (SELECT 1 FROM "agent_steps" AS competing WHERE competing."sessionId" = step."sessionId" AND competing."turnId" = step."turnId"
        AND competing."taskId" = $7 AND competing."ordinal" > $6 AND competing."id" <> step."id") AS "noCompetingRootStep"
    FROM "agent_steps" AS step JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
      AND turn."userId" = $3 AND turn."rootTaskId" = $7
    JOIN "agent_sessions" AS session ON session."id" = step."sessionId" AND session."userId" = turn."userId"
    WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $5 AND step."taskId" = $7
    FOR SHARE OF step`, [candidateId, input.scope.sessionId, input.scope.userId, input.waitId, input.scope.turnId,
    input.waitStep.ordinal, input.scope.rootTaskId])
  const row = rows.rows[0], candidateCursor = sequence(row?.inputThroughSequence)
  const consumedInputIds = row?.consumedInputIds
  return rows.rows.length === 1 && !!row && row.id === candidateId && row.sessionId === input.scope.sessionId && row.turnId === input.scope.turnId
    && row.taskId === input.scope.rootTaskId && Number(row.ordinal) === input.candidate.ordinal && Number(row.attempt) === 1 && row.status === "queued"
    && row.errorCode == null && row.startedAt == null && row.completedAt == null && row.finishReason == null
    && row.providerResponseId == null && row.providerConversationId == null && Number(row.inputTokens) === 0 && Number(row.outputTokens) === 0
    && Number(row.estimatedCostUsd) === 0 && candidateCursor !== null && candidateCursor >= waitCursor
    && Array.isArray(consumedInputIds) && consumedInputIds.length === 0 && row.profileMatchesTurn === true
    && row.cursorWithinSession === true && row.unbound === true
    && row.noEffects === true && row.latest === true && row.noCompetingRootStep === true
}

/** Rebinds only a proof-accepted candidate's expired Root lease under its locked current Turn. */
export async function rebindCanonicalRootBudgetWaitCandidateRoot(input: Readonly<{
  client: Client; scope: Scope; lease: TurnLease; now: Date; turnStartedAt: Date; turnExpiresAt: Date;
  priorRootOwner: string; priorRootExpiresAt: Date
}>): Promise<boolean> {
  const { scope, lease, now, turnStartedAt, turnExpiresAt, priorRootOwner, priorRootExpiresAt } = input
  if (lease.userId !== scope.userId || lease.sessionId !== scope.sessionId || lease.turnId !== scope.turnId
    || !Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1 || !Number.isFinite(now.getTime())
    || !Number.isFinite(turnStartedAt.getTime()) || !Number.isFinite(turnExpiresAt.getTime())
    || !Number.isFinite(priorRootExpiresAt.getTime()) || !ID.test(priorRootOwner)
    || turnStartedAt.getTime() !== lease.leaseStartedAt.getTime() || turnExpiresAt.getTime() < lease.leaseExpiresAt.getTime()
    || turnStartedAt > now || turnExpiresAt <= now || priorRootExpiresAt > turnStartedAt) return false
  const rows = await input.client.query<Row>(`UPDATE "sub_agent_tasks" AS root
    SET "leaseOwner" = $5, "leaseExpiresAt" = turn."leaseExpiresAt", "updatedAt" = clock_timestamp()
    FROM "agent_turns" AS turn
    WHERE root."id" = $1 AND root."sessionId" = $2 AND root."turnId" = $3 AND root."rootTaskId" = $1
      AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator' AND root."taskType" = 'root'
      AND root."status" = 'running' AND root."attemptCount" = 1 AND root."maxAttempts" = 1
      AND root."leaseOwner" = $9 AND root."leaseExpiresAt" = $10 AND root."leaseExpiresAt" <= $7
      AND root."interruptRequestedAt" IS NULL AND root."failureReason" IS NULL
      AND root."completedAt" IS NULL AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL
      AND turn."id" = $3 AND turn."sessionId" = $2 AND turn."userId" = $4 AND turn."rootTaskId" = $1
      AND turn."status" = 'in_progress' AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6
      AND turn."leaseStartedAt" = $7 AND turn."leaseExpiresAt" = $8 AND turn."leaseExpiresAt" > clock_timestamp()
      AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id" = turn."sessionId"
        AND session."userId" = turn."userId")
    RETURNING root."id"`, [scope.rootTaskId, scope.sessionId, scope.turnId, scope.userId, lease.ownerId, lease.leaseVersion,
    turnStartedAt, turnExpiresAt, priorRootOwner, priorRootExpiresAt])
  return rows.rowCount === 1 && rows.rows.length === 1 && rows.rows[0]?.id === scope.rootTaskId
}

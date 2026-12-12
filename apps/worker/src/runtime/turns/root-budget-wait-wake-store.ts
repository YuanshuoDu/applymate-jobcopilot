import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { TurnLease } from "./lease.js"
import { assertLatestRootBudgetWait, lockRootBudgetWaitScope, validateRootBudgetWaitAnchor,
  type RootBudgetWaitPool } from "../subagents/root-budget-wait-db.js"
import { bindRootBudgetWaitConsumerLease, consumeRootBudgetWaitOutcomes, withRootBudgetWaitConsumerTransaction } from "../subagents/root-budget-wait-consumer.js"
import { rootBudgetWaitCandidateStepId, type RootBudgetWaitProjection } from "../subagents/root-budget-wait-protocol.js"
import { enforceRootReservedStepAndUsageBudgets } from "./turn-engine-root-budget.js"
import { readRootStepReservations } from "./turn-engine-root-step-reservations.js"
import { lockRootBudgetWaitTurnScope } from "./root-budget-wait-step-store.js"
import { readRootBudgetWaitResumeEventId, readRootBudgetWaitStepStartedCause } from "./root-budget-wait-event-fence.js"
import type { TurnEngineStep } from "./turn-engine-types.js"

type Row = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const text = (value: unknown): value is string => typeof value === "string" && ID.test(value)
const date = (value: unknown): Date | null => {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}
const json = (value: unknown): string => JSON.stringify(value)
function jsonObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
  } catch { return null }
}
export function sameRootBudgetWaitJsonSnapshot(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((value, index) => sameRootBudgetWaitJsonSnapshot(value, right[index]))
  }
  const leftObject = jsonObject(left), rightObject = jsonObject(right)
  if (!leftObject || !rightObject) return false
  const keys = Object.keys(leftObject), rightKeys = Object.keys(rightObject)
  return keys.length === rightKeys.length && keys.every(key => Object.hasOwn(rightObject, key)
    && sameRootBudgetWaitJsonSnapshot(leftObject[key], rightObject[key]))
}
function fail(code: string): never { throw new Error(code) }

export type RootBudgetWakeCandidateInput = Readonly<{
  owner: TurnExecutionOwnerFence
  waitId: string
  inputThroughSequence: bigint
  modelProfileSnapshot: RepositoryJsonValue
}>
export type RootBudgetWakeCandidate = Readonly<{
  kind: "candidate"
  step: TurnEngineStep
  waitId: string
  outcomeDigest: string
  projection: RootBudgetWaitProjection
  binding: "unbound" | "bound_replay"
  contextDigest?: string
  remainingTurnSteps: number
  resumeEventId: string
  stepStartedCausationId: string
  stepStartedEventId?: string
}>

function lease(owner: TurnExecutionOwnerFence, turn: Row): TurnLease {
  const leaseStartedAt = date(turn.leaseStartedAt), leaseExpiresAt = date(turn.leaseExpiresAt)
  if (!leaseStartedAt || !leaseExpiresAt) fail("root_budget_wait_turn_fenced")
  return { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, ownerId: owner.ownerId,
    leaseVersion: owner.leaseVersion, leaseStartedAt, leaseExpiresAt }
}
function sameLease(left: TurnLease, right: TurnLease): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.turnId === right.turnId && left.ownerId === right.ownerId
    && left.leaseVersion === right.leaseVersion && date(left.leaseStartedAt)?.getTime() === date(right.leaseStartedAt)?.getTime()
    && date(left.leaseExpiresAt)?.getTime() === date(right.leaseExpiresAt)?.getTime()
}
function validate(input: RootBudgetWakeCandidateInput): void {
  const { owner } = input
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || ![owner.userId, owner.sessionId, owner.turnId, owner.taskId, owner.ownerId].every(text)
    || !Number.isSafeInteger(owner.leaseVersion) || owner.leaseVersion < 1 || !date(owner.leaseExpiresAt)
    || !text(input.waitId) || typeof input.inputThroughSequence !== "bigint" || input.inputThroughSequence < 0n) fail("root_budget_wait_candidate_input_invalid")
}
function candidateStep(row: Row, waitStepOrdinal: number, candidateId: string, owner: TurnExecutionOwnerFence,
  modelProfileSnapshot: RepositoryJsonValue): TurnEngineStep {
  const ordinal = Number(row.ordinal)
  if (row.id !== candidateId || row.taskId !== owner.rootTaskId || Number(row.attempt) !== 1 || !Number.isSafeInteger(ordinal)
    || ordinal <= waitStepOrdinal || !["queued", "streaming", "waiting_for_tool", "waiting_for_approval", "waiting_for_user", "waiting_for_dependency", "completed", "failed", "interrupted"].includes(String(row.status))
    || !sameRootBudgetWaitJsonSnapshot(row.modelProfileSnapshot, modelProfileSnapshot)) fail("root_budget_wait_candidate_identity_invalid")
  return { id: candidateId, ordinal }
}

export async function startRootBudgetWakeCandidate(pool: RootBudgetWaitPool, input: RootBudgetWakeCandidateInput): Promise<RootBudgetWakeCandidate> {
  validate(input)
  const { owner } = input
  return withRootBudgetWaitConsumerTransaction({ pool, userId: owner.userId, work: async ({ transaction, client }) => {
    const locked = await lockRootBudgetWaitTurnScope(client, owner)
    const consumerLease = await bindRootBudgetWaitConsumerLease({ transaction, owner, rootTaskId: owner.rootTaskId, now: locked.now })
    const currentLease = lease(owner, locked.turn)
    if (consumerLease.transaction !== transaction || !sameLease(consumerLease.lease, currentLease)) fail("root_budget_wait_turn_fenced")
    const scope = await lockRootBudgetWaitScope(client, { userId: owner.userId, sessionId: owner.sessionId, waitId: input.waitId })
    const wait = scope.wait, candidateId = rootBudgetWaitCandidateStepId(input.waitId)
    if (!candidateId || wait.id !== input.waitId || wait.protocolVersion !== 1
      || wait.userId !== owner.userId || wait.sessionId !== owner.sessionId || wait.turnId !== owner.turnId || wait.rootTaskId !== owner.rootTaskId
      || !["ready", "timed_out", "scope_conflict"].includes(wait.status) || wait.suspendedAt == null || wait.resolvedAt == null
      || !await validateRootBudgetWaitAnchor(client, wait)) fail("root_budget_wait_candidate_wait_invalid")
    await assertLatestRootBudgetWait(client, wait)
    const resumeEventId = await readRootBudgetWaitResumeEventId(client, owner, wait.id)
    const waitStep = await client.query<Row>(`SELECT "id", "taskId", "ordinal", "attempt", "status" FROM "agent_steps"
      WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 FOR UPDATE`, [wait.stepId, owner.sessionId, owner.turnId])
    const waitStepOrdinal = Number(waitStep.rows[0]?.ordinal)
    const expectedWaitStepStatus = wait.consumedAt == null ? "waiting_for_dependency" : "completed"
    if (waitStep.rows.length !== 1 || waitStep.rows[0]?.taskId !== owner.rootTaskId || Number(waitStep.rows[0]?.attempt) !== 1
      || waitStep.rows[0]?.status !== expectedWaitStepStatus || !Number.isSafeInteger(waitStepOrdinal)) fail("root_budget_wait_step_invalid")
    const prior = await client.query<Row>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"
      FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 FOR UPDATE`, [candidateId, owner.sessionId, owner.turnId])
    let stepRow = prior.rows[0]
    if (stepRow) candidateStep(stepRow, waitStepOrdinal, candidateId, owner, input.modelProfileSnapshot)
    else {
      if (wait.consumedAt != null || input.modelProfileSnapshot == null) fail("root_budget_wait_candidate_consumed")
      await enforceRootReservedStepAndUsageBudgets(client, owner, { kind: "wake", waitId: wait.id })
      const max = await client.query<{ ordinal: number | string }>(`SELECT COALESCE(MAX("ordinal"), -1) + 1 AS "ordinal"
        FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2`, [owner.sessionId, owner.turnId])
      const ordinal = Number(max.rows[0]?.ordinal)
      if (!Number.isSafeInteger(ordinal) || ordinal < 0) fail("root_budget_wait_candidate_ordinal_invalid")
      const inserted = await client.query<Row>(`INSERT INTO "agent_steps"
        ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot")
        VALUES ($1, $2, $3, $4, $5, 1, 'queued', $6, '[]'::jsonb, $7::jsonb)
        RETURNING "id", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"`,
      [candidateId, owner.sessionId, owner.turnId, owner.rootTaskId, ordinal, input.inputThroughSequence.toString(), json(input.modelProfileSnapshot)])
      stepRow = inserted.rows[0]
      if (!stepRow) fail("root_budget_wait_candidate_insert_conflict")
      candidateStep(stepRow, waitStepOrdinal, candidateId, owner, input.modelProfileSnapshot)
    }
    const results = await consumeRootBudgetWaitOutcomes({ transaction: consumerLease.transaction, lease: consumerLease.lease, turn: consumerLease.turn, now: consumerLease.now, stepId: candidateId })
    if (results.length !== 1 || results[0]!.waitId !== wait.id || results[0]!.stepId !== candidateId
      || !["unbound_candidate", "bound_replay"].includes(results[0]!.kind)) fail("root_budget_wait_candidate_outcome_invalid")
    const outcome = results[0]!
    const persistedStepCause = await readRootBudgetWaitStepStartedCause(client, owner, { stepId: candidateId, ordinal: Number(stepRow!.ordinal), allowMissing: true })
    if (persistedStepCause && persistedStepCause.causationId !== resumeEventId) fail("root_budget_wait_candidate_started_cause_mismatch")
    const stepStartedCausationId = persistedStepCause?.causationId ?? resumeEventId
    const remainingTurnSteps = (await readRootStepReservations(client, owner)).rootRemaining
    if (!Number.isSafeInteger(remainingTurnSteps) || remainingTurnSteps < 0) fail("root_budget_wait_remaining_steps_invalid")
    return { kind: "candidate", step: { id: candidateId, ordinal: Number(stepRow!.ordinal) }, waitId: wait.id,
      outcomeDigest: outcome.outcomeDigest, projection: outcome.projection, remainingTurnSteps, resumeEventId, stepStartedCausationId, binding: outcome.kind === "unbound_candidate" ? "unbound" : "bound_replay",
      ...(persistedStepCause ? { stepStartedEventId: persistedStepCause.eventId } : {}), ...(outcome.contextDigest ? { contextDigest: outcome.contextDigest } : {}) }
  } })
}

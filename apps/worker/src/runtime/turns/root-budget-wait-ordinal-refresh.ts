import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { provesCanonicalRootBudgetWaitChildStepGaps } from "../canonical-root-budget-wait-step-gap.js"
import { PLAN_SCHEMA_REPAIR_ERROR_CODE } from "./turn-execution-plan-repair.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export const ROOT_BUDGET_WAIT_STEP_ORDINAL_REFRESH_REQUIRED = "root_budget_wait_step_ordinal_refresh_required"

export class RootBudgetWaitOrdinalRefreshRequiredError extends Error {
  constructor() { super(ROOT_BUDGET_WAIT_STEP_ORDINAL_REFRESH_REQUIRED); this.name = "RootBudgetWaitOrdinalRefreshRequiredError" }
}

export type RootBudgetWaitStepInput = Readonly<{
  owner: TurnExecutionOwnerFence; stepId: string; ordinal: number; attempt: 1; inputThroughSequence: bigint
  consumedInputIds: readonly string[]; modelProfileSnapshot: RepositoryJsonValue; now: Date; causationId: string | null
}>

export function validateRootBudgetWaitStepInput(input: RootBudgetWaitStepInput): void {
  const { owner } = input
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || ![owner.userId, owner.sessionId, owner.turnId, owner.taskId, owner.ownerId].every(validId)
    || !Number.isSafeInteger(owner.leaseVersion) || owner.leaseVersion < 1 || !(owner.leaseExpiresAt instanceof Date)
    || !Number.isFinite(owner.leaseExpiresAt.getTime())) throw new Error("root_budget_wait_owner_invalid")
  if (!validId(input.stepId) || !Number.isSafeInteger(input.ordinal) || input.ordinal < 0 || input.attempt !== 1
    || input.stepId !== `turn:${owner.turnId}:step:${input.ordinal}` && !input.stepId.startsWith(`turn:${owner.turnId}:step:${input.ordinal}:`)
    || input.causationId !== null && !validId(input.causationId)
    || typeof input.inputThroughSequence !== "bigint" || input.inputThroughSequence < 0n
    || !Array.isArray(input.consumedInputIds) || input.consumedInputIds.length > 256
    || !input.consumedInputIds.every(validId) || new Set(input.consumedInputIds).size !== input.consumedInputIds.length
    || !(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) throw new Error("root_budget_wait_step_intent_invalid")
}

/** Refreshes only an absent Root Step whose proposed slot was taken by same-Root Child Steps. */
export async function provesRootBudgetWaitOrdinalRefresh(input: Readonly<{
  client: Queryable; owner: TurnExecutionOwnerFence; stepId: string; proposedOrdinal: number
  authoritativeNextOrdinal: number; stepLimit: number
}>): Promise<boolean> {
  const { owner, proposedOrdinal, authoritativeNextOrdinal, stepLimit } = input
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || ![owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId].every(validId)
    || !Number.isSafeInteger(proposedOrdinal) || proposedOrdinal < 1 || !Number.isSafeInteger(authoritativeNextOrdinal)
    || authoritativeNextOrdinal <= proposedOrdinal || !Number.isSafeInteger(stepLimit) || stepLimit < 1
    || !canonicalUnpersistedStepId(input.stepId, owner.turnId, proposedOrdinal)) return false

  const priorRows = await input.client.query<Row>(`SELECT step."id", step."sessionId", step."turnId", step."taskId", step."ordinal", step."attempt", step."status", step."errorCode", step."finishReason",
      session."userId" AS "sessionUserId", turn."userId" AS "turnUserId", turn."rootTaskId" AS "turnRootTaskId",
      root."id" AS "rootRowId", root."rootTaskId" AS "rootRowRootTaskId", root."parentTaskId" AS "rootParentTaskId",
      root."role" AS "rootRole", root."taskType" AS "rootTaskType"
    FROM "agent_steps" AS step
    JOIN "agent_sessions" AS session ON session."id" = step."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
    WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" = $3 AND step."ordinal" < $4
      AND session."userId" = $5 AND turn."userId" = $5 AND turn."rootTaskId" = $3
      AND root."id" = $3 AND root."rootTaskId" = $3 AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator' AND root."taskType" = 'root'
    ORDER BY step."ordinal" DESC, step."id" ASC LIMIT 2 FOR SHARE OF step, session, turn, root`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, proposedOrdinal, owner.userId])
  const prior = priorRows.rows[0], priorOrdinal = prior?.ordinal, secondOrdinal = priorRows.rows[1]?.ordinal
  if (priorRows.rows.length === 0 || !prior || typeof priorOrdinal !== "number" || !Number.isSafeInteger(priorOrdinal)
    || priorOrdinal < 0 || priorRows.rows.length > 1 && (typeof secondOrdinal !== "number" || !Number.isSafeInteger(secondOrdinal)
      || secondOrdinal >= priorOrdinal)
    || prior.sessionId !== owner.sessionId || prior.turnId !== owner.turnId || prior.taskId !== owner.rootTaskId
    || prior.sessionUserId !== owner.userId || prior.turnUserId !== owner.userId || prior.turnRootTaskId !== owner.rootTaskId
    || prior.rootRowId !== owner.rootTaskId || prior.rootRowRootTaskId !== owner.rootTaskId || prior.rootParentTaskId !== null
    || prior.rootRole !== "orchestrator" || prior.rootTaskType !== "root" || !validId(prior.id)
    || priorOrdinal >= proposedOrdinal || proposedOrdinal >= authoritativeNextOrdinal
    || typeof prior.attempt !== "number" || !Number.isSafeInteger(prior.attempt) || prior.attempt !== 1
    || prior.status !== "completed" || prior.errorCode !== null
      && !(prior.errorCode === PLAN_SCHEMA_REPAIR_ERROR_CODE && prior.finishReason === "tool_calls")) return false

  return provesCanonicalRootBudgetWaitChildStepGaps({ client: input.client, sessionId: owner.sessionId, turnId: owner.turnId,
    rootTaskId: owner.rootTaskId, ordinals: [priorOrdinal, authoritativeNextOrdinal], stepLimit })
}

function validId(value: unknown): value is string { return typeof value === "string" && ID.test(value) }

function canonicalUnpersistedStepId(stepId: string, turnId: string, ordinal: number): boolean {
  const base = `turn:${turnId}:step:${ordinal}`
  if (stepId === base) return true
  return stepId.startsWith(`${base}:`) && UUID.test(stepId.slice(base.length + 1))
}

import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { parseRootChildPendingBudgetWaitHandoffEvidence } from "../subagents/root-budget-wait-protocol.js"
import { provesCanonicalRootBudgetWaitChildStepGaps } from "../canonical-root-budget-wait-step-gap.js"

type Row = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const validId = (value: unknown): value is string => typeof value === "string" && ID.test(value)
function fail(code: string): never { throw new Error(code) }

export async function readRootChildPendingBudgetWaitHandoff(client: pg.PoolClient, owner: TurnExecutionOwnerFence,
  nextOrdinal: number, stepLimit: number): Promise<boolean> {
  if (!Number.isSafeInteger(nextOrdinal) || nextOrdinal <= 0) return false
  const prior = await client.query<Row>(`WITH latest AS (
      SELECT MAX("ordinal") AS "ordinal" FROM "agent_steps"
      WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "ordinal" < $4
    )
    SELECT step."id", step."sessionId", step."turnId", step."taskId", step."ordinal", step."attempt", step."status"
    FROM latest JOIN "agent_steps" AS step ON step."sessionId" = $1 AND step."turnId" = $2
      AND step."taskId" = $3 AND step."ordinal" = latest."ordinal"
    ORDER BY step."id" LIMIT 2`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, nextOrdinal])
  if (prior.rows.length === 0) return false
  if (prior.rows.length !== 1) fail("root_budget_wait_handoff_step_ambiguous")
  const priorStep = prior.rows[0]!, stepId = priorStep.id, priorOrdinal = priorStep.ordinal
  if (!validId(stepId) || priorStep.sessionId !== owner.sessionId || priorStep.turnId !== owner.turnId
    || priorStep.taskId !== owner.rootTaskId || typeof priorOrdinal !== "number" || !Number.isSafeInteger(priorOrdinal)
    || priorOrdinal < 0 || priorOrdinal >= nextOrdinal || priorStep.attempt !== 1 || priorStep.status !== "completed")
    fail("root_budget_wait_handoff_step_invalid")
  const events = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "type", "taskId", "correlationId", "itemId", "idempotencyKey", "payload", "sequence"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "correlationId" = $4
      AND "type" IN ('final.rejected', 'step.completed') ORDER BY "sequence" ASC, "id" ASC`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, stepId])
  const proof = parseRootChildPendingBudgetWaitHandoffEvidence(priorStep, events.rows,
    { sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }, stepId)
  if (proof === null) fail("root_budget_wait_handoff_lifecycle_invalid")
  if (proof === "valid" && !await provesCanonicalRootBudgetWaitChildStepGaps({ client,
    sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
    ordinals: [priorOrdinal, nextOrdinal], stepLimit })) fail("root_budget_wait_handoff_step_gap_invalid")
  return proof === "valid"
}

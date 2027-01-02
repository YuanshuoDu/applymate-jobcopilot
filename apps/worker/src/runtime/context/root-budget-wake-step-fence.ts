import type pg from "pg"
import { canonicalJson } from "./context-compaction-canonical.js"
import { TurnLeaseError } from "../turns/lease.js"
import { rootBudgetWaitContextInputFromOutcome, rootBudgetWaitContextBlock, type RootBudgetWaitContextInput } from "../subagents/root-budget-wait-model-request.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { outcomeFromRootBudgetWaitRow, type RootBudgetWaitRow } from "../subagents/root-budget-wait-db.js"

type Row = Record<string, unknown>
const lost = () => new TurnLeaseError("lease_lost", "Turn step is no longer active")
const date = (value: unknown) => value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
const validDate = (value: unknown) => { const parsed = date(value); return parsed !== null && Number.isFinite(parsed.getTime()) }

/** Locks only the ordinary active Step or exact durable Root Wait candidate before binding. */
export async function lockRootBudgetWakeStep(client: pg.PoolClient, input: Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; rootAttemptCount: number; stepId: string
  rootBudgetWait?: RootBudgetWaitContextInput
}>): Promise<"streaming" | "queued_root_wake"> {
  // Root physical Steps are Turn-owned attempt 1, independent of the Root task retry counter.
  const active = await client.query<Row>(`SELECT "id" FROM "agent_steps" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3
    AND "taskId"=$4 AND "attempt"=1 AND "status"='streaming' FOR UPDATE`,
  [input.stepId, input.sessionId, input.turnId, input.rootTaskId])
  if (active.rows.length === 1 && active.rows[0]?.id === input.stepId) return "streaming"
  const proof = input.rootBudgetWait, candidateId = proof && rootBudgetWaitCandidateStepId(proof.waitId)
  if (!proof || !candidateId || candidateId !== input.stepId || !rootBudgetWaitContextBlock(proof)) throw lost()
  const rows = await client.query<Row>(`SELECT wait.*, wait_step."id" AS "waitStepRowId", wait_step."taskId" AS "waitStepTaskId",
      wait_step."attempt" AS "waitStepAttempt", wait_step."ordinal" AS "waitStepOrdinal", wait_step."status" AS "waitStepStatus",
      candidate."id" AS "candidateId", candidate."taskId" AS "candidateTaskId", candidate."attempt" AS "candidateAttempt",
      candidate."ordinal" AS "candidateOrdinal", candidate."status" AS "candidateStatus"
    FROM "agent_root_budget_waits" AS wait
    JOIN "agent_steps" AS wait_step ON wait_step."id"=wait."stepId" AND wait_step."sessionId"=wait."sessionId" AND wait_step."turnId"=wait."turnId"
    JOIN "agent_steps" AS candidate ON candidate."id"=$6 AND candidate."sessionId"=wait."sessionId" AND candidate."turnId"=wait."turnId"
      AND candidate."taskId"=wait."rootTaskId"
    WHERE wait."id"=$1 AND wait."userId"=$2 AND wait."sessionId"=$3 AND wait."turnId"=$4 AND wait."rootTaskId"=$5
      AND wait."protocolVersion"=1 AND wait."status" IN ('ready','timed_out','scope_conflict') AND wait."consumedAt" IS NULL
      AND wait."suspendedAt" IS NOT NULL AND wait."resolvedAt" IS NOT NULL
      AND wait_step."taskId"=wait."rootTaskId" AND wait_step."attempt"=1 AND wait_step."status"='waiting_for_dependency'
      AND candidate."attempt"=1 AND candidate."status"='queued' AND candidate."ordinal">wait_step."ordinal"
      AND NOT EXISTS (SELECT 1 FROM "agent_root_budget_wait_bindings" AS binding WHERE binding."waitId"=wait."id" OR binding."stepId"=candidate."id")
      AND NOT EXISTS (SELECT 1 FROM "agent_root_budget_waits" AS newer WHERE newer."userId"=wait."userId"
        AND newer."sessionId"=wait."sessionId" AND newer."turnId"=wait."turnId" AND newer."rootTaskId"=wait."rootTaskId"
        AND newer."id"<>wait."id" AND newer."createdAt">=wait."createdAt")
    FOR UPDATE OF wait, wait_step, candidate`, [proof.waitId, input.userId, input.sessionId, input.turnId, input.rootTaskId, candidateId])
  const row = rows.rows[0]
  if (rows.rows.length !== 1 || !row || row.id !== proof.waitId || row.userId !== input.userId
    || row.sessionId !== input.sessionId || row.turnId !== input.turnId || row.rootTaskId !== input.rootTaskId
    || Number(row.protocolVersion) !== 1 || !["ready", "timed_out", "scope_conflict"].includes(String(row.status))
    || row.consumedAt != null || !validDate(row.resolvedAt) || !validDate(row.suspendedAt)
    || row.waitStepRowId !== row.stepId || row.waitStepTaskId !== input.rootTaskId || Number(row.waitStepAttempt) !== 1
    || row.waitStepStatus !== "waiting_for_dependency" || !Number.isSafeInteger(Number(row.waitStepOrdinal))
    || row.candidateId !== candidateId || row.candidateTaskId !== input.rootTaskId || Number(row.candidateAttempt) !== 1
    || row.candidateStatus !== "queued" || !Number.isSafeInteger(Number(row.candidateOrdinal))
    || Number(row.candidateOrdinal) <= Number(row.waitStepOrdinal)) throw lost()
  let outcome: ReturnType<typeof outcomeFromRootBudgetWaitRow>
  try { outcome = outcomeFromRootBudgetWaitRow(row as RootBudgetWaitRow) } catch { throw lost() }
  const expected = rootBudgetWaitContextInputFromOutcome(outcome)
  try {
    if (!expected || expected.waitId !== proof.waitId || expected.outcomeDigest !== proof.outcomeDigest
      || canonicalJson(expected.projection) !== canonicalJson(proof.projection)) throw lost()
  } catch { throw lost() }
  return "queued_root_wake"
}

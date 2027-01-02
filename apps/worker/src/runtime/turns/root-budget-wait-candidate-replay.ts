import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { consumeRootBudgetWaitOutcomes, type RootBudgetWaitConsumerLease } from "../subagents/root-budget-wait-consumer.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import type { RootStepReservations } from "./turn-engine-root-step-reservations.js"
import { readRootBudgetWakeCandidateProgress, readRootBudgetWaitResumeEventId, readRootBudgetWaitStepStartedCause } from "./root-budget-wait-event-fence.js"

type Queryable = Pick<pg.PoolClient, "query">
type CandidateReservations = Pick<RootStepReservations, "rootContinuationPhase" | "rootContinuationWaitId" | "rootContinuationStepId">
export type RootBudgetWakeCandidateReplay = Readonly<{ kind: "candidate_replay_required"; waitId: string }>
function fail(code: string): never { throw new Error(`root_budget_wait_${code}`) }

/** Revalidates a consumed candidate in the transaction that owns its exact Worker lease. */
export async function replayRequiredRootBudgetWakeCandidate(client: Queryable, owner: TurnExecutionOwnerFence,
  lease: RootBudgetWaitConsumerLease, reservations: CandidateReservations): Promise<RootBudgetWakeCandidateReplay | null> {
  if (reservations.rootContinuationPhase !== "wake_candidate") return null
  const waitId = reservations.rootContinuationWaitId, candidateId = waitId && rootBudgetWaitCandidateStepId(waitId)
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !waitId || !candidateId
    || reservations.rootContinuationStepId !== candidateId || lease.transaction == null) fail("candidate_history_invalid")
  const outcomes = await consumeRootBudgetWaitOutcomes({ transaction: lease.transaction, lease: lease.lease, turn: lease.turn, now: lease.now, stepId: candidateId })
  if (outcomes.length !== 1 || outcomes[0]!.kind !== "bound_replay" || outcomes[0]!.waitId !== waitId || outcomes[0]!.stepId !== candidateId) {
    fail("candidate_binding_invalid")
  }
  if (!/^[a-f0-9]{64}$/.test(outcomes[0]!.outcomeDigest) || !/^[a-f0-9]{64}$/.test(outcomes[0]!.contextDigest ?? "")) fail("candidate_binding_invalid")
  const ordinal = await candidateOrdinal(client, owner, candidateId)
  const resumeEventId = await readRootBudgetWaitResumeEventId(client, owner, waitId)
  const started = await readRootBudgetWaitStepStartedCause(client, owner, { stepId: candidateId, ordinal, allowMissing: true })
  if (started && started.causationId !== resumeEventId) fail("candidate_started_cause_mismatch")
  const step = await readRootBudgetWakeCandidateProgress(client, owner, { waitId, stepStarted: started })
  if (step === "not_started") return { kind: "candidate_replay_required", waitId }
  return null
}

async function candidateOrdinal(client: Queryable, owner: TurnExecutionOwnerFence, stepId: string): Promise<number> {
  const rows = await client.query<Record<string, unknown>>(`SELECT "id", "taskId", "ordinal", "attempt" FROM "agent_steps"
    WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 FOR UPDATE`,
  [stepId, owner.sessionId, owner.turnId, owner.rootTaskId])
  const row = rows.rows[0], ordinal = Number(row?.ordinal)
  if (rows.rows.length !== 1 || row?.id !== stepId || row.taskId !== owner.rootTaskId || Number(row.attempt) !== 1
    || !Number.isSafeInteger(ordinal) || ordinal < 1) fail("candidate_identity_invalid")
  return ordinal
}

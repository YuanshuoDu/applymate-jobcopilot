import type { PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"

/** Identity only; possession of these values is not authority to execute or send. */
export type CompletedFillLedgerIdentity = Readonly<{
  scope: Readonly<ApplicationSubmissionStartScope>
  ledgerId: string
  sourceTurnId: string
  artifactHash: string
  generation: number
  dispatchKey: string
  queueLeaseHash: string
}>

type Client = Pick<PoolClient, "query">
const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256
  && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
const validHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

function valid(input: CompletedFillLedgerIdentity): boolean {
  try {
    const s = input.scope
    return !!s && s.turnId === s.fillTurnId && [s.userId, s.sessionId, s.turnId, s.fillTurnId, s.applicationTaskId,
      s.jobId, s.approvalId, s.workerTaskId, s.executionId, input.ledgerId, input.sourceTurnId, input.dispatchKey].every(validId)
      && validHash(s.constraintHash) && validHash(input.artifactHash) && validHash(input.queueLeaseHash)
      && Number.isSafeInteger(input.generation) && input.generation > 0 && input.generation <= 2_147_483_647
  } catch { return false }
}

function values(input: CompletedFillLedgerIdentity): readonly unknown[] {
  const s = input.scope
  return [input.ledgerId, input.generation, s.userId, s.sessionId, s.fillTurnId, input.sourceTurnId,
    s.applicationTaskId, s.jobId, s.approvalId, s.workerTaskId, s.executionId, s.constraintHash,
    input.artifactHash, input.dispatchKey, input.queueLeaseHash]
}

/**
 * Caller must hold the source and exact attempt fences in its existing transaction.
 * This operation neither commits nor grants a browser or request capability.
 */
export async function claimCompletedFillExecutionWithClient(client: Client, input: CompletedFillLedgerIdentity): Promise<boolean> {
  if (!valid(input)) return false
  const result = await client.query(`UPDATE public."submission_execution" AS execution
    SET "state" = 'claimed', "executionId" = $11, "queueLeaseHash" = $15,
      "claimedAt" = statement_timestamp() AT TIME ZONE 'UTC',
      "deadlineAt" = (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '60 minutes',
      "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    FROM public."submission_execution_outbox" AS dispatch
    WHERE execution."id" = $1 AND execution."version" = 1 AND execution."generation" = $2
      AND execution."userId" = $3 AND execution."sessionId" = $4 AND execution."fillTurnId" = $5
      AND execution."sourceTurnId" = $6 AND execution."applicationTaskId" = $7 AND execution."jobId" = $8
      AND execution."approvalId" = $9 AND execution."workerTaskId" = $10 AND execution."constraintHash" = $12
      AND execution."artifactHash" = $13 AND execution."state" = 'queued' AND execution."executionId" IS NULL
      AND dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      AND dispatch."dispatchKey" = $14 AND dispatch."queueJobId" = $10 AND dispatch."state" = 'published'
    RETURNING execution."id"`, [...values(input)])
  return result.rowCount === 1 && result.rows.length === 1
}

/** Caller must revalidate exact ownership and hold the original fences before recording uncertainty. */
export async function markCompletedFillExecutionUnknownWithClient(client: Client, input: CompletedFillLedgerIdentity): Promise<boolean> {
  if (!valid(input)) return false
  const result = await client.query(`UPDATE public."submission_execution" AS execution
    SET "state" = 'unknown', "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    FROM public."submission_execution_outbox" AS dispatch
    WHERE execution."id" = $1 AND execution."version" = 1 AND execution."generation" = $2
      AND execution."userId" = $3 AND execution."sessionId" = $4 AND execution."fillTurnId" = $5
      AND execution."sourceTurnId" = $6 AND execution."applicationTaskId" = $7 AND execution."jobId" = $8
      AND execution."approvalId" = $9 AND execution."workerTaskId" = $10 AND execution."executionId" = $11
      AND execution."constraintHash" = $12 AND execution."artifactHash" = $13 AND execution."queueLeaseHash" = $15
      AND execution."state" IN ('claimed', 'armed', 'granted')
      AND dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      AND dispatch."dispatchKey" = $14 AND dispatch."queueJobId" = $10 AND dispatch."state" = 'published'
    RETURNING execution."id"`, [...values(input)])
  return result.rowCount === 1 && result.rows.length === 1
}

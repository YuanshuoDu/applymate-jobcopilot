import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import type { ApplicationSubmitIdentity } from "./application-submit-fence.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import type { CompletedFillDispatchIdentity, CompletedFillLedgerIdentity } from "../db/application-completed-fill-execution-ledger.js"

const VERSION = "agent-harness.completed-fill-dispatch.v1"
export const COMPLETED_FILL_DISPATCH_QUEUE_NAME = "apply-completed-fill-v1"
type DispatchScope = ApplicationSubmitIdentity & Readonly<{ workerTaskId: string; sourceTurnId: string; artifactHash: string }>
export type CompletedFillDispatchKeys = Readonly<{ ledgerId: string; outboxId: string; dispatchKey: string; queueJobId: string;
  sourceOutboxId: string; sourceIdempotencyKey: string }>
export type CompletedFillQueueClaimIdentities = Readonly<{
  ledger: CompletedFillLedgerIdentity
  dispatch: CompletedFillDispatchIdentity
}>

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/.test(value)
}
function validHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }
function digest(value: readonly (string | number)[]): string { return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex") }

/** Identity construction only. It does not authenticate an intent or authorize queue delivery. */
export function completedFillDispatchKeys(scope: DispatchScope, generation: number): CompletedFillDispatchKeys | null {
  try {
    const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId, constraintHash, workerTaskId, sourceTurnId, artifactHash } = scope
    if (![userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId, workerTaskId, sourceTurnId].every(validId)
      || sourceTurnId === fillTurnId || !validHash(constraintHash) || !validHash(artifactHash)
      || !Number.isSafeInteger(generation) || generation < 1 || generation > 2_147_483_647) return null
    const originalJobId = `apply-submit-${digest([applicationTaskId, fillTurnId, approvalId])}`
    if (workerTaskId !== originalJobId) return null
    const sourceDigest = originalJobId.slice("apply-submit-".length)
    const key = digest([VERSION, userId, sessionId, fillTurnId, sourceTurnId, applicationTaskId, jobId, approvalId,
      constraintHash, artifactHash, workerTaskId, generation])
    return Object.freeze({ ledgerId: `completed-fill-execution-${key}`, outboxId: `completed-fill-outbox-${key}`,
      dispatchKey: `completed-fill:v1:${key}`, queueJobId: originalJobId,
      sourceOutboxId: `application-submit-outbox-${sourceDigest}`, sourceIdempotencyKey: `application-submit:${sourceDigest}` })
  } catch { return null }
}

/** Hashes the live BullMQ lock token; the token itself never enters the database. */
export function completedFillQueueClaimIdentities(
  scope: Readonly<ApplicationSubmissionStartScope>, sourceTurnId: string, artifactHash: string, token: unknown,
): CompletedFillQueueClaimIdentities | null {
  if (!validId(token) || token === "0") return null
  const bound = Object.freeze({ ...scope })
  const keys = completedFillDispatchKeys({ ...bound, sourceTurnId, artifactHash }, 1)
  if (!keys) return null
  const queueLeaseHash = createHash("sha256").update(`completed-fill-queue-lease:v1\0${token}`, "utf8").digest("hex")
  const dispatchScope = Object.freeze({ userId: bound.userId, sessionId: bound.sessionId, turnId: bound.turnId,
    fillTurnId: bound.fillTurnId, applicationTaskId: bound.applicationTaskId, jobId: bound.jobId,
    approvalId: bound.approvalId, constraintHash: bound.constraintHash, workerTaskId: bound.workerTaskId })
  return Object.freeze({
    ledger: Object.freeze({ scope: bound, ledgerId: keys.ledgerId, sourceTurnId, artifactHash, generation: 1,
      dispatchKey: keys.dispatchKey, queueLeaseHash }),
    dispatch: Object.freeze({ scope: dispatchScope, ...keys, sourceTurnId, artifactHash, generation: 1 }),
  })
}

/** Caller holds the exact source/attempt fences and verified the current reviewed materials. */
export async function stageCompletedFillDispatchWithClient(
  client: Pick<PoolClient, "query">, scope: DispatchScope, generation: number,
): Promise<CompletedFillDispatchKeys | null> {
  let bound: DispatchScope
  try {
    bound = Object.freeze({ userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
      sourceTurnId: scope.sourceTurnId, applicationTaskId: scope.applicationTaskId, jobId: scope.jobId,
      approvalId: scope.approvalId, workerTaskId: scope.workerTaskId, constraintHash: scope.constraintHash, artifactHash: scope.artifactHash })
  } catch { return null }
  const keys = completedFillDispatchKeys(bound, generation)
  if (!keys) return null
  const result = await client.query<{ applied: boolean }>(`SELECT public.completed_fill_execution_stage_v1(
    $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text,
    $8::text, $9::text, $10::text, $11::text, $12::text, $13::text, $14::text) AS applied`,
  [keys.ledgerId, generation, bound.userId, bound.sessionId, bound.fillTurnId, bound.sourceTurnId,
    bound.applicationTaskId, bound.jobId, bound.approvalId, bound.workerTaskId, bound.constraintHash,
    bound.artifactHash, keys.outboxId, keys.dispatchKey])
  return result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.applied === true ? keys : null
}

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

export function matchesCompletedFillLedgerScope(
  input: CompletedFillLedgerIdentity, scope: Readonly<ApplicationSubmissionStartScope>, sourceTurnId: string, artifactHash: string,
): boolean {
  try {
    const keys: readonly (keyof ApplicationSubmissionStartScope)[] = ["userId", "sessionId", "turnId", "fillTurnId", "applicationTaskId",
      "jobId", "approvalId", "constraintHash", "workerTaskId", "executionId"]
    return valid(input) && keys.every(key => input.scope[key] === scope[key])
      && input.sourceTurnId === sourceTurnId && input.artifactHash === artifactHash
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
  const result = await client.query<{ applied: boolean }>(`SELECT public.completed_fill_execution_claim_v1(
    $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
    $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text) AS applied`, [...values(input)])
  return result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.applied === true
}

/** Caller must revalidate exact ownership and hold the original fences before recording uncertainty. */
export async function markCompletedFillExecutionUnknownWithClient(client: Client, input: CompletedFillLedgerIdentity): Promise<boolean> {
  if (!valid(input)) return false
  const result = await client.query<{ applied: boolean }>(`SELECT public.completed_fill_execution_unknown_v1(
    $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
    $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text) AS applied`, [...values(input)])
  return result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.applied === true
}

/** Caller must verify the exact Stop-before-grant proof and close the attempt in this transaction first. */
export async function markCompletedFillExecutionStoppedWithClient(
  client: Client, input: CompletedFillLedgerIdentity, attemptId: string,
): Promise<boolean> {
  if (!valid(input) || !validId(attemptId)) return false
  const result = await client.query<{ applied: boolean }>(`SELECT public.completed_fill_execution_stop_v1(
    $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
    $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::text) AS applied`,
  [...values(input), attemptId])
  return result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.applied === true
}

/** Caller must write the exact Stop protocol stage under the same fences and transaction. */
export async function transitionCompletedFillExecutionWithClient(
  client: Client, input: CompletedFillLedgerIdentity, attemptId: string, transition: "armed" | "granted",
): Promise<boolean> {
  if (!valid(input) || !validId(attemptId) || (transition !== "armed" && transition !== "granted")) return false
  const result = await client.query<{ applied: boolean }>(`SELECT public.completed_fill_execution_transition_v1(
    $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
    $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::text, $17::text) AS applied`,
  [...values(input), attemptId, transition])
  return result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.applied === true
}

/** Read only; the owning transaction must also revalidate the canonical grant fence. */
export async function isCompletedFillExecutionGrantedWithClient(
  client: Client, input: CompletedFillLedgerIdentity, attemptId: string,
): Promise<boolean> {
  if (!valid(input) || !validId(attemptId)) return false
  const result = await client.query<{ applied: boolean }>(`SELECT public.completed_fill_execution_granted_v1(
    $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
    $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::text) AS applied`,
  [...values(input), attemptId])
  return result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.applied === true
}

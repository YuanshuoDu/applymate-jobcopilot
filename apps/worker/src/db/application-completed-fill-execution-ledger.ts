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
export type CompletedFillRecoveryLookup = Readonly<{
  scope: Readonly<Omit<ApplicationSubmissionStartScope, "executionId">>
  ledgerId: string; sourceTurnId: string; artifactHash: string; generation: number; dispatchKey: string
}>
export type CompletedFillRecoveryRead = Readonly<{
  state: "claimed" | "armed" | "granted" | "unknown"
  identity: CompletedFillLedgerIdentity
  attemptId: string | null
  claimedAtMs: number
  deadlineAtMs: number
}>
export type CompletedFillDispatchIdentity = Readonly<{
  scope: Readonly<Omit<ApplicationSubmissionStartScope, "executionId">>
  ledgerId: string; outboxId: string; sourceTurnId: string; artifactHash: string; generation: number
  dispatchKey: string; queueJobId: string; sourceOutboxId: string; sourceIdempotencyKey: string
}>
export type CompletedFillDispatchState = Readonly<{
  executionState: "queued" | "claimed" | "armed" | "granted" | "stopped" | "unknown"
  dispatchState: "pending" | "published" | "closed"
  sourcePublished: boolean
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

function dispatchValues(input: CompletedFillDispatchIdentity): readonly unknown[] {
  const s = input.scope
  return [input.ledgerId, input.generation, s.userId, s.sessionId, s.fillTurnId, input.sourceTurnId,
    s.applicationTaskId, s.jobId, s.approvalId, s.workerTaskId, s.constraintHash, input.artifactHash,
    input.outboxId, input.dispatchKey, input.sourceOutboxId, input.sourceIdempotencyKey]
}

function validDispatch(input: CompletedFillDispatchIdentity): boolean {
  try {
    const s = input.scope, suffix = s.workerTaskId.slice("apply-submit-".length)
    return !!s && s.turnId === s.fillTurnId && [s.userId, s.sessionId, s.turnId, s.fillTurnId, s.applicationTaskId,
      s.jobId, s.approvalId, s.workerTaskId, input.ledgerId, input.outboxId, input.sourceTurnId, input.dispatchKey,
      input.queueJobId, input.sourceOutboxId, input.sourceIdempotencyKey].every(validId)
      && s.workerTaskId.startsWith("apply-submit-") && /^[a-f0-9]{64}$/.test(suffix)
      && input.sourceTurnId !== s.fillTurnId
      && input.queueJobId === s.workerTaskId && input.sourceOutboxId === `application-submit-outbox-${suffix}`
      && input.sourceIdempotencyKey === `application-submit:${suffix}`
      && validHash(s.constraintHash) && validHash(input.artifactHash)
      && Number.isSafeInteger(input.generation) && input.generation > 0 && input.generation <= 2_147_483_647
  } catch { return false }
}

/** Reads only the exact queued-generation and original-source acknowledgement state. */
export async function readCompletedFillDispatchStateWithClient(
  client: Client, input: CompletedFillDispatchIdentity,
): Promise<CompletedFillDispatchState | null> {
  if (!validDispatch(input)) return null
  const result = await client.query<Record<string, unknown>>(`SELECT "executionState", "dispatchState", "sourcePublished"
    FROM public.completed_fill_execution_dispatch_state_v1(
      $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
      $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::text)`, [...dispatchValues(input)])
  const row = result.rows[0]
  if (result.rowCount !== 1 || result.rows.length !== 1 || !row
    || Object.keys(row).sort().join(",") !== "dispatchState,executionState,sourcePublished"
    || !["queued", "claimed", "armed", "granted", "stopped", "unknown"].includes(String(row.executionState))
    || !["pending", "published", "closed"].includes(String(row.dispatchState)) || typeof row.sourcePublished !== "boolean") return null
  if ((row.dispatchState === "pending" && row.sourcePublished) || (row.dispatchState === "published" && !row.sourcePublished)) return null
  return Object.freeze({ executionState: row.executionState as CompletedFillDispatchState["executionState"],
    dispatchState: row.dispatchState as CompletedFillDispatchState["dispatchState"], sourcePublished: row.sourcePublished })
}

/** Atomically acknowledges the exact source outbox and typed dispatch after Queue identity was verified. */
export async function publishCompletedFillDispatchWithClient(
  client: Client, input: CompletedFillDispatchIdentity,
): Promise<boolean> {
  if (!validDispatch(input)) return false
  const result = await client.query<{ applied: boolean }>(`SELECT public.completed_fill_execution_publish_v2(
    $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
    $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::text) AS applied`, [...dispatchValues(input)])
  const row = result.rows[0]
  return result.rowCount === 1 && result.rows.length === 1 && !!row
    && Object.keys(row).sort().join(",") === "applied" && row.applied === true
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
  client: Client, input: CompletedFillLedgerIdentity, attemptId: string, mode: "fresh" | "replay",
): Promise<boolean> {
  if (!valid(input) || !validId(attemptId) || (mode !== "fresh" && mode !== "replay")) return false
  const result = await client.query<{ applied: boolean }>(`SELECT public.completed_fill_execution_stop_v1(
    $1::text, $2::integer, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
    $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::text, $17::boolean) AS applied`,
  [...values(input), attemptId, mode === "replay"])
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

/** Observes a prior exact execution; it does not prove process exit or authorize recovery. */
export async function readCompletedFillExecutionForRecoveryWithClient(
  client: Client, lookup: CompletedFillRecoveryLookup,
): Promise<CompletedFillRecoveryRead | null> {
  let probe: CompletedFillLedgerIdentity
  try { probe = { ...lookup, scope: { ...lookup.scope, executionId: "validation" }, queueLeaseHash: "0".repeat(64) } }
  catch { return null }
  if (!valid(probe)) return null
  const p = values(probe)
  const result = await client.query<Record<string, unknown>>(`SELECT "state", "executionId", "attemptId", "queueLeaseHash", "claimedAt", "deadlineAt"
    FROM public.completed_fill_execution_recovery_v1($1::text, $2::integer, $3::text, $4::text, $5::text, $6::text,
      $7::text, $8::text, $9::text, $10::text, $11::text, $12::text, $13::text)`,
  [p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9], p[11], p[12], p[13]])
  const row = result.rows[0]
  if (result.rowCount !== 1 || result.rows.length !== 1 || !row
    || Object.keys(row).sort().join(",") !== "attemptId,claimedAt,deadlineAt,executionId,queueLeaseHash,state"
    || typeof row.state !== "string" || !["claimed", "armed", "granted", "unknown"].includes(row.state) || !validId(row.executionId)
    || !(row.attemptId === null || validId(row.attemptId)) || !validHash(row.queueLeaseHash)
    || !(row.claimedAt instanceof Date) || !(row.deadlineAt instanceof Date)) return null
  const claimedAtMs = row.claimedAt.getTime(), deadlineAtMs = row.deadlineAt.getTime()
  if (!Number.isFinite(claimedAtMs) || !Number.isFinite(deadlineAtMs) || deadlineAtMs <= claimedAtMs
    || deadlineAtMs - claimedAtMs > 3_600_000 || ((row.state === "armed" || row.state === "granted") && row.attemptId === null)) return null
  return Object.freeze({ state: row.state as CompletedFillRecoveryRead["state"], attemptId: row.attemptId as string | null,
    identity: Object.freeze({ ...probe, scope: Object.freeze({ ...probe.scope, executionId: row.executionId }), queueLeaseHash: row.queueLeaseHash }),
    claimedAtMs, deadlineAtMs })
}

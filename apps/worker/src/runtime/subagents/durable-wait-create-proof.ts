import { createHmac, randomUUID } from "node:crypto"

import type { DurableWaitInvocation } from "../tools/coordination-types.js"
import type { TurnLease } from "../turns/lease.js"

export const DURABLE_WAIT_CREATE_PROOF_TTL_MS = 20_000
export const DURABLE_WAIT_CREATE_PURPOSE = "applymate.agent_wait_conditions.create.v1"
export const DURABLE_WAIT_CREATE_KEY_ID = "durable-wait-create-v1"
const SCHEMA = "agent-harness.v2.durable-wait-create-proof.v1"
const DOMAIN = "applymate:agent_wait_conditions:create:v1\0"

export type DurableWaitCreateProofContext = Readonly<{
  databaseName: string
  backendPid: number
  transactionId: string
  now: Date
}>
export type DurableWaitCreateGate = Readonly<{ gateTaskId: string; requestAttemptCount: number }>
export type DurableWaitCreateSignedProof = Readonly<{ body: string; signature: string; nonce: string }>
type WaitRequest = Pick<DurableWaitInvocation, "userId" | "sessionId" | "turnId" | "stepId" | "taskId" | "rootTaskId" | "targetTaskIds" | "mode" | "timeoutMs" | "idempotencyKey">

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}
function leaseDate(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new TypeError("durable_wait_create_proof_invalid")
  return value.toISOString()
}
function validate(input: WaitRequest, lease: TurnLease, key: Uint8Array, context: DurableWaitCreateProofContext, gate?: DurableWaitCreateGate): void {
  if (!(key instanceof Uint8Array) || key.byteLength < 32 || !validId(context.databaseName)
    || !Number.isSafeInteger(context.backendPid) || context.backendPid < 1 || !/^\d{1,20}$/.test(context.transactionId)
    || !(context.now instanceof Date) || !Number.isFinite(context.now.getTime())) throw new TypeError("durable_wait_create_proof_invalid")
  const parentTaskId = input.taskId ?? input.rootTaskId
  const rootTaskId = input.rootTaskId ?? parentTaskId
  const ids = [input.userId, input.sessionId, input.turnId, input.stepId, input.idempotencyKey, parentTaskId, rootTaskId, lease.ownerId]
  if (!ids.every(validId) || input.userId !== lease.userId || input.sessionId !== lease.sessionId || input.turnId !== lease.turnId
    || !Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1 || !Array.isArray(input.targetTaskIds)
    || input.targetTaskIds.length < 1 || input.targetTaskIds.length > 8 || !input.targetTaskIds.every(validId)
    || new Set(input.targetTaskIds).size !== input.targetTaskIds.length || !["all", "any"].includes(input.mode)
    || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 86_400_000
    || input.targetTaskIds.includes(parentTaskId as string) || gate && (!validId(gate.gateTaskId)
      || gate.requestAttemptCount < 0 || !Number.isSafeInteger(gate.requestAttemptCount))) {
    throw new TypeError("durable_wait_create_proof_invalid")
  }
  leaseDate(lease.leaseStartedAt)
  leaseDate(lease.leaseExpiresAt)
}

/** Signs only a server-held lease and validated Wait request for one short database transaction. */
export function signDurableWaitCreateProof(input: {
  readonly request: WaitRequest
  readonly lease: TurnLease
  readonly key: Uint8Array
  readonly context: DurableWaitCreateProofContext
  readonly gate?: DurableWaitCreateGate
}): DurableWaitCreateSignedProof {
  const { request, lease, key, context, gate } = input
  validate(request, lease, key, context, gate)
  const parentTaskId = request.taskId ?? request.rootTaskId!
  const rootTaskId = request.rootTaskId ?? parentTaskId
  const issuedAt = context.now.toISOString()
  const nonce = randomUUID()
  const proof = {
    schemaVersion: SCHEMA,
    purpose: DURABLE_WAIT_CREATE_PURPOSE,
    keyId: DURABLE_WAIT_CREATE_KEY_ID,
    nonce,
    databaseName: context.databaseName,
    backendPid: context.backendPid,
    transactionId: context.transactionId,
    issuedAt,
    expiresAt: new Date(context.now.getTime() + DURABLE_WAIT_CREATE_PROOF_TTL_MS).toISOString(),
    lease: {
      userId: lease.userId,
      sessionId: lease.sessionId,
      turnId: lease.turnId,
      ownerId: lease.ownerId,
      leaseVersion: lease.leaseVersion,
      leaseStartedAt: leaseDate(lease.leaseStartedAt),
      leaseExpiresAt: leaseDate(lease.leaseExpiresAt),
    },
    request: {
      userId: request.userId,
      sessionId: request.sessionId,
      turnId: request.turnId,
      rootTaskId,
      parentTaskId,
      stepId: request.stepId,
      targetTaskIds: [...request.targetTaskIds].sort(),
      mode: request.mode,
      timeoutMs: request.timeoutMs,
      idempotencyKey: request.idempotencyKey,
      gate: gate ? { gateTaskId: gate.gateTaskId, requestAttemptCount: gate.requestAttemptCount } : null,
    },
  }
  const body = JSON.stringify(proof)
  const signature = createHmac("sha256", key).update(DOMAIN, "utf8").update(body, "utf8").digest("hex")
  return { body, signature, nonce }
}

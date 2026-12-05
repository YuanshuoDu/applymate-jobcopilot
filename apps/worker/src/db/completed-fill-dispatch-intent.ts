import { createHash } from "node:crypto"
import { matchesApplyTaskSubmitPayload, type ApplyTaskSubmitIdentity } from "@jobcopilot/shared"
import type { SubmitOutboxIntent } from "../queue/application-submit-outbox-terminal-recovery.js"

export const COMPLETED_FILL_DISPATCH_TOPIC = "application.completed-fill.dispatch.v1"
export const LEGACY_SUBMIT_DISPATCH_TOPIC = "application.submit.dispatch"
export type CompletedFillDispatchTarget = SubmitOutboxIntent & Readonly<{
  /** Private process metadata from the dedicated reader; never from Bull job data. */
  dispatchTopic?: typeof COMPLETED_FILL_DISPATCH_TOPIC
}>

const OUTER_KEYS = "applicationTaskId,constraintHash,fillTurnId,jobId,receiptId,sessionId,submitPayload,userId,workerTaskId"
const SUBMIT_KEYS = "applicationTaskId,applyUrl,constraintHash,fillTurnId,jobId,operation,personaId,receiptId,resumePath,sessionId,userId"

export function completedFillDispatchTopic(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const descriptor = Object.getOwnPropertyDescriptor(value, "dispatchTopic")
    if (!descriptor) return "dispatchTopic" in value ? null : LEGACY_SUBMIT_DISPATCH_TOPIC
    if (!("value" in descriptor)) return null
    return descriptor.value === COMPLETED_FILL_DISPATCH_TOPIC ? COMPLETED_FILL_DISPATCH_TOPIC : null
  } catch { return null }
}

export function matchesCompletedFillPrivateSubmitPayload(
  value: unknown, identity: ApplyTaskSubmitIdentity, currentJobUrl: unknown,
): boolean {
  const submit = record(value)
  return !!submit && validUrl(currentJobUrl) && exactKeys(submit, SUBMIT_KEYS)
    && submit.applyUrl === currentJobUrl && submit.personaId === "server-side" && submit.resumePath === ""
    && submit.operation === "submit" && matchesApplyTaskSubmitPayload(submit, identity)
}

/** Prove the exact closed private intent against the locked, current owner Job URL. */
export function matchesCompletedFillPrivateOutbox(
  value: unknown, identity: ApplyTaskSubmitIdentity & Readonly<{ workerTaskId: string }>, currentJobUrl: unknown,
): boolean {
  try {
    const row = record(value), outer = record(row?.payload), submit = record(outer?.submitPayload)
    const digest = createHash("sha256").update(JSON.stringify([
      identity.applicationTaskId, identity.fillTurnId, identity.receiptId,
    ])).digest("hex")
    const workerTaskId = `apply-submit-${digest}`
    const submitIdentity = {
      applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
      sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, receiptId: identity.receiptId,
      constraintHash: identity.constraintHash,
    }
    if (!row || !outer || !submit || !validUrl(currentJobUrl) || identity.workerTaskId !== workerTaskId
      || row.id !== `application-submit-outbox-${digest}` || row.topic !== COMPLETED_FILL_DISPATCH_TOPIC
      || row.aggregateId !== identity.sessionId || row.idempotencyKey !== `application-submit:${digest}`
      || !exactKeys(row, "aggregateId,id,idempotencyKey,payload,topic") || !exactKeys(outer, OUTER_KEYS)
      || !exactKeys(submit, SUBMIT_KEYS)) return false
    if (outer.applicationTaskId !== identity.applicationTaskId || outer.userId !== identity.userId || outer.jobId !== identity.jobId
      || outer.sessionId !== identity.sessionId || outer.fillTurnId !== identity.fillTurnId || outer.receiptId !== identity.receiptId
      || outer.constraintHash !== identity.constraintHash || outer.workerTaskId !== workerTaskId) return false
    return matchesCompletedFillPrivateSubmitPayload(submit, submitIdentity, currentJobUrl)
  } catch { return false }
}

function exactKeys(value: Record<string, unknown>, expected: string): boolean {
  return Object.keys(value).sort().join(",") === expected
}

function validUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value || value !== value.trim()) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === "https:" && !parsed.username && !parsed.password
  } catch { return false }
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try { return Object.getPrototypeOf(value) === Object.prototype ? value as Record<string, unknown> : null } catch { return null }
}

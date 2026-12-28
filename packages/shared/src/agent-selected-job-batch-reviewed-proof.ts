import { SELECTED_JOB_BATCH_SLOT_IDS, type SelectedJobBatchSlotId } from "@jobcopilot/agent-protocol"

import { hashContent } from "./canonical-json.js"

export const SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA = "agent-harness.v2.selected-job-batch-reviewed-proof.v1" as const

export type SelectedJobBatchReviewedProof = Readonly<{
  schemaVersion: typeof SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA
  userId: string
  sessionId: string
  sourceTurnId: string
  rootTaskId: string
  graphItemId: string
  graphRevision: number
  slotId: SelectedJobBatchSlotId
  jobId: string
  writerTaskId: string
  reviewerTaskId: string
  reviewerToolCallId: string
  reviewHash: string
  artifactId: string
  version: number
  contentHash: string
  sourceDigest: string
}>

const PROOF_KEYS = [
  "schemaVersion", "userId", "sessionId", "sourceTurnId", "rootTaskId", "graphItemId", "graphRevision", "slotId",
  "jobId", "writerTaskId", "reviewerTaskId", "reviewerToolCallId", "reviewHash", "artifactId", "version", "contentHash", "sourceDigest",
] as const
const ID = /^[^\s\u0000-\u001f\u007f]{1,256}$/
const SHA256 = /^sha256:[a-f0-9]{64}$/

/** Returns a detached, exact batch-slot proof without material or action authority. */
export function parseSelectedJobBatchReviewedProof(value: unknown): SelectedJobBatchReviewedProof | null {
  const row = snapshotRecord(value)
  if (!row || row.schemaVersion !== SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA
    || !isId(row.userId) || !isId(row.sessionId) || !isId(row.sourceTurnId) || !isId(row.rootTaskId)
    || !isId(row.graphItemId) || !isPositiveSafeInteger(row.graphRevision) || !isSlotId(row.slotId)
    || !isId(row.jobId) || !isId(row.writerTaskId) || !isId(row.reviewerTaskId) || row.writerTaskId === row.reviewerTaskId
    || !isId(row.reviewerToolCallId) || !isDigest(row.reviewHash) || !isId(row.artifactId)
    || !isPositiveSafeInteger(row.version) || !isDigest(row.contentHash) || !isDigest(row.sourceDigest)) return null
  return {
    schemaVersion: SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA,
    userId: row.userId, sessionId: row.sessionId, sourceTurnId: row.sourceTurnId, rootTaskId: row.rootTaskId,
    graphItemId: row.graphItemId, graphRevision: row.graphRevision, slotId: row.slotId, jobId: row.jobId,
    writerTaskId: row.writerTaskId, reviewerTaskId: row.reviewerTaskId, reviewerToolCallId: row.reviewerToolCallId,
    reviewHash: row.reviewHash, artifactId: row.artifactId, version: row.version,
    contentHash: row.contentHash, sourceDigest: row.sourceDigest,
  }
}

/** Hashes only the canonical serialization of a validated closed proof. */
export function hashSelectedJobBatchReviewedProof(value: unknown): string | null {
  const proof = parseSelectedJobBatchReviewedProof(value)
  if (!proof) return null
  try { return hashContent(proof) } catch { return null }
}

function snapshotRecord(value: unknown): Record<string, unknown> | null {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || keys.length !== PROOF_KEYS.length) return null
    const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) {
      if (typeof key !== "string" || !PROOF_KEYS.includes(key as typeof PROOF_KEYS[number])) return null
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null
      snapshot[key] = descriptor.value
    }
    return snapshot
  } catch { return null }
}

function isId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value)
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function isSlotId(value: unknown): value is SelectedJobBatchSlotId {
  return typeof value === "string" && SELECTED_JOB_BATCH_SLOT_IDS.some(slotId => slotId === value)
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value)
}

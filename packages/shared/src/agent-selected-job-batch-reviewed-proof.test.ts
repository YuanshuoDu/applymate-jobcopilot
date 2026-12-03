import { describe, expect, it } from "vitest"

import { hashContent } from "./canonical-json.js"
import {
  hashSelectedJobBatchReviewedProof,
  parseSelectedJobBatchReviewedProof,
  SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA,
  type SelectedJobBatchReviewedProof,
} from "./agent-selected-job-batch-reviewed-proof.js"

const proof: SelectedJobBatchReviewedProof = {
  schemaVersion: SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA,
  userId: "user-a", sessionId: "session-a", sourceTurnId: "turn-a", rootTaskId: "root-a", graphItemId: "graph-a",
  graphRevision: 7, slotId: "slot-2", jobId: "job-a", writerTaskId: "writer-a", reviewerTaskId: "reviewer-a",
  reviewerToolCallId: "tool-call-a", reviewHash: `sha256:${"a".repeat(64)}`, artifactId: "artifact-a", version: 3,
  contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}`,
}

describe("selected-job batch reviewed proof", () => {
  it("parses a detached closed proof and hashes it canonically regardless of property order", () => {
    const parsed = parseSelectedJobBatchReviewedProof(proof)
    const reversed = Object.fromEntries(Object.entries(proof).reverse())
    expect(parsed).toEqual(proof)
    expect(parsed).not.toBe(proof)
    expect(hashSelectedJobBatchReviewedProof(proof)).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(hashSelectedJobBatchReviewedProof(reversed)).toBe(hashSelectedJobBatchReviewedProof(proof))
    expect(hashSelectedJobBatchReviewedProof(proof)).toBe(hashContent(parsed))
  })

  it("hashes every mutable proof field and accepts equal cross-domain IDs", () => {
    const baseHash = hashSelectedJobBatchReviewedProof(proof)
    const variants: SelectedJobBatchReviewedProof[] = [
      { ...proof, userId: "user-b" }, { ...proof, sessionId: "session-b" }, { ...proof, sourceTurnId: "turn-b" },
      { ...proof, rootTaskId: "root-b" }, { ...proof, graphItemId: "graph-b" }, { ...proof, graphRevision: 8 },
      { ...proof, slotId: "slot-3" }, { ...proof, jobId: "job-b" }, { ...proof, writerTaskId: "writer-b" },
      { ...proof, reviewerTaskId: "reviewer-b" }, { ...proof, reviewerToolCallId: "tool-call-b" },
      { ...proof, reviewHash: `sha256:${"d".repeat(64)}` }, { ...proof, artifactId: "artifact-b" },
      { ...proof, version: 4 }, { ...proof, contentHash: `sha256:${"e".repeat(64)}` },
      { ...proof, sourceDigest: `sha256:${"f".repeat(64)}` },
    ]
    for (const variant of variants) expect(hashSelectedJobBatchReviewedProof(variant)).not.toBe(baseHash)

    const sharedIdentity = "same-domain-value"
    expect(parseSelectedJobBatchReviewedProof({ ...proof, userId: sharedIdentity, sessionId: sharedIdentity,
      sourceTurnId: sharedIdentity, rootTaskId: sharedIdentity, graphItemId: sharedIdentity, jobId: sharedIdentity })).not.toBeNull()
  })

  it("rejects unknown capability or material fields, unusual prototypes and accessors without reading them", () => {
    let getterRead = false
    const accessor = { ...proof, get version() { getterRead = true; return proof.version } }
    const symbol = { ...proof, [Symbol("extension")]: true }
    const nonEnumerable = { ...proof }
    Object.defineProperty(nonEnumerable, "jobId", { value: proof.jobId, enumerable: false })
    const malformed = [
      null, undefined, [], "proof", { ...proof, material: "private body" }, { ...proof, approvalId: "approval-a" },
      { ...proof, clientMessageId: "client-key" }, { ...proof, extra: true }, accessor, symbol,
      nonEnumerable, Object.assign(Object.create({ inherited: true }), proof),
      new Proxy(proof, { ownKeys() { throw new Error("hostile proxy") } }),
    ]
    expect(parseSelectedJobBatchReviewedProof(Object.assign(Object.create(null), proof))).toEqual(proof)
    for (const value of malformed) {
      expect(parseSelectedJobBatchReviewedProof(value)).toBeNull()
      expect(hashSelectedJobBatchReviewedProof(value)).toBeNull()
    }
    expect(getterRead).toBe(false)
  })

  it("rejects unsupported schemas, slots, identity shape, writer/reviewer aliasing and digest formats", () => {
    const invalid = [
      { schemaVersion: "agent-harness.v2.selected-job-batch-reviewed-proof.v2" },
      { slotId: "slot-5" }, { slotId: "slot-1 " }, { userId: "" }, { userId: " leading" },
      { sessionId: "x".repeat(257) }, { graphItemId: "control\u0000id" },
      { writerTaskId: proof.reviewerTaskId }, { graphRevision: 0 }, { graphRevision: -1 }, { graphRevision: 1.5 },
      { graphRevision: Number.MAX_SAFE_INTEGER + 1 }, { version: 0 }, { version: -1 }, { version: 1.5 },
      { version: Number.MAX_SAFE_INTEGER + 1 }, { reviewHash: `sha256:${"A".repeat(64)}` },
      { contentHash: `sha256:${"a".repeat(63)}` }, { sourceDigest: "sha256:bad" },
    ]
    for (const change of invalid) {
      const candidate = { ...proof, ...change }
      expect(parseSelectedJobBatchReviewedProof(candidate)).toBeNull()
      expect(hashSelectedJobBatchReviewedProof(candidate)).toBeNull()
    }
  })
})

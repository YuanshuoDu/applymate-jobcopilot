import type { Prisma } from "@prisma/client"
import { describe, expect, it, vi } from "vitest"

import { currentReviewedSource } from "./reviewed-submit-material-source"

describe("reviewed submit source", () => {
  it("requires the exact owned completed source before reading drafts", async () => {
    const tx = { agentTurn: { findFirst: vi.fn(async () => null) }, agentArtifactVersion: { findFirst: vi.fn() } }
    const proof = { sourceTurnId: "original_turn", rootTaskId: "source_root", jobId: "job_1", version: 1, artifactId: "draft_1",
      graphRevision: 4, contentHash: "unchanged", sourceDigest: "unchanged", writerTaskId: "writer_1",
      reviewerTaskId: "reviewer_1", reviewerToolCallId: "call_1", reviewHash: "unchanged" }
    await expect(currentReviewedSource(tx as unknown as Prisma.TransactionClient, "owner_1", "session_1", proof)).resolves.toBe(false)
    expect(tx.agentTurn.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: proof.sourceTurnId, rootTaskId: proof.rootTaskId, userId: "owner_1", sessionId: "session_1",
      source: "user", executionMode: "canonical_task_graph", status: "completed",
    } }))
    expect(tx.agentArtifactVersion.findFirst).not.toHaveBeenCalled()
  })
})

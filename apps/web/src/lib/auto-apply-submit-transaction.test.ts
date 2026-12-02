import type { Prisma } from "@prisma/client"
import { describe, expect, it, vi } from "vitest"

import { createSubmitIntent } from "./apply-queue-client"
import { writeAuthorizedSubmitIntent } from "./auto-apply-submit-transaction"

describe("shared approved submit intent write", () => {
  it("rejects a fabricated material result before any write", async () => {
    const tx = { applicationTask: { updateMany: vi.fn() } }
    const constraintHash = "a".repeat(64), applyUrl = "https://jobs.lever.co/synthetic/role"
    const intent = createSubmitIntent({ applicationTaskId: "task_1", userId: "owner_1", sessionId: "session_1", jobId: "job_1",
      fillTurnId: "turn_1", receiptId: "receipt_1", operation: "submit", constraintHash, applyUrl, resumePath: "", personaId: "server-side" })
    await expect(writeAuthorizedSubmitIntent(tx as unknown as Prisma.TransactionClient, {
      intent, expectedJobUrl: applyUrl,
      proof: { mode: "reviewed", scopeHash: constraintHash, resourceHash: constraintHash, materialHash: constraintHash, answersHash: constraintHash },
      current: { status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null,
        resumeId: "resume_1", coverLetterId: null, confirmedAnswers: null, question: null },
    })).rejects.toMatchObject({ reason: "conflict" })
    expect(tx.applicationTask.updateMany).not.toHaveBeenCalled()
  })
})

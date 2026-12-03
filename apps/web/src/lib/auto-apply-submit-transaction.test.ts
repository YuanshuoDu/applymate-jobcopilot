import type { Prisma } from "@prisma/client"
import { APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, applicationFillTerminalOnlyReceiptIdentity } from "@jobcopilot/shared"
import { afterEach, describe, expect, it, vi } from "vitest"

import * as reviewedSubmitMaterial from "./agent/approval/reviewed-submit-material"
import { createSubmitIntent } from "./apply-queue-client"
import { OriginalFillCompletionAdmissionError, writeAuthorizedSubmitIntent } from "./auto-apply-submit-transaction"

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

describe("private Fill completion read fence for the existing authorized write", () => {
  const fillTurnId = "fill_turn_1", applicationTaskId = "app_1", jobId = "job_1", userId = "owner_1", sessionId = "session_1"
  const approvalId = `application-fill:${applicationTaskId}:${fillTurnId}`, constraintHash = "a".repeat(64)
  const payload = {
    schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, userId, sessionId, fillTurnId, rootTaskId: "root_1",
    applicationTaskId, jobId, approvalId, fillerTaskId: "filler_1", fillerAttemptCount: 1, priorLeaseVersion: 1, constraintHash,
    approvedTurnRevision: 7, decisionEventId: "decision", wakeEventId: "wake", wakeOutboxId: "wake-outbox", dispatchId: "dispatch",
    dispatchGeneration: 3,
  }
  const identity = applicationFillTerminalOnlyReceiptIdentity(payload)
  const acknowledged = { ...identity, payload, publishedAt: new Date("2026-11-22T10:00:00Z"), attemptCount: 1, lastError: null }

  function fixture(row: unknown, terminal: { id: string } | null = { id: fillTurnId }) {
    const expiresAt = Date.now() + 10_000
    const applyUrl = "https://jobs.lever.co/synthetic/role"
    const intent = createSubmitIntent({ applicationTaskId, userId, sessionId, jobId, fillTurnId, receiptId: approvalId,
      operation: "submit", constraintHash, applyUrl, resumePath: "", personaId: "server-side" })
    const proof = { mode: "reviewed" as const, scopeHash: constraintHash, resourceHash: constraintHash,
      materialHash: constraintHash, answersHash: constraintHash }
    const consumeProof = vi.spyOn(reviewedSubmitMaterial, "consumeNewSubmitMaterialProof").mockReturnValue(expiresAt)
    const beforeCompletedFillWrite = vi.fn()
    const tx = {
      agentTurn: { findFirst: vi.fn().mockResolvedValue(terminal) },
      applicationTask: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      job: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      applicationTaskEvent: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn() },
      agentOutbox: { findUnique: vi.fn(async ({ where }: { where: { idempotencyKey: string } }) =>
        where.idempotencyKey === identity.idempotencyKey ? row : null), create: vi.fn() },
      activity: { create: vi.fn() },
    }
    return { tx, intent, proof, consumeProof, beforeCompletedFillWrite, run: () => writeAuthorizedSubmitIntent(tx as unknown as Prisma.TransactionClient, {
      intent, proof, expectedJobUrl: applyUrl, beforeCompletedFillWrite,
      current: { status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null,
        resumeId: "resume_1", coverLetterId: null, confirmedAnswers: null, question: null },
    }) }
  }

  afterEach(() => vi.restoreAllMocks())

  it("keeps the existing writer when there is no private receipt", async () => {
    const test = fixture(null)
    await expect(test.run()).resolves.toBe(test.intent.payload.workerTaskId)
    expect(test.tx.agentTurn.findFirst).not.toHaveBeenCalled()
    expect(test.beforeCompletedFillWrite).not.toHaveBeenCalled()
    expect(test.consumeProof).toHaveBeenCalledWith(test.tx, test.proof, test.intent.payload)
    expect(test.tx.agentOutbox.create).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: "live", row: { ...acknowledged, publishedAt: null, attemptCount: 0 } },
    { label: "foreign", row: { ...acknowledged, payload: { ...payload, userId: "other-owner" } } },
    { label: "changed material", row: { ...acknowledged, payload: { ...payload, constraintHash: "b".repeat(64) } } },
    { label: "failed", row: { ...acknowledged, lastError: "processing_error" } },
    { label: "ambiguous", row: { ...acknowledged, attemptCount: 2 } },
  ])("declines without an intent or task write with $label private evidence", async ({ row }) => {
    const test = fixture(row)
    await expect(test.run()).rejects.toBeInstanceOf(OriginalFillCompletionAdmissionError)
    expect(test.tx.agentTurn.findFirst).not.toHaveBeenCalled()
    expect(test.tx.applicationTask.updateMany).not.toHaveBeenCalled()
    expect(test.beforeCompletedFillWrite).not.toHaveBeenCalled()
    expect(test.tx.agentOutbox.create).not.toHaveBeenCalled()
  })

  it("allows only the same authorized writer after a terminal ACK and exact completed Turn readback", async () => {
    const stale = fixture(acknowledged, null)
    await expect(stale.run()).rejects.toMatchObject({ reason: "conflict" })
    expect(stale.tx.agentOutbox.create).not.toHaveBeenCalled()

    const test = fixture(acknowledged)
    await expect(test.run()).resolves.toBe(test.intent.payload.workerTaskId)
    expect(test.tx.agentTurn.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: fillTurnId, sessionId, userId, rootTaskId: payload.rootTaskId, status: "completed" }, select: { id: true },
    })
    expect(test.beforeCompletedFillWrite).toHaveBeenCalledExactlyOnceWith(payload)
    expect(test.beforeCompletedFillWrite.mock.invocationCallOrder[0]).toBeLessThan(test.tx.applicationTask.updateMany.mock.invocationCallOrder[0]!)
    expect(test.tx.agentOutbox.create).toHaveBeenCalledExactlyOnceWith({ data: test.intent })
  })
})

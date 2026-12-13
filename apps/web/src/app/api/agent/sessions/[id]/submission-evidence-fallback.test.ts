import { describe, expect, it, vi } from "vitest"
import {
  unknownApplicationSubmissionEvidence,
  type ApplicationSubmissionEvidence,
} from "@/lib/agent/application-submission-evidence"
import {
  mergeSubmissionEvidenceFallback,
  recordAuthoritativeEvidenceVetoes,
  recoverSubmissionEvidenceAfterTransactionFailure,
  unavailableSubmissionEvidence,
  verifySubmissionEvidenceSnapshot,
  type SubmissionEvidenceSnapshotCheck,
  type SubmissionEvidenceTaskSnapshot,
} from "./submission-evidence-fallback"

const task: SubmissionEvidenceTaskSnapshot = {
  id: "task-1", userId: "user-1", jobId: "job-1", sessionId: "session-1", fillTurnId: "turn-1",
  fillTurnSessionId: "session-1", fillTurnUserId: "user-1", workerTaskId: "worker-1",
  status: "submitted", checkpoint: "submission_verified", updatedAt: new Date("2026-11-12T10:00:00Z"),
}
const otherTask: SubmissionEvidenceTaskSnapshot = { ...task, id: "task-2", jobId: "job-2", fillTurnId: "turn-2", workerTaskId: "worker-2" }
const available: ApplicationSubmissionEvidence = {
  visible: true, availability: "available", workerReport: "submitted", localRecord: "recorded", employerReceipt: "unverified",
}
const unavailable = unknownApplicationSubmissionEvidence(true, "unavailable")
const unknown = unknownApplicationSubmissionEvidence(true, "unknown")

function client(options: { owner?: unknown; rows?: readonly SubmissionEvidenceTaskSnapshot[]; error?: boolean } = {}) {
  const agentSession = { findFirst: vi.fn().mockResolvedValue(options.owner === undefined
    ? { id: "session-1", userId: "user-1" } : options.owner) }
  const applicationTask = { findMany: vi.fn().mockResolvedValue(options.rows ?? [task]) }
  if (options.error) applicationTask.findMany.mockRejectedValueOnce(new Error("private query failure"))
  return { agentSession, applicationTask }
}

function snapshot(status: SubmissionEvidenceSnapshotCheck["status"], driftedTaskIds: readonly string[] = []): SubmissionEvidenceSnapshotCheck {
  return { status, driftedTaskIds: new Set(driftedTaskIds) }
}

describe("submission evidence fallback", () => {
  it("revalidates owner Session and exact task attempt/status in the read transaction", async () => {
    const db = client()
    await expect(verifySubmissionEvidenceSnapshot(db as never, task.userId, task.sessionId!, [task])).resolves.toEqual(snapshot("verified"))
    expect(db.agentSession.findFirst).toHaveBeenCalledWith({
      where: { id: "session-1", userId: "user-1" }, select: { id: true, userId: true },
    })
    expect(db.applicationTask.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: "user-1", sessionId: "session-1", id: { in: ["task-1"] } },
      select: expect.objectContaining({ workerTaskId: true, status: true, checkpoint: true, updatedAt: true }),
    }))
  })

  it("rejects a missing or foreign owner Session without reading fallback tasks", async () => {
    const db = client({ owner: null })
    await expect(verifySubmissionEvidenceSnapshot(db as never, task.userId, task.sessionId!, [task]))
      .resolves.toEqual(snapshot("verified", [task.id]))
    expect(db.applicationTask.findMany).not.toHaveBeenCalled()
  })

  it("marks changed attempt, Fill owner, status, checkpoint, or time as drift", async () => {
    const changed = { ...task, workerTaskId: "worker-2", fillTurnUserId: "foreign", status: "filling", checkpoint: "form_filled",
      updatedAt: new Date("2026-11-12T10:01:00Z") }
    const db = client({ rows: [changed] })
    await expect(verifySubmissionEvidenceSnapshot(db as never, task.userId, task.sessionId!, [task]))
      .resolves.toEqual(snapshot("verified", [task.id]))
  })

  it("fails closed on duplicate or unexpected current task rows", async () => {
    const duplicate = client({ rows: [task, task] })
    await expect(verifySubmissionEvidenceSnapshot(duplicate as never, task.userId, task.sessionId!, [task]))
      .resolves.toEqual(snapshot("verified", [task.id]))
    const extra = client({ rows: [task, { ...otherTask, sessionId: task.sessionId }] })
    await expect(verifySubmissionEvidenceSnapshot(extra as never, task.userId, task.sessionId!, [task]))
      .resolves.toEqual(snapshot("verified", [task.id]))
  })

  it("does not claim a matching snapshot when its SQL read is unavailable", async () => {
    const db = client({ error: true })
    await expect(verifySubmissionEvidenceSnapshot(db as never, task.userId, task.sessionId!, [task]))
      .resolves.toEqual(snapshot("unavailable"))
  })

  it("preserves only a verified prior submission when current proof is unavailable", () => {
    const previous = new Map([[task.id, available]])
    const current = new Map([[task.id, unavailable]])
    expect(mergeSubmissionEvidenceFallback(previous, current, [task], snapshot("verified")).get(task.id)).toEqual(available)
    expect(mergeSubmissionEvidenceFallback(previous, current, [task], snapshot("unavailable")).get(task.id)).toEqual(unavailable)
    const invalidPrior = new Map([[task.id, { ...available, visible: false }]])
    expect(mergeSubmissionEvidenceFallback(invalidPrior, current, [task], snapshot("verified")).get(task.id)).toEqual(unavailable)
  })

  it("never falls back over unknown proof or a changed attempt, and isolates unaffected tasks", () => {
    const previous = new Map([[task.id, available], [otherTask.id, available]])
    const current = new Map([[task.id, unknown], [otherTask.id, unavailable]])
    expect(mergeSubmissionEvidenceFallback(previous, current, [task, otherTask], snapshot("verified", [task.id]))).toEqual(new Map([
      [task.id, unknown], [otherTask.id, available],
    ]))
  })

  it("requires a fresh successful snapshot after a failed transaction", () => {
    const previous = new Map([[task.id, available]])
    expect(recoverSubmissionEvidenceAfterTransactionFailure(previous, [task], snapshot("verified")).get(task.id)).toEqual(available)
    expect(recoverSubmissionEvidenceAfterTransactionFailure(previous, [task], snapshot("verified", [task.id])).get(task.id)).toEqual(unknown)
    expect(recoverSubmissionEvidenceAfterTransactionFailure(previous, [task], snapshot("unavailable")).get(task.id)).toEqual(unavailable)
    expect(recoverSubmissionEvidenceAfterTransactionFailure(previous, [task], snapshot("verified"), new Set([task.id])).get(task.id))
      .toEqual(unknown)
  })

  it("records unknown or missing transaction evidence as a negative-only fallback veto", () => {
    const vetoes = new Set<string>()
    recordAuthoritativeEvidenceVetoes(vetoes, new Map([[task.id, unknown]]), [task, otherTask])
    expect(vetoes).toEqual(new Set([task.id, otherTask.id]))
    const safeRead = new Map([[task.id, available], [otherTask.id, unavailable]])
    recordAuthoritativeEvidenceVetoes(vetoes, safeRead, [task, otherTask])
    expect(vetoes).toEqual(new Set([task.id, otherTask.id]))
  })

  it("keeps prior visibility but never carries a submission claim without verified prior evidence", () => {
    const previous = new Map([[task.id, unknown]])
    expect(unavailableSubmissionEvidence(previous, [task]).get(task.id)).toEqual(unavailable)
    expect(recoverSubmissionEvidenceAfterTransactionFailure(previous, [task], snapshot("verified")).get(task.id)).toEqual(unknown)
    const empty = new Map<string, ApplicationSubmissionEvidence>()
    expect(unavailableSubmissionEvidence(empty, [task]).get(task.id)).toEqual(
      unknownApplicationSubmissionEvidence(false, "unavailable"),
    )
  })

  it("never restores prior evidence over an authoritative unknown approval or source proof", () => {
    const previous = new Map([[task.id, available]])
    const current = new Map<string, ApplicationSubmissionEvidence>([[task.id, unknown]])
    expect(mergeSubmissionEvidenceFallback(previous, current, [task], snapshot("verified")).get(task.id)).toEqual(unknown)
  })
})

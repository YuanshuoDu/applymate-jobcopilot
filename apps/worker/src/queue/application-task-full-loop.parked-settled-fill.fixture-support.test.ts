import { describe, expect, it, vi } from "vitest"

type FixtureSupport = {
  matchesParkedSettledApplyJob(job: unknown, expected: unknown): boolean
  matchesParkedSettledScope(scope: unknown, expected: unknown): boolean
  hasCanonicalParkedSettledSubmitMaterial(submit: unknown): boolean
  createParkedSettledResumeStageObserver(report: (line: string) => void): (stage: unknown, disposition: unknown) => void
}

const loadSupport = () => vi.importActual<FixtureSupport>("./application-task-full-loop.parked-settled-fill.fixture-support.mjs")

const expected = {
  applicationTaskId: "application-task-a", userId: "full-loop-user-a", jobId: "job-a",
  sessionId: "session-a", fillTurnId: "turn-a", receiptId: "approval-a",
  constraintHash: "a".repeat(64), workerTaskId: "apply-submit-a",
  submitPayload: {
    operation: "submit", applicationTaskId: "application-task-a", userId: "full-loop-user-a", jobId: "job-a",
    sessionId: "session-a", fillTurnId: "turn-a", receiptId: "approval-a", constraintHash: "a".repeat(64),
    applyUrl: "https://boards.greenhouse.io/example-reviewed-native/jobs/1", personaId: "server-side", resumePath: "",
  },
}

describe("parked settled Apply fixture scope", () => {
  it("reports only bounded fixed resume stages and ignores failing reporters", async () => {
    const { createParkedSettledResumeStageObserver } = await loadSupport()
    const report = vi.fn()
    const observe = createParkedSettledResumeStageObserver(report)
    observe("nomination", "advanced")
    observe("nomination", "advanced")
    observe("approval_wait", "unavailable")
    observe("private-user", "exception")
    observe("scope", "private-error")
    expect(report.mock.calls).toEqual([["PARKED_SETTLED_RESUME_STAGE nomination advanced"],
      ["PARKED_SETTLED_RESUME_STAGE approval_wait unavailable"]])
    const throwing = vi.fn(() => { throw new Error("private-error") })
    const safe = createParkedSettledResumeStageObserver(throwing)
    expect(() => safe("ack", "exception")).not.toThrow()
    expect(() => safe("ack", "exception")).not.toThrow()
    expect(throwing).toHaveBeenCalledTimes(1)
  })

  it("admits only the exact BullMQ job name, id, and durable payload", async () => {
    const { matchesParkedSettledApplyJob } = await loadSupport()
    expect(matchesParkedSettledApplyJob({ id: expected.workerTaskId, name: "apply", data: expected.submitPayload }, expected)).toBe(true)
    expect(matchesParkedSettledApplyJob({ id: "other", name: "apply", data: expected.submitPayload }, expected)).toBe(false)
    expect(matchesParkedSettledApplyJob({ id: expected.workerTaskId, name: "fill", data: expected.submitPayload }, expected)).toBe(false)
    for (const key of ["userId", "jobId", "applicationTaskId", "sessionId", "fillTurnId", "receiptId", "constraintHash"] as const) {
      expect(matchesParkedSettledApplyJob({ id: expected.workerTaskId, name: "apply",
        data: { ...expected.submitPayload, [key]: "foreign" } }, expected), key).toBe(false)
    }
    expect(matchesParkedSettledApplyJob({ id: expected.workerTaskId, name: "apply",
      data: { ...expected.submitPayload, extra: true } }, expected)).toBe(false)
  })

  it("requires the real Apply processor scope to retain every approved identity field", async () => {
    const { matchesParkedSettledScope } = await loadSupport()
    const scope = { applicationTaskId: expected.applicationTaskId, userId: expected.userId, jobId: expected.jobId,
      sessionId: expected.sessionId, fillTurnId: expected.fillTurnId, approvalId: expected.receiptId,
      constraintHash: expected.constraintHash, workerTaskId: expected.workerTaskId, turnId: expected.fillTurnId,
      executionId: "execution-a" }
    expect(matchesParkedSettledScope(scope, expected)).toBe(true)
    for (const key of ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "approvalId", "constraintHash", "workerTaskId", "turnId"] as const) {
      expect(matchesParkedSettledScope({ ...scope, [key]: "foreign" }, expected), key).toBe(false)
    }
    expect(matchesParkedSettledScope({ ...scope, executionId: "" }, expected)).toBe(false)
    expect(matchesParkedSettledScope({ ...scope, unexpected: true }, expected)).toBe(false)
  })

  it("accepts only the Web enqueue material sentinels", async () => {
    const { hasCanonicalParkedSettledSubmitMaterial } = await loadSupport()
    expect(hasCanonicalParkedSettledSubmitMaterial(expected.submitPayload)).toBe(true)
    expect(hasCanonicalParkedSettledSubmitMaterial({ ...expected.submitPayload, resumePath: "/tmp/resume.pdf" })).toBe(false)
    expect(hasCanonicalParkedSettledSubmitMaterial({ ...expected.submitPayload, personaId: "persona-a" })).toBe(false)
  })
})

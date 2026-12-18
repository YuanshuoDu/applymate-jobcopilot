import { createHash } from "node:crypto"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { applicationSubmissionStopEventId, APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA } from "@jobcopilot/shared/application-submission-stop-protocol"
import type { Prisma } from "@prisma/client"
import { describe, expect, it, vi } from "vitest"
import { protocolScope } from "@/lib/agent/approval/types"
import { requireCompletedFillStopSettlement } from "./application-task-full-loop.completed-fill-stop-settlement"

type Options = Parameters<typeof requireCompletedFillStopSettlement>[0]
const resourceHash = "a".repeat(64), materialHash = "b".repeat(64), answersHash = "c".repeat(64), nonceHash = "d".repeat(64)
const sha = (value: string) => createHash("sha256").update(value).digest("hex")
const completedAt = "2026-12-01T10:00:00.000Z"
const counts = (requests: number, accepts = requests, receipts = accepts) => ({
  reviewedReceiverRequestCount: requests, reviewedReceiverAcceptedCount: accepts, reviewedReceiverReceiptCount: receipts,
})
const applies = { state: "submitted", authenticatedStop: "too_late", dispatchAcknowledged: true, receiverReceipts: 1 }
const stops = { state: "stopped", authenticatedStop: "stop_requested", dispatchAcknowledged: false, receiverReceipts: 0 }

async function fixture(order: Options["order"] = "stop-first", privateDispatch = false) {
  const dispatched = order === "grant-first"
  const identity = {
    userId: "full-loop-user-synthetic", sessionId: "original-session", fillTurnId: "original-fill", applicationTaskId: "original-task", jobId: "original-job",
  }
  const receiptId = `application-fill:${identity.applicationTaskId}:${identity.fillTurnId}`
  const digest = sha(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, receiptId]))
  const workerTaskId = `apply-submit-${digest}`, toolCallId = `application-submit:${identity.applicationTaskId}`
  const expiresAt = new Date("2026-12-01T12:15:00.000Z"), revision = 1
  const constraintHash = await hashApprovalScope(protocolScope({
    userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId, jobId: identity.jobId,
    toolCallId, action: "submit_application", resourceHash, materialHash, answersHash, revision, expiresAt,
  }, nonceHash))
  const submitPayload = {
    ...identity, receiptId, constraintHash, operation: "submit" as const,
    applyUrl: "https://boards.greenhouse.io/example-fixture/jobs/1", personaId: "server-side", resumePath: "",
  }
  const intent: Options["intent"] = { ...identity, receiptId, constraintHash, workerTaskId, submitPayload }
  const final = {
    schemaVersion: "agent-harness.v2.final", completed: true, terminalReason: "goal_satisfied",
    evidenceRefs: ["approved-application-fill-completed"], response: "Task-reported results: completed.", stepCount: 2, toolCallCount: 1,
    usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
  }
  const finalResponse = JSON.stringify(final)
  const originalFill: Options["originalFill"] = {
    rootTaskId: "original-root", revision: 6, leaseVersion: 2, completedAt, stepOrdinal: 5,
    terminalEventSequence: BigInt(12), finalResponseSha256: sha(finalResponse),
  }
  const terminalStep = `approved-fill-resume:${sha(identity.fillTurnId)}:2:5`
  const finalItem = `turn:${identity.fillTurnId}:item:final:${terminalStep}`
  const completionReceipt = `turn:${identity.fillTurnId}:event:turn-completed`
  const finalRow = {
    matched: true, finalResponse, content: { text: final.response, final },
    result: { status: "completed", finalItemId: finalItem, stepCount: final.stepCount, toolCallCount: final.toolCallCount, waitId: null },
    payload: { turnId: identity.fillTurnId, taskId: originalFill.rootTaskId, finalItemId: finalItem, usage: final.usage },
  }
  const task = {
    status: dispatched ? "submitted" : "failed", checkpoint: dispatched ? "submission_verified" : "turn_stopped_before_submit",
    completedAt: new Date("2026-12-01T10:02:06.000Z"),
    error: dispatched ? null : "Agent turn was stopped before the application submission request started.",
    job: {
      userId: identity.userId, status: dispatched ? "applied" : "saved", workflowState: dispatched ? "submitted" : "ready_to_apply",
      appliedAt: dispatched ? new Date("2026-12-01T10:02:06.000Z") : null, url: intent.submitPayload.applyUrl,
    },
  }
  const decision = new Date("2026-12-01T09:59:00Z"), consumedAt = new Date("2026-12-01T10:02:00Z")
  const approval = {
    id: receiptId, userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId, taskId: identity.applicationTaskId,
    jobId: identity.jobId, type: "submit_application", toolCallId, status: "consumed", scopeHash: constraintHash,
    resourceHash, materialHash, answersHash, nonceHash, revision, expiresAt, decidedAt: decision, consumedAt,
    payload: { applicationTaskId: identity.applicationTaskId, jobId: identity.jobId },
  }
  const consumption = {
    id: "consumed-receipt", type: "approval.consumed", idempotencyKey: `approval:${receiptId}:consumed`, correlationId: receiptId,
    actor: "system", sessionId: identity.sessionId, turnId: identity.fillTurnId, taskId: identity.applicationTaskId,
    sequence: BigInt(13), itemId: null, causationId: null,
    payload: { approvalId: receiptId, action: "submit_application", scopeHash: constraintHash, revision },
  }
  const attempt = {
    id: "single-attempt", userId: identity.userId, jobId: identity.jobId, receiptId, constraintHash, artifactHash: resourceHash,
    state: dispatched ? "submitted" : "failed", responseRef: dispatched ? `application:${identity.applicationTaskId}` : null,
    errorCode: dispatched ? null : "browser_manual",
  }
  const outbox = {
    id: `application-submit-outbox-${digest}`, topic: privateDispatch ? "application.completed-fill.dispatch.v1" : "application.submit.dispatch", aggregateId: identity.sessionId,
    idempotencyKey: `application-submit:${digest}`, publishedAt: new Date("2026-12-01T10:01:00Z"), lastError: null,
    attemptCount: 1, payload: intent,
  }
  const execution = { ...identity, approvalId: receiptId, constraintHash, workerTaskId, executionId: "same-execution" }
  const full = { ...execution, receiptId }
  const queueReceipt = {
    id: "queued-event", type: "submission_queued", actor: "user", body: "User approved this job for background submission.",
    data: { ...identity, receiptId, approvalId: receiptId, constraintHash, workerTaskId },
  }
  const start = { id: "evt_same-execution", type: "submission_execution_started", actor: "worker", body: "Submit execution started", data: execution }
  const protocol = (["armed", dispatched ? "dispatch_granted" : "stop_requested"] as const).map(stage => ({
    id: applicationSubmissionStopEventId(full, stage), type: "submission_stop_protocol", actor: stage === "stop_requested" ? "user" : "worker",
    body: "Application submission Stop protocol state recorded.", data: { ...full, schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage },
  }))
  const settled = { id: "evt_settled", type: "submission_execution_settled", actor: "worker", body: "Submit execution settled", data: execution }
  const submitted = { id: "evt_submitted", type: "submitted", actor: "worker", body: "submission_verified", data: null }
  const evidence = {
    id: "evt_submission_evidence_" + sha(receiptId.length + ":" + receiptId + attempt.id.length + ":" + attempt.id),
    type: "submission_evidence_recorded", actor: "worker", body: "Worker recorded a submission outcome",
    data: {
      schemaVersion: 1, ...execution, attemptId: attempt.id, artifactHash: resourceHash,
      workerReport: "recorded_submitted", localRecord: "correlated", siteOutcome: "unverified",
    },
  }
  const events = dispatched ? [queueReceipt, start, ...protocol, submitted, settled, evidence] : [queueReceipt, start, ...protocol]
  const $queryRaw = vi.fn(async (query: Prisma.Sql): Promise<unknown[]> =>
    query.text.includes("current_database()") ? [{ guarded: true }] : [finalRow])
  const tx = {
    $queryRaw,
    applicationTask: { findFirst: vi.fn().mockResolvedValue(task) },
    agentApproval: { findMany: vi.fn().mockResolvedValue([approval]) },
    agentEvent: { findMany: vi.fn().mockResolvedValue([consumption]) },
    agentActionReservation: { count: vi.fn().mockResolvedValue(0) },
    submissionAttempt: { findMany: vi.fn().mockResolvedValue([attempt]) },
    agentOutbox: { findMany: vi.fn().mockResolvedValue([outbox]) },
    applicationTaskEvent: { findMany: vi.fn().mockResolvedValue(events) },
  }
  const $transaction = vi.fn(async (operation: (value: typeof tx) => Promise<void>, _options: unknown) => operation(tx))
  const job = { id: workerTaskId, data: submitPayload, attemptsMade: 1, attemptsStarted: 1, stalledCounter: 0, getState: vi.fn().mockResolvedValue("completed") }
  const getJob = vi.fn().mockResolvedValue(job)
  const controller = new AbortController()
  const readReceiver = vi.fn().mockResolvedValue(counts(dispatched ? 4 : 3))
  const readWorker = vi.fn().mockResolvedValue({ localStartAcknowledgements: dispatched ? 1 : 0, tokenMatchedReceipts: dispatched ? 1 : 0 })
  const assertGuarded = vi.fn()
  const options: Options = {
    assertGuarded, db: { $transaction } as unknown as Options["db"], queue: { getJob }, intent, originalFill, order,
    web: { outcome: dispatched ? "too_late" : "stop_requested", waitedForWorker: dispatched },
    receiverBaseline: counts(3), readReceiver, readWorker, signal: controller.signal, ...(privateDispatch ? { privateDispatch: true as const } : {}),
  }
  return {
    options, tx, $transaction, $queryRaw, job, getJob, readReceiver, readWorker, controller, assertGuarded,
    task, finalRow, approval, consumption, attempt, outbox, events, settled, evidence, start, completedAt, terminalStep, finalItem, completionReceipt,
    run: (override: Partial<Options> = {}) => requireCompletedFillStopSettlement({ ...options, ...override }),
  }
}

function failure(label: string) { return new RegExp("^completed_fill_stop_settlement_" + label + "$") }

describe("durable completed Fill Stop results", () => {
  it.each(["stop-first", "grant-first"] as const)("reads and verifies the exact guarded %s settlement", async order => {
    const test = await fixture(order)
    const { intent, originalFill } = test.options
    await expect(test.run()).resolves.toEqual(order === "stop-first" ? stops : applies)
    expect(test.assertGuarded).toHaveBeenCalledOnce()
    expect(test.getJob).toHaveBeenCalledExactlyOnceWith(intent.workerTaskId)
    expect(test.$transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: "RepeatableRead" })
    expect(test.tx.applicationTask.findFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: expect.objectContaining({ id: intent.applicationTaskId, userId: intent.userId,
        fillTurnId: intent.fillTurnId, fillTurnSessionId: intent.sessionId, fillTurnUserId: intent.userId, workerTaskId: intent.workerTaskId }),
    }))
    const originalQuery = test.$queryRaw.mock.calls[1]![0]
    expect(originalQuery.text).toContain('"agent_turns"')
    expect(originalQuery.text).toContain('"sub_agent_tasks"')
    expect(originalQuery.text).toContain('"agent_items"')
    expect(originalQuery.text).toContain('"agent_steps"')
    expect(originalQuery.text).toContain('"agent_events"')
    expect(originalQuery.values).toEqual(expect.arrayContaining([
      originalFill.rootTaskId, originalFill.terminalEventSequence, test.terminalStep, test.finalItem, test.completionReceipt,
    ]))
    expect(test.tx.agentActionReservation.count).toHaveBeenCalledOnce()
    expect(test.readReceiver).toHaveBeenCalledOnce()
    expect(test.readWorker).toHaveBeenCalledOnce()
  })

  it("accepts a kept reservation for Stop before grant and an absent best-effort projection for success", async () => {
    const stopped = await fixture()
    stopped.tx.submissionAttempt.findMany.mockResolvedValueOnce([{ ...stopped.attempt, state: "reserved", errorCode: null }])
    await expect(stopped.run()).resolves.toEqual(stops)
    const submitted = await fixture("grant-first")
    submitted.tx.applicationTaskEvent.findMany.mockResolvedValueOnce(submitted.events.filter(event => event !== submitted.evidence))
    await expect(submitted.run()).resolves.toEqual(applies)
  })

  it("accepts the exact private source topic only when the guarded lane is selected", async () => {
    const privateLane = await fixture("stop-first", true)
    await expect(privateLane.run()).resolves.toEqual(stops)
    expect(privateLane.tx.agentOutbox.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ topic: { in: ["application.submit.dispatch", "application.completed-fill.dispatch.v1"] } }),
    }))
    const legacyLane = await fixture("stop-first")
    legacyLane.tx.agentOutbox.findMany.mockResolvedValueOnce([{ ...legacyLane.outbox, topic: "application.completed-fill.dispatch.v1" }])
    await expect(legacyLane.run()).rejects.toThrow(failure("outbox"))
    const mismatchedPrivate = await fixture("stop-first", true)
    mismatchedPrivate.tx.agentOutbox.findMany.mockResolvedValueOnce([{ ...mismatchedPrivate.outbox, topic: "application.submit.dispatch" }])
    await expect(mismatchedPrivate.run()).rejects.toThrow(failure("outbox"))
  })

  it("keeps a durable uncertain checkpoint distinct from either successful order", async () => {
    const test = await fixture("grant-first")
    test.tx.applicationTask.findFirst.mockResolvedValueOnce({ ...test.task, status: "waiting_for_user", checkpoint: "submission_uncertain" })
    await expect(test.run()).rejects.toThrow(failure("uncertain"))
    expect(test.readReceiver).not.toHaveBeenCalled()
  })

  it.each(["failed", "wrong_worker", "replayed"] as const)("refuses non-matching queue evidence %s", async kind => {
    const test = await fixture("grant-first")
    if (kind === "failed") test.job.getState.mockResolvedValueOnce("failed")
    if (kind === "wrong_worker") test.getJob.mockResolvedValueOnce({ ...test.job, id: "another-job" })
    if (kind === "replayed") test.getJob.mockResolvedValueOnce({ ...test.job, attemptsStarted: 2 })
    await expect(test.run()).rejects.toThrow(failure(kind === "failed" ? "uncertain" : "queue"))
    expect(test.$transaction).not.toHaveBeenCalled()
  })

  it("refuses a different authenticated outcome before polling the queue", async () => {
    const test = await fixture("grant-first")
    await expect(test.run({ web: { outcome: "submitted", waitedForWorker: true } })).rejects.toThrow(failure("web_outcome"))
    await expect(test.run({ web: { outcome: "too_late", waitedForWorker: false } })).rejects.toThrow(failure("web_outcome"))
    await expect(test.run({ web: { outcome: "uncertain", waitedForWorker: true } })).rejects.toThrow(failure("uncertain"))
    expect(test.getJob).not.toHaveBeenCalled()
  })

  it("refuses an unguarded database before accessing scope rows", async () => {
    const test = await fixture()
    test.$queryRaw.mockResolvedValueOnce([{ guarded: false }])
    await expect(test.run()).rejects.toThrow(failure("guard"))
    expect(test.tx.applicationTask.findFirst).not.toHaveBeenCalled()
  })

  it("rejects foreign coordinates and a drifted terminal lifecycle", async () => {
    const test = await fixture()
    await expect(test.run({ intent: { ...test.options.intent, workerTaskId: "another-job" } })).rejects.toThrow(failure("scope"))
    expect(test.$transaction).not.toHaveBeenCalled()
    test.tx.applicationTask.findFirst.mockResolvedValueOnce(null)
    await expect(test.run()).rejects.toThrow(failure("scope"))
    test.tx.applicationTask.findFirst.mockResolvedValueOnce({ ...test.task, job: { ...test.task.job, userId: "different-owner" } })
    await expect(test.run()).rejects.toThrow(failure("scope"))
    test.tx.applicationTask.findFirst.mockResolvedValueOnce({ ...test.task, job: { ...test.task.job, workflowState: "submitting" } })
    await expect(test.run()).rejects.toThrow(failure("lifecycle"))
  })

  it.each(["terminal bytes changed", "duplicate terminal", "different original Root"] as const)(
    "refuses a changed original Fill (%s)", async mode => {
      const test = await fixture()
      const rows = mode === "duplicate terminal" ? [test.finalRow, test.finalRow]
        : mode === "different original Root" ? [{ ...test.finalRow, matched: false }]
          : [{ ...test.finalRow, finalResponse: test.finalRow.finalResponse + " " }]
      test.$queryRaw.mockResolvedValueOnce([{ guarded: true }]).mockResolvedValueOnce(rows)
      await expect(test.run()).rejects.toThrow(failure("original_fill"))
      expect(test.tx.applicationTask.findFirst).not.toHaveBeenCalled()
    },
  )

  it.each(["approval", "consumption", "reservation", "outbox", "execution", "stop_protocol", "success_evidence"] as const)(
    "declines duplicate durable %s evidence", async kind => {
      const test = await fixture("grant-first")
      if (kind === "approval") test.tx.agentApproval.findMany.mockResolvedValueOnce([test.approval, test.approval])
      if (kind === "consumption") test.tx.agentEvent.findMany.mockResolvedValueOnce([test.consumption, test.consumption])
      if (kind === "reservation") test.tx.submissionAttempt.findMany.mockResolvedValueOnce([test.attempt, test.attempt])
      if (kind === "outbox") test.tx.agentOutbox.findMany.mockResolvedValueOnce([test.outbox, test.outbox])
      if (kind === "execution") test.tx.applicationTaskEvent.findMany.mockResolvedValueOnce([...test.events, test.start])
      if (kind === "stop_protocol") test.tx.applicationTaskEvent.findMany.mockResolvedValueOnce([...test.events, test.events[2]])
      if (kind === "success_evidence") test.tx.applicationTaskEvent.findMany.mockResolvedValueOnce([...test.events, test.evidence])
      await expect(test.run()).rejects.toThrow(failure(kind))
      expect(test.readReceiver).not.toHaveBeenCalled()
    },
  )

  it("rejects a foreign-stage execution and success records on Stop-first", async () => {
    const test = await fixture()
    const source = test.events[2]!
    test.tx.applicationTaskEvent.findMany.mockResolvedValueOnce([
      ...test.events.slice(0, 2), { ...source, data: { ...source.data, executionId: "foreign-execution" } }, test.events[3],
    ])
    await expect(test.run()).rejects.toThrow(failure("stop_protocol"))
    test.tx.applicationTaskEvent.findMany.mockResolvedValueOnce([...test.events, test.settled])
    await expect(test.run()).rejects.toThrow(failure("success_evidence"))
  })

  it("requires the exact typed approval and attempt and rejects a parallel generic reservation", async () => {
    const test = await fixture("grant-first")
    test.tx.agentApproval.findMany.mockResolvedValueOnce([{ ...test.approval, answersHash: "e".repeat(64) }])
    await expect(test.run()).rejects.toThrow(failure("approval"))
    test.tx.submissionAttempt.findMany.mockResolvedValueOnce([{ ...test.attempt, responseRef: "application:foreign" }])
    await expect(test.run()).rejects.toThrow(failure("reservation"))
    test.tx.agentActionReservation.count.mockResolvedValueOnce(1)
    await expect(test.run()).rejects.toThrow(failure("reservation"))
    test.tx.agentOutbox.findMany.mockResolvedValueOnce([{ ...test.outbox, payload: { ...test.options.intent, workerTaskId: "foreign" } }])
    await expect(test.run()).rejects.toThrow(failure("outbox"))
  })
})

describe("separate receiver and bounded queue proof", () => {
  it.each(["stop-first", "grant-first"] as const)("rejects an incorrect synthetic receiver delta for %s", async order => {
    const test = await fixture(order)
    test.readReceiver.mockResolvedValueOnce(order === "stop-first" ? counts(4, 3, 3) : counts(4, 4, 3))
    await expect(test.run()).rejects.toThrow(failure("receiver"))
  })

  it("requires worker token-matched receipt verification in addition to receiver counts", async () => {
    const test = await fixture("grant-first")
    test.readWorker.mockResolvedValueOnce({ localStartAcknowledgements: 1, tokenMatchedReceipts: 0 })
    await expect(test.run()).rejects.toThrow(failure("transport"))
  })

  it("waits for the exact guarded queue job to complete before reading final evidence", async () => {
    const test = await fixture()
    const order: string[] = []
    test.getJob.mockImplementationOnce(async () => ({
      ...test.job, attemptsMade: 0, getState: async () => { order.push("active"); return "active" },
    }))
    test.job.getState.mockImplementationOnce(async () => { order.push("completed"); return "completed" })
    test.readReceiver.mockImplementationOnce(async () => { order.push("receiver"); return counts(3) })
    await expect(test.run()).resolves.toEqual(stops)
    expect(test.getJob).toHaveBeenCalledTimes(2)
    expect(order).toEqual(["active", "completed", "receiver"])
    expect(test.$transaction).toHaveBeenCalledOnce()
  })

  it("stops a pending read on the fixture deadline signal", async () => {
    const test = await fixture()
    let started!: () => void
    const reading = new Promise<void>(resolve => { started = resolve })
    test.getJob.mockImplementationOnce(() => { started(); return new Promise<never>(() => undefined) })
    const running = test.run()
    await reading
    test.controller.abort(new Error("private cause"))
    await expect(running).rejects.toThrow(failure("deadline"))
    expect(test.$transaction).not.toHaveBeenCalled()
    expect(test.readReceiver).not.toHaveBeenCalled()
  })
})

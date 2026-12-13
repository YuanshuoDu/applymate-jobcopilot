import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  findFirst: vi.fn(),
  snapshotSessionFindFirst: vi.fn(),
  questionFindMany: vi.fn(),
  applicationTaskFindMany: vi.fn(),
  approvalFindMany: vi.fn(),
  accountingKeys: vi.fn(),
  readAccounting: vi.fn(),
  executionFindFirst: vi.fn(),
  deleteMany: vi.fn(),
  updateMany: vi.fn(),
  transaction: vi.fn(),
  lockSessionExit: vi.fn(),
  advanceGeneration: vi.fn(),
  sessionFence: { id: "session_1", userId: "user_1", status: "running", source: "manual_run", generation: BigInt(7) as bigint | null, semanticsVersion: 2 },
  transactionClient: null as unknown,
}))

vi.mock("@/lib/api-helpers", () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (val: unknown) => val instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
}))

vi.mock("@/lib/db", () => ({
  db: {
    $transaction: mocks.transaction,
    agentSession: {
      findFirst: mocks.findFirst,
      deleteMany: mocks.deleteMany,
      updateMany: mocks.updateMany,
    },
    agentRunQuestion: { findMany: mocks.questionFindMany },
    applicationTask: { findMany: mocks.applicationTaskFindMany },
    agentApproval: { findMany: mocks.approvalFindMany },
    agentExecution: { findFirst: mocks.executionFindFirst },
  },
}))

vi.mock("@/lib/agent/control-plane/commands/root-task-history-session-invalidation", () => ({
  lockRootTaskHistorySessionExit: mocks.lockSessionExit,
  advanceRootTaskHistorySessionExitGeneration: mocks.advanceGeneration,
}))

vi.mock("@/lib/agent/reviewed-fill-accounting-evidence-read", () => ({
  readReviewedFillAccountingVerificationKeys: mocks.accountingKeys,
  readReviewedFillAccountingEvidence: mocks.readAccounting,
}))

function getRequest() {
  return new Request("http://localhost/api/agent/sessions/session_1")
}

const params = { params: Promise.resolve({ id: "session_1" }) }

function session() {
  return { id: "session_1", goal: "Goal", status: "completed", source: "user", memorySummary: "", qualityScore: null,
    currentTaskId: null, createdAt: new Date("2026-11-12T10:00:00Z"), updatedAt: new Date("2026-11-12T10:00:00Z"),
    completedAt: null, tasks: [], approvals: [] }
}
function submissionTask() {
  return { id: "task_1", userId: "user_1", jobId: "job_1", sessionId: "session_1", fillTurnId: "turn_private",
    fillTurnSessionId: "session_1", fillTurnUserId: "user_1", workerTaskId: "worker_private", status: "submitted",
    checkpoint: "submission_verified", updatedAt: new Date("2026-11-12T10:00:00Z"), error: null, question: null,
    job: { company: "Example", role: "Engineer" } }
}
function submissionEvidenceRow(task: ReturnType<typeof submissionTask>, suffix = "private") {
  const approvalId = `approval_${suffix}`, constraintHash = `hash_${suffix}`
  const identity = { applicationTaskId: task.id, userId: task.userId, jobId: task.jobId, sessionId: task.sessionId,
    fillTurnId: task.fillTurnId, workerTaskId: task.workerTaskId, approvalId, constraintHash }
  const execution = { ...identity, executionId: `execution_${suffix}` }
  return { ...task, events: [
    { id: "queued", type: "submission_queued", actor: "user", data: { ...identity, receiptId: approvalId } },
    { id: "started", type: "submission_execution_started", actor: "worker", data: execution },
    { id: "settled", type: "submission_execution_settled", actor: "worker", data: execution },
    { id: "evidence", type: "submission_evidence_recorded", actor: "worker", data: { schemaVersion: 1, ...execution,
      attemptId: `attempt_${suffix}`, artifactHash: `artifact_${suffix}`, workerReport: "recorded_submitted", localRecord: "correlated", siteOutcome: "unverified" } },
  ] }
}
function submissionApproval(task = submissionTask(), suffix = "private") {
  return { id: `approval_${suffix}`, userId: task.userId, sessionId: task.sessionId, taskId: task.id, turnId: task.fillTurnId,
    jobId: task.jobId, toolCallId: `application-submit:${task.id}`, type: "submit_application", status: "consumed",
    scopeHash: `hash_${suffix}`, resourceHash: `artifact_${suffix}` }
}
function transactionClient() {
  const tx = { agentSession: { findFirst: mocks.snapshotSessionFindFirst, deleteMany: mocks.deleteMany },
    applicationTask: { findMany: mocks.applicationTaskFindMany }, agentApproval: { findMany: mocks.approvalFindMany } }
  mocks.transactionClient = tx
  return tx
}

describe("agent session detail API", () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset()
    mocks.findFirst.mockReset()
    mocks.snapshotSessionFindFirst.mockReset().mockResolvedValue({ id: "session_1", userId: "user_1" })
    mocks.questionFindMany.mockReset()
    mocks.applicationTaskFindMany.mockReset()
    mocks.approvalFindMany.mockReset().mockResolvedValue([])
    mocks.accountingKeys.mockReset().mockReturnValue({})
    mocks.readAccounting.mockReset().mockResolvedValue(new Set())
    mocks.executionFindFirst.mockReset()
    mocks.deleteMany.mockReset()
    mocks.updateMany.mockReset()
    mocks.transaction.mockReset()
    mocks.lockSessionExit.mockReset()
    mocks.advanceGeneration.mockReset()
    mocks.sessionFence = { id: "session_1", userId: "user_1", status: "running", source: "manual_run", generation: BigInt(7), semanticsVersion: 2 }
    mocks.transactionClient = null
    mocks.requireAuth.mockResolvedValue({ userId: "user_1" })
    mocks.deleteMany.mockResolvedValue({ count: 1 })
    mocks.updateMany.mockResolvedValue({ count: 1 })
    mocks.questionFindMany.mockResolvedValue([])
    mocks.applicationTaskFindMany.mockResolvedValue([])
    mocks.executionFindFirst.mockResolvedValue(null)
    mocks.lockSessionExit.mockResolvedValue(mocks.sessionFence)
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback(transactionClient()))
  })

  it("returns a session with task and approval summaries for the owner", async () => {
    mocks.findFirst.mockResolvedValueOnce({
      id: "session_1",
      goal: "Apply to Berlin SWE roles",
      status: "running",
      source: "manual_run",
      memorySummary: "Processed 10 jobs · applied 4",
      qualityScore: 87,
      currentTaskId: "task_1",
      createdAt: new Date("2026-06-18T08:00:00Z"),
      updatedAt: new Date("2026-06-18T08:05:00Z"),
      completedAt: null,
      tasks: [
        {
          id: "task_1",
          role: "scout",
          taskType: "liveness_gate",
          status: "passed",
          confidence: 0.94,
          failureReason: null,
          createdAt: new Date("2026-06-18T08:01:00Z"),
          updatedAt: new Date("2026-06-18T08:02:00Z"),
        },
      ],
      approvals: [
        {
          id: "approval_1",
          type: "apply_jobs",
          status: "pending",
          title: "Submit 4 applications",
          createdAt: new Date("2026-06-18T08:03:00Z"),
        },
      ],
    })
    const { GET } = await import("./route")

    const res = await GET(getRequest() as never, params)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      session: {
        id: "session_1",
        goal: "Apply to Berlin SWE roles",
        status: "running",
        source: "manual_run",
        memorySummary: "Processed 10 jobs · applied 4",
        qualityScore: 87,
        currentTaskId: "task_1",
        createdAt: "2026-06-18T08:00:00.000Z",
        updatedAt: "2026-06-18T08:05:00.000Z",
        completedAt: null,
        tasks: [
          {
            id: "task_1",
            role: "scout",
            taskType: "liveness_gate",
            status: "passed",
            confidence: 0.94,
            failureReason: null,
            createdAt: "2026-06-18T08:01:00.000Z",
            updatedAt: "2026-06-18T08:02:00.000Z",
          },
        ],
        approvals: [
          {
            id: "approval_1",
            type: "apply_jobs",
            status: "pending",
            title: "Submit 4 applications",
            createdAt: "2026-06-18T08:03:00.000Z",
          },
        ],
        applicationTasks: [],
        execution: null,
        questions: [],
      },
    })
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: { id: "session_1", userId: "user_1" },
      select: {
        id: true,
        goal: true,
        status: true,
        source: true,
        memorySummary: true,
        qualityScore: true,
        currentTaskId: true,
        createdAt: true,
        updatedAt: true,
        completedAt: true,
        tasks: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            role: true,
            taskType: true,
            status: true,
            confidence: true,
            failureReason: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        approvals: {
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            type: true,
            status: true,
            title: true,
            createdAt: true,
          },
        },
      },
    })
    expect(mocks.applicationTaskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: "user_1", sessionId: "session_1" },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 20,
    }))
  })

  it("replays historical sessions when optional control-plane tables are not migrated yet", async () => {
    mocks.findFirst.mockResolvedValueOnce({
      id: "session_1", goal: "Historical run", status: "completed", source: "manual_run", memorySummary: "Done",
      qualityScore: 100, currentTaskId: null, createdAt: new Date("2026-06-18T08:00:00Z"), updatedAt: new Date("2026-06-18T08:05:00Z"), completedAt: new Date("2026-06-18T08:05:00Z"), tasks: [], approvals: [],
    })
    mocks.applicationTaskFindMany.mockRejectedValueOnce({ code: "P2021" })
    mocks.executionFindFirst.mockRejectedValueOnce({ code: "P2021" })
    mocks.questionFindMany.mockRejectedValueOnce({ code: "P2021" })
    const { GET } = await import("./route")

    const res = await GET(getRequest() as never, params)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      session: { id: "session_1", questions: [], applicationTasks: [], execution: null },
    })
  })

  it("projects the exact owned submission evidence without exposing its private binding", async () => {
    const task = submissionTask()
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([submissionEvidenceRow(task)])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()])
    const { GET } = await import("./route")
    const response = await GET(getRequest() as never, params)
    const body = await response.json()
    expect(body.session.applicationTasks).toEqual([{ id: "task_1", status: "submitted", checkpoint: "submission_verified",
      error: null, question: null, job: { company: "Example", role: "Engineer" }, submissionEvidence: {
        visible: true, availability: "available", workerReport: "submitted", localRecord: "recorded", employerReceipt: "unverified",
      } }])
    expect(mocks.applicationTaskFindMany.mock.calls[0]?.[0]).toMatchObject({ where: { userId: "user_1", sessionId: "session_1" }, take: 20 })
    expect(mocks.applicationTaskFindMany.mock.calls[1]?.[0]).toMatchObject({ where: { userId: "user_1", id: { in: ["task_1"] } } })
    expect(JSON.stringify(body)).not.toMatch(/turn_private|worker_private|attempt_private|approval_private|execution_private|artifact_private|hash_private|submission_evidence_recorded/)
    expect(mocks.transaction).not.toHaveBeenCalled()
  })

  it("returns only the bounded accounting indicator from the same verified snapshot", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task), approval = submissionApproval()
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task]).mockResolvedValueOnce([row])
    mocks.approvalFindMany.mockResolvedValueOnce([approval]).mockResolvedValueOnce([approval])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockResolvedValue(new Set([task.id]))
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ accountingStatus: "pending", submissionEvidence: {
      workerReport: "submitted", employerReceipt: "unverified" } })
    expect(mocks.transaction).toHaveBeenCalledOnce()
    expect(mocks.transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: "RepeatableRead" })
    expect(mocks.readAccounting).toHaveBeenCalledOnce()
    expect(mocks.readAccounting.mock.calls[0]?.[0]).toBe(mocks.transactionClient)
    expect(JSON.stringify(body)).not.toMatch(/turn_private|worker_private|attempt_private|approval_private|execution_private|artifact_private|hash_private/)
  })

  it("preserves verified evidence on an unavailable transaction read after a fresh owner and attempt snapshot", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task)
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
      .mockRejectedValueOnce(new Error("private error"))
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockResolvedValueOnce(new Set([task.id]))
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: {
      availability: "available", workerReport: "submitted", localRecord: "recorded", employerReceipt: "unverified",
    } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
    expect(mocks.snapshotSessionFindFirst).toHaveBeenCalledWith({
      where: { id: "session_1", userId: "user_1" }, select: { id: true, userId: true },
    })
    expect(mocks.readAccounting.mock.calls[0]?.[4]).toEqual(new Map([[task.id,
      expect.objectContaining({ availability: "unavailable", workerReport: "unknown" })]]))
    expect(JSON.stringify(body)).not.toContain("private error")
  })

  it("does not report submission evidence when the transaction approval is absent", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task)
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task]).mockResolvedValueOnce([row])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()]).mockResolvedValueOnce([])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: {
      availability: "unknown", workerReport: "unknown", localRecord: "unknown",
    } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
    expect(JSON.stringify(body)).not.toContain("private error")
  })

  it("uses the complete transaction submission evidence when accounting read fails", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task)
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
      .mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()]).mockResolvedValueOnce([submissionApproval()])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockRejectedValueOnce(new Error("private accounting error"))
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: {
      availability: "available", workerReport: "submitted", localRecord: "recorded",
    } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
    expect(mocks.transaction).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(body)).not.toContain("private accounting error")
  })

  it("keeps authoritative missing approval unknown after accounting and transaction failure", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task)
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
      .mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()]).mockResolvedValueOnce([])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockRejectedValueOnce(new Error("private accounting error"))
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: {
      availability: "unknown", workerReport: "unknown", localRecord: "unknown", employerReceipt: "unverified",
    } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
    expect(mocks.transaction).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(body)).not.toContain("private accounting error")
  })

  it("keeps authoritative missing approval unknown after commit failure", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task)
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
      .mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()]).mockResolvedValueOnce([])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockResolvedValue(new Set([task.id]))
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => {
      await callback(transactionClient())
      throw new Error("private commit failure")
    })
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: {
      availability: "unknown", workerReport: "unknown", localRecord: "unknown", employerReceipt: "unverified",
    } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
    expect(mocks.transaction).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(body)).not.toContain("private commit failure")
  })

  it("vetoes a task with missing approval while retaining an unaffected task after transaction failure", async () => {
    const task = submissionTask()
    const otherTask = { ...submissionTask(), id: "task_2", jobId: "job_2", fillTurnId: "turn_2", workerTaskId: "worker_2" }
    const row = submissionEvidenceRow(task), otherRow = submissionEvidenceRow(otherTask, "two")
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task, otherTask]).mockResolvedValueOnce([row, otherRow])
      .mockResolvedValueOnce([task, otherTask]).mockResolvedValueOnce([row, otherRow]).mockResolvedValueOnce([task, otherTask])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval(), submissionApproval(otherTask, "two")])
      .mockResolvedValueOnce([submissionApproval(otherTask, "two")])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockRejectedValueOnce(new Error("private accounting error"))
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks.map((item: { id: string; submissionEvidence: unknown }) => [item.id, item.submissionEvidence]))
      .toEqual([
        ["task_1", { visible: true, availability: "unknown", workerReport: "unknown", localRecord: "unknown", employerReceipt: "unverified" }],
        ["task_2", { visible: true, availability: "available", workerReport: "submitted", localRecord: "recorded", employerReceipt: "unverified" }],
      ])
    expect(body.session.applicationTasks.every((item: { accountingStatus?: string }) => !item.accountingStatus)).toBe(true)
    expect(JSON.stringify(body)).not.toContain("private accounting error")
  })

  it("discards pending accounting from a failed transaction before preserving a fresh matching submission snapshot", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task), approval = submissionApproval()
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
      .mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
    mocks.approvalFindMany.mockResolvedValueOnce([approval]).mockResolvedValueOnce([approval])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockResolvedValue(new Set([task.id]))
    mocks.transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => {
      await callback(transactionClient())
      throw new Error("private commit failure")
    })
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: {
      availability: "available", workerReport: "submitted", employerReceipt: "unverified",
    } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
    expect(mocks.transaction).toHaveBeenCalledTimes(2)
    expect(mocks.readAccounting).toHaveBeenCalledOnce()
    expect(JSON.stringify(body)).not.toMatch(/private commit failure|approval_private|attempt_private/)
  })

  it("does not fall back when the fresh transaction snapshot no longer has the owned Session", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task), approval = submissionApproval()
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([row])
    mocks.approvalFindMany.mockResolvedValueOnce([approval]).mockResolvedValueOnce([approval])
    mocks.snapshotSessionFindFirst.mockResolvedValueOnce(null)
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockResolvedValueOnce(new Set([task.id]))
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: {
      availability: "unknown", workerReport: "unknown", localRecord: "unknown", employerReceipt: "unverified",
    } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
    expect(mocks.readAccounting.mock.calls[0]?.[4]).toEqual(new Map([[task.id,
      expect.objectContaining({ availability: "unknown", workerReport: "unknown" })]]))
  })

  it("does not reuse initial evidence when a failed transaction cannot be followed by a fresh owner snapshot", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task)
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.transaction.mockRejectedValueOnce(new Error("private transaction failure"))
    mocks.snapshotSessionFindFirst.mockRejectedValueOnce(new Error("private snapshot failure"))
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: {
      availability: "unavailable", workerReport: "unknown", localRecord: "unknown", employerReceipt: "unverified",
    } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
    expect(mocks.transaction).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(body)).not.toMatch(/private transaction failure|private snapshot failure|approval_private|attempt_private/)
  })

  it("keeps an unaffected task's evidence separate from a stale task in the same read", async () => {
    const task = submissionTask()
    const otherTask = { ...submissionTask(), id: "task_2", jobId: "job_2", fillTurnId: "turn_2", workerTaskId: "worker_2" }
    const row = submissionEvidenceRow(task)
    const otherRow = submissionEvidenceRow(otherTask, "two")
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task, otherTask]).mockResolvedValueOnce([row, otherRow])
      .mockResolvedValueOnce([{ ...task, workerTaskId: "worker_new" }, otherTask])
      .mockResolvedValueOnce([{ ...row, workerTaskId: "worker_new" }, otherRow])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval(), submissionApproval(otherTask, "two")])
      .mockResolvedValueOnce([submissionApproval(), submissionApproval(otherTask, "two")])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks.map((task: { id: string; submissionEvidence: unknown }) => [task.id, task.submissionEvidence])).toEqual([
      ["task_1", { visible: true, availability: "unknown", workerReport: "unknown", localRecord: "unknown", employerReceipt: "unverified" }],
      ["task_2", { visible: true, availability: "available", workerReport: "submitted", localRecord: "recorded", employerReceipt: "unverified" }],
    ])
  })

  it("does not report submission evidence after transaction event drift", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task)
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task])
      .mockResolvedValueOnce([{ ...row, events: [] }])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    mocks.readAccounting.mockResolvedValue(new Set([task.id]))
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: { availability: "unknown", workerReport: "unknown" } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
  })

  it("does not infer accounting pending when signed evidence is unavailable", async () => {
    const task = submissionTask(), row = submissionEvidenceRow(task), approval = submissionApproval()
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task]).mockResolvedValueOnce([row]).mockResolvedValueOnce([task]).mockResolvedValueOnce([row])
    mocks.approvalFindMany.mockResolvedValueOnce([approval]).mockResolvedValueOnce([approval])
    mocks.accountingKeys.mockReturnValue({ current: "public-key" })
    const { GET } = await import("./route")
    const body = await (await GET(getRequest() as never, params)).json()
    expect(body.session.applicationTasks[0]).toMatchObject({ submissionEvidence: { workerReport: "submitted" } })
    expect(body.session.applicationTasks[0]).not.toHaveProperty("accountingStatus")
  })

  it.each(["missing", "stale", "foreign", "wrong_binding", "missing_event", "duplicate", "unavailable"])("keeps %s evidence unknown without changing the task", async failure => {
    const task = { ...submissionTask(), ...(failure === "wrong_binding" ? { fillTurnUserId: "foreign" } : {}) }
    const row = submissionEvidenceRow(task)
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([task])
    if (failure === "unavailable") mocks.applicationTaskFindMany.mockRejectedValueOnce(new Error("private error"))
    else mocks.applicationTaskFindMany.mockResolvedValueOnce(failure === "missing" ? [] : [{ ...row,
      ...(failure === "stale" ? { updatedAt: new Date("2026-11-12T10:01:00Z") } : {}),
      ...(failure === "foreign" ? { fillTurnUserId: "foreign" } : {}),
      ...(failure === "missing_event" ? { events: row.events.slice(0, -1) } : {}),
      ...(failure === "duplicate" ? { events: [...row.events, { ...row.events[3]!, id: "duplicate" }] } : {}) }])
    mocks.approvalFindMany.mockResolvedValueOnce([submissionApproval()])
    const { GET } = await import("./route")
    const response = await GET(getRequest() as never, params)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.session.applicationTasks[0]).toMatchObject({ status: "submitted", checkpoint: "submission_verified",
      submissionEvidence: { visible: true, availability: failure === "unavailable" ? "unavailable" : "unknown",
        workerReport: "unknown", localRecord: "unknown", employerReceipt: "unverified" } })
    expect(JSON.stringify(body)).not.toContain("private error")
  })

  it("omits an application row outside the authenticated Session before reading its evidence", async () => {
    mocks.findFirst.mockResolvedValueOnce(session())
    mocks.applicationTaskFindMany.mockResolvedValueOnce([{ ...submissionTask(), sessionId: "another-session" }])
    const { GET } = await import("./route")
    const response = await GET(getRequest() as never, params)
    expect((await response.json()).session.applicationTasks).toEqual([])
    expect(mocks.applicationTaskFindMany).toHaveBeenCalledTimes(1)
    expect(mocks.approvalFindMany).not.toHaveBeenCalled()
  })

  it("returns 404 when the session is not owned by the user", async () => {
    mocks.findFirst.mockResolvedValueOnce(null)
    const { GET } = await import("./route")

    const res = await GET(getRequest() as never, params)

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: "Session not found" })
  })

  it("deletes an owned eligible session and advances the same-owner generation", async () => {
    const { DELETE } = await import("./route")

    const res = await DELETE(getRequest() as never, params)

    expect(res.status).toBe(204)
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: { id: "session_1", userId: "user_1", status: "running", source: "manual_run" },
    })
    expect(mocks.lockSessionExit).toHaveBeenCalledWith(mocks.transactionClient, { userId: "user_1", sessionId: "session_1" })
    expect(mocks.advanceGeneration).toHaveBeenCalledWith(mocks.transactionClient, mocks.sessionFence, 1)
  })

  it("records the last opened session only when it belongs to the user", async () => {
    const { PATCH } = await import("./route")

    const res = await PATCH(getRequest() as never, params)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ id: "session_1" })
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "session_1", userId: "user_1" },
      data: { lastViewedAt: expect.any(Date) },
    })
  })

  it("does not record a session outside the current user", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 })
    const { PATCH } = await import("./route")

    const res = await PATCH(getRequest() as never, params)

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: "Session not found" })
  })

  it("does not delete a session outside the current user", async () => {
    mocks.lockSessionExit.mockResolvedValueOnce(null)
    const { DELETE } = await import("./route")

    const res = await DELETE(getRequest() as never, params)

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: "Session not found" })
    expect(mocks.deleteMany).not.toHaveBeenCalled()
    expect(mocks.advanceGeneration).not.toHaveBeenCalled()
  })

  it("preserves excluded and no-generation deletes without changing the route response", async () => {
    mocks.sessionFence = { ...mocks.sessionFence, status: "aborted", generation: null }
    mocks.lockSessionExit.mockResolvedValueOnce(mocks.sessionFence)
    const { DELETE } = await import("./route")

    const res = await DELETE(getRequest() as never, params)

    expect(res.status).toBe(204)
    expect(mocks.advanceGeneration).toHaveBeenCalledWith(mocks.transactionClient, mocks.sessionFence, 1)
  })

  it("returns 404 and skips invalidation when the delete CAS loses", async () => {
    mocks.deleteMany.mockResolvedValueOnce({ count: 0 })
    const { DELETE } = await import("./route")

    const res = await DELETE(getRequest() as never, params)

    expect(res.status).toBe(404)
    expect(mocks.advanceGeneration).toHaveBeenCalledWith(mocks.transactionClient, mocks.sessionFence, 0)
  })

  it("returns auth errors without querying sessions", async () => {
    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }))
    const { GET } = await import("./route")

    const res = await GET(getRequest() as never, params)

    expect(res.status).toBe(401)
    expect(mocks.findFirst).not.toHaveBeenCalled()
  })
})

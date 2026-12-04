import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  findFirst: vi.fn(),
  questionFindMany: vi.fn(),
  applicationTaskFindMany: vi.fn(),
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
    agentExecution: { findFirst: mocks.executionFindFirst },
  },
}))

vi.mock("@/lib/agent/control-plane/commands/root-task-history-session-invalidation", () => ({
  lockRootTaskHistorySessionExit: mocks.lockSessionExit,
  advanceRootTaskHistorySessionExitGeneration: mocks.advanceGeneration,
}))

function getRequest() {
  return new Request("http://localhost/api/agent/sessions/session_1")
}

const params = { params: Promise.resolve({ id: "session_1" }) }

describe("agent session detail API", () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset()
    mocks.findFirst.mockReset()
    mocks.questionFindMany.mockReset()
    mocks.applicationTaskFindMany.mockReset()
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
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = { agentSession: { deleteMany: mocks.deleteMany } }
      mocks.transactionClient = tx
      return callback(tx)
    })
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

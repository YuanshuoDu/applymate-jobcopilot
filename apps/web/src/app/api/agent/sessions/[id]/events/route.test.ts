import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requireAuthWithTenantContext: vi.fn(),
  featureEnabled: vi.fn(),
  findSession: vi.fn(),
  findEvents: vi.fn(),
  findAgentEvents: vi.fn(),
  findAgentItems: vi.fn(),
}))

vi.mock("@/lib/api-helpers", () => ({
  requireAuth: mocks.requireAuth,
  requireAuthWithTenantContext: mocks.requireAuthWithTenantContext,
  isErrorResponse: (val: unknown) => val instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
}))

vi.mock("@/lib/db", () => ({
  db: {
    agentSession: {
      findFirst: mocks.findSession,
    },
    agentEvent: {
      findMany: mocks.findAgentEvents,
    },
    agentItem: {
      findMany: mocks.findAgentItems,
    },
    agentTranscriptEvent: {
      findMany: mocks.findEvents,
    },
  },
}))

vi.mock("@/lib/runtime-feature-flags", () => ({
  isRuntimeAgentHarnessFeatureEnabled: mocks.featureEnabled,
}))

function getRequest(path = "", init?: RequestInit) {
  return new Request(`http://localhost/api/agent/sessions/session_1/events${path}`, init)
}

const params = { params: Promise.resolve({ id: "session_1" }) }

describe("agent session events API", () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset()
    mocks.requireAuthWithTenantContext.mockReset()
    mocks.featureEnabled.mockReset()
    mocks.findSession.mockReset()
    mocks.findEvents.mockReset()
    mocks.findAgentEvents.mockReset()
    mocks.findAgentItems.mockReset()
    mocks.requireAuth.mockResolvedValue({ userId: "user_1" })
    mocks.requireAuthWithTenantContext.mockImplementation(async (_request: unknown, handler: (userId: string) => Promise<Response>) => {
      const auth = await mocks.requireAuth(_request)
      return auth instanceof Response ? auth : handler(auth.userId)
    })
    mocks.featureEnabled.mockResolvedValue(false)
  })

  it("returns transcript events for an owned session", async () => {
    mocks.findSession.mockResolvedValueOnce({ id: "session_1" })
    mocks.findEvents.mockResolvedValueOnce([
      {
        id: "event_1",
        taskId: null,
        type: "orchestrator_plan",
        speaker: "Orchestrator",
        title: "Plan",
        body: "Run liveness first.",
        data: { gates: ["LivenessGate"] },
        durationMs: 1200,
        createdAt: new Date("2026-06-18T08:01:00Z"),
      },
    ])
    const { GET } = await import("./route")

    const res = await GET(getRequest() as never, params)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      events: [
        {
          id: "event_1",
          taskId: null,
          type: "orchestrator_plan",
          speaker: "Orchestrator",
          title: "Plan",
          body: "Run liveness first.",
          data: { gates: ["LivenessGate"] },
          durationMs: 1200,
          createdAt: "2026-06-18T08:01:00.000Z",
        },
      ],
    })
    expect(mocks.findSession).toHaveBeenCalledWith({
      where: { id: "session_1", userId: "user_1" },
      select: { id: true },
    })
    expect(mocks.requireAuthWithTenantContext).toHaveBeenCalledTimes(1)
    expect(mocks.findEvents).toHaveBeenCalledWith({
      where: { sessionId: "session_1" },
      orderBy: { createdAt: "asc" },
      take: 500,
      select: {
        id: true,
        taskId: true,
        type: true,
        speaker: true,
        title: true,
        body: true,
        data: true,
        durationMs: true,
        createdAt: true,
      },
    })
  })

  it("returns 404 without reading events when the session is not owned", async () => {
    mocks.findSession.mockResolvedValueOnce(null)
    const { GET } = await import("./route")

    const res = await GET(getRequest() as never, params)

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: "Session not found" })
    expect(mocks.findEvents).not.toHaveBeenCalled()
  })

  it("does not expose dual-write projector metadata to legacy clients", async () => {
    mocks.findSession.mockResolvedValueOnce({ id: "session_1" })
    mocks.findEvents.mockResolvedValueOnce([{
      id: "event_2",
      taskId: null,
      type: "job_results",
      speaker: "Analyst",
      title: "Jobs",
      body: "N26",
      data: { jobs: [{ id: "job_1" }], __agentHarnessV2: { eventId: "v2_event_2", opaque: false, wrapped: false } },
      durationMs: null,
      createdAt: new Date("2026-06-18T08:02:00Z"),
    }])
    const { GET } = await import("./route")

    const res = await GET(getRequest() as never, params)

    await expect(res.json()).resolves.toMatchObject({ events: [{ data: { jobs: [{ id: "job_1" }] } }] })
  })

  it("returns auth errors without querying", async () => {
    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }))
    const { GET } = await import("./route")

    const res = await GET(getRequest() as never, params)

    expect(res.status).toBe(401)
    expect(mocks.findSession).not.toHaveBeenCalled()
    expect(mocks.findEvents).not.toHaveBeenCalled()
  })

  it("serves V2 SSE from the durable cursor when the rollout flag is enabled", async () => {
    const controller = new AbortController()
    mocks.featureEnabled.mockResolvedValueOnce(true)
    mocks.findSession.mockResolvedValueOnce({ id: "session_1" })
    mocks.findAgentEvents.mockResolvedValueOnce([{
      id: "event_2",
      sessionId: "session_1",
      turnId: "turn_1",
      itemId: "item_1",
      taskId: null,
      sequence: BigInt(2),
      type: "item.completed",
      actor: "orchestrator",
      correlationId: "turn_1",
      causationId: null,
      idempotencyKey: null,
      payload: { text: "done", accessToken: "private" },
      createdAt: new Date(),
    }])
    mocks.findAgentItems.mockResolvedValueOnce([{ id: "item_1", type: "agent_message" }])
    const { GET } = await import("./route")

    const res = await GET(getRequest("?afterSequence=1", { signal: controller.signal }) as never, params)
    const reader = res.body?.getReader()
    const first = await reader?.read()
    const text = new TextDecoder().decode(first?.value)

    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    expect(text).toContain("event: item.completed")
    expect(text).toContain("id: 2")
    expect(text).toContain('"accessToken":"[REDACTED]"')
    expect(mocks.findAgentEvents).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", sequence: { gt: BigInt(1) } },
    }))
    expect(mocks.findAgentItems).toHaveBeenCalledWith({
      where: { sessionId: "session_1", id: { in: ["item_1"] } },
      select: { id: true, type: true },
    })

    controller.abort()
    await reader?.cancel()
  })

  it("filters private reconciliation receipts before V2 SSE delivery while advancing its cursor", async () => {
    const controller = new AbortController()
    const privateMarker = "private-reconciliation-payload-marker"
    mocks.featureEnabled.mockResolvedValueOnce(true)
    mocks.findSession.mockResolvedValueOnce({ id: "session_1" })
    mocks.findAgentEvents.mockResolvedValueOnce([
      {
        id: "private-reconciliation-event", sessionId: "session_1", turnId: "turn_1", itemId: null, taskId: "root_1",
        sequence: BigInt(2), type: "agent.plan.reconciliation", actor: "system", correlationId: "turn_1",
        causationId: null, idempotencyKey: "private-receipt-key",
        payload: { inputIds: [privateMarker], receiptVersion: privateMarker, rationale: privateMarker },
      },
      {
        id: "private-clarification-event", sessionId: "session_1", turnId: "turn_1", itemId: null, taskId: "root_1",
        sequence: BigInt(3), type: "agent.plan.clarification", actor: "orchestrator", correlationId: "turn_1",
        causationId: null, idempotencyKey: "private-clarification-key",
        payload: { steerInputIds: [privateMarker], questionText: privateMarker },
      },
      {
        id: "event_4", sessionId: "session_1", turnId: "turn_1", itemId: "item_1", taskId: null,
        sequence: BigInt(4), type: "item.completed", actor: "orchestrator", correlationId: "turn_1",
        causationId: null, idempotencyKey: null, payload: { text: "visible event" },
      },
    ])
    mocks.findAgentItems.mockResolvedValueOnce([{ id: "item_1", type: "agent_message" }])
    const { GET } = await import("./route")

    const response = await GET(getRequest("?afterSequence=1", { signal: controller.signal }) as never, params)
    const reader = response.body?.getReader()
    const text = new TextDecoder().decode((await reader?.read())?.value)

    expect(text).toContain("event: item.completed\nid: 4\n")
    expect(text).toContain("visible event")
    expect(text).not.toContain("agent.plan.reconciliation")
    expect(text).not.toContain("agent.plan.clarification")
    expect(text).not.toContain("private-reconciliation-event")
    expect(text).not.toContain("private-clarification-event")
    expect(text).not.toContain("private-receipt-key")
    expect(text).not.toContain("private-clarification-key")
    expect(text).not.toContain(privateMarker)
    expect(mocks.findAgentEvents).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", sequence: { gt: BigInt(1) } },
    }))
    expect(mocks.findAgentItems).toHaveBeenCalledWith({
      where: { sessionId: "session_1", id: { in: ["item_1"] } },
      select: { id: true, type: true },
    })

    controller.abort()
    await reader?.cancel()
  })

  it("rejects an invalid durable cursor before querying the session", async () => {
    mocks.featureEnabled.mockResolvedValueOnce(true)
    const { GET } = await import("./route")

    const res = await GET(getRequest("?afterSequence=not-a-sequence") as never, params)

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ error: { code: "invalid_after_sequence" } })
    expect(mocks.findSession).not.toHaveBeenCalled()
  })
})

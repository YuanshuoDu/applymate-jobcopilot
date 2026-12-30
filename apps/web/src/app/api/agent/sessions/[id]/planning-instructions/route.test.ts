import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(), list: vi.fn(), save: vi.fn(), edit: vi.fn(), revoke: vi.fn(),
}))
vi.mock("@/lib/api-helpers", () => ({ requireAuth: mocks.requireAuth, isErrorResponse: (value: unknown) => value instanceof Response }))
vi.mock("@/lib/db", () => ({ db: { $transaction: vi.fn() } }))
vi.mock("@/lib/agent/session/objective-planning-instruction", async () => {
  const actual = await vi.importActual<typeof import("@/lib/agent/session/objective-planning-instruction")>("@/lib/agent/session/objective-planning-instruction")
  return {
    ObjectivePlanningInstructionError: actual.ObjectivePlanningInstructionError,
    listObjectivePlanningInstructions: mocks.list,
    saveObjectivePlanningInstruction: mocks.save,
    editObjectivePlanningInstruction: mocks.edit,
    revokeObjectivePlanningInstruction: mocks.revoke,
  }
})

const context = { params: Promise.resolve({ id: "session-1" }) }
const request = (method: string, value?: unknown) => new Request("http://localhost/api/agent/sessions/session-1/planning-instructions", {
  method, ...(value === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) }),
})
const instruction = { id: "fact-1", sourceKind: "agent_input", sourceId: "input-1", sourceSessionId: "session-1", sourceText: "Use a concise plan",
  text: "Prefer concise plans", enabled: true, version: "2026-10-24T12:00:00.000Z", createdAt: "2026-10-24T12:00:00.000Z", updatedAt: "2026-10-24T12:00:00.000Z" }

describe("session planning-instructions API", () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset().mockResolvedValue({ userId: "owner-1" })
    mocks.list.mockReset().mockResolvedValue({ sources: [], instructions: [] })
    mocks.save.mockReset().mockResolvedValue(instruction)
    mocks.edit.mockReset().mockResolvedValue(instruction)
    mocks.revoke.mockReset().mockResolvedValue({ ...instruction, enabled: false })
  })

  it("lists owner-scoped sources and instructions without caching", async () => {
    const sources = [{ sourceKind: "task_mailbox", sourceId: "message-1", turnId: "turn-1", taskId: "task-1", attempt: 2,
      delivery: "follow_up", text: "Check the result", acceptedSequence: "9", createdAt: instruction.createdAt }]
    mocks.list.mockResolvedValueOnce({ sources, instructions: [instruction] })
    const { GET } = await import("./route")
    const response = await GET(request("GET") as never, context)
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(response.json()).resolves.toEqual({ sources, instructions: [instruction] })
    expect(mocks.list).toHaveBeenCalledWith(expect.anything(), { userId: "owner-1", sessionId: "session-1" })
  })

  it("passes only exact user-confirmed mutation fields with the authenticated owner", async () => {
    const { POST, PATCH, DELETE } = await import("./route")
    const postBody = { sourceKind: "agent_input", sourceId: "input-1", text: "Prefer concise plans", requestId: "request-1" }
    const post = await POST(request("POST", postBody) as never, context)
    expect(post.status).toBe(201)
    expect(post.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mocks.save).toHaveBeenCalledWith(expect.anything(), { userId: "owner-1", sessionId: "session-1" }, postBody)
    const mailboxBody = { sourceKind: "task_mailbox", sourceId: "message-1", text: "Check the main result", requestId: "request-2" }
    const mailboxPost = await POST(request("POST", mailboxBody) as never, context)
    expect(mailboxPost.status).toBe(201)
    expect(mocks.save).toHaveBeenCalledWith(expect.anything(), { userId: "owner-1", sessionId: "session-1" }, mailboxBody)
    const patchBody = { instructionId: "fact-1", expectedVersion: instruction.version, text: "Prefer short plans" }
    const patch = await PATCH(request("PATCH", patchBody) as never)
    expect(patch.status).toBe(200)
    expect(mocks.edit).toHaveBeenCalledWith(expect.anything(), "owner-1", patchBody)
    const deleteBody = { instructionId: "fact-1", expectedVersion: instruction.version }
    const deleted = await DELETE(request("DELETE", deleteBody) as never)
    expect(deleted.status).toBe(200)
    expect(mocks.revoke).toHaveBeenCalledWith(expect.anything(), "owner-1", deleteBody)
    for (const response of [post, patch, deleted]) expect(response.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("rejects extra selectors and malformed bodies before service calls", async () => {
    const { POST, PATCH, DELETE } = await import("./route")
    const post = await POST(request("POST", { sourceKind: "agent_input", sourceId: "input-1", text: "x", requestId: "request-1", userId: "foreign" }) as never, context)
    const legacy = await POST(request("POST", { sourceInputId: "input-1", text: "x", requestId: "request-1" }) as never, context)
    const patch = await PATCH(request("PATCH", { instructionId: "fact-1", expectedVersion: instruction.version, text: "x", purpose: "discovery" }) as never)
    const deleted = await DELETE(request("DELETE", { instructionId: "fact-1" }) as never)
    for (const response of [post, legacy, patch, deleted]) {
      expect(response.status).toBe(400)
      expect(response.headers.get("Cache-Control")).toBe("private, no-store")
      await expect(response.json()).resolves.toEqual({ error: "invalid_planning_instruction" })
    }
    expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.edit).not.toHaveBeenCalled(); expect(mocks.revoke).not.toHaveBeenCalled()
  })

  it("maps typed conflicts and hides unexpected storage failures", async () => {
    const { ObjectivePlanningInstructionError } = await import("@/lib/agent/session/objective-planning-instruction")
    mocks.save.mockRejectedValueOnce(new ObjectivePlanningInstructionError("planning_instruction_stale", 409))
      .mockRejectedValueOnce(new ObjectivePlanningInstructionError("planning_instruction_capacity_exceeded", 409))
      .mockRejectedValueOnce(new Error("PRIVATE_DATABASE_DETAIL"))
    const { POST } = await import("./route")
    const payload = { sourceKind: "agent_input", sourceId: "input-1", text: "Prefer concise plans", requestId: "request-1" }
    const stale = await POST(request("POST", payload) as never, context)
    expect(stale.status).toBe(409)
    await expect(stale.json()).resolves.toEqual({ error: "planning_instruction_stale" })
    const capacity = await POST(request("POST", payload) as never, context)
    expect(capacity.status).toBe(409)
    expect(capacity.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(capacity.json()).resolves.toEqual({ error: "planning_instruction_capacity_exceeded" })
    const unavailable = await POST(request("POST", payload) as never, context)
    expect(unavailable.status).toBe(503)
    const body = await unavailable.json()
    expect(body).toEqual({ error: "planning_instruction_unavailable" })
    expect(JSON.stringify(body)).not.toContain("PRIVATE_DATABASE_DETAIL")
  })

  it("does not call storage for an unauthenticated owner", async () => {
    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }))
    const { GET } = await import("./route")
    const response = await GET(request("GET") as never, context)
    expect(response.status).toBe(401)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mocks.list).not.toHaveBeenCalled()
  })
})

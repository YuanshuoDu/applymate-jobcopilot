import { beforeEach, describe, expect, it, vi } from "vitest"
import { AgentWaitError } from "@/lib/agent/broker/errors"
import { GET, POST } from "./route"

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requireAuthWithTenantContext: vi.fn(),
  decideApproval: vi.fn(),
  reissueApprovalNonce: vi.fn(),
}))

vi.mock("@/lib/api-helpers", () => ({
  requireAuth: mocks.requireAuth,
  requireAuthWithTenantContext: mocks.requireAuthWithTenantContext,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
}))
vi.mock("@/lib/db", () => ({ db: {} }))
vi.mock("@/lib/agent/broker/store", () => ({ decideApproval: mocks.decideApproval }))
vi.mock("@/lib/agent/approval/legacy-receipt", () => ({ reissueApprovalNonce: mocks.reissueApprovalNonce }))

const context = { params: Promise.resolve({ id: "session_1", approvalId: "approval_1" }) }

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/agent/sessions/session_1/approvals/approval_1", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
}

describe("approval decision command API", () => {
  beforeEach(() => {
    mocks.requireAuth.mockReset()
    mocks.requireAuthWithTenantContext.mockReset().mockImplementation(async (
      req: unknown,
      handler: (userId: string) => Promise<Response>,
    ) => {
      const auth = await mocks.requireAuth(req) as { userId: string } | Response
      return auth instanceof Response ? auth : handler(auth.userId)
    })
    mocks.decideApproval.mockReset()
    mocks.reissueApprovalNonce.mockReset()
    mocks.requireAuth.mockResolvedValue({ userId: "user_1" })
    mocks.decideApproval.mockResolvedValue({ waitKind: "approval", waitId: "approval_1", disposition: "resolved", status: "approved", turnId: "turn_1", itemId: "item_1", toolCallId: "call_1", nextTurnRevision: 6, sequence: "12" })
    mocks.reissueApprovalNonce.mockResolvedValue({ approvalId: "approval_1", receiptNonce: "nonce_1", scopeHash: "a".repeat(64), expiresAt: "2026-09-01T00:00:00.000Z" })
  })

  it("reissues a scoped nonce without exposing it in the transcript", async () => {
    const response = await GET(request({}) as never, context)

    expect(response.status).toBe(200)
    expect(mocks.requireAuthWithTenantContext).toHaveBeenCalledOnce()
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ approvalId: "approval_1", receiptNonce: "nonce_1" }))
    expect(mocks.reissueApprovalNonce).toHaveBeenCalledWith(expect.anything(), { approvalId: "approval_1", sessionId: "session_1", userId: "user_1" })
  })

  it("prevents caching a nonce refresh error response", async () => {
    mocks.reissueApprovalNonce.mockRejectedValueOnce(new Error("unavailable"))
    const response = await GET(request({}) as never, context)

    expect(response.status).toBe(409)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
  })

  it("returns the authenticated nonce refresh error without database work", async () => {
    const denied = Response.json({ error: "Unauthorized" }, { status: 401 })
    mocks.requireAuth.mockResolvedValueOnce(denied)
    const response = await GET(request({}) as never, context)

    expect(response.status).toBe(401)
    expect(mocks.requireAuthWithTenantContext).toHaveBeenCalledOnce()
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(mocks.reissueApprovalNonce).not.toHaveBeenCalled()
  })

  it("accepts a typed decision with the authenticated owner and expected revision", async () => {
    const response = await POST(request({ clientMessageId: "decision_1", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved" }) as never, context)

    expect(response.status).toBe(202)
    expect(mocks.requireAuthWithTenantContext).toHaveBeenCalledOnce()
    expect(mocks.decideApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sessionId: "session_1", userId: "user_1", waitId: "approval_1", expectedRevision: 5, decision: "approved" }))
  })

  it("passes a bounded receipt nonce to the canonical broker decision", async () => {
    const receiptNonce = "a".repeat(64)
    const response = await POST(request({ clientMessageId: "decision_receipt", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved", receiptNonce }) as never, context)

    expect(response.status).toBe(202)
    expect(mocks.decideApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      sessionId: "session_1", userId: "user_1", waitId: "approval_1", receiptNonce,
    }))
  })

  it("rejects empty or oversized receipt nonces before the broker", async () => {
    for (const receiptNonce of ["", "a".repeat(129), ` ${"a".repeat(64)} `]) {
      const response = await POST(request({ clientMessageId: "invalid_receipt", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved", receiptNonce }) as never, context)
      expect(response.status).toBe(422)
    }
    expect(mocks.decideApproval).not.toHaveBeenCalled()
  })

  it("rejects client-supplied ownership or payload fields before the broker", async () => {
    const response = await POST(request({ clientMessageId: "unsafe", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved", userId: "other", payload: { submit: true } }) as never, context)

    expect(response.status).toBe(422)
    expect(mocks.decideApproval).not.toHaveBeenCalled()
  })

  it("maps broker scope and revision conflicts", async () => {
    mocks.decideApproval.mockRejectedValueOnce(new AgentWaitError("wait_revision_mismatch", "stale", 409, { expected: 5, actual: 6 }))
    const response = await POST(request({ clientMessageId: "stale", expectedTurnId: "turn_1", expectedRevision: 5, decision: "rejected" }) as never, context)

    expect(response.status).toBe(409)
  })

  it("rejects unauthenticated decisions before the broker", async () => {
    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }))
    const response = await POST(request({ clientMessageId: "unauthorized", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved" }) as never, context)

    expect(response.status).toBe(401)
    expect(mocks.requireAuthWithTenantContext).toHaveBeenCalledOnce()
    expect(mocks.decideApproval).not.toHaveBeenCalled()
  })
})

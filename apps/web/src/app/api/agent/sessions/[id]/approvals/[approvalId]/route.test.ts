import { beforeEach, describe, expect, it, vi } from "vitest"
import { AgentWaitError } from "@/lib/agent/broker/errors"
import { ApprovalStoreError } from "@/lib/agent/approval/types"
import { parseApprovalDecision, parseQuestionAnswer } from "../../../wait-route-helpers"

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  decideApproval: vi.fn(),
  reissueApprovalNonce: vi.fn(),
  approvalFindFirst: vi.fn(),
}))

vi.mock("@/lib/api-helpers", () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
}))
vi.mock("@/lib/db", () => ({ db: { agentApproval: { findFirst: mocks.approvalFindFirst } } }))
vi.mock("@/lib/agent/broker/store", () => ({ decideApproval: mocks.decideApproval }))
vi.mock("@/lib/agent/approval/legacy-receipt", () => ({ reissueApprovalNonce: mocks.reissueApprovalNonce }))

const context = { params: Promise.resolve({ id: "session_1", approvalId: "approval_1" }) }

describe("bounded approval nonce parsing", () => {
  const command = { expectedTurnId: "turn", expectedRevision: 1, decision: "approved" }
  const header = new Request("http://localhost/", { headers: { "idempotency-key": "cmd" } })
  it("preserves a 128-character nonce and the existing nonce-free shape", () => {
    expect(parseApprovalDecision({ ...command, receiptNonce: "x".repeat(128) }, header))
      .toEqual({ clientMessageId: "cmd", ...command, receiptNonce: "x".repeat(128) })
    expect(parseApprovalDecision(command, header)).toEqual({ clientMessageId: "cmd", ...command })
  })
  it("does not accept an approval nonce in a question command", () => {
    expect(parseQuestionAnswer({ expectedTurnId: "turn", expectedRevision: 1, answer: "yes", receiptNonce: "nonce" }, header))
      .toBeInstanceOf(Response)
  })
})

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
    mocks.decideApproval.mockReset()
    mocks.reissueApprovalNonce.mockReset()
    mocks.approvalFindFirst.mockReset().mockResolvedValue(null)
    mocks.requireAuth.mockResolvedValue({ userId: "user_1" })
    mocks.decideApproval.mockResolvedValue({ waitKind: "approval", waitId: "approval_1", disposition: "resolved", status: "approved", turnId: "turn_1", itemId: "item_1", toolCallId: "call_1", nextTurnRevision: 6, sequence: "12" })
    mocks.reissueApprovalNonce.mockResolvedValue({ approvalId: "approval_1", receiptNonce: "nonce_1", scopeHash: "a".repeat(64), expiresAt: "2026-09-01T00:00:00.000Z" })
  })

  it("reissues a scoped nonce without exposing it in the transcript", async () => {
    const { GET } = await import("./route")
    const response = await GET(request({}) as never, context)

    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ approvalId: "approval_1", receiptNonce: "nonce_1" }))
    expect(mocks.reissueApprovalNonce).toHaveBeenCalledWith(expect.anything(), { approvalId: "approval_1", sessionId: "session_1", userId: "user_1" })
  }, 15_000)

  it("returns a stable retry signal only when the receipt is no longer pending", async () => {
    mocks.reissueApprovalNonce.mockRejectedValueOnce(new ApprovalStoreError("approval_not_approved", "Approval receipt is no longer pending"))
    const { GET } = await import("./route")
    const response = await GET(request({}) as never, context)

    expect(response.status).toBe(409)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    await expect(response.json()).resolves.toMatchObject({ error: { code: "approval_no_longer_pending" } })
  }, 15_000)

  it("accepts a typed decision with the authenticated owner and expected revision", async () => {
    mocks.approvalFindFirst.mockResolvedValue({ type: "review_application" })
    const { POST } = await import("./route")
    const response = await POST(request({ clientMessageId: "decision_1", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved" }) as never, context)

    expect(response.status).toBe(202)
    expect(mocks.decideApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sessionId: "session_1", userId: "user_1", waitId: "approval_1", expectedRevision: 5, decision: "approved" }), { rejectSubmitApproval: true })
  })

  it("passes the exact bounded Review receipt nonce to the canonical broker", async () => {
    mocks.approvalFindFirst.mockResolvedValue({ type: "review_application" })
    const { POST } = await import("./route")
    const response = await POST(request({ clientMessageId: "decision_1", expectedTurnId: "turn_1", expectedRevision: 5,
      decision: "approved", receiptNonce: "private-review-nonce" }) as never, context)
    expect(response.status).toBe(202)
    expect(mocks.decideApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sessionId: "session_1", userId: "user_1",
      waitId: "approval_1", receiptNonce: "private-review-nonce" }), { rejectSubmitApproval: true })
  })

  it("rejects malformed receipt nonces before looking up or deciding approval", async () => {
    const { POST } = await import("./route")
    for (const receiptNonce of ["", " leading", "trailing ", "x".repeat(129), null, 42]) {
      const response = await POST(request({ clientMessageId: "decision_1", expectedTurnId: "turn_1", expectedRevision: 5,
        decision: "approved", receiptNonce }) as never, context)
      expect(response.status).toBe(422)
    }
    expect(mocks.approvalFindFirst).not.toHaveBeenCalled()
    expect(mocks.decideApproval).not.toHaveBeenCalled()
  })

  it("rejects submit approval before the broker decision or outbox path", async () => {
    mocks.approvalFindFirst.mockResolvedValue({ type: "submit_application" })
    const { POST } = await import("./route")
    const response = await POST(request({ clientMessageId: "wrong-route", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved", receiptNonce: "valid-nonce" }) as never, context)

    expect(response.status).toBe(409)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(mocks.approvalFindFirst).toHaveBeenCalledWith({ where: { id: "approval_1", sessionId: "session_1", userId: "user_1" }, select: { type: true } })
    expect(mocks.decideApproval).not.toHaveBeenCalled()
  })

  it("passes a transactional submit guard when the pre-read misses", async () => {
    mocks.approvalFindFirst.mockResolvedValue(null)
    mocks.decideApproval.mockRejectedValue(new AgentWaitError("wait_scope_mismatch", "Submission approval must use the application action route", 409))
    const { POST } = await import("./route")
    const response = await POST(request({ clientMessageId: "race", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved", receiptNonce: "valid-nonce" }) as never, context)

    expect(response.status).toBe(409)
    expect(mocks.decideApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ waitId: "approval_1", decision: "approved", receiptNonce: "valid-nonce" }), { rejectSubmitApproval: true })
  })

  it("rejects client-supplied ownership or payload fields before the broker", async () => {
    const { POST } = await import("./route")
    const response = await POST(request({ clientMessageId: "unsafe", expectedTurnId: "turn_1", expectedRevision: 5, decision: "approved", userId: "other", payload: { submit: true } }) as never, context)

    expect(response.status).toBe(422)
    expect(mocks.decideApproval).not.toHaveBeenCalled()
  })

  it("maps broker scope and revision conflicts", async () => {
    mocks.decideApproval.mockRejectedValueOnce(new AgentWaitError("wait_revision_mismatch", "stale", 409, { expected: 5, actual: 6 }))
    const { POST } = await import("./route")
    const response = await POST(request({ clientMessageId: "stale", expectedTurnId: "turn_1", expectedRevision: 5, decision: "rejected" }) as never, context)

    expect(response.status).toBe(409)
  })
})

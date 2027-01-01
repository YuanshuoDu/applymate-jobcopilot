import { beforeEach, describe, expect, it, vi } from "vitest"

const replay = vi.hoisted(() => ({ verify: vi.fn() }))

vi.mock("@/lib/agent/approval/decision", () => ({ verifyWorkbenchSubmitReplay: replay.verify }))

import {
  readWorkbenchApprovalFence,
  parseWorkbenchApprovalRequest,
  verifyWorkbenchSubmitReplayFence,
  workbenchFenceMatchesAction,
  workbenchFenceMatchesApproval,
} from "./workbench-approval-fence"

const fence = { expectedTurnId: "turn-1", expectedRevision: 7 }
function readAction(value: unknown): { type: string; approvalId?: string; reviewedSourceTurnId?: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as Record<string, unknown>).type !== "string") return null
  const row = value as Record<string, unknown>
  if (row.type !== "approval_response" && row.type !== "message") return null
  return { type: row.type as string, ...(typeof row.approvalId === "string" ? { approvalId: row.approvalId } : {}),
    ...(typeof row.reviewedSourceTurnId === "string" ? { reviewedSourceTurnId: row.reviewedSourceTurnId } : {}) }
}

describe("Workbench approval fence", () => {
  beforeEach(() => replay.verify.mockReset().mockResolvedValue(true))

  it("keeps absent scope compatible and validates an exact nonempty Turn and safe revision", () => {
    expect(readWorkbenchApprovalFence({ type: "approval_response" })).toBeNull()
    expect(readWorkbenchApprovalFence(fence)).toEqual(fence)
    expect(readWorkbenchApprovalFence({ expectedTurnId: "turn-1", expectedRevision: Number.MAX_SAFE_INTEGER })).toBe(false)
    expect(readWorkbenchApprovalFence({ expectedTurnId: " turn-1", expectedRevision: 7 })).toBe(false)
    expect(readWorkbenchApprovalFence({ expectedTurnId: "turn-1" })).toBe(false)
  })

  it("requires a receipt action and exact submit approval when a Workbench fence is present", () => {
    expect(workbenchFenceMatchesAction(null, { type: "message" })).toBe(true)
    expect(workbenchFenceMatchesAction(fence, { type: "approval_response", approvalId: "approval-1" })).toBe(true)
    expect(workbenchFenceMatchesAction(fence, { type: "approval_response" })).toBe(false)
    expect(workbenchFenceMatchesAction(fence, { type: "message", approvalId: "approval-1" })).toBe(false)

    expect(workbenchFenceMatchesApproval(fence, { type: "submit_application", turnId: "turn-1" }, "approved")).toBe(true)
    expect(workbenchFenceMatchesApproval(fence, { type: "submit_application", turnId: "turn-2" }, "approved")).toBe(false)
    expect(workbenchFenceMatchesApproval(fence, { type: "review_application", turnId: "turn-1" }, "approved")).toBe(false)
    expect(workbenchFenceMatchesApproval(fence, { type: "submit_application", turnId: "turn-1" }, "cancelled")).toBe(false)
  })

  it("preserves closed request errors while returning a parsed action and optional fence", () => {
    expect(parseWorkbenchApprovalRequest({ type: "unsupported" }, readAction)).toMatchObject({ ok: false, status: 400 })
    expect(parseWorkbenchApprovalRequest({ expectedTurnId: "turn-1", expectedRevision: 7, type: "message" }, readAction))
      .toMatchObject({ ok: false, status: 422 })
    expect(parseWorkbenchApprovalRequest({ type: "approval_response", reviewedSourceTurnId: "source-1" }, readAction))
      .toMatchObject({ ok: false, status: 400 })
    expect(parseWorkbenchApprovalRequest({ ...fence, type: "approval_response", approvalId: "approval-1", decision: "approved" }, readAction))
      .toMatchObject({ ok: true, fence, action: { approvalId: "approval-1" } })
  })

  it("checks the exact durable replay identity and fails closed on read errors", async () => {
    const db = {} as Parameters<typeof verifyWorkbenchSubmitReplayFence>[0]
    await expect(verifyWorkbenchSubmitReplayFence(db, {
      fence, sessionId: "session-1", userId: "user-1", approvalId: "approval-1", nonce: "nonce-1",
    })).resolves.toBe(true)
    expect(replay.verify).toHaveBeenCalledWith(db, {
      sessionId: "session-1", userId: "user-1", approvalId: "approval-1", nonce: "nonce-1",
      turnId: "turn-1", expectedRevision: 7,
    })

    replay.verify.mockRejectedValueOnce(new Error("unavailable"))
    await expect(verifyWorkbenchSubmitReplayFence(db, {
      fence, sessionId: "session-1", userId: "user-1", approvalId: "approval-1", nonce: "nonce-1",
    })).resolves.toBe(false)
    replay.verify.mockClear()
    await expect(verifyWorkbenchSubmitReplayFence(db, {
      fence: null, sessionId: "session-1", userId: "user-1", approvalId: "approval-1", nonce: "nonce-1",
    })).resolves.toBe(true)
    expect(replay.verify).not.toHaveBeenCalled()
  })
})

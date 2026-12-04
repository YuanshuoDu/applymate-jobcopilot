import type { Prisma } from "@prisma/client"
import { hashApprovalNonce } from "@jobcopilot/agent-protocol"
import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

const classification = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock("./reviewed-fill-source-binding", () => ({ classifyReviewedFillReplayBinding: classification.read }))
import { exactReviewedApprovalReplay } from "./reviewed-fill-handoff-outbox"
import type { ApprovalDecisionInput, WaitCommandResult } from "../broker/types"

const nonce = "synthetic-review-nonce"
async function fixture(decision: "approved" | "rejected" = "approved") {
  const input: ApprovalDecisionInput = { userId: "user-1", sessionId: "session-1", waitId: "reviewed-application-review:turn-1",
    expectedTurnId: "turn-1", expectedRevision: 4, clientMessageId: "decision-1", decision, receiptNonce: nonce }
  const itemId = `agent-wait:approval:${input.waitId}`
  const approval = { id: input.waitId, userId: input.userId, sessionId: input.sessionId, turnId: input.expectedTurnId,
    taskId: "task-1", jobId: "job-1", toolCallId: "review_application:turn-1", type: "review_application",
    status: decision, nonceHash: await hashApprovalNonce(nonce) }
  const duplicate: WaitCommandResult = { waitKind: "approval", waitId: input.waitId, itemId, turnId: input.expectedTurnId,
    toolCallId: approval.toolCallId, disposition: "duplicate", status: decision, nextTurnRevision: 5, sequence: "21" }
  const event = { sessionId: input.sessionId, turnId: input.expectedTurnId, itemId, taskId: approval.taskId,
    type: "approval.resolved", actor: "user", correlationId: input.waitId, causationId: itemId,
    idempotencyKey: `agent-wait-command:${input.clientMessageId}`, sequence: BigInt(21),
    payload: { waitKind: "approval", waitId: input.waitId, itemId, turnId: input.expectedTurnId,
      toolCallId: approval.toolCallId, status: decision, nextTurnRevision: 5, answerAvailable: false } }
  const handoff = buildReviewedFillHandoffOutboxData({ userId: input.userId, sessionId: input.sessionId,
    approvalId: input.waitId, applicationTaskId: approval.taskId, predecessorTurnId: input.expectedTurnId })
  if (!handoff) throw new Error("fixture handoff invalid")
  const row = { id: "outbox-1", ...handoff }, events = [event], outbox = decision === "approved" ? [row] : []
  const tx = { agentApproval: { findFirst: vi.fn(async () => approval) },
    agentEvent: { findMany: vi.fn(async () => events) }, agentOutbox: { findMany: vi.fn(async () => outbox) } }
  const execute = (fence = true) => exactReviewedApprovalReplay(tx as unknown as Prisma.TransactionClient, input, duplicate, fence)
  return { input, approval, duplicate, event, events, outbox, row, tx, execute }
}

beforeEach(() => classification.read.mockReset().mockResolvedValue("reviewed"))

describe("exact reviewed approval replay", () => {
  it("acknowledges the same owner, decision, nonce, event and persisted handoff", async () => {
    const state = await fixture()
    await expect(state.execute()).resolves.toBe(true)
    expect(classification.read).toHaveBeenCalledWith(state.tx, expect.objectContaining({ approvalId: state.input.waitId,
      userId: state.input.userId, sessionId: state.input.sessionId, reviewTurnId: state.input.expectedTurnId }))
    expect(state.tx.agentEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2 }))
    expect(state.tx.agentOutbox.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2 }))
  })

  it.each(["wrong nonce", "wrong owner", "wrong decision", "wrong turn", "wrong revision", "no fence", "unavailable"])(
    "rejects %s before acknowledging a reviewed replay", async reason => {
      const state = await fixture()
      if (reason === "wrong nonce") state.input.receiptNonce = "other"
      if (reason === "wrong owner") state.approval.userId = "other"
      if (reason === "wrong decision") state.approval.status = "rejected"
      if (reason === "wrong turn") state.approval.turnId = "other"
      if (reason === "wrong revision") state.duplicate.nextTurnRevision = 6
      if (reason === "unavailable") classification.read.mockResolvedValue("unavailable")
      await expect(state.execute(reason !== "no fence")).resolves.toBe(false)
    },
  )

  it.each(["missing", "duplicate", "foreign session", "foreign task", "wrong item", "wrong actor", "wrong status", "wrong sequence", "extra payload"])(
    "rejects %s decision event", async reason => {
      const state = await fixture()
      if (reason === "missing") state.events.length = 0
      if (reason === "duplicate") state.events.push({ ...state.event })
      if (reason === "foreign session") state.event.sessionId = "other"
      if (reason === "foreign task") state.event.taskId = "other"
      if (reason === "wrong item") state.event.itemId = "other"
      if (reason === "wrong actor") state.event.actor = "worker"
      if (reason === "wrong status") state.event.payload.status = "rejected"
      if (reason === "wrong sequence") state.event.sequence = BigInt(22)
      if (reason === "extra payload") Object.assign(state.event.payload, { raw: "private" })
      await expect(state.execute()).resolves.toBe(false)
    },
  )

  it.each(["missing", "duplicate", "wrong topic", "wrong session", "foreign owner", "extra field"])(
    "rejects %s handoff outbox", async reason => {
      const state = await fixture()
      if (reason === "missing") state.outbox.length = 0
      if (reason === "duplicate") state.outbox.push({ ...state.row })
      if (reason === "wrong topic") Object.assign(state.row, { topic: "other" })
      if (reason === "wrong session") Object.assign(state.row, { aggregateId: "other" })
      if (reason === "foreign owner") Object.assign(state.row.payload, { userId: "other" })
      if (reason === "extra field") Object.assign(state.row.payload, { content: "private" })
      await expect(state.execute()).resolves.toBe(false)
    },
  )

  it("accepts an exact rejection only when no handoff exists", async () => {
    const state = await fixture("rejected")
    await expect(state.execute()).resolves.toBe(true)
    state.outbox.push(state.row)
    await expect(state.execute()).resolves.toBe(false)
  })

  it("preserves legacy replay without requiring a reviewed handoff", async () => {
    const state = await fixture()
    classification.read.mockResolvedValue("legacy")
    state.events.length = 0; state.outbox.length = 0
    await expect(state.execute(false)).resolves.toBe(true)
    expect(state.tx.agentEvent.findMany).not.toHaveBeenCalled()
    expect(state.tx.agentOutbox.findMany).not.toHaveBeenCalled()
  })
})

import { describe, expect, it, vi } from "vitest"
import type { PrismaClient } from "@prisma/client"

import { answerQuestion, createQuestionWait, decideApproval } from "./store"
import { redactSensitiveValue } from "@jobcopilot/shared"
import { projectApprovalLedgerRow } from "@/components/agent-workspace/v2/approval-ledger-parser"
import { createApprovalLedgerState, reduceApprovalLedger, selectApprovalLedgerProjection } from "@/components/agent-workspace/v2/approval-ledger-view"
import { normalizeTimelineEvent } from "@/components/agent-workspace/v2/timeline-event-normalizer"

const sourceFence = vi.hoisted(() => ({ acquire: vi.fn(async (_tx: unknown, _users: readonly string[]) => undefined) }))
const reviewDecision = vi.hoisted(() => ({ read: vi.fn(async () => ({ status: "legacy" as const })) }))
vi.mock("../source-material-fence", () => ({ acquireSourceMaterialFence: sourceFence.acquire }))
vi.mock("../approval/reviewed-application-review-decision", () => ({ readReviewedApplicationReviewDecision: reviewDecision.read }))

type Row = Record<string, any> // Test fixture rows mirror Prisma JSON records.

function fakeDb(taskId: string | null = null) {
  const turn: Row = { id: "turn_1", status: "in_progress", revision: 4 }
  const item: Row = {
    id: "agent-wait:question:question_1", status: "started", revision: 0,
    content: { waitKind: "question", questionId: "question_1", toolCallId: "call_1", stage: "profile", question: "Work authorisation?", options: [{ value: "yes", label: "Yes" }], answerAvailable: false },
  }
  const approval: Row = {
    id: "approval_1", sessionId: "session_1", userId: "user_1", turnId: "turn_1", taskId, toolCallId: "call_approval", type: "submit_application",
    status: "pending", revision: 4, scopeHash: "scope_hash", nonceHash: "nonce_hash", expiresAt: new Date("2026-09-02T00:00:00.000Z"),
  }
  const events: Row[] = []
  const taskEvents: Row[] = []
  const outbox: Row[] = []
  const tx = {
    $queryRaw: vi.fn(async (query: unknown) => {
      const strings = (query as { strings?: readonly string[] }).strings ?? []
      const sql = strings.join(" ")
      if (sql.includes('FROM "agent_sessions"')) return [{ id: "session_1" }]
      if (sql.includes('FROM "agent_events"')) return [{ hasRequest: true, hasRevision: false }]
      return [{ eventSequence: BigInt(9) }]
    }),
    agentTurn: {
      findFirst: vi.fn(async () => ({ ...turn })),
      updateMany: vi.fn(async ({ where }: { where: Row }) => {
        if (where.revision !== turn.revision || where.id !== turn.id) return { count: 0 }
        turn.revision += 1
        if (where.status !== "waiting_for_user" && where.status !== "waiting_for_approval") turn.status = "waiting_for_user"
        return { count: 1 }
      }),
    },
    agentItem: {
      create: vi.fn(async ({ data }: { data: Row }) => { Object.assign(item, data); return data }),
      findFirst: vi.fn(async () => item),
      updateMany: vi.fn(async ({ data }: { data: Row }) => { Object.assign(item, data); item.status = "completed"; item.revision += 1; return { count: 1 } }),
      findMany: vi.fn(async () => []),
    },
    agentApproval: {
      findFirst: vi.fn(async () => approval),
      updateMany: vi.fn(async ({ data }: { where: Row; data: Row }) => { Object.assign(approval, data); return { count: 1 } }),
    },
    applicationTaskEvent: { findMany: vi.fn(async ({ where, take }: { where: Row; take: number }) => taskEvents.filter(event =>
      event.taskId === where.taskId && event.type === where.type && event.data?.[where.data.path[0]] === where.data.equals).slice(0, take)) },
    agentEvent: {
      findFirst: vi.fn(async ({ where }: { where: Row }) => events.find((event) => event.sessionId === where.sessionId && event.idempotencyKey === where.idempotencyKey) ?? null),
      create: vi.fn(async ({ data }: { data: Row }) => { const event = { ...data, id: data.id ?? `event_${events.length + 1}`, sequence: BigInt(events.length + 10) }; events.push(event); return event }),
    },
    agentOutbox: { create: vi.fn(async ({ data }: { data: Row }) => { outbox.push(data); return data }) },
  }
  const db = { $transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) } as unknown as PrismaClient
  return { db, tx, turn, item, approval, events, taskEvents, outbox, approvalUpdateMany: tx.agentApproval.updateMany }
}

describe("Agent wait broker", () => {
  it("projects a question as a durable wait without creating another Turn", async () => {
    const fake = fakeDb()
    const result = await createQuestionWait(fake.db, {
      questionId: "question_1", sessionId: "session_1", userId: "user_1", turnId: "turn_1", toolCallId: "call_1",
      stage: "profile", question: "Work authorisation?", options: [{ value: "yes", label: "Yes" }], expectedTurnRevision: 4,
    })

    expect(result).toEqual({ itemId: "agent-wait:question:question_1", turnRevision: 5 })
    expect(fake.tx.agentTurn.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "waiting_for_user" }) }))
    expect(fake.tx.agentTurn.findFirst).toHaveBeenCalledTimes(1)
  })

  it("answers the original question, wakes the same Turn, and keeps raw answer out of facts", async () => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_user"
    fake.turn.revision = 5
    const result = await answerQuestion(fake.db, {
      waitId: "question_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "answer_1", answer: "yes",
    })

    expect(result).toMatchObject({ disposition: "resolved", status: "answered", turnId: "turn_1", toolCallId: "call_1", nextTurnRevision: 6 })
    expect(fake.item.content.answer).toBe("yes")
    expect(JSON.stringify(fake.events.map((event) => event.payload))).not.toContain("yes")
    expect(JSON.stringify(fake.outbox)).not.toContain("yes")
    expect(fake.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "question.answered", taskId: null }),
      expect.objectContaining({ type: "turn.wakeup", taskId: null }),
    ]))
    expect(fake.outbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ topic: "agent.session.event", payload: expect.objectContaining({ type: "question.answered", taskId: null }) }),
      expect.objectContaining({ topic: "agent.turn.wakeup", payload: expect.objectContaining({ type: "turn.wakeup", taskId: null }) }),
    ]))
  })

  it("returns an idempotent duplicate and does not attempt a second answer", async () => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_user"
    fake.turn.revision = 5
    const first = await answerQuestion(fake.db, {
      waitId: "question_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "answer_retry", answer: "yes",
    })
    const second = await answerQuestion(fake.db, {
      waitId: "question_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "answer_retry", answer: "yes",
    })

    expect(first.disposition).toBe("resolved")
    expect(second).toMatchObject({ disposition: "duplicate", sequence: first.sequence, turnId: "turn_1" })
    expect(fake.tx.agentItem.updateMany).toHaveBeenCalledTimes(1)
  })

  it("does not acknowledge an idempotency key whose durable resolution belongs to another Session", async () => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_user"
    fake.turn.revision = 5
    const request = {
      waitId: "question_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "answer_cross_session", answer: "yes",
    }
    await answerQuestion(fake.db, request)
    fake.events[0]!.sessionId = "another_session"

    await expect(answerQuestion(fake.db, request)).rejects.toMatchObject({ code: "wait_revision_mismatch" })
    expect(fake.tx.agentItem.updateMany).toHaveBeenCalledTimes(1)
  })

  it.each(["event Turn", "event Item", "wait kind", "wait ID"])("rejects a duplicate whose durable %s differs", async mismatch => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_user"
    fake.turn.revision = 5
    const request = {
      waitId: "question_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "answer_scope_replay", answer: "yes",
    }
    await answerQuestion(fake.db, request)
    if (mismatch === "event Turn") fake.events[0]!.turnId = "another_turn"
    if (mismatch === "event Item") fake.events[0]!.itemId = "another_item"
    if (mismatch === "wait kind") fake.events[0]!.payload.waitKind = "approval"
    if (mismatch === "wait ID") fake.events[0]!.payload.waitId = "another_wait"

    await expect(answerQuestion(fake.db, request)).rejects.toMatchObject({ code: "wait_not_pending" })
    expect(fake.tx.agentItem.updateMany).toHaveBeenCalledTimes(1)
  })

  it("requires a marked review approval replay to carry the exact same durable decision", async () => {
    const fake = fakeDb("application_task_1")
    fake.approval.id = "reviewed-application-review:turn_1"
    fake.approval.type = "review_application"
    fake.approval.status = "approved"
    fake.approval.jobId = "job_1"
    fake.approval.toolCallId = "review_application:turn_1"
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    const itemId = "agent-wait:approval:" + fake.approval.id
    fake.item.id = itemId
    fake.item.content = { waitKind: "approval", approvalId: fake.approval.id, toolCallId: "review_application:turn_1", scopeHash: "scope_hash" }
    const request = {
      waitId: fake.approval.id, sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "approval_decision_replay", decision: "approved" as const, now: new Date("2026-09-01T00:00:00.000Z"),
    }
    fake.events.push({ sessionId: "session_1", turnId: "turn_1", itemId, taskId: "application_task_1", type: "approval.resolved", actor: "user",
      correlationId: request.waitId, causationId: itemId, idempotencyKey: "agent-wait-command:" + request.clientMessageId,
      sequence: BigInt(10), payload: { waitKind: "approval", waitId: request.waitId, itemId, turnId: "turn_1",
        toolCallId: "review_application:turn_1", status: "approved", nextTurnRevision: 6, answerAvailable: false } })
    fake.taskEvents.push({ taskId: "application_task_1", type: "reviewed_material_source_bound", actor: "user",
      body: "Reviewed material source bound.", data: {
        schemaVersion: "agent-harness.v2.reviewed-material-source-binding.v1", approvalId: request.waitId,
        reviewTurnId: "turn_1", applicationTaskId: "application_task_1", userId: "user_1", sessionId: "session_1",
        jobId: "job_1", sourceTurnId: "source_turn_1",
      } })

    await expect(decideApproval(fake.db, { ...request, requestedSourceTurnId: "source_turn_1" })).resolves.toMatchObject({ disposition: "duplicate", status: "approved" })

    await expect(decideApproval(fake.db, { ...request, decision: "rejected" })).rejects.toMatchObject({ code: "wait_not_pending" })
    await expect(decideApproval(fake.db, { ...request, requestedSourceTurnId: "other_source" })).rejects.toMatchObject({ code: "wait_not_pending" })
    expect(fake.tx.agentItem.updateMany).not.toHaveBeenCalled()
    expect(fake.tx.agentApproval.updateMany).not.toHaveBeenCalled()
  })

  it("acknowledges an ordinary approved replay after its receipt is consumed", async () => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    const request = { waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "ordinary_approval_retry", decision: "approved" as const, now: new Date("2026-09-01T00:00:00.000Z") }
    const first = await decideApproval(fake.db, request)
    fake.approval.status = "consumed"

    await expect(decideApproval(fake.db, request)).resolves.toMatchObject({ disposition: "duplicate", sequence: first.sequence, status: "approved" })
    expect(fake.tx.agentApproval.updateMany).toHaveBeenCalledTimes(1)
  })

  it("applies the submit route and nonce guards to a prior canonical decision without another wake", async () => {
    const fake = fakeDb("task_approval")
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    const request = { waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1",
      expectedRevision: 5, clientMessageId: "prior_submit", decision: "approved" as const, now: new Date("2026-09-01T00:00:00.000Z") }
    const receiptFence = { type: "submit_application" as const, scopeHash: "scope_hash", nonceHash: "nonce_hash" }
    const first = await decideApproval(fake.db, request, { receiptFence })
    await expect(decideApproval(fake.db, request, { receiptFence })).resolves.toMatchObject({ disposition: "duplicate", sequence: first.sequence })
    await expect(decideApproval(fake.db, request, { rejectSubmitApproval: true })).rejects.toMatchObject({ code: "wait_scope_mismatch" })
    await expect(decideApproval(fake.db, request, { receiptFence: { ...receiptFence, nonceHash: "different" } }))
      .rejects.toMatchObject({ code: "wait_scope_mismatch" })
    expect(fake.approvalUpdateMany).toHaveBeenCalledOnce()
    expect(fake.events.map(event => event.type)).toEqual(["approval.resolved", "turn.wakeup"])
    expect(fake.outbox.map(event => event.topic)).toEqual(["agent.session.event", "agent.turn.wakeup"])
  })

  it.each([
    { decision: "approved" as const, taskId: "task_approval" },
    { decision: "rejected" as const, taskId: "task_approval" },
    { decision: "approved" as const, taskId: null },
    { decision: "rejected" as const, taskId: null },
  ])("resolves a scoped $decision approval with persisted task lineage $taskId", async ({ decision, taskId }) => {
    const fake = fakeDb(taskId)
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.status = "started"
    fake.item.revision = 0
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    const result = await decideApproval(fake.db, {
      waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: `approval_1_${decision}_${taskId ?? "turn"}`, decision, now: new Date("2026-09-01T00:00:00.000Z"),
    })

    expect(result).toMatchObject({ status: decision, turnId: "turn_1", toolCallId: "call_approval" })
    expect(fake.approval.status).toBe(decision)
    expect(fake.turn.id).toBe("turn_1")
    expect(fake.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "approval.resolved", taskId }),
      expect.objectContaining({ type: "turn.wakeup", taskId: null }),
    ]))
    expect(fake.outbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ topic: "agent.session.event", payload: expect.objectContaining({ type: "approval.resolved", taskId }) }),
      expect.objectContaining({ topic: "agent.turn.wakeup", payload: expect.objectContaining({ type: "turn.wakeup", taskId: null }) }),
    ]))

    const persisted = fake.events.find((event) => event.type === "approval.resolved")
    expect(persisted?.payload).toMatchObject({ status: decision, answerAvailable: false })
    const persistedOutbox = fake.outbox.find((event) => event.topic === "agent.session.event" && event.payload.type === "approval.resolved")
    expect(persistedOutbox?.payload.payload).toMatchObject({ status: decision, answerAvailable: false })
    const timelineRow = persisted && {
      id: persisted.id,
      sessionId: persisted.sessionId,
      turnId: persisted.turnId,
      itemId: persisted.itemId,
      taskId: persisted.taskId,
      sequence: persisted.sequence,
      type: persisted.type,
      actor: persisted.actor,
      payload: persisted.payload,
    }
    const timeline = timelineRow && projectApprovalLedgerRow(timelineRow, "session_1", value => redactSensitiveValue(value, null, 0, 6))
    expect(timeline?.payload).toMatchObject({ status: decision, answerAvailable: false })
    const requested = normalizeTimelineEvent({
      schemaVersion: "agent-harness.v2", id: "request_1", sessionId: "session_1", turnId: "turn_1", itemId: null, taskId,
      type: "approval.requested", actor: "orchestrator", sequence: "9",
      payload: { approvalId: "approval_1", action: "submit_application", revision: 4, scopeHash: `sha256:${"a".repeat(64)}` },
    })
    const resolved = timeline && normalizeTimelineEvent(timeline)
    expect(requested).not.toBeNull()
    expect(resolved).not.toBeNull()
    let state = reduceApprovalLedger(createApprovalLedgerState("session_1"), requested)
    state = reduceApprovalLedger(state, resolved)
    expect(selectApprovalLedgerProjection(state)).toMatchObject({ pendingCount: 0, approvals: [{ status: decision }] })
  })

  it("fails closed when the submit nonce rotates between validation and decision CAS", async () => {
    const fake = fakeDb("application_task_1")
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.status = "started"
    fake.item.revision = 0
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }
    fake.approvalUpdateMany.mockImplementationOnce(async ({ where, data }: { where: Row; data: Row }) => {
      fake.approval.scopeHash = "rotated_scope"
      fake.approval.nonceHash = "rotated_nonce"
      if (where.scopeHash !== fake.approval.scopeHash || where.nonceHash !== fake.approval.nonceHash) return { count: 0 }
      Object.assign(fake.approval, data)
      return { count: 1 }
    })

    await expect(decideApproval(fake.db, {
      waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "legacy-approval:approval_1:approved", decision: "approved", now: new Date("2026-09-01T00:00:00.000Z"),
    }, { receiptFence: { type: "submit_application", scopeHash: "scope_hash", nonceHash: "nonce_hash" } })).rejects.toMatchObject({ code: "wait_not_pending" })

    expect(fake.approvalUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ type: "submit_application", scopeHash: "scope_hash", nonceHash: "nonce_hash" }) }))
    expect(fake.turn.revision).toBe(5)
    expect(fake.item.status).toBe("started")
    expect(fake.events).toHaveLength(0)
    expect(fake.outbox).toHaveLength(0)
  })

  it("rejects a generic submit approval found inside the broker transaction", async () => {
    const fake = fakeDb()
    fake.turn.status = "waiting_for_approval"
    fake.turn.revision = 5
    fake.item.id = "agent-wait:approval:approval_1"
    fake.item.status = "started"
    fake.item.revision = 0
    fake.item.content = { waitKind: "approval", approvalId: "approval_1", toolCallId: "call_approval", scopeHash: "scope_hash" }

    await expect(decideApproval(fake.db, {
      waitId: "approval_1", sessionId: "session_1", userId: "user_1", expectedTurnId: "turn_1", expectedRevision: 5,
      clientMessageId: "generic-submit-guard", decision: "approved", now: new Date("2026-09-01T00:00:00.000Z"),
    }, { rejectSubmitApproval: true })).rejects.toMatchObject({ code: "wait_scope_mismatch" })

    expect(fake.approvalUpdateMany).not.toHaveBeenCalled()
    expect(fake.events).toHaveLength(0)
    expect(fake.outbox).toHaveLength(0)
  })
})

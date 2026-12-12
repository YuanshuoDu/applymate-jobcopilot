import type { PrismaClient } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope } from "@jobcopilot/agent-protocol"
import { hashAgentReceiptValue, REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA } from "@jobcopilot/shared"
import { describe, expect, it, vi } from "vitest"

import { waitItemId } from "../broker/item-ids"
import { decideApproval } from "../broker/store"
import { resolveWorkbenchApprovalAtRevision } from "./legacy-receipt"
import { protocolScope } from "./types"
import {
  createWorkbenchSubmitEnqueueCapability,
  parseWorkbenchSubmitEnqueueHandoff,
  verifyWorkbenchSubmitApproval,
  type WorkbenchSubmitApprovalInput,
} from "./workbench-submit-enqueue-handoff"

type Row = Record<string, unknown>
type Clause = { where: Row }
type Write = Clause & { data: Row }
const topic = "application.submit.enqueue-handoff.v1"
const schemaVersion = "agent-harness.v2.workbench-submit-enqueue-handoff.v1"
const userId = "owner_1", sessionId = "session_1", fillTurnId = "fill_1", jobId = "job_1"
const applicationTaskId = "application_1", rootTaskId = "root_1"
const approvalId = `application-fill:${applicationTaskId}:${fillTurnId}`
const toolCallId = `application-submit:${applicationTaskId}`
const itemId = waitItemId("approval", approvalId)
const nonce = "synthetic-explicit-approval-nonce"
const unavailable = "Workbench submission enqueue handoff could not be verified"

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key]
    if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
    if (expected !== null && typeof expected === "object") {
      if ("in" in expected && Array.isArray(expected.in)) return expected.in.includes(actual)
      if ("not" in expected) return actual !== expected.not
      if ("lt" in expected && typeof expected.lt === "bigint") return typeof actual === "bigint" && actual < expected.lt
      throw new Error("Unmodeled fixture predicate")
    }
    return actual === expected
  })
}

function find(row: Row, where: Row) { return matches(row, where) ? structuredClone(row) : null }
function update(row: Row, { where, data }: Write) {
  if (!matches(row, where)) return { count: 0 }
  const revision = row.revision
  Object.assign(row, data)
  if (typeof revision === "number" && (data.revision as { increment?: number } | undefined)?.increment === 1) row.revision = revision + 1
  return { count: 1 }
}

async function fixture(options: { simultaneous?: boolean } = {}) {
  const payload = { applicationTaskId, jobId, resumeId: "resume_1", coverLetterId: null }
  const impact = { externalSubmission: true, jobId }
  const expiry = new Date(Date.now() + 15 * 60 * 1000)
  const receiptScope = { userId, sessionId, turnId: fillTurnId, jobId, toolCallId, action: "submit_application" as const,
    resourceHash: "a".repeat(64), materialHash: "b".repeat(64), answersHash: await hashAgentReceiptValue("answers", null),
    revision: 4, expiresAt: expiry }
  const nonceHash = await hashApprovalNonce(nonce)
  const scopeHash = await hashApprovalScope(protocolScope(receiptScope, nonceHash))
  const approval = { ...receiptScope, id: approvalId, type: receiptScope.action, taskId: applicationTaskId, status: "pending",
    payload, impact, title: "Final submission authorization", body: "Review the filled form before authorizing submission.",
    scopeHash, nonceHash, decidedAt: null, consumedAt: null, createdAt: new Date() }
  const item: Row = { id: itemId, sessionId, turnId: fillTurnId, stepId: null, taskId: null, phase: "commentary",
    type: "approval_request", status: "started", revision: 0, completedAt: null,
    content: { waitKind: "approval", approvalId, toolCallId, action: receiptScope.action, title: approval.title, body: approval.body,
      impact, scopeHash, receiptRevision: approval.revision, expiresAt: expiry.toISOString(), decision: null } }
  const issued: Row = { id: "request_1", sessionId, turnId: fillTurnId, itemId: null, taskId: applicationTaskId,
    type: "approval.requested", actor: "orchestrator", correlationId: approvalId, idempotencyKey: `approval:${approvalId}:requested`,
    sequence: BigInt(2), payload: { approvalId, action: receiptScope.action, revision: approval.revision, scopeHash } }
  let state = {
    approval: { ...approval } as Row,
    session: { id: sessionId, userId, status: "waiting_for_user" } as Row,
    turn: { id: fillTurnId, userId, sessionId, status: "waiting_for_approval", revision: 5, rootTaskId, source: "user",
      executionMode: "canonical_task_graph", input: { reviewedApplicationMaterialSource:
        { schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId: "source_1" } } } as Row,
    item,
    task: { ...payload, id: applicationTaskId, userId, sessionId, status: "waiting_for_authorization", checkpoint: "form_filled",
      fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId, question: null, confirmedAnswers: null, workerTaskId: null } as Row,
    job: { id: jobId, userId, status: "saved", workflowState: "ready_to_apply", appliedAt: null,
      url: "https://synthetic.invalid/unused" } as Row,
    root: { id: rootTaskId, sessionId, turnId: fillTurnId, rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root",
      interruptRequestedAt: null } as Row,
    events: [issued],
    outbox: [] as Row[],
    sequence: BigInt(2),
  }
  const audit: string[] = []
  const control = { write: "insert", read: "exact", hasGoalRevision: false }
  const findApproval = async ({ where, include }: Clause & { include?: unknown }) => {
    const row = find(state.approval, where)
    return row && include ? { ...row, session: { ...state.session } } : row
  }
  const tx = {
    $queryRaw: vi.fn(async (query: { strings: readonly string[]; values: readonly unknown[] } | TemplateStringsArray, ...values: unknown[]) => {
      const tagged = "strings" in query
      const sql = (tagged ? query.strings : query).join(" ")
      const bindings = tagged ? query.values : values
      if (sql.includes("pg_current_xact_id")) {
        if (sql.includes("pg_advisory_xact_lock")) audit.push("source-fence")
        return [{ transaction_id: "1" }]
      }
      if (sql.includes('UPDATE "agent_sessions"')) return [{ eventSequence: ++state.sequence }]
      if (sql.includes('SELECT "id" FROM "agent_sessions"') && sql.includes("FOR UPDATE")) {
        audit.push("session-lock")
        return bindings[0] === state.session.id && (bindings.length === 1 || bindings[1] === state.session.userId)
          ? [{ id: state.session.id }] : []
      }
      if (sql.includes("WITH request AS")) return [{ hasRequest: state.events.some(event =>
        event.sessionId === bindings[0] && event.turnId === bindings[1] && event.correlationId === bindings[2]
        && event.idempotencyKey === bindings[3] && event.type === "approval.requested"), hasGoalRevision: control.hasGoalRevision }]
      throw new Error("Unmodeled fixture query")
    }),
    agentApproval: { findFirst: findApproval, updateMany: async (args: Write) => update(state.approval, args) },
    agentSession: { findFirst: async ({ where }: Clause) => find(state.session, where) },
    agentTurn: { findFirst: async ({ where }: Clause) => find(state.turn, where), updateMany: async (args: Write) => update(state.turn, args) },
    agentItem: { findFirst: async ({ where }: Clause) => find(state.item, where), updateMany: async (args: Write) => update(state.item, args) },
    applicationTask: { findFirst: async ({ where }: Clause) => find(state.task, where) },
    applicationTaskEvent: { findMany: async () => [] },
    job: { findFirst: async ({ where }: Clause) => find(state.job, where) },
    subAgentTask: { findFirst: async ({ where }: Clause) => find(state.root, where) },
    agentEvent: {
      findFirst: async ({ where }: Clause) => {
        const row = state.events.findLast(event => matches(event, where))
        return row ? structuredClone(row) : null
      },
      create: async ({ data }: { data: Row }) => {
        state.events.push(structuredClone(data))
        audit.push(String(data.type))
        return structuredClone(data)
      },
    },
    agentOutbox: {
      create: async ({ data }: { data: Row }) => { state.outbox.push(structuredClone(data)); return data },
      createMany: vi.fn(async ({ data, skipDuplicates }: { data: Row; skipDuplicates: true }) => {
        expect(skipDuplicates).toBe(true)
        audit.push("handoff")
        if (control.write === "throw") throw new Error("synthetic outbox failure")
        if (state.outbox.some(row => row.idempotencyKey === data.idempotencyKey)) return { count: 0 }
        state.outbox.push({ ...data, attemptCount: 0, publishedAt: null, lastError: null })
        return { count: control.write === "exact-readback" ? 0 : 1 }
      }),
      findUnique: async ({ where }: Clause) => {
        if (control.read === "missing") return null
        const row = state.outbox.find(candidate => matches(candidate, where))
        if (row && control.read === "foreign") return { ...row, aggregateId: "other_session" }
        if (row && control.read === "changed") return { ...row, payload: { ...(row.payload as Row), decisionEventId: "other_event" } }
        return row ? structuredClone(row) : null
      },
    },
  }
  // Model serialized Session transactions and rollback without replacing any production approval logic.
  let enterPair!: () => void
  const pair = new Promise<void>(resolve => { enterPair = resolve })
  let arrivals = 0
  let previous: Promise<unknown> = Promise.resolve()
  const transaction = async <T>(run: (client: typeof tx) => Promise<T>): Promise<T> => {
    if (options.simultaneous) {
      if (++arrivals === 2) enterPair()
      await pair
    }
    const pending = previous.then(async () => {
      const before = structuredClone(state)
      try { return await run(tx) }
      catch (error) { state = before; throw error }
    })
    previous = pending.catch(() => {})
    return pending
  }
  const db = { $transaction: transaction, agentApproval: { findFirst: findApproval } } as unknown as PrismaClient
  const input: WorkbenchSubmitApprovalInput = { approval, userId, sessionId, expectedTurnId: fillTurnId,
    expectedRevision: 5, decision: "approved", nonce }
  return { db, input, audit, control, tx, committed: () => state, handoffs: () => state.outbox.filter(row => row.topic === topic) }
}

function expectPending(fake: Awaited<ReturnType<typeof fixture>>) {
  const state = fake.committed()
  expect(state.approval).toMatchObject({ status: "pending", decidedAt: null, consumedAt: null })
  expect(state.item).toMatchObject({ status: "started", revision: 0, completedAt: null })
  expect(state.turn.revision).toBe(5)
  expect(state.events.map(event => event.type)).toEqual(["approval.requested"])
  expect(state.outbox).toEqual([])
}

describe("private Workbench enqueue handoff", () => {
  it("stages one closed exact handoff after the canonical approval, completed Wait and wake", async () => {
    const fake = await fixture()
    await expect(resolveWorkbenchApprovalAtRevision(fake.db, fake.input, createWorkbenchSubmitEnqueueCapability()))
      .resolves.toMatchObject({ disposition: "canonical_wait", decision: "approved",
        result: { status: "approved", disposition: "resolved", nextTurnRevision: 6, sequence: "3" } })
    const state = fake.committed()
    expect(state.approval).toMatchObject({ status: "approved", consumedAt: null })
    expect(state.item).toMatchObject({ status: "completed", revision: 1, content: { decision: "approved" } })
    expect(state.task).toMatchObject({ status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null })
    expect(state.events.slice(1).map(event => (event.payload as Row).answerAvailable)).toEqual([false, "[REDACTED]"])
    expect(state.outbox.map(row => row.topic)).toEqual(["agent.session.event", "agent.turn.wakeup", topic])
    expect(fake.audit).toEqual(["source-fence", "session-lock", "session-lock", "approval.resolved", "turn.wakeup", "handoff"])
    const handoff = fake.handoffs()[0]!
    expect(handoff).toMatchObject({ aggregateId: sessionId, publishedAt: null, attemptCount: 0 })
    expect(handoff.id).toBe(String(handoff.idempotencyKey).replace(`${topic}:`, "application-submit-enqueue-handoff-"))
    expect(parseWorkbenchSubmitEnqueueHandoff(handoff.payload)).toEqual({
      schemaVersion, userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId, approvedTurnRevision: 6,
      scopeHash: fake.input.approval.scopeHash, decisionEventId: state.events[1]?.id,
    })
    expect(JSON.stringify(handoff)).not.toContain(nonce)
    expect(JSON.stringify(handoff)).not.toContain(fake.input.approval.nonceHash)
  })

  it("serializes overlapping validated approvals and leaves client replay without staging authority", async () => {
    const fake = await fixture({ simultaneous: true })
    const capability = createWorkbenchSubmitEnqueueCapability()
    const results = await Promise.all([
      resolveWorkbenchApprovalAtRevision(fake.db, fake.input, capability),
      resolveWorkbenchApprovalAtRevision(fake.db, fake.input, capability),
    ])
    expect(results.map(value => value.disposition === "canonical_wait" ? value.result.disposition : value.disposition).sort())
      .toEqual(["duplicate", "resolved"])
    await expect(resolveWorkbenchApprovalAtRevision(fake.db, fake.input, capability)).rejects.toMatchObject({ code: "approval_not_approved" })
    expect(fake.handoffs()).toHaveLength(1)
    expect(fake.tx.agentOutbox.createMany).toHaveBeenCalledOnce()
  })

  it("admits a zero-insert readback only for the exact fresh record", async () => {
    const fake = await fixture()
    fake.control.write = "exact-readback"
    await expect(resolveWorkbenchApprovalAtRevision(fake.db, fake.input, createWorkbenchSubmitEnqueueCapability()))
      .resolves.toMatchObject({ decision: "approved" })
    expect(fake.handoffs()).toHaveLength(1)
  })

  it.each(["default", "reject"] as const)("preserves the ordinary %s decision and wake without staging", async mode => {
    const fake = await fixture()
    const reject = mode === "reject"
    await expect(resolveWorkbenchApprovalAtRevision(fake.db, { ...fake.input, decision: reject ? "rejected" : "approved",
      nonce: reject ? null : nonce }, reject ? createWorkbenchSubmitEnqueueCapability() : undefined)).resolves
      .toMatchObject({ disposition: "canonical_wait", decision: reject ? "rejected" : "approved" })
    expect(fake.committed().outbox.map(row => row.topic)).toEqual(["agent.session.event", "agent.turn.wakeup"])
    expect(fake.audit).not.toContain("source-fence")
  })

  it("rejects a cloned capability and generic submit approval without staging", async () => {
    const fake = await fixture()
    await expect(resolveWorkbenchApprovalAtRevision(fake.db, fake.input, { ...createWorkbenchSubmitEnqueueCapability() }))
      .rejects.toThrow(unavailable)
    const command = { userId, sessionId, waitId: approvalId, expectedTurnId: fillTurnId, expectedRevision: 5,
      clientMessageId: "generic-wait", decision: "approved" as const }
    await expect(decideApproval(fake.db, command, { rejectSubmitApproval: true })).rejects.toMatchObject({ code: "wait_scope_mismatch" })
    expectPending(fake)
  })

  it("rejects a plain review approval or a genuine offer mixed with the generic policy", async () => {
    const fake = await fixture(), capability = createWorkbenchSubmitEnqueueCapability()
    await expect(resolveWorkbenchApprovalAtRevision(fake.db, { ...fake.input,
      approval: { ...fake.input.approval, type: "review_application" } }, capability)).rejects.toThrow("exact scope")
    const enqueueHandoff = await verifyWorkbenchSubmitApproval(fake.db, fake.input, capability)
    expect(enqueueHandoff).toBeDefined()
    const command = { userId, sessionId, waitId: approvalId, expectedTurnId: fillTurnId, expectedRevision: 5,
      clientMessageId: `legacy-approval:${approvalId}:approved`, decision: "approved" as const }
    const receiptFence = { type: "submit_application" as const, scopeHash: fake.input.approval.scopeHash!, nonceHash: fake.input.approval.nonceHash! }
    await expect(decideApproval(fake.db, command, { rejectSubmitApproval: true, enqueueHandoff, receiptFence })).rejects.toThrow(unavailable)
    await expect(decideApproval(fake.db, { ...command, now: new Date(0) }, { enqueueHandoff, receiptFence })).rejects.toThrow(unavailable)
    expectPending(fake)
  })

  it.each([
    ["nonce", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.input.nonce = "wrong" }],
    ["revision", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.input.expectedRevision++ }],
    ["foreign owner", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.input.userId = "owner_2" }],
    ["later goal revision", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.control.hasGoalRevision = true }],
    ["plain Fill", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.committed().turn.input = {} }],
    ["material", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.committed().task.resumeId = "different_resume" }],
    ["request provenance", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.committed().events[0]!.actor = "user" }],
    ["interrupted Root", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.committed().root.interruptRequestedAt = new Date() }],
    ["stopped application", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.committed().task.checkpoint = "turn_stopped_before_submit" }],
    ["paused Session", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.committed().session.status = "paused" }],
  ] as const)("leaves the approval pending for %s", async (_label, arrange) => {
    const fake = await fixture()
    arrange(fake)
    await expect(resolveWorkbenchApprovalAtRevision(fake.db, fake.input, createWorkbenchSubmitEnqueueCapability())).rejects.toThrow()
    expectPending(fake)
    expect(fake.tx.agentOutbox.createMany).not.toHaveBeenCalled()
  })

  it.each(["write", "missing", "foreign", "changed"] as const)("rolls back all new facts after a %s staging failure", async failure => {
    const fake = await fixture()
    if (failure === "write") fake.control.write = "throw"
    else fake.control.read = failure
    await expect(resolveWorkbenchApprovalAtRevision(fake.db, fake.input, createWorkbenchSubmitEnqueueCapability())).rejects.toThrow(unavailable)
    expect(fake.audit.slice(-3)).toEqual(["approval.resolved", "turn.wakeup", "handoff"])
    expectPending(fake)
  })
})

describe("parseWorkbenchSubmitEnqueueHandoff", () => {
  const valid = { schemaVersion, userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId, approvedTurnRevision: 6,
    scopeHash: "c".repeat(64), decisionEventId: "event_1" }
  it("copies and freezes the exact known schema", () => {
    const parsed = parseWorkbenchSubmitEnqueueHandoff(valid)
    expect(parsed).toEqual(valid)
    expect(parsed).not.toBe(valid)
    expect(Object.isFrozen(parsed)).toBe(true)
  })
  it.each([
    { ...valid, nonce }, { ...valid, nonceHash: "a".repeat(64) }, { ...valid, approvalId: "other_approval" },
    { ...valid, approvedTurnRevision: Number.MAX_SAFE_INTEGER + 1 }, { ...valid, approvedTurnRevision: "6" }, { ...valid, approvedTurnRevision: 1 },
    { ...valid, schemaVersion: "future" }, { ...valid, scopeHash: `sha256:${valid.scopeHash}` }, { ...valid, decisionEventId: " " },
    { ...valid, get decisionEventId() { throw new Error("descriptor must not execute") } },
  ])("rejects values outside the exact persisted shape", invalid => {
    expect(parseWorkbenchSubmitEnqueueHandoff(invalid)).toBeNull()
  })
})

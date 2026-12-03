import { createHash } from "node:crypto"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { redactAgentEvent } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { protocolScope } from "../approval/types.js"

const proofState = vi.hoisted(() => ({
  selection: { kind: "selected", sourceTurnId: "source_1" } as { kind: string; sourceTurnId?: string },
  material: { artifactHash: "a".repeat(64), reviewedCoverLetter: "current" } as
    { artifactHash: string; reviewedCoverLetter: string } | null | "throw",
}))
vi.mock("../../db/source-material-fence.js", () => ({
  acquireSourceMaterialFence: vi.fn(async (client: { query: (sql: string) => Promise<unknown> }) => client.query("SOURCE_MATERIAL_FENCE")),
}))
vi.mock("../../db/reviewed-application-submit-material.js", () => ({
  readReviewedApplicationSubmitSelection: vi.fn(async () => proofState.selection),
  readReviewedApplicationSubmitMaterial: vi.fn(async () => {
    if (proofState.material === "throw") throw new Error("transient proof query failed")
    return proofState.material
  }),
}))

import { runSettledFillWakeHold } from "./settled-fill-wake-transaction.js"
import type pg from "pg"

const USER = "user_1", SESSION = "session_1", TURN = "turn_1", APP = "application_1", JOB = "job_1"
const SOURCE = "source_1", APPROVAL = `application-fill:${APP}:${TURN}`, ITEM = `agent-wait:approval:${APPROVAL}`
const TOOL = `application-submit:${APP}`, RESOURCE = "a".repeat(64), MATERIAL = "b".repeat(64), ANSWERS = "c".repeat(64), NONCE = "d".repeat(64)
const TITLE = "Final submission authorization"
const BODY = "The form was filled without submission. Review the current job, material alignment, required answers, and sensitive declarations before authorizing an external submission."
const QUEUED_BODY = "User approved this job for background submission."

type RotationEvent = ReturnType<typeof rotationEvent>
function rotationEvent(scopeHash: string, revision: number, sequence: number) {
  const body = { approvalId: APPROVAL, scopeHash, revision }
  const routing = { sessionId: SESSION, turnId: TURN, itemId: ITEM, taskId: APP, actor: "system" as const,
    correlationId: APPROVAL, causationId: null, outboxTopic: "agent.session.event" as const }
  const type = "approval.receipt_rotated"
  const { data } = redactAgentEvent({ type, body: "", data: body, routing })
  expect(data).toEqual({ ...body, approvalId: "[REDACTED]" })
  return { id: `rotation_event_${sequence}`, sessionId: SESSION, turnId: TURN, itemId: ITEM, taskId: APP,
    sequence: String(sequence), type, actor: routing.actor as string, correlationId: APPROVAL, causationId: null,
    idempotencyKey: `approval:${APPROVAL}:receipt-rotated:${scopeHash}`, payload: data as typeof body }
}

async function fixture(options: { phase?: "prequeue" | "queued"; stop?: boolean; pause?: boolean; otherWait?: boolean;
  ownerMismatch?: boolean; eventMismatch?: boolean; approvalToolCallId?: string; ackRows?: number; liveTurnLease?: boolean;
  rotatedNonceHashes?: readonly string[]; rotationEvidence?: (events: RotationEvent[]) => RotationEvent[]; alreadyResumed?: boolean;
  queueFault?: "wrong-wrapper-receipt" | "extra-wrapper-approval" | "wrong-submit-receipt" | "extra-submit-approval" } = {}) {
  const expiresAt = new Date("2099-01-01T00:00:00.000Z"), decidedAt = new Date("2026-01-01T00:00:00.000Z"), revision = 5
  const scope = { userId: USER, sessionId: SESSION, turnId: TURN, jobId: JOB, toolCallId: TOOL,
    action: "submit_application" as const, resourceHash: RESOURCE, materialHash: MATERIAL, answersHash: ANSWERS, revision, expiresAt }
  const originalScopeHash = await hashApprovalScope(protocolScope(scope, NONCE))
  const rotatedNonceHashes = options.rotatedNonceHashes ?? []
  const rotations = await Promise.all(rotatedNonceHashes.map(async (nonceHash, index) =>
    rotationEvent(await hashApprovalScope(protocolScope(scope, nonceHash)), revision, index + 2)))
  const scopeHash = rotations.at(-1)?.payload.scopeHash ?? originalScopeHash
  const nonceHash = rotatedNonceHashes.at(-1) ?? NONCE
  const decisionSequence = rotations.length + 3
  const wakePayload = { waitKind: "approval", waitId: APPROVAL, itemId: ITEM, turnId: TURN, toolCallId: TOOL,
    status: "approved", nextTurnRevision: 7, answerAvailable: "[REDACTED]" }
  const payload = { eventId: "wake_event", sessionId: SESSION, turnId: TURN, itemId: ITEM, taskId: null,
    sequence: String(decisionSequence + 1), type: "turn.wakeup", actor: "user", correlationId: TURN, causationId: "resolved_event",
    idempotencyKey: "agent-wait-command:decision_1:wakeup", payload: wakePayload }
  const turn = { id: TURN, source: "user", executionMode: "canonical_task_graph",
    input: { reviewedApplicationMaterialSource: { schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: SOURCE } },
    status: "waiting_for_approval", revision: 7, rootTaskId: "root_1", leaseOwnerId: options.liveTurnLease ? "worker_1" : null,
    leaseExpiresAt: options.liveTurnLease ? new Date("2099-01-01T00:00:00.000Z") : null,
    leaseStartedAt: options.liveTurnLease ? new Date("2026-01-01T00:00:00.000Z") : null,
    completedAt: null, notStopped: !options.stop, notPaused: !options.pause }
  const root = { id: "root_1", status: "waiting_for_user", leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null,
    completedAt: null, closedAt: null, nextAttemptAt: null, failureReason: null }
  const filler = { id: "filler_1", attemptCount: 1, status: "completed", leaseOwner: null, leaseExpiresAt: null,
    interruptRequestedAt: null, completedAt: new Date("2026-01-01T00:00:00.000Z"), closedAt: null, nextAttemptAt: null, failureReason: null }
  const approval = { id: APPROVAL, userId: USER, sessionId: SESSION, turnId: TURN, taskId: APP, jobId: JOB,
    type: "submit_application", status: "approved", title: TITLE, body: BODY,
    impact: { externalSubmission: true, jobId: JOB }, payload: { applicationTaskId: APP, coverLetterId: null, jobId: JOB, resumeId: "resume_1" },
    resourceHash: RESOURCE, materialHash: MATERIAL, answersHash: ANSWERS, scopeHash, nonceHash, revision,
    expiresAt, decidedAt, consumedAt: null, toolCallId: options.approvalToolCallId ?? TOOL }
  const item = { id: ITEM, sessionId: SESSION, turnId: TURN, taskId: null, stepId: null, type: "approval_request",
    status: "completed", revision: 1, content: { action: "submit_application", approvalId: APPROVAL, body: BODY,
      decision: "approved", expiresAt: expiresAt.toISOString(), impact: { externalSubmission: true, jobId: JOB },
      receiptRevision: revision, respondedAt: decidedAt.toISOString(), responseAvailable: true, scopeHash,
      title: TITLE, toolCallId: TOOL, waitKind: "approval" } }
  const issued = { id: "issued_event", sessionId: SESSION, turnId: TURN, itemId: null, taskId: APP, sequence: "1",
    type: "approval.requested", actor: "orchestrator", correlationId: APPROVAL, causationId: null,
    idempotencyKey: `approval:${APPROVAL}:requested`, payload: { action: "submit_application", approvalId: APPROVAL, revision, scopeHash: originalScopeHash } }
  const resolvedPayload = { waitKind: "approval", waitId: APPROVAL, itemId: ITEM, turnId: TURN, toolCallId: TOOL,
    status: "approved", nextTurnRevision: 7, answerAvailable: false }
  const resolved = { id: "resolved_event", sessionId: SESSION, turnId: TURN, itemId: ITEM, taskId: APP, sequence: String(decisionSequence),
    type: "approval.resolved", actor: options.eventMismatch ? "system" : "user", correlationId: APPROVAL, causationId: ITEM,
    idempotencyKey: "agent-wait-command:decision_1", payload: resolvedPayload }
  const wake = { id: "wake_event", sessionId: SESSION, turnId: TURN, itemId: ITEM, taskId: null, sequence: payload.sequence,
    type: "turn.wakeup", actor: "user", correlationId: TURN, causationId: "resolved_event",
    idempotencyKey: "agent-wait-command:decision_1:wakeup", payload: wakePayload }
  const app = { id: APP, userId: USER, jobId: JOB, sessionId: SESSION, fillTurnId: TURN, fillTurnSessionId: SESSION,
    fillTurnUserId: USER, status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null,
    resumeId: "resume_1", question: null }
  const job = { id: JOB, userId: USER, url: "https://example.test/apply", status: "saved",
    workflowState: "ready_to_apply", appliedAt: null }
  const queueRows = options.phase === "queued" ? queuedSubmission(scopeHash, options.queueFault) : { event: null, outbox: null, app: null, job: null }
  if (queueRows.app) Object.assign(app, queueRows.app)
  if (queueRows.job) Object.assign(job, queueRows.job)
  const calls: Array<{ sql: string; params?: unknown[] }> = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params })
    if (sql.includes('SELECT "id","userId","status" FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
      return { rows: [{ id: SESSION, userId: options.ownerMismatch ? "foreign_user" : USER, status: "running" }], rowCount: 1 }
    if (sql.includes("FROM \"agent_turns\" AS turn")) return { rows: [turn], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS root')) return { rows: [root], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS filler')) return { rows: [filler], rowCount: 1 }
    if (sql.includes('FROM "application_tasks"')) return { rows: [app], rowCount: 1 }
    if (sql.includes('FROM "Job"')) return { rows: [job], rowCount: 1 }
    if (sql.includes('FROM "agent_items"') && sql.includes('WHERE "id"=$1')) return { rows: [item], rowCount: 1 }
    if (sql.includes('FROM "agent_approvals"') && sql.includes('WHERE "id"=$1')) {
      const projection = /^SELECT\s+([\s\S]+?)\s+FROM "agent_approvals"/.exec(sql)?.[1]
      if (!projection) throw new Error("Missing locked approval projection")
      const fields = projection.split(",").map(column => {
        const name = /^"(\w+)"$/.exec(column.trim())?.[1]
        if (!name || !Object.hasOwn(approval, name)) throw new Error("Unexpected locked approval column")
        return [name, approval[name as keyof typeof approval]] as const
      })
      return { rows: [Object.fromEntries(fields)], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_events"') && sql.includes("approval.requested")) {
      const rows = [issued, resolved, wake]
      if (options.alreadyResumed) rows.push({ ...wake, id: "resumed_event", type: "turn.resumed",
        sequence: String(decisionSequence + 2), idempotencyKey: "ordinary-resume" })
      if (!sql.includes("'approval.receipt_rotated'")) return { rows, rowCount: rows.length }
      const rotation = (options.rotationEvidence?.(rotations) ?? rotations)
        .filter(event => event.correlationId === APPROVAL || event.payload.approvalId === APPROVAL)
        .sort((left, right) => Number(right.sequence) - Number(left.sequence))[0]
      return rotation ? { rows: [...rows, rotation], rowCount: rows.length + 1 } : { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM "submission_attempt"')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_items"') && sql.includes('"type" IN')) return options.otherWait ? { rows: [{ id: "other_wait" }], rowCount: 1 } : { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_approvals"') && sql.includes('"status"=\'pending\'')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_wait_conditions"')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_turns"') && sql.includes('"id"<>')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "application_task_events"')) return { rows: queueRows.event ? [queueRows.event] : [], rowCount: queueRows.event ? 1 : 0 }
    if (sql.includes('FROM "agent_outbox"') && sql.includes('"id"=$1 OR')) return { rows: queueRows.outbox ? [queueRows.outbox] : [], rowCount: queueRows.outbox ? 1 : 0 }
    if (sql.includes('FROM "agent_outbox"') && sql.includes('FOR UPDATE')) return { rows: [{ id: "wake_outbox", aggregateId: SESSION, payload, publishedAt: null }], rowCount: 1 }
    if (sql.startsWith("UPDATE \"agent_outbox\"")) return { rows: [], rowCount: options.ackRows ?? 1 }
    return { rows: [], rowCount: 0 }
  })
  const client = { query, release: vi.fn() } as unknown as pg.PoolClient
  proofState.selection = { kind: "selected", sourceTurnId: SOURCE }
  proofState.material = { artifactHash: RESOURCE, reviewedCoverLetter: "current" }
  return { client, calls, payload, hint: { id: "wake_outbox", aggregateId: SESSION, payload }, app, job, scopeHash, queueRows }
}

function queuedSubmission(scopeHash: string, fault?: "wrong-wrapper-receipt" | "extra-wrapper-approval" | "wrong-submit-receipt" | "extra-submit-approval") {
  const digest = createHash("sha256").update(JSON.stringify([APP, TURN, APPROVAL])).digest("hex")
  const workerTaskId = `apply-submit-${digest}`
  const common = { applicationTaskId: APP, userId: USER, jobId: JOB, sessionId: SESSION, fillTurnId: TURN,
    approvalId: APPROVAL, receiptId: APPROVAL, constraintHash: scopeHash, workerTaskId }
  const submitPayload: Record<string, unknown> = {
    applicationTaskId: APP, jobId: JOB, userId: USER, applyUrl: "https://example.test/apply", personaId: "server-side",
    resumePath: "", operation: "submit", sessionId: SESSION, fillTurnId: TURN,
    receiptId: fault === "wrong-submit-receipt" ? "another-approval" : APPROVAL, constraintHash: scopeHash,
  }
  if (fault === "extra-submit-approval") submitPayload.approvalId = APPROVAL
  const outboxPayload: Record<string, unknown> = {
    applicationTaskId: APP, userId: USER, jobId: JOB, sessionId: SESSION, fillTurnId: TURN,
    receiptId: fault === "wrong-wrapper-receipt" ? "another-approval" : APPROVAL,
    constraintHash: scopeHash, workerTaskId, submitPayload,
  }
  if (fault === "extra-wrapper-approval") outboxPayload.approvalId = APPROVAL
  return {
    app: { status: "filling", checkpoint: "submission_authorized", workerTaskId },
    job: { workflowState: "queued" },
    event: { id: "queued_event", actor: "user", body: QUEUED_BODY, data: common },
    outbox: { id: `application-submit-outbox-${digest}`, topic: "application.submit.dispatch", aggregateId: SESSION,
      idempotencyKey: `application-submit:${digest}`, payload: outboxPayload },
  }
}

describe("settled Fill wake transaction", () => {
  beforeEach(() => {
    proofState.selection = { kind: "selected", sourceTurnId: SOURCE }
    proofState.material = { artifactHash: RESOURCE, reviewedCoverLetter: "current" }
  })

  it.each([1, 6])("holds the exact approved wake after %i rotations at the same revision", async rotationCount => {
    const phase = rotationCount === 1 ? "prequeue" : "queued"
    const rotatedNonceHashes = [..."ef0123"].slice(0, rotationCount).map(character => character.repeat(64))
    const state = await fixture({ phase, rotatedNonceHashes })
    await expect(runSettledFillWakeHold(state.client, state.hint, USER)).resolves.toBe("acknowledged")
    const rotationRead = state.calls.find(call => call.sql.includes("'approval.receipt_rotated'"))
    expect(rotationRead?.params).toEqual([SESSION, TURN, APPROVAL])
    expect(rotationRead?.sql).toContain('"correlationId"=$3 OR "payload"->>\'approvalId\'=$3')
    expect(rotationRead?.sql).toContain('ORDER BY "sequence" DESC LIMIT 1')
    expect(rotationRead?.sql).toContain("FOR SHARE")
    expect(state.calls.filter(call => /^(UPDATE|INSERT) /.test(call.sql)).map(call => call.params?.[3]))
      .toEqual(["settled_fill_approval_held"])
  })

  it.each([
    { fault: "missing rotation", evidence: (_events: RotationEvent[]) => [] },
    { fault: "stale rotation", evidence: (events: RotationEvent[]) => events.slice(0, -1) },
    { fault: "cross-approval correlation", evidence: (events: RotationEvent[]) => {
      const latest = events.at(-1)!
      return [...events.slice(0, -1), { ...latest, correlationId: "another-approval", payload: { ...latest.payload, approvalId: APPROVAL } }]
    } },
    { fault: "cross-approval payload", evidence: (events: RotationEvent[]) => {
      const latest = events.at(-1)!
      return [...events.slice(0, -1), { ...latest, payload: { ...latest.payload, approvalId: "another-approval" } }]
    } },
    { fault: "wrong receipt revision", evidence: (events: RotationEvent[]) => {
      const latest = events.at(-1)!
      return [...events.slice(0, -1), { ...latest, payload: { ...latest.payload, revision: latest.payload.revision + 1 } }]
    } },
    { fault: "malformed latest rotation", evidence: (events: RotationEvent[]) => [...events, {
      ...events.at(-1)!, id: "invalid_rotation_event", sequence: "4", actor: "user", idempotencyKey: "invalid_rotation",
    }] },
    { fault: "rotation after resolution", evidence: (events: RotationEvent[]) =>
      [...events.slice(0, -1), { ...events.at(-1)!, sequence: "99" }] },
  ])("leaves wake pending with $fault", async ({ evidence }) => {
    const state = await fixture({ rotatedNonceHashes: ["e".repeat(64), "f".repeat(64)], rotationEvidence: evidence })
    await expect(runSettledFillWakeHold(state.client, state.hint, USER)).rejects.toThrow("unavailable")
    expect(state.calls.some(call => call.sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
  })

  it("leaves wake pending when the stored approval belongs to a different tool call", async () => {
    const state = await fixture({ rotatedNonceHashes: ["e".repeat(64)], approvalToolCallId: "application-submit:other_application" })
    await expect(runSettledFillWakeHold(state.client, state.hint, USER)).rejects.toThrow("settled_fill_wakeup_unavailable")
    expect(state.calls.some(call => call.sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
  })

  it("rejects prior ordinary resumption even with an exact rotation", async () => {
    const state = await fixture({ rotatedNonceHashes: ["e".repeat(64)], alreadyResumed: true })
    await expect(runSettledFillWakeHold(state.client, state.hint, USER)).rejects.toThrow("unavailable")
    expect(state.calls.some(call => call.sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
  })

  it.each(["prequeue", "queued"] as const)("holds the exact approved wake in the %s state without resuming the Turn", async phase => {
    const state = await fixture({ phase })
    const result = await runSettledFillWakeHold(state.client, state.hint, USER)
    expect(result).toBe("acknowledged")
    if (phase === "queued") {
      const wrapper = state.queueRows.outbox?.payload as Record<string, unknown> | undefined
      const eventData = state.queueRows.event?.data as Record<string, unknown> | undefined
      expect(Object.keys(wrapper ?? {}).sort()).toEqual(["applicationTaskId", "constraintHash", "fillTurnId", "jobId", "receiptId", "sessionId", "submitPayload", "userId", "workerTaskId"])
      expect(wrapper?.approvalId).toBeUndefined()
      expect(eventData?.approvalId).toBe(APPROVAL)
    }
    const fence = state.calls.findIndex(call => call.sql === "SOURCE_MATERIAL_FENCE")
    const session = state.calls.findIndex(call => call.sql.includes('FROM "agent_sessions"') && call.sql.includes("FOR UPDATE"))
    const rowLocks = state.calls.filter(call => call.sql.includes("FOR UPDATE"))
    expect(fence).toBeGreaterThan(-1)
    expect(fence).toBeLessThan(session)
    expect(rowLocks.at(-1)?.sql).toContain('FROM "agent_outbox"')
    expect(rowLocks.at(-1)?.sql).toContain('session."userId"=$4')
    expect(rowLocks.at(-1)?.params).toEqual(["wake_outbox", "agent.turn.wakeup", SESSION, USER])
    expect(state.calls.filter(call => call.sql.startsWith("UPDATE") || call.sql.startsWith("INSERT")).map(call => call.sql))
      .toEqual([expect.stringContaining('UPDATE "agent_outbox"')])
    expect(state.calls.find(call => call.sql.startsWith('UPDATE "agent_outbox"'))?.params)
      .toEqual(["wake_outbox", "agent.turn.wakeup", SESSION, "settled_fill_approval_held", USER])
    expect(state.calls.some(call => call.sql.startsWith('UPDATE "agent_turns"') || call.sql.includes('INSERT INTO "agent_events"'))).toBe(false)
  })

  it.each(["wrong-wrapper-receipt", "extra-wrapper-approval", "wrong-submit-receipt", "extra-submit-approval"] as const)(
    "blocks a queued submit with noncanonical %s identity", async queueFault => {
      const state = await fixture({ phase: "queued", queueFault })
      await expect(runSettledFillWakeHold(state.client, state.hint, USER)).resolves.toBe("acknowledged")
      expect(state.calls.find(call => call.sql.startsWith('UPDATE "agent_outbox"'))?.params?.[3]).toBe("settled_fill_approval_blocked")
      expect(state.calls.some(call => call.sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
    })

  it("leaves rejected, review_application, and question wakes outside the private hold", async () => {
    const state = await fixture()
    const original = state.hint.payload as { payload: Record<string, unknown> }
    const variants = [
      { waitKind: "approval", status: "rejected", waitId: APPROVAL, toolCallId: TOOL },
      { waitKind: "approval", status: "approved", waitId: `reviewed-application-review:${TURN}`, toolCallId: `review_application:${TURN}` },
      { waitKind: "question", status: "answered", waitId: "question_1", toolCallId: "question_tool" },
    ]
    for (const payload of variants) {
      const hint = { ...state.hint, payload: { ...original, payload: { ...original.payload, ...payload } } }
      await expect(runSettledFillWakeHold(state.client, hint, USER)).resolves.toBe("not_candidate")
    }
    expect(state.calls).toEqual([])
  })

  it("records a fixed blocked disposition for an exact wake after Stop, but retries pause and other waits", async () => {
    const stopped = await fixture({ stop: true })
    await expect(runSettledFillWakeHold(stopped.client, stopped.hint, USER)).resolves.toBe("acknowledged")
    expect(stopped.calls.find(call => call.sql.startsWith('UPDATE "agent_outbox"'))?.params?.[3]).toBe("settled_fill_approval_blocked")

    for (const options of [{ pause: true }, { otherWait: true }]) {
      const state = await fixture(options)
      await expect(runSettledFillWakeHold(state.client, state.hint, USER)).rejects.toThrow("settled_fill_wakeup_")
      expect(state.calls.some(call => call.sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
    }
  })

  it("retries a currently leased Turn without acknowledging its submit wake", async () => {
    const state = await fixture({ liveTurnLease: true })
    await expect(runSettledFillWakeHold(state.client, state.hint, USER)).rejects.toThrow("settled_fill_wakeup_not_ready")
    expect(state.calls.some(call => call.sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
  })

  it("blocks stale material after exact approval proof and retries transient proof failures", async () => {
    const stale = await fixture()
    proofState.selection = { kind: "selected", sourceTurnId: "source_2" }
    await expect(runSettledFillWakeHold(stale.client, stale.hint, USER)).resolves.toBe("acknowledged")
    expect(stale.calls.find(call => call.sql.startsWith('UPDATE "agent_outbox"'))?.params?.[3]).toBe("settled_fill_approval_blocked")

    const missing = await fixture()
    proofState.material = null
    await expect(runSettledFillWakeHold(missing.client, missing.hint, USER)).resolves.toBe("acknowledged")
    expect(missing.calls.find(call => call.sql.startsWith('UPDATE "agent_outbox"'))?.params?.[3]).toBe("settled_fill_approval_blocked")

    const transient = await fixture()
    proofState.material = "throw"
    await expect(runSettledFillWakeHold(transient.client, transient.hint, USER)).rejects.toThrow("transient proof query failed")
    expect(transient.calls.some(call => call.sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
  })

  it("fails closed on owner or receipt mismatch and lost final ACK", async () => {
    const foreign = await fixture({ ownerMismatch: true, rotatedNonceHashes: ["e".repeat(64)] })
    await expect(runSettledFillWakeHold(foreign.client, foreign.hint, USER)).rejects.toThrow("unavailable")
    expect(foreign.calls.some(call => call.sql.includes("'approval.receipt_rotated'"))).toBe(false)
    expect(foreign.calls.some(call => call.sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
    const receipt = await fixture({ eventMismatch: true })
    await expect(runSettledFillWakeHold(receipt.client, receipt.hint, USER)).rejects.toThrow("unavailable")
    expect(receipt.calls.some(call => call.sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
    const transient = await fixture({ ackRows: 0 })
    await expect(runSettledFillWakeHold(transient.client, transient.hint, USER)).rejects.toThrow("ack_missing")
  })
})

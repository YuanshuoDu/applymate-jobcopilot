import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"

const control = vi.hoisted(() => ({ proof: null as unknown, calls: [] as unknown[][] }))
vi.mock("../../queue/settled-approved-fill-dependency-park.js", async () => {
  const actual = await vi.importActual<typeof import("../../queue/settled-approved-fill-dependency-park.js")>(
    "../../queue/settled-approved-fill-dependency-park.js",
  )
  return { ...actual, readSettledApprovedFillDependencyPark: vi.fn(async (_client, identity, result) => {
    control.calls.push([identity, result])
    return control.proof
  }) }
})

import { createGenericWakeupPager, deferProtectedReviewedSubmitWake, observeProtectedReviewedSubmitWake, readReviewedFillWakeDisposition } from "./reviewed-fill-wake-disposition.js"
import type { AgentTurnWakeupPayload } from "./types.js"

const identity = { userId: "owner", sessionId: "session", fillTurnId: "fill", rootTaskId: "root",
  applicationTaskId: "application", approvalId: "application-fill:application:fill",
  itemId: "agent-wait:approval:application-fill:application:fill", toolCallId: "application-submit:application" }
const dependency = { status: "waiting_for_dependency", waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a",
  stepCount: 2, toolCallCount: 2, finalItemId: null }
const root: Record<string, unknown> = { id: "root", sessionId: "session", turnId: "fill", rootTaskId: "root", parentTaskId: null,
  role: "orchestrator", taskType: "root", depth: 0, attemptCount: 1, status: "waiting_for_user", result: null,
  leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, completedAt: null, closedAt: null,
  nextAttemptAt: null, failureReason: null, turnSource: "user", turnExecutionMode: "canonical_task_graph",
  turnInput: {}, turnStatus: "waiting_for_approval", turnRevision: 9, turnLeaseOwnerId: null,
  turnLeaseStartedAt: null, turnLeaseExpiresAt: null }
const task: Record<string, unknown> = { id: "application", userId: "owner", jobId: "job", sessionId: "session", fillTurnId: "fill",
  fillTurnSessionId: "session", fillTurnUserId: "owner", status: "filling", checkpoint: "submission_authorized",
  workerTaskId: "submit-worker" }
const originalRunningRoot = {
  status: "running", result: null, leaseOwner: "original-worker", leaseExpiresAt: new Date("2026-01-01T00:00:00Z"),
}

function ownedClient(rootRow: Record<string, unknown> = root, taskRow: Record<string, unknown> = task) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("set_config")) return { rows: [{ set_config: "owner" }], rowCount: 1 }
    if (sql.includes('AS "allowed"')) return { rows: [{ allowed: rootRow.stopOrPausePending !== true }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS root')) return { rows: [rootRow], rowCount: 1 }
    if (sql.includes('FROM "application_tasks"')) return { rows: [taskRow], rowCount: 1 }
    throw new Error("unexpected disposition query")
  })
  return { query, client: { query } as unknown as PoolClient }
}

function handoffClient(rootOverrides: Record<string, unknown> = {}, hasHandoff = true) {
  const approvalId = identity.approvalId, scopeHash = "a".repeat(64), jobId = "job"
  const wake = { eventId: "wake_event", sessionId: "session", turnId: "fill", itemId: identity.itemId,
    waitKind: "approval" as const, waitId: approvalId, toolCallId: identity.toolCallId, status: "approved" as const, nextTurnRevision: 9 }
  const rootRow = { ...root, result: { status: "waiting_for_approval", waitId: approvalId,
    finalItemId: null, stepCount: 2, toolCallCount: 2 }, turnInput: { reviewedApplicationMaterialSource: {
      schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: "source" } }, ...rootOverrides }
  const taskRow: Record<string, unknown> = { ...task, status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null,
    resumeId: "resume", coverLetterId: null, question: null }
  const digest = createHash("sha256").update(JSON.stringify([identity.userId, identity.sessionId, identity.fillTurnId,
    identity.applicationTaskId, jobId, approvalId])).digest("hex")
  const handoff = { schemaVersion: "agent-harness.v2.workbench-submit-enqueue-handoff.v1", userId: identity.userId,
    sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, applicationTaskId: identity.applicationTaskId,
    jobId, approvalId, decisionEventId: "decision_event", scopeHash, approvedTurnRevision: 9 }
  const outbox: Record<string, unknown> = { id: `application-submit-enqueue-handoff-${digest}`, aggregateId: identity.sessionId,
    topic: "application.submit.enqueue-handoff.v1", idempotencyKey: `application.submit.enqueue-handoff.v1:${digest}`,
    payload: handoff, publishedAt: null, attemptCount: 0, lastError: null }
  const scope = { id: approvalId, userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId,
    taskId: identity.applicationTaskId, jobId, type: "submit_application", status: "approved", scopeHash,
    resourceHash: "b".repeat(64), materialHash: "c".repeat(64), answersHash: "d".repeat(64), revision: 7,
    consumedAt: null, decidedAt: new Date("2026-01-01T00:00:00Z"), expiresAt: new Date("2099-01-01T00:00:00Z"),
    approvalPayload: { applicationTaskId: identity.applicationTaskId, coverLetterId: null, jobId, resumeId: "resume" },
    resumeId: "resume", coverLetterId: null, url: "https://example.test/apply" }
  const decision = { eventId: "decision_event", sessionId: identity.sessionId, turnId: identity.fillTurnId, itemId: identity.itemId,
    taskId: identity.applicationTaskId, sequence: "11", type: "approval.resolved", actor: "user", correlationId: approvalId,
    causationId: identity.itemId, idempotencyKey: `agent-wait-command:legacy-approval:${approvalId}:approved`,
    payload: { waitKind: "approval", waitId: approvalId, itemId: identity.itemId, turnId: identity.fillTurnId,
      toolCallId: identity.toolCallId, status: "approved", nextTurnRevision: 9, answerAvailable: false } }
  const wakeEvent = { eventId: wake.eventId, sessionId: identity.sessionId, turnId: identity.fillTurnId, itemId: identity.itemId,
    taskId: null, sequence: "12", type: "turn.wakeup", actor: "user", correlationId: identity.fillTurnId,
    causationId: decision.eventId, idempotencyKey: `agent-wait-command:legacy-approval:${approvalId}:approved:wakeup`,
    payload: { waitKind: "approval", waitId: approvalId, itemId: identity.itemId, turnId: identity.fillTurnId,
      toolCallId: identity.toolCallId, status: "approved", nextTurnRevision: 9, answerAvailable: "[REDACTED]" } }
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("set_config")) return { rows: [{ set_config: identity.userId }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS root')) return { rows: [rootRow], rowCount: 1 }
    if (sql.includes('FROM "application_tasks"') && !sql.includes('JOIN "Job"')) return { rows: [taskRow], rowCount: 1 }
    if (sql.includes('FROM "agent_outbox"') && sql.includes('"idempotencyKey"=$4')) {
      return hasHandoff ? { rows: [outbox], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM "agent_approvals" approval')) return { rows: [scope], rowCount: 1 }
    if (sql.includes('FROM "agent_events"')) return { rows: [decision, wakeEvent], rowCount: 2 }
    throw new Error("unexpected handoff query")
  })
  return { client: { query } as unknown as PoolClient, taskRow, outbox, handoff, wake, query }
}

beforeEach(() => { control.proof = { waitId: dependency.waitId, stepCount: 2, toolCallCount: 2 }; control.calls = [] })

describe("reviewed Fill wake disposition", () => {
  it("keeps exact waiting-for-user and running approval Roots on the ordinary path", async () => {
    const waiting = ownedClient()
    await expect(readReviewedFillWakeDisposition(waiting.client, identity)).resolves.toBe("ordinary")
    const result = { status: "waiting_for_approval", waitId: identity.approvalId, stepCount: 1,
      toolCallCount: 1, finalItemId: null }
    const running = ownedClient({ ...root, status: "running", result, leaseOwner: "worker", leaseExpiresAt: new Date() })
    await expect(readReviewedFillWakeDisposition(running.client, identity)).resolves.toBe("ordinary")
    expect(control.calls).toEqual([])
  })

  it("requires exact durable settlement before classifying a dependency Root as parked", async () => {
    const parkedRoot = { ...root, status: "waiting", result: dependency }
    const test = ownedClient(parkedRoot)
    await expect(readReviewedFillWakeDisposition(test.client, identity)).resolves.toBe("parked")
    expect(control.calls).toEqual([[{ ...identity, jobId: "job" }, dependency]])
    expect(test.query.mock.calls.map(([sql]) => sql)).toEqual(expect.arrayContaining([
      expect.stringContaining("FOR UPDATE OF root"), expect.stringContaining("FOR UPDATE"),
    ]))
  })

  it("resumes only the exact current approval wake from a settled dependency park", async () => {
    const parkedRoot = { ...root, status: "waiting", result: dependency }
    const wake: AgentTurnWakeupPayload = { eventId: "wake_event", sessionId: identity.sessionId, turnId: identity.fillTurnId,
      itemId: identity.itemId, waitKind: "approval", waitId: identity.approvalId, toolCallId: identity.toolCallId,
      status: "approved", nextTurnRevision: 9 }
    const held = ownedClient(parkedRoot)
    expect(task).toMatchObject({ status: "filling", checkpoint: "submission_authorized" })

    await expect(readReviewedFillWakeDisposition(held.client, identity, wake)).resolves.toBe("approved_resume")
    await expect(deferProtectedReviewedSubmitWake(held.client, wake, identity.userId, identity.rootTaskId))
      .resolves.toBeNull()
    await expect(readReviewedFillWakeDisposition(held.client, identity, { ...wake, nextTurnRevision: 10 })).resolves.toBe("parked")
    await expect(readReviewedFillWakeDisposition(held.client, identity, { ...wake, sessionId: "foreign_session" })).resolves.toBe("parked")
    await expect(readReviewedFillWakeDisposition(ownedClient({ ...parkedRoot, turnSource: "automation" }).client, identity, wake))
      .resolves.toBe("parked")
    await expect(readReviewedFillWakeDisposition(ownedClient({ ...parkedRoot, turnExecutionMode: "legacy" }).client, identity, wake))
      .resolves.toBe("parked")
    await expect(readReviewedFillWakeDisposition(ownedClient({ ...parkedRoot, turnStatus: "waiting_for_user" }).client, identity, wake))
      .resolves.toBe("parked")
    await expect(readReviewedFillWakeDisposition(ownedClient({ ...parkedRoot, status: "running", leaseOwner: "worker",
      leaseExpiresAt: new Date("2099-01-01T00:00:00Z") }).client, identity, wake)).resolves.toBe("parked")
    expect(control.calls).toHaveLength(8)
  })

  it.each(["Stop", "active Pause"])("keeps the approved dependency wake deferred when %s is persisted", async fence => {
    const wake: AgentTurnWakeupPayload = { eventId: "wake_event", sessionId: identity.sessionId, turnId: identity.fillTurnId,
      itemId: identity.itemId, waitKind: "approval", waitId: identity.approvalId, toolCallId: identity.toolCallId,
      status: "approved", nextTurnRevision: 9 }
    const held = ownedClient({ ...root, status: "waiting", result: dependency, stopOrPausePending: true })
    await expect(readReviewedFillWakeDisposition(held.client, identity, wake)).resolves.toBe("parked")
    await expect(deferProtectedReviewedSubmitWake(held.client, wake, identity.userId, identity.rootTaskId))
      .resolves.toMatchObject({ status: "deferred" })
    const fenceRead = held.query.mock.calls.find(([sql]) => sql.includes('AS "allowed"'))?.[0]
    expect(fenceRead).toContain("turn.interrupted")
    expect(fenceRead).toContain("turn.interrupt.requested")
    expect(fenceRead).toContain("session.pause_requested")
    expect(fenceRead).toContain("session.resume_requested")
  })

  it("re-admits only the exact settled dependency for the current resumed approval lease", async () => {
    const lease = { userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId, ownerId: "worker",
      leaseVersion: 4, leaseStartedAt: new Date("2026-01-01T00:00:00Z"), leaseExpiresAt: new Date("2026-01-01T00:01:00Z") }
    const resumedRoot = { ...root, status: "running", result: dependency, leaseOwner: lease.ownerId,
      leaseExpiresAt: lease.leaseExpiresAt, turnStatus: "in_progress", turnRevision: 7,
      turnLeaseOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion,
      turnLeaseStartedAt: lease.leaseStartedAt, turnLeaseExpiresAt: lease.leaseExpiresAt }
    const resumed = { lease, approvalRevision: 3, turnRevision: 7 }
    await expect(readReviewedFillWakeDisposition(ownedClient(resumedRoot).client, identity, undefined, resumed)).resolves.toBe("ordinary")
    await expect(readReviewedFillWakeDisposition(ownedClient({ ...resumedRoot, stopOrPausePending: true }).client,
      identity, undefined, resumed)).resolves.toBe("blocked")

    const beforeRootRebind = { ...resumedRoot, status: "waiting", leaseOwner: null, leaseExpiresAt: null }
    await expect(readReviewedFillWakeDisposition(ownedClient(beforeRootRebind).client, identity, undefined, resumed))
      .resolves.toBe("ordinary")
    const staleWaitingRootLease = { ...beforeRootRebind, leaseOwner: "old-worker" }
    await expect(readReviewedFillWakeDisposition(ownedClient(staleWaitingRootLease).client, identity, undefined, resumed))
      .resolves.toBe("blocked")
    const waitingForUserRoot = { ...beforeRootRebind, status: "waiting_for_user" }
    await expect(readReviewedFillWakeDisposition(ownedClient(waitingForUserRoot).client, identity, undefined, resumed))
      .resolves.toBe("blocked")

    const changedRootLease = { ...resumedRoot, leaseOwner: "other-worker" }
    await expect(readReviewedFillWakeDisposition(ownedClient(changedRootLease).client, identity, undefined, resumed)).resolves.toBe("blocked")
    const changedTurnLease = { ...resumedRoot, turnLeaseVersion: lease.leaseVersion + 1 }
    await expect(readReviewedFillWakeDisposition(ownedClient(changedTurnLease).client, identity, undefined, resumed)).resolves.toBe("blocked")
    const staleRevision = { ...resumedRoot, turnRevision: 6 }
    await expect(readReviewedFillWakeDisposition(ownedClient(staleRevision).client, identity, undefined, resumed)).resolves.toBe("blocked")
    const waitingTurn = { ...resumedRoot, turnStatus: "waiting_for_approval" }
    await expect(readReviewedFillWakeDisposition(ownedClient(waitingTurn).client, identity, undefined, resumed)).resolves.toBe("blocked")
  })

  it("keeps ordinary approval handling for an active Root without a dependency park", async () => {
    const wake: AgentTurnWakeupPayload = { eventId: "wake_event", sessionId: identity.sessionId, turnId: identity.fillTurnId,
      itemId: identity.itemId, waitKind: "approval", waitId: identity.approvalId, toolCallId: identity.toolCallId,
      status: "approved", nextTurnRevision: 9 }
    const activeRoot = { ...root, status: "running", result: null, leaseOwner: "worker", leaseExpiresAt: new Date() }
    await expect(readReviewedFillWakeDisposition(ownedClient(activeRoot).client, identity, wake)).resolves.toBe("ordinary")
    expect(control.calls).toEqual([])
  })

  it("defers only an exact parked submit candidate", async () => {
    const payload = { eventId: "wake-event", sessionId: "session", turnId: "fill", itemId: identity.itemId,
      waitKind: "approval" as const, waitId: identity.approvalId, toolCallId: identity.toolCallId,
      status: "approved" as const, nextTurnRevision: 9 }
    await expect(observeProtectedReviewedSubmitWake(ownedClient({ ...root, status: "waiting", result: dependency, turnRevision: 10 }).client,
      payload, "owner", "root")).resolves.toMatchObject({ status: "deferred" })
    await expect(observeProtectedReviewedSubmitWake(ownedClient().client, payload, "owner", "root")).resolves.toBeNull()
    await expect(observeProtectedReviewedSubmitWake(ownedClient().client, { ...payload, waitId: "ordinary" }, "owner", "root"))
      .resolves.toBeNull()
  })

  it.each([
    [{ ...root, status: "waiting", result: { ...dependency, extra: true } }, task],
    [{ ...root, status: "waiting_for_user", result: dependency }, task],
    [root, { ...task, workerTaskId: null }],
    [root, { ...task, fillTurnUserId: "foreign" }],
    [{ ...root, id: "other-root" }, task],
  ])("fails closed for malformed or mismatched Root/application state", async (rootRow, taskRow) => {
    const test = ownedClient(rootRow, taskRow)
    await expect(readReviewedFillWakeDisposition(test.client, identity)).resolves.toBe("blocked")
    expect(control.calls).toEqual([])
  })

  it("blocks a dependency Root when its durable settlement proof is unavailable", async () => {
    control.proof = null
    await expect(readReviewedFillWakeDisposition(ownedClient({ ...root, status: "waiting", result: dependency }).client, identity))
      .resolves.toBe("blocked")
  })

  it("defers the exact live Workbench handoff until its Task becomes authorized", async () => {
    const fixture = handoffClient()
    const result = await readReviewedFillWakeDisposition(fixture.client, identity, fixture.wake)
    expect(result).toBe("handoff_pending")
    expect(fixture.query.mock.calls.some(([sql]) => sql.includes('"idempotencyKey"=$4'))).toBe(true)
    fixture.taskRow.status = "filling"
    fixture.taskRow.checkpoint = "submission_authorized"
    fixture.taskRow.workerTaskId = "submit_worker"
    await expect(readReviewedFillWakeDisposition(fixture.client, identity, fixture.wake)).resolves.toBe("ordinary")
  })

  it("defers a handoff for the original running Root after its lease expires", async () => {
    const fixture = handoffClient(originalRunningRoot)
    const classifyWake = () => deferProtectedReviewedSubmitWake(fixture.client, fixture.wake, identity.userId, identity.rootTaskId)
    await expect(classifyWake()).resolves.toMatchObject({ status: "deferred", turnId: identity.fillTurnId })
    expect(control.calls).toEqual([])

    fixture.taskRow.status = "filling"
    fixture.taskRow.checkpoint = "submission_authorized"
    fixture.taskRow.workerTaskId = "submit_worker"
    await expect(classifyWake()).resolves.toBeNull()
  })

  it("blocks an original running Root with no exact pending handoff", async () => {
    const fixture = handoffClient(originalRunningRoot, false)
    await expect(readReviewedFillWakeDisposition(fixture.client, identity, fixture.wake)).resolves.toBe("blocked")
  })

  it.each(["scope hash", "published row", "decision identity", "stale revision"] as const)(
    "does not treat a %s handoff as pending", async fault => {
      const fixture = handoffClient()
      const wake = fault === "stale revision" ? { ...fixture.wake, nextTurnRevision: 10 } : fixture.wake
      if (fault === "scope hash") fixture.handoff.scopeHash = "e".repeat(64)
      if (fault === "published row") fixture.outbox.publishedAt = new Date()
      if (fault === "decision identity") fixture.handoff.decisionEventId = "different_decision"
      await expect(readReviewedFillWakeDisposition(fixture.client, identity, wake)).resolves.toBe("blocked")
    })

  it("advances only after a row completes and resets only after an empty page", async () => {
    const rows = [
      { id: "wake-1", aggregateId: "session", payload: {}, createdAt: "2026-12-01 10:00:00.000" },
      { id: "wake-2", aggregateId: "session", payload: {}, createdAt: "2026-12-01 10:00:01.000" },
    ]
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 }
      if (sql.includes('ORDER BY "createdAt" DESC')) {
        return { rows: [rows.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id))[0]], rowCount: 1 }
      }
      if (!sql.includes("FOR UPDATE SKIP LOCKED")) throw new Error("unexpected page query")
      const after = values?.[1] ? Date.parse(String(values[1])) : -Infinity
      const afterId = String(values?.[2] ?? "")
      const through = Date.parse(String(values?.[3]))
      const throughId = String(values?.[4] ?? "")
      const pending = rows.filter(row => Date.parse(row.createdAt) > after
        || (Date.parse(row.createdAt) === after && row.id > afterId)).filter(row => Date.parse(row.createdAt) < through
          || (Date.parse(row.createdAt) === through && row.id <= throughId))
      const selected = pending.slice(0, Number(values?.[5]))
      return { rows: selected, rowCount: selected.length }
    })
    const client = { query, release: vi.fn() } as unknown as PoolClient
    const pool = { connect: vi.fn(async () => client) }
    const pager = createGenericWakeupPager(pool, 1)
    const first = await pager.next()
    expect(first).toMatchObject([{ id: "wake-1" }])
    await expect(pager.next()).resolves.toMatchObject([{ id: "wake-1" }])
    pager.advance(first[0]!)
    const second = await pager.next()
    expect(second).toMatchObject([{ id: "wake-2" }])
    pager.advance(second[0]!)
    await expect(pager.next()).resolves.toEqual([])
    await expect(createGenericWakeupPager(pool, 1).next()).resolves.toMatchObject([{ id: "wake-1" }])
    const pageCalls = query.mock.calls.filter(([sql]) => sql.includes("FOR UPDATE SKIP LOCKED"))
    expect(pageCalls[0]?.[0]).toContain('(\"createdAt\",\"id\")>(\$2::timestamp,\$3::text)')
    expect(pageCalls[0]?.[0]).toContain('(\"createdAt\",\"id\")<=(\$4::timestamp,\$5::text)')
    expect(pageCalls[2]?.[1]).toEqual(["agent.turn.wakeup", "2026-12-01 10:00:00.000", "wake-1",
      "2026-12-01 10:00:01.000", "wake-2", 1])
  })

  it("bounds each drain while preserving the next row for the next poll", async () => {
    const rows = Array.from({ length: 18 }, (_, index) => ({ id: `wake-${String(index).padStart(2, "0")}`,
      aggregateId: "session", payload: {}, createdAt: new Date(Date.UTC(2026, 11, 1, 10, 0, index)) }))
    const query = vi.fn(async (_sql: string, values?: unknown[]) => {
      if (values === undefined) return { rows: [], rowCount: 0 }
      if (_sql.includes('ORDER BY "createdAt" DESC')) {
        const latest = rows.slice().sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))[0]
        return { rows: latest ? [{ id: latest.id, createdAt: latest.createdAt.toISOString().replace("T", " ").replace("Z", "") }] : [], rowCount: latest ? 1 : 0 }
      }
      const after = values[1] ? Date.parse(String(values[1])) : -Infinity
      const afterId = String(values[2] ?? ""), through = Date.parse(String(values[3])), throughId = String(values[4] ?? "")
      const pending = rows.filter(row => row.createdAt.getTime() > after
        || (row.createdAt.getTime() === after && row.id > afterId)).filter(row => row.createdAt.getTime() < through
          || (row.createdAt.getTime() === through && row.id <= throughId))
      const selected = pending.slice(0, Number(values[5])).map(row => ({ ...row,
        createdAt: row.createdAt.toISOString().replace("T", " ").replace("Z", "") }))
      return { rows: selected, rowCount: selected.length }
    })
    const client = { query, release: vi.fn() } as unknown as PoolClient
    const pool = { connect: vi.fn(async () => client) }
    const firstDrain = createGenericWakeupPager(pool, 1)
    for (let index = 0; index < 16; index += 1) {
      const page = await firstDrain.next()
      expect(page[0]?.id).toBe(`wake-${String(index).padStart(2, "0")}`)
      firstDrain.advance(page[0]!)
    }
    await expect(firstDrain.next()).resolves.toEqual([])
    const nextDrain = createGenericWakeupPager(pool, 1)
    await expect(nextDrain.next()).resolves.toMatchObject([{ id: "wake-16" }])
  })

  it("revisits an older pending row after a fixed-through sweep with new arrivals", async () => {
    const rows = [
      { id: "wake-0", aggregateId: "session", payload: {}, createdAt: "2026-12-01 10:00:00.000" },
      { id: "wake-1", aggregateId: "session", payload: {}, createdAt: "2026-12-01 10:00:01.000" },
    ]
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 }
      if (sql.includes('ORDER BY "createdAt" DESC')) {
        const latest = rows.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
        return { rows: latest ? [latest] : [], rowCount: latest ? 1 : 0 }
      }
      if (!values || !sql.includes("FOR UPDATE SKIP LOCKED")) throw new Error("unexpected page query")
      const after = values[1] ? Date.parse(String(values[1])) : -Infinity
      const afterId = String(values[2] ?? ""), through = Date.parse(String(values[3])), throughId = String(values[4] ?? "")
      const pending = rows.filter(row => Date.parse(row.createdAt) > after
        || (Date.parse(row.createdAt) === after && row.id > afterId)).filter(row => Date.parse(row.createdAt) < through
          || (Date.parse(row.createdAt) === through && row.id <= throughId))
      const selected = pending.slice(0, Number(values[5]))
      return { rows: selected, rowCount: selected.length }
    })
    const client = { query, release: vi.fn() } as unknown as PoolClient
    const pool = { connect: vi.fn(async () => client) }
    const firstSweep = createGenericWakeupPager(pool, 1)
    const earlier = await firstSweep.next()
    expect(earlier[0]?.id).toBe("wake-0")
    firstSweep.advance(earlier[0]!)
    rows.push({ id: "wake-2", aggregateId: "session", payload: {}, createdAt: "2026-12-01 10:00:02.000" })
    const through = await firstSweep.next()
    expect(through[0]?.id).toBe("wake-1")
    firstSweep.advance(through[0]!)
    await expect(firstSweep.next()).resolves.toEqual([])
    await expect(createGenericWakeupPager(pool, 1).next()).resolves.toMatchObject([{ id: "wake-0" }])
  })
})

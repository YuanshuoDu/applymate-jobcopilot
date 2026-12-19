import { beforeEach, describe, expect, it, vi } from "vitest"

const graphMocks = vi.hoisted(() => ({ prepare: vi.fn(), persist: vi.fn(), readSponsorship: vi.fn() }))
vi.mock("./task-graph-pg-lifecycle.js", () => ({
  prepareGraphTransition: graphMocks.prepare,
  persistGraphTransition: graphMocks.persist,
}))
vi.mock("./sponsorship-observation-binder.js", () => ({ readSponsorshipWaitObservationsWithClient: graphMocks.readSponsorship }))

import { reconcileDurableSubagentWaits } from "./durable-subagent-wait-resolver.js"

const now = new Date("2026-10-22T10:00:00.000Z")

type DispatchFixture = { id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: Record<string, unknown>; attemptCount: number; publishedAt: Date | null }

function fixture(input: { targetStatus?: string; targetIds?: string[]; scoutTarget?: boolean; request?: Record<string, unknown>; deadline?: Date; rawDeadlineShiftMs?: number; targetParent?: string; rootOwnedWait?: boolean; includeRootOwnedWaitInCandidateScan?: boolean; batchSize?: number; dispatchRow?: DispatchFixture | null; deadlineCrossesDuringResume?: boolean; deadlineCrossesAfterTargets?: boolean; scheduleUpdateMiss?: boolean; parentDeadlineExpiresDuringSchedule?: boolean } = {}) {
  const calls: { sql: string; params: unknown[] }[] = []
  const queryRowCounts = { candidateSessions: undefined as number | undefined, lockedWaits: undefined as number | undefined }
  const deadlineAt = input.deadline ?? new Date(now.getTime() + 30_000)
  const state = { waitStatus: "waiting", parentStatus: "waiting", matched: [] as string[], nextReconcileAt: null as string | null, result: null as Record<string, unknown> | null,
    resolvedAt: null as Date | null, waitUpdatedAt: null as Date | null, parentUpdatedAt: null as Date | null, outbox: input.dispatchRow ? 1 : 0,
    dispatchRow: input.dispatchRow ? structuredClone(input.dispatchRow) : null as DispatchFixture | null }
  let rollbackSnapshot: typeof state | undefined
  let candidateSnapshot: typeof state | undefined
  let deadlineReads = 0
  const cloneState = () => ({ ...state, matched: [...state.matched], result: state.result ? structuredClone(state.result) : null,
    dispatchRow: state.dispatchRow ? structuredClone(state.dispatchRow) : null })
  const targetIds = input.targetIds ?? ["child-1", "child-2"]
  const wait = {
    id: "wait-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: input.rootOwnedWait ? "root-1" : "parent-1", rootTaskId: "root-1", parentAttempt: 3,
    targetTaskIds: targetIds, mode: "all", status: state.waitStatus,
    deadlineAt: new Date(deadlineAt.getTime() + (input.rawDeadlineShiftMs ?? 0)), deadlineAtUtc: deadlineAt.toISOString(),
    matchedTaskIds: [], result: { request: input.request ?? { targetTaskIds: targetIds, mode: "all", timeoutMs: 30_000 } },
  }
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params })
      if (sql === "BEGIN") { rollbackSnapshot = cloneState(); return { rows: [], rowCount: 1 } }
      if (sql === "ROLLBACK") { if (rollbackSnapshot) Object.assign(state, rollbackSnapshot); rollbackSnapshot = undefined; return { rows: [], rowCount: 1 } }
      if (sql === "COMMIT") { rollbackSnapshot = undefined; return { rows: [], rowCount: 1 } }
      if (sql === "SAVEPOINT child_wait_candidate") { candidateSnapshot = cloneState(); return { rows: [], rowCount: 1 } }
      if (sql === "ROLLBACK TO SAVEPOINT child_wait_candidate") { if (candidateSnapshot) Object.assign(state, candidateSnapshot); return { rows: [], rowCount: 1 } }
      if (sql === "RELEASE SAVEPOINT child_wait_candidate") { candidateSnapshot = undefined; return { rows: [], rowCount: 1 } }
      if (sql.includes("set_config")) return { rows: [], rowCount: 1 }
      if (sql.startsWith('SELECT clock_timestamp() AS "checkedAt"')) return { rows: [{ checkedAt: now }], rowCount: 1 }
      if (sql.includes('wait."deadlineAt" <= clock."checkedAt" AS "elapsed"')) {
        const read = deadlineReads++
        const elapsed = input.deadlineCrossesAfterTargets ? read > 0 : deadlineAt.getTime() <= now.getTime()
        const checkedAt = input.deadlineCrossesAfterTargets && read > 0 ? new Date(deadlineAt.getTime() + 1) : now
        return { rows: [{ elapsed, checkedAt: checkedAt.toISOString() }], rowCount: 1 }
      }
      if (sql.includes('parent."absoluteDeadlineAt" IS NOT NULL') && sql.includes('AS "expired"')) {
        const rows = input.parentDeadlineExpiresDuringSchedule ? [{ expired: true }] : [{ expired: false }]
        return { rows, rowCount: 1 }
      }
      if (sql.startsWith('SELECT 1 FROM "sub_agent_tasks"')) {
        const live = !input.deadlineCrossesDuringResume
        return { rows: live ? [{}] : [], rowCount: live ? 1 : 0 }
      }
      if (sql.includes('SELECT session."id", session."userId"') && sql.includes('JOIN "sub_agent_tasks" AS parent')) {
        const excludesRootWait = input.rootOwnedWait && !input.includeRootOwnedWaitInCandidateScan
          && sql.includes('parent."parentTaskId" IS NOT NULL')
        const rows = excludesRootWait ? [] : [{ id: "session-1", userId: "user-1" }]
        queryRowCounts.candidateSessions = rows.length
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('SELECT wait."id", wait."userId"') && sql.includes('FOR UPDATE OF parent, step, wait')) {
        const excludesRootWait = input.rootOwnedWait && sql.includes('parent."parentTaskId" IS NOT NULL')
        const rows = excludesRootWait ? [] : [wait]
        queryRowCounts.lockedWaits = rows.length
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("ANY($1::text[])")) return { rows: targetIds.map((id, index) => ({
        id, parentTaskId: input.targetParent ?? (input.rootOwnedWait ? "root-1" : "parent-1"), rootTaskId: "root-1", turnId: "turn-1", sessionId: "session-1", userId: "user-1",
        status: index === 1 ? input.targetStatus ?? "completed" : "completed", role: input.scoutTarget ? "scout" : index === 0 ? "writer" : "reviewer", taskType: input.scoutTarget ? "job_discovery" : index === 0 ? "cover_letter_draft" : "cover_letter_review", attemptCount: 1, context: {},
        result: index === 0 ? { title: "safe" } : { score: 1 }, failureReason: null,
      })), rowCount: targetIds.length }
      if (sql.includes('UPDATE "agent_wait_conditions"') && sql.includes('SET "nextReconcileAt"')) {
        if (input.deadlineCrossesDuringResume) return { rows: [], rowCount: 0 }
        if (input.scheduleUpdateMiss) return { rows: [], rowCount: 0 }
        state.nextReconcileAt = "db-now-plus-five-seconds"; return { rows: [{ id: "wait-1" }], rowCount: 1 }
      }
      if (sql.includes('UPDATE "agent_wait_conditions"')) {
        if (input.deadlineCrossesAfterTargets && params[0] === "ready") return { rows: [], rowCount: 0 }
        state.waitStatus = String(params[0]); state.matched = JSON.parse(String(params[1])); state.result = JSON.parse(String(params[2])) as Record<string, unknown>
        state.resolvedAt = params[3] as Date; state.waitUpdatedAt = params[3] as Date
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('UPDATE "sub_agent_tasks"')) { state.parentStatus = "queued"; state.parentUpdatedAt = params[0] as Date; return { rows: [], rowCount: 1 } }
      if (sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes('WHERE dispatch."idempotencyKey" = $1')) {
        return { rows: state.dispatchRow ? [structuredClone(state.dispatchRow)] : [], rowCount: state.dispatchRow ? 1 : 0 }
      }
      if (sql.includes('UPDATE "agent_outbox" AS dispatch')) {
        const [payload, id, topic, aggregateId, idempotencyKey, attemptCount, taskId, sessionId, rootTaskId, ownerId] = params
        const row = state.dispatchRow
        if (!row || row.id !== id || row.topic !== topic || row.aggregateId !== aggregateId || row.idempotencyKey !== idempotencyKey
          || row.attemptCount !== attemptCount || row.payload.taskId !== taskId || row.payload.sessionId !== sessionId
          || row.payload.rootTaskId !== rootTaskId || row.payload.ownerId !== ownerId) return { rows: [], rowCount: 0 }
        row.payload = JSON.parse(String(payload)); row.attemptCount += 1
        return { rows: [{ attemptCount: row.attemptCount }], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO "agent_outbox"')) {
        const predicate = 'WHERE "agent_outbox"."topic" = \'agent.subagent.dispatch\' AND "agent_outbox"."aggregateId" = EXCLUDED."aggregateId"'
        if (!sql.includes(predicate)) throw new Error("Child dispatch conflict predicate is invalid")
        const [id, sessionId, idempotencyKey, serializedPayload] = params
        state.outbox += 1
        state.dispatchRow = {
          id: String(id), topic: "agent.subagent.dispatch", aggregateId: String(sessionId), idempotencyKey: String(idempotencyKey),
          payload: JSON.parse(String(serializedPayload)) as Record<string, unknown>, attemptCount: 0, publishedAt: null,
        }
        return { rows: [{ idempotencyKey: state.dispatchRow.idempotencyKey }], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  return { pool: { connect: async () => client }, calls, queryRowCounts, state }
}

describe("reconcileDurableSubagentWaits", () => {
  beforeEach(() => {
    graphMocks.prepare.mockReset().mockResolvedValue(null)
    graphMocks.persist.mockReset().mockResolvedValue(undefined)
    graphMocks.readSponsorship.mockReset()
  })

  it("locks sessions before waits, resolves an all-condition, and queues the same parent attempt", async () => {
    const fake = fixture()
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now, batchSize: 4, ownerId: "recover-1" })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })
    expect(fake.state).toMatchObject({ waitStatus: "ready", parentStatus: "queued", matched: ["child-1", "child-2"], outbox: 1 })
    const sessionLock = fake.calls.findIndex(call => call.sql.includes('SELECT session."id", session."userId"'))
    const waitLock = fake.calls.findIndex(call => call.sql.includes('FOR UPDATE OF parent, step, wait'))
    const targetRead = fake.calls.findIndex(call => call.sql.includes('ANY($1::text[])'))
    const waitUpdate = fake.calls.findIndex(call => call.sql.includes('UPDATE "agent_wait_conditions"'))
    const parentUpdate = fake.calls.find(call => call.sql.includes('UPDATE "sub_agent_tasks"'))
    const dispatch = fake.calls.find(call => call.sql.includes('INSERT INTO "agent_outbox"'))
    expect(sessionLock).toBeGreaterThanOrEqual(0)
    expect(waitLock).toBeGreaterThan(sessionLock)
    expect(targetRead).toBeGreaterThan(waitLock)
    expect(waitUpdate).toBeGreaterThan(targetRead)
    expect(parentUpdate?.sql).not.toContain('SET "attemptCount"')
    expect(parentUpdate?.sql).toContain('"status" = \'waiting\'')
    expect(dispatch?.params[2]).toBe("subagent-dispatch:parent-1")
    expect(dispatch?.sql).toContain("ON CONFLICT (\"idempotencyKey\") DO UPDATE")
    expect(dispatch?.sql).not.toContain('"attemptCount"')
  })

  it("persists caller-read Scout status and does not reread it across the deadline retry", async () => {
    const jobId = "11111111-1111-4111-8111-111111111111"
    graphMocks.readSponsorship.mockResolvedValue([{ jobId, sourceRef: "saved_job_listing", observation: {
      schemaVersion: "agent-harness.v2.job-sponsorship-observation-public.v1", status: "not_checked", reason: "not_performed",
    }, guidance: "Use owner-scoped jobs.get for this Job. Sponsorship interpretation remains unverified without an independent same-role, same-country review bound to the exact source." }])
    const fake = fixture({ targetIds: ["scout-child"], scoutTarget: true, deadlineCrossesAfterTargets: true })
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toMatchObject({ resolved: 1, woken: 1 })
    expect(graphMocks.readSponsorship).toHaveBeenCalledTimes(1)
    expect(fake.state.result).toMatchObject({ outcome: { tasks: [{ result: { sponsorshipObservations: [{ jobId }] } }] } })
    expect(fake.state.waitStatus).toBe("timed_out")
  })

  it("preserves a phone-shaped owner-scoped target ID while redacting sensitive request prose", async () => {
    const targetId = "subagent-00000000-0000-4000-8000-000000000001"
    const fake = fixture({ targetIds: [targetId], request: {
      targetTaskIds: [targetId], mode: "all", timeoutMs: 30_000,
      note: "contact +1 (415) 555-0134 or child-wait@example.invalid",
    } })

    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })

    const update = fake.calls.find(call => call.sql.includes('UPDATE "agent_wait_conditions"'))
    const saved = JSON.parse(String(update?.params[2])) as { request: { targetTaskIds: string[]; note: string } }
    expect(saved.request.targetTaskIds).toEqual([targetId])
    expect(saved.request.note).not.toContain("415")
    expect(saved.request.note).not.toContain("child-wait@example.invalid")
    expect(saved.request.note).toContain("[REDACTED_PHONE]")
    expect(saved.request.note).toContain("[REDACTED_EMAIL]")
  })

  it.each([
    ["different targets", { targetTaskIds: ["child-1", "foreign-child"], mode: "all", timeoutMs: 30_000 }],
    ["missing targets", { mode: "all", timeoutMs: 30_000 }],
  ])("fails closed when the persisted request has %s", async (_label, request) => {
    const fake = fixture({ request })

    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 0, woken: 0 })

    expect(fake.state).toMatchObject({ waitStatus: "waiting", parentStatus: "waiting", outbox: 0 })
    const schedule = fake.calls.find(call => call.sql.includes('UPDATE "agent_wait_conditions"'))
    expect(schedule?.sql).toContain('SET "nextReconcileAt"')
    expect(schedule?.sql).not.toContain('SET "status"')
    expect(fake.state.nextReconcileAt).toBe("db-now-plus-five-seconds")
    expect(fake.calls.some(call => call.sql.includes('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(graphMocks.prepare).not.toHaveBeenCalled()
  })

  it("filters root-owned waits out of the candidate session scan", async () => {
    const fake = fixture({ rootOwnedWait: true })
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 0, resolved: 0, woken: 0 })

    const candidate = fake.calls.find(call => call.sql.includes('SELECT session."id", session."userId"'))
    expect(candidate?.sql).toContain('parent."parentTaskId" IS NOT NULL')
    expect(fake.queryRowCounts.candidateSessions).toBe(0)
    expect(fake.calls.some(call => call.sql.includes('SELECT wait."id", wait."userId"'))).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_wait_conditions"'))).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.state).toMatchObject({ waitStatus: "waiting", parentStatus: "waiting", outbox: 0 })
  })

  it("excludes a root-owned wait when the locked row scan rechecks its owner", async () => {
    const fake = fixture({ rootOwnedWait: true, includeRootOwnedWaitInCandidateScan: true })
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 0, resolved: 0, woken: 0 })

    const candidate = fake.calls.find(call => call.sql.includes('SELECT session."id", session."userId"'))
    const waitRows = fake.calls.find(call => call.sql.includes('SELECT wait."id", wait."userId"'))
    expect(candidate?.sql).toContain('parent."parentTaskId" IS NOT NULL')
    expect(fake.queryRowCounts.candidateSessions).toBe(1)
    expect(waitRows?.sql).toContain('parent."parentTaskId" IS NOT NULL')
    expect(fake.queryRowCounts.lockedWaits).toBe(0)
    expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_wait_conditions"'))).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.state).toMatchObject({ waitStatus: "waiting", parentStatus: "waiting", outbox: 0 })
  })

  it("persists a wake dispatch only when the conflict predicate is valid and session-scoped", async () => {
    const fake = fixture()
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now, ownerId: "recover-1" })).resolves.toEqual({
      scanned: 1, resolved: 1, woken: 1,
    })

    const dispatch = fake.calls.find(call => call.sql.includes('INSERT INTO "agent_outbox"'))
    expect(dispatch?.sql).toContain('WHERE "agent_outbox"."topic" = \'agent.subagent.dispatch\' AND "agent_outbox"."aggregateId" = EXCLUDED."aggregateId"')
    expect(dispatch?.params[1]).toBe("session-1")
    expect(dispatch?.params[2]).toBe("subagent-dispatch:parent-1")
    expect(fake.state).toMatchObject({ waitStatus: "ready", parentStatus: "queued", outbox: 1 })
    expect(fake.state.dispatchRow).toMatchObject({
      topic: "agent.subagent.dispatch", aggregateId: "session-1", idempotencyKey: "subagent-dispatch:parent-1",
      payload: { taskId: "parent-1", sessionId: "session-1", rootTaskId: "root-1" },
    })
    expect(fake.state.dispatchRow?.payload.ownerId).toEqual(expect.any(String))
  })

  it("rolls back one candidate when the parent deadline crosses without failing the whole scan", async () => {
    const fake = fixture({ deadlineCrossesDuringResume: true })
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 0, woken: 0 })

    const waitUpdate = fake.calls.find(call => call.sql.includes('UPDATE "agent_wait_conditions"'))
    const parentUpdate = fake.calls.find(call => call.sql.includes('UPDATE "sub_agent_tasks"'))
    expect(waitUpdate?.sql).toContain('parent."absoluteDeadlineAt" IS NULL OR parent."absoluteDeadlineAt" > clock_timestamp()')
    expect(parentUpdate?.sql).toContain('"absoluteDeadlineAt" IS NULL OR "absoluteDeadlineAt" > clock_timestamp()')
    expect(fake.state).toMatchObject({ waitStatus: "waiting", parentStatus: "waiting", outbox: 0 })
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(true)
    expect(fake.calls.map(call => call.sql)).toContain("ROLLBACK TO SAVEPOINT child_wait_candidate")
    expect(fake.calls.map(call => call.sql)).toContain("COMMIT")
  })

  it("leaves a nonterminal any/all wait parked until a child or timeout resolves it", async () => {
    const fake = fixture({ targetStatus: "running" })
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 0, woken: 0 })
    expect(fake.state.waitStatus).toBe("waiting")
    expect(fake.state.parentStatus).toBe("waiting")
    expect(fake.state.nextReconcileAt).toBe("db-now-plus-five-seconds")
    expect(fake.state.outbox).toBe(0)
  })

  it("fails the transaction when a still-live locked wait cannot advance its schedule", async () => {
    const fake = fixture({ targetStatus: "running", scheduleUpdateMiss: true })
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now }))
      .rejects.toThrow("Child wait schedule update lost its eligibility fence")
    expect(fake.calls.map(call => call.sql)).toContain("ROLLBACK")
    expect(fake.calls.map(call => call.sql)).not.toContain("COMMIT")
    expect(fake.state).toMatchObject({ waitStatus: "waiting", parentStatus: "waiting", outbox: 0, nextReconcileAt: null })
  })

  it("skips only the candidate whose exact parent deadline elapsed during schedule advancement", async () => {
    const fake = fixture({ targetStatus: "running", scheduleUpdateMiss: true, parentDeadlineExpiresDuringSchedule: true })
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 0, woken: 0 })
    const deadlineCheck = fake.calls.find(call => call.sql.includes('AS "expired"'))
    expect(deadlineCheck?.sql).toContain('wait."stepId" = $6')
    expect(deadlineCheck?.sql).toContain('parent."absoluteDeadlineAt" <= timezone(\'UTC\', clock_timestamp())')
    expect(fake.state).toMatchObject({ waitStatus: "waiting", parentStatus: "waiting", nextReconcileAt: null, outbox: 0 })
    expect(fake.calls.map(call => call.sql)).toContain("COMMIT")
    expect(fake.calls.map(call => call.sql)).not.toContain("ROLLBACK")
  })

  it("uses the database deadline result even when a caller supplies a stale process clock", async () => {
    const fake = fixture({ targetStatus: "running", deadline: new Date(now.getTime() - 1) })
    const stale = new Date(now.getTime() - 60_000)
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now: stale })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })
    expect(fake.state.waitStatus).toBe("timed_out")
  })

  it("builds the persisted receipt from the SQL-projected UTC deadline instead of the raw timestamp value", async () => {
    const deadlineAt = new Date(now.getTime() + 30_000)
    const fake = fixture({ deadline: deadlineAt, rawDeadlineShiftMs: -10 * 60 * 60 * 1000 })
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })
    const write = fake.calls.find(call => call.sql.includes('UPDATE "agent_wait_conditions"') && !call.sql.includes('SET "nextReconcileAt"'))
    const result = JSON.parse(String(write?.params[2])) as { outcome: { deadlineAt: string } }
    expect(result.outcome.deadlineAt).toBe(deadlineAt.toISOString())
  })

  it("retries as timed out when the deadline crosses after target locking but before the ready write", async () => {
    const fake = fixture({ deadlineCrossesAfterTargets: true })
    const deadlineAt = new Date(now.getTime() + 30_000)
    const transition = { event: { type: "task.queued" } }
    graphMocks.prepare.mockResolvedValueOnce(transition)
    const staleCallerClock = new Date(now.getTime() - 60_000)
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now: staleCallerClock })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })
    const targetLock = fake.calls.findIndex(call => call.sql.includes("ANY($1::text[])") && call.sql.includes("FOR SHARE OF task"))
    const deadlineRead = fake.calls.findIndex(call => call.sql.includes('wait."deadlineAt" <= clock."checkedAt" AS "elapsed"'))
    const waitWrites = fake.calls.filter(call => call.sql.includes('UPDATE "agent_wait_conditions"') && !call.sql.includes('SET "nextReconcileAt"'))
    expect(targetLock).toBeGreaterThanOrEqual(0)
    expect(deadlineRead).toBeGreaterThan(targetLock)
    expect(fake.calls[deadlineRead]?.sql).toContain('to_char(clock."checkedAt"')
    expect(fake.calls[deadlineRead]?.sql).toContain("WITH clock AS MATERIALIZED")
    expect(waitWrites.map(call => call.params[0])).toEqual(["ready", "timed_out"])
    expect(waitWrites[0]?.sql).toContain('"deadlineAt" > timezone')
    expect(waitWrites[0]?.sql).toContain('"deadlineAt" <= timezone')
    const outcome = fake.state.result?.outcome as Record<string, unknown> | undefined
    expect(fake.state).toMatchObject({ waitStatus: "timed_out", parentStatus: "queued", matched: ["child-1", "child-2"], outbox: 1 })
    expect(outcome).toMatchObject({ status: "timed_out", matchedTaskIds: ["child-1", "child-2"] })
    expect(fake.state.resolvedAt?.getTime()).toBeGreaterThanOrEqual(deadlineAt.getTime())
    expect(fake.state.waitUpdatedAt).toEqual(fake.state.resolvedAt)
    expect(fake.state.parentUpdatedAt).toEqual(fake.state.resolvedAt)
    expect(graphMocks.prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      taskId: "parent-1", sessionId: "session-1", type: "task.queued", attemptCount: 3, waitRowId: "wait-1",
    }))
    expect(graphMocks.persist).toHaveBeenCalledWith(expect.anything(), transition, fake.state.resolvedAt)
  })

  it("scopes a directly expired wait's queued lifecycle receipt to that persisted wait row", async () => {
    const transition = { event: { type: "task.queued" } }
    graphMocks.prepare.mockResolvedValueOnce(transition)
    const fake = fixture({ deadline: new Date(now.getTime() - 1) })

    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })

    expect(fake.state).toMatchObject({ waitStatus: "timed_out", parentStatus: "queued", outbox: 1 })
    expect(graphMocks.prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      taskId: "parent-1", sessionId: "session-1", type: "task.queued", attemptCount: 3, waitRowId: "wait-1",
    }))
    expect(graphMocks.persist).toHaveBeenCalledWith(expect.anything(), transition, now)
  })

  it("times out exactly once and fails closed when a target is no longer a direct child", async () => {
    const timedOut = fixture({ targetStatus: "running", deadline: new Date(now.getTime() - 1) })
    await expect(reconcileDurableSubagentWaits(timedOut.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })
    expect(timedOut.state).toMatchObject({ waitStatus: "timed_out", matched: ["child-1"], parentStatus: "queued", outbox: 1 })

    const outOfScope = fixture({ targetParent: "other-parent" })
    await expect(reconcileDurableSubagentWaits(outOfScope.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 0, woken: 0 })
    expect(outOfScope.state.waitStatus).toBe("waiting")
    expect(outOfScope.state.outbox).toBe(0)
  })

  it("persists the queued TaskGraph event with the durable dispatch", async () => {
    const transition = { event: { type: "task.queued" } }
    graphMocks.prepare.mockResolvedValueOnce(transition)
    const fake = fixture()
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })
    expect(graphMocks.prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      taskId: "parent-1", sessionId: "session-1", type: "task.queued", attemptCount: 3, waitRowId: "wait-1",
    }))
    expect(graphMocks.persist).toHaveBeenCalledWith(expect.anything(), transition, now)
    expect(fake.state).toMatchObject({ waitStatus: "ready", parentStatus: "queued", outbox: 1 })
  })

  it("resolves a wait but leaves its graph-blocked parent parked without dispatch", async () => {
    graphMocks.prepare.mockResolvedValueOnce({ blocked: true })
    const fake = fixture()
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 0 })
    expect(fake.state).toMatchObject({ waitStatus: "ready", parentStatus: "waiting", outbox: 0 })
  })

  it.each([
    ["published", new Date("2026-10-22T09:59:00.000Z")],
    ["pending", null],
  ] as const)("rotates the owner and generation of an existing %s dispatch while graph-blocked", async (_label, publishedAt) => {
    graphMocks.prepare.mockResolvedValueOnce({ blocked: true })
    const fake = fixture({ dispatchRow: {
      id: "dispatch-1", topic: "agent.subagent.dispatch", aggregateId: "session-1", idempotencyKey: "subagent-dispatch:parent-1",
      payload: { taskId: "parent-1", sessionId: "session-1", rootTaskId: "root-1", ownerId: "stale-owner" }, attemptCount: 4, publishedAt,
    } })

    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 0 })

    expect(fake.state).toMatchObject({ waitStatus: "ready", parentStatus: "waiting", outbox: 1 })
    expect(fake.state.dispatchRow).toMatchObject({ attemptCount: 5, publishedAt })
    expect(fake.state.dispatchRow?.payload).toMatchObject({ taskId: "parent-1", sessionId: "session-1", rootTaskId: "root-1" })
    expect(fake.state.dispatchRow?.payload.ownerId).not.toBe("stale-owner")
    expect(fake.calls.some(call => call.sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(fake.calls.some(call => call.sql.includes('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(graphMocks.persist).not.toHaveBeenCalled()
  })

  it("defers a malformed matching dispatch row without changing wait, parent, or dispatch state", async () => {
    graphMocks.prepare.mockResolvedValueOnce({ blocked: true })
    const fake = fixture({ dispatchRow: {
      id: "dispatch-1", topic: "agent.subagent.dispatch", aggregateId: "session-1", idempotencyKey: "subagent-dispatch:parent-1",
      payload: { taskId: "other-task", sessionId: "session-1", rootTaskId: "root-1", ownerId: "stale-owner" }, attemptCount: 4, publishedAt: null,
    } })

    await expect(reconcileDurableSubagentWaits(fake.pool as never, { now })).resolves.toEqual({ scanned: 1, resolved: 0, woken: 0 })

    expect(fake.state).toMatchObject({ waitStatus: "waiting", parentStatus: "waiting", nextReconcileAt: "db-now-plus-five-seconds", outbox: 1 })
    expect(fake.state.dispatchRow?.payload.taskId).toBe("other-task")
    expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_outbox" AS dispatch'))).toBe(false)
  })

  it("bounds scan work before opening a transaction", async () => {
    const fake = fixture()
    await expect(reconcileDurableSubagentWaits(fake.pool as never, { batchSize: 101 })).rejects.toThrow("batch size")
    expect(fake.calls).toHaveLength(0)
  })
})

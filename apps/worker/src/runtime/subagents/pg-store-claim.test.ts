import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { SessionPauseRequestedError } from "../session-gate.js"
import { claimSubagentTask, matchesPublishedSubagentDispatch } from "./pg-store-claim.js"
import { PAUSE_DEFERRED_MARKER, normalizeSubagentPolicy, type SubagentJobPayload } from "./types.js"
import { parseSubagentDispatchJobId, SUBAGENT_DISPATCH_IDENTITY_MISMATCH, subagentDispatchJobId } from "./dispatch-identity.js"
import { hasScheduledGateResumeAcknowledgement } from "./scheduled-gate-resume-admission.js"
import { SCHEDULED_AUDIT_ROLE, SCHEDULED_AUDIT_TASK_TYPE } from "./scheduled-audit-contract.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-template-definitions.js"

const graphMocks = vi.hoisted(() => ({ prepare: vi.fn(), persist: vi.fn() }))
const retryBudgetMocks = vi.hoisted(() => ({ admit: vi.fn() }))
vi.mock("./scheduled-gate-resume-admission.js", () => ({ hasScheduledGateResumeAcknowledgement: vi.fn() }))
vi.mock("./task-graph-pg-lifecycle.js", () => ({
  prepareGraphTransition: graphMocks.prepare,
  persistGraphTransition: graphMocks.persist,
}))
vi.mock("./pg-store-claim-budget-exhaustion.js", () => ({ admitQueuedChildRetryOrFail: retryBudgetMocks.admit }))

const input = {
  taskId: "child-1", sessionId: "session-1", ownerId: "worker-1", rootTaskId: "root-1",
  policy: normalizeSubagentPolicy({ maxConcurrency: 2 }), now: new Date("2026-10-06T10:00:00Z"),
}

type DeferredFence = { lastError: string | null; payload?: unknown; publishedAt?: unknown; attemptCount?: unknown }
function poolFixture(options: { pause?: boolean; rootInterrupted?: boolean; turnUnavailable?: boolean; childWaitResumable?: boolean; currentWaitId?: string; historicalWaitIds?: readonly string[]; resumableWaitRows?: readonly string[]; gateResumeStep?: boolean; taskAttemptCount?: number; maxAttempts?: number; role?: string; taskType?: string; allowedActions?: readonly string[]; failureReason?: string | null; outbox?: DeferredFence; graphDeadlineAt?: Date | null; expiredGraphChild?: boolean; retryReservation?: boolean } = {}) {
  const calls: string[] = []
  const parameters: Array<unknown[] | undefined> = []
  let taskStatus = "queued"
  const outbox = options.outbox ? { id: "dispatch-1", ...options.outbox, payload: options.outbox.payload ?? { taskId: "child-1", sessionId: "session-1", rootTaskId: "root-1", ownerId: "worker-1" } } : null
  const role = options.role ?? (options.gateResumeStep ? "prepare" : "analyst")
  const taskType = options.taskType ?? (options.gateResumeStep ? "scheduled_taskgraph_gate" : "test")
  const task = { id: "child-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
    path: "/root-1/child-1", depth: 1, role, taskType, status: "running", goal: "inspect", constraints: [],
    successCriteria: [], allowedActions: options.allowedActions ?? [], context: {}, expectedOutputSchema: {}, attemptCount: options.taskAttemptCount ?? 1, maxAttempts: options.maxAttempts ?? 3,
    leaseOwner: "worker-1", leaseExpiresAt: new Date("2026-10-06T10:01:00Z"), startedAt: null,
    absoluteDeadlineAt: options.graphDeadlineAt ?? null, leaseSegmentStartedAt: null,
    interruptRequestedAt: null, failureReason: options.failureReason ?? null }
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push(sql)
      parameters.push(params)
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 1 }
      if (sql.includes('SELECT "userId" FROM "agent_sessions"')) return { rows: [{ userId: "user-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes('JOIN "agent_sessions" AS session')) return outbox
        ? { rows: [{ payload: outbox.payload, attemptCount: outbox.attemptCount, publishedAt: outbox.publishedAt }], rowCount: 1 }
        : { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_sessions" AS session') && sql.includes("FOR UPDATE")) return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1 }
      if (sql.includes('SELECT set_config')) return { rows: [], rowCount: 1 }
      if (sql.includes('SELECT "turnId", "rootTaskId"')) return { rows: [{ turnId: "turn-1", rootTaskId: "root-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return options.turnUnavailable
        ? { rows: [], rowCount: 0 }
        : { rows: [{ id: "turn-1" }], rowCount: 1 }
      if (sql.includes('SELECT "id", "turnId", "status", "attemptCount", "interruptRequestedAt"')) return { rows: [{ id: "root-1", turnId: "turn-1", status: "running", attemptCount: 1, interruptRequestedAt: options.rootInterrupted ? new Date() : null }], rowCount: 1 }
      if (sql.includes('SELECT "id", "turnId", "rootTaskId", "parentTaskId"')) return { rows: [{ id: "child-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", status: taskStatus, interruptRequestedAt: null,
        role, taskType, allowedActions: options.allowedActions ?? [],
        attemptCount: options.taskAttemptCount ?? 1, maxAttempts: options.maxAttempts ?? 3 }], rowCount: 1 }
      if (sql.includes('SELECT session."id" FROM "agent_sessions"')) return options.pause ? { rows: [], rowCount: 0 } : { rows: [{ id: "session-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes("FOR UPDATE")) return outbox ? { rows: [outbox], rowCount: 1 } : { rows: [], rowCount: 0 }
      if (sql.startsWith('SELECT wait."id"') && sql.includes('FROM "sub_agent_tasks" AS task JOIN "agent_wait_conditions" AS wait')) {
        if (!options.childWaitResumable) return { rows: [], rowCount: 0 }
        const latestWaitPredicateCount = sql.split('wait."id" = (SELECT currentWait."id"').length - 1
        const rows = options.resumableWaitRows ?? (latestWaitPredicateCount >= 2
          ? [options.currentWaitId ?? "current-wait-row"]
          : options.historicalWaitIds ?? [options.currentWaitId ?? "current-wait-row"])
        return { rows: rows.map(id => ({ id })), rowCount: rows.length }
      }
      if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
      if (sql.includes('SELECT DISTINCT item."stepId"')) return options.gateResumeStep ? { rows: [{ stepId: "root-step-1" }], rowCount: 1 } : { rows: [], rowCount: 0 }
      if (sql.includes('SELECT task."turnId", task."rootTaskId"')) return { rows: [{ turnId: "turn-1", rootTaskId: "root-1", parentTaskId: null, attemptCount: 0, userId: "user-1" }], rowCount: 1 }
      if (sql.startsWith('UPDATE "sub_agent_tasks"')) {
        const exactWait = options.childWaitResumable === true
        const currentDispatch = params?.[7] === true
        const gateResume = params?.[8] === true
        const scheduledAudit = params?.[9] === true
        const sameAttemptContinuation = currentDispatch && exactWait
        const exhausted = (options.taskAttemptCount ?? 1) >= (options.maxAttempts ?? 3)
        const rowCount = options.expiredGraphChild || (exactWait || gateResume) && !currentDispatch || exhausted && !(currentDispatch && (exactWait || gateResume)) ? 0 : 1
        if (rowCount === 1 && options.gateResumeStep && gateResume) task.attemptCount += 1
        if (rowCount === 1 && role === "scout" && !sameAttemptContinuation) task.attemptCount = (options.taskAttemptCount ?? 1) + 1
        if (rowCount === 1 && scheduledAudit && !sameAttemptContinuation) task.failureReason = null
        return { rows: [], rowCount }
      }
      if (sql.startsWith('INSERT INTO "agent_child_step_reservations"')) return { rows: [], rowCount: options.retryReservation ? 1 : 0 }
      if (sql.includes('SELECT reservation."state"')) return options.retryReservation
        ? { rows: [{ ...task, state: "reserved", claimedAt: null }], rowCount: 1 }
        : { rows: [], rowCount: 0 }
      if (sql.startsWith('UPDATE "agent_child_step_reservations"')) return { rows: [], rowCount: options.retryReservation ? 1 : 0 }
      if (sql.startsWith('UPDATE "agent_outbox" SET "lastError" = NULL')) { if (outbox) outbox.lastError = null; return { rows: [], rowCount: 1 } }
      if (sql.startsWith("SELECT task.*")) return { rows: [task], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as Pick<pg.Pool, "connect">, calls, parameters, client, outbox,
    setTaskStatus: (status: string) => { taskStatus = status } }
}

beforeEach(() => {
  graphMocks.prepare.mockReset().mockResolvedValue(null)
  graphMocks.persist.mockReset().mockResolvedValue(undefined)
  retryBudgetMocks.admit.mockReset().mockResolvedValue(true)
})

describe("atomic child claim pause fence", () => {
  it("locks Session and Turn, checks fresh admission, then locks root and child before incrementing attempt", async () => {
    const fake = poolFixture()
    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toMatchObject({ id: "child-1", attemptCount: 1 })
    const at = (part: string) => fake.calls.findIndex(sql => sql.includes(part))
    const session = at('FROM "agent_sessions" AS session')
    const turn = at('FROM "agent_turns"')
    const admission = at('SELECT session."id" FROM "agent_sessions"')
    const root = at('SELECT "id", "turnId", "status", "attemptCount", "interruptRequestedAt" FROM "sub_agent_tasks"')
    const child = at('SELECT "id", "turnId", "rootTaskId", "parentTaskId", "status", "interruptRequestedAt", "role", "taskType"')
    const update = fake.calls.findIndex(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))
    expect(session).toBeLessThan(turn)
    expect(turn).toBeLessThan(admission)
    expect(admission).toBeLessThan(root)
    expect(root).toBeLessThan(child)
    expect(admission).toBeLessThan(update)
  })

  it("starts a fresh bounded execution segment for each Graph claim without replacing the first start time", async () => {
    const deadline = new Date("2026-10-06T11:00:00Z")
    const fake = poolFixture({ graphDeadlineAt: deadline })
    await expect(claimSubagentTask(fake.pool, input, 600_000)).resolves.toMatchObject({ id: "child-1", absoluteDeadlineAt: deadline })
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(update).toContain('"leaseSegmentStartedAt" = CASE WHEN task."absoluteDeadlineAt" IS NULL THEN task."leaseSegmentStartedAt" ELSE clock_timestamp() END')
    expect(update).toContain('"leaseExpiresAt" = LEAST(clock_timestamp() + ($4 * INTERVAL \'1 millisecond\')')
    expect(update).toContain('COALESCE(task."absoluteDeadlineAt", \'infinity\'::timestamptz)')
    expect(update).toContain('"startedAt" = COALESCE("startedAt", clock_timestamp())')
    expect(update).toContain('task."absoluteDeadlineAt" > clock_timestamp()')
  })

  it("rejects a Graph claim when the database clock reaches its absolute deadline", async () => {
    const fake = poolFixture({ graphDeadlineAt: input.now, expiredGraphChild: true })
    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toBeNull()
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(update).toContain('task."absoluteDeadlineAt" > clock_timestamp()')
    expect(fake.calls.at(-1)).toBe("COMMIT")
  })

  it("does not claim or spend an attempt when pause admission is denied", async () => {
    const fake = poolFixture({ pause: true })
    await expect(claimSubagentTask(fake.pool, input, 60_000)).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(fake.calls.at(-1)).toBe("ROLLBACK")
  })

  it("keeps a non-Scout claim on the existing path when shared Step reservations are enabled", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    try {
      const fake = poolFixture()
      await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toMatchObject({ id: "child-1", attemptCount: 1 })
      expect(retryBudgetMocks.admit).not.toHaveBeenCalled()
      expect(fake.calls.some(sql => sql.includes('"agent_child_step_reservations"'))).toBe(false)
    } finally { vi.unstubAllEnvs() }
  })

  it("keeps a direct Scout retry on the legacy path when shared Step reservations are off", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "false")
    try {
      const fake = poolFixture({ role: "scout", taskType: "job_discovery", allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions,
        taskAttemptCount: 1 })
      await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toMatchObject({ id: "child-1", attemptCount: 2 })
      expect(retryBudgetMocks.admit).not.toHaveBeenCalled()
      expect(fake.calls.some(sql => sql.includes('"agent_child_step_reservations"'))).toBe(false)
    } finally { vi.unstubAllEnvs() }
  })

  it("rolls back a direct Scout claim when its exact attempt reservation is missing", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    try {
      const fake = poolFixture({ role: "scout", taskType: "job_discovery", allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions, taskAttemptCount: 0 })
      await expect(claimSubagentTask(fake.pool, input, 60_000)).rejects.toThrow("root_child_step_reservation_missing")
      expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(true)
      expect(fake.calls.at(-1)).toBe("ROLLBACK")
    } finally { vi.unstubAllEnvs() }
  })

  it("creates a retry reservation only inside an advancing claim after a locked capacity check", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    try {
      const fake = poolFixture({ role: "scout", taskType: "job_discovery", allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions,
        taskAttemptCount: 1, retryReservation: true })
      let capacityAt = -1
      retryBudgetMocks.admit.mockImplementation(async () => { capacityAt = fake.calls.length; return true })
      await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toMatchObject({ id: "child-1", attemptCount: 2 })
      const root = fake.calls.findIndex(sql => sql.includes('SELECT "id", "turnId", "status", "attemptCount", "interruptRequestedAt"'))
      const taskUpdate = fake.calls.findIndex(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))
      const reserve = fake.calls.findIndex(sql => sql.startsWith('INSERT INTO "agent_child_step_reservations"'))
      expect(retryBudgetMocks.admit).toHaveBeenCalledWith(expect.anything(), {
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
        taskId: "child-1", attemptCount: 1, now: input.now,
      })
      expect(root).toBeLessThan(taskUpdate)
      expect(root).toBeLessThan(capacityAt)
      expect(capacityAt).toBe(taskUpdate)
      expect(taskUpdate).toBeLessThan(reserve)
      expect(fake.calls.at(-1)).toBe("COMMIT")
    } finally { vi.unstubAllEnvs() }
  })

  it("terminalizes a capacity-rejected retry under the exact locked attempt and ACKs only after persistence", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    retryBudgetMocks.admit.mockResolvedValue(false)
    try {
      const fake = poolFixture({ role: "scout", taskType: "job_discovery", allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions,
        taskAttemptCount: 1 })
      retryBudgetMocks.admit.mockImplementation(async () => { fake.setTaskStatus("failed"); return false })
      await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toBeNull()
      await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toBeNull()
      expect(retryBudgetMocks.admit).toHaveBeenCalledWith(expect.anything(), { userId: "user-1", sessionId: "session-1",
        turnId: "turn-1", rootTaskId: "root-1", taskId: "child-1", attemptCount: 1, now: input.now })
      expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
      expect(fake.calls.some(sql => sql.startsWith('INSERT INTO "agent_child_step_reservations"'))).toBe(false)
      expect(retryBudgetMocks.admit).toHaveBeenCalledOnce()
      expect(fake.calls.at(-1)).toBe("COMMIT")
    } finally { vi.unstubAllEnvs() }
  })

  it("does not ACK a rejected retry when terminal graph persistence fails", async () => {
    vi.stubEnv("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED", "true")
    retryBudgetMocks.admit.mockRejectedValue(new Error("graph_reconcile_failed"))
    try {
      const fake = poolFixture({ role: "scout", taskType: "job_discovery", allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions,
        taskAttemptCount: 1 })
      await expect(claimSubagentTask(fake.pool, input, 60_000)).rejects.toThrow("graph_reconcile_failed")
      expect(fake.calls.at(-1)).toBe("ROLLBACK")
    } finally { vi.unstubAllEnvs() }
  })

  it("returns the existing non-admission result for an unavailable Turn before claim writes", async () => {
    const fake = poolFixture({ turnUnavailable: true })
    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toBeNull()
    expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(fake.calls.some(sql => sql.includes("COUNT(*)::int"))).toBe(false)
    expect(fake.calls.at(-1)).toBe("COMMIT")
  })

  it("does not claim a child after the locked root has been interrupted", async () => {
    const fake = poolFixture({ rootInterrupted: true })
    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toBeNull()
    expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
  })

  it("rejects a stale deferred delivery owner atomically before spending an attempt", async () => {
    const payload: SubagentJobPayload = { taskId: "child-1", sessionId: "session-1", rootTaskId: "root-1", ownerId: "new-generation-owner" }
    const fake = poolFixture({ outbox: { lastError: PAUSE_DEFERRED_MARKER, payload } })
    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toBeNull()
    expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
    const task = fake.calls.findIndex(sql => sql.includes('SELECT "id", "turnId", "rootTaskId", "parentTaskId"'))
    const fence = fake.calls.findIndex(sql => sql.includes('FROM "agent_outbox" AS dispatch'))
    expect(fence).toBeGreaterThan(task)
    expect(fake.calls.at(-1)).toBe("COMMIT")
  })

  it("allows the current deferred owner and retains its fence across the claim", async () => {
    const fake = poolFixture({ outbox: { lastError: PAUSE_DEFERRED_MARKER } })
    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toMatchObject({ id: "child-1", attemptCount: 1 })
    expect(fake.outbox?.lastError).toBe(PAUSE_DEFERRED_MARKER)
    const fence = fake.calls.findIndex(sql => sql.includes('FROM "agent_outbox" AS dispatch'))
    const claim = fake.calls.findIndex(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))
    expect(fence).toBeLessThan(claim)
    expect(fake.calls.some(sql => sql.startsWith('UPDATE "agent_outbox" SET "lastError" = NULL'))).toBe(false)
  })

  it("resumes an exact durable child wait at the current attempt and keeps the outbox generation separate", async () => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 3), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture({ childWaitResumable: true, taskAttemptCount: 3, maxAttempts: 3,
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 4 } })
    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000)).resolves.toMatchObject({ id: "child-1", attemptCount: 3 })
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(update).toContain('"attemptCount" = CASE WHEN $8::boolean AND (SELECT COUNT(*) = 1')
    expect(update).toContain('task."parentTaskId" IS NOT NULL AND task."status" = \'queued\'')
    expect(update).toContain('step."attempt" = task."attemptCount"')
    expect(update).toContain('step."status" = \'waiting_for_tool\'')
    expect(update).toContain('step."ordinal" = (SELECT MAX(currentStep."ordinal")')
    expect(update).toContain('currentStep."attempt" = task."attemptCount"')
    expect(update).not.toContain(`task."attemptCount'`)
    expect(update).toContain('continuation."ordinal" = (SELECT MIN(later."ordinal")')
    expect(update).toContain('continuation."ordinal" = (SELECT MAX(currentStep."ordinal")')
    expect(update).toContain('currentStep."attempt" = task."attemptCount"))))\n    AND wait."status" IN')
    expect(update).toContain('step."status" IN (\'waiting_for_tool\', \'completed\')')
    expect(update).toContain('wait."id" = (SELECT currentWait."id"')
    expect(update).toContain('currentWaitStep."taskId" = task."id" AND currentWaitStep."attempt" = task."attemptCount"')
    expect(update).not.toContain('currentWait."status" IN')
    expect(update).not.toContain('currentWait."stepId" = step."id"')
    expect(update).toContain('ORDER BY currentWaitStep."ordinal" DESC, currentWait."createdAt" DESC, currentWait."id" DESC LIMIT 1')
    expect(update).toContain('wait."status" IN (\'ready\', \'timed_out\') AND wait."suspendedAt" IS NOT NULL')
    expect(update).toContain('wait."consumedAt" IS NULL AND step."status" = \'waiting_for_tool\'')
    expect(update.match(/wait\."consumedAt" IS NULL/g)).toHaveLength(4)
    expect(update).toContain('"attemptCount" < "maxAttempts" OR ($8::boolean AND (SELECT COUNT(*) = 1')
    expect(update).toContain('AND (NOT ((SELECT COUNT(*) = 1')
    expect(fake.parameters[fake.calls.indexOf(update)]).toEqual(["child-1", "session-1", "worker-1", 60_000, "turn-1", "root-1", "user-1", true, false, false])
    expect(fake.outbox).toMatchObject({ attemptCount: 4 })
  })

  it.each([
    ["unconsumed latest wait step", "ready-wait-row"],
    ["consumed wait with its latest continuation step", "consumed-wait-row"],
  ])("binds a resumed claim to the exact %s and validated dispatch generation", async (_label, currentWaitId) => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 3), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const graph = { event: { type: "task.started" } }
    graphMocks.prepare.mockResolvedValueOnce(graph)
    const fake = poolFixture({ childWaitResumable: true, currentWaitId, taskAttemptCount: 3, maxAttempts: 3,
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 4 } })

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .resolves.toMatchObject({ id: "child-1", attemptCount: 3 })

    const waitReadIndex = fake.calls.findIndex(sql => sql.startsWith('SELECT wait."id"'))
    const waitRead = fake.calls[waitReadIndex]
    const waitReadSql = waitRead ?? ""
    expect(waitReadIndex).toBeGreaterThan(-1)
    expect(waitReadSql).toContain('wait."id" = (SELECT currentWait."id"')
    expect(waitReadSql).toContain('ORDER BY currentWaitStep."ordinal" DESC, currentWait."createdAt" DESC, currentWait."id" DESC LIMIT 1')
    expect(waitReadSql).toContain('wait."consumedAt" IS NULL AND step."status" = \'waiting_for_tool\'')
    expect(waitReadSql).toContain('continuation."ordinal" = (SELECT MIN(later."ordinal")')
    expect(fake.parameters[waitReadIndex]).toEqual(["child-1", "session-1", "user-1"])
    expect(graphMocks.prepare).toHaveBeenCalledWith(expect.anything(), {
      taskId: "child-1", sessionId: "session-1", type: "task.started", attemptCount: 4,
      waitRowId: currentWaitId, waitDispatchGeneration: 3,
    })
    expect(graphMocks.persist).toHaveBeenCalledWith(expect.anything(), graph, input.now)
  })

  it("selects the latest resumable wait identity when older wait rows remain in history", async () => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 3), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const graph = { event: { type: "task.started" } }
    graphMocks.prepare.mockResolvedValueOnce(graph)
    const fake = poolFixture({ childWaitResumable: true, currentWaitId: "latest-wait-row",
      historicalWaitIds: ["older-wait-row", "latest-wait-row"], taskAttemptCount: 3, maxAttempts: 3,
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 4 } })

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .resolves.toMatchObject({ id: "child-1", attemptCount: 3 })

    const waitReadIndex = fake.calls.findIndex(sql => sql.startsWith('SELECT wait."id"'))
    const waitRead = fake.calls[waitReadIndex] ?? ""
    expect(waitRead.split('wait."id" = (SELECT currentWait."id"').length - 1).toBe(2)
    expect(waitRead).toContain('ORDER BY currentWaitStep."ordinal" DESC, currentWait."createdAt" DESC, currentWait."id" DESC LIMIT 1')
    expect(graphMocks.prepare).toHaveBeenCalledWith(expect.anything(), {
      taskId: "child-1", sessionId: "session-1", type: "task.started", attemptCount: 4,
      waitRowId: "latest-wait-row", waitDispatchGeneration: 3,
    })
  })

  it("fails closed if the resumable wait identity query returns multiple candidates", async () => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 3), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture({ childWaitResumable: true, resumableWaitRows: ["wait-a", "wait-b"],
      taskAttemptCount: 3, maxAttempts: 3,
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 4 } })

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .rejects.toThrow("child_wait_resume_identity_ambiguous")
    expect(graphMocks.prepare).not.toHaveBeenCalled()
    expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(fake.calls.at(-1)).toBe("ROLLBACK")
  })

  it("does not let a direct claim resume a persisted wait without the current published dispatch identity", async () => {
    const fake = poolFixture({ childWaitResumable: true, taskAttemptCount: 3, maxAttempts: 3 })
    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toBeNull()
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(update).toContain('AND (NOT ((SELECT COUNT(*) = 1')
    expect(fake.parameters[fake.calls.indexOf(update)]?.[7]).toBe(false)
  })

  it("admits a Gate claim beyond ordinary maxAttempts only for the exact private N-to-N+1 answer receipt", async () => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 3), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    vi.mocked(hasScheduledGateResumeAcknowledgement).mockClear()
    vi.mocked(hasScheduledGateResumeAcknowledgement).mockResolvedValue(true)
    const fake = poolFixture({ gateResumeStep: true, taskAttemptCount: 3, maxAttempts: 3,
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 4 } })

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .resolves.toMatchObject({ id: "child-1", attemptCount: 4 })
    expect(hasScheduledGateResumeAcknowledgement).toHaveBeenCalledWith(expect.anything(), {
      taskId: "child-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", attemptCount: 3,
    })
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(update).toContain('"attemptCount" < "maxAttempts" OR ($8::boolean AND')
    expect(update).toContain('OR $9::boolean')
    expect(fake.parameters[fake.calls.indexOf(update)]?.slice(7)).toEqual([true, true, false])
  })

  it.each([false, true] as const)("uses the strict Gate acknowledgement result (%s) for an exhausted claim", async acknowledged => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 3), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    vi.mocked(hasScheduledGateResumeAcknowledgement).mockClear()
    vi.mocked(hasScheduledGateResumeAcknowledgement).mockResolvedValue(acknowledged)
    const fake = poolFixture({ gateResumeStep: true, taskAttemptCount: 3, maxAttempts: 3,
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 4 } })

    if (acknowledged) {
      await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000)).resolves.toMatchObject({ id: "child-1" })
    } else {
      await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000)).resolves.toBeNull()
    }
    expect(hasScheduledGateResumeAcknowledgement).toHaveBeenCalledWith(expect.anything(), {
      taskId: "child-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", attemptCount: 3,
    })
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(fake.parameters[fake.calls.indexOf(update)]?.slice(7)).toEqual([true, acknowledged, false])
  })

  it("does not authorize an exhausted Gate claim without the published dispatch identity", async () => {
    vi.mocked(hasScheduledGateResumeAcknowledgement).mockClear()
    const fake = poolFixture({ gateResumeStep: true, taskAttemptCount: 3, maxAttempts: 3 })

    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toBeNull()
    expect(hasScheduledGateResumeAcknowledgement).not.toHaveBeenCalled()
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(fake.parameters[fake.calls.indexOf(update)]?.slice(7)).toEqual([false, false, false])
  })

  it("clears a prior failure reason on a fresh scheduled Audit attempt", async () => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 1), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture({ role: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE,
      failureReason: "scheduled_audit_handoff_retryable",
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 2 } })

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .resolves.toMatchObject({ id: "child-1", failureReason: null })
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(update).toContain('"failureReason" = CASE WHEN $10::boolean AND NOT ($8::boolean AND (SELECT COUNT(*) = 1')
    expect(fake.parameters[fake.calls.indexOf(update)]?.slice(7)).toEqual([true, false, true])
  })

  it.each([
    { role: "analyst", taskType: SCHEDULED_AUDIT_TASK_TYPE },
    { role: SCHEDULED_AUDIT_ROLE, taskType: "native_verification" },
  ])("preserves a failure reason unless both scheduled Audit identity fields match ($role/$taskType)", async ({ role, taskType }) => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 1), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture({ role, taskType, failureReason: "preserve-this-reason",
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 2 } })

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .resolves.toMatchObject({ id: "child-1", failureReason: "preserve-this-reason" })
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(fake.parameters[fake.calls.indexOf(update)]?.[9]).toBe(false)
  })

  it("preserves a scheduled Audit failure reason on a same-attempt durable-wait continuation", async () => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 3), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture({ role: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE,
      failureReason: "preserve-this-reason", childWaitResumable: true, taskAttemptCount: 3, maxAttempts: 3,
      outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 4 } })

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .resolves.toMatchObject({ id: "child-1", failureReason: "preserve-this-reason" })
    const update = fake.calls.find(sql => sql.startsWith('UPDATE "sub_agent_tasks"')) ?? ""
    expect(fake.parameters[fake.calls.indexOf(update)]?.slice(7)).toEqual([true, false, true])
  })

  it("preserves ordinary outbox and direct-claim owner compatibility", async () => {
    vi.mocked(hasScheduledGateResumeAcknowledgement).mockClear()
    const fake = poolFixture({ outbox: { lastError: "queue_add_failed", payload: { taskId: "child-1", sessionId: "session-1", rootTaskId: "root-1", ownerId: "normal-outbox-owner" } } })
    await expect(claimSubagentTask(fake.pool, input, 60_000)).resolves.toMatchObject({ id: "child-1" })
    expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(true)
    expect(hasScheduledGateResumeAcknowledgement).not.toHaveBeenCalled()
  })

  it("accepts only the exact published outbox generation before counting or mutating a task", async () => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 2), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture({ outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 3 } })

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .resolves.toMatchObject({ id: "child-1", attemptCount: 1 })
    const dispatch = fake.calls.findIndex(sql => sql.includes('FROM "agent_outbox" AS dispatch'))
    const running = fake.calls.findIndex(sql => sql.includes("COUNT(*)::int"))
    const update = fake.calls.findIndex(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))
    expect(dispatch).toBeGreaterThan(-1)
    expect(dispatch).toBeLessThan(running)
    expect(running).toBeLessThan(update)
    expect(fake.outbox).toMatchObject({ attemptCount: 3, lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z") })
  })

  it.each([
    { label: "missing outbox", identityTaskId: input.taskId },
    { label: "unpublished outbox", identityTaskId: input.taskId, outbox: { lastError: null, publishedAt: null, attemptCount: 3 } },
    { label: "stale generation", identityTaskId: input.taskId, outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 2 } },
    { label: "wrong published owner", identityTaskId: input.taskId, outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 3, payload: { taskId: "child-1", sessionId: "session-1", rootTaskId: "root-1", ownerId: "other-worker" } } },
    { label: "malformed published payload", identityTaskId: input.taskId, outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 3, payload: { taskId: "child-1", sessionId: "session-1", rootTaskId: "root-1", ownerId: "worker-1", extra: true } } },
    { label: "wrong task identity", identityTaskId: "other-task", outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 3 } },
  ] as const)("rejects $label before claim writes", async ({ identityTaskId, outbox }) => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(identityTaskId, 2), identityTaskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture(outbox ? { outbox } : {})
    const originalOutbox = fake.outbox ? { ...fake.outbox } : null

    await expect(claimSubagentTask(fake.pool, { ...input, dispatchIdentity: identity }, 60_000))
      .rejects.toMatchObject({ code: SUBAGENT_DISPATCH_IDENTITY_MISMATCH })
    expect(fake.calls.some(sql => sql.includes("COUNT(*)::int"))).toBe(false)
    expect(fake.calls.some(sql => sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(fake.outbox).toEqual(originalOutbox)
    expect(fake.calls.at(-1)).toBe("ROLLBACK")
  })

  it("uses a SELECT-only owner-scoped read to recognize the current published generation", async () => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 2), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture({ outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 3 } })
    const payload: SubagentJobPayload = { taskId: input.taskId, sessionId: input.sessionId, rootTaskId: input.rootTaskId, ownerId: input.ownerId }

    await expect(matchesPublishedSubagentDispatch(fake.pool, { payload, dispatchIdentity: identity })).resolves.toBe(true)
    expect(fake.calls.some(sql => sql.includes('SELECT "userId" FROM "agent_sessions"'))).toBe(true)
    const dispatchIndex = fake.calls.findIndex(sql => sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes('JOIN "agent_sessions" AS session'))
    expect(dispatchIndex).toBeGreaterThan(-1)
    expect(fake.parameters[dispatchIndex]).toEqual([input.sessionId, input.taskId, input.rootTaskId, "user-1"])
    expect(fake.calls[dispatchIndex]).toMatch(/JOIN "sub_agent_tasks" AS task[\s\S]*JOIN "agent_turns" AS turn/)
    expect(fake.calls.every(sql => !/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(true)
    expect(fake.calls.at(-1)).toBe("COMMIT")
  })

  it.each([
    { label: "missing dispatch", outbox: undefined },
    { label: "stale generation", outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 2 } },
    { label: "unpublished dispatch", outbox: { lastError: null, publishedAt: null, attemptCount: 3 } },
    { label: "different owner tuple", outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 3, payload: { taskId: "child-1", sessionId: "session-1", rootTaskId: "root-1", ownerId: "other-worker" } } },
    { label: "malformed payload", outbox: { lastError: null, publishedAt: new Date("2026-10-06T09:59:00Z"), attemptCount: 3, payload: { taskId: "child-1", sessionId: "session-1", rootTaskId: "root-1", ownerId: "worker-1", extra: true } } },
  ] as const)("returns false for a read-only $label mismatch", async ({ outbox }) => {
    const identity = parseSubagentDispatchJobId(subagentDispatchJobId(input.taskId, 2), input.taskId)
    if (!identity) throw new Error("Fixture dispatch ID did not parse")
    const fake = poolFixture(outbox ? { outbox } : {})
    const payload: SubagentJobPayload = { taskId: input.taskId, sessionId: input.sessionId, rootTaskId: input.rootTaskId, ownerId: input.ownerId }

    await expect(matchesPublishedSubagentDispatch(fake.pool, { payload, dispatchIdentity: identity })).resolves.toBe(false)
    expect(fake.calls.every(sql => !/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(true)
    expect(fake.calls.at(-1)).toBe("COMMIT")
  })
})

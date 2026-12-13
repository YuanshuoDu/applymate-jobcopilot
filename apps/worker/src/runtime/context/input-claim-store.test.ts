import { readFileSync } from "node:fs"

import { describe, expect, it, vi } from "vitest"
import type pg from "pg"

import { createPgInputClaimStore, createPgInputClaimTransaction, type InputClaimTransaction, type TaskGraphPlanningStepReader } from "./input-claim-store.js"
import { attachAnalystCoverageCandidate, withAnalystCoverageObservation, type AnalystCoverageCandidate } from "./task-graph-analyst-coverage-context.js"
import { buildObservedSteeringMarker } from "./steering-marker-store.js"

const scope = { userId: "user-a" }
const createdAt = new Date("2026-09-01T16:00:00.000Z")

type FakeOptions = { noNewInputs?: boolean; coverageRows?: Record<string, unknown>[]; sessionStatus?: string; sessionVisible?: boolean; sessionUserId?: string; turnVisible?: boolean; leaseValid?: boolean; failOn?: string; activeRow?: Record<string, unknown> | null; candidateDelivery?: "steer" | "follow_up"; followUpRows?: Record<string, unknown>[]; existingRows?: Record<string, unknown>[] }

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "input-1", sessionId: "session-a", targetTurnId: "turn-a", userId: "user-a", clientMessageId: "client-1",
    delivery: "steer", status: "consumed", content: [{ type: "text", text: "Dublin only" }], acceptedSequence: "4",
    consumedByStepId: "step-a", consumedAt: createdAt, createdAt, ...overrides,
  }
}

function makeClient(options: FakeOptions = {}) {
  const calls: Array<{ text: string; values: readonly unknown[] }> = []
  const sessionStatus = options.sessionStatus ?? "running"
  const sessionVisible = options.sessionVisible ?? true
  const sessionUserId = options.sessionUserId ?? scope.userId
  const turnVisible = options.turnVisible ?? true
  const client = {
    query: vi.fn(async (sql: unknown, values: readonly unknown[] = []) => {
      const text = String(sql); calls.push({ text, values })
      if (options.failOn && text.includes(options.failOn)) throw new Error("fixture query failure")
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(text) || text.includes("set_config") || text.includes("SAVEPOINT")) return { rows: [] }
      if (text.includes("FROM pg_settings") && text.includes('AS "outerLockTimeout"')) return { rows: [{
        outerLockTimeout: "2s", outerStatementTimeout: "9s", lockTimeoutMs: 2000, statementTimeoutMs: 9000,
      }] }
      if (text.includes('AS "graphDigest"')) return { rows: options.coverageRows ?? [] }
      if (options.coverageRows && text.startsWith('SELECT task.*, session.')) return { rows: [{ id: "task-a" }] }
      if (options.coverageRows && text.startsWith('SELECT "id" FROM "agent_steps"')) return { rows: [{ id: "step-a" }] }
      if (options.coverageRows && text.startsWith("WITH wall_clock AS MATERIALIZED")) return { rows: [{ turnLeaseValid: true, parentLeaseValid: true }] }
      if (text.includes('FROM "agent_sessions"') && text.includes('"status" NOT IN') && text.includes("FOR UPDATE")) {
        const matched = sessionVisible && values[0] === "session-a" && values[1] === sessionUserId && !["aborted", "archived"].includes(sessionStatus)
        return { rows: matched ? [{ id: "session-a" }] : [] }
      }
      if (text.includes('FROM "agent_turns"') && text.includes("FOR UPDATE")) {
        return { rows: turnVisible && (options.leaseValid ?? true) ? [{ id: "turn-a" }] : [] }
      }
      if (text.includes('FROM "sub_agent_tasks"')) return { rows: values[0] === "task-a" ? [{ id: "task-a" }] : [] }
      if (text.startsWith('SELECT "id", "turnId", "taskId", "type", "actor", "correlationId", "payload", "sequence" FROM "agent_events"')) return { rows: [] }
      if (text.includes("WITH candidates")) return { rows: !options.noNewInputs && (options.candidateDelivery !== "follow_up" || values[6] === "input-2") ? [row({ id: "input-2", delivery: options.candidateDelivery ?? "steer", acceptedSequence: "5" })] : [] }
      if (text.includes('FROM "agent_inputs"') && text.includes('"delivery" = \'follow_up\'')) return { rows: (options.followUpRows ?? []).filter(input => input.id === values[3]) }
      if (text.includes('FROM "agent_inputs"') && text.includes("FOR SHARE")) return { rows: options.activeRow === null ? [] : [row(options.activeRow ?? {})] }
      if (text.startsWith("UPDATE \"agent_sessions\"")) return { rows: [{ eventSequence: "9" }] }
      if (text.startsWith('INSERT INTO "agent_events"')) return { rowCount: 1, rows: [] }
      if (text.startsWith('INSERT INTO "agent_outbox"')) return { rowCount: 1, rows: [] }
      if (text.includes('FROM "agent_steps"')) return { rows: [{ inputThroughSequence: "0", consumedInputIds: [] }] }
      if (text.includes('FROM "agent_inputs"') && text.includes("FOR UPDATE")) return { rows: options.existingRows ?? [] }
      if (text.includes('UPDATE "agent_steps"')) return { rowCount: 1, rows: [] }
      throw new Error(`unexpected SQL: ${text}`)
    }),
    release: vi.fn(),
  }
  return { client, calls, pool: { connect: vi.fn(async () => client) } as unknown as pg.Pool }
}

async function transaction(store: ReturnType<typeof createPgInputClaimStore>): Promise<void> {
  await store.withTransaction(async (tx: InputClaimTransaction) => {
    const checkpoint = await tx.getCheckpoint({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a" })
    const claimed = await tx.claimInputs({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", checkpoint, rebuild: false, now: createdAt })
    await tx.persistCheckpoint({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", checkpoint: { inputThroughSequence: 5n, consumedInputIds: claimed.inputs.map((item) => item.id) } })
  })
}

describe("PostgreSQL AgentInput claim store", () => {
  it("binds a caller-owned transaction without taking over its lifecycle", async () => {
    const fake = makeClient()
    const transaction = createPgInputClaimTransaction(fake.client as never, scope)
    await transaction.getCheckpoint({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a" })
    expect(fake.calls.map(call => call.text)).not.toEqual(expect.arrayContaining(["BEGIN", "COMMIT", "ROLLBACK"]))
    expect(fake.calls.some(call => call.text.includes("set_config"))).toBe(false)
    expect(fake.client.release).not.toHaveBeenCalled()
  })

  it("keeps the planning provenance reader on the exact claim transaction client", async () => {
    const fake = makeClient()
    const state = { current: { revision: 3, nodes: [], sourceIntent: [] }, graphItemId: "graph-a", currentInputCheckpoint: { inputThroughSequence: 4n } }
    const read: TaskGraphPlanningStepReader = async (client, input) => {
      expect(client).toBe(fake.client)
      expect(input).toEqual({ stepId: "step-a", attempt: 1 })
      expect(fake.calls.map(call => call.text)).not.toContain("COMMIT")
      return state
    }
    const reader = vi.fn(read)
    const callerOwned = createPgInputClaimTransaction(fake.client as never, scope, reader)
    await callerOwned.readTaskGraphPlanningForStep?.({ stepId: "step-a", attempt: 1 })
    await createPgInputClaimStore(fake.pool, scope, reader).withTransaction(async transaction => {
      await transaction.readTaskGraphPlanningForStep?.({ stepId: "step-a", attempt: 1 })
    })
    expect(reader).toHaveBeenCalledTimes(2)
    expect(fake.calls.map(call => call.text).at(-1)).toBe("COMMIT")
  })

  it("keeps claim, observed marker, and checkpoint in one ordered transaction", async () => {
    const fake = makeClient()
    const store = createPgInputClaimStore(fake.pool, scope)
    await store.withTransaction(async (tx) => {
      const checkpoint = await tx.getCheckpoint({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a" })
      const claimed = await tx.claimInputs({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", checkpoint, now: createdAt })
      const input = claimed.inputs.find((item) => item.id === "input-2")
      if (!input) throw new Error("fixture input missing")
      const payload = buildObservedSteeringMarker({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", context: { taskId: "task-a", obligationId: "obligation-1", goalRevision: 1, planRevision: 1 }, markerInput: input })
      await tx.appendObservedSteeringMarker?.({ sessionId: "session-a", turnId: "turn-a", taskId: "task-a", stepId: "step-a", payload })
      await tx.persistCheckpoint({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", checkpoint: { inputThroughSequence: 5n, consumedInputIds: claimed.inputs.map((item) => item.id) } })
    })
    const marker = fake.calls.findIndex((call) => call.text.startsWith('INSERT INTO "agent_events"'))
    const checkpoint = fake.calls.findIndex((call) => call.text.includes('UPDATE "agent_steps"'))
    expect(marker).toBeGreaterThan(-1)
    expect(marker).toBeLessThan(checkpoint)
    expect(fake.calls.map((call) => call.text)).toContain("COMMIT")
  })

  it.each(["steer", "follow_up"] as const)("reads a %s root input through the leased tenant Turn without changing claim state", async delivery => {
    for (const status of ["accepted", "queued", "consumed"] as const) {
      const lifecycle = status === "consumed" ? { consumedByStepId: "step-a", consumedAt: createdAt } : { consumedByStepId: null, consumedAt: null }
      const fake = makeClient({ activeRow: row({ id: "root-1", delivery, status, ...lifecycle }) })
      const result = await createPgInputClaimStore(fake.pool, scope).withTransaction(async tx => tx.loadRootInputContext?.({
        sessionId: "session-a", turnId: "turn-a", inputId: "root-1", lease: { ownerId: "worker-a", leaseVersion: 3, now: createdAt },
      }))
      const read = fake.calls.find(call => call.text.includes('FROM "agent_inputs"') && call.text.includes("FOR SHARE"))
      expect(result).toMatchObject({ id: "root-1", delivery, status })
      expect(read?.values).toEqual(["session-a", "turn-a", "user-a", "root-1"])
      expect(read?.text).toContain('"id" = $4 AND "sessionId" = $1 AND "targetTurnId" = $2 AND "userId" = $3')
      expect(read?.text).toContain('"cancelledAt" IS NULL')
      expect(read?.text).toContain("FOR SHARE")
      expect(fake.calls.filter(call => /^(UPDATE|INSERT|DELETE) /.test(call.text))).toEqual([])
      expect(fake.calls.map(call => call.text)).toContain("COMMIT")
    }
  })

  it("fails closed before input lookup when the current Turn lease is not owned", async () => {
    const fake = makeClient({ leaseValid: false })
    await expect(createPgInputClaimStore(fake.pool, scope).withTransaction(async tx => tx.loadRootInputContext?.({
      sessionId: "session-a", turnId: "turn-a", inputId: "root-1", lease: { ownerId: "stale-worker", leaseVersion: 2, now: createdAt },
    }))).rejects.toMatchObject({ code: "owner_conflict" })
    expect(fake.calls.some(call => call.text.includes('FROM "agent_inputs"') && call.text.includes("FOR SHARE"))).toBe(false)
  })

  it("rolls back claimed input and marker when the marker outbox fails", async () => {
    const fake = makeClient({ failOn: 'INSERT INTO "agent_outbox"' })
    const store = createPgInputClaimStore(fake.pool, scope)
    await expect(store.withTransaction(async (tx) => {
      const checkpoint = await tx.getCheckpoint({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a" })
      const claimed = await tx.claimInputs({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", checkpoint, now: createdAt })
      const input = claimed.inputs.find((item) => item.id === "input-2")
      if (!input) throw new Error("fixture input missing")
      const payload = buildObservedSteeringMarker({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", context: { taskId: "task-a", obligationId: "obligation-1", goalRevision: 1, planRevision: 1 }, markerInput: input })
      await tx.appendObservedSteeringMarker?.({ sessionId: "session-a", turnId: "turn-a", taskId: "task-a", stepId: "step-a", payload })
    })).rejects.toThrow("fixture query failure")
    expect(fake.client.query).toHaveBeenCalledWith("ROLLBACK")
  })

  it("rejects a marker for a foreign task before event writes", async () => {
    const fake = makeClient()
    const store = createPgInputClaimStore(fake.pool, scope)
    const payload = buildObservedSteeringMarker({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", context: { taskId: "task-b", obligationId: "obligation-1", goalRevision: 1, planRevision: 1 }, markerInput: { id: "input-2", acceptedSequence: 5n } })
    await expect(store.withTransaction((tx) => tx.appendObservedSteeringMarker!({ sessionId: "session-a", turnId: "turn-a", taskId: "task-b", stepId: "step-a", payload }))).rejects.toMatchObject({ code: "scope_conflict" })
    expect(fake.calls.some((call) => call.text.startsWith('INSERT INTO "agent_events"'))).toBe(false)
  })

  it("rejects an observed marker when the active lease fence is invalid", async () => {
    const fake = makeClient({ leaseValid: false })
    const store = createPgInputClaimStore(fake.pool, scope)
    const payload = buildObservedSteeringMarker({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", context: { taskId: "task-a", obligationId: "obligation-1", goalRevision: 1, planRevision: 1 }, markerInput: { id: "input-2", acceptedSequence: 5n } })
    await expect(store.withTransaction((tx) => tx.appendObservedSteeringMarker!({ sessionId: "session-a", turnId: "turn-a", taskId: "task-a", stepId: "step-a", payload, lease: { ownerId: "wrong-owner", leaseVersion: 9, now: createdAt } }))).rejects.toMatchObject({ code: "owner_conflict" })
    expect(fake.calls.some((call) => call.text.startsWith('INSERT INTO "agent_events"'))).toBe(false)
  })

  it("rejects an observed marker for a foreign Turn before task validation", async () => {
    const fake = makeClient()
    const store = createPgInputClaimStore(fake.pool, scope)
    const payload = buildObservedSteeringMarker({ sessionId: "session-b", turnId: "turn-a", stepId: "step-a", context: { taskId: "task-a", obligationId: "obligation-1", goalRevision: 1, planRevision: 1 }, markerInput: { id: "input-2", acceptedSequence: 5n } })
    await expect(store.withTransaction((tx) => tx.appendObservedSteeringMarker!({ sessionId: "session-b", turnId: "turn-a", taskId: "task-a", stepId: "step-a", payload }))).rejects.toMatchObject({ code: "owner_conflict" })
    expect(fake.calls.some((call) => call.text.includes('FROM "sub_agent_tasks"'))).toBe(false)
  })

  it("uses tenant-fenced, FIFO row locks and one transaction for claim/checkpoint", async () => {
    const fake = makeClient()
    await transaction(createPgInputClaimStore(fake.pool, scope))
    const claimSql = fake.calls.find((call) => call.text.includes("WITH candidates"))?.text ?? ""
    const ownerSql = fake.calls.find((call) => call.text.includes('FROM "agent_turns"') && call.text.includes("FOR UPDATE"))?.text ?? ""
    expect(claimSql).toContain("ORDER BY \"acceptedSequence\" ASC, \"id\" ASC")
    expect(claimSql).toContain("FOR UPDATE")
    expect(claimSql).toContain('"status" IN (\'accepted\', \'queued\')')
    expect(claimSql).toContain('"consumedByStepId" IS NULL')
    expect(claimSql).toContain('"consumedAt" IS NULL')
    expect(claimSql).toContain('SET "status" = \'consumed\'')
    expect(ownerSql).toContain('turn."status" IN')
    expect(ownerSql).toContain('turn."leaseOwnerId"')
    expect(ownerSql).toContain('turn."leaseVersion"')
    const sessionLocks = fake.calls.filter((call) => call.text.includes('FROM "agent_sessions"') && call.text.includes('"status" NOT IN') && call.text.includes("FOR UPDATE"))
    const turnLocks = fake.calls.filter((call) => call.text.includes('FROM "agent_turns"') && call.text.includes("FOR UPDATE"))
    expect(sessionLocks).toHaveLength(3)
    expect(turnLocks).toHaveLength(3)
    for (let index = 0; index < sessionLocks.length; index += 1) {
      expect(fake.calls.indexOf(sessionLocks[index]!)).toBeLessThan(fake.calls.indexOf(turnLocks[index]!))
    }
    expect(fake.calls.map((call) => call.text)).toEqual(expect.arrayContaining(["BEGIN", "COMMIT", "SELECT set_config($1, $2, true)"]))
    expect(fake.client.query).not.toHaveBeenCalledWith(expect.stringContaining("ROLLBACK"))
  })

  it("claims only the promoted root follow-up through the same FIFO, fenced checkpoint path", async () => {
    const fake = makeClient({ candidateDelivery: "follow_up" })
    let result: Awaited<ReturnType<InputClaimTransaction["claimInputs"]>> | undefined
    await createPgInputClaimStore(fake.pool, scope).withTransaction(async tx => {
      result = await tx.claimInputs({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", checkpoint: { inputThroughSequence: 0n, consumedInputIds: [] }, now: createdAt, rootInputId: "input-2" })
    })

    const query = fake.calls.find(call => call.text.includes("WITH candidates"))
    expect(query?.text).toContain('"delivery" IN (\'steer\', \'follow_up\')')
    expect(result?.inputs.map(input => input.delivery)).toEqual(["follow_up"])
    expect(result?.newlyClaimedInputIds).toEqual(["input-2"])
    expect(query?.values?.[6]).toBe("input-2")
  })

  it("does not claim a pending follow-up that is not the Turn root input", async () => {
    const fake = makeClient({ candidateDelivery: "follow_up" })
    let result: Awaited<ReturnType<InputClaimTransaction["claimInputs"]>> | undefined
    await createPgInputClaimStore(fake.pool, scope).withTransaction(async tx => {
      result = await tx.claimInputs({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a", checkpoint: { inputThroughSequence: 0n, consumedInputIds: [] }, now: createdAt })
    })

    expect(result?.inputs).toEqual([])
    expect(result?.newlyClaimedInputIds).toEqual([])
    expect(fake.calls.find(call => call.text.includes("WITH candidates"))?.values?.[6]).toBeNull()
  })

  it("rehydrates only the promoted root follow-up for a later Turn step", async () => {
    const priorFollowUp = row({ id: "follow-up-1", delivery: "follow_up", status: "consumed", consumedByStepId: "step-0", acceptedSequence: "4" })
    const laterFollowUp = row({ id: "follow-up-2", delivery: "follow_up", status: "consumed", consumedByStepId: "step-1", acceptedSequence: "5" })
    const fake = makeClient({ followUpRows: [priorFollowUp, laterFollowUp] })
    let result: Awaited<ReturnType<InputClaimTransaction["claimInputs"]>> | undefined
    await createPgInputClaimStore(fake.pool, scope).withTransaction(async tx => {
      result = await tx.claimInputs({ sessionId: "session-a", turnId: "turn-a", stepId: "step-2", checkpoint: { inputThroughSequence: 99n, consumedInputIds: [] }, now: createdAt, rootInputId: "follow-up-1" })
    })

    expect(result?.inputs.filter(input => input.delivery === "follow_up").map(input => [input.id, input.acceptedSequence])).toEqual([["follow-up-1", 4n]])
    expect(result?.inputs.find(input => input.id === "follow-up-1")?.consumedByStepId).toBe("step-0")
    const replay = fake.calls.find(call => call.text.includes('"delivery" = \'follow_up\'') && call.text.includes("FOR SHARE"))
    expect(replay?.text).not.toContain('"acceptedSequence" >')
    expect(replay?.text).toContain('"id" = $4')
    expect(replay?.values).toEqual(["session-a", "turn-a", "user-a", "follow-up-1"])
  })

  it("replays a consumed checkpoint ID even when the root-input fence is absent", async () => {
    const consumed = row({ id: "follow-up-1", delivery: "follow_up", status: "consumed", consumedByStepId: "step-old" })
    const fake = makeClient({ existingRows: [consumed] })
    let result: Awaited<ReturnType<InputClaimTransaction["claimInputs"]>> | undefined
    await createPgInputClaimStore(fake.pool, scope).withTransaction(async tx => {
      result = await tx.claimInputs({ sessionId: "session-a", turnId: "turn-a", stepId: "step-new", checkpoint: { inputThroughSequence: 4n, consumedInputIds: ["follow-up-1"] }, now: createdAt, mode: "rebuild" })
    })

    expect(result?.inputs.map(input => input.id)).toEqual(["follow-up-1"])
    expect(result?.newlyClaimedInputIds).toEqual([])
    expect(fake.calls.find(call => call.text.includes("WITH candidates"))).toBeUndefined()
  })

  it("hydrates active steering inputs with a tenant, Turn, and steer delivery fence", async () => {
    const fake = makeClient({ activeRow: { id: "input-1" } })
    const store = createPgInputClaimStore(fake.pool, scope)
    const hydrated = await store.withTransaction(tx => tx.loadActiveSteeringInputs!({ sessionId: "session-a", turnId: "turn-a", inputIds: ["input-1"] }))
    expect(hydrated.map(item => item.id)).toEqual(["input-1"])
    const query = fake.calls.find(call => call.text.includes('FROM "agent_inputs"') && call.text.includes("FOR SHARE"))
    expect(query?.text).toContain('"sessionId" = $1 AND "targetTurnId" = $2 AND "userId" = $3')
    expect(query?.text).toContain('"delivery" = \'steer\'')
    expect(query?.values).toEqual(["session-a", "turn-a", "user-a", ["input-1"]])
  })

  it("rejects a hydrated input whose returned delivery is not steer", async () => {
    const fake = makeClient({ activeRow: { delivery: "follow_up" } })
    const store = createPgInputClaimStore(fake.pool, scope)
    await expect(store.withTransaction(tx => tx.loadActiveSteeringInputs!({ sessionId: "session-a", turnId: "turn-a", inputIds: ["input-1"] }))).rejects.toMatchObject({ code: "owner_conflict" })
  })

  it.each([
    ["aborted", { sessionStatus: "aborted" }],
    ["archived", { sessionStatus: "archived" }],
    ["missing", { sessionVisible: false }],
    ["cross-user", { sessionUserId: "user-b" }],
  ] as const)("fails closed for a %s session before Turn/Input/Step work", async (_label, options) => {
    const fake = makeClient(options)
    const store = createPgInputClaimStore(fake.pool, scope)

    await expect(store.withTransaction((tx) => tx.getCheckpoint({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a" }))).rejects.toMatchObject({ code: "owner_conflict" })
    expect(fake.calls.some((call) => call.text.includes('FROM "agent_turns"'))).toBe(false)
    expect(fake.calls.some((call) => call.text.includes('FROM "agent_inputs"'))).toBe(false)
    expect(fake.calls.some((call) => call.text.includes('FROM "agent_steps"'))).toBe(false)
    expect(fake.calls.some((call) => call.text.startsWith("UPDATE"))).toBe(false)
    expect(fake.client.query).toHaveBeenCalledWith("ROLLBACK")
  })

  it("fails closed for a missing Turn after taking the session lock", async () => {
    const fake = makeClient({ turnVisible: false })
    const store = createPgInputClaimStore(fake.pool, scope)

    await expect(store.withTransaction((tx) => tx.claimInputs({
      sessionId: "session-a", turnId: "turn-a", stepId: "step-a",
      checkpoint: { inputThroughSequence: 0n, consumedInputIds: [] }, now: createdAt,
    }))).rejects.toMatchObject({ code: "owner_conflict" })
    const sessionLock = fake.calls.findIndex((call) => call.text.includes('FROM "agent_sessions"') && call.text.includes('"status" NOT IN'))
    const turnLock = fake.calls.findIndex((call) => call.text.includes('FROM "agent_turns"') && call.text.includes("FOR UPDATE"))
    expect(sessionLock).toBeGreaterThan(-1)
    expect(sessionLock).toBeLessThan(turnLock)
    expect(fake.calls.some((call) => call.text.includes('FROM "agent_inputs"'))).toBe(false)
    expect(fake.calls.some((call) => call.text.startsWith("UPDATE"))).toBe(false)
    expect(fake.client.query).toHaveBeenCalledWith("ROLLBACK")
  })

  it("rolls back when the session fence query fails", async () => {
    const fake = makeClient({ failOn: 'FROM "agent_sessions"' })
    const store = createPgInputClaimStore(fake.pool, scope)

    await expect(store.withTransaction((tx) => tx.getCheckpoint({ sessionId: "session-a", turnId: "turn-a", stepId: "step-a" }))).rejects.toThrow("fixture query failure")
    expect(fake.calls.some((call) => call.text.includes('FROM "agent_turns"'))).toBe(false)
    expect(fake.calls.some((call) => call.text.startsWith("UPDATE"))).toBe(false)
    expect(fake.client.query).toHaveBeenCalledWith("ROLLBACK")
  })

  it("rolls back when an owner or checkpoint operation fails", async () => {
    const fake = makeClient()
    fake.client.query.mockImplementationOnce(async () => ({ rows: [] }))
    await expect(createPgInputClaimStore(fake.pool, scope).withTransaction(async () => { throw new Error("fixture failure") })).rejects.toThrow("fixture failure")
    expect(fake.client.query).toHaveBeenCalledWith("ROLLBACK")
  })

  it("keeps SQL parameterized and source under the file-size limit", () => {
    const source = readFileSync(new URL("./input-claim-store.ts", import.meta.url), "utf8")
    expect(source.split(/\r?\n/).filter((line) => line.length > 0).length).toBeLessThanOrEqual(250)
    expect(source).not.toMatch(/query\s*\(\s*`[^`]*\$\{/s)
  })
})

describe("Analyst coverage readback inside the input claim", () => {
  const baseline: Omit<AnalystCoverageCandidate, "verifyWithClient"> = {
    binding: {
      scope: { userId: scope.userId, sessionId: "session-a", turnId: "turn-a", rootTaskId: "task-a", parentTaskId: "task-a",
        turnLeaseOwner: "worker", turnLeaseVersion: 3, parentLeaseOwner: "worker", parentAttemptCount: 1 },
      graphItemId: "task-graph-fixture", revision: 3, taskIds: ["a", "analyst", "b"],
    },
    observed: { stepId: "step-a", graphDigest: "d".repeat(64), checkpoint: { inputThroughSequence: 0n, consumedInputIds: [] },
      taskEvidence: [["a", 1, "scout", "completed", null, "a".repeat(64)],
        ["analyst", 1, "analyst", "failed", "task_graph_verification_failed", "c".repeat(64)],
        ["b", 1, "scout", "completed", null, "b".repeat(64)]] },
  }

  it.each(["exact", "graph version changed", "step changed", "result changed", "read failed"] as const)(
    "commits one normal claim with an optional %s lookup", async mode => {
      const verifyWithClient = vi.fn(async (_client: Pick<pg.PoolClient, "query">) => [{ scoutNodePosition: 2, actualCount: 0, requiredCount: 1 }])
      const candidate = { ...baseline, verifyWithClient }
      const row = { stepId: "step-a", graphDigest: baseline.observed.graphDigest, throughSequence: "0", consumedInputIds: [],
        taskEvidence: structuredClone(baseline.observed.taskEvidence) }
      if (mode === "step changed") row.stepId = "other-step"
      if (mode === "result changed") row.taskEvidence = baseline.observed.taskEvidence.map(task =>
        task[0] === "analyst" ? [task[0], task[1], task[2], task[3], task[4], "e".repeat(64)] as const : task)
      const fake = makeClient({ noNewInputs: true, coverageRows: mode === "graph version changed" ? [] : [row], failOn: mode === "read failed" ? 'AS "graphDigest"' : undefined })
      const store = createPgInputClaimStore(fake.pool, scope)
      await store.withTransaction(async tx => {
        const owner = { sessionId: "session-a", turnId: "turn-a", stepId: "step-a" }
        const checkpoint = await tx.getCheckpoint(owner)
        const claimed = await tx.claimInputs({ ...owner, checkpoint, now: createdAt }, candidate)
        await tx.persistCheckpoint({ ...owner, checkpoint })
        const graph = { kind: "task_graph_current", revision: 3 }
        attachAnalystCoverageCandidate(graph, candidate)
        const observations = withAnalystCoverageObservation({ ...owner, scope, taskId: "task-a", snapshot: {
          system: [], profile: [], steerHistory: [], businessRefs: [], taskGraphRevision: 3,
          toolObservations: [{ id: "task-graph-current", content: graph }],
        } }, claimed, checkpoint, false)
        expect(observations.some(observation => observation.id === "task-graph-analyst-coverage-shortfall")).toBe(mode === "exact")
      })
      const commands = fake.calls.map(call => call.text)
      const checked = fake.calls.findIndex(call => call.text.includes('AS "graphDigest"'))
      const rootLocked = commands.findIndex(sql => sql.startsWith('SELECT task.*, session.'))
      const stepLocked = commands.findIndex(sql => sql.startsWith('SELECT "id" FROM "agent_steps"'))
      const inputsLocked = commands.findIndex(sql => sql.includes('FROM "agent_inputs"') && sql.includes("FOR UPDATE"))
      expect(rootLocked).toBeGreaterThan(commands.findIndex(sql => sql.startsWith('SELECT "id" FROM "agent_turns"')))
      expect(stepLocked).toBeGreaterThan(rootLocked)
      expect(checked).toBeGreaterThan(stepLocked)
      expect(checked).toBeLessThan(inputsLocked)
      expect(fake.calls[checked]?.values.slice(0, 11)).toEqual(["user-a","session-a","turn-a","task-a","worker",3,"worker",1,
        "task-graph-fixture",3,["a","analyst","b"]])
      expect(fake.calls[checked]?.text).toContain("FOR SHARE OF graph")
      expect(commands.filter(sql => sql.includes("WITH candidates"))).toHaveLength(1)
      expect(commands.filter(sql => sql.startsWith("ROLLBACK TO SAVEPOINT"))).toHaveLength(mode === "exact" ? 0 : 1)
      if (mode === "exact") {
        expect(verifyWithClient).toHaveBeenCalledOnce()
        const verifierClient = verifyWithClient.mock.calls[0]?.[0]
        expect(verifierClient).toBeDefined()
        expect(verifierClient?.query).not.toBe(fake.client.query)
        expect(commands.some(sql => sql.startsWith("SELECT set_config('statement_timeout', LEAST($1::int, $2::int)"))).toBe(true)
      } else expect(verifyWithClient).not.toHaveBeenCalled()
      expect(commands.at(-1)).toBe("COMMIT")
      expect(fake.pool.connect).toHaveBeenCalledOnce()
    },
  )
})

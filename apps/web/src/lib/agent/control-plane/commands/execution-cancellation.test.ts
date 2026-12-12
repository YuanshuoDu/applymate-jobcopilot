import { describe, expect, it, vi } from "vitest"

import type { CommandTransaction } from "./transaction"
import { cancelExecutionInTransaction, interruptActiveTurn } from "./execution-cancellation"

type State = {
  execution: { id: string; sessionId: string; userId: string; status: string; attemptCount: number } | null
  sessionSource: string | null
  sessionStatus: string
  historyGeneration: bigint | null
  historyGenerationBumps: number
  historyOrder: string[]
  active: { id: string; source: string; status: string; revision: number } | null
  tasks: Array<{
    userId: string
    sessionId: string
    turnId: string
    status: string
    interruptRequestedAt: Date | null
    nextAttemptAt: Date | null
    completedAt: Date | null
    leaseOwner: string | null
    leaseExpiresAt: Date | null
  }>
  applicationTasks: Array<{
    id: string
    userId: string
    sessionId: string
    fillTurnId?: string | null
    fillTurnSessionId?: string | null
    fillTurnUserId?: string | null
    status: string
    checkpoint: string | null
    completedAt: Date | null
  }>
  approvals: Array<{
    userId: string
    sessionId: string
    turnId: string
    type: string
    status: string
    payload: Record<string, unknown>
  }>
  inputs: Array<Record<string, unknown>>
  items: Array<Record<string, unknown>>
  events: Array<Record<string, unknown>>
  outbox: Array<Record<string, unknown>>
}

function whereOf(args: unknown): Record<string, unknown> {
  return ((args as { where?: Record<string, unknown> }).where ?? {})
}

function rawUpdate(tx: CommandTransaction, table: string) {
  const raw = tx.$executeRaw as unknown as ReturnType<typeof vi.fn>
  const index = raw.mock.calls.findIndex(([query]) => ((query as { strings?: readonly string[] }).strings ?? []).join(" ").includes(`UPDATE "${table}"`))
  return { query: raw.mock.calls[index]?.[0] as { strings?: readonly string[] } | undefined, order: raw.mock.invocationCallOrder[index] ?? 0 }
}

function makeTransaction(options: {
  executionStatus: string
  sessionSource: string | null
  activeSource?: string
  activeTurnId?: string
  userId?: string
  childTasks?: State["tasks"]
  applicationTasks?: State["applicationTasks"]
  approvals?: State["approvals"]
  inputs?: State["inputs"]
  items?: State["items"]
  sessionStatus?: string
  historyGeneration?: bigint | null
  historyGenerationUpdateCount?: number
  afterSessionLock?: (state: State) => void
  attemptCount?: number
}) {
  const state: State = {
    execution: {
      id: "execution_1",
      sessionId: "session_1",
      userId: options.userId ?? "user_1",
      status: options.executionStatus,
      attemptCount: options.attemptCount ?? 4,
    },
    sessionSource: options.sessionSource,
    sessionStatus: options.sessionStatus ?? "active",
    historyGeneration: options.historyGeneration === undefined ? BigInt(7) : options.historyGeneration,
    historyGenerationBumps: 0,
    historyOrder: [],
    active: options.activeSource
      ? { id: options.activeTurnId ?? "turn_1", source: options.activeSource, status: "in_progress", revision: 0 }
      : null,
    tasks: options.childTasks ?? [],
    applicationTasks: options.applicationTasks ?? [],
    approvals: options.approvals ?? [],
    inputs: options.inputs ?? [],
    items: options.items ?? [],
    events: [],
    outbox: [],
  }
  let sequence = BigInt(0)
  const tx = {
    $queryRaw: vi.fn(async (query: unknown) => {
      const strings = (query as { strings?: readonly string[] }).strings ?? []
      const sql = strings.join(" ")
      if (sql.includes("pg_advisory_xact_lock")) {
        state.historyOrder.push("owner-lock")
        return [{ lock_acquired: "" }]
      }
      if (sql.includes("pg_current_xact_id()::text AS transaction_id")) {
        state.historyOrder.push("transaction-id")
        return [{ transaction_id: "17" }]
      }
      if (sql.includes('"agent_root_history_eligible_source_generations"')) {
        state.historyOrder.push("generation-lock")
        return state.historyGeneration === null ? [] : [{ userId: "user_1", semanticsVersion: 2, generation: state.historyGeneration }]
      }
      if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) {
        state.historyOrder.push("session-lock")
        options.afterSessionLock?.(state)
        return state.sessionSource === null ? [] : [{ id: "session_1", userId: "user_1", status: state.sessionStatus, source: state.sessionSource }]
      }
      if (strings.join(" ").includes("SELECT")) return [{ id: "session_1" }]
      sequence += BigInt(1)
      return [{ eventSequence: sequence }]
    }),
    $executeRaw: vi.fn(async (query: unknown) => {
      const strings = (query as { strings?: readonly string[] }).strings ?? []
      const sql = strings.join(" ")
      const values = (query as { values?: readonly unknown[] }).values ?? []
      if (sql.includes('UPDATE "agent_root_history_eligible_source_generations"')) {
        state.historyOrder.push("generation-bump")
        if (options.historyGenerationUpdateCount !== undefined) return options.historyGenerationUpdateCount
        state.historyGenerationBumps += 1
        state.historyGeneration = (state.historyGeneration ?? BigInt(0)) + BigInt(1)
        return 1
      }
      if (sql.includes('UPDATE "application_tasks"')) {
        const requestedAt = values[0] instanceof Date ? values[0] : new Date(String(values[0]))
        const userId = String(values[1])
        const sessionId = String(values[2])
        const turnId = String(values[5])
        let count = 0
        for (const task of state.applicationTasks) {
          const authorized = state.approvals.some((approval) => approval.userId === userId
            && approval.sessionId === sessionId && approval.turnId === turnId
            && approval.type === "submit_application" && ["approved", "consumed"].includes(approval.status)
            && approval.payload.applicationTaskId === task.id)
          const cancelBoundTaskGraphFill = values.includes(true)
          const inFlightFill = cancelBoundTaskGraphFill && ((task.status === "filling" && ["taskgraph_fill_queued", "browser_active"].includes(task.checkpoint ?? ""))
            || (task.status === "waiting_for_user" && ["form_answer_required", "fill_outcome_uncertain"].includes(task.checkpoint ?? "")))
          const beforeSubmit = (task.status === "filling" && !["submission_request_started", "submission_uncertain"].includes(task.checkpoint ?? ""))
            || (task.status === "waiting_for_authorization" && ["form_filled", "queue_retry"].includes(task.checkpoint ?? ""))
            || (task.status === "waiting_for_user" && task.checkpoint === "user_takeover")
          const bound = task.fillTurnId === turnId
            && task.fillTurnSessionId === sessionId
            && task.fillTurnUserId === userId
          if (task.userId !== userId || task.sessionId !== sessionId || !((inFlightFill && bound) || (beforeSubmit && authorized))) continue
          task.status = "cancelled"
          task.checkpoint = "turn_stopped_before_submit"
          task.completedAt = requestedAt
          count += 1
        }
        return count
      }
      const requestedAt = values[0] instanceof Date ? values[0] : new Date(String(values[0]))
      const sessionId = String(values[3])
      const turnId = String(values[4])
      const userId = String(values[5])
      let count = 0
      for (const task of state.tasks) {
        if (task.userId !== userId || task.sessionId !== sessionId || task.turnId !== turnId
          || !["queued", "running", "retrying", "waiting", "waiting_for_user"].includes(task.status)) continue
        count += 1
        task.interruptRequestedAt ??= requestedAt
        if (["queued", "retrying", "waiting", "waiting_for_user"].includes(task.status)) {
          task.status = "interrupted"
          task.nextAttemptAt = null
          task.completedAt = requestedAt
        }
      }
      return count
    }),
    agentExecution: {
      findFirst: vi.fn(async (args: unknown) => {
        const where = whereOf(args)
        if (!state.execution || where.id !== state.execution.id || where.userId !== state.execution.userId || (where.sessionId && where.sessionId !== state.execution.sessionId)
          || (where.attemptCount !== undefined && where.attemptCount !== state.execution.attemptCount)) return null
        return { id: state.execution.id, sessionId: state.execution.sessionId, status: state.execution.status, attemptCount: state.execution.attemptCount }
      }),
      updateMany: vi.fn(async (args: unknown) => {
        const where = whereOf(args)
        const statuses = (where.status as { in?: unknown[] } | undefined)?.in ?? []
        if (!state.execution || (where.id && where.id !== state.execution.id) || (where.userId && where.userId !== state.execution.userId)
          || (where.sessionId && where.sessionId !== state.execution.sessionId)
          || (where.attemptCount !== undefined && where.attemptCount !== state.execution.attemptCount)
          || !statuses.includes(state.execution.status)) return { count: 0 }
        state.execution.status = "cancelled"
        return { count: 1 }
      }),
    },
    agentSession: {
      findFirst: vi.fn(async () => state.sessionSource ? { source: state.sessionSource } : null),
      updateMany: vi.fn(async (args: unknown) => {
        const where = whereOf(args)
        if (where.id !== "session_1" || where.userId !== "user_1" || where.status !== state.sessionStatus || where.source !== state.sessionSource) return { count: 0 }
        state.historyOrder.push("session-mutate")
        state.sessionStatus = "aborted"
        return { count: 1 }
      }),
    },
    agentTurn: {
      findFirst: vi.fn(async () => state.active),
      updateMany: vi.fn(async (args: unknown) => {
        const where = whereOf(args)
        if (!state.active || where.id !== state.active.id || where.revision !== state.active.revision) return { count: 0 }
        state.active = { ...state.active, status: "interrupted", revision: state.active.revision + 1 }
        return { count: 1 }
      }),
    },
    agentInput: {
      findFirst: vi.fn(async (args: unknown) => {
        const where = whereOf(args)
        return state.inputs.find((input) => input.sessionId === where.sessionId && input.clientMessageId === where.clientMessageId) ?? null
      }),
      create: vi.fn(async (args: unknown) => {
        const data = (args as { data: Record<string, unknown> }).data
        state.inputs.push(data)
        return data
      }),
      updateMany: vi.fn(async (args: unknown) => {
        const where = whereOf(args)
        const statuses = (where.status as { in?: unknown[] } | undefined)?.in ?? []
        const data = (args as { data: Record<string, unknown> }).data
        let count = 0
        for (const input of state.inputs) {
          if (input.userId !== where.userId || input.sessionId !== where.sessionId || input.targetTurnId !== where.targetTurnId
            || input.delivery !== where.delivery || !statuses.includes(input.status)) continue
          Object.assign(input, data)
          count += 1
        }
        return { count }
      }),
    },
    agentItem: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async (args: unknown) => {
        const data = (args as { data: Record<string, unknown> }).data
        state.items.push(data)
        return data
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    agentApproval: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    agentRunQuestion: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    agentEvent: {
      findFirst: vi.fn(async (args: unknown) => {
        const where = whereOf(args)
        return state.events.find((event) => event.sessionId === where.sessionId && event.idempotencyKey === where.idempotencyKey) ?? null
      }),
      create: vi.fn(async (args: unknown) => {
        const data = (args as { data: Record<string, unknown> }).data
        const event = { ...data, sequence: data.sequence ?? BigInt(state.events.length + 1) }
        state.events.push(event)
        return event
      }),
    },
    agentOutbox: {
      create: vi.fn(async (args: unknown) => (args as { data: Record<string, unknown> }).data),
      createMany: vi.fn(async (args: unknown) => {
        const input = args as { data: Array<Record<string, unknown>> }
        for (const row of input.data) {
          if (!state.outbox.some(existing => existing.idempotencyKey === row.idempotencyKey)) state.outbox.push(row)
        }
        return { count: input.data.length }
      }),
    },
  }
  return { tx: tx as unknown as CommandTransaction, state }
}

describe("execution cancellation transaction", () => {
  it("fails closed for an execution owned by another user", async () => {
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", userId: "user_2" })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(false)
    expect(fake.state.sessionStatus).toBe("active")
  })

  it("preserves terminal executions and safely cancels without an active Turn", async () => {
    for (const executionStatus of ["completed", "failed"]) {
      const terminal = makeTransaction({ executionStatus, sessionSource: "automation", activeSource: "automation" })
      await expect(cancelExecutionInTransaction(terminal.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(false)
      expect(terminal.state.active).toMatchObject({ status: "in_progress" })
    }

    const noTurn = makeTransaction({ executionStatus: "running", sessionSource: "automation" })
    await expect(cancelExecutionInTransaction(noTurn.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)
    expect(noTurn.state.execution).toMatchObject({ status: "cancelled" })
    expect(noTurn.state.sessionStatus).toBe("aborted")
    expect(noTurn.state.inputs).toHaveLength(0)
    expect(noTurn.state.historyOrder).toEqual(["owner-lock", "generation-lock", "session-lock", "transaction-id", "session-mutate", "transaction-id", "generation-bump"])
    expect(noTurn.state.historyGeneration).toBe(BigInt(8))
    expect(noTurn.state.historyGenerationBumps).toBe(1)
  })

  it("does not initialize absent coverage or bump excluded and repeated aborts", async () => {
    const absent = makeTransaction({ executionStatus: "running", sessionSource: "automation", historyGeneration: null })
    await expect(cancelExecutionInTransaction(absent.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)
    expect(absent.state.historyGeneration).toBeNull()
    expect(absent.state.historyGenerationBumps).toBe(0)

    const excluded = makeTransaction({ executionStatus: "cancelled", sessionSource: "automation", sessionStatus: "aborted", historyGeneration: BigInt(11) })
    await expect(cancelExecutionInTransaction(excluded.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)
    await expect(cancelExecutionInTransaction(excluded.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)
    expect(excluded.state.historyGeneration).toBe(BigInt(11))
    expect(excluded.state.historyGenerationBumps).toBe(0)
    expect(excluded.state.historyOrder).not.toContain("generation-bump")
  })

  it("lets a generation CAS failure abort the caller's cancellation transaction", async () => {
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", historyGeneration: BigInt(15), historyGenerationUpdateCount: 0 })
    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" }))
      .rejects.toThrow("root_task_history_session_invalidation_conflict")
    expect(fake.state.historyOrder.slice(-3)).toEqual(["session-mutate", "transaction-id", "generation-bump"])
  })

  it("does not interrupt a user Turn or a non-automation session", async () => {
    const userTurn = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "user" })
    await expect(cancelExecutionInTransaction(userTurn.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)
    expect(userTurn.state.active).toMatchObject({ status: "in_progress", revision: 0 })
    expect(userTurn.state.inputs).toHaveLength(0)

    const userSession = makeTransaction({ executionStatus: "running", sessionSource: "user", activeSource: "automation" })
    await expect(cancelExecutionInTransaction(userSession.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)
    expect(userSession.state.active).toMatchObject({ status: "in_progress", revision: 0 })
    expect(userSession.state.inputs).toHaveLength(0)
  })

  it("uses a new interrupt key when the same execution starts a new Turn", async () => {
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", activeTurnId: "turn_1" })
    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    fake.state.execution!.status = "running"
    fake.state.active = { id: "turn_2", source: "automation", status: "in_progress", revision: 0 }
    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(fake.state.inputs.map((input) => input.clientMessageId)).toEqual([
      "agent-execution-cancel:execution_1:turn_1",
      "agent-execution-cancel:execution_1:turn_2",
    ])
  })

  it("interrupts only the exact user/session/Turn task tree and preserves running leases", async () => {
    const runningLeaseExpiresAt = new Date("2026-09-16T12:05:00.000Z")
    const runningNextAttemptAt = new Date("2026-09-16T12:01:00.000Z")
    const childTasks: State["tasks"] = [
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", status: "running", interruptRequestedAt: null, nextAttemptAt: runningNextAttemptAt, completedAt: null, leaseOwner: "child-owner", leaseExpiresAt: runningLeaseExpiresAt },
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", status: "queued", interruptRequestedAt: null, nextAttemptAt: runningNextAttemptAt, completedAt: null, leaseOwner: null, leaseExpiresAt: null },
      { userId: "user_1", sessionId: "session_1", turnId: "turn_2", status: "queued", interruptRequestedAt: null, nextAttemptAt: runningNextAttemptAt, completedAt: null, leaseOwner: null, leaseExpiresAt: null },
      { userId: "user_1", sessionId: "session_2", turnId: "turn_1", status: "queued", interruptRequestedAt: null, nextAttemptAt: runningNextAttemptAt, completedAt: null, leaseOwner: null, leaseExpiresAt: null },
      { userId: "user_2", sessionId: "session_1", turnId: "turn_1", status: "queued", interruptRequestedAt: null, nextAttemptAt: runningNextAttemptAt, completedAt: null, leaseOwner: null, leaseExpiresAt: null },
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", status: "completed", interruptRequestedAt: null, nextAttemptAt: null, completedAt: runningNextAttemptAt, leaseOwner: null, leaseExpiresAt: null },
    ]
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", childTasks })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(childTasks[0]).toMatchObject({ status: "running", nextAttemptAt: runningNextAttemptAt, completedAt: null, leaseOwner: "child-owner", leaseExpiresAt: runningLeaseExpiresAt })
    expect(childTasks[0]?.interruptRequestedAt).toBeInstanceOf(Date)
    expect(childTasks[1]).toMatchObject({ status: "interrupted", nextAttemptAt: null, completedAt: expect.any(Date) })
    expect(childTasks.slice(2).every((task) => task.interruptRequestedAt === null)).toBe(true)

    const query = (fake.tx.$executeRaw as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map(([value]) => value as { strings?: readonly string[] })
      .find((value) => (value.strings ?? []).join(" ").includes('UPDATE "sub_agent_tasks"'))
    expect(query).toBeDefined()
    const sql = query?.strings?.join(" ") ?? ""
    expect(sql).toContain('task."sessionId" =')
    expect(sql).toContain('task."turnId" =')
    expect(sql).toContain('session."userId" =')
    expect(sql).toContain('turn."userId" =')
    expect(sql).toContain('COALESCE(task."interruptRequestedAt"')
    expect(sql).toContain("'running'")
    expect(fake.state.outbox).toEqual([{
      id: "task-graph-stop-turn_1",
      topic: "agent.task-graph.stop",
      aggregateId: "session_1",
      idempotencyKey: "agent-task-graph-stop:session_1:turn_1",
      payload: { sessionId: "session_1", turnId: "turn_1" },
    }])
  })

  it("does not interrupt a Turn when the execution becomes terminal while waiting for the session lock", async () => {
    const fake = makeTransaction({
      executionStatus: "running",
      sessionSource: "automation",
      activeSource: "automation",
      afterSessionLock: (state) => { state.execution!.status = "completed" },
    })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(false)

    expect(fake.state.active).toMatchObject({ status: "in_progress", revision: 0 })
    expect(fake.state.sessionStatus).toBe("active")
    expect(fake.tx.agentTurn.updateMany).not.toHaveBeenCalled()
    expect(fake.tx.agentExecution.updateMany).not.toHaveBeenCalled()
    expect(fake.tx.agentSession.updateMany).not.toHaveBeenCalled()
  })

  it("cancels the exact execution and interrupts its Turn after the attempt is reclaimed while waiting for the session lock", async () => {
    const fake = makeTransaction({
      executionStatus: "running",
      sessionSource: "automation",
      activeSource: "automation",
      afterSessionLock: (state) => { state.execution!.attemptCount += 1 },
    })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(fake.state.active).toMatchObject({ status: "interrupted", revision: 1 })
    expect(fake.state.execution).toMatchObject({ status: "cancelled", attemptCount: 5 })
    expect(fake.tx.agentTurn.updateMany).toHaveBeenCalledOnce()
    expect(fake.tx.agentExecution.updateMany).toHaveBeenCalledOnce()
    expect(fake.tx.agentSession.updateMany).toHaveBeenCalledOnce()
  })

  it("cancels exact-turn follow-ups after interrupting the Turn and preserves timeline items", async () => {
    const previousCancelledAt = new Date("2026-09-15T12:00:00.000Z")
    const inputs: State["inputs"] = [
      { id: "followup_accepted", userId: "user_1", sessionId: "session_1", targetTurnId: "turn_1", delivery: "follow_up", status: "accepted", cancelledAt: null },
      { id: "followup_queued", userId: "user_1", sessionId: "session_1", targetTurnId: "turn_1", delivery: "follow_up", status: "queued", cancelledAt: null },
      { id: "followup_consumed", userId: "user_1", sessionId: "session_1", targetTurnId: "turn_1", delivery: "follow_up", status: "consumed", cancelledAt: null },
      { id: "followup_wrong_turn", userId: "user_1", sessionId: "session_1", targetTurnId: "turn_2", delivery: "follow_up", status: "consumed", cancelledAt: null },
      { id: "followup_wrong_session", userId: "user_1", sessionId: "session_2", targetTurnId: "turn_1", delivery: "follow_up", status: "accepted", cancelledAt: null },
      { id: "followup_wrong_user", userId: "user_2", sessionId: "session_1", targetTurnId: "turn_1", delivery: "follow_up", status: "queued", cancelledAt: null },
      { id: "steer_input", userId: "user_1", sessionId: "session_1", targetTurnId: "turn_1", delivery: "steer", status: "accepted", cancelledAt: null },
      { id: "already_cancelled", userId: "user_1", sessionId: "session_1", targetTurnId: "turn_1", delivery: "follow_up", status: "cancelled", cancelledAt: previousCancelledAt },
    ]
    const initialInputCount = inputs.length
    const unaffectedInputs = inputs.slice(3).map((input) => ({ ...input }))
    const followUpItem = { id: "followup_item", sessionId: "session_1", turnId: "turn_1", type: "user_message", status: "completed", content: { text: "Follow-up message" } }
    const fake = makeTransaction({
      executionStatus: "running",
      sessionSource: "automation",
      activeSource: "automation",
      inputs,
      items: [{ ...followUpItem }],
    })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(fake.state.active).toMatchObject({ id: "turn_1", status: "interrupted" })
    expect(inputs.slice(0, 3).map((input) => [input.status, input.cancelledAt])).toEqual([
      ["cancelled", expect.any(Date)],
      ["cancelled", expect.any(Date)],
      ["cancelled", expect.any(Date)],
    ])
    expect(inputs.slice(3, initialInputCount)).toEqual(unaffectedInputs)
    expect(fake.state.items.find((item) => item.id === "followup_item")).toEqual(followUpItem)
    expect(fake.tx.agentItem.updateMany).not.toHaveBeenCalled()

    const turnUpdateOrder = (fake.tx.agentTurn.updateMany as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    const inputUpdate = fake.tx.agentInput.updateMany as unknown as ReturnType<typeof vi.fn>
    const inputUpdateOrder = inputUpdate.mock.invocationCallOrder[0]
    const childUpdateOrder = rawUpdate(fake.tx, "sub_agent_tasks").order
    const applicationUpdateOrder = rawUpdate(fake.tx, "application_tasks").order
    expect(turnUpdateOrder).toBeLessThan(childUpdateOrder)
    expect(childUpdateOrder).toBeLessThan(applicationUpdateOrder)
    expect(turnUpdateOrder).toBeLessThan(applicationUpdateOrder)
    expect(applicationUpdateOrder).toBeLessThan(inputUpdateOrder)
    expect(inputUpdate).toHaveBeenCalledWith({
      where: {
        userId: "user_1",
        sessionId: "session_1",
        targetTurnId: "turn_1",
        delivery: "follow_up",
        status: { in: ["accepted", "queued", "consumed"] },
      },
      data: { status: "cancelled", cancelledAt: expect.any(Date) },
    })
    const turnUpdateArgs = (fake.tx.agentTurn.updateMany as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { data?: { completedAt?: Date } }
    expect(inputs[0]?.cancelledAt).toEqual(turnUpdateArgs.data?.completedAt)
  })

  it("cancels approved and consumed application tasks before the submit checkpoint, after locking the Turn", async () => {
    const applicationTasks: State["applicationTasks"] = [
      { id: "application_approved", userId: "user_1", sessionId: "session_1", status: "filling", checkpoint: "browser_active", completedAt: null },
      { id: "application_consumed", userId: "user_1", sessionId: "session_1", status: "filling", checkpoint: null, completedAt: null },
    ]
    const approvals: State["approvals"] = [
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "approved", payload: { applicationTaskId: "application_approved" } },
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "consumed", payload: { applicationTaskId: "application_consumed" } },
    ]
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", applicationTasks, approvals })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(applicationTasks).toEqual([
      expect.objectContaining({ status: "cancelled", checkpoint: "turn_stopped_before_submit", completedAt: expect.any(Date) }),
      expect.objectContaining({ status: "cancelled", checkpoint: "turn_stopped_before_submit", completedAt: expect.any(Date) }),
    ])
    const turnUpdateOrder = (fake.tx.agentTurn.updateMany as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    const applicationUpdateOrder = rawUpdate(fake.tx, "application_tasks").order
    expect(turnUpdateOrder).toBeLessThan(applicationUpdateOrder)

    const sql = rawUpdate(fake.tx, "application_tasks").query?.strings?.join(" ") ?? ""
    expect(sql).toContain('application."checkpoint" IS DISTINCT FROM \'submission_request_started\'')
    expect(sql).toContain('application."checkpoint" IS DISTINCT FROM \'submission_uncertain\'')
    expect(sql).toContain('application."status" = \'waiting_for_authorization\'')
    expect(sql).toContain('application."checkpoint" IN (\'form_filled\', \'queue_retry\')')
    expect(sql).toContain('approval."status" IN (\'approved\', \'consumed\')')
    expect(sql).toContain('approval."payload"->>\'applicationTaskId\' = application."id"')
    expect(sql).toContain('approval."turnId" =')
  })

  it("preserves application tasks that crossed the submit checkpoint and terminal tasks", async () => {
    const applicationTasks: State["applicationTasks"] = [
      { id: "application_started", userId: "user_1", sessionId: "session_1", status: "filling", checkpoint: "submission_request_started", completedAt: null },
      { id: "application_uncertain_fill", userId: "user_1", sessionId: "session_1", status: "filling", checkpoint: "submission_uncertain", completedAt: null },
      { id: "application_submitted", userId: "user_1", sessionId: "session_1", status: "submitted", checkpoint: "submitted", completedAt: new Date("2026-09-16T12:00:00.000Z") },
    ]
    const approvals: State["approvals"] = applicationTasks.map((task) => ({
      userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "consumed", payload: { applicationTaskId: task.id },
    }))
    const before = applicationTasks.map((task) => ({ ...task }))
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", applicationTasks, approvals })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(applicationTasks).toEqual(before)
  })

  it("cancels only exact-turn in-flight fills and leaves submit-boundary or terminal work untouched", async () => {
    const applicationTasks: State["applicationTasks"] = [
      { id: "queued_fill", userId: "user_1", sessionId: "session_1", fillTurnId: "turn_1", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "filling", checkpoint: "taskgraph_fill_queued", completedAt: null },
      { id: "active_fill", userId: "user_1", sessionId: "session_1", fillTurnId: "turn_1", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "filling", checkpoint: "browser_active", completedAt: null },
      { id: "answer_wait", userId: "user_1", sessionId: "session_1", fillTurnId: "turn_1", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "waiting_for_user", checkpoint: "form_answer_required", completedAt: null },
      { id: "uncertain_fill_wait", userId: "user_1", sessionId: "session_1", fillTurnId: "turn_1", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "waiting_for_user", checkpoint: "fill_outcome_uncertain", completedAt: null },
      { id: "wrong_fill_turn", userId: "user_1", sessionId: "session_1", fillTurnId: "turn_2", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "filling", checkpoint: "browser_active", completedAt: null },
      { id: "wrong_fill_session", userId: "user_1", sessionId: "session_1", fillTurnId: "turn_1", fillTurnSessionId: "session_2", fillTurnUserId: "user_1", status: "filling", checkpoint: "browser_active", completedAt: null },
      { id: "wrong_fill_user", userId: "user_1", sessionId: "session_1", fillTurnId: "turn_1", fillTurnSessionId: "session_1", fillTurnUserId: "user_2", status: "filling", checkpoint: "browser_active", completedAt: null },
      { id: "submit_started", userId: "user_1", sessionId: "session_1", status: "filling", checkpoint: "submission_request_started", completedAt: null },
      { id: "submission_uncertain", userId: "user_1", sessionId: "session_1", status: "filling", checkpoint: "submission_uncertain", completedAt: null },
      { id: "submitted_terminal", userId: "user_1", sessionId: "session_1", status: "submitted", checkpoint: "submitted", completedAt: new Date("2026-09-16T12:00:00.000Z") },
      { id: "failed_terminal", userId: "user_1", sessionId: "session_1", status: "failed", checkpoint: "failed", completedAt: new Date("2026-09-16T12:00:00.000Z") },
    ]
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", applicationTasks })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(applicationTasks.slice(0, 4).every((task) => task.status === "cancelled" && task.checkpoint === "turn_stopped_before_submit")).toBe(true)
    expect(applicationTasks.slice(4).map(({ status, checkpoint }) => ({ status, checkpoint }))).toEqual([
      { status: "filling", checkpoint: "browser_active" },
      { status: "filling", checkpoint: "browser_active" },
      { status: "filling", checkpoint: "browser_active" },
      { status: "filling", checkpoint: "submission_request_started" },
      { status: "filling", checkpoint: "submission_uncertain" },
      { status: "submitted", checkpoint: "submitted" },
      { status: "failed", checkpoint: "failed" },
    ])
    const sql = rawUpdate(fake.tx, "application_tasks").query?.strings?.join(" ") ?? ""
    expect(sql).toContain('application."fillTurnId" =')
    expect(sql).toContain('application."fillTurnSessionId" =')
    expect(sql).toContain('application."fillTurnUserId" =')
    expect(sql).toContain("'taskgraph_fill_queued', 'browser_active'")
    expect(sql).toContain("'form_answer_required', 'fill_outcome_uncertain'")
    expect(rawUpdate(fake.tx, "sub_agent_tasks").order).toBeLessThan(rawUpdate(fake.tx, "application_tasks").order)
  })

  it("preserves a bound answer wait for resume while cancelling legacy approved work", async () => {
    const applicationTasks: State["applicationTasks"] = [
      { id: "answer_wait", userId: "user_1", sessionId: "session_1", fillTurnId: "turn_1", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "waiting_for_user", checkpoint: "form_answer_required", completedAt: null },
      { id: "completed_review", userId: "user_1", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "form_filled", completedAt: null },
    ]
    const childTasks: State["tasks"] = [
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", status: "waiting_for_user", interruptRequestedAt: null, nextAttemptAt: null, completedAt: null, leaseOwner: null, leaseExpiresAt: null },
    ]
    const approvals: State["approvals"] = [
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "approved", payload: { applicationTaskId: "completed_review" } },
    ]
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "manual", activeSource: "manual", applicationTasks, approvals, childTasks })

    await expect(interruptActiveTurn(fake.tx, {
      sessionId: "session_1",
      userId: "user_1",
      clientMessageId: "answer_resume_interrupt",
      source: "user",
      expectedTurnId: "turn_1",
      expectedRevision: 0,
    }, fake.state.active!, { taskGraphFillCancellation: "preserve" })).resolves.toMatchObject({ disposition: "interrupted" })

    expect(fake.state.active).toMatchObject({ status: "interrupted", revision: 1 })
    expect(childTasks[0]).toMatchObject({ status: "interrupted", interruptRequestedAt: expect.any(Date) })
    expect(applicationTasks[0]).toMatchObject({ status: "waiting_for_user", checkpoint: "form_answer_required", fillTurnId: "turn_1", completedAt: null })
    expect(applicationTasks[1]).toMatchObject({ status: "cancelled", checkpoint: "turn_stopped_before_submit", completedAt: expect.any(Date) })
    const applicationUpdates = (fake.tx.$executeRaw as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([query]) => ((query as { strings?: readonly string[] }).strings ?? []).join(" ").includes('UPDATE "application_tasks"'))
    expect(applicationUpdates).toHaveLength(1)
    expect((applicationUpdates[0]?.[0] as { values?: readonly unknown[] }).values).toContain(false)
  })

  it("cancels a linked pre-start user handoff while preserving uncertain submissions", async () => {
    const applicationTasks: State["applicationTasks"] = [
      { id: "application_filling", userId: "user_1", sessionId: "session_1", status: "filling", checkpoint: "browser_active", completedAt: null },
      { id: "application_retry", userId: "user_1", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "queue_retry", completedAt: null },
      { id: "application_handoff", userId: "user_1", sessionId: "session_1", status: "waiting_for_user", checkpoint: "user_takeover", completedAt: null },
      { id: "application_uncertain", userId: "user_1", sessionId: "session_1", status: "waiting_for_user", checkpoint: "submission_uncertain", completedAt: null },
    ]
    const approvals: State["approvals"] = applicationTasks.map((task) => ({
      userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "consumed", payload: { applicationTaskId: task.id },
    }))
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", applicationTasks, approvals })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(applicationTasks.slice(0, 3).every((task) => task.status === "cancelled" && task.checkpoint === "turn_stopped_before_submit")).toBe(true)
    expect(applicationTasks[3]).toMatchObject({ status: "waiting_for_user", checkpoint: "submission_uncertain", completedAt: null })
    const sql = rawUpdate(fake.tx, "application_tasks").query?.strings?.join(" ") ?? ""
    expect(sql).toContain('application."status" = \'waiting_for_user\'')
    expect(sql).toContain('application."checkpoint" = \'user_takeover\'')
    expect(sql).toContain('approval."turnId" =')
  })

  it("cancels an approved filled task before its conditional queue transition", async () => {
    const applicationTasks: State["applicationTasks"] = [
      { id: "application_ready", userId: "user_1", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "form_filled", completedAt: null },
    ]
    const approvals: State["approvals"] = [
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "approved", payload: { applicationTaskId: "application_ready" } },
    ]
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", applicationTasks, approvals })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    // Models queueAutonomousApplication's conditional status/checkpoint update.
    const queuedTask = applicationTasks.find((task) => task.id === "application_ready"
      && task.status === "waiting_for_authorization" && task.checkpoint === "form_filled")
    if (queuedTask) {
      queuedTask.status = "filling"
      queuedTask.checkpoint = "submission_authorized"
    }
    expect(queuedTask).toBeUndefined()
    expect(applicationTasks[0]).toMatchObject({ status: "cancelled", checkpoint: "turn_stopped_before_submit", completedAt: expect.any(Date) })
  })

  it("cancels an approved task when queue-failure recovery wins the race before Stop", async () => {
    // Models the enqueue-failure recovery write landing before the Stop transaction.
    const applicationTasks: State["applicationTasks"] = [
      { id: "application_retry", userId: "user_1", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "queue_retry", completedAt: null },
    ]
    const approvals: State["approvals"] = [
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "consumed", payload: { applicationTaskId: "application_retry" } },
    ]
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", applicationTasks, approvals })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(applicationTasks[0]).toMatchObject({ status: "cancelled", checkpoint: "turn_stopped_before_submit", completedAt: expect.any(Date) })
    // The recovery marker cannot remain eligible for a later authorization/requeue after Stop.
    expect(applicationTasks.some(task => task.status === "waiting_for_authorization" && task.checkpoint === "queue_retry")).toBe(false)
  })

  it("scope-fences linked approvals and stays idempotent when Stop is retried", async () => {
    const applicationTasks: State["applicationTasks"] = [
      { id: "application_valid", userId: "user_1", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "form_filled", completedAt: null },
      { id: "application_wrong_user", userId: "user_2", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "form_filled", completedAt: null },
      { id: "application_wrong_session", userId: "user_1", sessionId: "session_2", status: "waiting_for_authorization", checkpoint: "form_filled", completedAt: null },
      { id: "application_wrong_turn", userId: "user_1", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "form_filled", completedAt: null },
      { id: "application_wrong_type", userId: "user_1", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "form_filled", completedAt: null },
      { id: "application_pending", userId: "user_1", sessionId: "session_1", status: "waiting_for_authorization", checkpoint: "form_filled", completedAt: null },
    ]
    const approvals: State["approvals"] = [
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "approved", payload: { applicationTaskId: "application_valid" } },
      { userId: "user_2", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "approved", payload: { applicationTaskId: "application_wrong_user" } },
      { userId: "user_1", sessionId: "session_2", turnId: "turn_1", type: "submit_application", status: "approved", payload: { applicationTaskId: "application_wrong_session" } },
      { userId: "user_1", sessionId: "session_1", turnId: "turn_2", type: "submit_application", status: "approved", payload: { applicationTaskId: "application_wrong_turn" } },
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "other_action", status: "approved", payload: { applicationTaskId: "application_wrong_type" } },
      { userId: "user_1", sessionId: "session_1", turnId: "turn_1", type: "submit_application", status: "pending", payload: { applicationTaskId: "application_pending" } },
    ]
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation", activeSource: "automation", applicationTasks, approvals })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)
    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(applicationTasks[0]).toMatchObject({ status: "cancelled", checkpoint: "turn_stopped_before_submit" })
    expect(applicationTasks.slice(1).every((task) => task.status === "waiting_for_authorization" && task.checkpoint === "form_filled")).toBe(true)
    const applicationUpdates = (fake.tx.$executeRaw as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([query]) => ((query as { strings?: readonly string[] }).strings ?? []).join(" ").includes('UPDATE "application_tasks"'))
    expect(applicationUpdates).toHaveLength(1)
    expect(fake.state.inputs).toHaveLength(1)
  })

  it("repairs a previously cancelled execution once without duplicating its interrupt", async () => {
    const fake = makeTransaction({ executionStatus: "cancelled", sessionSource: "automation", activeSource: "automation" })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)
    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).resolves.toBe(true)

    expect(fake.state.inputs).toHaveLength(1)
    expect(fake.state.outbox).toHaveLength(1)
    expect(fake.state.active).toMatchObject({ status: "interrupted", revision: 1 })
  })

  it("reports an execution status race separately from a Turn race", async () => {
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation" })
    vi.spyOn(fake.tx.agentExecution, "updateMany").mockResolvedValue({ count: 0 })

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).rejects.toMatchObject({
      code: "execution_changed",
      status: 409,
    })
  })

  it("propagates an execution write failure to the transaction owner", async () => {
    const fake = makeTransaction({ executionStatus: "running", sessionSource: "automation" })
    vi.spyOn(fake.tx.agentExecution, "updateMany").mockRejectedValue(new Error("database unavailable"))

    await expect(cancelExecutionInTransaction(fake.tx, { executionId: "execution_1", userId: "user_1" })).rejects.toThrow("database unavailable")
  })
})

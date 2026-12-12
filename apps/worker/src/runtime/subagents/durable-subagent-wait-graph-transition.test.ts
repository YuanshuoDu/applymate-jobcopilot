import { describe, expect, it } from "vitest"
import { handoffDurableSubagentWaitWithGraph } from "./durable-subagent-wait-handoff.js"
import { taskGraphItemId, taskGraphProposalKey } from "./task-graph-snapshot.js"

type Row = Record<string, unknown>
type QueryKind = "select" | "insert" | "update" | "delete" | "other"
type StoredEvent = { type: string; itemId: string; taskId: string; idempotencyKey: string; payload: Row }
type Result<T> = { rows: T[]; rowCount: number }

function queryKind(sql: string): QueryKind {
  const operation = /^(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(sql.trimStart())?.[1]?.toLowerCase()
  return operation === "select" || operation === "insert" || operation === "update" || operation === "delete" ? operation : "other"
}

const now = new Date("2026-12-12T12:00:00.000Z")
const leaseExpiresAt = new Date("2026-12-12T12:05:00.000Z")
const ids = {
  userId: "repro-user", sessionId: "repro-session", turnId: "repro-turn",
  rootTaskId: "repro-root", parentTaskId: "repro-parent", ownerId: "repro-owner",
  stepId: "repro-step", waitId: "repro-wait", callId: "repro-wait-call",
  childIds: ["repro-child-a", "repro-child-b"],
}
const graphNode = {
  key: "nested-scout", templateId: "scout", goal: "wait for nested Scouts",
  successCriteria: ["Complete nested discovery"], dependsOn: [], depth: 1, taskId: ids.parentTaskId,
}
const graphSnapshot = { schemaVersion: "agent-harness.v2.task-graph", nodes: [graphNode] }
const graphItemId = taskGraphItemId(ids.rootTaskId)
const proposalItem = {
  schemaVersion: "agent-harness.v2", id: graphItemId, sessionId: ids.sessionId, turnId: ids.turnId,
  stepId: null, taskId: ids.rootTaskId, type: "task_graph", status: "streaming", phase: null,
  revision: 1, content: graphSnapshot, startedAt: now.toISOString(), completedAt: null,
  createdAt: now.toISOString(), updatedAt: now.toISOString(),
}
const proposalEvent: StoredEvent = {
  type: "item.started", itemId: graphItemId, taskId: ids.rootTaskId,
  idempotencyKey: taskGraphProposalKey(ids.rootTaskId, 0),
  payload: {
    kind: "proposal", fingerprint: "initial-plan", revision: 1,
    receipt: { status: "accepted", revision: 1, nodes: [{ key: graphNode.key, taskId: ids.parentTaskId, status: "queued" }],
      readyTaskIds: [ids.parentTaskId] },
    item: proposalItem,
  },
}

type FixtureState = {
  taskStatus: "running" | "waiting" | "queued"
  taskLeaseOwner: string | null
  taskLeaseExpiry: Date | null
  waitStatus: "waiting" | "ready" | "timed_out"
  waitSuspended: boolean
  waitConsumed: boolean
  graphRevision: number
  graphEvents: StoredEvent[]
  eventSequence: number
  outboxWrites: number
}

class FaithfulHandoffPg {
  constructor(private readonly options: {
    targetStatuses?: readonly string[]
    deadlineAt?: Date
    failQueueCas?: boolean
  } = {}) {}

  readonly observations = {
    graphTaskStatusesRead: [] as string[],
    graphLifecycleTypesRead: [] as string[][],
    taskStatusWriteAttempts: [] as string[],
    graphLifecycleWrites: [] as string[],
    dispatchOutboxWrites: 0,
    queueCasMissingPredicates: [] as string[][],
    queueCasBindingsMatch: [] as boolean[],
    handoffOrder: [] as string[],
    unhandledQueryKinds: [] as QueryKind[],
  }

  state: FixtureState = {
    taskStatus: "running", taskLeaseOwner: ids.ownerId, taskLeaseExpiry: leaseExpiresAt,
    waitStatus: "waiting", waitSuspended: false, waitConsumed: false,
    graphRevision: 1, graphEvents: [], eventSequence: 0, outboxWrites: 0,
  }

  async inTransaction<T>(work: () => Promise<T>): Promise<T> {
    const before = structuredClone(this.state)
    try { return await work() }
    catch (error: unknown) { this.state = before; throw error }
  }

  async query<T = unknown>(sql: string, values: readonly unknown[] = []): Promise<Result<T>> {
    const result = (rows: Row[] = [], rowCount = rows.length): Result<T> => ({ rows: rows as unknown as T[], rowCount })

    if (sql.includes('SELECT "id", "userId", "status" FROM "agent_sessions"')) {
      return result([{ id: ids.sessionId, userId: ids.userId, status: "active" }])
    }
    if (sql.includes('SELECT task."id", task."sessionId", task."turnId", task."rootTaskId"')
      && sql.includes('turn."status" AS "turnStatus"')) {
      return result([this.parentTaskRow()])
    }
    if (sql.startsWith('SELECT wait."id"') && sql.includes('FROM "agent_wait_conditions" AS wait JOIN "agent_steps" AS step')
      && sql.includes('wait."consumedAt" IS NULL')) {
      return result([this.waitRow()])
    }
    if (sql.includes('FROM "agent_items" AS call')) {
      return result([{
        status: "completed",
        content: { toolCallId: ids.callId, toolName: "wait_subagents", toolVersion: "1",
          input: { idempotencyKey: "repro-wait-key", mode: "all", taskIds: ids.childIds, timeoutMs: 5_000 } },
      }])
    }
    if (sql.includes('SELECT task."id", task."parentTaskId", task."rootTaskId", task."turnId", task."sessionId"')) {
      return result(ids.childIds.map((id, index) => ({
        id, parentTaskId: ids.parentTaskId, rootTaskId: ids.rootTaskId, turnId: ids.turnId,
        sessionId: ids.sessionId, status: this.options.targetStatuses?.[index] ?? "completed",
        role: "scout", result: null, failureReason: null,
      })))
    }
    if (sql.includes('SELECT task."turnId", task."rootTaskId", task."parentTaskId", task."attemptCount"')) {
      return result([{ turnId: ids.turnId, rootTaskId: ids.rootTaskId, parentTaskId: ids.rootTaskId,
        attemptCount: 1, userId: ids.userId }])
    }
    if (sql.includes('SELECT event."type", event."itemId", event."taskId"') && sql.includes('event."actor"')) {
      this.observations.graphLifecycleTypesRead.push(this.state.graphEvents.map(event => {
        const payload = event.payload
        return payload.kind === "lifecycle" && payload.event && typeof payload.event === "object"
          ? String((payload.event as Row).type) : "non_lifecycle"
      }))
      return result([proposalEvent, ...this.state.graphEvents].map(event => ({
        type: event.type, itemId: event.itemId, taskId: event.taskId, idempotencyKey: event.idempotencyKey,
        payload: event.payload, actor: "system", correlationId: ids.turnId, causationId: null,
      })))
    }
    if (sql.includes('SELECT event."type", event."itemId", event."taskId"')) {
      return result([proposalEvent])
    }
    if (sql.includes('SELECT item."id", item."revision", item."content"')) {
      return result([{
        id: graphItemId, revision: this.state.graphRevision, content: graphSnapshot, createdAt: now,
        turnSource: "user", turnExecutionMode: "canonical_task_graph",
      }])
    }
    if (sql.includes('task."expectedOutputSchema"')) {
      this.observations.graphTaskStatusesRead.push(this.state.taskStatus)
      this.observations.handoffOrder.push(`graph-read:${this.state.taskStatus}`)
      return result([{
        id: ids.parentTaskId, status: this.state.taskStatus, role: "scout", taskType: "job_discovery",
        expectedOutputSchema: {}, allowedActions: ["wait_subagents"], contextIsObject: true,
        contextIsEmpty: false, contextIsCanonicalNestedScoutProfile: true, hasPrivateSelectionContext: false,
        attemptCount: 1, failureReason: null, result: null,
      }])
    }
    if (sql.includes('UPDATE "agent_wait_conditions" SET "status"')) {
      this.state.waitStatus = String(values[0]) as FixtureState["waitStatus"]
      this.state.waitSuspended = true
      this.observations.handoffOrder.push(`wait-status:${this.state.waitStatus}`)
      return result([], 1)
    }
    if (sql.includes('UPDATE "sub_agent_tasks" SET "status"')) {
      const literalStatus = sql.match(/SET\s+"status"\s*=\s*'([^']+)'/)?.[1]
      const nextStatus = literalStatus ?? String(values[0])
      this.observations.taskStatusWriteAttempts.push(nextStatus)
      if (literalStatus === "queued") {
        const normalized = sql.replace(/\s+/g, " ")
        const predicates = [
          ["task scope", normalized.includes('WHERE "id" = $2') && normalized.includes('"sessionId" = $3')
            && normalized.includes('"turnId" = $4') && normalized.includes('"rootTaskId" = $5')],
          ["waiting status", normalized.includes('AND "status" = \'waiting\'')],
          ["released lease", normalized.includes('"leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL')],
          ["attempt and interrupt", normalized.includes('"attemptCount" = $6') && normalized.includes('"interruptRequestedAt" IS NULL')],
          ["owner and open session", normalized.includes('session."id" = $3') && normalized.includes('session."userId" = $7')
            && normalized.includes('session."status" NOT IN (\'aborted\', \'archived\')')],
          ["active turn and root", normalized.includes('turn."id" = $4') && normalized.includes('turn."sessionId" = $3')
            && normalized.includes('turn."userId" = session."userId"')
            && normalized.includes('turn."status" NOT IN (\'completed\', \'failed\', \'interrupted\', \'cancelled\', \'closed\')')
            && normalized.includes('root."id" = $5') && normalized.includes('root."sessionId" = $3')
            && normalized.includes('root."turnId" = $4')
            && normalized.includes('root."status" NOT IN (\'completed\', \'failed\', \'interrupted\', \'cancelled\', \'closed\')')],
          ["exact wait", normalized.includes('wait."id" = $8') && normalized.includes('wait."userId" = $7')
            && normalized.includes('wait."sessionId" = $3') && normalized.includes('wait."turnId" = $4')
            && normalized.includes('wait."parentTaskId" = $2') && normalized.includes('wait."stepId" = $9')
            && normalized.includes('wait."status" = $10') && normalized.includes('wait."suspendedAt" IS NOT NULL')
            && normalized.includes('wait."consumedAt" IS NULL')],
          ["current step", normalized.includes('step."id" = wait."stepId"')
            && normalized.includes('step."sessionId" = wait."sessionId"')
            && normalized.includes('step."turnId" = wait."turnId"')
            && normalized.includes('step."taskId" = wait."parentTaskId"')
            && normalized.includes('step."attempt" = $6') && normalized.includes('step."status" = \'waiting_for_tool\'')
            && normalized.includes('step."ordinal" = (SELECT MAX(current."ordinal")')],
        ] as const
        this.observations.queueCasMissingPredicates.push(predicates.filter(([, matches]) => !matches).map(([name]) => name))
        this.observations.queueCasBindingsMatch.push(values.length === 10 && values[0] === now
          && values[1] === ids.parentTaskId && values[2] === ids.sessionId && values[3] === ids.turnId
          && values[4] === ids.rootTaskId && values[5] === 1 && values[6] === ids.userId
          && values[7] === ids.waitId && values[8] === ids.stepId && values[9] === this.state.waitStatus)
      }
      if (this.options.failQueueCas && literalStatus === "queued" && this.state.taskStatus === "waiting") {
        this.observations.handoffOrder.push("task-cas-rejected:queued")
        return result([], 0)
      }
      this.observations.handoffOrder.push(`task-status:${nextStatus}`)
      this.state.taskStatus = nextStatus as FixtureState["taskStatus"]
      this.state.taskLeaseOwner = null
      this.state.taskLeaseExpiry = null
      return result([], 1)
    }
    if (sql.includes('INSERT INTO "agent_outbox"')) {
      this.state.outboxWrites++
      if (sql.includes("'agent.subagent.dispatch'")) {
        this.observations.dispatchOutboxWrites++
        this.observations.handoffOrder.push("dispatch")
      }
      return result([{ idempotencyKey: "repro-outbox" }], 1)
    }
    if (sql.includes('UPDATE "agent_items" AS item SET "revision"')) {
      this.state.graphRevision = Number(values[5])
      return result([{
        stepId: null, status: "streaming", phase: null, startedAt: now, completedAt: null, createdAt: now,
      }], 1)
    }
    if (sql.includes('UPDATE "agent_sessions" AS session') && sql.includes('"eventSequence" =')) {
      this.state.eventSequence++
      return result([{ eventSequence: String(this.state.eventSequence) }], 1)
    }
    if (sql.includes('INSERT INTO "agent_events"')) {
      const payload = typeof values[10] === "string" ? JSON.parse(values[10]) as Row : values[10] as Row
      if (payload.kind === "lifecycle" && payload.event && typeof payload.event === "object") {
        const type = String((payload.event as Row).type)
        this.observations.graphLifecycleWrites.push(type)
        this.observations.handoffOrder.push(`graph-event:${type}`)
      }
      this.state.graphEvents.push({
        type: String(values[6]), itemId: String(values[3]), taskId: String(values[4]),
        idempotencyKey: String(values[9]), payload,
      })
      return result([], 1)
    }
    this.observations.unhandledQueryKinds.push(queryKind(sql))
    throw new Error("unhandled_repro_query")
  }

  private parentTaskRow(): Row {
    return {
      id: ids.parentTaskId, userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId,
      rootTaskId: ids.rootTaskId, parentTaskId: ids.rootTaskId,
      status: this.state.taskStatus, attemptCount: 1, leaseOwner: this.state.taskLeaseOwner,
      leaseExpiresAt: this.state.taskLeaseExpiry, interruptRequestedAt: null,
      turnStatus: "in_progress", rootStatus: "running",
    }
  }

  private waitRow(): Row {
    return {
      id: ids.waitId, userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId,
      parentTaskId: ids.parentTaskId, stepId: ids.stepId, idempotencyKey: "repro-wait-key",
      targetTaskIds: ids.childIds, mode: "all", status: this.state.waitStatus,
      deadlineAt: this.options.deadlineAt ?? new Date(now.getTime() + 60_000), matchedTaskIds: [],
      result: { request: { mode: "all", targetTaskIds: ids.childIds, timeoutMs: 5_000 }, outcome: null },
      suspendedAt: this.state.waitSuspended ? now : null,
      consumedAt: this.state.waitConsumed ? now : null,
      attempt: 1, ordinal: 1, latestOrdinal: 1, stepStatus: "waiting_for_tool",
    }
  }
}

const lease = { id: ids.parentTaskId, userId: ids.userId, sessionId: ids.sessionId, turnId: ids.turnId,
  rootTaskId: ids.rootTaskId, ownerId: ids.ownerId, attemptCount: 1, leaseExpiresAt }

describe("immediate durable wait TaskGraph transition", () => {
  it.each([
    { name: "ready", deadlineAt: new Date(now.getTime() + 60_000), waitStatus: "ready" },
    { name: "timed out", deadlineAt: new Date(now.getTime() - 1), waitStatus: "timed_out" },
  ] as const)("queues an immediately $name wait through the real reducer", async ({ deadlineAt, waitStatus }) => {
    const db = new FaithfulHandoffPg({ deadlineAt })
    const outcome = await db.inTransaction(() => handoffDurableSubagentWaitWithGraph(db as never, { lease, now }))

    expect(outcome).toMatchObject({ waitId: ids.waitId, handoff: "queued", waitStatus, idempotent: false })
    expect(db.observations.graphTaskStatusesRead).toEqual(["running", "waiting"])
    expect(db.observations.graphLifecycleTypesRead).toEqual([[], ["task.waiting"]])
    expect(db.observations.taskStatusWriteAttempts).toEqual(["waiting", "queued"])
    expect(db.observations.graphLifecycleWrites).toEqual(["task.waiting", "task.queued"])
    expect(db.observations.dispatchOutboxWrites).toBe(1)
    expect(db.observations.queueCasMissingPredicates).toEqual([[]])
    expect(db.observations.queueCasBindingsMatch).toEqual([true])
    expect(db.observations.handoffOrder).toEqual([
      "graph-read:running", `wait-status:${waitStatus}`, "task-status:waiting", "graph-event:task.waiting",
      "graph-read:waiting", "task-status:queued", "dispatch", "graph-event:task.queued",
    ])
    expect(db.observations.unhandledQueryKinds).toEqual([])
    expect(db.state).toMatchObject({
      taskStatus: "queued", taskLeaseOwner: null, taskLeaseExpiry: null,
      waitStatus, waitSuspended: true, graphRevision: 3, outboxWrites: 3,
    })
    expect(db.state.graphEvents.map(event => (event.payload.event as Row).type))
      .toEqual(["task.waiting", "task.queued"])
  })

  it("persists an ordinary waiting handoff without queueing or dispatching", async () => {
    const db = new FaithfulHandoffPg({ targetStatuses: ["running", "running"] })
    const outcome = await db.inTransaction(() => handoffDurableSubagentWaitWithGraph(db as never, { lease, now }))

    expect(outcome).toMatchObject({ handoff: "suspended", waitStatus: "waiting", idempotent: false })
    expect(db.observations.graphTaskStatusesRead).toEqual(["running"])
    expect(db.observations.taskStatusWriteAttempts).toEqual(["waiting"])
    expect(db.observations.graphLifecycleWrites).toEqual(["task.waiting"])
    expect(db.observations.dispatchOutboxWrites).toBe(0)
    expect(db.observations.queueCasMissingPredicates).toEqual([])
    expect(db.observations.handoffOrder).toEqual([
      "graph-read:running", "wait-status:waiting", "task-status:waiting", "graph-event:task.waiting",
    ])
    expect(db.state).toMatchObject({ taskStatus: "waiting", waitStatus: "waiting", waitSuspended: true, graphRevision: 2 })
    expect(db.state.graphEvents.map(event => (event.payload.event as Row).type)).toEqual(["task.waiting"])
  })

  it("rolls back the waiting receipt when the exact waiting-to-queued CAS loses", async () => {
    const db = new FaithfulHandoffPg({ failQueueCas: true })
    await expect(db.inTransaction(() => handoffDurableSubagentWaitWithGraph(db as never, { lease, now })))
      .rejects.toBeInstanceOf(Error)

    expect(db.observations.graphTaskStatusesRead).toEqual(["running", "waiting"])
    expect(db.observations.taskStatusWriteAttempts).toEqual(["waiting", "queued"])
    expect(db.observations.graphLifecycleWrites).toEqual(["task.waiting"])
    expect(db.observations.dispatchOutboxWrites).toBe(0)
    expect(db.observations.queueCasMissingPredicates).toEqual([[]])
    expect(db.observations.queueCasBindingsMatch).toEqual([true])
    expect(db.observations.handoffOrder).toEqual([
      "graph-read:running", "wait-status:ready", "task-status:waiting", "graph-event:task.waiting",
      "graph-read:waiting", "task-cas-rejected:queued",
    ])
    expect(db.state).toMatchObject({
      taskStatus: "running", taskLeaseOwner: ids.ownerId, taskLeaseExpiry: leaseExpiresAt,
      waitStatus: "waiting", waitSuspended: false, graphRevision: 1, graphEvents: [], outboxWrites: 0,
    })
  })
})

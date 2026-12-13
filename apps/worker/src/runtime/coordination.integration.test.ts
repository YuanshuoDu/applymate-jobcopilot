import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { Pool as PgPool, type PoolClient } from "pg"
import type pg from "pg"
import { applicationFillTerminalOnlyReceiptKey } from "@jobcopilot/shared"

vi.mock("ioredis", () => ({ Redis: vi.fn().mockImplementation(() => ({ disconnect: vi.fn() })) }))

import { enqueueSubagentTask } from "../queue/subagent-queue.js"
import { dispatchPendingTurnOutbox } from "./turns/recovery-scanner.js"
import { activeReviewedFillReclaimKeyPrefix, claimTurnLease, TurnPrivateCompletionPendingError, type TurnJobPayload, type TurnLease } from "./turns/lease.js"
import { applicationFillTerminalOnlyRecoveryKey } from "./wakeup/application-fill-terminal-only-recovery-schema.js"
import { runTurnJob } from "./turns/turn-queue.js"
import { executeSpawn, executeWaitSubagents } from "./tools/coordination-executors.js"
import type { CoordinationRuntimeOptions, CoordinationStore, CoordinationTaskView, DurableWaitPort } from "./tools/coordination-types.js"
import type { ToolExecutionContext } from "./tools/types.js"
import { AgentTreeManager, type SubagentClock } from "./subagents/manager.js"
import { consumeDurableWaitOutcomes } from "./subagents/durable-wait-consumer.js"
import { reconcileDurableWaits } from "./subagents/durable-wait-resolver.js"
import { suspendAndReleaseWait } from "./subagents/durable-wait-handoff.js"
import { createPgRootTaskStore } from "./subagents/root-task-store.js"
import { taskGraphItemId } from "./subagents/task-graph-snapshot.js"
import type {
  AtomicSubagentSpawnInput,
  AtomicSubagentSpawnResult,
  SubagentExecutionResult,
  SubagentJobPayload,
  SubagentPolicy,
  SubagentStore,
  SubagentTaskRecord,
  SubagentTaskSpec,
} from "./subagents/types.js"
import { normalizeSubagentPolicy } from "./subagents/types.js"
import { PgCoordinationStore } from "./mailbox/store.js"

const NOW = new Date("2026-09-13T12:00:00.000Z")
const USER_ID = "user-1"
const SESSION_ID = "session-1"
const TURN_ID = "turn-1"
const ROOT_OWNER = "root-worker"
const CHILD_OWNER = "child-worker"

class NoopClock implements SubagentClock {
  setInterval(): ReturnType<typeof setInterval> { return {} as ReturnType<typeof setInterval> }
  clearInterval(): void {}
}

class HarnessStore implements SubagentStore, CoordinationStore {
  readonly records = new Map<string, SubagentTaskRecord>()
  readonly spawnOperations = new Map<string, string>()
  readonly activities: Array<{ operation: string; taskId: string | null }> = []
  private nextId = 1

  async create(input: SubagentTaskSpec & { policy: SubagentPolicy }): Promise<SubagentTaskRecord> {
    const id = `task-${this.nextId++}`
    const parent = input.parentTaskId ? this.records.get(input.parentTaskId) : undefined
    const task: SubagentTaskRecord = {
      id, userId: input.userId, sessionId: input.sessionId, turnId: input.turnId ?? TURN_ID,
      rootTaskId: parent?.rootTaskId ?? id, parentTaskId: input.parentTaskId ?? null,
      path: `${parent?.path ?? ""}/${id}`, depth: parent ? parent.depth + 1 : 0,
      role: input.role, taskType: input.taskType, status: "queued", goal: input.goal,
      constraints: input.constraints ?? [], successCriteria: input.successCriteria ?? [], allowedActions: input.allowedActions ?? [],
      context: input.context ?? {}, expectedOutputSchema: input.expectedOutputSchema ?? {}, result: null, failureReason: null,
      attemptCount: 0, maxAttempts: input.policy.maxAttempts, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null,
      modelProfileSnapshot: input.modelProfileSnapshot ?? {}, budgetSnapshot: { subagentPolicy: input.policy }, toolPolicySnapshot: input.toolPolicySnapshot ?? {},
    }
    this.records.set(id, task)
    return task
  }

  async createWithSpawn(input: AtomicSubagentSpawnInput): Promise<AtomicSubagentSpawnResult> {
    const key = `${input.sessionId}:${input.spawnIdempotencyKey}`
    const existing = this.spawnOperations.get(key)
    if (existing) return { task: this.records.get(existing) ?? null, duplicate: true }
    const task = await this.create(input)
    this.spawnOperations.set(key, task.id)
    return { task, duplicate: false }
  }

  async get(taskId: string, sessionId?: string): Promise<SubagentTaskRecord | null> {
    const task = this.records.get(taskId)
    return task && (!sessionId || task.sessionId === sessionId) ? task : null
  }

  async claim(input: { taskId: string; sessionId: string; ownerId: string; policy: SubagentPolicy; now: Date }): Promise<SubagentTaskRecord | null> {
    const task = this.records.get(input.taskId)
    const running = [...this.records.values()].filter(row => row.sessionId === input.sessionId && row.status === "running").length
    if (!task || task.sessionId !== input.sessionId || task.status !== "queued" || running >= input.policy.maxConcurrency) return null
    const claimed = { ...task, status: "running" as const, leaseOwner: input.ownerId, leaseExpiresAt: new Date(input.now.getTime() + 60_000), attemptCount: task.attemptCount + 1 }
    this.records.set(task.id, claimed)
    return claimed
  }

  async heartbeat(input: { taskId: string; sessionId: string; ownerId: string; attemptCount: number; now: Date }): Promise<"renewed" | "interrupted" | "lost"> {
    const task = this.records.get(input.taskId)
    if (!task || task.sessionId !== input.sessionId || task.leaseOwner !== input.ownerId || task.attemptCount !== input.attemptCount || task.status !== "running") return "lost"
    if (task.interruptRequestedAt) return "interrupted"
    this.records.set(task.id, { ...task, leaseExpiresAt: new Date(input.now.getTime() + 60_000) })
    return "renewed"
  }

  async finish(input: { taskId: string; sessionId: string; ownerId: string; attemptCount: number; status: SubagentExecutionResult["status"]; result?: unknown; failureReason?: string; now: Date }): Promise<"completed" | "retrying" | "failed" | "waiting" | "waiting_for_user" | "interrupted" | null> {
    const task = this.records.get(input.taskId)
    if (!task || task.sessionId !== input.sessionId || task.leaseOwner !== input.ownerId || task.attemptCount !== input.attemptCount || task.status !== "running") return null
    const retry = input.status === "failed" && task.attemptCount < task.maxAttempts
    const status = retry ? "queued" : input.status
    this.records.set(task.id, { ...task, status, result: input.result ?? null, failureReason: input.failureReason ?? null, leaseOwner: null, leaseExpiresAt: null })
    return retry ? "retrying" : status as "completed" | "failed" | "waiting" | "waiting_for_user"
  }

  async release(input: { taskId: string; sessionId: string; ownerId: string; attemptCount: number; now: Date }): Promise<boolean> {
    const task = this.records.get(input.taskId)
    if (!task || task.sessionId !== input.sessionId || task.leaseOwner !== input.ownerId || task.attemptCount !== input.attemptCount || task.status !== "running") return false
    this.records.set(task.id, { ...task, status: "queued", leaseOwner: null, leaseExpiresAt: null })
    return true
  }

  async close(input: { taskId: string; sessionId: string; now: Date }): Promise<boolean> {
    const task = await this.get(input.taskId, input.sessionId)
    if (!task || ["completed", "failed", "interrupted", "cancelled", "closed"].includes(task.status)) return false
    this.records.set(task.id, { ...task, status: "closed", leaseOwner: null, leaseExpiresAt: null })
    return true
  }

  async interruptTree(input: { sessionId: string; rootTaskId: string; now: Date }): Promise<number> { return [...this.records.values()].filter(row => row.sessionId === input.sessionId && row.rootTaskId === input.rootTaskId && row.status === "running").length }
  async recoverExpired(): Promise<SubagentTaskRecord[]> { return [] }

  async getTask(input: { userId: string; sessionId: string; taskId: string }): Promise<CoordinationTaskView | null> {
    const task = await this.get(input.taskId, input.sessionId)
    return task?.userId === input.userId ? task : null
  }
  async listTasks(input: { userId: string; sessionId: string; rootTaskId?: string; includeTerminal: boolean }): Promise<CoordinationTaskView[]> {
    return [...this.records.values()].filter(task => task.userId === input.userId && task.sessionId === input.sessionId && (!input.rootTaskId || task.rootTaskId === input.rootTaskId) && (input.includeTerminal || !["completed", "failed", "interrupted", "cancelled", "closed"].includes(task.status)))
  }
  async sendMessage(): Promise<never> { throw new Error("mailbox is outside this fixture") }
  async getSpawnReplay(input: { userId: string; sessionId: string; idempotencyKey: string }): Promise<CoordinationTaskView | null> {
    const id = this.spawnOperations.get(`${input.sessionId}:${input.idempotencyKey}`)
    return id ? this.getTask({ ...input, taskId: id }) : null
  }
  async recordSpawn(): Promise<boolean> { throw new Error("atomic spawn should bypass recordSpawn") }
  async appendActivity(input: { operation: string; taskId: string | null }): Promise<void> { this.activities.push({ operation: input.operation, taskId: input.taskId }) }
}

type TurnState = { id: string; sessionId: string; userId: string; rootTaskId: string; status: string; leaseOwnerId: string | null; leaseVersion: number; leaseStartedAt: Date | null; leaseExpiresAt: Date | null; revision: number }
type WaitState = { id: string; userId: string; sessionId: string; turnId: string; parentTaskId: string; stepId: string; targetTaskIds: string[]; mode: "any" | "all"; status: "waiting" | "ready" | "timed_out"; matchedTaskIds: string[]; suspendedAt: Date | null; consumedAt: Date | null; result: Record<string, unknown> }
type EventState = { id: string; sessionId: string; turnId: string; sequence: string; type: string; actor: string; correlationId: string; causationId: string | null; idempotencyKey: string; payload: Record<string, unknown> }
type QueryResponse = { rows: Array<Record<string, unknown>>; rowCount: number; command?: string }

class IntegrationPg {
  readonly calls: string[] = []
  readonly outbox: Array<{ id: string; aggregateId: string; topic: string; idempotencyKey: string; payload: Record<string, unknown>; attemptCount: number; publishedAt: Date | null }> = []
  afterPrivateCompletionRead?: () => void
  readonly state: { sessionStatus: string; turn: TurnState; wait: WaitState; stepStatus: string; consumeWrites: number; eventSequence: bigint }
  readonly events: EventState[] = []
  readonly client: { query: (sql: string, values?: readonly unknown[]) => Promise<QueryResponse>; release: () => void }
  readonly pool: pg.Pool

  constructor(private readonly store: HarnessStore, rootTaskId: string) {
    this.state = {
      sessionStatus: "running",
      turn: { id: TURN_ID, sessionId: SESSION_ID, userId: USER_ID, rootTaskId, status: "queued", leaseOwnerId: null, leaseVersion: 0, leaseStartedAt: null, leaseExpiresAt: null, revision: 0 },
      wait: { id: "wait-1", userId: USER_ID, sessionId: SESSION_ID, turnId: TURN_ID, parentTaskId: rootTaskId, stepId: "step-1", targetTaskIds: [], mode: "all", status: "waiting", matchedTaskIds: [], suspendedAt: null, consumedAt: null, result: {} },
      stepStatus: "waiting_for_tool", consumeWrites: 0, eventSequence: 0n,
    }
    this.client = { query: (sql, values) => this.query(sql, values), release: () => undefined }
    this.pool = { connect: async () => this.client } as unknown as pg.Pool
  }

  turnRow(): Record<string, unknown> { return { ...this.state.turn } }

  private sessionRow(): QueryResponse { return this.state.sessionStatus === "running" ? { rows: [{ id: SESSION_ID, userId: USER_ID, status: "running" }], rowCount: 1 } : { rows: [], rowCount: 0 } }
  private hasReservedOutboxKey(keys: readonly unknown[]): boolean {
    return this.outbox.some(row => keys.includes(row.idempotencyKey))
  }
  private taskRow(task: SubagentTaskRecord): Record<string, unknown> { return { ...task, userId: task.userId, sessionId: task.sessionId, turnId: task.turnId, rootTaskId: task.rootTaskId, status: task.status } }
  private waitRow(): Record<string, unknown> { return { ...this.state.wait, targetTaskIds: [...this.state.wait.targetTaskIds], matchedTaskIds: [...this.state.wait.matchedTaskIds], result: this.state.wait.result, createdAt: NOW, deadlineAt: new Date(NOW.getTime() + 60_000) } }

  private async query(sql: string, values: readonly unknown[] = []): Promise<QueryResponse> {
    this.calls.push(sql)
    const trimmed = sql.trim()
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(trimmed)) return { rows: [], rowCount: 0, command: trimmed }
    if (sql.includes("set_config")) return { rows: [], rowCount: 0 }
    if (trimmed.startsWith('SELECT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey" IN ($1, $2)) AS "privateCompletion",')) {
      const [receiptKey, recoveryKey, activePrefix, turnId, sessionId, userId] = values
      if (values.length !== 6 || turnId !== this.state.turn.id || sessionId !== this.state.turn.sessionId
        || userId !== this.state.turn.userId || receiptKey !== applicationFillTerminalOnlyReceiptKey(this.state.turn.id)
        || recoveryKey !== applicationFillTerminalOnlyRecoveryKey(this.state.turn.id)
        || activePrefix !== `active-reviewed-fill-reclaim:v1:${this.state.turn.id}:`) {
        throw new Error("Unexpected private completion scope in coordination fixture")
      }
      const found = this.hasReservedOutboxKey([receiptKey, recoveryKey])
      const activeReviewedFillReclaim = this.outbox.some(row => row.idempotencyKey.startsWith(String(activePrefix)))
      this.afterPrivateCompletionRead?.()
      return { rows: [{ privateCompletion: found, activeReviewedFillReclaim, capturedReviewedFillGeneration: false }], rowCount: 1 }
    }
    if (trimmed.startsWith('SELECT\n    EXISTS (SELECT 1 FROM "agent_outbox" WHERE left("idempotencyKey",length($1))=$1) AS reclaim,')
      && sql.includes("AS captured,") && sql.includes("AS linked")) {
      const [prefix, turnId, sessionId, userId, dispatchId, dispatchKey] = values
      const dispatch = this.outbox.find(row => row.id === dispatchId && row.idempotencyKey === dispatchKey)
      if (values.length !== 6 || turnId !== this.state.turn.id || sessionId !== this.state.turn.sessionId
        || userId !== this.state.turn.userId || prefix !== activeReviewedFillReclaimKeyPrefix(this.state.turn.id)
        || !dispatch || dispatch.topic !== "agent.turn.dispatch" || dispatch.aggregateId !== this.state.turn.sessionId) {
        throw new Error("Unexpected active Fill dispatch marker scope in coordination fixture")
      }
      return { rows: [{ reclaim: false, captured: false, linked: false }], rowCount: 1 }
    }
    if (sql.includes('SELECT clock_timestamp() AS "checkedAt"')) return { rows: [{ checkedAt: NOW }], rowCount: 1 }
    if (sql.includes('MIN(COALESCE(wait."nextReconcileAt", wait."suspendedAt"))')) {
      // This end-to-end fixture contains only the root task's wait; nested child waits are exercised separately.
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('SELECT item."content" FROM "agent_items" AS item JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId" JOIN "agent_sessions" AS session ON session."id" = item."sessionId"')
      && sql.includes('WHERE item."id" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND item."taskId" = $4 AND item."type" =')
      && sql.includes("'task_graph' AND turn.\"userId\" = $5 AND session.\"userId\" = $5")
      && values[0] === taskGraphItemId(this.state.turn.rootTaskId) && values[1] === SESSION_ID && values[2] === TURN_ID
      && values[3] === this.state.turn.rootTaskId && values[4] === USER_ID) return { rows: [], rowCount: 0 }
    if (sql.includes('SELECT session."userId"') && sql.includes('FROM "agent_sessions" AS session') && sql.includes("FOR UPDATE")) {
      const scopeMatches = String(values[0]) === SESSION_ID && String(values[1]) === this.state.turn.id
        && this.state.turn.sessionId === SESSION_ID && this.state.turn.userId === USER_ID
        && !["aborted", "archived"].includes(this.state.sessionStatus)
      return scopeMatches ? { rows: [{ userId: USER_ID }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes('SELECT session."id" FROM "agent_sessions" AS session')
      && sql.includes('pause_request."type" = \'session.pause_requested\'')) {
      const scopeMatches = String(values[0]) === SESSION_ID && String(values[1]) === USER_ID && String(values[2]) === TURN_ID
        && this.state.turn.sessionId === SESSION_ID && this.state.turn.userId === USER_ID && this.state.turn.id === TURN_ID
      const paused = this.events.some(pause => pause.sessionId === SESSION_ID && pause.turnId === TURN_ID
        && pause.type === "session.pause_requested" && !this.events.some(resume => resume.sessionId === pause.sessionId
          && resume.turnId === pause.turnId && resume.type === "session.resume_requested"
          && BigInt(resume.sequence) > BigInt(pause.sequence)))
      const admitted = scopeMatches && this.state.sessionStatus === "running" && !paused
      return admitted ? { rows: [{ id: SESSION_ID }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes("WHERE turn.\"status\" IN ('waiting_for_dependency', 'in_progress')")) {
      const eligible = ["waiting_for_dependency", "in_progress"].includes(this.state.turn.status)
        && this.state.turn.sessionId === SESSION_ID && this.state.turn.userId === USER_ID
        && !["aborted", "archived"].includes(this.state.sessionStatus) && Boolean(this.state.turn.rootTaskId)
      return eligible ? { rows: [{ ...this.turnRow(), sessionStatus: this.state.sessionStatus }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes('SELECT dispatch."id", dispatch."aggregateId", dispatch."payload", dispatch."attemptCount"') && sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes('JOIN "agent_sessions" AS session') && sql.includes('session."id" = dispatch."aggregateId"')) {
      const rows = this.state.sessionStatus === "running" ? this.outbox.filter(row => row.aggregateId === SESSION_ID && row.topic === "agent.turn.dispatch" && row.publishedAt === null).map(row => ({ id: row.id, aggregateId: SESSION_ID, idempotencyKey: row.idempotencyKey, payload: row.payload, attemptCount: row.attemptCount })) : []
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('SELECT "id", "payload", "attemptCount"') && sql.includes('FROM "agent_outbox"')) {
      const rows = this.outbox.filter(row => row.publishedAt === null).map(row => ({ id: row.id, payload: row.payload, attemptCount: row.attemptCount }))
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('SELECT dispatch."id" FROM "agent_outbox" AS dispatch') && sql.includes('dispatch."aggregateId" = $2') && sql.includes('dispatch."topic" = $3') && sql.includes('dispatch."publishedAt" IS NULL') && sql.includes("FOR UPDATE")) {
      const row = this.outbox.find(candidate => candidate.id === String(values[0]) && candidate.aggregateId === String(values[1]) && candidate.topic === String(values[2]) && candidate.idempotencyKey === values[3] && candidate.attemptCount === values[4] && isDeepStrictEqual(candidate.payload, JSON.parse(String(values[5]))) && candidate.publishedAt === null)
      return row ? { rows: [{ id: row.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes('SELECT task."id", task."status", task."sessionId"') && sql.includes('task."id" <> $3')) {
      const children = [...this.store.records.values()].filter(task => task.rootTaskId === this.state.turn.rootTaskId && task.id !== this.state.turn.rootTaskId && !["completed", "failed", "interrupted", "cancelled", "closed"].includes(task.status))
      return { rows: children.map(task => this.taskRow(task)), rowCount: children.length }
    }
    if (sql.includes('FROM "agent_wait_conditions"') && sql.includes('AND "parentTaskId" = $4') && sql.includes('"suspendedAt" IS NOT NULL')) return this.state.wait.status === "ready" || this.state.wait.status === "timed_out" ? { rows: [this.waitRow()], rowCount: 1 } : { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_wait_conditions"') && sql.includes('WHERE "userId"') && sql.includes('"consumedAt" IS NULL')) return this.state.wait.consumedAt === null && (this.state.wait.status === "waiting" || this.state.wait.status === "ready" || this.state.wait.status === "timed_out") ? { rows: [this.waitRow()], rowCount: 1 } : { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_wait_conditions"') && sql.includes('WHERE "id" = $1') && sql.includes("FOR UPDATE")) return { rows: [this.waitRow()], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes('WHERE task."id" = $1') && !sql.includes("ANY")) return { rows: [this.taskRow(this.store.records.get(this.state.turn.rootTaskId)!)], rowCount: 1 }
    if (sql.includes('FROM "agent_steps"')) return { rows: [{ id: "step-1", taskId: this.state.turn.rootTaskId, attempt: 1, status: this.state.stepStatus, inputThroughSequence: "0" }], rowCount: 1 }
    if (sql.includes('FROM "agent_inputs" AS input') && sql.includes('input."acceptedSequence" > $4::bigint')) return { rows: [{ pending: false }], rowCount: 1 }
    if (sql.includes('ANY($1::text[])')) {
      const child = [...this.store.records.values()].find(task => task.id === this.state.wait.targetTaskIds[0])
      return child ? { rows: [{ ...this.taskRow(child), role: child.role, result: child.result, failureReason: child.failureReason }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT "id", "rootTaskId" FROM "agent_turns"')) return { rows: [{ id: TURN_ID, rootTaskId: this.state.turn.rootTaskId }], rowCount: 1 }
    if (sql.includes('FROM "agent_turns" AS turn') && sql.includes('FOR UPDATE')) return { rows: [this.turnRow()], rowCount: 1 }
    if (sql.includes('SELECT session."id" FROM "agent_sessions" AS session') && sql.includes("FOR UPDATE")) return this.state.sessionStatus === "running" ? { rows: [{ id: SESSION_ID }], rowCount: 1 } : { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return this.sessionRow()
    if (sql.includes('UPDATE "agent_sessions"') && sql.includes('"eventSequence"')) {
      if (this.state.sessionStatus !== "running") return { rows: [], rowCount: 0 }
      this.state.eventSequence += 1n
      return { rows: [{ eventSequence: this.state.eventSequence.toString() }], rowCount: 1 }
    }
    if (sql.includes('SET "result" = jsonb_set')) {
      if (this.state.wait.consumedAt !== null) return { rows: [], rowCount: 0 }
      this.state.wait.result = { ...this.state.wait.result, outcome: JSON.parse(String(values[0])) as Record<string, unknown> }
      this.state.wait.consumedAt = new Date(String(values[1])); this.state.consumeWrites += 1
      return { rows: [{ id: this.state.wait.id }], rowCount: 1 }
    }
    if (sql.includes('UPDATE "agent_wait_conditions" SET "suspendedAt"')) { this.state.wait.suspendedAt = new Date(String(values[1])); return { rows: [], rowCount: 1 } }
    if (sql.includes('UPDATE "agent_wait_conditions" SET "status" = $1')) { this.state.wait.status = String(values[0]) as WaitState["status"]; this.state.wait.matchedTaskIds = JSON.parse(String(values[1])) as string[]; return { rows: [{ id: this.state.wait.id }], rowCount: 1 } }
    if (sql.includes('SET "status" = \'in_progress\'')) {
      if (this.state.turn.status !== "queued" || this.hasReservedOutboxKey(values.slice(5, 7))) return { rows: [], rowCount: 0 }
      this.state.turn.status = "in_progress"; this.state.turn.leaseOwnerId = String(values[2]); this.state.turn.leaseStartedAt = new Date(String(values[3])); this.state.turn.leaseExpiresAt = new Date(this.state.turn.leaseStartedAt.getTime() + Number(values[4])); this.state.turn.leaseVersion += 1; this.state.turn.revision += 1
      return { rows: [this.turnRow()], rowCount: 1 }
    }
    if (sql.includes('SET "status" = \'waiting_for_dependency\'')) { this.state.turn.status = "waiting_for_dependency"; this.state.turn.leaseOwnerId = null; this.state.turn.leaseExpiresAt = null; this.state.turn.leaseStartedAt = null; this.state.turn.revision += 1; return { rows: [], rowCount: 1 } }
    if (sql.includes('SET "status" = \'queued\'')) { this.state.turn.status = "queued"; this.state.turn.leaseOwnerId = null; this.state.turn.leaseExpiresAt = null; this.state.turn.leaseStartedAt = null; this.state.turn.revision += 1; return { rows: [], rowCount: 1 } }
    if (sql.includes('SET "status"=$5')) {
      const status = String(values[4]), now = values[5] instanceof Date ? values[5] : new Date(String(values[5]))
      const allowedStatus = this.state.turn.status === "in_progress"
        || this.state.turn.status === "waiting_for_user" && status === "waiting_for_user"
        || this.state.turn.status === "waiting_for_approval" && status === "waiting_for_approval"
      const owned = String(values[0]) === this.state.turn.id && String(values[1]) === this.state.turn.sessionId
        && String(values[2]) === this.state.turn.leaseOwnerId && Number(values[3]) === this.state.turn.leaseVersion
        && String(values[6]) === this.state.turn.userId && this.state.turn.leaseExpiresAt !== null
        && this.state.turn.leaseExpiresAt.getTime() > now.getTime() && allowedStatus
      if (!owned) return { rows: [], rowCount: 0 }
      this.state.turn.status = status; this.state.turn.leaseOwnerId = null; this.state.turn.leaseExpiresAt = null
      this.state.turn.leaseStartedAt = null; this.state.turn.revision += 1
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO "agent_events"')) {
      const event = { id: String(values[0]), sessionId: String(values[1]), turnId: String(values[2]), sequence: String(values[3]), type: "turn.resumed", actor: "system", correlationId: String(values[2]), causationId: String(values[4]), idempotencyKey: String(values[5]), payload: JSON.parse(String(values[6])) as Record<string, unknown> }
      if (event.sessionId !== SESSION_ID || event.turnId !== TURN_ID || event.payload.waitId !== this.state.wait.id || event.payload.turnId !== TURN_ID) throw new Error("event fixture scope mismatch")
      this.events.push(event)
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"') && sql.includes("'agent.session.event'")) {
      const payload = JSON.parse(String(values[3])) as Record<string, unknown>
      const event = this.events.find(candidate => candidate.id === String(payload.eventId))
      if (!event || payload.sessionId !== SESSION_ID || payload.turnId !== TURN_ID || payload.type !== event.type || payload.idempotencyKey !== event.idempotencyKey || JSON.stringify(payload.payload) !== JSON.stringify(event.payload)) throw new Error("event outbox fixture mismatch")
      this.outbox.push({ id: String(values[0]), aggregateId: String(values[1]), topic: "agent.session.event", idempotencyKey: String(values[2]), payload, attemptCount: 0, publishedAt: null })
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) { this.outbox.push({ id: String(values[0]), aggregateId: String(values[2]), topic: String(values[1]), idempotencyKey: String(values[3]), payload: JSON.parse(String(values[4])) as Record<string, unknown>, attemptCount: 0, publishedAt: null }); return { rows: [], rowCount: 1 } }
    if (sql.startsWith('UPDATE "agent_outbox"')) {
      const row = this.outbox.find(candidate => candidate.id === String(values[0]) && candidate.aggregateId === values[1]
        && candidate.topic === values[2] && candidate.idempotencyKey === values[3] && candidate.attemptCount === values[4]
        && isDeepStrictEqual(candidate.payload, JSON.parse(String(values[5]))) && candidate.publishedAt === null)
      if (!row) return { rows: [], rowCount: 0 }
      row.publishedAt = NOW; row.attemptCount += 1
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    throw new Error(`Unexpected integration query: ${trimmed.slice(0, 180)}`)
  }
}

class FixtureQueue {
  readonly jobs: Array<{ name: string; payload: Record<string, string>; options?: { jobId?: string; attempts?: number; delay?: number } }> = []
  async add(name: string, payload: Record<string, string>, options?: { jobId?: string; attempts?: number; delay?: number }): Promise<void> { this.jobs.push({ name, payload, options }) }
}

function context(taskId: string, rootTaskId: string, stepId = "step-1"): ToolExecutionContext {
  return { scope: { userId: USER_ID }, sessionId: SESSION_ID, turnId: TURN_ID, stepId, taskId, rootTaskId, signal: new AbortController().signal, capabilities: ["canManageChildren"], reportProgress: async () => undefined }
}

function policy(): SubagentPolicy { return normalizeSubagentPolicy({ maxAttempts: 2, maxConcurrency: 2, maxFanOut: 2 }) }

describe("canonical child wait resume composition", () => {
  it.each([applicationFillTerminalOnlyReceiptKey, applicationFillTerminalOnlyRecoveryKey])(
    "does not claim an ordinary Turn with an owned private completion key, including a published row", async key => {
      const db = new IntegrationPg(new HarnessStore(), "root-1")
      db.outbox.push({ id: "private-row", aggregateId: SESSION_ID, topic: "private", idempotencyKey: key(TURN_ID),
        payload: {}, attemptCount: 1, publishedAt: NOW })
      await expect(claimTurnLease(db.pool, { turnId: TURN_ID, sessionId: SESSION_ID, ownerId: ROOT_OWNER }, NOW))
        .rejects.toBeInstanceOf(TurnPrivateCompletionPendingError)
      expect(db.state.turn).toMatchObject({ status: "queued", leaseVersion: 0, leaseOwnerId: null })
    },
  )

  it("ignores private keys for unrelated Turns", async () => {
    const db = new IntegrationPg(new HarnessStore(), "root-1")
    db.outbox.push({ id: "other-turn", aggregateId: SESSION_ID, topic: "private",
      idempotencyKey: applicationFillTerminalOnlyReceiptKey("other-turn"), payload: {}, attemptCount: 0, publishedAt: null })
    db.outbox.push({ id: "other-session", aggregateId: "foreign-session", topic: "private",
      idempotencyKey: applicationFillTerminalOnlyRecoveryKey("other-turn"), payload: {}, attemptCount: 0, publishedAt: null })
    await expect(claimTurnLease(db.pool, { turnId: TURN_ID, sessionId: SESSION_ID, ownerId: ROOT_OWNER }, NOW))
      .resolves.toMatchObject({ turnId: TURN_ID, sessionId: SESSION_ID, ownerId: ROOT_OWNER, leaseVersion: 1 })
  })

  it.each([applicationFillTerminalOnlyReceiptKey, applicationFillTerminalOnlyRecoveryKey])(
    "rejects a current Turn private key even when its aggregate is mismatched", async key => {
      const db = new IntegrationPg(new HarnessStore(), "root-1")
      db.outbox.push({ id: "wrong-aggregate", aggregateId: "foreign-session", topic: "private", idempotencyKey: key(TURN_ID),
        payload: {}, attemptCount: 0, publishedAt: null })
      await expect(claimTurnLease(db.pool, { turnId: TURN_ID, sessionId: SESSION_ID, ownerId: ROOT_OWNER }, NOW))
        .rejects.toBeInstanceOf(TurnPrivateCompletionPendingError)
      expect(db.state.turn).toMatchObject({ status: "queued", leaseVersion: 0, leaseOwnerId: null })
    },
  )

  it("rechecks the private key in the conditional claim after the initial read", async () => {
    const db = new IntegrationPg(new HarnessStore(), "root-1")
    db.afterPrivateCompletionRead = () => db.outbox.push({ id: "racing-private-row", aggregateId: "foreign-session",
      topic: "private", idempotencyKey: applicationFillTerminalOnlyRecoveryKey(TURN_ID), payload: {}, attemptCount: 0, publishedAt: null })
    await expect(claimTurnLease(db.pool, { turnId: TURN_ID, sessionId: SESSION_ID, ownerId: ROOT_OWNER }, NOW))
      .rejects.toMatchObject({ code: "lease_not_available" })
    expect(db.state.turn).toMatchObject({ status: "queued", leaseVersion: 0, leaseOwnerId: null })
  })

  it("drives spawn, retry/wait, child completion, durable wake, parent re-claim and once-only outcome consumption", async () => {
    const store = new HarnessStore()
    const manager = new AgentTreeManager(store, { clock: new NoopClock(), now: () => NOW })
    const root = await manager.spawn({ userId: USER_ID, sessionId: SESSION_ID, turnId: TURN_ID, role: "orchestrator", taskType: "root", goal: "coordinate", policy: policy() })
    const db = new IntegrationPg(store, root.id)
    const queue = new FixtureQueue()
    const waitPort: DurableWaitPort = {
      wait: async input => {
        db.state.wait = { id: "wait-1", userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, parentTaskId: input.taskId!, stepId: input.stepId, targetTaskIds: [...input.targetTaskIds], mode: input.mode, status: "waiting", matchedTaskIds: [], suspendedAt: null, consumedAt: null, result: { request: { targetTaskIds: [...input.targetTaskIds], mode: input.mode, timeoutMs: input.timeoutMs } } }
        return { waitId: "wait-1", status: "waiting", deadlineAt: new Date(NOW.getTime() + 60_000).toISOString(), matchedTaskIds: [] }
      },
    }
    const runtime: CoordinationRuntimeOptions = { manager, store, wait: waitPort }
    const rootStore = createPgRootTaskStore(db.pool)
    let initialPending: unknown
    let resumedFeedback: readonly Record<string, unknown>[] = []
    const initial = await runTurnJob({ data: { turnId: TURN_ID, sessionId: SESSION_ID, ownerId: ROOT_OWNER }, attemptsMade: 0 }, {
      pool: db.pool,
      now: () => NOW,
      heartbeatMs: 60_000,
      execute: async ({ lease }) => {
        const spawn = await executeSpawn(context(root.id, root.id), { idempotencyKey: "spawn-child-1", role: "scout", taskType: "inspect", goal: "inspect fixture" }, runtime)
        const child = store.records.get(spawn.taskId)!
        await enqueueSubagentTask(queue as never, { taskId: child.id, sessionId: SESSION_ID, rootTaskId: root.id, ownerId: CHILD_OWNER })
        initialPending = await rootStore.checkCompletion?.({ lease, rootTaskId: root.id, now: NOW })
        const wait = await executeWaitSubagents(context(root.id, root.id), { idempotencyKey: "wait-child-1", taskIds: [child.id], mode: "all", timeoutMs: 30_000 }, runtime)
        expect(wait.status).toBe("waiting")
        return { status: "waiting_for_dependency", waitId: wait.waitId }
      },
      waitHandoff: input => suspendAndReleaseWait(db.pool, input),
    })
    expect(initial).toMatchObject({ status: "waiting_for_dependency", waitId: "wait-1" })
    expect(initialPending).toMatchObject({ ok: false, blocker: "child_tasks_pending" })
    expect(db.state.turn.status).toBe("waiting_for_dependency")
    expect(db.state.wait.suspendedAt).toEqual(NOW)
    expect(queue.jobs).toHaveLength(1)

    const childJob = queue.jobs.shift()!
    const childPayload = childJob.payload as unknown as SubagentJobPayload
    const retry = await manager.run(childPayload, async ({ lease }) => {
      expect(lease.userId).toBe(USER_ID); expect(lease.sessionId).toBe(SESSION_ID); expect(lease.attemptCount).toBe(1)
      return { status: "failed", failureReason: "fixture transient failure" }
    })
    expect(retry).toMatchObject({ taskId: childPayload.taskId, status: "retrying" })
    expect(store.records.get(childPayload.taskId)?.status).toBe("queued")
    await expect(reconcileDurableWaits(db.pool, { now: NOW, ownerId: "resolver-1" })).resolves.toEqual({ scanned: 1, resolved: 0, woken: 0 })
    expect(db.calls.filter(sql => sql.includes('FROM "agent_inputs" AS input') && sql.includes('input."acceptedSequence" > $4::bigint'))).toHaveLength(1)
    expect(db.state.wait.status).toBe("waiting")
    expect(db.events).toHaveLength(0)
    expect(db.outbox).toHaveLength(0)

    const completed = await manager.run(childPayload, async ({ lease }) => {
      expect(lease.attemptCount).toBe(2)
      return { status: "completed", result: { outcome: "child-result", taskId: lease.id } }
    })
    expect(completed).toMatchObject({ taskId: childPayload.taskId, status: "completed" })
    expect(store.records.get(childPayload.taskId)).toMatchObject({ status: "completed", result: { outcome: "child-result" }, attemptCount: 2 })

    await expect(reconcileDurableWaits(db.pool, { now: NOW, ownerId: "resolver-1" })).resolves.toEqual({ scanned: 1, resolved: 1, woken: 1 })
    expect(db.state.wait.status).toBe("ready")
    expect(db.state.turn.status).toBe("queued")
    expect(db.state.eventSequence).toBe(1n)
    expect(db.events).toHaveLength(1)
    expect(db.events[0]).toMatchObject({
      sessionId: SESSION_ID,
      turnId: TURN_ID,
      sequence: "1",
      type: "turn.resumed",
      actor: "system",
      correlationId: TURN_ID,
      causationId: "wait-1",
      idempotencyKey: "agent-wait:wait-1:resumed",
      payload: { waitId: "wait-1", turnId: TURN_ID, status: "ready", matchedTaskIds: [childPayload.taskId] },
    })
    const eventOutbox = db.outbox.find(row => row.topic === "agent.session.event")
    expect(eventOutbox).toMatchObject({ aggregateId: SESSION_ID, payload: { eventId: db.events[0].id, sessionId: SESSION_ID, turnId: TURN_ID, type: "turn.resumed", sequence: "1", idempotencyKey: "agent-wait:wait-1:resumed" } })
    expect(db.outbox.filter(row => row.topic === "agent.turn.dispatch")).toHaveLength(1)
    expect(db.outbox).toHaveLength(2)
    await expect(reconcileDurableWaits(db.pool, { now: NOW, ownerId: "resolver-1" })).resolves.toEqual({ scanned: 0, resolved: 0, woken: 0 })
    expect(db.events).toHaveLength(1)
    expect(db.outbox).toHaveLength(2)
    expect(await dispatchPendingTurnOutbox(db.pool, queue as never)).toBe(1)
    expect(db.calls.find(sql => sql.includes('FROM "agent_outbox" AS dispatch') && sql.includes('SELECT dispatch."id"'))).toContain('session."id" = dispatch."aggregateId"')
    expect(queue.jobs).toHaveLength(1)

    const parentJob = queue.jobs.shift()!
    const resumed = await runTurnJob({ data: parentJob.payload as unknown as TurnJobPayload, attemptsMade: 0 }, {
      pool: db.pool,
      now: () => NOW,
      heartbeatMs: 60_000,
      execute: async ({ lease }) => {
        const turn = db.turnRow()
        const first = await consumeDurableWaitOutcomes({ client: db.client as never, lease, turn, now: NOW })
        const second = await consumeDurableWaitOutcomes({ client: db.client as never, lease, turn: db.turnRow(), now: NOW })
        resumedFeedback = first as readonly Record<string, unknown>[]
        expect(second).toEqual(first)
        expect(JSON.stringify(first)).toContain("child-result")
        const completion = await rootStore.checkCompletion?.({ lease, rootTaskId: root.id, now: NOW })
        expect(completion).toEqual({ ok: true })
        return { status: "completed" }
      },
    })
    expect(resumed).toMatchObject({ status: "completed" })
    expect(resumedFeedback).toHaveLength(1)
    expect(db.state.wait.consumedAt).toEqual(NOW)
    expect(db.state.consumeWrites).toBe(1)
    expect(db.state.turn.status).toBe("completed")
    expect(store.activities.filter(activity => activity.operation === "spawn_subagent")).toHaveLength(1)
  })
})

const MAILBOX_RLS_DATABASE_NAME = "applymate_agent_brain_ci"
const mailboxRlsSuffix = randomUUID().replaceAll("-", "")
const mailboxRlsRole = `coordination_mailbox_${mailboxRlsSuffix}`
const mailboxRlsPolicyNames = {
  session: `coord_mailbox_s_${mailboxRlsSuffix}`,
  task: `coord_mailbox_t_${mailboxRlsSuffix}`,
  outbox: `coord_mailbox_o_${mailboxRlsSuffix}`,
}

function dedicatedMailboxRlsUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) return null
  const url = new URL(value)
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres"
    || url.pathname !== `/${MAILBOX_RLS_DATABASE_NAME}` || url.search !== "" || url.hash !== "") {
    throw new Error("Mailbox RLS integration requires the dedicated disposable Agent runtime PostgreSQL service")
  }
  return value
}

const mailboxRlsUrl = dedicatedMailboxRlsUrl()
const describeWithMailboxRlsPostgres = mailboxRlsUrl ? describe : describe.skip

type MailboxRlsFixture = { userId: string; sessionId: string; turnId: string; taskId: string; idempotencyKey: string }

function mailboxRlsFixture(owner: "a" | "b"): MailboxRlsFixture {
  return {
    userId: `coord-mailbox-${owner}-${mailboxRlsSuffix}`,
    sessionId: `coord-mailbox-session-${owner}-${mailboxRlsSuffix}`,
    turnId: `coord-mailbox-turn-${owner}-${mailboxRlsSuffix}`,
    taskId: `coord-mailbox-task-${owner}-${mailboxRlsSuffix}`,
    idempotencyKey: `spawn-${owner}-${mailboxRlsSuffix}`,
  }
}

const mailboxOwnerA = mailboxRlsFixture("a")
const mailboxOwnerB = mailboxRlsFixture("b")

async function seedMailboxRlsOwner(pool: PgPool, fixture: MailboxRlsFixture): Promise<void> {
  await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [
    fixture.userId, `${fixture.userId}@example.invalid`,
  ])
  await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'Mailbox RLS read fixture', 'running', 'test', CURRENT_TIMESTAMP)`, [fixture.sessionId, fixture.userId])
  await pool.query(`INSERT INTO "agent_turns"
    ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "updatedAt")
    VALUES ($1, $2, $3, 'in_progress', 'user', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, CURRENT_TIMESTAMP)`, [
    fixture.turnId, fixture.sessionId, fixture.userId,
  ])
  await pool.query(`INSERT INTO "sub_agent_tasks"
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal", "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "updatedAt")
    VALUES ($1, $2, $3, NULL, NULL, '/root', 0, 'orchestrator', 'root', 'queued', 'Mailbox RLS read fixture', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, 1, CURRENT_TIMESTAMP)`, [
    fixture.taskId, fixture.sessionId, fixture.turnId,
  ])
  await pool.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = $1 WHERE "id" = $1`, [fixture.taskId])
  await pool.query(`UPDATE "agent_turns" SET "rootTaskId" = $1 WHERE "id" = $2`, [fixture.taskId, fixture.turnId])
  await pool.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
    VALUES ($1, 'agent.subagent.spawn', $2, $3, $4::jsonb)`, [
    `coord-mailbox-outbox-${fixture.taskId}`, fixture.sessionId,
    `coordination-spawn:${fixture.sessionId}:${fixture.idempotencyKey}`, JSON.stringify({ taskId: fixture.taskId }),
  ])
}

function restrictedMailboxPool(adminPool: PgPool): Pick<pg.Pool, "connect"> {
  return {
    async connect() {
      const client = await adminPool.connect()
      try {
        await client.query(`SET ROLE "${mailboxRlsRole}"`)
        return client
      } catch (error) {
        client.release()
        throw error
      }
    },
  }
}

describeWithMailboxRlsPostgres("mailbox reads under a restricted RLS role", () => {
  let adminPool: PgPool | undefined
  let readerPool: PgPool | undefined
  let store: PgCoordinationStore
  let roleCreated = false
  const originalRlsState = new Map<string, boolean>()
  const rlsTables = ["agent_sessions", "sub_agent_tasks", "agent_outbox"] as const

  beforeAll(async () => {
    adminPool = new PgPool({ connectionString: mailboxRlsUrl!, max: 4 })
    for (const table of rlsTables) {
      const result = await adminPool.query<{ rowSecurity: boolean }>(`SELECT relrowsecurity AS "rowSecurity" FROM pg_class WHERE oid = $1::regclass`, [table])
      originalRlsState.set(table, result.rows[0]?.rowSecurity ?? false)
    }
    await adminPool.query(`CREATE ROLE "${mailboxRlsRole}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    roleCreated = true
    await adminPool.query(`GRANT USAGE ON SCHEMA public TO "${mailboxRlsRole}"`)
    await adminPool.query(`CREATE OR REPLACE FUNCTION public.app_current_user_id()
      RETURNS text LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.user_id', true), '') $$`)
    await adminPool.query(`GRANT EXECUTE ON FUNCTION public.app_current_user_id() TO "${mailboxRlsRole}"`)
    await adminPool.query(`GRANT SELECT ON "agent_sessions", "sub_agent_tasks", "agent_outbox" TO "${mailboxRlsRole}"`)

    await seedMailboxRlsOwner(adminPool, mailboxOwnerA)
    await seedMailboxRlsOwner(adminPool, mailboxOwnerB)

    await adminPool.query(`ALTER TABLE "agent_sessions" ENABLE ROW LEVEL SECURITY`)
    await adminPool.query(`ALTER TABLE "sub_agent_tasks" ENABLE ROW LEVEL SECURITY`)
    await adminPool.query(`ALTER TABLE "agent_outbox" ENABLE ROW LEVEL SECURITY`)
    await adminPool.query(`CREATE POLICY "${mailboxRlsPolicyNames.session}" ON "agent_sessions"
      USING ("userId" = app_current_user_id()) WITH CHECK ("userId" = app_current_user_id())`)
    await adminPool.query(`CREATE POLICY "${mailboxRlsPolicyNames.task}" ON "sub_agent_tasks"
      USING (EXISTS (SELECT 1 FROM "agent_sessions" session WHERE session."id" = "sessionId" AND session."userId" = app_current_user_id()))
      WITH CHECK (EXISTS (SELECT 1 FROM "agent_sessions" session WHERE session."id" = "sessionId" AND session."userId" = app_current_user_id()))`)
    await adminPool.query(`CREATE POLICY "${mailboxRlsPolicyNames.outbox}" ON "agent_outbox"
      USING (EXISTS (SELECT 1 FROM "agent_sessions" session WHERE session."id" = "aggregateId" AND session."userId" = app_current_user_id()))
      WITH CHECK (EXISTS (SELECT 1 FROM "agent_sessions" session WHERE session."id" = "aggregateId" AND session."userId" = app_current_user_id()))`)
    readerPool = new PgPool({ connectionString: mailboxRlsUrl!, max: 2 })
    store = new PgCoordinationStore(restrictedMailboxPool(readerPool))
  })

  afterAll(async () => {
    if (!adminPool) return
    const cleanupErrors: unknown[] = []
    const cleanup = async (work: () => Promise<unknown>) => {
      try { await work() } catch (error) { cleanupErrors.push(error) }
    }
    await cleanup(() => readerPool?.end() ?? Promise.resolve())
    await cleanup(() => adminPool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = ANY($1::text[])`, [[mailboxOwnerA.sessionId, mailboxOwnerB.sessionId]]))
    await cleanup(() => adminPool!.query(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, [[mailboxOwnerA.userId, mailboxOwnerB.userId]]))
    await cleanup(() => adminPool!.query(`DROP POLICY IF EXISTS "${mailboxRlsPolicyNames.session}" ON "agent_sessions"`))
    await cleanup(() => adminPool!.query(`DROP POLICY IF EXISTS "${mailboxRlsPolicyNames.task}" ON "sub_agent_tasks"`))
    await cleanup(() => adminPool!.query(`DROP POLICY IF EXISTS "${mailboxRlsPolicyNames.outbox}" ON "agent_outbox"`))
    for (const table of rlsTables) {
      if (originalRlsState.has(table) && !originalRlsState.get(table)) {
        await cleanup(() => adminPool!.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`))
      }
    }
    if (roleCreated) {
      await cleanup(() => adminPool!.query(`DROP OWNED BY "${mailboxRlsRole}"`))
      await cleanup(() => adminPool!.query(`DROP ROLE "${mailboxRlsRole}"`))
    }
    await cleanup(() => adminPool!.end())
    if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "Mailbox RLS integration cleanup failed")
  })

  it("binds getTask, listTasks, and spawn replay reads to tenant context without cross-tenant visibility", async () => {
    const roleProbe = await readerPool!.connect()
    try {
      await roleProbe.query(`SET ROLE "${mailboxRlsRole}"`)
      const role = await roleProbe.query<{ superuser: boolean; bypassesRls: boolean; ownsTable: boolean; rlsEnabled: boolean; rlsActive: boolean }>(
        `SELECT role.rolsuper AS "superuser", role.rolbypassrls AS "bypassesRls",
            pg_get_userbyid(relation.relowner) = current_user AS "ownsTable", relation.relrowsecurity AS "rlsEnabled",
            row_security_active(relation.oid) AS "rlsActive"
          FROM pg_roles role CROSS JOIN pg_class relation
          WHERE role.rolname = current_user AND relation.oid = 'agent_sessions'::regclass`,
      )
      expect(role.rows[0]).toEqual({ superuser: false, bypassesRls: false, ownsTable: false, rlsEnabled: true, rlsActive: true })
    } finally {
      roleProbe.release()
    }

    await expect(store.getTask({ userId: mailboxOwnerA.userId, sessionId: mailboxOwnerA.sessionId, taskId: mailboxOwnerA.taskId }))
      .resolves.toMatchObject({ id: mailboxOwnerA.taskId, userId: mailboxOwnerA.userId, sessionId: mailboxOwnerA.sessionId, turnId: mailboxOwnerA.turnId })
    await expect(store.getTask({ userId: mailboxOwnerB.userId, sessionId: mailboxOwnerA.sessionId, taskId: mailboxOwnerA.taskId })).resolves.toBeNull()
    await expect(store.listTasks({ userId: mailboxOwnerA.userId, sessionId: mailboxOwnerA.sessionId, includeTerminal: true }))
      .resolves.toMatchObject([{ id: mailboxOwnerA.taskId, sessionId: mailboxOwnerA.sessionId }])
    await expect(store.listTasks({ userId: mailboxOwnerB.userId, sessionId: mailboxOwnerA.sessionId, includeTerminal: true })).resolves.toEqual([])
    await expect(store.getSpawnReplay({ userId: mailboxOwnerA.userId, sessionId: mailboxOwnerA.sessionId, idempotencyKey: mailboxOwnerA.idempotencyKey }))
      .resolves.toMatchObject({ id: mailboxOwnerA.taskId, turnId: mailboxOwnerA.turnId })
    await expect(store.getSpawnReplay({ userId: mailboxOwnerB.userId, sessionId: mailboxOwnerA.sessionId, idempotencyKey: mailboxOwnerA.idempotencyKey })).resolves.toBeNull()
  })
})

import type pg from "pg"
import type { TurnEngineResult } from "../turns/turn-engine-types.js"
import type { TurnEngineCompletionGateResult } from "../turns/turn-execution-types.js"
import type { TurnLease } from "../turns/lease.js"
import type { PgSubagentPool, SubagentTaskRecord, SubagentTaskStatus } from "./types.js"
import { rootTaskStatusFromTurnResult } from "./root-task-status.js"
import { parseInteractiveDiscoveryShortlist, type InteractiveDiscoveryShortlistProjection } from "../interactive-discovery-contract.js"
import { parseRootTaskFinishMetadata, parseTerminalRootResult, type RootTaskTerminalReconciliation } from "./root-task-terminal-result.js"
import { cleanupFailedRootTaskGraph } from "./task-graph-pg-root-failure-cleanup.js"
import { checkTaskGraphTerminalVerification } from "../turns/turn-execution-completion-gate.js"
import { assertPlanningRootCanFinish } from "./pg-store-create.js"
import { updateRootObjectiveHistoryProjection } from "../context/objective-history-projection.js"
import type { SessionTerminalAdmission } from "../session-gate.js"
import { lockAndReadCurrentRootTaskTurnLease, lockOpenRootTaskSession, parseRootTaskDate, rootTaskTransaction } from "./root-task-store-current-turn-lease.js"
export type RootTaskReconciliation = RootTaskTerminalReconciliation
export type RootTaskFinishMetadata = Readonly<{ interactiveDiscoveryShortlist: InteractiveDiscoveryShortlistProjection }>
export type RootTaskStore = {
  ensure(input: { lease: TurnLease; goal: string; modelProfileSnapshot?: unknown; toolPolicySnapshot?: unknown; budgetSnapshot?: unknown; allowedActions?: readonly string[]; now?: Date }): Promise<SubagentTaskRecord>
  reconcileTerminal?(input: { lease: TurnLease; now?: Date }): Promise<RootTaskReconciliation | null>
  checkCompletion?(input: { lease: TurnLease; rootTaskId: string; now?: Date; taskGraphVerification?: boolean; /** Server-only result from the independent native verifier; never tool/model supplied. */ nativeVerificationPassed?: boolean; client?: pg.PoolClient; requireTaskGraph?: boolean; terminalAdmission?: SessionTerminalAdmission }): Promise<TurnEngineCompletionGateResult>
  finish(input: { lease: TurnLease; rootTaskId: string; result: TurnEngineResult; metadata?: RootTaskFinishMetadata; now?: Date }): Promise<void>
}
type Row = Record<string, unknown>
type EnsuredLease = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; ownerId: string; leaseVersion: number; leaseStartedAt: number; leaseExpiresAt: number; rootAttemptCount: number }>
const ensuredLeases = new WeakMap<object, EnsuredLease>()
function json(value: unknown, fallback: unknown, field = "snapshot"): string {
  const candidate = value ?? fallback
  if (containsSecret(candidate)) throw new Error(`${field}_contains_secret`)
  let encoded: string | undefined
  try { encoded = JSON.stringify(candidate) } catch { throw new Error(`${field}_invalid`) }
  if (!encoded) throw new Error(`${field}_invalid`)
  return encoded
}
function containsSecret(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsSecret)
  if (!value || typeof value !== "object") return false
  return Object.entries(value).some(([key, child]) => /api.?key|secret|password|(?:access|refresh).?token|authorization/i.test(key) || containsSecret(child))
}
function record(value: unknown): Record<string, unknown> {
  let parsed = value
  if (typeof parsed === "string") { try { parsed = JSON.parse(parsed) as unknown } catch { return {} } }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
}
function task(row: Row): SubagentTaskRecord {
  return {
    id: String(row.id), userId: String(row.userId), sessionId: String(row.sessionId), turnId: row.turnId ? String(row.turnId) : null,
    rootTaskId: String(row.rootTaskId ?? row.id), parentTaskId: row.parentTaskId ? String(row.parentTaskId) : null,
    path: String(row.path), depth: Number(row.depth), role: String(row.role), taskType: String(row.taskType), status: String(row.status) as SubagentTaskStatus,
    goal: String(row.goal), constraints: row.constraints, successCriteria: row.successCriteria, allowedActions: row.allowedActions,
    context: row.context, expectedOutputSchema: row.expectedOutputSchema, modelProfileSnapshot: row.modelProfileSnapshot, result: row.result ?? null, failureReason: row.failureReason ? String(row.failureReason) : null,
    attemptCount: Number(row.attemptCount), maxAttempts: Number(row.maxAttempts), leaseOwner: row.leaseOwner ? String(row.leaseOwner) : null,
    leaseExpiresAt: parseRootTaskDate(row.leaseExpiresAt), interruptRequestedAt: parseRootTaskDate(row.interruptRequestedAt), budgetSnapshot: row.budgetSnapshot, toolPolicySnapshot: row.toolPolicySnapshot,
  }
}
function bindEnsuredRootTaskLease(root: SubagentTaskRecord, claim: TurnLease, turn: Readonly<{ rootTaskId: string | null; leaseStartedAt: Date; leaseExpiresAt: Date }>): void {
  const taskExpiry = parseRootTaskDate(root.leaseExpiresAt), claimStart = parseRootTaskDate(claim.leaseStartedAt)
  if (!taskExpiry || !claimStart || claimStart.getTime() !== turn.leaseStartedAt.getTime() || !turn.rootTaskId || root.id !== turn.rootTaskId
    || root.rootTaskId !== root.id || root.userId !== claim.userId || root.sessionId !== claim.sessionId || root.turnId !== claim.turnId
    || root.parentTaskId !== null || root.depth !== 0 || root.role !== "orchestrator" || root.taskType !== "root"
    || root.status !== "running" || root.attemptCount !== 1 || root.maxAttempts !== 1 || root.leaseOwner !== claim.ownerId
    || taskExpiry.getTime() !== turn.leaseExpiresAt.getTime() || root.failureReason !== null || root.interruptRequestedAt !== null) {
    throw new Error("root_task_lease_snapshot_invalid")
  }
  ensuredLeases.set(root, { userId: claim.userId, sessionId: claim.sessionId, turnId: claim.turnId, rootTaskId: root.id,
    ownerId: claim.ownerId, leaseVersion: claim.leaseVersion, leaseStartedAt: claimStart.getTime(), leaseExpiresAt: turn.leaseExpiresAt.getTime(), rootAttemptCount: root.attemptCount })
}
export function readEnsuredRootTaskLease(root: SubagentTaskRecord, claim: TurnLease): TurnLease | null {
  const binding = ensuredLeases.get(root), taskExpiry = parseRootTaskDate(root.leaseExpiresAt)
  if (!binding || !taskExpiry || root.id !== binding.rootTaskId || root.rootTaskId !== binding.rootTaskId || root.userId !== binding.userId
    || root.sessionId !== binding.sessionId || root.turnId !== binding.turnId || root.parentTaskId !== null || root.depth !== 0
    || root.role !== "orchestrator" || root.taskType !== "root" || root.status !== "running" || root.attemptCount !== binding.rootAttemptCount
    || root.maxAttempts !== 1 || root.leaseOwner !== binding.ownerId || taskExpiry.getTime() !== binding.leaseExpiresAt
    || root.failureReason !== null || root.interruptRequestedAt !== null || claim.userId !== binding.userId
    || claim.sessionId !== binding.sessionId || claim.turnId !== binding.turnId || claim.ownerId !== binding.ownerId
    || claim.leaseVersion !== binding.leaseVersion || parseRootTaskDate(claim.leaseStartedAt)?.getTime() !== binding.leaseStartedAt) return null
  ensuredLeases.delete(root)
  return { ...claim, leaseStartedAt: new Date(binding.leaseStartedAt), leaseExpiresAt: new Date(binding.leaseExpiresAt) }
}
const SELECT_ROOT = `SELECT task.*, session."userId" AS "userId"
  FROM "sub_agent_tasks" task JOIN "agent_sessions" session ON session."id" = task."sessionId"
  WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3`
const TERMINAL_TASK_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled", "closed"])
function completionBlocker(rows: readonly Row[]): TurnEngineCompletionGateResult {
  const pending = rows.filter(row => !TERMINAL_TASK_STATUSES.has(String(row.status)))
  if (pending.length === 0) return { ok: true }
  const ids = pending.slice(0, 8).map(row => String(row.id).slice(0, 128))
  return { ok: false, blocker: "child_tasks_pending", feedback: `Pending child tasks: ${ids.join(", ")}`.slice(0, 512) }
}
export function createPgRootTaskStore(pool: PgSubagentPool): RootTaskStore {
  return {
    async ensure(input): Promise<SubagentTaskRecord> {
      const { lease } = input
      return rootTaskTransaction(pool, lease.userId, async (client) => {
        const now = input.now ?? new Date()
        await lockOpenRootTaskSession(client, lease)
        const turn = await lockAndReadCurrentRootTaskTurnLease({ client, lease, now })
        if (!turn) throw new Error("root_turn_not_owned")
        const currentTurnExpiry = turn.leaseExpiresAt
        const existingId = turn.rootTaskId
        if (existingId) {
          const existing = await client.query<Row>(`${SELECT_ROOT} FOR UPDATE`, [existingId, lease.sessionId, lease.turnId])
          if (!existing.rows[0]) throw new Error("root_task_missing")
          const rebound = await client.query(
            `UPDATE "sub_agent_tasks" SET "status" = 'running', "leaseOwner" = $1, "leaseExpiresAt" = $2,
               "failureReason" = NULL, "completedAt" = NULL, "updatedAt" = $3,
               "allowedActions" = $4::jsonb
             WHERE "id" = $5 AND "sessionId" = $6 AND "turnId" = $7 AND "rootTaskId" = $5
               AND "status" IN ('queued', 'retrying', 'waiting', 'waiting_for_user', 'running') AND $2::timestamptz > clock_timestamp()`,
            [lease.ownerId, currentTurnExpiry, now, json(input.allowedActions, [], "allowed_actions"), existingId, lease.sessionId, lease.turnId],
          )
          if (rebound.rowCount !== 1 && !await lockAndReadCurrentRootTaskTurnLease({ client, lease, now })) throw new Error("root_turn_not_owned")
          if (rebound.rowCount !== 1) throw new Error("root_task_terminal")
          const current = await client.query<Row>(SELECT_ROOT, [existingId, lease.sessionId, lease.turnId])
          if (!current.rows[0]) throw new Error("root_task_missing")
          if (!(await updateRootObjectiveHistoryProjection(client, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: existingId }))) throw new Error("root_objective_history_projection_failed")
          const root = task(current.rows[0])
          bindEnsuredRootTaskLease(root, lease, turn)
          return root
        }
        const id = `root-${lease.turnId}`
        await client.query(
          `INSERT INTO "sub_agent_tasks"
           ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
           "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "outputTokenReservationVersion",
            "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "startedAt", "updatedAt")
           VALUES ($1, $2, $3, $1, NULL, $4, 0, 'orchestrator', 'root', 'running', $5, '[]'::jsonb, '[]'::jsonb,
                   $6::jsonb, '{}'::jsonb, '{}'::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, 1, 1, 1, $10, $11, $12, $12)`,
          [id, lease.sessionId, lease.turnId, `/${id}`, input.goal, json(input.allowedActions, [], "allowed_actions"), json(input.modelProfileSnapshot, {}, "model_profile"), json(input.toolPolicySnapshot, {}, "tool_policy"), json(input.budgetSnapshot, {}, "budget"), lease.ownerId, currentTurnExpiry, now],
        )
        const linked = await client.query(
          `UPDATE "agent_turns" SET "rootTaskId" = $1
           WHERE "id" = $2 AND "sessionId" = $3 AND "userId" = $4 AND "leaseOwnerId" = $5 AND "leaseVersion" = $6
             AND "leaseStartedAt" = $7 AND "leaseExpiresAt" = $8 AND "status" = 'in_progress'`,
          [id, lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, turn.leaseStartedAt, turn.leaseExpiresAt],
        )
        if (linked.rowCount !== 1) throw new Error("root_turn_fenced")
        const created = await client.query<Row>(SELECT_ROOT, [id, lease.sessionId, lease.turnId])
        if (!created.rows[0]) throw new Error("root_task_missing")
        if (!(await updateRootObjectiveHistoryProjection(client, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: id }))) throw new Error("root_objective_history_projection_failed")
        const root = task(created.rows[0])
        bindEnsuredRootTaskLease(root, lease, { ...turn, rootTaskId: id })
        return root
      })
    },
    async checkCompletion(input): Promise<TurnEngineCompletionGateResult> {
      const now = input.now ?? new Date()
      const work = async (client: pg.PoolClient): Promise<TurnEngineCompletionGateResult> => {
        await client.query("SELECT set_config($1, $2, true)", ["app.user_id", input.lease.userId])
        await lockOpenRootTaskSession(client, input.lease)
        const turn = await client.query<Row>(
          `SELECT "id", "rootTaskId" FROM "agent_turns"
           WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "rootTaskId" = $6
             AND "leaseOwnerId" = $4 AND "leaseVersion" = $5 AND "leaseExpiresAt" > $7 AND "status" = 'in_progress'
           FOR UPDATE`,
          [input.lease.turnId, input.lease.sessionId, input.lease.userId, input.lease.ownerId, input.lease.leaseVersion, input.rootTaskId, now],
        )
        if (!turn.rows[0] || String(turn.rows[0].rootTaskId) !== input.rootTaskId) throw new Error("root_turn_fenced")
        const descendants = await client.query<Row>(
          `SELECT task."id", task."status", task."sessionId", task."turnId", task."rootTaskId", session."userId" AS "userId"
           FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
           WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3 AND task."id" <> $3
             AND (task."status" IS NULL OR task."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed'))
             AND session."userId" = $4 ORDER BY task."id" LIMIT 9`,
          [input.lease.sessionId, input.lease.turnId, input.rootTaskId, input.lease.userId],
        )
        for (const row of descendants.rows) if (String(row.sessionId) !== input.lease.sessionId || String(row.turnId) !== input.lease.turnId || String(row.rootTaskId) !== input.rootTaskId || String(row.userId) !== input.lease.userId) throw new Error("root_task_fenced")
        const children = completionBlocker(descendants.rows)
        if (input.taskGraphVerification && (children.ok || descendants.rows.every(row => row.status === "waiting"))) {
          const graph = await checkTaskGraphTerminalVerification(client, input.lease, input.rootTaskId, input.nativeVerificationPassed === true, input.requireTaskGraph === true, input.terminalAdmission)
          if (!graph.ok) return graph
          return children.ok ? graph : children
        }
        return children
      }
      return input.client ? work(input.client) : rootTaskTransaction(pool, input.lease.userId, work)
    },
    async finish(input): Promise<void> {
      const now = input.now ?? new Date()
      const next = rootTaskStatusFromTurnResult(input.result)
      const discoveryShortlist = parseRootTaskFinishMetadata(input.metadata, input.result.status)
      // A user wait transitions the Turn before this root settlement runs.
      // Keep every other result fenced to the active in-progress state.
      const waitState = input.result.status === "waiting_for_user"
      const result = JSON.stringify({ status: input.result.status, stepCount: input.result.stepCount, toolCallCount: input.result.toolCallCount, finalItemId: input.result.finalItemId ?? null, waitId: input.result.waitId ?? null,
        ...(discoveryShortlist ? { structuredResult: { interactiveDiscoveryShortlist: discoveryShortlist } } : {}) })
      await rootTaskTransaction(pool, input.lease.userId, async (client) => {
        await lockOpenRootTaskSession(client, input.lease)
        const ownedTurn = await client.query(
           `SELECT "id", "rootTaskId" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
             AND "leaseOwnerId" = $4 AND "leaseVersion" = $5 AND "rootTaskId" = $6 AND "leaseExpiresAt" > CURRENT_TIMESTAMP
             AND ${waitState ? `"status" IN ('in_progress', 'waiting_for_user')` : `"status" = 'in_progress'`} FOR UPDATE`,
           [input.lease.turnId, input.lease.sessionId, input.lease.userId, input.lease.ownerId, input.lease.leaseVersion, input.rootTaskId],
        )
        if (!ownedTurn.rows[0]) {
          const completedTurn = input.result.status === "completed" ? await client.query<Row>(`SELECT "id" FROM "agent_turns"
            WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "rootTaskId" = $5 AND "leaseVersion" = $4
              AND "status" = 'completed' AND "leaseOwnerId" IS NULL AND "leaseExpiresAt" IS NULL FOR UPDATE`,
          [input.lease.turnId, input.lease.sessionId, input.lease.userId, input.lease.leaseVersion, input.rootTaskId]) : { rows: [] }
          if (!completedTurn.rows[0]) throw new Error("root_turn_fenced")
          const settled = await client.query<Row>(`SELECT "status", "result", "failureReason" FROM "sub_agent_tasks"
            WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1 FOR UPDATE`, [input.rootTaskId, input.lease.sessionId, input.lease.turnId])
          const saved = record(settled.rows[0]?.result)
          const savedShortlist = discoveryShortlist
            ? parseInteractiveDiscoveryShortlist(record(saved.structuredResult).interactiveDiscoveryShortlist)
            : undefined
          if (settled.rows[0]?.status !== next || settled.rows[0]?.failureReason !== null || saved.status !== "completed"
            || Number(saved.stepCount) !== input.result.stepCount || Number(saved.toolCallCount) !== input.result.toolCallCount
            || (saved.finalItemId ?? null) !== (input.result.finalItemId ?? null) || (saved.waitId ?? null) !== null
            || (discoveryShortlist && JSON.stringify(savedShortlist) !== JSON.stringify(discoveryShortlist))) throw new Error("root_task_terminal_receipt_conflict")
          return
        }
        if (input.result.status === "completed") await assertPlanningRootCanFinish(client, input.lease, input.rootTaskId)
        const updated = await client.query(
          `UPDATE "sub_agent_tasks" SET "status" = $1, "result" = $2::jsonb,
           "failureReason" = $3, "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
             "completedAt" = CASE WHEN $1 IN ('completed', 'failed', 'interrupted') THEN $4::timestamp(3) ELSE NULL::timestamp(3) END,
             "updatedAt" = $4::timestamp(3)
           WHERE "id" = $5 AND "sessionId" = $6 AND "turnId" = $7 AND "rootTaskId" = $5
             AND "leaseOwner" = $8 AND "attemptCount" = 1 AND "status" = 'running'`,
          [next, result, input.result.errorCode ?? null, now, input.rootTaskId, input.lease.sessionId, input.lease.turnId, input.lease.ownerId],
        )
        if (updated.rowCount !== 1) throw new Error("root_task_fenced")
        if (input.result.status === "failed") await cleanupFailedRootTaskGraph(client, {
          id: input.rootTaskId, userId: input.lease.userId, sessionId: input.lease.sessionId,
          turnId: input.lease.turnId, rootTaskId: input.rootTaskId, parentTaskId: null, taskType: "root",
        }, { kind: "persisted-root-result-failed", lease: input.lease }, now)
      })
    },
    async reconcileTerminal(input): Promise<RootTaskReconciliation | null> {
      const now = input.now ?? new Date()
      return rootTaskTransaction(pool, input.lease.userId, async (client) => {
        const result = await client.query<Row>(
          `SELECT task."id", task."status", task."result", task."failureReason"
           FROM "sub_agent_tasks" AS task
           JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
           JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
           WHERE task."id" = task."rootTaskId" AND task."sessionId" = $1 AND task."turnId" = $2
             AND task."status" IN ('completed', 'failed', 'interrupted', 'waiting', 'waiting_for_user')
             AND session."userId" = $3 AND turn."userId" = $3
             AND turn."leaseOwnerId" = $4 AND turn."leaseVersion" = $5
             AND turn."leaseExpiresAt" > $6 AND turn."status" = 'in_progress'
           FOR UPDATE OF task`,
          [input.lease.sessionId, input.lease.turnId, input.lease.userId, input.lease.ownerId, input.lease.leaseVersion, now],
        )
        return result.rows[0] ? parseTerminalRootResult(result.rows[0]) : null
      })
    },
  }
}

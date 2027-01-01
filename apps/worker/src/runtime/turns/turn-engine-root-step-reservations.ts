import type pg from "pg"
import { AGENT_STREAM_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { TASK_GRAPH_ITEM_TYPE, parseTaskGraphSnapshot } from "../subagents/task-graph-snapshot.js"
import { parsePersistedTaskGraphNativeReceipt } from "../subagents/task-graph-native-command.js"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import { readRootContinuationLedger, type RootContinuationLedger } from "./turn-engine-root-continuation-ledger.js"
import { readRootChildReservations } from "./turn-engine-root-child-reservations.js"
import { CHILD_STEP_RESERVATION_LIMIT } from "./turn-engine-child-step-reservation-ledger.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import { pendingRootTaskGraphPlanBudget, type PendingRootTaskGraphPlanBudgetAuthority } from "./root-task-graph-pending-plan-budget.js"

type QueryClient = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Owner = Pick<ExecutionOwnerFence, "kind" | "userId" | "sessionId" | "turnId" | "taskId" | "rootTaskId"> & { attemptCount?: number }

export const ROOT_CHILD_STEP_BUDGET_ENABLED_ENV = "AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED"
const MAX_BIGINT = 9_223_372_036_854_775_807n

export type RootStepReservations = Readonly<{
  stepLimit: number; usedSteps: number; childFirstSteps: number; rootWaitableTargetRoots: number; currentChildFirstStep: boolean
  currentChildAttemptReservedSteps?: number; currentChildAttemptPolicy?: string; rootContinuations: number
  rootContinuationPhase: RootContinuationLedger["phase"]; rootContinuationWaitId?: string; rootContinuationStepId?: string
  rootTerminalResults?: RootAllTerminalResultProjection; rootRemaining: number
  continuationAnchor?: Readonly<{ kind: "task_graph" | "native_command"; receiptEventId: string; stepId: string; stepOrdinal: number; revision: number | null }>
}>

function record(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : null
}
function rootId(owner: Owner): string {
  if (!owner.userId || !owner.sessionId || !owner.turnId || !owner.taskId || !owner.rootTaskId
    || owner.kind === "turn" && owner.rootTaskId !== owner.taskId) invalidHistory()
  return owner.kind === "turn" ? owner.taskId : owner.rootTaskId
}
function invalidHistory(): never { throw new Error("root_step_budget_history_invalid") }
function count(value: unknown): number {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value)) return invalidHistory()
  const parsed = BigInt(value)
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) return invalidHistory()
  return Number(parsed)
}
function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null
}
function sequence(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return null
  const parsed = BigInt(value)
  return parsed <= MAX_BIGINT ? parsed : null
}
function enabled(): boolean { return process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] === "true" }
type ReservationReadStage = "isolation" | "root_budget" | "family_rows" | "used_steps" | "child_reservations" | "pending_plan" | "continuation_ledger"
function tracedReservationRead<T>(stage: ReservationReadStage, operation: () => T | Promise<T>): T | Promise<T> {
  const report = (phase: "entered" | "returned") => { if (process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS === "1") try { process.stderr.write(`ROOT_STEP_RESERVATION_PHASE ${stage} ${phase}\n`) } catch { /* Diagnostics cannot affect reservation behavior. */ } }
  if (process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS !== "1") return operation(); report("entered")
  return Promise.resolve(operation()).then(value => { report("returned"); return value })
}

export function rootChildSharedStepBudgetEnabled(): boolean { return enabled() }

function maxSteps(snapshotValue: unknown): number {
  const snapshot = record(snapshotValue)
  if (!snapshot) invalidHistory()
  if (Object.hasOwn(snapshot, "limits") && (!snapshot.limits || typeof snapshot.limits !== "object" || Array.isArray(snapshot.limits))) invalidHistory()
  const limits = Object.hasOwn(snapshot, "limits") ? record(snapshot.limits)! : snapshot
  if (!Object.hasOwn(limits, "maxSteps")) return 32
  const value = limits.maxSteps
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidHistory()
  return value
}

async function rootBudget(client: QueryClient, owner: Owner, rootTaskId: string): Promise<{ limit: number }> {
  const result = await client.query(`SELECT root."id", root."rootTaskId", root."parentTaskId", root."budgetSnapshot" AS "rootBudgetSnapshot",
      turn."rootTaskId" AS "turnRootTaskId", turn."budgetSnapshot" AS "turnBudgetSnapshot"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id"
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4`,
  [owner.turnId, owner.sessionId, owner.userId, rootTaskId])
  const root = record(result.rows[0])
  if (!root || root.id !== rootTaskId || root.rootTaskId !== rootTaskId || root.turnRootTaskId !== rootTaskId || root.parentTaskId != null) invalidHistory()
  // Legacy snapshots may omit maxSteps; both sides then use the same historical
  // default. A malformed present value or divergent Turn/Root cap is unsafe.
  const rootLimit = maxSteps(root.rootBudgetSnapshot), turnLimit = maxSteps(root.turnBudgetSnapshot)
  if (rootLimit !== turnLimit) invalidHistory()
  return { limit: rootLimit }
}

async function assertFamilyRows(client: QueryClient, owner: Owner, rootTaskId: string): Promise<void> {
  const steps = await client.query(`SELECT COUNT(*)::text AS "invalidRows"
      FROM "agent_steps" AS step
      JOIN "agent_sessions" AS session ON session."id" = step."sessionId" AND session."userId" = $4
      JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId" AND turn."userId" = $4
      LEFT JOIN "sub_agent_tasks" AS task ON task."id" = step."taskId" AND task."sessionId" = step."sessionId" AND task."turnId" = step."turnId"
      WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" IS NOT NULL
        AND (turn."rootTaskId" IS DISTINCT FROM $3 OR task."id" IS NULL OR task."rootTaskId" IS DISTINCT FROM $3)`,
  [owner.sessionId, owner.turnId, rootTaskId, owner.userId])
  const tasks = await client.query(`SELECT COUNT(*)::text AS "invalidRows"
      FROM "sub_agent_tasks" AS task
      JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $4
      JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId" AND turn."userId" = $4
      WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."id" <> $3 AND turn."rootTaskId" = $3
        AND task."rootTaskId" IS DISTINCT FROM $3`, [owner.sessionId, owner.turnId, rootTaskId, owner.userId])
  if (count(record(steps.rows[0])?.invalidRows) !== 0 || count(record(tasks.rows[0])?.invalidRows) !== 0) invalidHistory()
}

async function familyStepCount(client: QueryClient, owner: Owner, rootTaskId: string): Promise<number> {
  const result = await client.query(`SELECT COUNT(*)::text AS "usedSteps"
    FROM "agent_steps" AS step
    JOIN "agent_sessions" AS session ON session."id" = step."sessionId" AND session."userId" = $4
    JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
      AND turn."userId" = $4 AND turn."rootTaskId" = $3
    LEFT JOIN "sub_agent_tasks" AS task ON task."id" = step."taskId"
      AND task."sessionId" = step."sessionId" AND task."turnId" = step."turnId"
    WHERE step."sessionId" = $1 AND step."turnId" = $2
      AND (step."taskId" IS NULL OR task."rootTaskId" = $3)`, [owner.sessionId, owner.turnId, rootTaskId, owner.userId])
  return count(record(result.rows[0])?.usedSteps)
}

function validPlanEvent(event: Row, rootTaskId: string, sessionId: string, turnId: string, itemId: string): number {
  const payload = record(event.payload), item = payload && record(payload.item), receipt = payload && record(payload.receipt)
  const revision = positiveInt(payload?.revision), itemRevision = positiveInt(item?.revision)
  if (!payload || payload.kind !== "proposal" || typeof payload.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(payload.fingerprint)
    || !item || item.schemaVersion !== AGENT_STREAM_SCHEMA_VERSION || item.id !== itemId || item.sessionId !== sessionId
    || item.turnId !== turnId || item.taskId !== rootTaskId || item.type !== TASK_GRAPH_ITEM_TYPE || item.stepId !== event.causationId
    || itemRevision === null || itemRevision !== revision || !record(item.content) || !receipt || receipt.status !== "accepted"
    || receipt.revision !== revision || !Array.isArray(receipt.nodes) || !Array.isArray(receipt.readyTaskIds)
    || event.type !== (revision === 1 ? "item.started" : "item.delta")
    || event.itemId !== itemId || event.taskId !== rootTaskId || event.actor !== "orchestrator"
    || typeof event.causationId !== "string"
    || typeof event.idempotencyKey !== "string" || !event.idempotencyKey || sequence(event.sequence) === null) invalidHistory()
  try { parseTaskGraphSnapshot(item.content) } catch { invalidHistory() }
  return eventAnchorOrdinal(event, rootTaskId)
}

/** A root native spawn starts a wait-and-wake pair of Root continuations. */
function validNativeEvent(event: Row, rootTaskId: string, sessionId: string, turnId: string, itemId: string, currentItem: Row): number {
  const payload = record(event.payload), item = payload && record(payload.item), revision = positiveInt(currentItem.revision)
  if (!payload || !item || item.stepId !== event.causationId || typeof event.causationId !== "string"
    || event.actor !== "orchestrator" || sequence(event.sequence) === null || revision === null) invalidHistory()
  try {
    const current = parseTaskGraphSnapshot(currentItem.content)
    parsePersistedTaskGraphNativeReceipt(payload, {
      type: event.type, itemId: event.itemId, taskId: event.taskId, idempotencyKey: event.idempotencyKey,
    }, { id: itemId, revision }, current, { sessionId, turnId, rootTaskId, parentTaskId: rootTaskId })
  } catch { invalidHistory() }
  return eventAnchorOrdinal(event, rootTaskId)
}

function eventAnchorOrdinal(event: Row, rootTaskId: string): number {
  const anchorOrdinal = event.anchorOrdinal
  if (typeof anchorOrdinal !== "number" || !Number.isSafeInteger(anchorOrdinal) || anchorOrdinal < 0
    || event.anchorStepId !== event.causationId || event.anchorTaskId !== rootTaskId || event.anchorAttempt !== 1) invalidHistory()
  return anchorOrdinal
}

async function rootContinuations(client: QueryClient, owner: Owner, rootTaskId: string,
  children: Awaited<ReturnType<typeof readRootChildReservations>>, pendingPlan: boolean): Promise<RootContinuationLedger & {
    anchor?: NonNullable<RootStepReservations["continuationAnchor"]>
  }> {
  const itemId = taskGraphItemId(rootTaskId)
  const itemResult = await client.query(`SELECT item."id", item."taskId", item."type", item."revision", item."content"
    FROM "agent_items" AS item
    JOIN "agent_sessions" AS session ON session."id" = item."sessionId" AND session."userId" = $4
    JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId" AND turn."userId" = $4
    WHERE item."id" = $1 AND item."sessionId" = $2 AND item."turnId" = $3`,
  [itemId, owner.sessionId, owner.turnId, owner.userId])
  const item = record(itemResult.rows[0])
  if (item && (item.id !== itemId || item.taskId !== rootTaskId || item.type !== TASK_GRAPH_ITEM_TYPE
    || positiveInt(item.revision) === null)) invalidHistory()
  const events = await client.query(`SELECT event."id", event."sequence"::text AS "sequence", event."itemId", event."taskId",
      event."type", event."actor", event."causationId", event."idempotencyKey", event."payload",
      anchor."id" AS "anchorStepId", anchor."taskId" AS "anchorTaskId", anchor."attempt" AS "anchorAttempt",
      anchor."ordinal" AS "anchorOrdinal"
    FROM "agent_events" AS event
    JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $5
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId" AND turn."userId" = $5
    LEFT JOIN "agent_steps" AS anchor ON anchor."id" = event."causationId" AND anchor."sessionId" = event."sessionId"
      AND anchor."turnId" = event."turnId"
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."itemId" = $3 AND event."taskId" = $4
      AND event."type" IN ('item.started', 'item.delta') AND event."payload"->>'kind' IN ('proposal', 'native_command')
    ORDER BY event."sequence" DESC LIMIT 2`,
  [owner.sessionId, owner.turnId, itemId, rootTaskId, owner.userId])
  if (!events.rows[0]) {
    // An empty Root graph is compatible history. Descendant rows without a
    // validated Root receipt are legacy/unbound state, not an empty graph.
    if (pendingPlan) {
      if (item) return invalidHistory()
      return { remaining: 2, phase: "wait_and_wake" }
    }
    if ((item || children.totalRows > 0) && enabled()) return invalidHistory()
    return { remaining: 0, phase: "none" }
  }
  const event = record(events.rows[0])
  const previous = record(events.rows[1])
  if (!item || previous && String(previous.sequence) === String(event?.sequence)) invalidHistory()
  const eventPayload = record(event!.payload)!
  const isPlan = eventPayload.kind === "proposal"
  const anchorOrdinal = isPlan
    ? validPlanEvent(event!, rootTaskId, owner.sessionId, owner.turnId, itemId)
    : validNativeEvent(event!, rootTaskId, owner.sessionId, owner.turnId, itemId, item)
  const itemPayload = record(eventPayload.item)!
  if (positiveInt(item.revision) === null || positiveInt(item.revision)! < positiveInt(eventPayload.revision)! ) invalidHistory()
  try { parseTaskGraphSnapshot(item.content); parseTaskGraphSnapshot(itemPayload.content) } catch { invalidHistory() }
  const anchor = { kind: isPlan ? "task_graph" as const : "native_command" as const, receiptEventId: String(event!.id),
    stepId: String(event!.causationId), stepOrdinal: anchorOrdinal, revision: isPlan ? positiveInt(eventPayload.revision)! : null }
  // Root continuation credit follows durable Wait/candidate state. Ordinary
  // Root Steps are charged to U/slack and cannot silently spend this reserve.
  const ledger = await readRootContinuationLedger(client, { owner: { userId: owner.userId, sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId }, activeTaskRows: children.activeRows, totalTaskRows: children.totalRows, anchor })
  return {
    ...ledger, anchor,
  }
}

export async function readRootStepReservations(client: QueryClient, owner: Owner,
  pendingPlanAuthority?: PendingRootTaskGraphPlanBudgetAuthority): Promise<RootStepReservations> {
  const isolation = await tracedReservationRead("isolation", () => client.query(`SELECT current_setting('transaction_isolation') AS "isolation"`))
  if (record(isolation.rows[0])?.isolation !== "read committed") invalidHistory()
  const rootTaskId = rootId(owner)
  const budget = await tracedReservationRead("root_budget", () => rootBudget(client, owner, rootTaskId))
  await tracedReservationRead("family_rows", () => assertFamilyRows(client, owner, rootTaskId))
  const usedSteps = await tracedReservationRead("used_steps", () => familyStepCount(client, owner, rootTaskId))
  const children = await tracedReservationRead("child_reservations", () => readRootChildReservations(client, owner, rootTaskId, pendingPlanAuthority !== undefined))
  const pending = pendingPlanAuthority ? await tracedReservationRead("pending_plan", () => pendingRootTaskGraphPlanBudget(client, pendingPlanAuthority, {
    userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId,
  })) : undefined
  const continuations = await tracedReservationRead("continuation_ledger", () => rootContinuations(client, owner, rootTaskId, children, pending !== undefined))
  const childFirstSteps = pending?.childFirstSteps ?? children.count
  return { stepLimit: budget.limit, usedSteps, childFirstSteps,
    rootWaitableTargetRoots: pending?.waitableTargetRoots ?? children.waitableTargetRoots, currentChildFirstStep: children.current,
    ...(children.currentAttemptPolicy ? { currentChildAttemptReservedSteps: children.currentAttemptReservedSteps,
      currentChildAttemptPolicy: children.currentAttemptPolicy } : {}),
    rootContinuations: continuations.remaining, rootContinuationPhase: continuations.phase,
    ...(continuations.waitId ? { rootContinuationWaitId: continuations.waitId } : {}),
    ...(continuations.stepId ? { rootContinuationStepId: continuations.stepId } : {}),
    ...(continuations.terminalResults ? { rootTerminalResults: continuations.terminalResults } : {}),
    rootRemaining: Math.max(0, budget.limit - usedSteps - childFirstSteps),
    ...(continuations.anchor ? { continuationAnchor: continuations.anchor } : {}) }
}

/** Includes the complete new attempt and Root wait/wake credits in one locked Turn snapshot. */
export async function childRetryClaimHasCapacity(client: QueryClient,
  owner: Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>): Promise<boolean> {
  const budget = await readRootStepReservations(client, { ...owner, kind: "turn", taskId: owner.rootTaskId })
  return budget.usedSteps + budget.childFirstSteps + budget.rootContinuations + CHILD_STEP_RESERVATION_LIMIT <= budget.stepLimit
}

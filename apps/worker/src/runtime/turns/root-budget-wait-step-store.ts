import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { expireTaskGraphChild } from "../subagents/pg-store-task-graph-deadline-terminal.js"
import { readAndLockRootBudgetWaitTree, type RootBudgetWaitTaskRow } from "../subagents/root-budget-wait-consumer-tree.js"
import { parseRootBudgetWaitAnchor, parseRootBudgetWaitTargetTaskIds, TIMEOUT_MS, rootBudgetWaitCandidateStepId,
  rootBudgetWaitIdentity, type RootBudgetWaitAnchor } from "../subagents/root-budget-wait-protocol.js"
import { bindRootBudgetWaitConsumerLease, withRootBudgetWaitConsumerTransaction } from "../subagents/root-budget-wait-consumer.js"
import { validateRootBudgetWaitAnchor, type RootBudgetWaitPool, type RootBudgetWaitRow } from "../subagents/root-budget-wait-db.js"
import { enforceRootReservedStepAndUsageBudgets, enforceRootStepAndUsageBudgets } from "./turn-engine-root-budget.js"
import { readRootStepReservations, rootChildSharedStepBudgetEnabled } from "./turn-engine-root-step-reservations.js"
import { appendTurnEngineEventBatch } from "./turn-engine-event-batch.js"
import { assertRootBudgetWaitCause, readRootBudgetWaitStepStartedCause } from "./root-budget-wait-event-fence.js"
import { replayRequiredRootBudgetWakeCandidate } from "./root-budget-wait-candidate-replay.js"
import { readRootChildPendingBudgetWaitHandoff } from "./root-budget-wait-handoff-admission.js"
import type { TurnEngineStep } from "./turn-engine-types.js"
type Row = Record<string, unknown>
export type RootBudgetWaitLockedTurn = { turn: Row; now: Date }
type StepInput = Readonly<{ owner: TurnExecutionOwnerFence; stepId: string; ordinal: number; attempt: 1;
  inputThroughSequence: bigint; consumedInputIds: readonly string[]; modelProfileSnapshot: RepositoryJsonValue; now: Date; causationId: string | null }>
export type RootStepOrWaitResult = Readonly<{ kind: "started"; step: TurnEngineStep; remainingTurnSteps?: number }>
  | Readonly<{ kind: "waiting"; step: TurnEngineStep; waitId: string; stepStartedCausationId: string; stepStartedEventId: string }>
  | Readonly<{ kind: "wake_candidate_required" | "candidate_replay_required"; waitId: string }>
  | Readonly<{ kind: "terminal_recheck_required" }>
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "closed"])
const ACTIVE = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user"])
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const date = (value: unknown): Date | null => {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}
const text = (value: unknown): value is string => typeof value === "string" && ID.test(value)
const json = (value: unknown): string => JSON.stringify(value)
const sameJson = (a: unknown, b: unknown): boolean => json(a) === json(b)
function fail(code: string): never { throw new Error(code) }
function validateInput(input: StepInput): void {
  const { owner } = input
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || ![owner.userId, owner.sessionId, owner.turnId, owner.taskId, owner.ownerId].every(text)
    || !Number.isSafeInteger(owner.leaseVersion) || owner.leaseVersion < 1 || !(owner.leaseExpiresAt instanceof Date)
    || !Number.isFinite(owner.leaseExpiresAt.getTime())) fail("root_budget_wait_owner_invalid")
  if (!text(input.stepId) || !Number.isSafeInteger(input.ordinal) || input.ordinal < 0 || input.attempt !== 1
    || input.stepId !== `turn:${owner.turnId}:step:${input.ordinal}` && !input.stepId.startsWith(`turn:${owner.turnId}:step:${input.ordinal}:`)
    || input.causationId !== null && !text(input.causationId)
    || typeof input.inputThroughSequence !== "bigint" || input.inputThroughSequence < 0n
    || !Array.isArray(input.consumedInputIds) || input.consumedInputIds.length > 256
    || !input.consumedInputIds.every(text) || new Set(input.consumedInputIds).size !== input.consumedInputIds.length
    || !(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) fail("root_budget_wait_step_intent_invalid")
}
export async function lockRootBudgetWaitTurnScope(client: pg.PoolClient, owner: TurnExecutionOwnerFence): Promise<RootBudgetWaitLockedTurn> {
  const session = await client.query<Row>(`SELECT "id", "status" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`, [owner.sessionId, owner.userId])
  if (session.rows.length !== 1 || ["aborted", "archived"].includes(String(session.rows[0]?.status))) fail("root_budget_wait_session_fenced")
  const turn = await client.query<Row>(`SELECT "id", "userId", "sessionId", "rootTaskId", "status", "leaseOwnerId", "leaseVersion", "leaseStartedAt", "leaseExpiresAt"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "rootTaskId" = $4
      AND "status" = 'in_progress' AND "leaseOwnerId" = $5 AND "leaseVersion" = $6
      AND date_trunc('milliseconds', "leaseExpiresAt") = date_trunc('milliseconds', $7::timestamptz)
      AND "leaseExpiresAt" > clock_timestamp() FOR UPDATE`,
  [owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion, owner.leaseExpiresAt])
  const turnRow = turn.rows[0], expiresAt = date(turnRow?.leaseExpiresAt), startedAt = date(turnRow?.leaseStartedAt)
  if (turn.rows.length !== 1 || !turnRow || !expiresAt || !startedAt) fail("root_budget_wait_turn_fenced")
  await assertSessionWorkAdmission(client, owner)
  const root = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "role", "taskType", "status", "leaseOwner",
      "leaseExpiresAt", "attemptCount", "interruptRequestedAt", "completedAt", "closedAt", "failureReason", "nextAttemptAt"
    FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1
      AND "parentTaskId" IS NULL AND "role" = 'orchestrator' AND "taskType" = 'root' AND "status" = 'running'
      AND "leaseOwner" = $4 AND "attemptCount" = 1 AND "interruptRequestedAt" IS NULL AND "completedAt" IS NULL
      AND "closedAt" IS NULL AND "failureReason" IS NULL AND "nextAttemptAt" IS NULL
      AND date_trunc('milliseconds', "leaseExpiresAt") = date_trunc('milliseconds', $5::timestamptz)
      AND "leaseExpiresAt" > clock_timestamp() FOR UPDATE`,
  [owner.rootTaskId, owner.sessionId, owner.turnId, owner.ownerId, expiresAt])
  if (root.rows.length !== 1) fail("root_budget_wait_root_fenced")
  const clock = await client.query<{ now: unknown }>(`SELECT clock_timestamp() AS "now"`), now = date(clock.rows[0]?.now)
  if (!now || expiresAt <= now) fail("root_budget_wait_lease_expired")
  return { turn: turnRow, now }
}
function step(row: Row): TurnEngineStep {
  const id = row.id, ordinal = Number(row.ordinal)
  if (!text(id) || !Number.isSafeInteger(ordinal) || ordinal < 0) fail("root_budget_wait_step_corrupt")
  return { id, ordinal }
}
function waitableTargets(rows: readonly RootBudgetWaitTaskRow[]): { ids: string[]; targetRows: RootBudgetWaitTaskRow[] } {
  const byDirect = new Map<string, RootBudgetWaitTaskRow[]>()
  for (const row of rows) byDirect.set(row.directTaskId, [...(byDirect.get(row.directTaskId) ?? []), row])
  const direct = rows.filter(row => Number(row.depth) === 1).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const targetRows = direct.filter(row => (byDirect.get(row.id) ?? []).some(task => !TERMINAL.has(task.status)))
  return { ids: targetRows.map(row => row.id), targetRows }
}
async function existingWait(pool: RootBudgetWaitPool, client: pg.PoolClient, owner: TurnExecutionOwnerFence): Promise<Exclude<RootStepOrWaitResult, { kind: "started" }> | null> {
  const rows = await client.query<Row>(`SELECT wait.*, step."id" AS "waitStepId", step."taskId" AS "waitStepTaskId", step."attempt" AS "waitStepAttempt",
      step."ordinal" AS "waitStepOrdinal", step."status" AS "waitStepStatus"
    FROM "agent_root_budget_waits" AS wait JOIN "agent_steps" AS step ON step."id" = wait."stepId"
      AND step."sessionId" = wait."sessionId" AND step."turnId" = wait."turnId"
    WHERE wait."userId" = $1 AND wait."sessionId" = $2 AND wait."turnId" = $3 AND wait."rootTaskId" = $4
      AND wait."consumedAt" IS NULL AND wait."status" IN ('waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict')
    ORDER BY wait."createdAt", wait."id" FOR UPDATE OF wait, step`, [owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId])
  if (rows.rows.length > 1) fail("root_budget_wait_outstanding_ambiguous")
  const row = rows.rows[0]
  if (!row) return null
  if (row.status === "interrupted" || row.status === "closed") fail("root_budget_wait_stopped")
  if (!["waiting", "ready", "timed_out", "scope_conflict"].includes(String(row.status))) fail("root_budget_wait_outstanding_invalid")
  const targets = parseRootBudgetWaitTargetTaskIds(row.targetTaskIds), anchor = parseRootBudgetWaitAnchor({ kind: row.anchorKind,
    receiptEventId: row.anchorReceiptEventId, stepId: row.anchorStepId, stepOrdinal: Number(row.anchorStepOrdinal),
    revision: row.anchorRevision == null ? null : Number(row.anchorRevision) })
  const wait = row as RootBudgetWaitRow
  if (row.protocolVersion !== 1 || row.waitStepId !== row.stepId || row.waitStepTaskId !== owner.rootTaskId || Number(row.waitStepAttempt) !== 1
    || row.waitStepStatus !== "waiting_for_dependency" || Number(row.waitStepOrdinal) < 0 || !targets || !anchor
    || !await validateRootBudgetWaitAnchor(client, wait) || !rootBudgetWaitCandidateStepId(String(row.id))) fail("root_budget_wait_outstanding_invalid")
  const persistedCause = await readRootBudgetWaitStepStartedCause(client, owner, { stepId: String(row.stepId), ordinal: Number(row.waitStepOrdinal) })
  if (!persistedCause) fail("root_budget_wait_step_started_missing")
  const { eventId: stepStartedEventId, causationId: stepStartedCausationId } = persistedCause
  await appendTurnEngineEventBatch(pool, [{ owner, id: `turn:${owner.turnId}:event:step-started:${row.stepId}`, itemId: null,
    type: "step.started", correlationId: String(row.stepId), causationId: stepStartedCausationId,
    idempotencyKey: `turn:${owner.turnId}:event:step-started:${row.stepId}`,
    payload: { stepId: String(row.stepId), ordinal: Number(row.waitStepOrdinal), taskId: owner.rootTaskId } }], client)
  return row.status === "waiting" ? { kind: "waiting", step: { id: String(row.stepId), ordinal: Number(row.waitStepOrdinal) }, waitId: String(row.id), stepStartedCausationId, stepStartedEventId }
    : { kind: "wake_candidate_required", waitId: String(row.id) }
}
async function taskDeadlines(client: pg.PoolClient, owner: TurnExecutionOwnerFence, rows: readonly RootBudgetWaitTaskRow[], targetIds: readonly string[]): Promise<Map<string, Date | null>> {
  const ids = [...new Set(rows.filter(row => targetIds.includes(row.directTaskId)).map(row => row.id))]
  if (ids.length === 0) return new Map()
  const result = await client.query<Row>(`SELECT "id", "absoluteDeadlineAt" FROM "sub_agent_tasks"
    WHERE "id" = ANY($1::text[]) AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 ORDER BY "id" FOR SHARE`,
  [ids, owner.sessionId, owner.turnId, owner.rootTaskId])
  if (result.rows.length !== ids.length) fail("root_budget_wait_deadline_scope_invalid")
  const deadlines = new Map<string, Date | null>()
  for (const row of result.rows) {
    const parsed = row.absoluteDeadlineAt == null ? null : date(row.absoluteDeadlineAt)
    if (row.absoluteDeadlineAt != null && !parsed) fail("root_budget_wait_deadline_invalid")
    deadlines.set(String(row.id), parsed)
  }
  if (deadlines.size !== ids.length) fail("root_budget_wait_deadline_invalid")
  return deadlines
}
async function settleExpiredTargets(client: pg.PoolClient, owner: TurnExecutionOwnerFence, now: Date,
  rows: readonly RootBudgetWaitTaskRow[], deadlines: ReadonlyMap<string, Date | null>): Promise<boolean> {
  const directIds = new Set(rows.filter(row => Number(row.depth) === 1).map(row => row.id))
  const activeExpired = rows.filter(row => ACTIVE.has(row.status) && deadlines.get(row.id)?.getTime() !== undefined
    && deadlines.get(row.id)!.getTime()! <= now.getTime())
  if (activeExpired.length === 0) return false
  const directExpired = activeExpired.filter(row => directIds.has(row.id))
  for (const target of directExpired) {
    const saved = await expireTaskGraphChild(client, { id: target.id, userId: owner.userId, sessionId: owner.sessionId,
      turnId: owner.turnId, rootTaskId: owner.rootTaskId })
    if (!saved || saved.id !== target.id || saved.status !== "failed") fail("root_budget_wait_target_deadline_unresolved")
  }
  if (activeExpired.some(row => !directIds.has(row.id))) fail("root_budget_wait_target_deadline_unresolved")
  return true
}
async function readTargetScope(client: pg.PoolClient, owner: TurnExecutionOwnerFence, lease: { userId: string; sessionId: string; turnId: string; ownerId: string; leaseVersion: number; leaseStartedAt: Date; leaseExpiresAt: Date }, now: Date) {
  let rows = await readAndLockRootBudgetWaitTree(client, lease, owner.rootTaskId), targets = waitableTargets(rows)
  if (targets.ids.length > 64) fail("root_budget_wait_target_limit")
  if (targets.ids.length) {
    const deadlines = await taskDeadlines(client, owner, rows, targets.ids)
    if (await settleExpiredTargets(client, owner, now, rows, deadlines)) {
      rows = await readAndLockRootBudgetWaitTree(client, lease, owner.rootTaskId)
      targets = waitableTargets(rows)
      if (targets.ids.length > 64) fail("root_budget_wait_target_limit")
      if (targets.ids.length) {
        const refreshed = await taskDeadlines(client, owner, rows, targets.ids)
        const expired = rows.some(row => targets.ids.includes(row.directTaskId) && ACTIVE.has(row.status) && refreshed.get(row.id)?.getTime() !== undefined
          && refreshed.get(row.id)!.getTime()! <= now.getTime())
        if (expired) fail("root_budget_wait_target_deadline_unresolved")
      }
    }
  }
  return { rows, targets }
}
export async function startRootStepOrWait(pool: RootBudgetWaitPool, input: StepInput): Promise<RootStepOrWaitResult> {
  validateInput(input)
  const { owner } = input
  return withRootBudgetWaitConsumerTransaction({ pool, userId: owner.userId, work: async ({ transaction, client }) => {
    const locked = await bindRootBudgetWaitConsumerLease({ transaction, owner, rootTaskId: owner.rootTaskId, now: input.now })
    const outstanding = await existingWait(pool, client, owner)
    if (outstanding) return outstanding
    if (rootChildSharedStepBudgetEnabled()) {
      const reservations = await readRootStepReservations(client, owner)
      const replay = await replayRequiredRootBudgetWakeCandidate(client, owner, locked, reservations)
      if (replay) return replay
    }
    const prior = await client.query<Row>(`SELECT "id", "ordinal", "taskId", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"
      FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 FOR UPDATE`, [input.stepId, owner.sessionId, owner.turnId])
    if (prior.rows[0]) {
      const row = prior.rows[0]
      if (row.taskId !== owner.rootTaskId || Number(row.attempt) !== 1 || Number(row.ordinal) !== input.ordinal
        || String(row.inputThroughSequence) !== input.inputThroughSequence.toString() || !sameJson(row.consumedInputIds, input.consumedInputIds)
        || !sameJson(row.modelProfileSnapshot, input.modelProfileSnapshot) || row.status !== "streaming") fail("root_budget_wait_step_replay_conflict")
      return { kind: "started", step: step(row) }
    }
    const max = await client.query<{ ordinal: number | string }>(`SELECT COALESCE(MAX("ordinal"), -1) + 1 AS "ordinal" FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2`,
      [owner.sessionId, owner.turnId])
    if (Number(max.rows[0]?.ordinal) !== input.ordinal) fail("root_budget_wait_step_ordinal_conflict")
    const pendingHandoff = rootChildSharedStepBudgetEnabled() && await readRootChildPendingBudgetWaitHandoff(client, owner, input.ordinal)
    let remainingTurnSteps: number | undefined
    let waitId: string | null = null, anchor: RootBudgetWaitAnchor | null = null, targets: string[] = [], deadlines = new Map<string, Date | null>()
    if (rootChildSharedStepBudgetEnabled()) {
      const reservation = await readRootStepReservations(client, owner)
      const unreservedSlack = reservation.rootRemaining - reservation.rootContinuations
      if (unreservedSlack < 0) fail("root_budget_wait_continuation_missing")
      if (pendingHandoff && unreservedSlack > 0) fail("root_budget_wait_child_pending")
      const scoped = await readTargetScope(client, owner, locked.lease, locked.now)
      targets = scoped.targets.ids
      if (pendingHandoff && targets.length === 0) return { kind: "terminal_recheck_required" }
      if (targets.length === 0 && unreservedSlack === 0) fail("root_budget_wait_all_terminal_evidence_unavailable")
      if (targets.length && unreservedSlack === 0) {
        anchor = reservation.continuationAnchor ?? null
        if (!anchor) fail("root_budget_wait_anchor_missing")
        if (reservation.rootContinuations !== 2) fail("root_budget_wait_continuation_missing")
        deadlines = await taskDeadlines(client, owner, scoped.rows, targets)
        waitId = rootBudgetWaitIdentity(owner.rootTaskId, input.stepId, anchor!.receiptEventId)
      }
    }
    remainingTurnSteps = waitId ? await enforceRootReservedStepAndUsageBudgets(client, owner, { kind: "wait" }) : await enforceRootStepAndUsageBudgets(client, owner)
    if (waitId && anchor) {
      if (!input.causationId) fail("root_budget_wait_cause_missing")
      await assertRootBudgetWaitCause(client, owner, input.causationId)
      const deadlineCandidates = [...deadlines.values()].filter((value): value is Date => value instanceof Date)
      const deadlineAt = new Date(Math.min(locked.now.getTime() + TIMEOUT_MS, ...deadlineCandidates.map(value => value.getTime())))
      if (deadlineAt.getTime() <= locked.now.getTime()) fail("root_budget_wait_target_deadline_unresolved")
      const insertedStep = await client.query<Row>(`INSERT INTO "agent_steps"
        ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "startedAt")
        VALUES ($1, $2, $3, $4, $5, 1, 'waiting_for_dependency', $6, $7::jsonb, $8::jsonb, $9) RETURNING "id", "ordinal"`,
      [input.stepId, owner.sessionId, owner.turnId, owner.rootTaskId, input.ordinal, input.inputThroughSequence.toString(), json(input.consumedInputIds), json(input.modelProfileSnapshot), locked.now])
      if (insertedStep.rows.length !== 1) fail("root_budget_wait_step_insert_conflict")
      const targetsParsed = parseRootBudgetWaitTargetTaskIds(targets)
      if (!targetsParsed || targetsParsed.length !== targets.length) fail("root_budget_wait_manifest_invalid")
      const idempotencyKey = waitId
      const wait = await client.query(`INSERT INTO "agent_root_budget_waits"
        ("id", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "idempotencyKey", "protocolVersion", "anchorKind",
         "anchorReceiptEventId", "anchorStepId", "anchorStepOrdinal", "anchorRevision", "targetTaskIds", "matchedTaskIds", "status", "errorCode",
         "deadlineAt", "createdAt", "updatedAt", "suspendedAt", "resolvedAt", "consumedAt")
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, '[]'::jsonb, 'waiting', NULL, $15, $16, $16, NULL, NULL, NULL)`,
      [waitId, owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, input.stepId, idempotencyKey, 1, anchor.kind,
        anchor.receiptEventId, anchor.stepId, anchor.stepOrdinal, anchor.revision, json(targetsParsed), deadlineAt, locked.now])
      if (wait.rowCount !== 1) fail("root_budget_wait_insert_conflict")
      const startedEvents = await appendTurnEngineEventBatch(pool, [{ owner, id: `turn:${owner.turnId}:event:step-started:${input.stepId}`, itemId: null,
        type: "step.started", correlationId: input.stepId, causationId: input.causationId,
        idempotencyKey: `turn:${owner.turnId}:event:step-started:${input.stepId}`,
        payload: { stepId: input.stepId, ordinal: input.ordinal, taskId: owner.rootTaskId } }], client)
      const startedEventId = startedEvents[0]?.id
      if (!text(startedEventId)) fail("root_budget_wait_step_started_missing")
      return { kind: "waiting", step: step(insertedStep.rows[0]!), waitId, stepStartedCausationId: input.causationId, stepStartedEventId: startedEventId }
    }
    const inserted = await client.query<Row>(`INSERT INTO "agent_steps"
      ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "startedAt")
      VALUES ($1, $2, $3, $4, $5, 1, 'streaming', $6, $7::jsonb, $8::jsonb, $9) RETURNING "id", "ordinal"`,
    [input.stepId, owner.sessionId, owner.turnId, owner.rootTaskId, input.ordinal, input.inputThroughSequence.toString(), json(input.consumedInputIds), json(input.modelProfileSnapshot), locked.now])
    if (inserted.rows.length !== 1) fail("root_budget_wait_step_insert_conflict")
    return { kind: "started", step: step(inserted.rows[0]!), ...(remainingTurnSteps === undefined ? {} : { remainingTurnSteps }) }
  } })
}

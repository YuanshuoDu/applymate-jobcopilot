import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import type { TurnLease } from "../turns/lease.js"
import { persistTurnDispatchInTransaction } from "../turns/recovery-scanner.js"
import { assertLatestRootBudgetWait, failRootBudgetWait, hasExactRootBudgetWaitBinding, lockRootBudgetWaitScope, outcomeFromRootBudgetWaitRow,
  rootBudgetWaitDate, rootBudgetWaitObject, rootBudgetWaitWorkAdmitted, validateRootBudgetWaitAnchor, withRootBudgetWaitTransaction,
  rootBudgetWaitText, writeRootBudgetWaitEvent, type RootBudgetWaitPool, type RootBudgetWaitRow, type RootBudgetWaitDbRow } from "./root-budget-wait-db.js"
import { parseRootBudgetWaitMatchedTaskIds, parseRootBudgetWaitTargetTaskIds } from "./root-budget-wait-protocol.js"
import type { RootBudgetWaitOutcome } from "./root-budget-wait-protocol.js"

type Queryable = Pick<pg.PoolClient, "query">

/** Commits the real Wait Step lifecycle event once, tied to its exact persisted start receipt. */
export async function completeRootBudgetWaitStep(client: Queryable, wait: RootBudgetWaitRow,
  status: "waiting_for_dependency" | "interrupted" | "closed", now: Date): Promise<void> {
  const key = `turn:${wait.turnId}:event:step-started:${wait.stepId}`, completedKey = `turn:${wait.turnId}:event:step-completed:${wait.stepId}`
  const step = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "taskId", "attempt", "ordinal", "status", "errorCode", "completedAt"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 FOR UPDATE`, [wait.stepId, wait.sessionId, wait.turnId])).rows[0]
  const ordinal = Number(step?.ordinal), errorCode = status === "closed" ? "root_budget_wait_closed" : "root_budget_wait_interrupted"
  if (!step || step.id !== wait.stepId || step.taskId !== wait.rootTaskId || Number(step.attempt) !== 1 || !Number.isSafeInteger(ordinal) || ordinal < 0
    || !["waiting_for_dependency", "interrupted", "completed"].includes(String(step.status))) failRootBudgetWait()
  const starts = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "turnId", "itemId", "taskId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "idempotencyKey" = $2 FOR UPDATE`, [wait.sessionId, key])).rows
  const start = starts[0], startPayload = rootBudgetWaitObject(start?.payload)
  let startCause: string | null = null
  if (start?.causationId != null) {
    if (!rootBudgetWaitText(start.causationId)) failRootBudgetWait()
    startCause = start.causationId
  }
  if (starts.length !== 1 || !start || start.id !== key || start.turnId !== wait.turnId || start.itemId != null || start.taskId !== wait.rootTaskId
    || !Object.hasOwn(start, "causationId") || start.type !== "step.started" || start.actor !== "orchestrator" || start.correlationId !== wait.stepId
    || start.idempotencyKey !== key || !isDeepStrictEqual(startPayload, { stepId: wait.stepId, ordinal, taskId: wait.rootTaskId })) failRootBudgetWait()
  await writeRootBudgetWaitEvent(client, { userId: wait.userId, sessionId: wait.sessionId, turnId: wait.turnId, itemId: null, taskId: wait.rootTaskId,
    type: "step.started", actor: "orchestrator", correlationId: wait.stepId, causationId: startCause, idempotencyKey: key, topic: "agent.events",
    payload: { stepId: wait.stepId, ordinal, taskId: wait.rootTaskId } })
  const existing = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "turnId", "itemId", "taskId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "idempotencyKey" = $2 FOR UPDATE`, [wait.sessionId, completedKey])).rows
  if (existing.length > 1) failRootBudgetWait()
  const parkPayload = { stepId: wait.stepId, status: "waiting_for_dependency", toolCallCount: 0, taskId: wait.rootTaskId }
  const terminalPayload = { stepId: wait.stepId, status: "interrupted", errorCode, toolCallCount: 0, taskId: wait.rootTaskId }
  const priorPayload = rootBudgetWaitObject(existing[0]?.payload)
  const keepPark = !!existing[0] && isDeepStrictEqual(priorPayload, parkPayload)
  const eventStatus = status === "waiting_for_dependency" || keepPark ? "waiting_for_dependency" : "interrupted"
  const payload = eventStatus === "waiting_for_dependency" ? parkPayload : terminalPayload
  const prior = existing[0]
  if (prior && (prior.turnId !== wait.turnId || prior.itemId != null || prior.taskId !== wait.rootTaskId || prior.type !== "step.completed"
    || prior.actor !== "orchestrator" || prior.correlationId !== wait.stepId || prior.causationId !== start.id || prior.idempotencyKey !== completedKey
    || !isDeepStrictEqual(priorPayload, payload))) failRootBudgetWait()
  if (status === "waiting_for_dependency" && (step.status !== "waiting_for_dependency"
    && !(step.status === "completed" && await hasExactRootBudgetWaitBinding(client, wait)))) failRootBudgetWait()
  if (status !== "waiting_for_dependency") {
    if (step.status === "waiting_for_dependency") {
      const saved = await client.query(`UPDATE "agent_steps" SET "status" = 'interrupted', "errorCode" = $1, "completedAt" = $2
        WHERE "id" = $3 AND "sessionId" = $4 AND "turnId" = $5 AND "taskId" = $6 AND "attempt" = 1 AND "status" = 'waiting_for_dependency'`,
      [errorCode, now, wait.stepId, wait.sessionId, wait.turnId, wait.rootTaskId])
      if (saved.rowCount !== 1) failRootBudgetWait()
    } else if (step.status !== "interrupted" || step.errorCode !== errorCode || !rootBudgetWaitDate(step.completedAt)) failRootBudgetWait()
  }
  await writeRootBudgetWaitEvent(client, { userId: wait.userId, sessionId: wait.sessionId, turnId: wait.turnId, itemId: null, taskId: wait.rootTaskId,
    type: "step.completed", actor: "orchestrator", correlationId: wait.stepId, causationId: start.id, idempotencyKey: completedKey,
    topic: "agent.events", payload })
}

async function rootWaitResumeGeneration(client: Queryable, wait: RootBudgetWaitRow, outcome: RootBudgetWaitOutcome): Promise<boolean> {
  const key = `root-budget-wait:${wait.id}:resumed`, turnId = wait.turnId
  const rows = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "turnId", "itemId", "taskId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "idempotencyKey" = $2 FOR UPDATE`, [wait.sessionId, key])).rows
  if (rows.length > 1) failRootBudgetWait()
  if (!rows[0]) {
    const orphan = (await client.query<RootBudgetWaitDbRow>(`SELECT "payload" FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR UPDATE`,
      [`turn-dispatch:${turnId}`])).rows[0]
    if (rootBudgetWaitObject(orphan?.payload)?.ownerId === `root-budget-wait:${wait.id}`) failRootBudgetWait()
    return false
  }
  const event = rows[0], payload = rootBudgetWaitObject(event.payload)
  if (event.turnId !== turnId || event.itemId != null || event.taskId != null || event.type !== "turn.resumed" || event.actor !== "system"
    || event.correlationId !== turnId || event.causationId !== wait.id || event.idempotencyKey !== key || !payload
    || !isDeepStrictEqual(payload, { waitId: wait.id, turnId, status: outcome.status, errorCode: outcome.errorCode, matchedTaskIds: outcome.matchedTaskIds })) failRootBudgetWait()
  await writeRootBudgetWaitEvent(client, { userId: wait.userId, sessionId: wait.sessionId, turnId, itemId: null, taskId: null, type: "turn.resumed", actor: "system",
    correlationId: turnId, causationId: wait.id, idempotencyKey: key, topic: "agent.session.event", payload })
  const dispatchKey = `turn-dispatch:${turnId}`
  const dispatch = (await client.query<RootBudgetWaitDbRow>(`SELECT "topic", "aggregateId", "idempotencyKey", "payload", "attemptCount"
    FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR UPDATE`, [dispatchKey])).rows[0]
  const dispatchPayload = rootBudgetWaitObject(dispatch?.payload)
  if (!dispatch || dispatch.topic !== "agent.turn.dispatch" || dispatch.aggregateId !== wait.sessionId || dispatch.idempotencyKey !== dispatchKey
    || !dispatchPayload || !isDeepStrictEqual(dispatchPayload, { turnId, sessionId: wait.sessionId, ownerId: `root-budget-wait:${wait.id}` })
    || !Number.isSafeInteger(Number(dispatch.attemptCount)) || Number(dispatch.attemptCount) < 1) failRootBudgetWait()
  return true
}

export function planRootBudgetWaitDispatchGeneration(input: { turnStatus: string; leaseCleared: boolean; existingGeneration: boolean; workAdmitted: boolean }):
  "new_generation" | "reuse_generation" | "already_queued" | "pause_fenced" | "invalid" {
  if (["queued", "in_progress"].includes(input.turnStatus)) return input.existingGeneration ? "already_queued" : "invalid"
  if (input.turnStatus !== "waiting_for_dependency" || !input.leaseCleared) return "invalid"
  if (!input.workAdmitted) return "pause_fenced"
  return input.existingGeneration ? "reuse_generation" : "new_generation"
}

/** Requeues only an exact suspended Wait from a caller-owned Session→Turn→Root→Wait transaction. */
export async function resumeRootBudgetWaitTurn(client: Queryable, input: { wait: RootBudgetWaitRow; turn: RootBudgetWaitDbRow; root: RootBudgetWaitDbRow; outcome: RootBudgetWaitOutcome; now: Date }): Promise<"queued" | "already_queued" | "already_consumed" | "pause_fenced"> {
  const { wait, turn, root, outcome, now } = input, turnId = wait.turnId, sessionId = wait.sessionId, ownerId = `root-budget-wait:${wait.id}`
  if (!Number.isFinite(now.getTime()) || !rootBudgetWaitDate(wait.suspendedAt) || wait.status !== outcome.status
    || !["ready", "timed_out", "scope_conflict"].includes(outcome.status) || outcomeFromRootBudgetWaitRow(wait).status !== outcome.status
    || turn.id !== turnId || turn.sessionId !== sessionId || turn.userId !== wait.userId || turn.rootTaskId !== wait.rootTaskId
    || root.id !== wait.rootTaskId || root.sessionId !== sessionId || root.turnId !== turnId || root.rootTaskId !== wait.rootTaskId
    || root.parentTaskId != null || root.role !== "orchestrator" || root.taskType !== "root" || Number(root.attemptCount) !== 1
    || root.status !== "waiting" || root.leaseOwner != null || root.leaseExpiresAt != null || root.interruptRequestedAt != null || root.closedAt != null) failRootBudgetWait()
  if (await hasExactRootBudgetWaitBinding(client, wait)) return "already_consumed"
  await assertLatestRootBudgetWait(client, wait)
  if (!await validateRootBudgetWaitAnchor(client, wait)) failRootBudgetWait()
  const alreadyWritten = await rootWaitResumeGeneration(client, wait, outcome)
  const workAdmitted = await rootBudgetWaitWorkAdmitted(client, { userId: wait.userId, sessionId, turnId })
  const action = planRootBudgetWaitDispatchGeneration({ turnStatus: String(turn.status),
    leaseCleared: turn.leaseOwnerId == null && turn.leaseExpiresAt == null && turn.leaseStartedAt == null,
    existingGeneration: alreadyWritten, workAdmitted })
  if (action === "already_queued") return "already_queued"
  if (action === "pause_fenced") return "pause_fenced"
  if (action === "invalid") failRootBudgetWait()
  const updated = await client.query(`UPDATE "agent_turns" SET "status" = 'queued', "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL,
    "leaseStartedAt" = NULL, "revision" = "revision" + 1, "completedAt" = NULL, "updatedAt" = $1
    WHERE "id" = $2 AND "sessionId" = $3 AND "userId" = $4 AND "status" = 'waiting_for_dependency'
      AND "leaseOwnerId" IS NULL AND "leaseExpiresAt" IS NULL AND "leaseStartedAt" IS NULL`, [now, turnId, sessionId, wait.userId])
  if (updated.rowCount !== 1) failRootBudgetWait()
  if (action === "new_generation") await writeRootBudgetWaitEvent(client, { userId: wait.userId, sessionId, turnId, itemId: null, taskId: null,
    type: "turn.resumed", actor: "system", correlationId: turnId, causationId: wait.id,
    idempotencyKey: `root-budget-wait:${wait.id}:resumed`, topic: "agent.session.event",
    payload: { waitId: wait.id, turnId, status: outcome.status, errorCode: outcome.errorCode, matchedTaskIds: outcome.matchedTaskIds } })
  await persistTurnDispatchInTransaction(client as pg.PoolClient, { turnId, sessionId, ownerId }, action === "new_generation", true)
  return "queued"
}

export type RootBudgetWaitHandoffResult = Readonly<{ waitId: string; status: "suspended" | "queued" | "already_queued" | "already_consumed" | "pause_fenced" | "stopped" | "closed" }>
type HandoffAction = RootBudgetWaitHandoffResult["status"] | "suspend" | "wake" | "invalid"

export function planRootBudgetWaitHandoff(input: { sessionStatus: string; turnStatus: string; rootStatus: string; waitStatus: string;
  suspended: boolean; turnLeaseCleared: boolean; activeLease: boolean; rootLeaseCleared: boolean; rootInterrupted: boolean; rootClosed: boolean; workAdmitted: boolean }): HandoffAction {
  if (["aborted", "archived"].includes(input.sessionStatus) || input.rootClosed || ["completed", "failed", "cancelled", "closed"].includes(input.turnStatus)
    || ["completed", "failed", "cancelled", "closed"].includes(input.rootStatus) || input.waitStatus === "closed") return "closed"
  if (input.rootInterrupted || input.turnStatus === "interrupted" || input.rootStatus === "interrupted" || input.waitStatus === "interrupted") return "stopped"
  if (input.rootStatus !== "waiting" || !input.rootLeaseCleared) return "invalid"
  if (input.waitStatus === "waiting") {
    if (input.suspended && input.turnStatus === "waiting_for_dependency" && input.turnLeaseCleared) return "suspended"
    return input.activeLease ? "suspend" : "invalid"
  }
  if (!["ready", "timed_out", "scope_conflict"].includes(input.waitStatus)) return "invalid"
  if (input.suspended && input.turnStatus === "queued" && input.turnLeaseCleared) return "already_queued"
  if (!input.workAdmitted && (input.activeLease || input.turnStatus === "waiting_for_dependency" && input.turnLeaseCleared)) return "pause_fenced"
  if (input.suspended && input.turnStatus === "waiting_for_dependency" && input.turnLeaseCleared || input.activeLease) return "wake"
  return "invalid"
}

/** Commits suspension or one requeue under the exact Session → Turn → Root → Wait lock order. */
export function createRootBudgetWaitHandoff(pool: RootBudgetWaitPool):
  (input: { lease: TurnLease; waitId: string; now: Date }) => Promise<RootBudgetWaitHandoffResult> {
  return input => withRootBudgetWaitTransaction(pool, input.lease.userId, async client => {
    if (!Number.isFinite(input.now.getTime())) failRootBudgetWait("wait_invalid")
    const { session, turn, root, wait } = await lockRootBudgetWaitScope(client, {
      userId: input.lease.userId, sessionId: input.lease.sessionId, waitId: input.waitId,
    })
    if (turn.id !== input.lease.turnId || wait.turnId !== input.lease.turnId || wait.userId !== input.lease.userId || wait.sessionId !== input.lease.sessionId) failRootBudgetWait()
    const suspended = rootBudgetWaitDate(wait.suspendedAt) !== null
    const activeLease = turn.status === "in_progress" && turn.leaseOwnerId === input.lease.ownerId && Number(turn.leaseVersion) === input.lease.leaseVersion
      && rootBudgetWaitDate(turn.leaseStartedAt)?.getTime() === input.lease.leaseStartedAt.getTime()
      && rootBudgetWaitDate(turn.leaseExpiresAt)?.getTime() === input.lease.leaseExpiresAt.getTime() && input.lease.leaseExpiresAt.getTime() > input.now.getTime()
    const turnLeaseCleared = turn.leaseOwnerId == null && turn.leaseExpiresAt == null && turn.leaseStartedAt == null
    const rootLeaseCleared = root.leaseOwner == null && root.leaseExpiresAt == null
    const workAdmitted = await rootBudgetWaitWorkAdmitted(client, { userId: input.lease.userId, sessionId: input.lease.sessionId, turnId: input.lease.turnId })
    const action = planRootBudgetWaitHandoff({ sessionStatus: String(session.status), turnStatus: String(turn.status), rootStatus: String(root.status),
      waitStatus: wait.status, suspended, turnLeaseCleared, activeLease, rootLeaseCleared,
      rootInterrupted: root.interruptRequestedAt != null, rootClosed: root.closedAt != null, workAdmitted })
    if (action === "stopped" || action === "closed") {
      if (!await hasExactRootBudgetWaitBinding(client, wait)) {
        await completeRootBudgetWaitStep(client, wait, action === "stopped" ? "interrupted" : "closed", input.now)
      }
      return { waitId: wait.id, status: action }
    }
    const targets = parseRootBudgetWaitTargetTaskIds(wait.targetTaskIds), matched = targets && parseRootBudgetWaitMatchedTaskIds(wait.matchedTaskIds, targets)
    if (!targets || !matched) failRootBudgetWait()
    const outcome = wait.status === "waiting" ? null : outcomeFromRootBudgetWaitRow(wait)
    if (wait.status === "waiting" && (wait.result != null || wait.resolvedAt != null || wait.errorCode != null)) failRootBudgetWait()
    if (outcome && await hasExactRootBudgetWaitBinding(client, wait)) {
      await completeRootBudgetWaitStep(client, wait, "waiting_for_dependency", input.now)
      return { waitId: wait.id, status: "already_consumed" }
    }
    if (!await validateRootBudgetWaitAnchor(client, wait) || root.status !== "waiting" || !rootLeaseCleared) failRootBudgetWait()
    if (action === "invalid") failRootBudgetWait()
    if (action === "suspended") {
      await completeRootBudgetWaitStep(client, wait, "waiting_for_dependency", input.now)
      return { waitId: wait.id, status: action }
    }
    if (action === "already_queued") {
      if (!outcome) failRootBudgetWait()
      await completeRootBudgetWaitStep(client, wait, "waiting_for_dependency", input.now)
      const replay = await resumeRootBudgetWaitTurn(client, { wait, turn, root, outcome, now: input.now })
      return { waitId: wait.id, status: replay }
    }
    if (!suspended) {
      const saved = await client.query(`UPDATE "agent_root_budget_waits" SET "suspendedAt" = $1, "updatedAt" = $1
        WHERE "id" = $2 AND "userId" = $3 AND "sessionId" = $4 AND "turnId" = $5 AND "rootTaskId" = $6 AND "suspendedAt" IS NULL`,
      [input.now, wait.id, wait.userId, wait.sessionId, wait.turnId, wait.rootTaskId])
      if (saved.rowCount !== 1) failRootBudgetWait()
    }
    const suspendedWait: RootBudgetWaitRow = { ...wait, suspendedAt: wait.suspendedAt ?? input.now }
    if (action === "pause_fenced") {
      if (!outcome) failRootBudgetWait()
      if (activeLease) {
        const released = await client.query(`UPDATE "agent_turns" SET "status" = 'waiting_for_dependency', "leaseOwnerId" = NULL,
          "leaseExpiresAt" = NULL, "leaseStartedAt" = NULL, "revision" = "revision" + 1, "completedAt" = NULL, "updatedAt" = $1
          WHERE "id" = $2 AND "sessionId" = $3 AND "userId" = $4 AND "status" = 'in_progress' AND "leaseOwnerId" = $5
            AND "leaseVersion" = $6 AND "leaseStartedAt" = $7 AND "leaseExpiresAt" = $8 AND "leaseExpiresAt" > clock_timestamp()`,
        [input.now, wait.turnId, wait.sessionId, wait.userId, input.lease.ownerId, input.lease.leaseVersion, input.lease.leaseStartedAt, input.lease.leaseExpiresAt])
        if (released.rowCount !== 1) failRootBudgetWait()
      } else if (turn.status !== "waiting_for_dependency" || !turnLeaseCleared) failRootBudgetWait()
      await completeRootBudgetWaitStep(client, wait, "waiting_for_dependency", input.now)
      return { waitId: wait.id, status: "pause_fenced" }
    }
    if (action === "suspend") {
      const saved = await client.query(`UPDATE "agent_turns" SET "status" = 'waiting_for_dependency', "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL,
        "leaseStartedAt" = NULL, "revision" = "revision" + 1, "completedAt" = NULL, "updatedAt" = $1
        WHERE "id" = $2 AND "sessionId" = $3 AND "userId" = $4 AND "status" = 'in_progress' AND "leaseOwnerId" = $5 AND "leaseVersion" = $6
          AND "leaseStartedAt" = $7 AND "leaseExpiresAt" = $8 AND "leaseExpiresAt" > clock_timestamp()`,
      [input.now, wait.turnId, wait.sessionId, wait.userId, input.lease.ownerId, input.lease.leaseVersion, input.lease.leaseStartedAt, input.lease.leaseExpiresAt])
      if (saved.rowCount !== 1) failRootBudgetWait()
      await completeRootBudgetWaitStep(client, wait, "waiting_for_dependency", input.now)
      return { waitId: wait.id, status: "suspended" }
    }
    if (!outcome || action !== "wake") failRootBudgetWait()
    let parkedTurn = turn
    if (activeLease) {
      const released = await client.query(`UPDATE "agent_turns" SET "status" = 'waiting_for_dependency', "leaseOwnerId" = NULL,
        "leaseExpiresAt" = NULL, "leaseStartedAt" = NULL, "revision" = "revision" + 1, "completedAt" = NULL, "updatedAt" = $1
        WHERE "id" = $2 AND "sessionId" = $3 AND "userId" = $4 AND "status" = 'in_progress' AND "leaseOwnerId" = $5
          AND "leaseVersion" = $6 AND "leaseStartedAt" = $7 AND "leaseExpiresAt" = $8 AND "leaseExpiresAt" > clock_timestamp()`,
      [input.now, wait.turnId, wait.sessionId, wait.userId, input.lease.ownerId, input.lease.leaseVersion, input.lease.leaseStartedAt, input.lease.leaseExpiresAt])
      if (released.rowCount !== 1) failRootBudgetWait()
      parkedTurn = { ...turn, status: "waiting_for_dependency", leaseOwnerId: null, leaseExpiresAt: null, leaseStartedAt: null }
    }
    await completeRootBudgetWaitStep(client, suspendedWait, "waiting_for_dependency", input.now)
    const resumed = await resumeRootBudgetWaitTurn(client, { wait: suspendedWait, turn: parkedTurn, root, outcome, now: input.now })
    return { waitId: wait.id, status: resumed }
  })
}

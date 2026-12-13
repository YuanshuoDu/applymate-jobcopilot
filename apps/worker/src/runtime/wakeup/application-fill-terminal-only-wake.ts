import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import { APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, parseReviewedApplicationFillBrowserStartEvent,
  type ApplicationFillTerminalOnlyReceipt } from "@jobcopilot/shared"
import { readSettledApprovedFillDependencyPark } from "../../queue/settled-approved-fill-dependency-park.js"
import { appendWakeupResumeEvent, TerminalWakeupError } from "../wait-settlement.js"
import type { LeasePool } from "../turns/lease.js"
import { persistWakeupTurnDispatchInTransaction } from "../turns/recovery-scanner.js"
import { hasNoApplicationFillSubmissionWork, readOriginalApplicationFillDispatch,
  stageApplicationFillTerminalOnlyReceipt } from "./application-fill-terminal-only-receipt.js"
import { stageApplicationFillTerminalOnlyRecovery } from "./application-fill-terminal-only-recovery.js"
import type { SettledFillWakeHint } from "./settled-fill-hold.js"
import { markWakeupPublished, readLockedReviewedSubmitWake } from "./settled-fill-wake-transaction.js"
import { AGENT_TURN_WAKEUP_TOPIC, exactWakeKeys, isExactWakeEnvelope, parseWakeup, readWakeObject, sameWakeup, validWakeId,
  type AgentTurnWakeupPayload, type ApplicationFillTerminalOnlyScope,
  type ApplicationFillTerminalOnlyWake, type WakeRow, type WakeupResult } from "./types.js"

type Preparation = { readonly pool: LeasePool; scope?: ApplicationFillTerminalOnlyScope }
const preparations = new WeakMap<ApplicationFillTerminalOnlyWake, Preparation>()
const scopeIds = ["userId", "sessionId", "fillTurnId", "rootTaskId", "applicationTaskId", "jobId", "approvalId", "fillerTaskId"] as const

function preparation(pool: LeasePool, capability: ApplicationFillTerminalOnlyWake): Preparation {
  const saved = preparations.get(capability)
  if (!saved || saved.pool !== pool) throw new Error("application_fill_terminal_only_capability_unavailable")
  return saved
}

/** The guarded Worker nominates one original Fill before the user approves it. */
export function prepareApplicationFillTerminalOnlyWake(pool: LeasePool, userId: string):
  Readonly<{ capability: ApplicationFillTerminalOnlyWake; nominate(candidate: unknown): boolean }> {
  if (!validWakeId(userId)) throw unavailable()
  const capability = Object.freeze({}) as ApplicationFillTerminalOnlyWake
  const saved: Preparation = { pool }
  preparations.set(capability, saved)
  return { capability, nominate(candidate: unknown): boolean {
    const row = readWakeObject(candidate)
    if (saved.scope || !row || !exactWakeKeys(row, [...scopeIds, "fillerAttemptCount", "priorLeaseVersion"])
      || row.userId !== userId || !scopeIds.every(key => validWakeId(row[key]))
      || row.approvalId !== `application-fill:${row.applicationTaskId}:${row.fillTurnId}`
      || !Number.isSafeInteger(row.fillerAttemptCount) || Number(row.fillerAttemptCount) < 1
      || !Number.isSafeInteger(row.priorLeaseVersion) || Number(row.priorLeaseVersion) < 1
      || Number(row.priorLeaseVersion) >= 2_147_483_647) return false
    saved.scope = Object.freeze({ ...row }) as ApplicationFillTerminalOnlyScope
    return true
  } }
}

export function readApplicationFillTerminalOnlyWakeScope(pool: LeasePool, capability: ApplicationFillTerminalOnlyWake) {
  return preparation(pool, capability).scope
}

export function selectApplicationFillTerminalOnlyWake(
  pool: LeasePool, capability: ApplicationFillTerminalOnlyWake | undefined, row: SettledFillWakeHint,
): ApplicationFillTerminalOnlyScope | undefined {
  if (!capability) return undefined
  const { scope } = preparation(pool, capability)
  return scope && row.aggregateId === scope.sessionId && readWakeObject(row.payload)?.turnId === scope.fillTurnId
    ? scope : undefined
}

/** Runs before the generic outbox lock, on the same client through the wake acknowledgement. */
export async function runApplicationFillTerminalOnlyWake(client: pg.PoolClient, pool: LeasePool,
  capability: ApplicationFillTerminalOnlyWake, hint: SettledFillWakeHint,
): Promise<"published" | "skipped"> {
  const { scope } = preparation(pool, capability)
  const payload = parseWakeup(hint.payload)
  if (!scope || !payload || hint.aggregateId !== scope.sessionId || payload.sessionId !== scope.sessionId
    || payload.turnId !== scope.fillTurnId || payload.waitId !== scope.approvalId || payload.status !== "approved"
    || payload.waitKind !== "approval" || payload.itemId !== `agent-wait:approval:${scope.approvalId}`
    || payload.toolCallId !== `application-submit:${scope.applicationTaskId}` || !validWakeId(hint.id)
    || !isExactWakeEnvelope(hint.payload, payload)) throw unavailable()
  const { disposition, identity, root, filler, app, sourceTurnId, wakeEvent } = await readLockedReviewedSubmitWake(client, payload, scope.userId)
  if (disposition !== "settled_fill_approval_held" || root.id !== scope.rootTaskId || filler.id !== scope.fillerTaskId
    || filler.attemptCount !== scope.fillerAttemptCount || identity.applicationTaskId !== scope.applicationTaskId
    || identity.approvalId !== scope.approvalId || identity.jobId !== scope.jobId
    || app.status !== "waiting_for_authorization" || app.checkpoint !== "form_filled" || app.workerTaskId !== null
    || !await originalFillMatches(client, scope, root.status, sourceTurnId)
    || !await hasNoApplicationFillSubmissionWork(client, scope) || !wakeEvent || !validWakeId(wakeEvent.causationId)) throw unavailable()

  const wake = await client.query<SettledFillWakeHint>(`SELECT "id","aggregateId","payload","publishedAt" FROM "agent_outbox"
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 FOR UPDATE`,
  [hint.id, AGENT_TURN_WAKEUP_TOPIC, scope.sessionId, `agent-event:${payload.eventId}`])
  const current = wake.rows[0]
  if (!current || wake.rows.length !== 1 || current.publishedAt !== null) return "skipped"
  const currentPayload = parseWakeup(current.payload)
  const { id: eventId, ...wakeFields } = wakeEvent
  if (current.id !== hint.id || current.aggregateId !== scope.sessionId || !currentPayload || !sameWakeup(currentPayload, payload)
    || !isExactWakeEnvelope(current.payload, payload) || !isDeepStrictEqual(current.payload, { eventId, ...wakeFields })) throw unavailable()
  if ((await resumeWaitingTurn(client, payload, scope.userId)).status !== "resumed") throw unavailable()
  const dispatch = await readOriginalApplicationFillDispatch(client, payload)
  const receipt: ApplicationFillTerminalOnlyReceipt | undefined = dispatch && {
    ...scope, schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, constraintHash: identity.constraintHash,
    approvedTurnRevision: payload.nextTurnRevision, decisionEventId: wakeEvent.causationId, wakeEventId: payload.eventId,
    wakeOutboxId: current.id, dispatchId: dispatch.id, dispatchGeneration: dispatch.attemptCount,
  }
  if (!dispatch || !receipt || !await stageApplicationFillTerminalOnlyReceipt(client, receipt)
    || !await stageApplicationFillTerminalOnlyRecovery(client, receipt)) throw unavailable()
  await markWakeupPublished(client, current, hint, true, scope.userId, null)
  return "published"
}

async function originalFillMatches(client: pg.PoolClient, scope: ApplicationFillTerminalOnlyScope, status: unknown,
  sourceTurnId: string): Promise<boolean> {
  const { userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, approvalId, jobId } = scope
  const roots = await client.query<WakeRow>(`SELECT root."result" FROM "sub_agent_tasks" AS root
    JOIN "agent_turns" AS turn ON turn."rootTaskId"=root."id" AND turn."sessionId"=root."sessionId" AND turn."id"=root."turnId"
    WHERE root."id"=$1 AND root."sessionId"=$2 AND root."turnId"=$3 AND turn."userId"=$4 AND turn."leaseVersion"=$5 LIMIT 2`,
  [rootTaskId, sessionId, fillTurnId, userId, scope.priorLeaseVersion])
  if (roots.rows.length !== 1) return false
  const result = roots.rows[0]?.result
  if (status === "waiting") {
    const dependency = await readSettledApprovedFillDependencyPark(client, scope, result)
    if (!dependency || dependency.fillerTaskId !== scope.fillerTaskId || dependency.fillerAttemptCount !== scope.fillerAttemptCount) return false
  } else if (status !== "waiting_for_user" || !matchesApprovalResult(result, approvalId)) return false
  const browser = await client.query<WakeRow>(`SELECT "actor","data" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"='reviewed_application_fill_browser_started' AND "data"->>'fillTurnId'=$2 LIMIT 2`,
  [applicationTaskId, fillTurnId])
  const event = browser.rows[0]
  const binding = browser.rows.length === 1 && event?.actor === "worker" ? parseReviewedApplicationFillBrowserStartEvent(event.data) : null
  return !!binding && binding.userId === userId && binding.sessionId === sessionId && binding.fillTurnId === fillTurnId
    && binding.applicationTaskId === applicationTaskId && binding.jobId === jobId && binding.fillerTaskId === scope.fillerTaskId
    && binding.attemptCount === scope.fillerAttemptCount && binding.proof.sourceTurnId === sourceTurnId
}

function matchesApprovalResult(value: unknown, approvalId: string): boolean {
  if (value === null) return true
  const result = readWakeObject(value)
  return !!result && exactWakeKeys(result, ["status", "waitId", "finalItemId", "stepCount", "toolCallCount"])
    && result.status === "waiting_for_approval" && result.waitId === approvalId && result.finalItemId === null
    && Number.isSafeInteger(result.stepCount) && Number(result.stepCount) >= 0
    && Number.isSafeInteger(result.toolCallCount) && Number(result.toolCallCount) >= 0
}

function unavailable(): Error { return new Error("application_fill_terminal_only_wake_unavailable") }

/** The ordinary and private wake lanes use the same canonical resume and dispatch writes. */
export async function resumeWaitingTurn(client: pg.PoolClient, payload: AgentTurnWakeupPayload, userId: string): Promise<WakeupResult> {
  const updated = await client.query(
    `UPDATE "agent_turns" AS turn
     SET "status" = 'queued', "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL,
         "leaseStartedAt" = NULL, "revision" = "revision" + 1,
         "completedAt" = NULL, "updatedAt" = CURRENT_TIMESTAMP
     WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3
       AND turn."status" IN ('waiting_for_approval', 'waiting_for_user') AND turn."revision" = $4
       AND EXISTS (
         SELECT 1 FROM "agent_sessions" AS session
         WHERE session."id" = turn."sessionId" AND session."userId" = turn."userId"
           AND session."status" NOT IN ('aborted', 'archived')
       )`,
    [payload.turnId, payload.sessionId, userId, payload.nextTurnRevision],
  )
  if (updated.rowCount !== 1) return { status: "already_resumed", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  await client.query(
    `UPDATE "agent_executions"
     SET "status" = 'queued', "error" = NULL, "completedAt" = NULL
     WHERE "userId" = $1 AND "sessionId" = $2 AND "status" = 'waiting_for_user'`,
    [userId, payload.sessionId],
  )
  await appendWakeupResumeEvent(client, payload, userId)
  if (!await persistWakeupTurnDispatchInTransaction(client, payload.turnId, payload.sessionId, payload.eventId)) throw new TerminalWakeupError("outbox_scope_mismatch", "Turn dispatch lineage does not match wakeup scope")
  return { status: "resumed", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
}

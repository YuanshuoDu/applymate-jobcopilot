import { createHash } from "node:crypto"
import type pg from "pg"
import { parseReviewedApplicationFillBrowserStartEvent } from "@jobcopilot/shared"
import { readSettledApprovedFillDependencyPark } from "../../queue/settled-approved-fill-dependency-park.js"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"
import { appendWakeupResumeEvent, TerminalWakeupError } from "../wait-settlement.js"
import type { LeasePool } from "../turns/lease.js"
import { persistWakeupTurnDispatchInTransaction } from "../turns/recovery-scanner.js"
import { payloadJson, TURN_DISPATCH_TOPIC, turnDispatchKey } from "../turns/recovery-scanner-common.js"
import type { SettledFillWakeHint } from "./settled-fill-hold.js"
import { markWakeupPublished, readLockedReviewedSubmitWake } from "./settled-fill-wake-transaction.js"
import { AGENT_TURN_WAKEUP_TOPIC, exactWakeKeys, isExactWakeEnvelope, parseWakeup, readWakeObject, sameWakeup, validWakeId,
  type AgentTurnWakeupPayload, type ApplicationFillTerminalOnlyDispatch, type ApplicationFillTerminalOnlyScope,
  type ApplicationFillTerminalOnlyWake, type WakeRow, type WakeupResult } from "./types.js"

type Preparation = { readonly pool: LeasePool; scope?: ApplicationFillTerminalOnlyScope; dispatch?: ApplicationFillTerminalOnlyDispatch }
const preparations = new WeakMap<ApplicationFillTerminalOnlyWake, Preparation>()
const scopeIds = ["userId", "sessionId", "fillTurnId", "rootTaskId", "applicationTaskId", "jobId", "approvalId", "fillerTaskId"] as const
const ENQUEUE_HANDOFF_TOPIC = "application.submit.enqueue-handoff.v1"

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

export function readApplicationFillTerminalOnlyWake(pool: LeasePool, capability: ApplicationFillTerminalOnlyWake) {
  const { scope, dispatch } = preparation(pool, capability)
  return { scope, dispatch }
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
  const saved = preparation(pool, capability), scope = saved.scope
  const payload = parseWakeup(hint.payload)
  if (!scope || !payload || hint.aggregateId !== scope.sessionId || payload.sessionId !== scope.sessionId
    || payload.turnId !== scope.fillTurnId || payload.waitId !== scope.approvalId || payload.status !== "approved"
    || payload.waitKind !== "approval" || payload.itemId !== `agent-wait:approval:${scope.approvalId}`
    || payload.toolCallId !== `application-submit:${scope.applicationTaskId}` || !validWakeId(hint.id)
    || !isExactWakeEnvelope(hint.payload, payload)) throw unavailable()
  const { disposition, identity, root, filler, app, sourceTurnId } = await readLockedReviewedSubmitWake(client, payload, scope.userId)
  if (disposition !== "settled_fill_approval_held" || root.id !== scope.rootTaskId || filler.id !== scope.fillerTaskId
    || filler.attemptCount !== scope.fillerAttemptCount || identity.applicationTaskId !== scope.applicationTaskId
    || identity.approvalId !== scope.approvalId || identity.jobId !== scope.jobId
    || app.status !== "waiting_for_authorization" || app.checkpoint !== "form_filled" || app.workerTaskId !== null
    || !await originalFillMatches(client, scope, root.status, sourceTurnId)
    || !await hasNoSubmissionWork(client, scope)) throw unavailable()

  if (saved.dispatch && (saved.dispatch.outboxId !== hint.id || saved.dispatch.constraintHash !== identity.constraintHash
    || !sameWakeup(saved.dispatch.payload, payload))) throw unavailable()
  const wake = await client.query<SettledFillWakeHint>(`SELECT "id","aggregateId","payload","publishedAt" FROM "agent_outbox"
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 FOR UPDATE`,
  [hint.id, AGENT_TURN_WAKEUP_TOPIC, scope.sessionId, `agent-event:${payload.eventId}`])
  const current = wake.rows[0]
  if (!current || wake.rows.length !== 1 || current.publishedAt !== null) return "skipped"
  const currentPayload = parseWakeup(current.payload)
  if (current.id !== hint.id || current.aggregateId !== scope.sessionId || !currentPayload || !sameWakeup(currentPayload, payload)
    || !isExactWakeEnvelope(current.payload, payload)) throw unavailable()
  if ((await resumeWaitingTurn(client, payload, scope.userId)).status !== "resumed") throw unavailable()
  const generation = await readDispatchGeneration(client, payload)
  if (saved.dispatch && saved.dispatch.generation !== generation) throw unavailable()
  await markWakeupPublished(client, current, hint, true, scope.userId, null)
  // Dispatch may become visible before the commit reply. The claim still rechecks the durable ACK.
  saved.dispatch = Object.freeze({ scope, payload: Object.freeze(payload), outboxId: hint.id, constraintHash: identity.constraintHash, generation })
  return "published"
}

async function readDispatchGeneration(client: pg.PoolClient, payload: AgentTurnWakeupPayload): Promise<number> {
  const { sessionId, turnId, eventId } = payload
  const result = await client.query<{ attemptCount: number }>(`SELECT "attemptCount" FROM "agent_outbox"
    WHERE "topic"=$1 AND "aggregateId"=$2 AND "idempotencyKey"=$3 AND "payload"=$4::jsonb
      AND "publishedAt" IS NULL AND "lastError" IS NULL LIMIT 2`,
  [TURN_DISPATCH_TOPIC, sessionId, turnDispatchKey(turnId), payloadJson({ sessionId, turnId, ownerId: `wakeup:${eventId}` })])
  const attempt = result.rows[0]?.attemptCount
  if (result.rows.length !== 1 || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0) throw unavailable()
  return attempt
}

/** Rechecks the committed wake and absence of an attempt under the claim's existing source fence. */
export async function matchesApplicationFillTerminalOnlyClaim(client: pg.PoolClient, dispatch: ApplicationFillTerminalOnlyDispatch,
  proof: CanonicalApprovedApplicationSubmitResumeProof,
): Promise<boolean> {
  const { scope, payload } = dispatch
  if (proof.state !== "form_filled" || proof.userId !== scope.userId || proof.sessionId !== scope.sessionId
    || proof.turnId !== scope.fillTurnId || proof.rootTaskId !== scope.rootTaskId || proof.applicationTaskId !== scope.applicationTaskId
    || proof.jobId !== scope.jobId || proof.approvalId !== scope.approvalId || proof.fillerTaskId !== scope.fillerTaskId
    || proof.fillerAttemptCount !== scope.fillerAttemptCount || proof.approvalScopeHash !== dispatch.constraintHash
    || proof.waitItemId !== payload.itemId || proof.approvalRevision + 2 !== payload.nextTurnRevision
    || proof.turnRevision !== payload.nextTurnRevision + 2 || proof.turnLeaseVersion !== scope.priorLeaseVersion + 1) return false
  const wake = await client.query<{ payload: unknown }>(`SELECT "payload" FROM "agent_outbox"
    WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 AND "publishedAt" IS NOT NULL AND "lastError" IS NULL
    LIMIT 2 FOR SHARE`, [dispatch.outboxId, AGENT_TURN_WAKEUP_TOPIC, scope.sessionId, `agent-event:${payload.eventId}`])
  const current = parseWakeup(wake.rows[0]?.payload)
  if (wake.rows.length !== 1 || !current || !sameWakeup(current, payload) || !isExactWakeEnvelope(wake.rows[0]?.payload, payload)) return false
  return hasNoSubmissionWork(client, scope)
}

async function hasNoSubmissionWork(client: pg.PoolClient, scope: ApplicationFillTerminalOnlyScope): Promise<boolean> {
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId } = scope
  const digest = createHash("sha256").update(JSON.stringify([userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId])).digest("hex")
  const handoff = await client.query(`SELECT "id" FROM "agent_outbox"
    WHERE "id"=$1 OR "idempotencyKey"=$2 LIMIT 1`, [`application-submit-enqueue-handoff-${digest}`, `${ENQUEUE_HANDOFF_TOPIC}:${digest}`])
  if (handoff.rows.length !== 0) return false
  const attempts = await client.query(`SELECT "id" FROM "submission_attempt"
    WHERE "receiptId"=$1 OR ("userId"=$2 AND "jobId"=$3) LIMIT 1 FOR SHARE`, [approvalId, userId, jobId])
  return attempts.rows.length === 0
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

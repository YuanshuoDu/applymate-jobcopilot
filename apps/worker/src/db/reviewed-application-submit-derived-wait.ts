import type { PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"

type Client = Pick<PoolClient, "query">
type Row = Record<string, unknown>
type ApprovalRow = Row & {
  id: string; userId: string; sessionId: string; turnId: string | null; taskId: string | null; jobId: string | null
  type: string; status: string; toolCallId: string | null; title: string; body: string; scopeHash: string | null
  revision: number; expiresAt: unknown; decidedAt: unknown; consumedAt: unknown
}
type WaitEvent = Row & {
  id: string; turnId: string; type: string; actor: string; taskId: string | null; itemId: string | null; correlationId: string
  causationId: string | null; idempotencyKey: string | null; payload: unknown; sequence: unknown
}
type WaitItem = Row & {
  id: string; sessionId: string; turnId: string; stepId: string | null; taskId: string | null; type: string
  status: string; phase: string | null; revision: number; content: unknown; startedAt: unknown; completedAt: unknown
}

const WAIT_TITLE = "Final submission authorization"
const WAIT_BODY = "The form was filled without submission. Review the current job, material alignment, required answers, and sensitive declarations before authorizing an external submission."
const HASH = /^[a-f0-9]{64}$/
const EVENT_COMMAND_PREFIX = "agent-wait-command:"
const RESOLVED_KEYS = "answerAvailable,itemId,nextTurnRevision,status,toolCallId,turnId,waitId,waitKind"
const RESUMED_KEYS = "itemId,resumedFromEventId,status,toolCallId,turnId,waitId,waitKind"
const ACTIVE_TURNS = "'queued', 'in_progress', 'waiting_for_dependency', 'waiting_for_approval', 'waiting_for_user'"

/** Proves the exact submit-approval wait that can leave its Session waiting after a normal Fill completion. */
export async function hasExactResolvedApplicationSubmitWaitWithClient(
  client: Client, scope: ApplicationSubmissionStartScope, terminalRevision: number,
): Promise<boolean> {
  const approvalId = `application-fill:${scope.applicationTaskId}:${scope.fillTurnId}`
  const waitItemId = `agent-wait:approval:${approvalId}`
  const toolCallId = `application-submit:${scope.applicationTaskId}`
  if (scope.turnId !== scope.fillTurnId || scope.approvalId !== approvalId || !HASH.test(scope.constraintHash)
    || ![scope.userId, scope.sessionId, scope.turnId, scope.applicationTaskId, scope.jobId, scope.workerTaskId].every(validId)) return false

  const taskResult = await client.query<Row>(`SELECT "id", "userId", "sessionId", "jobId", "fillTurnId", "fillTurnSessionId",
      "fillTurnUserId", "workerTaskId" FROM "application_tasks"
    WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "jobId"=$4 AND "fillTurnId"=$5
      AND "fillTurnSessionId"=$3 AND "fillTurnUserId"=$2 LIMIT 2`,
  [scope.applicationTaskId, scope.userId, scope.sessionId, scope.jobId, scope.fillTurnId])
  const task = taskResult.rows[0]
  if (taskResult.rows.length !== 1 || task?.id !== scope.applicationTaskId || task.userId !== scope.userId
    || task.sessionId !== scope.sessionId || task.jobId !== scope.jobId || task.fillTurnId !== scope.fillTurnId
    || task.workerTaskId !== scope.workerTaskId) return false

  const approvalResult = await client.query<ApprovalRow>(`SELECT "id", "userId", "sessionId", "turnId", "taskId", "jobId",
      "type", "status", "toolCallId", "title", "body", "scopeHash", "revision", "expiresAt", "decidedAt", "consumedAt"
    FROM "agent_approvals" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "turnId"=$4
      AND "taskId"=$5 AND "jobId"=$6 AND "type"='submit_application' LIMIT 2`,
  [approvalId, scope.userId, scope.sessionId, scope.fillTurnId, scope.applicationTaskId, scope.jobId])
  const approval = approvalResult.rows[0]
  const expiry = date(approval?.expiresAt), decided = date(approval?.decidedAt), consumed = date(approval?.consumedAt)
  if (approvalResult.rows.length !== 1 || !approval || approval.id !== approvalId || approval.userId !== scope.userId
    || approval.sessionId !== scope.sessionId || approval.turnId !== scope.fillTurnId || approval.taskId !== scope.applicationTaskId
    || approval.jobId !== scope.jobId || approval.type !== "submit_application" || approval.toolCallId !== toolCallId
    || (approval.status !== "approved" && approval.status !== "consumed") || approval.title !== WAIT_TITLE || approval.body !== WAIT_BODY
    || approval.scopeHash !== scope.constraintHash || !Number.isSafeInteger(approval.revision) || approval.revision < 0
    || !expiry || !decided || decided >= expiry || (approval.status === "approved" ? consumed !== null || approval.consumedAt !== null
      : !consumed || consumed < decided || consumed >= expiry)) return false

  const itemResult = await client.query<WaitItem>(`SELECT "id", "sessionId", "turnId", "stepId", "taskId", "type", "status",
      "phase", "revision", "content", "startedAt", "completedAt" FROM "agent_items"
    WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "type"='approval_request' LIMIT 2`,
  [waitItemId, scope.sessionId, scope.fillTurnId])
  const item = itemResult.rows[0], content = exact(item?.content, "action,approvalId,body,decision,expiresAt,impact,receiptRevision,respondedAt,responseAvailable,scopeHash,title,toolCallId,waitKind")
  const impact = exact(content?.impact, "externalSubmission,jobId")
  const startedAt = date(item?.startedAt), completedAt = date(item?.completedAt)
  if (itemResult.rows.length !== 1 || !item || item.id !== waitItemId || item.sessionId !== scope.sessionId
    || item.turnId !== scope.fillTurnId || item.stepId !== null || item.taskId !== null || item.type !== "approval_request"
    || item.status !== "completed" || item.phase !== "commentary" || item.revision !== 1 || !startedAt || !completedAt
    || completedAt < startedAt || content?.waitKind !== "approval" || content.approvalId !== approvalId
    || content.toolCallId !== toolCallId || content.action !== "submit_application" || content.title !== WAIT_TITLE
    || content.body !== WAIT_BODY || content.scopeHash !== approval.scopeHash || content.receiptRevision !== approval.revision
    || content.expiresAt !== expiry.toISOString() || content.decision !== "approved" || content.responseAvailable !== true
    || content.respondedAt !== decided.toISOString() || impact?.externalSubmission !== true || impact.jobId !== scope.jobId) return false

  const eventResult = await client.query<WaitEvent>(`SELECT "id", "turnId", "type", "actor", "taskId", "itemId", "correlationId", "causationId",
      "idempotencyKey", "payload", "sequence" FROM "agent_events" WHERE "sessionId"=$1 AND (
        ("type"='item.started' AND ("itemId"=$2 OR "idempotencyKey"=$3))
        OR ("type"='approval.requested' AND ("correlationId"=$4 OR "idempotencyKey"=$5))
        OR ("type"='approval.resolved' AND ("itemId"=$2 OR "correlationId"=$4))
        OR ("type"='turn.wakeup' AND ("itemId"=$2 OR "causationId" IN
          (SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "type"='approval.resolved' AND "itemId"=$2)))
        OR ("type"='turn.resumed' AND ("itemId"=$2 OR "causationId" IN
          (SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "type"='turn.wakeup' AND "itemId"=$2)))
        OR ("type"='approval.consumed' AND ("correlationId"=$4 OR "idempotencyKey"=$6))
      ) LIMIT 17`,
  [scope.sessionId, waitItemId, `agent-wait:${waitItemId}:started`, approvalId,
    `approval:${approvalId}:requested`, `approval:${approvalId}:consumed`])
  const events = eventResult.rows
  if (events.length >= 17 || events.some(event => event.turnId !== scope.fillTurnId)) return false
  const itemStarted = unique(events, "item.started"), requested = unique(events, "approval.requested")
  const resolved = unique(events, "approval.resolved"), wakeup = unique(events, "turn.wakeup"), resumed = unique(events, "turn.resumed")
  const consumedEvents = events.filter(event => event.type === "approval.consumed")
  if (!itemStarted || !requested || !resolved || !wakeup || !resumed
    || (approval.status === "approved" ? consumedEvents.length !== 0 : consumedEvents.length !== 1)) return false

  const itemStartPayload = exact(itemStarted.payload, "approvalId,itemId,toolCallId,waitKind")
  const requestPayload = exact(requested.payload, "action,approvalId,revision,scopeHash")
  const resolvedPayload = exact(resolved.payload, RESOLVED_KEYS)
  const wakePayload = exact(wakeup.payload, RESOLVED_KEYS)
  const resumedPayload = exact(resumed.payload, RESUMED_KEYS)
  const requestSequence = sequence(requested.sequence), itemStartSequence = sequence(itemStarted.sequence)
  const resolvedSequence = sequence(resolved.sequence), wakeSequence = sequence(wakeup.sequence), resumedSequence = sequence(resumed.sequence)
  const expectedNextRevision = approval.revision + 2
  if (!Number.isSafeInteger(expectedNextRevision) || !Number.isSafeInteger(terminalRevision)
    || terminalRevision < expectedNextRevision + 2 || !Number.isSafeInteger(expectedNextRevision + 2)
    || !itemStartSequence || !requestSequence || !resolvedSequence || !wakeSequence || !resumedSequence
    || !(itemStartSequence < requestSequence && requestSequence < resolvedSequence && resolvedSequence < wakeSequence && wakeSequence < resumedSequence)
    || itemStarted.actor !== "orchestrator" || itemStarted.taskId !== scope.applicationTaskId || itemStarted.itemId !== waitItemId
    || itemStarted.correlationId !== waitItemId || itemStarted.causationId !== null || itemStarted.idempotencyKey !== `agent-wait:${waitItemId}:started`
    || itemStartPayload?.itemId !== waitItemId || itemStartPayload.approvalId !== approvalId
    || itemStartPayload.toolCallId !== toolCallId || itemStartPayload.waitKind !== "approval"
    || requested.actor !== "orchestrator" || requested.taskId !== scope.applicationTaskId || requested.itemId !== null
    || requested.correlationId !== approvalId || requested.causationId !== null || requested.idempotencyKey !== `approval:${approvalId}:requested`
    || requestPayload?.approvalId !== approvalId || requestPayload.action !== "submit_application"
    || requestPayload.scopeHash !== scope.constraintHash || requestPayload.revision !== approval.revision
    || resolved.actor !== "user" || resolved.taskId !== scope.applicationTaskId || resolved.itemId !== waitItemId
    || resolved.correlationId !== approvalId || resolved.causationId !== waitItemId || !validCommandKey(resolved.idempotencyKey)
    || !resolvedPayloadMatches(resolvedPayload, scope, approvalId, waitItemId, toolCallId, expectedNextRevision)
    || wakeup.actor !== "user" || wakeup.taskId !== null || wakeup.itemId !== waitItemId || wakeup.correlationId !== scope.fillTurnId
    || wakeup.causationId !== resolved.id || wakeup.idempotencyKey !== `${resolved.idempotencyKey}:wakeup`
    || !wakeupPayloadMatches(wakePayload, scope, approvalId, waitItemId, toolCallId, expectedNextRevision)
    || resumed.actor !== "system" || resumed.taskId !== null || resumed.itemId !== waitItemId || resumed.correlationId !== scope.fillTurnId
    || resumed.causationId !== wakeup.id || resumed.idempotencyKey !== `agent-wakeup:${wakeup.id}:resumed`
    || !resumedPayloadMatches(resumedPayload, scope, approvalId, waitItemId, toolCallId, wakeup.id)) return false

  if (approval.status === "consumed") {
    const consumedEvent = consumedEvents[0]!, payload = exact(consumedEvent.payload, "action,approvalId,revision,scopeHash")
    const consumedSequence = sequence(consumedEvent.sequence)
    if (!consumedSequence || consumedSequence <= resumedSequence || consumedEvent.actor !== "system"
      || consumedEvent.taskId !== scope.applicationTaskId || consumedEvent.itemId !== null || consumedEvent.correlationId !== approvalId
      || consumedEvent.causationId !== null || consumedEvent.idempotencyKey !== `approval:${approvalId}:consumed`
      || payload?.approvalId !== approvalId || payload.action !== "submit_application"
      || payload.scopeHash !== scope.constraintHash || payload.revision !== approval.revision) return false
  }

  const clear = await client.query<{ noPendingWait: boolean; noPendingPause: boolean; noStopRequest: boolean }>(`SELECT
      NOT EXISTS (SELECT 1 FROM "agent_items" AS item WHERE item."sessionId"=$2 AND item."id"<>$4
        AND item."type" IN ('approval_request','question') AND item."status"<>'completed'
        AND (item."turnId"=$3 OR EXISTS (SELECT 1 FROM "agent_turns" AS owner_turn
          WHERE owner_turn."id"=item."turnId" AND owner_turn."sessionId"=$2 AND owner_turn."userId"=$1
            AND owner_turn."status" IN (${ACTIVE_TURNS}))))
      AND NOT EXISTS (SELECT 1 FROM "agent_approvals" AS approval WHERE approval."userId"=$1 AND approval."sessionId"=$2
        AND approval."status"='pending' AND (approval."turnId"=$3 OR EXISTS (SELECT 1 FROM "agent_turns" AS owner_turn
          WHERE owner_turn."id"=approval."turnId" AND owner_turn."sessionId"=$2 AND owner_turn."userId"=$1
            AND owner_turn."status" IN (${ACTIVE_TURNS}))))
      AND NOT EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait WHERE wait."userId"=$1 AND wait."sessionId"=$2
        AND wait."consumedAt" IS NULL AND wait."status" IN ('waiting','ready')
        AND (wait."turnId"=$3 OR EXISTS (SELECT 1 FROM "agent_turns" AS owner_turn
          WHERE owner_turn."id"=wait."turnId" AND owner_turn."sessionId"=$2 AND owner_turn."userId"=$1
            AND owner_turn."status" IN (${ACTIVE_TURNS})))) AS "noPendingWait",
      NOT EXISTS (SELECT 1 FROM "agent_events" AS pause_request WHERE pause_request."sessionId"=$2
        AND (pause_request."turnId"=$3 OR EXISTS (SELECT 1 FROM "agent_turns" AS owner_turn
          WHERE owner_turn."id"=pause_request."turnId" AND owner_turn."sessionId"=$2 AND owner_turn."userId"=$1
            AND owner_turn."status" IN (${ACTIVE_TURNS})))
        AND pause_request."type"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed_pause
          WHERE resumed_pause."sessionId"=pause_request."sessionId" AND resumed_pause."turnId"=pause_request."turnId"
            AND resumed_pause."type"='session.resume_requested' AND resumed_pause."sequence">pause_request."sequence")) AS "noPendingPause",
      NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$5)
        AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS stop JOIN "agent_turns" AS owner_turn
          ON owner_turn."sessionId"=$2 AND owner_turn."userId"=$1
          AND owner_turn."status" IN (${ACTIVE_TURNS})
          AND stop."idempotencyKey"='agent-task-graph-stop:' || owner_turn."sessionId" || ':' || owner_turn."id")
        AS "noStopRequest"`,
  [scope.userId, scope.sessionId, scope.fillTurnId, waitItemId,
    `agent-task-graph-stop:${scope.sessionId}:${scope.fillTurnId}`])
  const guard = clear.rows[0]
  return clear.rows.length === 1 && guard?.noPendingWait === true && guard.noPendingPause === true && guard.noStopRequest === true
}

function unique(events: readonly WaitEvent[], type: string): WaitEvent | undefined {
  const matching = events.filter(event => event.type === type)
  return matching.length === 1 ? matching[0] : undefined
}

function resolvedPayloadMatches(value: Row | null, scope: ApplicationSubmissionStartScope, approvalId: string,
  itemId: string, toolCallId: string, nextTurnRevision: number): boolean {
  return !!value && Object.keys(value).sort().join(",") === RESOLVED_KEYS
    && value.answerAvailable === false && value.itemId === itemId && value.nextTurnRevision === nextTurnRevision
    && value.status === "approved" && value.toolCallId === toolCallId && value.turnId === scope.fillTurnId
    && value.waitId === approvalId && value.waitKind === "approval"
}

function wakeupPayloadMatches(value: Row | null, scope: ApplicationSubmissionStartScope, approvalId: string,
  itemId: string, toolCallId: string, nextTurnRevision: number): boolean {
  return !!value && Object.keys(value).sort().join(",") === RESOLVED_KEYS
    && (value.answerAvailable === false || value.answerAvailable === "[REDACTED]")
    && value.itemId === itemId && value.nextTurnRevision === nextTurnRevision && value.status === "approved"
    && value.toolCallId === toolCallId && value.turnId === scope.fillTurnId && value.waitId === approvalId
    && value.waitKind === "approval"
}

function resumedPayloadMatches(value: Row | null, scope: ApplicationSubmissionStartScope, approvalId: string,
  itemId: string, toolCallId: string, wakeupId: string): boolean {
  return !!value && Object.keys(value).sort().join(",") === RESUMED_KEYS && value.itemId === itemId
    && value.resumedFromEventId === wakeupId && value.status === "approved" && value.toolCallId === toolCallId
    && value.turnId === scope.fillTurnId && value.waitId === approvalId && value.waitKind === "approval"
}

function exact(value: unknown, keys: string): Row | null {
  const row = record(value)
  return row && Object.keys(row).sort().join(",") === keys ? row : null
}

function record(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { return Object.getPrototypeOf(parsed) === Object.prototype ? parsed as Row : null } catch { return null }
}

function validCommandKey(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(EVENT_COMMAND_PREFIX)
    && value.length > EVENT_COMMAND_PREFIX.length && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function sequence(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    try { return BigInt(value) } catch { return null }
  }
  return null
}

function date(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}

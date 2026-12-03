import { randomUUID } from "node:crypto"
import type pg from "pg"
import { isApprovalHash, REVIEWED_APPLICATION_REVIEW_INTENT, TurnIntentSchema, validate } from "@jobcopilot/agent-protocol"
import { TextPartSchema } from "@jobcopilot/agent-protocol/input"
import { parseInteractiveDiscoveryShortlist, type InteractiveDiscoveryShortlistProjection } from "./interactive-discovery-contract.js"
import type { TurnEngineResult } from "./turns/turn-engine-types.js"
import type { AgentTurnWakeupPayload } from "./wakeup/types.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Identity = Readonly<{ userId: string; sessionId: string; turnId: string; jobId: string; approvalId: string; itemId: string; toolCallId: string }>
export type ReviewedWaitReference = Readonly<{ jobId: string; approvalId: string; itemId: string; toolCallId: string }>
export type ReviewedWaitReferenceResult = Readonly<{ kind: "none" | "invalid" }> | Readonly<{ kind: "valid"; value: ReviewedWaitReference }>
type ReviewedWaitRecord = Readonly<{ status: "pending" | "approved" | "rejected"; applicationTaskId: string }>
type TerminalWakeupErrorCode = "schema_invalid_payload" | "outbox_scope_mismatch" | "event_lineage_mismatch" | "item_lineage_mismatch" | "tool_lineage_mismatch" | "turn_revision_conflict" | "wait_scope_mismatch"

export class TerminalWakeupError extends Error {
  constructor(readonly code: TerminalWakeupErrorCode, message: string) { super(message); this.name = "TerminalWakeupError" }
}

export async function appendWakeupResumeEvent(client: Client, payload: AgentTurnWakeupPayload, userId: string): Promise<void> {
  const sequenceResult = await client.query<{ eventSequence: string | bigint }>(`UPDATE "agent_sessions" AS session
    SET "eventSequence" = "eventSequence" + 1 WHERE session."id" = $1 AND session."userId" = $2
      AND session."status" NOT IN ('aborted', 'archived') RETURNING "eventSequence"`, [payload.sessionId, userId])
  const sequence = sequenceResult.rows[0]?.eventSequence
  if (sequence === undefined) throw new Error("Agent session sequence is unavailable for wakeup")
  const eventId = randomUUID()
  const eventPayload = { waitKind: payload.waitKind, waitId: payload.waitId, itemId: payload.itemId, turnId: payload.turnId,
    toolCallId: payload.toolCallId, status: payload.status, resumedFromEventId: payload.eventId }
  await client.query(`INSERT INTO "agent_events" ("id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload") VALUES ($1, $2, $3, $4, NULL, $5, 'turn.resumed', 'system', $3, $6, $7, $8::jsonb)`,
    [eventId, payload.sessionId, payload.turnId, payload.itemId, String(sequence), payload.eventId, `agent-wakeup:${payload.eventId}:resumed`, JSON.stringify(eventPayload)])
  await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload") VALUES ($1, 'agent.session.event', $2, $3, $4::jsonb)`,
    [`agent-outbox-${eventId}`, payload.sessionId, `agent-event:${eventId}`, JSON.stringify({
      eventId, sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, taskId: null,
      sequence: String(sequence), type: "turn.resumed", actor: "system", correlationId: payload.turnId,
      causationId: payload.eventId, idempotencyKey: `agent-wakeup:${payload.eventId}:resumed`, payload: eventPayload,
    })])
}

export function validateWakeupPayload(payload: AgentTurnWakeupPayload): void {
  const identifiers = [payload.eventId, payload.sessionId, payload.turnId, payload.itemId, payload.waitId]
  const validToolCallId = payload.toolCallId === null || (typeof payload.toolCallId === "string" && payload.toolCallId.trim().length > 0)
  if (!identifiers.every(value => typeof value === "string" && value.trim().length > 0)
    || (payload.waitKind !== "approval" && payload.waitKind !== "question")
    || (payload.status !== "approved" && payload.status !== "rejected" && payload.status !== "answered")
    || !validToolCallId || !Number.isSafeInteger(payload.nextTurnRevision) || payload.nextTurnRevision < 0) {
    throw new TerminalWakeupError("schema_invalid_payload", "Agent wakeup payload is invalid")
  }
}

export async function assertWakeupEvent(client: Client, payload: AgentTurnWakeupPayload): Promise<void> {
  const result = await client.query<Row>(`SELECT "sessionId", "turnId", "itemId", "type", "payload" FROM "agent_events"
    WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "itemId" = $4 AND "type" = 'turn.wakeup' FOR SHARE`,
  [payload.eventId, payload.sessionId, payload.turnId, payload.itemId])
  const event = result.rows[0], eventPayload = object(event?.payload)
  if (!event || event.itemId !== payload.itemId || event.type !== "turn.wakeup"
    || eventPayload.waitKind !== payload.waitKind || eventPayload.waitId !== payload.waitId
    || eventPayload.itemId !== payload.itemId || eventPayload.turnId !== payload.turnId
    || eventPayload.toolCallId !== payload.toolCallId || eventPayload.status !== payload.status
    || eventPayload.nextTurnRevision !== payload.nextTurnRevision) {
    throw new TerminalWakeupError("event_lineage_mismatch", "Agent wakeup event lineage does not match payload")
  }
}

export function reviewedWaitReference(input: { turnId: string; source: string; executionMode: string | null; input: unknown }): ReviewedWaitReferenceResult {
  const envelope = object(input.input), intent = object(envelope.intent)
  if (intent.kind !== REVIEWED_APPLICATION_REVIEW_INTENT.kind) return { kind: object(object(envelope.input).intent).kind === REVIEWED_APPLICATION_REVIEW_INTENT.kind ? "invalid" : "none" }
  if (input.source !== "user" || input.executionMode !== "canonical_task_graph" || !validate(TurnIntentSchema, intent)
    || intent.version !== REVIEWED_APPLICATION_REVIEW_INTENT.version || intent.sourceTurnId === input.turnId
    || !text(intent.jobId) || !text(intent.sourceTurnId) || !exactKeys(envelope, ["clientMessageId", "content", "goal", "intent"])
    || typeof envelope.clientMessageId !== "string" || !envelope.clientMessageId.trim() || envelope.clientMessageId.length > 256
    || !Array.isArray(envelope.content) || envelope.content.length !== 1 || !validate(TextPartSchema, envelope.content[0])) return { kind: "invalid" }
  const approvalId = `reviewed-application-review:${input.turnId}`
  const itemId = `agent-wait:approval:${approvalId}`
  const toolCallId = `review_application:${input.turnId}`
  return [approvalId, itemId, toolCallId].every(value => value.length <= 256)
    ? { kind: "valid", value: { jobId: intent.jobId, approvalId, itemId, toolCallId } }
    : { kind: "invalid" }
}
export function rootFinishStatusPredicate(status: string): string {
  if (status === "waiting_for_approval") return `"status" IN ('in_progress', 'waiting_for_approval')`
  if (status === "waiting_for_user") return `"status" IN ('in_progress', 'waiting_for_user')`
  return `"status" = 'in_progress'`
}

export async function verifyReviewedWait(client: Client, input: {
  identity: Identity; reference: ReviewedWaitReference; turnRevision: number; phase: "settle" | "resolved-wakeup"
  wakeup?: AgentTurnWakeupPayload; item?: { status: string; taskId: string | null; stepId: string | null; revision: number; content: unknown }
}): Promise<ReviewedWaitRecord | null> {
  const { identity, reference } = input
  if (identity.approvalId !== reference.approvalId || identity.itemId !== reference.itemId
    || identity.toolCallId !== reference.toolCallId || identity.jobId !== reference.jobId) return null
  if (input.phase === "resolved-wakeup" && (!input.wakeup || input.wakeup.waitKind !== "approval"
    || (input.wakeup.status !== "approved" && input.wakeup.status !== "rejected")
    || input.wakeup.waitId !== reference.approvalId || input.wakeup.itemId !== reference.itemId
    || input.wakeup.toolCallId !== reference.toolCallId || input.wakeup.nextTurnRevision !== input.turnRevision)) return null

  const approvalResult = await client.query<Row>(`SELECT "id", "userId", "sessionId", "taskId", "turnId", "jobId", "type", "status",
      "title", "body", "payload", "toolCallId", "scopeHash", "revision", "expiresAt", "decidedAt", "consumedAt"
    FROM "agent_approvals" WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "jobId" = $5
      AND "type" = 'review_application' LIMIT 2`,
  [reference.approvalId, identity.userId, identity.sessionId, identity.turnId, reference.jobId])
  if (approvalResult.rows.length !== 1) return null
  const approval = approvalResult.rows[0]!, payload = object(approval.payload)
  const applicationTaskId = text(approval.taskId) ? approval.taskId : ""
  if (approval.id !== reference.approvalId || approval.userId !== identity.userId || approval.sessionId !== identity.sessionId
    || approval.turnId !== identity.turnId || approval.jobId !== reference.jobId || approval.type !== "review_application"
    || !applicationTaskId || !exactKeys(payload, ["applicationTaskId", "jobId"])
    || payload.applicationTaskId !== applicationTaskId || payload.jobId !== reference.jobId
    || approval.toolCallId !== reference.toolCallId || !isApprovalHash(String(approval.scopeHash ?? ""))
    || !Number.isSafeInteger(approval.revision) || Number(approval.revision) < 0 || approval.consumedAt !== null
    || approval.title !== "Review selected application"
    || approval.body !== "Approve these reviewed materials for a later form fill. This approval does not authorize submission.") return null

  const itemResult = input.item ? { rows: [input.item] } : await client.query<Row>(`SELECT "status", "taskId", "stepId", "revision", "content"
    FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "type" = 'approval_request' LIMIT 2`,
  [reference.itemId, identity.sessionId, identity.turnId])
  if (itemResult.rows.length !== 1) return null
  const item = itemResult.rows[0]!, content = object(item.content), status = approval.status, decidedAt = asDate(approval.decidedAt), expiry = asDate(approval.expiresAt)
  if (item.taskId !== null || item.stepId !== null || !Number.isSafeInteger(item.revision)
    || content.waitKind !== "approval" || content.approvalId !== reference.approvalId
    || content.toolCallId !== reference.toolCallId || content.action !== "review_application"
    || content.title !== approval.title || content.body !== approval.body || content.scopeHash !== approval.scopeHash
    || content.receiptRevision !== approval.revision || !expiry || content.expiresAt !== expiry.toISOString()
    || !exactImpact(content.impact, reference.jobId)) return null

  if (status === "pending" && item.status === "started" && item.revision === 0 && approval.decidedAt === null
    && content.decision === null && !Object.hasOwn(content, "responseAvailable")
    && input.turnRevision === Number(approval.revision) + 1) {
    if (input.phase === "resolved-wakeup") return null
    return await noResolutionEvents(client, identity, reference) ? { status, applicationTaskId } : null
  }
  if ((status !== "approved" && status !== "rejected") || item.status !== "completed" || item.revision !== 1
    || !decidedAt || !expiry || decidedAt >= expiry || content.decision !== status || content.responseAvailable !== true
    || content.respondedAt !== decidedAt.toISOString() || input.turnRevision !== Number(approval.revision) + 2
    || (input.wakeup && input.wakeup.status !== status)) return null
  if (!await resolvedEventsMatch(client, identity, reference, applicationTaskId, status, input.turnRevision, input.wakeup?.eventId)) return null
  return { status, applicationTaskId }
}
export async function assertRootReviewedWaitSettlement(client: Client, input: {
  identity: Pick<Identity, "userId" | "sessionId" | "turnId">
  turn: { status: string; source: string; executionMode: string | null; input: unknown; revision: unknown }; waitId: string | null
}): Promise<void> {
  const reference = reviewedWaitReference({ turnId: input.identity.turnId, source: input.turn.source,
    executionMode: input.turn.executionMode, input: input.turn.input })
  if (reference.kind === "none" && input.turn.status === "in_progress") return
  const revision = input.turn.revision
  if (reference.kind !== "valid" || input.turn.status !== "waiting_for_approval" || input.waitId !== reference.value.approvalId
    || typeof revision !== "number" || !Number.isSafeInteger(revision)
    || !await verifyReviewedWait(client, { identity: { ...input.identity, ...reference.value }, reference: reference.value,
      turnRevision: revision, phase: "settle" })) throw new Error("root_turn_fenced")
}
export async function lockReviewedRootLease(client: Client, input: { userId: string; sessionId: string; turnId: string; rootTaskId: string; ownerId: string; leaseVersion: number }): Promise<boolean> {
  const result = await client.query<Row>(`SELECT root."id", root."status", root."leaseOwner" FROM "sub_agent_tasks" root
    JOIN "agent_sessions" session ON session."id" = root."sessionId" AND session."userId" = $1
    JOIN "agent_turns" turn ON turn."id" = root."turnId" AND turn."sessionId" = root."sessionId" AND turn."userId" = session."userId"
    WHERE root."id" = $4 AND root."sessionId" = $2 AND root."turnId" = $3 AND turn."rootTaskId" = root."id"
      AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator'
      AND root."taskType" = 'root' AND root."depth" = 0 AND root."attemptCount" = 1
      AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6 AND turn."leaseExpiresAt" > CURRENT_TIMESTAMP
      AND root."interruptRequestedAt" IS NULL AND root."failureReason" IS NULL AND root."completedAt" IS NULL
      AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL
      AND ((root."status" = 'running' AND root."leaseOwner" = $5 AND root."leaseExpiresAt" > CURRENT_TIMESTAMP
          AND date_trunc('milliseconds', root."leaseExpiresAt") = date_trunc('milliseconds', turn."leaseExpiresAt"))
        OR (root."status" = 'waiting_for_user' AND root."leaseOwner" IS NULL AND root."leaseExpiresAt" IS NULL))
    FOR UPDATE OF root`,
  [input.userId, input.sessionId, input.turnId, input.rootTaskId, input.ownerId, input.leaseVersion])
  const row = result.rows[0]
  return result.rows.length === 1 && row?.id === input.rootTaskId
    && ((row.status === "running" && row.leaseOwner === input.ownerId)
      || (row.status === "waiting_for_user" && row.leaseOwner === null))
}
export function isScheduledContinuationQuestion(input: {
  payload: AgentTurnWakeupPayload; source: string; executionMode: string | null; turnInput: unknown
  rootTaskId: string | null; itemTaskId: string | null; itemContent: unknown
}): boolean {
  const content = object(input.itemContent), turnInput = object(input.turnInput)
  return input.payload.waitKind === "question" && input.payload.status === "answered"
    && content.answerAvailable === true && content.answer !== null && content.answer !== undefined
    && input.source === "automation" && input.executionMode === "canonical_task_graph"
    && turnInput.automationRunMode === "scheduled" && text(input.rootTaskId)
    && (input.itemTaskId === null || input.itemTaskId === input.rootTaskId)
}

export async function assertCompletedRootReplay(client: Client, input: {
  userId: string; sessionId: string; turnId: string; rootTaskId: string; leaseVersion: number; result: TurnEngineResult
  nextStatus: string; discoveryShortlist?: InteractiveDiscoveryShortlistProjection
}): Promise<void> {
  if (input.result.status !== "completed") throw new Error("root_turn_fenced")
  const turn = await client.query<Row>(`SELECT "id" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
    AND "rootTaskId" = $5 AND "leaseVersion" = $4 AND "status" = 'completed' AND "leaseOwnerId" IS NULL
    AND "leaseExpiresAt" IS NULL FOR UPDATE`, [input.turnId, input.sessionId, input.userId, input.leaseVersion, input.rootTaskId])
  if (!turn.rows[0]) throw new Error("root_turn_fenced")
  const settled = await client.query<Row>(`SELECT "status", "result", "failureReason" FROM "sub_agent_tasks"
    WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1 FOR UPDATE`, [input.rootTaskId, input.sessionId, input.turnId])
  const saved = object(settled.rows[0]?.result)
  const shortlist = input.discoveryShortlist
    ? parseInteractiveDiscoveryShortlist(object(saved.structuredResult).interactiveDiscoveryShortlist) : undefined
  if (settled.rows[0]?.status !== input.nextStatus || settled.rows[0]?.failureReason !== null || saved.status !== "completed"
    || Number(saved.stepCount) !== input.result.stepCount || Number(saved.toolCallCount) !== input.result.toolCallCount
    || (saved.finalItemId ?? null) !== (input.result.finalItemId ?? null) || (saved.waitId ?? null) !== null
    || (input.discoveryShortlist && JSON.stringify(shortlist) !== JSON.stringify(input.discoveryShortlist))) {
    throw new Error("root_task_terminal_receipt_conflict")
  }
}

async function noResolutionEvents(client: Client, identity: Identity, reference: ReviewedWaitReference): Promise<boolean> {
  const events = await client.query<Row>(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
    AND "itemId" = $3 AND "type" IN ('approval.resolved', 'turn.wakeup') LIMIT 1`,
  [identity.sessionId, identity.turnId, reference.itemId])
  return events.rows.length === 0
}

async function resolvedEventsMatch(client: Client, identity: Identity, reference: ReviewedWaitReference, taskId: string,
  status: "approved" | "rejected", revision: number, wakeupEventId?: string): Promise<boolean> {
  const resolution = await client.query<Row>(`SELECT "id", "itemId", "taskId", "type", "actor", "correlationId", "causationId", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "itemId" = $3 AND "type" = 'approval.resolved' LIMIT 2`,
  [identity.sessionId, identity.turnId, reference.itemId])
  const event = resolution.rows[0]!, payload = object(event?.payload)
  if (resolution.rows.length !== 1 || event.itemId !== reference.itemId || event.taskId !== taskId || event.type !== "approval.resolved"
    || event.actor !== "user" || event.correlationId !== reference.approvalId || event.causationId !== reference.itemId
    || !resolutionPayloadMatches(payload, reference, identity.turnId, status, revision)) return false
  const wakeup = await client.query<Row>(`SELECT "id", "itemId", "taskId", "type", "actor", "correlationId", "causationId", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "itemId" = $3 AND "type" = 'turn.wakeup' LIMIT 2`,
  [identity.sessionId, identity.turnId, reference.itemId])
  const wake = wakeup.rows[0]!, wakePayload = object(wake?.payload)
  return wakeup.rows.length === 1 && wake.id === (wakeupEventId ?? wake.id) && wake.itemId === reference.itemId
    && wake.taskId === null && wake.type === "turn.wakeup" && wake.actor === "user"
    && wake.correlationId === identity.turnId && wake.causationId === event.id
    && resolutionPayloadMatches(wakePayload, reference, identity.turnId, status, revision)
}

function resolutionPayloadMatches(value: Row, reference: ReviewedWaitReference, turnId: string, status: string, revision: number): boolean {
  return exactKeys(value, ["answerAvailable", "itemId", "nextTurnRevision", "status", "toolCallId", "turnId", "waitId", "waitKind"])
    && value.waitKind === "approval" && value.waitId === reference.approvalId && value.itemId === reference.itemId
    && value.turnId === turnId && value.toolCallId === reference.toolCallId && value.status === status
    && value.nextTurnRevision === revision && value.answerAvailable === false
}
function exactImpact(value: unknown, jobId: string): boolean {
  const impact = object(value)
  return exactKeys(impact, ["externalSubmission", "jobId"]) && impact.externalSubmission === false && impact.jobId === jobId
}
function asDate(value: unknown): Date | null { const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null; return date && Number.isFinite(date.getTime()) ? date : null }
function exactKeys(value: Row, keys: string[]): boolean { return Object.keys(value).sort().join(",") === [...keys].sort().join(",") }
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= 256 }
function object(value: unknown): Row { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {} }

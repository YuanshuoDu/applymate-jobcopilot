import { createHash } from "node:crypto"
import process from "node:process"
import { isDeepStrictEqual } from "node:util"
import { hashApprovalScope, isApprovalHash } from "@jobcopilot/agent-protocol"
import { readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js"
import { readCompletedFillDispatchStateWithClient } from "../db/application-completed-fill-execution-ledger.js"
import { COMPLETED_FILL_DISPATCH_TOPIC, lockCompletedFillPrivateSource, matchesCompletedFillPrivateOutbox } from "../db/completed-fill-dispatch-intent.js"
import { completedFillDispatchKeys } from "./application-completed-fill-outbox.js"
import { protocolScope } from "../runtime/approval/types.js"
import { REVIEWED_MULTIPART_URL, REVIEWED_COMPLETED_FILL_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

const TOPIC = "application.submit.dispatch"
const sha256 = value => createHash("sha256").update(value).digest("hex")
const only = ({ rows }) => rows.length === 1 ? rows[0] : null
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 256
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)

/** Reads selection evidence on the fixture-owned, tenant-bound repeatable-read or serializable read-only client. */
export async function readGuardedCompletedFillTarget(client, coordinates, options = {}) {
  if (options !== undefined && (options === null || typeof options !== "object"
    || Object.keys(options).some(key => key !== "privateDispatch")
    || (options.privateDispatch !== undefined && typeof options.privateDispatch !== "boolean"))) return null
  const privateDispatch = options?.privateDispatch === true
  const applyUrl = privateDispatch ? REVIEWED_COMPLETED_FILL_URL : REVIEWED_MULTIPART_URL
  const { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, rootTaskId, sourceTurnId } = coordinates ?? {}
  if (typeof userId !== "string" || userId !== process.env.APPLICATION_TASK_FULL_LOOP_USER_ID || userId.length > 128
    || !/^full-loop-user-[a-zA-Z0-9_-]+$/.test(userId)
    || ![sessionId, jobId, applicationTaskId, fillTurnId, approvalId, rootTaskId].every(validId)
    || approvalId !== `application-fill:${applicationTaskId}:${fillTurnId}`
    || (sourceTurnId !== undefined && (!validId(sourceTurnId) || sourceTurnId === fillTurnId))) return null

  const tenant = only(await client.query(`SELECT current_setting('app.user_id', true) = $1
    AND current_setting('transaction_read_only') = 'on'
    AND current_setting('transaction_isolation') IN ('repeatable read', 'serializable') AS "bound"`, [userId]))
  if (tenant?.bound !== true) return null
  const scope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId }
  if (!await hasOriginalRootReceipt(client, scope, rootTaskId)) return null
  const approved = await readApprovedScopeHash(client, scope)
  if (!approved) return null
  const { scopeHash: constraintHash, resourceHash: artifactHash } = approved
  const selection = await readReviewedApplicationSubmitSelection(client, { ...scope, constraintHash })
  if (selection.kind !== "selected" || selection.sourceTurnId === fillTurnId
    || (sourceTurnId !== undefined && sourceTurnId !== selection.sourceTurnId)) return null

  const digest = sha256(JSON.stringify([applicationTaskId, fillTurnId, approvalId]))
  const workerTaskId = `apply-submit-${digest}`
  const identity = { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId: approvalId, constraintHash }
  if (!await hasQueuedIntent(client, identity, workerTaskId, applyUrl)) return null
  return privateDispatch
    ? readPublishedPrivateIntent(client, identity, workerTaskId, selection.sourceTurnId, artifactHash, applyUrl, digest)
    : readPublishedIntent(client, identity, workerTaskId, digest)
}

async function hasOriginalRootReceipt(client, { userId, sessionId, fillTurnId }, rootTaskId) {
  const row = only(await client.query(`SELECT root.id AS "rootTaskId", root.result, turn."finalResponse", turn."leaseVersion",
      item.id AS "finalItemId", item.content, step.id AS "stepId", step.ordinal, terminal.payload AS "terminalPayload",
      (root.id = turn."rootTaskId" AND root.id = root."rootTaskId" AND root.status = 'completed'
        AND root."attemptCount" = 1 AND root."leaseOwner" IS NULL AND root."leaseExpiresAt" IS NULL
        AND root."interruptRequestedAt" IS NULL AND root."completedAt" = turn."completedAt") AS "rootCompleted",
      (terminal.id = $4 AND terminal."idempotencyKey" = $4 AND terminal.type = 'turn.completed'
        AND terminal.actor = 'orchestrator' AND terminal."taskId" = root.id AND terminal."itemId" = item.id
        AND terminal."correlationId" = step.id AND terminal.sequence = turn."terminalEventSequence"
        AND item."taskId" = root.id AND item.status = 'completed' AND item.revision = 1
        AND item."completedAt" = turn."completedAt" AND step."taskId" = root.id AND step.attempt = 1
        AND step.status = 'completed' AND step."finishReason" = 'stop' AND step."errorCode" IS NULL
        AND step."completedAt" = turn."completedAt") AS "terminalCompleted"
    FROM "agent_sessions" AS session
    JOIN "agent_turns" AS turn ON turn."sessionId" = session.id AND turn."userId" = session."userId"
    JOIN "sub_agent_tasks" AS root ON root."sessionId" = session.id AND root."turnId" = turn.id
      AND root."parentTaskId" IS NULL AND root.role = 'orchestrator' AND root."taskType" = 'root'
    JOIN "agent_events" AS terminal ON terminal."sessionId" = session.id AND terminal."turnId" = turn.id
      AND terminal.type IN ('turn.completed', 'turn.failed', 'turn.interrupted', 'turn.interrupt.requested')
    LEFT JOIN "agent_items" AS item ON item."sessionId" = session.id AND item."turnId" = turn.id
      AND item.type = 'agent_message' AND item.phase = 'final_answer'
    LEFT JOIN "agent_steps" AS step ON step.id = item."stepId" AND step."sessionId" = session.id AND step."turnId" = turn.id
    WHERE session.id = $1 AND session."userId" = $2 AND session.status IN ('running', 'completed', 'waiting_for_user')
      AND turn.id = $3 AND turn.status = 'completed' AND turn."completedAt" IS NOT NULL AND turn.error IS NULL
      AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL LIMIT 2`,
  [sessionId, userId, fillTurnId, `turn:${fillTurnId}:event:turn-completed`]))
  if (!row || row.rootTaskId !== rootTaskId || row.rootCompleted !== true || row.terminalCompleted !== true
    || !Number.isSafeInteger(row.leaseVersion) || row.leaseVersion < 1
    || !Number.isSafeInteger(row.ordinal) || row.ordinal < 1) return false

  const stepId = `approved-fill-resume:${sha256(fillTurnId)}:${row.leaseVersion}:${row.ordinal}`
  const finalItemId = `turn:${fillTurnId}:item:final:${stepId}`
  if (row.stepId !== stepId || row.finalItemId !== finalItemId || typeof row.finalResponse !== "string") return false
  let final
  try { final = JSON.parse(row.finalResponse) } catch { return false }
  if (!final || final.schemaVersion !== "agent-harness.v2.final" || final.completed !== true
    || final.terminalReason !== "goal_satisfied" || !isDeepStrictEqual(final.evidenceRefs, ["approved-application-fill-completed"])
    || typeof final.response !== "string" || !final.response.startsWith("Task-reported results:")
    || row.content?.text !== final.response || !isDeepStrictEqual(row.content.final, final)
    || !Number.isSafeInteger(final.stepCount) || final.stepCount < 1
    || !Number.isSafeInteger(final.toolCallCount) || final.toolCallCount < 0) return false
  const { inputTokens, outputTokens, estimatedCostUsd } = final.usage ?? {}
  const usage = { inputTokens, outputTokens, estimatedCostUsd }
  return Object.values(usage).every(value => typeof value === "number" && Number.isFinite(value) && value >= 0)
    && isDeepStrictEqual(row.terminalPayload, { turnId: fillTurnId, taskId: rootTaskId, finalItemId, usage })
    && isDeepStrictEqual(row.result, { status: "completed", finalItemId, stepCount: final.stepCount,
      toolCallCount: final.toolCallCount, waitId: null })
}

async function readApprovedScopeHash(client, { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId }) {
  const toolCallId = `application-submit:${applicationTaskId}`
  const approval = only(await client.query(`SELECT "id", "jobId", "scopeHash", "resourceHash", "materialHash",
      "answersHash", "nonceHash", "revision", "expiresAt",
      (status = 'approved' AND "toolCallId" = $6 AND "consumedAt" IS NULL
        AND "decidedAt" <= clock_timestamp() AND "expiresAt" > clock_timestamp()
        AND "payload"->>'applicationTaskId' = $4 AND "payload"->>'jobId' = $5) AS "approved"
    FROM "agent_approvals" WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3
      AND "taskId" = $4 AND "type" = 'submit_application' LIMIT 2`,
  [userId, sessionId, fillTurnId, applicationTaskId, jobId, toolCallId]))
  if (approval?.id !== approvalId || approval.jobId !== jobId || approval.approved !== true) return null
  const { scopeHash, resourceHash, materialHash, answersHash, nonceHash, revision, expiresAt } = approval
  if (![scopeHash, resourceHash, materialHash, answersHash, nonceHash].every(isApprovalHash)
    || !Number.isSafeInteger(revision) || revision < 0
    || !(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) return null
  const scope = protocolScope({ userId, sessionId, turnId: fillTurnId, jobId, toolCallId,
    action: "submit_application", resourceHash, materialHash, answersHash, revision, expiresAt }, nonceHash)
  return await hashApprovalScope(scope) === scopeHash ? { scopeHash, resourceHash } : null
}

async function hasQueuedIntent(client, identity, workerTaskId, applyUrl) {
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId } = identity
  const event = only(await client.query(`SELECT event.actor, event.body, event.data FROM "application_tasks" AS task
    JOIN "Job" AS job ON job.id = task."jobId" AND job."userId" = task."userId"
    JOIN "application_task_events" AS event ON event."taskId" = task.id AND event.type = 'submission_queued'
    WHERE task.id = $1 AND task."userId" = $2 AND task."jobId" = $3 AND task."sessionId" = $4
      AND task."fillTurnId" = $5 AND task."fillTurnSessionId" = $4 AND task."fillTurnUserId" = $2
      AND task.status = 'filling' AND task.checkpoint = 'submission_authorized' AND task."workerTaskId" = $6
      AND job.status = 'saved' AND job."workflowState" = 'queued' AND job.url = $7
      AND (event.data->>'workerTaskId' = $6 OR event.data->>'receiptId' = $8
        OR event.data->>'approvalId' = $8 OR event.data->>'fillTurnId' = $5) LIMIT 2`,
  [applicationTaskId, userId, jobId, sessionId, fillTurnId, workerTaskId, applyUrl, receiptId]))
  return event?.actor === "user" && event.body === "User approved this job for background submission."
    && isDeepStrictEqual(event.data, { ...identity, approvalId: receiptId, workerTaskId })
}

async function readPublishedIntent(client, identity, workerTaskId, digest) {
  const id = `application-submit-outbox-${digest}`
  const key = `application-submit:${digest}`
  const { sessionId, applicationTaskId, fillTurnId, receiptId } = identity
  const row = only(await client.query(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload",
      ("publishedAt" IS NOT NULL AND "lastError" IS NULL AND "attemptCount" > 0) AS "published"
    FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = $2 AND (
      "id" = $3 OR "idempotencyKey" = $4 OR "payload"->>'workerTaskId' = $5 OR "payload"->>'receiptId' = $6
      OR ("payload"->>'applicationTaskId' = $7 AND "payload"->>'fillTurnId' = $8)) LIMIT 2`,
  [sessionId, TOPIC, id, key, workerTaskId, receiptId, applicationTaskId, fillTurnId]))
  if (!row || row.published !== true || row.id !== id || row.topic !== TOPIC
    || row.aggregateId !== sessionId || row.idempotencyKey !== key) return null

  const submitPayload = { ...identity, operation: "submit", applyUrl: REVIEWED_MULTIPART_URL, personaId: "server-side", resumePath: "" }
  if (!isDeepStrictEqual(row.payload, { ...identity, workerTaskId, submitPayload })) return null
  Object.freeze(row.payload.submitPayload)
  return Object.freeze(row.payload)
}

async function readPublishedPrivateIntent(client, identity, workerTaskId, sourceTurnId, artifactHash, applyUrl, digest) {
  const scope = { userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId,
    fillTurnId: identity.fillTurnId, applicationTaskId: identity.applicationTaskId, jobId: identity.jobId,
    approvalId: identity.receiptId, constraintHash: identity.constraintHash, workerTaskId, executionId: `fixture:${digest}` }
  if (!await lockCompletedFillPrivateSource(client, scope)) return null
  const source = only(await client.query(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount", "lastError"
    FROM "agent_outbox" WHERE "id" = $1 AND "aggregateId" = $2 AND "topic" = $3 LIMIT 2`,
  [`application-submit-outbox-${digest}`, identity.sessionId, COMPLETED_FILL_DISPATCH_TOPIC]))
  if (!source || !(source.publishedAt instanceof Date) || !Number.isSafeInteger(source.attemptCount)
    || source.attemptCount !== 1 || source.lastError !== null
    || !matchesCompletedFillPrivateOutbox({ id: source.id, topic: source.topic, aggregateId: source.aggregateId,
      idempotencyKey: source.idempotencyKey, payload: source.payload }, { ...identity, workerTaskId }, applyUrl)) return null
  const keys = completedFillDispatchKeys({ userId: identity.userId, sessionId: identity.sessionId, fillTurnId: identity.fillTurnId,
    applicationTaskId: identity.applicationTaskId, jobId: identity.jobId, approvalId: identity.receiptId,
    constraintHash: identity.constraintHash, workerTaskId, sourceTurnId, artifactHash }, 1)
  if (!keys) return null
  const dispatch = await readCompletedFillDispatchStateWithClient(client, { scope: {
    userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId, fillTurnId: identity.fillTurnId,
    applicationTaskId: identity.applicationTaskId, jobId: identity.jobId, approvalId: identity.receiptId,
    constraintHash: identity.constraintHash, workerTaskId,
  }, ledgerId: keys.ledgerId, outboxId: keys.outboxId, sourceTurnId, artifactHash, generation: 1,
  dispatchKey: keys.dispatchKey, queueJobId: keys.queueJobId, sourceOutboxId: keys.sourceOutboxId,
  sourceIdempotencyKey: keys.sourceIdempotencyKey })
  if (dispatch?.executionState !== "queued" || dispatch.dispatchState !== "published" || !dispatch.sourcePublished) return null
  Object.freeze(source.payload.submitPayload)
  return Object.freeze({ ...source.payload, dispatchTopic: COMPLETED_FILL_DISPATCH_TOPIC })
}

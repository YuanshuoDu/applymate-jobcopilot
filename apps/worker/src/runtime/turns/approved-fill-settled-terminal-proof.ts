import { createHash } from "node:crypto"
import type { AgentApproval } from "@jobcopilot/agent-protocol"
import { matchesApplyTaskSubmitPayload, parseReviewedApplicationFillBrowserStartEvent } from "@jobcopilot/shared"
import type { PoolClient } from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection } from "../../db/reviewed-application-submit-material.js"
import { ApplicationSubmitFenceError, lockApplicationSubmitFence,
  matchesExactApplicationSubmitTerminalProof, type ApplicationSubmitIdentity } from "../../queue/application-submit-fence.js"
import { readCompletedReviewedFillFiller, readSettledApprovedFillDependencyPark } from "../../queue/settled-approved-fill-dependency-park.js"
import { ApprovalStoreError } from "../approval/types.js"
import type { TurnLease } from "./lease.js"
type Row = Record<string, unknown>; type ApprovalInspector = Readonly<{ inspectSubmissionInTransaction(client: PoolClient, id: string, expected: ApplicationSubmitIdentity, now?: Date): Promise<AgentApproval | null> }>
export type ApprovedFillSettledTerminalProof = Readonly<{
  schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1"
  userId: string; sessionId: string; fillTurnId: string; rootTaskId: string; applicationTaskId: string; jobId: string
  turnOwnerId: string; turnLeaseVersion: number; turnLeaseStartedAt: string; turnLeaseExpiresAt: string; rootAttemptCount: number
  fillerTaskId: string; fillerAttemptCount: number; sourceTurnId: string; sourceGraphRevision: number; sourceRootTaskId: string
  writerTaskId: string; reviewerTaskId: string; reviewerToolCallId: string; reviewHash: string; reviewedArtifactId: string
  reviewedArtifactVersion: number; reviewedContentHash: string; sourceDigest: string; artifactHash: string; approvalId: string
  approvalRevision: number; approvalScopeHash: string; approvalConsumedAt: string; materialHash: string; answersHash: string
  workerTaskId: string; outboxId: string; submissionAttemptId: string; outboxPublishedAt: string; queuedEventId: string
  executionId: string; startedEventId: string; settledEventId: string; terminalEventId: string
  terminalState: "completed"; attemptsMade: number; attempts: number; submittedResponsePresent: true
}>
type Input = Readonly<{ lease: TurnLease; rootTaskId: string; applicationTaskId: string; approvalId: string; approvals: ApprovalInspector; onTerminalObservation?: (event: Readonly<Row>) => void; expectedTurnRevision?: number }>
const HEX = /^[a-f0-9]{64}$/; const EVENT_TYPES = ["submission_queued", "submission_execution_started", "submission_execution_settled", "submission_terminal_observed", "reviewed_application_fill_browser_started"]
export const parkedSettledFillProof = Symbol("parkedSettledFillProof")
/** The private parked read only nominates. Terminal admission must reread the running Root. */
export function readApprovedFillSettledTerminalProof(client: PoolClient, input: Input, parked?: typeof parkedSettledFillProof): Promise<ApprovedFillSettledTerminalProof | null> {
  return readProof(client, input, parked === parkedSettledFillProof ? "parked" : "active")
}
/** Expired recovery may stage only after this same canonical reader proves durable submission. */
export function readExpiredActiveReviewedFillSubmittedProof(client: PoolClient, input: Input & { expectedTurnRevision: number }): Promise<ApprovedFillSettledTerminalProof | null> { return Number.isSafeInteger(input.expectedTurnRevision) && input.expectedTurnRevision >= 0 ? readProof(client, input, "expired") : Promise.resolve(null) }
type ProofMode = "active" | "parked" | "expired"; async function readProof(client: PoolClient, input: Input, mode: ProofMode): Promise<ApprovedFillSettledTerminalProof | null> {
  const { lease, rootTaskId, applicationTaskId, approvalId } = input
  if (![lease.userId, lease.sessionId, lease.turnId, lease.ownerId, rootTaskId, applicationTaskId, approvalId].every(validId)
    || !Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1 || !validDate(lease.leaseStartedAt) || !validDate(lease.leaseExpiresAt)) return null
  await acquireSourceMaterialFence(client, [lease.userId])
  const hint = await client.query<Row>(`SELECT "id", "userId", "jobId", "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId"
    FROM "application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "fillTurnId"=$4
      AND "fillTurnSessionId"=$3 AND "fillTurnUserId"=$2 LIMIT 2`, [applicationTaskId, lease.userId, lease.sessionId, lease.turnId])
  const taskHint = hint.rows[0]
  if (hint.rows.length !== 1 || !taskHint || taskHint.id !== applicationTaskId || taskHint.userId !== lease.userId
    || taskHint.sessionId !== lease.sessionId || taskHint.fillTurnId !== lease.turnId || taskHint.fillTurnSessionId !== lease.sessionId
    || taskHint.fillTurnUserId !== lease.userId || !validId(taskHint.jobId)) return null
  const identityBase = { applicationTaskId, userId: lease.userId, jobId: taskHint.jobId, sessionId: lease.sessionId, fillTurnId: lease.turnId, approvalId }
  const attemptHint = await client.query<Row>(`SELECT "receiptId", "userId", "jobId", "constraintHash" FROM "submission_attempt"
    WHERE "receiptId"=$1 AND "userId"=$2 AND "jobId"=$3 LIMIT 2`, [approvalId, lease.userId, taskHint.jobId])
  const hintAttempt = attemptHint.rows[0], constraintHash = hintAttempt?.constraintHash
  if (attemptHint.rows.length !== 1 || hintAttempt?.receiptId !== approvalId || hintAttempt.userId !== lease.userId
    || hintAttempt.jobId !== taskHint.jobId || typeof constraintHash !== "string" || !HEX.test(constraintHash)) return null
  const identity: ApplicationSubmitIdentity = { ...identityBase, constraintHash }
  try { if (await lockApplicationSubmitFence(client, identity) !== "current") return null }
  catch (error: unknown) { if (error instanceof ApplicationSubmitFenceError) return null; throw error }
  const scope = await readLockedScope(client, input, identity, mode)
  if (!scope) return null
  const selection = await readReviewedApplicationSubmitSelection(client, identity)
  if (selection.kind !== "selected") return null
  const expectedWorkerTaskId = submitWorkerTaskId(identity)
  const fillerEvents = await client.query<Row>(`SELECT "id", "type", "actor", "body", "data", "createdAt" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type" IN (${EVENT_TYPES.map((_, i) => `$${i + 6}`).join(",")}) AND (
      ("type"='reviewed_application_fill_browser_started' AND "data"->>'fillerTaskId'=$2 AND "data"->>'attemptCount'=$3)
      OR ("type"<>'reviewed_application_fill_browser_started' AND ("data"->>'approvalId'=$4 OR "data"->>'receiptId'=$4 OR "data"->>'workerTaskId'=$5))) LIMIT 12`,
  [applicationTaskId, scope.fillerTaskId, String(scope.fillerAttemptCount), approvalId, expectedWorkerTaskId, ...EVENT_TYPES])
  const events = exactEventSet(fillerEvents.rows, scope, identity, selection.sourceTurnId)
  if (!events) return null
  const attempts = await client.query<Row>(`SELECT "id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state", "responseRef", "errorCode", "createdAt", "updatedAt"
    FROM "submission_attempt" WHERE "receiptId"=$1 AND "userId"=$2 AND "jobId"=$3 AND "constraintHash"=$4 FOR UPDATE`,
  [approvalId, lease.userId, identity.jobId, constraintHash])
  const attempt = attempts.rows[0]
  const attemptCreatedAt = date(attempt?.createdAt), attemptUpdatedAt = date(attempt?.updatedAt)
  if (attempts.rows.length !== 1 || !attempt || !validId(attempt.id) || attempt.state !== "submitted"
    || attempt.responseRef !== `application:${applicationTaskId}` || attempt.errorCode !== null || typeof attempt.artifactHash !== "string" || !HEX.test(attempt.artifactHash)
    || !attemptCreatedAt || !attemptUpdatedAt || attemptCreatedAt > attemptUpdatedAt || attemptUpdatedAt > scope.checkedAt
    || attempt.receiptId !== approvalId || attempt.constraintHash !== constraintHash || attempt.userId !== lease.userId || attempt.jobId !== identity.jobId) return null
  let approval: AgentApproval | null
  try { approval = await input.approvals.inspectSubmissionInTransaction(client, approvalId, identity, scope.checkedAt) }
  catch (error: unknown) { if (error instanceof ApprovalStoreError && ["approval_not_found", "approval_scope_mismatch", "approval_integrity_error", "approval_expired", "approval_not_approved"].includes(error.code)) return null; throw error }
  if (!approval || approval.status !== "consumed") return null
  const approvalConsumedAt = date(approval.consumedAt), approvalDecidedAt = date(approval.decidedAt)
  if (!approvalConsumedAt || !approvalDecidedAt
    || approval.scopeHash !== constraintHash || approval.scope.userId !== lease.userId || approval.scope.sessionId !== lease.sessionId
    || approval.scope.turnId !== lease.turnId || approval.scope.jobId !== identity.jobId || approval.scope.action !== "submit_application"
    || approval.scope.toolCallId !== `application-submit:${applicationTaskId}` || approval.scope.resourceHash !== attempt.artifactHash
    || !HEX.test(approval.scope.materialHash) || !HEX.test(approval.scope.answersHash)) return null
  const material = await readReviewedApplicationSubmitMaterial({ client, identity, sourceTurnId: selection.sourceTurnId,
    approval: { ...approval.scope, payload: approval.payload }, currentSource: false })
  if (!material || material.artifactHash !== attempt.artifactHash || material.artifactHash !== approval.scope.resourceHash) return null
  const outbox = await readPublishedOutbox(client, scope, identity, approvalId)
  if (!outbox || !matchesEventTimeline(events, outbox, scope.checkedAt)) return null
  const start = events.started.data as Row, terminal = events.terminal.data as Row, sourceProof = events.browser.proof
  input.onTerminalObservation?.({ id: events.terminal.id, taskId: applicationTaskId, type: "submission_terminal_observed",
    actor: events.terminal.actor, body: events.terminal.body, data: { ...terminal }, createdAt: new Date(events.terminal.createdAt.getTime()) })
  return Object.freeze({
    schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1", userId: lease.userId, sessionId: lease.sessionId,
    fillTurnId: lease.turnId, rootTaskId, applicationTaskId, jobId: identity.jobId, turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion,
    turnLeaseStartedAt: lease.leaseStartedAt.toISOString(), turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), rootAttemptCount: scope.rootAttemptCount,
    fillerTaskId: events.fillerTaskId, fillerAttemptCount: events.fillerAttemptCount, sourceTurnId: selection.sourceTurnId, sourceGraphRevision: sourceProof.graphRevision,
    sourceRootTaskId: sourceProof.rootTaskId, writerTaskId: sourceProof.writerTaskId, reviewerTaskId: sourceProof.reviewerTaskId,
    reviewerToolCallId: sourceProof.reviewerToolCallId, reviewHash: sourceProof.reviewHash, reviewedArtifactId: sourceProof.artifactId,
    reviewedArtifactVersion: sourceProof.version, reviewedContentHash: sourceProof.contentHash, sourceDigest: sourceProof.sourceDigest,
    artifactHash: material.artifactHash, approvalId, approvalRevision: approval.scope.revision, approvalScopeHash: approval.scopeHash,
    approvalConsumedAt: approvalConsumedAt.toISOString(), materialHash: approval.scope.materialHash,
    answersHash: approval.scope.answersHash, workerTaskId: outbox.workerTaskId, outboxId: outbox.id, submissionAttemptId: attempt.id,
    outboxPublishedAt: outbox.publishedAt.toISOString(), queuedEventId: events.queued.id, executionId: String(start.executionId),
    startedEventId: events.started.id, settledEventId: events.settled.id, terminalEventId: events.terminal.id,
    terminalState: "completed", attemptsMade: Number(terminal.attemptsMade), attempts: Number(terminal.attempts), submittedResponsePresent: true,
  })
}
type Scope = Readonly<{ checkedAt: Date; rootAttemptCount: number; fillerTaskId: string; fillerAttemptCount: number; task: Row; job: Row }>; async function readLockedScope(client: PoolClient, input: Input, identity: ApplicationSubmitIdentity, mode: ProofMode): Promise<Scope | null> {
  const { lease, rootTaskId } = input
  const turns = await client.query<Row>(`WITH wall_clock AS MATERIALIZED (SELECT clock_timestamp() AS "at")
    SELECT turn."id", turn."source", turn."executionMode", turn."status", turn."rootTaskId", turn."leaseOwnerId", turn."leaseVersion", turn."revision",
      turn."leaseStartedAt", turn."leaseExpiresAt", session."status" AS "sessionStatus", wall_clock."at" AS "checkedAt",
      NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=turn."sessionId" AND stopped."turnId"=turn."id" AND stopped."type"='turn.interrupted') AS "notStopped",
      NOT EXISTS (SELECT 1 FROM "agent_events" AS pause WHERE pause."sessionId"=turn."sessionId" AND pause."turnId"=turn."id" AND pause."type"='session.pause_requested'
        AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed WHERE resumed."sessionId"=pause."sessionId" AND resumed."turnId"=pause."turnId"
          AND resumed."type"='session.resume_requested' AND resumed."sequence">pause."sequence")) AS "notPaused"
    FROM wall_clock JOIN "agent_turns" AS turn ON turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3
    JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"`,
  [lease.turnId, lease.sessionId, lease.userId])
  const turn = turns.rows[0], checkedAt = date(turn?.checkedAt)
  const expiry = date(turn?.leaseExpiresAt), expired = mode === "expired", parked = mode === "parked"
  if (turns.rows.length !== 1 || !turn || !checkedAt || turn.id !== lease.turnId || turn.rootTaskId !== rootTaskId
    || turn.source !== "user" || (turn.executionMode !== "canonical_task_graph" && turn.executionMode !== null)
    || turn.status !== "in_progress" || !["running", "waiting_for_user", "completed"].includes(String(turn.sessionStatus))
    || expired && turn.sessionStatus !== "running"
    || turn.leaseOwnerId !== lease.ownerId || Number(turn.leaseVersion) !== lease.leaseVersion || turn.notStopped !== true || turn.notPaused !== true
    || expired && Number(turn.revision) !== input.expectedTurnRevision
    || !sameDate(turn.leaseStartedAt, lease.leaseStartedAt) || !sameDate(turn.leaseExpiresAt, lease.leaseExpiresAt)
    || (expired ? !expiry || expiry > checkedAt : !future(turn.leaseExpiresAt, checkedAt))) return null
  const roots = await client.query<Row>(`SELECT root."id", root."status", root."leaseOwner", root."attemptCount", root."leaseExpiresAt", root."result",
      root."interruptRequestedAt", root."completedAt", root."closedAt", root."nextAttemptAt", root."failureReason"
    FROM "sub_agent_tasks" AS root JOIN "agent_turns" AS turn ON turn."id"=root."turnId" AND turn."sessionId"=root."sessionId"
    WHERE root."id"=$1 AND root."sessionId"=$2 AND root."turnId"=$3 AND root."rootTaskId"=$1 AND root."parentTaskId" IS NULL
      AND turn."userId"=$4 AND root."role"='orchestrator' AND root."taskType"='root' AND root."depth"=0 FOR SHARE OF root`,
  [rootTaskId, lease.sessionId, lease.turnId, lease.userId])
  const root = roots.rows[0]
  if (roots.rows.length !== 1 || !root || root.id !== rootTaskId || Number(root.attemptCount) !== 1
    || root.interruptRequestedAt != null || root.completedAt != null || root.closedAt != null || root.nextAttemptAt != null || root.failureReason != null) return null
  if (parked ? !["waiting_for_user", "waiting"].includes(String(root.status)) || root.leaseOwner !== null || root.leaseExpiresAt !== null
    : root.status !== "running" || root.leaseOwner !== lease.ownerId || !sameDate(root.leaseExpiresAt, lease.leaseExpiresAt)) return null
  const filler = await readCompletedReviewedFillFiller(client, lease.sessionId, lease.turnId, rootTaskId)
  if (!filler) return null
  // The terminal rebind preserves the original Root result, so the running read proves the same dependency again.
  if (root.status === "waiting" || !parked && object(root.result)?.status === "waiting_for_dependency") {
    const dependency = await readSettledApprovedFillDependencyPark(client, { ...identity, rootTaskId }, root.result)
    if (!dependency || dependency.fillerTaskId !== filler.id || dependency.fillerAttemptCount !== filler.attemptCount) return null
  }
  const rows = await client.query<Row>(`SELECT app."id", app."userId", app."jobId", app."sessionId", app."fillTurnId", app."fillTurnSessionId", app."fillTurnUserId",
      app."workerTaskId", app."status", app."checkpoint", app."completedAt", app."error", app."question",
      job."status" AS "jobStatus", job."workflowState", job."appliedAt", job."url"
    FROM "application_tasks" AS app JOIN "Job" AS job ON job."id"=app."jobId" AND job."userId"=app."userId"
    WHERE app."id"=$1 AND app."userId"=$2 AND app."jobId"=$3 AND app."sessionId"=$4 AND app."fillTurnId"=$5
      AND app."fillTurnSessionId"=$4 AND app."fillTurnUserId"=$2 LIMIT 2`,
  [identity.applicationTaskId, identity.userId, identity.jobId, identity.sessionId, identity.fillTurnId])
  const row = rows.rows[0]
  if (rows.rows.length !== 1 || !row || row.id !== identity.applicationTaskId || row.userId !== identity.userId
    || row.jobId !== identity.jobId || row.sessionId !== identity.sessionId || row.fillTurnId !== identity.fillTurnId
    || row.fillTurnSessionId !== identity.sessionId || row.fillTurnUserId !== identity.userId
    || row.status !== "submitted" || row.checkpoint !== "submission_verified"
    || !validId(row.workerTaskId) || !date(row.completedAt) || row.error != null || row.question != null
    || row.jobStatus !== "applied" || row.workflowState !== "submitted" || !date(row.appliedAt) || typeof row.url !== "string") return null
  try { if (new URL(row.url.trim()).protocol !== "https:") return null } catch { return null }
  return { checkedAt, rootAttemptCount: 1, fillerTaskId: filler.id, fillerAttemptCount: Number(filler.attemptCount), task: row, job: row }
}
type Event = Readonly<{ id: string; actor: unknown; body: unknown; data: unknown; createdAt: Date; parsed: Row }>
type EventSet = Readonly<{ fillerTaskId: string; fillerAttemptCount: number; queued: Event; started: Event; settled: Event; terminal: Event; browser: NonNullable<ReturnType<typeof parseReviewedApplicationFillBrowserStartEvent>> }>
function exactEventSet(rows: Row[], scope: Scope, identity: ApplicationSubmitIdentity, sourceTurnId: string): EventSet | null {
  if (rows.length !== EVENT_TYPES.length) return null
  const events = new Map<string, Event>()
  for (const row of rows) {
    const type = row.type
    if (typeof type !== "string" || !EVENT_TYPES.includes(type) || events.has(type) || !validId(row.id)) return null
    const data = object(row.data), createdAt = date(row.createdAt)
    if (!data || !createdAt || createdAt > scope.checkedAt) return null
    events.set(type, { id: row.id, actor: row.actor, body: row.body, data: row.data, createdAt, parsed: data })
  }
  const queued = events.get("submission_queued")!, started = events.get("submission_execution_started")!
  const settled = events.get("submission_execution_settled")!, terminal = events.get("submission_terminal_observed")!
  const browserEvent = events.get("reviewed_application_fill_browser_started")!
  const browser = browserEvent.actor === "worker" ? parseReviewedApplicationFillBrowserStartEvent(browserEvent.data) : null
  if (!browser || !validId(browser.fillerTaskId) || !Number.isSafeInteger(browser.attemptCount) || browser.attemptCount < 1
    || browser.userId !== identity.userId || browser.sessionId !== identity.sessionId || browser.fillTurnId !== identity.fillTurnId
    || browser.applicationTaskId !== identity.applicationTaskId || browser.jobId !== identity.jobId || browser.proof.sourceTurnId !== sourceTurnId
    || browserEvent.body !== "Reviewed application material bound to browser-start attempt.") return null
  const wrapper = exact(queued.parsed, "applicationTaskId,approvalId,constraintHash,fillTurnId,jobId,receiptId,sessionId,userId,workerTaskId")
  const intent = { applicationTaskId: identity.applicationTaskId, approvalId: identity.approvalId, receiptId: identity.approvalId,
    constraintHash: identity.constraintHash, fillTurnId: identity.fillTurnId, jobId: identity.jobId,
    sessionId: identity.sessionId, userId: identity.userId }
  if (queued.actor !== "user" || queued.body !== "User approved this job for background submission."
    || !wrapper || !sameIdentity(wrapper, intent)) return null
  const start = exact(started.parsed, "applicationTaskId,approvalId,constraintHash,executionId,fillTurnId,jobId,sessionId,userId,workerTaskId")
  const finish = exact(settled.parsed, "applicationTaskId,approvalId,constraintHash,executionId,fillTurnId,jobId,sessionId,userId,workerTaskId")
  const executionIdentity = { applicationTaskId: identity.applicationTaskId, approvalId: identity.approvalId,
    constraintHash: identity.constraintHash, fillTurnId: identity.fillTurnId, jobId: identity.jobId,
    sessionId: identity.sessionId, userId: identity.userId }
  if (started.actor !== "worker" || started.body !== "Submit execution started" || settled.actor !== "worker" || settled.body !== "Submit execution settled"
    || !start || !finish || !sameIdentity(start, executionIdentity) || !sameIdentity(finish, executionIdentity)
    || !validId(start.executionId) || finish.executionId !== start.executionId) return null
  const terminalData = exact(terminal.parsed, "applicationTaskId,approvalId,attempts,attemptsMade,constraintHash,fillTurnId,jobId,receiptId,sessionId,terminalState,userId,workerTaskId")
  if (terminal.actor !== "worker" || terminal.body !== "Worker observed a final terminal submit delivery" || !terminalData
    || !sameIdentity(terminalData, { ...intent, terminalState: "completed" })
    || !matchesExactApplicationSubmitTerminalProof(terminalData, { ...identity, workerTaskId: String(start.workerTaskId), receiptId: identity.approvalId })
    || terminalData.terminalState !== "completed" || browser.fillerTaskId !== scope.fillerTaskId || browser.attemptCount !== scope.fillerAttemptCount) return null
  return { fillerTaskId: scope.fillerTaskId, fillerAttemptCount: scope.fillerAttemptCount, queued, started, settled, terminal, browser }
}
type Outbox = Readonly<{ id: string; workerTaskId: string; publishedAt: Date; createdAt: Date }>
async function readPublishedOutbox(client: PoolClient, scope: Scope, identity: ApplicationSubmitIdentity, approvalId: string): Promise<Outbox | null> {
  const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, approvalId])).digest("hex")
  const workerTaskId = `apply-submit-${digest}`, idempotencyKey = `application-submit:${digest}`, outboxId = `application-submit-outbox-${digest}`
  const result = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "createdAt", "attemptCount"
    FROM "agent_outbox" WHERE "idempotencyKey"=$1 OR "id"=$2 LIMIT 2`, [idempotencyKey, outboxId])
  const row = result.rows[0], payload = exact(row?.payload, "applicationTaskId,constraintHash,fillTurnId,jobId,receiptId,sessionId,submitPayload,userId,workerTaskId")
  const submit = exact(payload?.submitPayload, "applicationTaskId,applyUrl,constraintHash,fillTurnId,jobId,operation,personaId,receiptId,resumePath,sessionId,userId")
  const applyUrl = typeof scope.job.url === "string" ? scope.job.url : ""
  const expected = { applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
    sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, receiptId: identity.approvalId, constraintHash: identity.constraintHash }
  const publishedAt = date(row?.publishedAt), createdAt = date(row?.createdAt)
  if (result.rows.length !== 1 || !row || !payload || !submit || !publishedAt || !createdAt || row.id !== outboxId
    || row.topic !== "application.submit.dispatch" || row.aggregateId !== identity.sessionId || row.idempotencyKey !== idempotencyKey) return null
  if (!Number.isSafeInteger(row.attemptCount) || Number(row.attemptCount) < 1 || payload.workerTaskId !== workerTaskId
    || scope.task.workerTaskId !== workerTaskId || !sameIdentity(payload, { ...expected, workerTaskId })
    || !matchesApplyTaskSubmitPayload(submit, expected) || !matchesSubmitPayloadKeys(submit)
    || submit.applyUrl !== applyUrl || submit.personaId !== "server-side" || submit.resumePath !== "" || submit.operation !== "submit"
    || createdAt > publishedAt || publishedAt > scope.checkedAt) return null
  return { id: outboxId, workerTaskId, publishedAt, createdAt }
}
function matchesEventTimeline(events: EventSet, outbox: Outbox, checkedAt: Date): boolean {
  return events.started.createdAt <= events.settled.createdAt && events.settled.createdAt <= events.terminal.createdAt
    && events.started.parsed.executionId === events.settled.parsed.executionId
    && events.started.parsed.workerTaskId === outbox.workerTaskId && events.terminal.parsed.workerTaskId === outbox.workerTaskId
    && events.queued.parsed.workerTaskId === outbox.workerTaskId && events.terminal.createdAt <= checkedAt
}
function submitWorkerTaskId(identity: ApplicationSubmitIdentity): string { return `apply-submit-${createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.approvalId])).digest("hex")}` }
function matchesSubmitPayloadKeys(value: Row): boolean {
  const keys = ["applicationTaskId", "jobId", "userId", "applyUrl", "personaId", "resumePath", "operation", "sessionId", "fillTurnId", "receiptId", "constraintHash"]
  if (Object.hasOwn(value, "coverLetterPath")) keys.push("coverLetterPath")
  if (Object.hasOwn(value, "dryRun")) keys.push("dryRun")
  return Object.keys(value).sort().join(",") === keys.sort().join(",")
}
function sameIdentity(value: Row, expected: Row): boolean { return Object.entries(expected).every(([key, item]) => value[key] === item) } function exact(value: unknown, keys: string): Row | null { const row = object(value); return row && Object.keys(row).sort().join(",") === keys ? row : null }
function object(value: unknown): Row | null { const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value; if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null; try { return Object.getPrototypeOf(parsed) === Object.prototype ? parsed as Row : null } catch { return null } }
function validId(value: unknown): value is string { return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value) }
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) } function date(value: unknown): Date | null { const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null; return parsed && validDate(parsed) ? parsed : null }
function sameDate(value: unknown, expected: Date): boolean { const parsed = date(value); return !!parsed && parsed.getTime() === expected.getTime() } function future(value: unknown, now: Date): boolean { const parsed = date(value); return !!parsed && parsed > now }

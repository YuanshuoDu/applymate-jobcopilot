import type { PoolClient } from "pg"
import { isValidApplicationSubmitTerminalObservation, matchesExactApplicationSubmitTerminalProof } from "../../queue/application-submit-fence.js"
import { ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC, type ActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import type { LeasePool } from "./lease.js"
import { withTransaction } from "./recovery-scanner-common.js"

type Row = Record<string, unknown>
export type ActiveReviewedFillDispatchNomination = Readonly<{ sessionId: string; turnId: string }>
const TERMINAL_BODY = "Worker observed a final terminal submit delivery"
const TERMINAL_KEYS = ["applicationTaskId", "approvalId", "attempts", "attemptsMade", "constraintHash", "fillTurnId", "jobId",
  "receiptId", "sessionId", "terminalState", "userId", "workerTaskId"].sort()

/** Bounded discovery only: the transaction-bound verifier below grants staging eligibility. */
export async function listActiveReviewedFillDispatchNominations(
  pool: LeasePool, limit: number,
): Promise<ActiveReviewedFillDispatchNomination[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Active reviewed Fill scan limit must be positive")
  return withTransaction(pool, async client => {
    const result = await client.query<ActiveReviewedFillDispatchNomination>(`SELECT turn."sessionId",turn."id" AS "turnId"
      FROM "agent_outbox" AS reclaim
      JOIN "agent_turns" AS turn ON turn."id"=reclaim."payload"->>'turnId' AND turn."sessionId"=reclaim."aggregateId"
      JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
      JOIN "application_tasks" AS app ON app."id"=reclaim."payload"->>'applicationTaskId'
        AND app."userId"=turn."userId" AND app."sessionId"=turn."sessionId" AND app."fillTurnId"=turn."id"
        AND app."fillTurnSessionId"=turn."sessionId" AND app."fillTurnUserId"=turn."userId"
        AND app."workerTaskId"=reclaim."payload"->>'workerTaskId'
      JOIN "Job" AS job ON job."id"=app."jobId" AND job."userId"=app."userId"
      WHERE reclaim."topic"=$1 AND reclaim."payload"->>'schemaVersion'='agent-harness.v2.active-reviewed-fill-reclaim.v1'
        AND left(reclaim."idempotencyKey",length('active-reviewed-fill-reclaim:v1:' || turn."id" || ':'))
          = 'active-reviewed-fill-reclaim:v1:' || turn."id" || ':'
        AND reclaim."payload"->>'sessionId'=turn."sessionId" AND reclaim."payload"->>'userId'=turn."userId"
        AND reclaim."payload"->>'fillTurnId'=turn."id" AND reclaim."payload"->>'jobId'=app."jobId"
        AND reclaim."payload"->>'workerTaskId'=app."workerTaskId" AND reclaim."payload"->>'queuedStatus'='queued'
        AND reclaim."payload"->>'queuedLeaseVersion'=turn."leaseVersion"::text
        AND reclaim."payload"->>'queuedRevision'=turn."revision"::text
        AND turn."status"='queued' AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL
        AND turn."leaseExpiresAt" IS NULL AND turn."completedAt" IS NULL AND turn."source"='user'
        AND turn."executionMode"='canonical_task_graph' AND ${RUNNABLE_SESSION}
        AND app."status"='submitted' AND app."checkpoint"='submission_verified' AND app."completedAt" IS NOT NULL
        AND app."error" IS NULL AND app."question" IS NULL
        AND job."status"='applied' AND job."workflowState"='submitted' AND job."appliedAt" IS NOT NULL
        AND EXISTS (SELECT 1 FROM "submission_attempt" AS attempt WHERE attempt."receiptId"=reclaim."payload"->>'approvalId'
          AND attempt."userId"=turn."userId" AND attempt."jobId"=app."jobId"
          AND attempt."constraintHash"=reclaim."payload"->>'constraintHash' AND attempt."artifactHash"=reclaim."payload"->>'artifactHash'
          AND attempt."state"='submitted' AND attempt."responseRef"='application:' || app."id" AND attempt."errorCode" IS NULL)
        AND EXISTS (SELECT 1 FROM "application_task_events" AS terminal WHERE terminal."taskId"=app."id"
          AND terminal."type"='submission_terminal_observed' AND terminal."actor"='worker'
          AND terminal."body"='Worker observed a final terminal submit delivery'
          AND terminal."data"->>'approvalId'=reclaim."payload"->>'approvalId'
          AND terminal."data"->>'receiptId'=reclaim."payload"->>'approvalId'
          AND terminal."data"->>'workerTaskId'=app."workerTaskId"
          AND terminal."data"->>'terminalState'='completed')
        AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=turn."sessionId"
          AND stopped."turnId"=turn."id" AND stopped."type"='turn.interrupted')
        AND NOT EXISTS (SELECT 1 FROM "agent_events" AS pause WHERE pause."sessionId"=turn."sessionId"
          AND pause."turnId"=turn."id" AND pause."type"='session.pause_requested' AND NOT EXISTS
            (SELECT 1 FROM "agent_events" AS resume WHERE resume."sessionId"=pause."sessionId"
              AND resume."turnId"=pause."turnId" AND resume."type"='session.resume_requested' AND resume."sequence">pause."sequence"))
        AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS stop WHERE stop."idempotencyKey"='agent-task-graph-stop:' || turn."sessionId" || ':' || turn."id")
        AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS link WHERE link."idempotencyKey"='active-reviewed-fill-dispatch-link:v1:' || reclaim."id")
      ORDER BY reclaim."createdAt" ASC,reclaim."id" ASC LIMIT $2`, [ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC, limit])
    return result.rows.filter(row => validId(row.sessionId) && validId(row.turnId))
  })
}

/** Revalidates the submitted result after source→Session→Turn locks and before link reservation. */
export async function hasVerifiedActiveReviewedFillSubmission(
  client: PoolClient, receipt: ActiveReviewedFillReclaimReceipt,
): Promise<boolean> {
  if (!validReceiptScope(receipt)) return false
  const session = await client.query<Row>(`SELECT session."id",session."userId" FROM "agent_sessions" AS session
    WHERE session."id"=$1 AND session."userId"=$2 AND ${RUNNABLE_SESSION} FOR UPDATE`, [receipt.sessionId, receipt.userId])
  if (session.rows.length !== 1 || session.rows[0]?.id !== receipt.sessionId || session.rows[0]?.userId !== receipt.userId) return false
  const turns = await client.query<Row>(`SELECT turn."id",turn."status",turn."source",turn."executionMode",turn."rootTaskId",
      turn."leaseOwnerId",turn."leaseStartedAt",turn."leaseExpiresAt",turn."leaseVersion",turn."revision",turn."completedAt",
      NOT EXISTS (SELECT 1 FROM "agent_events" stopped WHERE stopped."sessionId"=turn."sessionId"
        AND stopped."turnId"=turn."id" AND stopped."type"='turn.interrupted') AS "notStopped",
      NOT EXISTS (SELECT 1 FROM "agent_events" pause WHERE pause."sessionId"=turn."sessionId" AND pause."turnId"=turn."id"
        AND pause."type"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM "agent_events" resume
          WHERE resume."sessionId"=pause."sessionId" AND resume."turnId"=pause."turnId"
            AND resume."type"='session.resume_requested' AND resume."sequence">pause."sequence")) AS "notPaused",
      NOT EXISTS (SELECT 1 FROM "agent_outbox" stop WHERE stop."idempotencyKey"=$4) AS "notStoppedByReceipt"
    FROM "agent_turns" AS turn JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND ${RUNNABLE_SESSION} FOR UPDATE OF session,turn`,
  [receipt.turnId, receipt.sessionId, receipt.userId, `agent-task-graph-stop:${receipt.sessionId}:${receipt.turnId}`])
  const turn = turns.rows[0]
  if (turns.rows.length !== 1 || !turn || turn.status !== "queued" || turn.source !== "user" || turn.executionMode !== "canonical_task_graph"
    || turn.rootTaskId !== receipt.rootTaskId || turn.leaseOwnerId !== null || turn.leaseStartedAt !== null || turn.leaseExpiresAt !== null
    || Number(turn.leaseVersion) !== receipt.queuedLeaseVersion || Number(turn.revision) !== receipt.queuedRevision
    || turn.completedAt !== null || turn.notStopped !== true || turn.notPaused !== true || turn.notStoppedByReceipt !== true) return false
  const tasks = await client.query<Row>(`SELECT app."id",app."userId",app."sessionId",app."fillTurnId",app."fillTurnSessionId",app."fillTurnUserId",
      app."jobId",app."workerTaskId",app."status",app."checkpoint",app."completedAt",app."error",app."question",
      job."status" AS "jobStatus",job."workflowState",job."appliedAt",job."url"
    FROM "application_tasks" AS app JOIN "Job" AS job ON job."id"=app."jobId" AND job."userId"=app."userId"
    WHERE app."id"=$1 AND app."userId"=$2 AND app."sessionId"=$3 AND app."fillTurnId"=$4
      AND app."fillTurnSessionId"=$3 AND app."fillTurnUserId"=$2 AND app."jobId"=$5 AND app."workerTaskId"=$6
      AND app."status"='submitted' AND app."checkpoint"='submission_verified' AND app."completedAt" IS NOT NULL
      AND app."error" IS NULL AND app."question" IS NULL AND job."status"='applied'
      AND job."workflowState"='submitted' AND job."appliedAt" IS NOT NULL FOR SHARE OF app,job`,
  [receipt.applicationTaskId, receipt.userId, receipt.sessionId, receipt.turnId, receipt.jobId, receipt.workerTaskId])
  const task = tasks.rows[0]
  if (tasks.rows.length !== 1 || task?.id !== receipt.applicationTaskId || task.userId !== receipt.userId
    || task.sessionId !== receipt.sessionId || task.fillTurnId !== receipt.turnId || task.jobId !== receipt.jobId
    || task.workerTaskId !== receipt.workerTaskId || task.status !== "submitted" || task.checkpoint !== "submission_verified"
    || task.error != null || task.question != null || task.jobStatus !== "applied" || task.workflowState !== "submitted"
    || !validDate(task.completedAt) || !validDate(task.appliedAt)
    || typeof task.url !== "string" || !isHttps(task.url)) return false
  const attempts = await client.query<Row>(`SELECT "id","userId","jobId","receiptId","constraintHash","artifactHash","state","responseRef","errorCode"
    FROM "submission_attempt" WHERE "receiptId"=$1 AND "userId"=$2 AND "jobId"=$3 AND "constraintHash"=$4 LIMIT 2 FOR SHARE`,
  [receipt.approvalId, receipt.userId, receipt.jobId, receipt.constraintHash])
  const attempt = attempts.rows[0]
  if (attempts.rows.length !== 1 || !attempt || !validId(attempt.id) || attempt.userId !== receipt.userId || attempt.jobId !== receipt.jobId
    || attempt.receiptId !== receipt.approvalId || attempt.constraintHash !== receipt.constraintHash || attempt.artifactHash !== receipt.artifactHash
    || attempt.state !== "submitted" || attempt.responseRef !== `application:${receipt.applicationTaskId}` || attempt.errorCode !== null) return false
  const proofs = await client.query<Row>(`SELECT "id","actor","body","data","createdAt" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"='submission_terminal_observed' LIMIT 2 FOR SHARE`, [receipt.applicationTaskId])
  const event = proofs.rows[0], data = plainRecord(event?.data)
  return proofs.rows.length === 1 && validId(event?.id) && event?.actor === "worker" && event.body === TERMINAL_BODY
    && validDate(event.createdAt) && closedTerminal(data) && isValidApplicationSubmitTerminalObservation(data)
    && data.terminalState === "completed" && matchesExactApplicationSubmitTerminalProof(data, {
      applicationTaskId: receipt.applicationTaskId, userId: receipt.userId, jobId: receipt.jobId,
      sessionId: receipt.sessionId, fillTurnId: receipt.turnId, workerTaskId: receipt.workerTaskId,
      receiptId: receipt.approvalId, constraintHash: receipt.constraintHash,
    })
}

function closedTerminal(value: Row | null): value is Row {
  return !!value && Object.keys(value).sort().join("\0") === TERMINAL_KEYS.join("\0")
}
function validReceiptScope(r: ActiveReviewedFillReclaimReceipt): boolean {
  return [r.userId,r.sessionId,r.turnId,r.fillTurnId,r.applicationTaskId,r.jobId,r.workerTaskId,r.approvalId,r.rootTaskId].every(validId)
    && r.turnId === r.fillTurnId && Number.isSafeInteger(r.queuedLeaseVersion) && r.queuedLeaseVersion > 0
    && Number.isSafeInteger(r.queuedRevision) && r.queuedRevision >= 0
    && /^[a-f0-9]{64}$/.test(r.constraintHash) && /^[a-f0-9]{64}$/.test(r.artifactHash)
}
function plainRecord(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
    ? value as Row : null
}
function validId(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value === value.trim() && value.length <= 512
    && !/[\u0000-\u001f\u007f]/.test(value)
}
function validDate(value: unknown): boolean {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return date !== null && Number.isFinite(date.getTime())
}
function isHttps(value: string): boolean {
  try { return new URL(value.trim()).protocol === "https:" } catch { return false }
}

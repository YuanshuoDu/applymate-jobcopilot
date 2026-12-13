import type pg from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection } from "../../db/reviewed-application-submit-material.js"
import type { ApplicationSubmitIdentity } from "../../queue/application-submit-fence.js"
import { exactApprovedFillWait, exactQueuePhase, lockAndAcknowledge, readReviewedFillMarker,
  scopeMatches, unavailable, withWakeupTransaction, type SettledFillWakeHint } from "./settled-fill-hold.js"
import { AGENT_TURN_WAKEUP_TOPIC, date, isReviewedSubmitWakeCandidate, parseWakeup, reviewedSubmitCandidateTaskId,
  type AgentTurnWakeupPayload, type SettledFillHoldResult, validWakeId } from "./types.js"

type Client = pg.PoolClient
type Row = Record<string, unknown>
const HELD = "settled_fill_approval_held"
const BLOCKED = "settled_fill_approval_blocked"
type HoldDisposition = typeof HELD | typeof BLOCKED
function expectedReviewedFillWait(applicationTaskId: string, turnId: string) {
  const approvalId = "application-fill:" + applicationTaskId + ":" + turnId
  return {
    approvalId,
    itemId: "agent-wait:approval:" + approvalId,
    toolCallId: "application-submit:" + applicationTaskId,
  }
}
/** Processes only exact approved submit wake candidates, without resuming the Fill Turn. */
export async function runSettledFillWakeHold(client: Client, hint: SettledFillWakeHint, userId: string): Promise<SettledFillHoldResult> {
  const payload = parseWakeup(hint.payload)
  if (!payload || !isReviewedSubmitWakeCandidate(payload)) return "not_candidate"
  const { disposition } = await readLockedReviewedSubmitWake(client, payload, userId)
  const outcome = await lockAndAcknowledge(client, hint.id, hint.aggregateId, payload, disposition, userId)
  return outcome ? "acknowledged" : "skipped"
}

export async function readLockedReviewedSubmitWake(client: Client, payload: AgentTurnWakeupPayload, userId: string) {
  if (!validWakeId(userId)) throw unavailable()
  await client.query("SELECT set_config($1,$2,true)", ["app.user_id", userId])
  await acquireSourceMaterialFence(client, [userId])
  const session = await client.query<Row>(`SELECT "id","userId","status" FROM "agent_sessions"
    WHERE "id"=$1 AND "userId"=$2 FOR UPDATE`, [payload.sessionId, userId])
  const sessionRow = session.rows[0]
  if (session.rows.length !== 1 || sessionRow?.id !== payload.sessionId || sessionRow.userId !== userId) throw unavailable()
  const turn = await client.query<Row>(`SELECT turn."id",turn."source",turn."executionMode",turn."input",turn."status",turn."revision",
      turn."rootTaskId",turn."leaseOwnerId",turn."leaseExpiresAt",turn."leaseStartedAt",turn."completedAt",
      NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=turn."sessionId"
        AND stopped."turnId"=turn."id" AND stopped."type" IN ('turn.interrupt.requested','turn.interrupted')) AS "notStopped",
      NOT EXISTS (SELECT 1 FROM "agent_events" AS pause WHERE pause."sessionId"=turn."sessionId" AND pause."turnId"=turn."id"
        AND pause."type"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed
          WHERE resumed."sessionId"=pause."sessionId" AND resumed."turnId"=pause."turnId"
            AND resumed."type"='session.resume_requested' AND resumed."sequence">pause."sequence")) AS "notPaused"
    FROM "agent_turns" AS turn WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 FOR UPDATE`,
  [payload.turnId, payload.sessionId, userId])
  const t = turn.rows[0], taskId = reviewedSubmitCandidateTaskId(payload)
  const marker = readReviewedFillMarker(t?.input)
  if (turn.rows.length !== 1 || !t || !taskId || t.source !== "user"
    || t.executionMode !== "canonical_task_graph"
    || marker.kind !== "selected" || !validWakeId(t.rootTaskId)) throw unavailable()
  const parked = t.status === "waiting_for_approval" && Number(t.revision) === payload.nextTurnRevision
    && t.leaseOwnerId === null && t.leaseExpiresAt === null && t.leaseStartedAt === null && t.completedAt === null
    && t.notStopped === true && t.notPaused === true && ["running", "waiting_for_user"].includes(String(sessionRow.status))
  const root = await lockRoot(client, payload, String(t.rootTaskId), userId)
  if (!root) throw unavailable()
  const filler = await lockFiller(client, payload, String(t.rootTaskId), userId)
  if (!filler) throw unavailable()
  const app = await lockApplicationTask(client, userId, payload, taskId)
  if (!app) throw unavailable()
  const job = await lockJob(client, userId, String(app.jobId))
  if (!job) throw unavailable()
  const { approvalId, itemId } = expectedReviewedFillWait(taskId, payload.turnId)
  const itemResult = await client.query<Row>(`SELECT "id","sessionId","turnId","taskId","stepId","type","status","revision","content"
    FROM "agent_items" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 FOR UPDATE`, [itemId, payload.sessionId, payload.turnId])
  const item = itemResult.rows[0]
  const approvalResult = await client.query<Row>(`SELECT "id","userId","sessionId","turnId","taskId","jobId","type","status","title","body",
      "impact","payload","resourceHash","materialHash","answersHash","scopeHash","nonceHash","revision","expiresAt","decidedAt","consumedAt","toolCallId"
    FROM "agent_approvals" WHERE "id"=$1 FOR UPDATE`, [approvalId])
  const approval = approvalResult.rows[0]
  if (!approval || !item) throw unavailable()
  // The fifth row leaves room to detect unexpected wake history alongside the latest rotation.
  const events = await client.query<Row>(`SELECT "id","sessionId","turnId","itemId","taskId","sequence"::text AS "sequence","type",
      "actor","correlationId","causationId","idempotencyKey","payload" FROM "agent_events"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND ("type" IN ('approval.requested','approval.resolved','turn.wakeup','turn.resumed')
      OR "id"=(SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='approval.receipt_rotated'
        AND ("correlationId"=$3 OR "payload"->>'approvalId'=$3) ORDER BY "sequence" DESC LIMIT 1)) LIMIT 5 FOR SHARE`,
  [payload.sessionId, payload.turnId, approvalId])
  const exactWait = await waitAndMaterialAreExact(client, payload, userId, String(app.jobId), taskId,
    String(t.rootTaskId), marker.sourceTurnId, approval, item, events.rows, app, job)
  if (!exactWait) throw unavailable()
  if (t.notPaused !== true || sessionRow.status === "paused" || turnMayStillRun(t)
    || rootMayStillRun(root) || fillerMayStillRun(filler)) throw new Error("settled_fill_wakeup_not_ready")
  if (!parked && t.notStopped === true && !turnTerminal(t) && sessionRow.status !== "aborted" && sessionRow.status !== "archived")
    throw unavailable()
  if (!idleRoot(root) && !rootTerminal(root) && root.interruptRequestedAt === null) throw unavailable()
  if (!completedFiller(filler) && !fillerTerminal(filler) && filler.interruptRequestedAt === null) throw unavailable()
  const disposition: HoldDisposition = parked && idleRoot(root) && completedFiller(filler) ? exactWait.disposition : BLOCKED
  return { disposition, identity: exactWait.identity, root, filler, app, sourceTurnId: marker.sourceTurnId, wakeEvent: events.rows.find(row => row.type === "turn.wakeup") }
}

async function lockRoot(client: Client, payload: AgentTurnWakeupPayload, rootTaskId: string, userId: string): Promise<Row | null> {
  const result = await client.query<Row>(`SELECT root."id",root."status",root."leaseOwner",root."leaseExpiresAt",root."interruptRequestedAt",
      root."completedAt",root."closedAt",root."nextAttemptAt",root."failureReason" FROM "sub_agent_tasks" AS root
    JOIN "agent_turns" AS turn ON turn."id"=root."turnId" AND turn."sessionId"=root."sessionId"
    WHERE root."id"=$1 AND root."sessionId"=$2 AND root."turnId"=$3 AND turn."userId"=$4
    AND root."rootTaskId"=$1 AND root."parentTaskId" IS NULL AND root."role"='orchestrator' AND root."taskType"='root' AND root."depth"=0
    AND root."attemptCount"=1 FOR UPDATE OF root`, [rootTaskId, payload.sessionId, payload.turnId, userId])
  return result.rows.length === 1 && result.rows[0]?.id === rootTaskId ? result.rows[0] : null
}

function idleRoot(row: Row): boolean {
  return ["waiting", "waiting_for_user"].includes(String(row.status)) && row.leaseOwner === null && row.leaseExpiresAt === null
    && row.interruptRequestedAt === null && row.completedAt === null && row.closedAt === null && row.nextAttemptAt === null && row.failureReason === null
}
function turnMayStillRun(row: Row): boolean {
  return ["queued", "in_progress"].includes(String(row.status)) || row.leaseOwnerId !== null
    || row.leaseExpiresAt !== null || row.leaseStartedAt !== null
}
function turnTerminal(row: Row): boolean {
  return ["completed", "failed", "interrupted", "cancelled"].includes(String(row.status)) || row.completedAt !== null
}
function rootMayStillRun(row: Row): boolean {
  return row.status === "running" || row.leaseOwner !== null || row.leaseExpiresAt !== null || row.nextAttemptAt !== null
}
function rootTerminal(row: Row): boolean {
  return ["completed", "failed", "interrupted", "cancelled"].includes(String(row.status))
    || row.completedAt !== null || row.closedAt !== null || row.failureReason !== null
}
function fillerMayStillRun(row: Row): boolean {
  return row.status === "running" || row.leaseOwner !== null || row.leaseExpiresAt !== null || row.nextAttemptAt !== null
}
function fillerTerminal(row: Row): boolean {
  return ["failed", "interrupted", "cancelled"].includes(String(row.status))
    || row.completedAt !== null || row.closedAt !== null || row.failureReason !== null
}

async function lockFiller(client: Client, payload: AgentTurnWakeupPayload, rootTaskId: string, userId: string): Promise<Row | null> {
  const result = await client.query<Row>(`SELECT filler."id",filler."attemptCount",filler."status",filler."leaseOwner",filler."leaseExpiresAt",
      filler."interruptRequestedAt",filler."completedAt",filler."closedAt",filler."nextAttemptAt",filler."failureReason" FROM "sub_agent_tasks" AS filler
    JOIN "agent_turns" AS turn ON turn."id"=filler."turnId" AND turn."sessionId"=filler."sessionId"
    WHERE filler."sessionId"=$1 AND filler."turnId"=$2 AND turn."userId"=$4
    AND filler."rootTaskId"=$3 AND filler."parentTaskId"=$3 AND filler."role"='application_filler' AND filler."taskType"='application_fill_for_review'
    ORDER BY filler."id" LIMIT 2 FOR UPDATE OF filler`, [payload.sessionId, payload.turnId, rootTaskId, userId])
  const row = result.rows[0]
  return result.rows.length === 1 && row && validWakeId(row.id) && Number.isSafeInteger(row.attemptCount) && Number(row.attemptCount) > 0 ? row : null
}

function completedFiller(row: Row): boolean {
  return row.status === "completed" && row.leaseOwner === null && row.leaseExpiresAt === null && row.interruptRequestedAt === null
    && row.completedAt !== null && row.closedAt === null && row.nextAttemptAt === null && row.failureReason === null
}

type App = Row
async function lockApplicationTask(client: Client, userId: string, payload: AgentTurnWakeupPayload, taskId: string): Promise<App | null> {
  const result = await client.query<Row>(`SELECT "id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId",
      "status","checkpoint","workerTaskId","resumeId","question" FROM "application_tasks"
    WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "fillTurnId"=$4
      AND "fillTurnSessionId"=$3 AND "fillTurnUserId"=$2 FOR UPDATE`, [taskId, userId, payload.sessionId, payload.turnId])
  const row = result.rows[0]
  if (result.rows.length !== 1 || !row || !validWakeId(row.jobId)) return null
  return row
}

async function lockJob(client: Client, userId: string, jobId: string): Promise<Row | null> {
  const result = await client.query<Row>(`SELECT "id","userId","url","status","workflowState","appliedAt" FROM "Job"
    WHERE "id"=$1 AND "userId"=$2 FOR UPDATE`, [jobId, userId])
  return result.rows.length === 1 && result.rows[0]?.id === jobId ? result.rows[0] : null
}

type WaitProof = Readonly<{ identity: ApplicationSubmitIdentity; disposition: typeof HELD | typeof BLOCKED }>
async function waitAndMaterialAreExact(client: Client, payload: AgentTurnWakeupPayload, userId: string, jobId: string,
  taskId: string, rootTaskId: string, sourceTurnId: string, approval: Row, item: Row, events: Row[], app: App, job: Row): Promise<WaitProof | null> {
  const ids = expectedReviewedFillWait(taskId, payload.turnId)
  const approvalId = ids.approvalId, constraintHash = approval.scopeHash
  const identity = { userId, sessionId: payload.sessionId, fillTurnId: payload.turnId, applicationTaskId: taskId,
    jobId, approvalId, constraintHash: String(constraintHash) } satisfies ApplicationSubmitIdentity
  const attempts = await client.query<Row>(`SELECT "id","userId","jobId","receiptId","constraintHash","artifactHash","state"
    FROM "submission_attempt" WHERE "receiptId"=$1 LIMIT 2 FOR SHARE`, [approvalId])
  const consumed = approval.status === "consumed"
  const hasAttempt = attempts.rows.length === 1 && attempts.rows[0]?.userId === userId && attempts.rows[0]?.jobId === jobId
    && attempts.rows[0]?.receiptId === approvalId && attempts.rows[0]?.constraintHash === constraintHash
    && attempts.rows[0]?.artifactHash === approval.resourceHash
    && typeof attempts.rows[0]?.artifactHash === "string" && /^[a-f0-9]{64}$/.test(String(attempts.rows[0]?.artifactHash))
    && ["reserved", "submitted", "failed"].includes(String(attempts.rows[0]?.state))
  const now = new Date()
  const wait = exactApprovedFillWait({ payload, identity: { userId, sessionId: payload.sessionId, turnId: payload.turnId,
    turnRevision: payload.nextTurnRevision, applicationTaskId: taskId, jobId, approvalId, approvalScopeHash: String(constraintHash),
    itemId: ids.itemId, toolCallId: ids.toolCallId }, approval, item, events,
    consumedReservation: consumed && hasAttempt, allowExpired: true, now })
  if (!wait || payload.waitId !== ids.approvalId || payload.itemId !== ids.itemId || payload.toolCallId !== ids.toolCallId
    || !validWakeId(sourceTurnId) || !await scopeMatches(approval, identity)) return null
  const expiry = date(approval.expiresAt)
  let disposition: typeof HELD | typeof BLOCKED = !consumed && attempts.rows.length === 0 && !!expiry && expiry > now ? HELD : BLOCKED
  const [pendingItems, pendingApprovals, pendingConditions, otherTurnWait] = await Promise.all([
    client.query<Row>(`SELECT "id" FROM "agent_items" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type" IN ('approval_request','question')
      AND "status" NOT IN ('completed','failed','interrupted','cancelled') LIMIT 1`, [payload.sessionId, payload.turnId]),
    client.query<Row>(`SELECT "id" FROM "agent_approvals" WHERE "sessionId"=$1 AND "id"<>$2 AND "status"='pending' LIMIT 1`,
      [payload.sessionId, approvalId]),
    client.query<Row>(`SELECT "id" FROM "agent_wait_conditions" WHERE "userId"=$1 AND "sessionId"=$2 AND "consumedAt" IS NULL LIMIT 1`,
      [userId, payload.sessionId]),
    client.query<Row>(`SELECT "id" FROM "agent_turns" WHERE "sessionId"=$1 AND "id"<>$2
      AND "status" IN ('queued','in_progress','waiting_for_approval','waiting_for_user') LIMIT 1`, [payload.sessionId, payload.turnId]),
  ])
  if (pendingItems.rows.length || pendingApprovals.rows.length || pendingConditions.rows.length || otherTurnWait.rows.length)
    throw new Error("settled_fill_wakeup_other_wait_pending")
  const selection = await readReviewedApplicationSubmitSelection(client, identity)
  if (selection.kind !== "selected" || selection.sourceTurnId !== sourceTurnId) return { identity, disposition: BLOCKED }
  const material = await readReviewedApplicationSubmitMaterial({ client, identity, sourceTurnId,
    approval: { resourceHash: String(approval.resourceHash), materialHash: String(approval.materialHash),
      answersHash: String(approval.answersHash), payload: approval.payload }, currentSource: true })
  if (!material || material.artifactHash !== approval.resourceHash || typeof material.reviewedCoverLetter !== "string") return { identity, disposition: BLOCKED }
  return { identity, disposition: await exactQueuePhase(client, identity, app, job) ? disposition : BLOCKED }
}

export async function selectPendingWakeups(pool: Pick<pg.Pool, "connect">, batchSize: number): Promise<SettledFillWakeHint[]> {
  return withWakeupTransaction(pool, async client => (await client.query<SettledFillWakeHint>(`SELECT "id", "aggregateId", "payload"
    FROM "agent_outbox" WHERE "topic"=$1 AND "publishedAt" IS NULL ORDER BY "createdAt" ASC,"id" ASC
    LIMIT $2 FOR UPDATE SKIP LOCKED`, [AGENT_TURN_WAKEUP_TOPIC, batchSize])).rows)
}

export async function markWakeupPublished(client: Client, current: SettledFillWakeHint, hint: SettledFillWakeHint,
  privateMode: boolean, userId: string | undefined, lastError: string | null): Promise<void> {
  if (privateMode) {
    if (!userId) throw new Error("settled_fill_wakeup_owner_scope_missing")
    const result = await client.query(`UPDATE "agent_outbox" AS wake SET "publishedAt"=CURRENT_TIMESTAMP,
      "attemptCount"=wake."attemptCount"+1,"lastError"=$4 WHERE wake."id"=$1 AND wake."topic"=$2
        AND wake."aggregateId"=$3 AND wake."publishedAt" IS NULL AND EXISTS
          (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=$3 AND session."userId"=$5)`,
    [hint.id, AGENT_TURN_WAKEUP_TOPIC, hint.aggregateId, lastError, userId])
    if (result.rowCount !== 1) throw new Error("settled_fill_wakeup_scoped_ack_missing")
    return
  }
  await client.query(`UPDATE "agent_outbox" SET "publishedAt"=CURRENT_TIMESTAMP,"attemptCount"="attemptCount"+1,
    "lastError"=$3 WHERE "id"=$1 AND "topic"=$2 AND "publishedAt" IS NULL`, [current.id, AGENT_TURN_WAKEUP_TOPIC, lastError])
}

export async function recordWakeupFailure(client: Client, row: SettledFillWakeHint, privateMode: boolean,
  userId?: string): Promise<void> {
  if (!privateMode) {
    await client.query(`UPDATE "agent_outbox" SET "attemptCount"="attemptCount"+1,"lastError"=$3
      WHERE "id"=$1 AND "topic"=$2 AND "publishedAt" IS NULL`, [row.id, AGENT_TURN_WAKEUP_TOPIC, "processing_error"]).catch(() => undefined)
    return
  }
  if (!userId) return
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", userId])
    await client.query(`UPDATE "agent_outbox" AS wake SET "attemptCount"=wake."attemptCount"+1,"lastError"=$4
      WHERE wake."id"=$1 AND wake."topic"=$2 AND wake."aggregateId"=$3 AND wake."publishedAt" IS NULL
        AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=wake."aggregateId" AND session."userId"=$5)`,
    [row.id, AGENT_TURN_WAKEUP_TOPIC, row.aggregateId, "processing_error", userId])
    await client.query("COMMIT")
  } catch {
    await client.query("ROLLBACK").catch(() => undefined)
  }
}

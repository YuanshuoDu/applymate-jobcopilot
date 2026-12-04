import type pg from "pg"
import { getPool } from "../../db/apply-results.js"
import { persistWakeupTurnDispatchInTransaction } from "../turns/recovery-scanner.js"
import { AGENT_TURN_WAKEUP_TOPIC, parseWakeup, type AgentTurnWakeupPayload, type WakeupResult } from "./types.js"
import { appendWakeupResumeEvent, assertWakeupEvent, isScheduledContinuationQuestion, lockReviewedRootLease, reviewedWaitReference, TerminalWakeupError, validateWakeupPayload, verifyReviewedWait } from "../wait-settlement.js"
import { lockReviewedResumeRoot } from "./resume-projection.js"
type Client = pg.PoolClient
type PoolLike = Pick<pg.Pool, "connect">
interface OutboxRow { id: string; aggregateId: string; payload: unknown; publishedAt?: Date | string | null }
const DEFAULT_BATCH_SIZE = 10
const DEFAULT_POLL_MS = 1_000
const CLOSED_SESSION_STATUSES = new Set(["aborted", "archived"])
async function resumeInTransaction(client: Client, payload: AgentTurnWakeupPayload): Promise<WakeupResult> {
  validateWakeupPayload(payload)
  const sessionResult = await client.query<{ userId: string; status: string }>(
    `SELECT "userId", "status" FROM "agent_sessions" WHERE "id" = $1 FOR UPDATE`,
    [payload.sessionId],
  )
  const session = sessionResult.rows[0]
  if (!session || CLOSED_SESSION_STATUSES.has(session.status)) {
    return { status: "ignored", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  }
  await client.query(`SELECT set_config($1, $2, true)`, ["app.user_id", session.userId])
  const turnResult = await client.query<{
    userId: string; status: string; revision: number; source: string; executionMode: string | null
    input: unknown; rootTaskId: string | null; hasLiveLease: boolean; leaseOwnerId: string | null; leaseVersion: number
  }>(
    `SELECT turn."userId", turn."status", turn."revision", turn."source", turn."executionMode", turn."input", turn."rootTaskId",
       turn."leaseOwnerId", turn."leaseVersion",
       COALESCE(turn."leaseOwnerId" IS NOT NULL AND turn."leaseExpiresAt" > CURRENT_TIMESTAMP, FALSE) AS "hasLiveLease"
     FROM "agent_turns" AS turn WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 FOR UPDATE`,
    [payload.turnId, payload.sessionId, session.userId],
  )
  const turn = turnResult.rows[0]
  if (!turn) return { status: "ignored", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  await assertWakeupEvent(client, payload)
  if (turn.status === "queued" || turn.status === "in_progress") {
    return { status: "already_resumed", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  }
  if (turn.status !== "waiting_for_approval" && turn.status !== "waiting_for_user") {
    return { status: "ignored", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  }
  const expectedTurnStatus = payload.waitKind === "approval" ? "waiting_for_approval" : "waiting_for_user"
  if (turn.status !== expectedTurnStatus) throw new TerminalWakeupError("wait_scope_mismatch", "Agent wakeup wait kind does not match Turn status")
  if (turn.revision !== payload.nextTurnRevision) {
    throw new TerminalWakeupError("turn_revision_conflict", "Agent Turn revision changed before wakeup")
  }
  const itemResult = await client.query<{ status: string; taskId: string | null; stepId: string | null; revision: number; content: unknown }>(
    `SELECT "status", "taskId", "stepId", "revision", "content" FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "type" = $4 FOR UPDATE`,
    [payload.itemId, payload.sessionId, payload.turnId, payload.waitKind === "approval" ? "approval_request" : "question"],
  )
  const item = itemResult.rows[0]
  if (!item || item.status !== "completed") return { status: "ignored", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  const content = item.content && typeof item.content === "object" && !Array.isArray(item.content) ? item.content as Record<string, unknown> : {}
  const itemWaitId = payload.waitKind === "approval"
    ? content.approvalId
    : content.waitId ?? content.questionId
  if (content.waitKind !== payload.waitKind || itemWaitId !== payload.waitId) throw new TerminalWakeupError("item_lineage_mismatch", "Agent wait item lineage does not match wakeup")
  const itemToolCallId = typeof content.toolCallId === "string" ? content.toolCallId : null
  if (itemToolCallId !== payload.toolCallId) throw new TerminalWakeupError("tool_lineage_mismatch", "Agent wait tool lineage does not match wakeup")
  const reviewedWait = reviewedWaitReference({ turnId: payload.turnId, source: turn.source, executionMode: turn.executionMode, input: turn.input })
  if (reviewedWait.kind === "invalid") throw new TerminalWakeupError("wait_scope_mismatch", "Reviewed application wait intent is invalid")
  if (reviewedWait.kind === "valid") {
    const reference = reviewedWait.value
    if (payload.waitKind !== "approval" || (payload.status !== "approved" && payload.status !== "rejected")
      || payload.waitId !== reference.approvalId || payload.itemId !== reference.itemId || payload.toolCallId !== reference.toolCallId
      || item.stepId !== null || !Number.isSafeInteger(item.revision)
      || !await verifyReviewedWait(client, { identity: { userId: session.userId, sessionId: payload.sessionId,
        turnId: payload.turnId, jobId: reference.jobId, approvalId: reference.approvalId,
        itemId: reference.itemId, toolCallId: reference.toolCallId }, reference, turnRevision: turn.revision,
      phase: "resolved-wakeup", wakeup: payload, item })) {
      throw new TerminalWakeupError("wait_scope_mismatch", "Reviewed application approval wait does not match its durable receipt")
    }
  }
  if (isScheduledContinuationQuestion({ payload, source: turn.source, executionMode: turn.executionMode,
    turnInput: turn.input, rootTaskId: turn.rootTaskId, itemTaskId: item.taskId, itemContent: content }) && turn.hasLiveLease) {
    return { status: "deferred", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  }
  if (reviewedWait.kind === "valid" && turn.hasLiveLease) {
    if (!turn.rootTaskId || !turn.leaseOwnerId || !Number.isSafeInteger(turn.leaseVersion) || turn.leaseVersion < 1
      || !await lockReviewedRootLease(client, { userId: session.userId, sessionId: payload.sessionId,
        turnId: payload.turnId, rootTaskId: turn.rootTaskId, ownerId: turn.leaseOwnerId, leaseVersion: turn.leaseVersion })) {
      throw new TerminalWakeupError("wait_scope_mismatch", "Reviewed application Root lease does not match the live Turn")
    }
    return { status: "deferred", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  }
  if (reviewedWait.kind === "valid" && (!turn.rootTaskId || !await lockReviewedResumeRoot(client, {
    userId: session.userId, sessionId: payload.sessionId, turnId: payload.turnId, rootTaskId: turn.rootTaskId, waitId: reviewedWait.value.approvalId,
  }))) throw new TerminalWakeupError("wait_scope_mismatch", "Reviewed application Root is not safely resumable")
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
    [payload.turnId, payload.sessionId, session.userId, payload.nextTurnRevision],
  )
  if (updated.rowCount !== 1) return { status: "already_resumed", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
  await client.query(
    `UPDATE "agent_executions"
     SET "status" = 'queued', "error" = NULL, "completedAt" = NULL
     WHERE "userId" = $1 AND "sessionId" = $2 AND "status" = 'waiting_for_user'`,
    [session.userId, payload.sessionId],
  )
  await appendWakeupResumeEvent(client, payload, session.userId)
  if (!await persistWakeupTurnDispatchInTransaction(client, payload.turnId, payload.sessionId, payload.eventId)) throw new TerminalWakeupError("outbox_scope_mismatch", "Turn dispatch lineage does not match wakeup scope")
  return { status: "resumed", sessionId: payload.sessionId, turnId: payload.turnId, itemId: payload.itemId, toolCallId: payload.toolCallId }
}
export async function resumeAgentTurn(pool: PoolLike, payload: AgentTurnWakeupPayload): Promise<WakeupResult> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const result = await resumeInTransaction(client, payload)
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}
async function withTransaction<T>(pool: PoolLike, work: (client: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const result = await work(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}
async function selectPendingWakeups(pool: PoolLike, batchSize: number): Promise<OutboxRow[]> {
  return withTransaction(pool, async (client) => (await client.query<OutboxRow>(`SELECT "id", "aggregateId", "payload" FROM "agent_outbox" WHERE "topic" = $1 AND "publishedAt" IS NULL ORDER BY "createdAt" ASC, "id" ASC LIMIT $2 FOR UPDATE SKIP LOCKED`, [AGENT_TURN_WAKEUP_TOPIC, batchSize])).rows)
}
async function markWakeupPublished(client: Client, rowId: string, lastError: string | null): Promise<void> {
  await client.query(`UPDATE "agent_outbox" SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount" = "attemptCount" + 1, "lastError" = $3 WHERE "id" = $1 AND "topic" = $2 AND "publishedAt" IS NULL`, [rowId, AGENT_TURN_WAKEUP_TOPIC, lastError])
}
async function markWakeupAttemptFailed(client: Client, rowId: string): Promise<void> {
  await client.query(`UPDATE "agent_outbox" SET "attemptCount" = "attemptCount" + 1, "lastError" = $3 WHERE "id" = $1 AND "topic" = $2 AND "publishedAt" IS NULL`, [rowId, AGENT_TURN_WAKEUP_TOPIC, "processing_error"])
}
type RowOutcome = "published" | "deferred" | "retry" | "skipped"
async function processWakeupRow(pool: PoolLike, row: OutboxRow): Promise<RowOutcome> {
  const client = await pool.connect()
  let transactionOpen = false
  try {
    await client.query("BEGIN")
    transactionOpen = true
    const currentResult = await client.query<OutboxRow>(
      `SELECT "id", "aggregateId", "payload", "publishedAt"
       FROM "agent_outbox"
       WHERE "id" = $1 AND "topic" = $2
       FOR UPDATE`,
      [row.id, AGENT_TURN_WAKEUP_TOPIC],
    )
    const current = currentResult.rows[0]
    if (!current || current.publishedAt !== null) {
      await client.query("COMMIT")
      transactionOpen = false
      return "skipped"
    }
    const payload = parseWakeup(current.payload)
    if (!payload) {
      await markWakeupPublished(client, current.id, "schema_invalid_payload")
      await client.query("COMMIT")
      transactionOpen = false
      return "published"
    }
    if (current.aggregateId !== payload.sessionId) {
      await markWakeupPublished(client, current.id, "outbox_scope_mismatch")
      await client.query("COMMIT")
      transactionOpen = false
      return "published"
    }
    try {
      const result = await resumeInTransaction(client, payload)
      if (result.status === "deferred") {
        await client.query("COMMIT")
        transactionOpen = false
        return "deferred"
      }
      await markWakeupPublished(client, current.id, null)
      await client.query("COMMIT")
      transactionOpen = false
      return "published"
    } catch (error) {
      if (error instanceof TerminalWakeupError) {
        await markWakeupPublished(client, current.id, error.code)
        await client.query("COMMIT")
        transactionOpen = false
        return "published"
      }
      await client.query("ROLLBACK").catch(() => undefined)
      transactionOpen = false
      await markWakeupAttemptFailed(client, current.id).catch(() => undefined)
      return "retry"
    }
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined)
    await markWakeupAttemptFailed(client, row.id).catch(() => undefined)
    return "retry"
  } finally {
    client.release()
  }
}
export async function drainAgentWakeups(pool: PoolLike, batchSize = DEFAULT_BATCH_SIZE): Promise<number> {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError("Wakeup batch size must be positive")
  let processed = 0
  for (;;) {
    const rows = await selectPendingWakeups(pool, batchSize)
    if (rows.length === 0) return processed
    let retryPending = false
    let deferredPending = false
    for (const row of rows) {
      const outcome = await processWakeupRow(pool, row)
      if (outcome === "published") processed += 1
      if (outcome === "deferred") deferredPending = true
      if (outcome === "retry") retryPending = true
    }
    if (retryPending || deferredPending) return processed
  }
}
export function startAgentWakeupConsumer(pool: PoolLike = getPool()) {
  const pollMs = Number(process.env.AGENT_WAKEUP_POLL_MS ?? DEFAULT_POLL_MS)
  let closed = false
  let inFlight: Promise<void> | null = null
  const run = () => {
    if (closed || inFlight) return
    const current: Promise<void> = drainAgentWakeups(pool).then(() => undefined).catch((error) => console.error("[agent-wakeup] drain failed:", error)).finally(() => {
      if (inFlight === current) inFlight = null
    })
    inFlight = current
  }
  const timer = setInterval(() => {
    run()
  }, Number.isFinite(pollMs) && pollMs >= 250 && pollMs <= 30_000 ? pollMs : DEFAULT_POLL_MS)
  timer.unref?.()
  run()
  return { async close() { closed = true; clearInterval(timer); await inFlight } }
}

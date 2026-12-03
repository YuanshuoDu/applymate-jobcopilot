import type pg from "pg"
import { getPool } from "../../db/apply-results.js"
import { persistWakeupTurnDispatchInTransaction } from "../turns/recovery-scanner.js"
import { AGENT_TURN_WAKEUP_TOPIC, isPotentialReviewedSubmitWake, parseWakeup, SETTLED_FILL_WAKE_HOLD_MODE,
  type AgentTurnWakeupPayload, type WakeupConsumerOptions, type WakeupResult } from "./types.js"
import { markWakeupPublished, recordWakeupFailure, runSettledFillWakeHold } from "./settled-fill-wake-transaction.js"
import { selectSettledFillWakeHints, type SettledFillWakeHint } from "./settled-fill-hold.js"
import { appendWakeupResumeEvent, assertWakeupEvent, isScheduledContinuationQuestion, lockReviewedRootLease, reviewedWaitReference, TerminalWakeupError, validateWakeupPayload, verifyReviewedWait } from "../wait-settlement.js"
import { createGenericWakeupPager, deferProtectedReviewedSubmitWake, observeProtectedReviewedSubmitWake, isExactReviewedSubmitWakeCandidate, DEFAULT_WAKEUP_BATCH_SIZE, DEFAULT_WAKEUP_POLL_MS, type WakeupRowOutcome } from "./reviewed-fill-wake-disposition.js"
const CLOSED_SESSION_STATUSES = new Set(["aborted", "archived"])
async function resumeInTransaction(client: pg.PoolClient, payload: AgentTurnWakeupPayload, onProtectedDefer?: () => void, sessionNowait = false): Promise<WakeupResult> {
  validateWakeupPayload(payload)
  const sessionResult = await client.query<{ userId: string; status: string }>(
    `SELECT "userId", "status" FROM "agent_sessions" WHERE "id" = $1 FOR UPDATE${sessionNowait ? " NOWAIT" : ""}`,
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
    const parked = await observeProtectedReviewedSubmitWake(client, payload, session.userId, turn.rootTaskId)
    if (parked) { onProtectedDefer?.(); return parked }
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
  const parked = await deferProtectedReviewedSubmitWake(client, payload, session.userId, turn.rootTaskId)
  if (parked) { onProtectedDefer?.(); return parked }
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
export async function resumeAgentTurn(pool: Pick<pg.Pool, "connect">, payload: AgentTurnWakeupPayload): Promise<WakeupResult> {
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
async function processWakeupRow(pool: Pick<pg.Pool, "connect">, row: SettledFillWakeHint, options: WakeupConsumerOptions): Promise<WakeupRowOutcome> {
  const client = await pool.connect()
  const privateMode = options.settledFillWakeHold === SETTLED_FILL_WAKE_HOLD_MODE
  const nominatedOwner = privateMode ? row.nominatedOwnerUserId : undefined
  let transactionOpen = false
  try {
    await client.query("BEGIN")
    transactionOpen = true
    if (privateMode) {
      if (!nominatedOwner) throw new Error("settled_fill_wakeup_owner_scope_missing")
      await client.query("SELECT set_config($1,$2,true)", ["app.user_id", nominatedOwner])
      const held = await runSettledFillWakeHold(client, row, nominatedOwner)
      if (held !== "not_candidate") {
        await client.query("COMMIT")
        transactionOpen = false
        return held === "acknowledged" ? "published" : "skipped"
      }
    }
    const currentResult = await client.query<SettledFillWakeHint>(
      privateMode
        ? `SELECT wake."id",wake."aggregateId",wake."payload",wake."publishedAt" FROM "agent_outbox" AS wake
           WHERE wake."id"=$1 AND wake."topic"=$2 AND wake."aggregateId"=$3 AND EXISTS
             (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=$3 AND session."userId"=$4) FOR UPDATE OF wake`
        : `SELECT "id", "aggregateId", "payload", "publishedAt" FROM "agent_outbox"
           WHERE "id" = $1 AND "topic" = $2 FOR UPDATE`,
      privateMode ? [row.id, AGENT_TURN_WAKEUP_TOPIC, row.aggregateId, nominatedOwner] : [row.id, AGENT_TURN_WAKEUP_TOPIC],
    )
    const current = currentResult.rows[0]
    if (!current || current.publishedAt !== null) {
      await client.query("COMMIT")
      transactionOpen = false
      return "skipped"
    }
    const payload = parseWakeup(current.payload)
    if (privateMode && isPotentialReviewedSubmitWake(current.payload)) {
      await client.query("ROLLBACK")
      transactionOpen = false
      await recordWakeupFailure(client, row, true, nominatedOwner)
      return "retry"
    }
    if (!payload) {
      await markWakeupPublished(client, current, row, privateMode, nominatedOwner, "schema_invalid_payload")
      await client.query("COMMIT")
      transactionOpen = false
      return "published"
    }
    if (current.aggregateId !== payload.sessionId) {
      await markWakeupPublished(client, current, row, privateMode, nominatedOwner, "outbox_scope_mismatch")
      await client.query("COMMIT")
      transactionOpen = false
      return "published"
    }
    try {
      let protectedDeferred = false
      const result = await resumeInTransaction(client, payload, () => { protectedDeferred = true }, !privateMode && isExactReviewedSubmitWakeCandidate(payload))
      if (result.status === "deferred") {
        await client.query("COMMIT")
        transactionOpen = false
        return protectedDeferred ? "protected_deferred" : "deferred"
      }
      await markWakeupPublished(client, current, row, privateMode, nominatedOwner, null)
      await client.query("COMMIT")
      transactionOpen = false
      return "published"
    } catch (error) {
      if (error instanceof TerminalWakeupError) {
        await markWakeupPublished(client, current, row, privateMode, nominatedOwner, error.code)
        await client.query("COMMIT")
        transactionOpen = false
        return "published"
      }
      await client.query("ROLLBACK").catch(() => undefined)
      transactionOpen = false
      await recordWakeupFailure(client, row, privateMode, nominatedOwner)
      return "retry"
    }
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined)
    await recordWakeupFailure(client, row, privateMode, nominatedOwner)
    return "retry"
  } finally {
    client.release()
  }
}
export async function drainAgentWakeups(pool: Pick<pg.Pool, "connect">, batchSize = DEFAULT_WAKEUP_BATCH_SIZE, options: WakeupConsumerOptions = {}, stopRequested?: () => boolean): Promise<number> {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError("Wakeup batch size must be positive")
  const pager = options.settledFillWakeHold === SETTLED_FILL_WAKE_HOLD_MODE ? null : createGenericWakeupPager(pool, batchSize)
  let processed = 0
  for (;;) {
    const rows = options.settledFillWakeHold === SETTLED_FILL_WAKE_HOLD_MODE
      ? await selectSettledFillWakeHints(pool, options, batchSize) : await pager!.next()
    if (rows.length === 0) return processed
    let retryPending = false
    for (const row of rows) {
      if (stopRequested?.()) return processed
      const outcome = await processWakeupRow(pool, row, options)
      if (outcome === "deferred") return processed
      pager?.advance(row)
      if (outcome === "published") processed += 1
      if (outcome === "retry") retryPending = true
    }
    if (stopRequested?.() || retryPending && !pager) return processed
  }
}
export function startAgentWakeupConsumer(pool: Pick<pg.Pool, "connect"> = getPool(), options: WakeupConsumerOptions = {}) {
  const pollMs = Number(process.env.AGENT_WAKEUP_POLL_MS ?? DEFAULT_WAKEUP_POLL_MS)
  let closed = false
  let inFlight: Promise<void> | null = null
  const run = () => {
    if (closed || inFlight) return
    const current: Promise<void> = drainAgentWakeups(pool, DEFAULT_WAKEUP_BATCH_SIZE, options,
      options.settledFillWakeHold === SETTLED_FILL_WAKE_HOLD_MODE ? () => closed : undefined).then(() => undefined).catch((error) => console.error("[agent-wakeup] drain failed:", error)).finally(() => {
      if (inFlight === current) inFlight = null
    })
    inFlight = current
  }
  const timer = setInterval(() => {
    run()
  }, Number.isFinite(pollMs) && pollMs >= 250 && pollMs <= 30_000 ? pollMs : DEFAULT_WAKEUP_POLL_MS)
  timer.unref?.()
  run()
  return { async close() { closed = true; clearInterval(timer); await inFlight } }
}

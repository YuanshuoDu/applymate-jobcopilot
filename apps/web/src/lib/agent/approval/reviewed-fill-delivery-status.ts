import { Prisma, type PrismaClient } from "@prisma/client"
import { parseReviewedFillHandoffOutboxRow, reviewedFillHandoffIdempotencyKey, REVIEWED_FILL_HANDOFF_TOPIC } from "@jobcopilot/shared"
import { acquireSourceMaterialFence } from "../source-material-fence"
import { classifyReviewedFillMaterial } from "./reviewed-fill-admission"
import { readReviewedMaterialSourceBindingInTransaction } from "./reviewed-fill-source-binding"
import { lockOpenSession } from "../control-plane/commands/transaction"
import { inspectReviewedFillHandoff } from "./reviewed-fill-handoff"

const MAX_CANDIDATES = 100
function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}
export type ReviewedFillDeliveryStatuses = { tasks: Array<{ id: string; reviewedFillDelivery: "pending" | "unavailable" }> }

/** Advisory only: this never grants dispatch or Fill authority. */
export async function readReviewedFillDeliveryStatuses(
  db: PrismaClient, userId: string, sessionId: string,
): Promise<ReviewedFillDeliveryStatuses> {
  const empty: ReviewedFillDeliveryStatuses = { tasks: [] }
  if (!userId || !sessionId || userId.trim() !== userId || sessionId.trim() !== sessionId || userId.length > 256 || sessionId.length > 256) return empty
  try {
    // Match the Session card's visible window before looking at older receipts.
    const taskHints = await db.applicationTask.findMany({ where: { userId, sessionId }, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: 20,
      select: { id: true, userId: true, sessionId: true, jobId: true, status: true, checkpoint: true,
        fillTurnId: true, fillTurnSessionId: true, fillTurnUserId: true, workerTaskId: true, startedAt: true, completedAt: true } })
    if (taskHints.length > 20) return empty
    const eligible = new Map(taskHints.filter(task => task.userId === userId && task.sessionId === sessionId
      && task.status === "waiting_for_user" && task.checkpoint === "materials_ready" && task.fillTurnId === null
      && task.fillTurnSessionId === null && task.fillTurnUserId === null && task.workerTaskId === null
      && task.startedAt === null && task.completedAt === null).map(task => [task.id, task.jobId]))
    if (eligible.size === 0) return empty
    // Nominate only; all authority and current state are re-read inside the ordered transaction.
    const candidates = await db.agentApproval.findMany({ where: { userId, sessionId, type: "review_application", status: "approved",
      id: { startsWith: "reviewed-application-review:" }, taskId: { in: [...eligible.keys()] }, jobId: { not: null }, turnId: { not: null },
      consumedAt: null, expiresAt: { gt: new Date() }, decidedAt: { not: null } }, take: MAX_CANDIDATES + 1,
      select: { id: true, userId: true, sessionId: true, taskId: true, jobId: true, turnId: true,
        type: true, status: true, toolCallId: true, consumedAt: true, expiresAt: true, decidedAt: true } })
    if (candidates.length > MAX_CANDIDATES) return empty
    const nominations = new Map<string, { approvalId: string; jobId: string; turnId: string; outboxId?: string }>()
    const ambiguous = new Set<string>()
    for (const candidate of candidates) {
      if (candidate.userId !== userId || candidate.sessionId !== sessionId || candidate.type !== "review_application" || candidate.status !== "approved"
        || candidate.consumedAt !== null || !validId(candidate.taskId) || !validId(candidate.jobId) || !validId(candidate.turnId)
        || eligible.get(candidate.taskId) !== candidate.jobId || !reviewedFillHandoffIdempotencyKey(candidate.id) || candidate.id !== `reviewed-application-review:${candidate.turnId}`
        || candidate.toolCallId !== `review_application:${candidate.turnId}`
        || !(candidate.expiresAt instanceof Date) || !Number.isFinite(candidate.expiresAt.getTime()) || candidate.expiresAt <= new Date()
        || !(candidate.decidedAt instanceof Date) || !Number.isFinite(candidate.decidedAt.getTime()) || candidate.decidedAt >= candidate.expiresAt) continue
      if (nominations.has(candidate.taskId)) {
        nominations.delete(candidate.taskId)
        ambiguous.add(candidate.taskId)
        continue
      }
      if (!ambiguous.has(candidate.taskId)) {
        nominations.set(candidate.taskId, { approvalId: candidate.id, jobId: candidate.jobId, turnId: candidate.turnId })
      }
    }
    if (nominations.size === 0) return empty
    const keys = [...nominations.values()].map(item => reviewedFillHandoffIdempotencyKey(item.approvalId)!)
    const outboxHints = await db.agentOutbox.findMany({ where: { topic: REVIEWED_FILL_HANDOFF_TOPIC, aggregateId: sessionId,
      idempotencyKey: { in: keys }, publishedAt: null }, take: MAX_CANDIDATES + 1,
      select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true, publishedAt: true } })
    if (outboxHints.length > MAX_CANDIDATES) return empty
    const keyCounts = new Map<string, number>()
    for (const item of outboxHints) keyCounts.set(item.idempotencyKey, (keyCounts.get(item.idempotencyKey) ?? 0) + 1)
    const matched = new Set<string>()
    for (const item of outboxHints) {
      if (item.publishedAt !== null || keyCounts.get(item.idempotencyKey) !== 1) continue
      const { publishedAt: _publishedAt, ...value } = item
      const row = parseReviewedFillHandoffOutboxRow(value)
      const nomination = row && nominations.get(row.payload.applicationTaskId)
      if (row && nomination && row.payload.userId === userId && row.payload.sessionId === sessionId
        && row.payload.approvalId === nomination.approvalId && row.payload.predecessorTurnId === nomination.turnId) {
        nomination.outboxId = row.id
        matched.add(row.payload.applicationTaskId)
      }
    }
    for (const id of nominations.keys()) if (!matched.has(id)) nominations.delete(id)
    if (nominations.size === 0) return empty
    return await db.$transaction(async tx => {
      await acquireSourceMaterialFence(tx, [userId])
      await lockOpenSession(tx, sessionId, userId)
      const tasks = await tx.applicationTask.findMany({ where: {
        id: { in: [...nominations.keys()] }, userId, sessionId, status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null,
        fillTurnSessionId: null, fillTurnUserId: null, workerTaskId: null, startedAt: null, completedAt: null,
        job: { userId },
      }, take: MAX_CANDIDATES + 1, select: { id: true, userId: true, sessionId: true, jobId: true,
        status: true, checkpoint: true, fillTurnId: true, fillTurnSessionId: true, fillTurnUserId: true,
        workerTaskId: true, startedAt: true, completedAt: true } })
      if (tasks.length > MAX_CANDIDATES) return empty
      const result: ReviewedFillDeliveryStatuses = { tasks: [] }
      const now = new Date()
      for (const task of tasks) {
        const nomination = nominations.get(task.id)
        if (!nomination || nomination.jobId !== task.jobId) continue
        if (task.userId !== userId || task.sessionId !== sessionId || task.status !== "waiting_for_user" || task.checkpoint !== "materials_ready"
          || task.fillTurnId !== null || task.fillTurnSessionId !== null || task.fillTurnUserId !== null || task.workerTaskId !== null
          || task.startedAt !== null || task.completedAt !== null) continue
        const approvals = await tx.agentApproval.findMany({ where: { userId, sessionId, taskId: task.id, jobId: task.jobId,
          type: "review_application", status: "approved" }, take: 2,
          select: { id: true, userId: true, sessionId: true, taskId: true, jobId: true, turnId: true,
            type: true, status: true, consumedAt: true, expiresAt: true } })
        if (approvals.length !== 1) continue
        const approval = approvals[0]!
        if (approval.id !== nomination.approvalId || approval.turnId !== nomination.turnId
          || approval.userId !== userId || approval.sessionId !== sessionId || approval.taskId !== task.id || approval.jobId !== task.jobId
          || approval.type !== "review_application" || approval.status !== "approved" || approval.consumedAt !== null
          || !(approval.expiresAt instanceof Date) || !Number.isFinite(approval.expiresAt.getTime()) || approval.expiresAt <= now
          || !approval.turnId || approval.id !== `reviewed-application-review:${approval.turnId}`) continue
        const key = reviewedFillHandoffIdempotencyKey(approval.id)
        if (!key) continue
        const rows = await tx.agentOutbox.findMany({ where: { topic: REVIEWED_FILL_HANDOFF_TOPIC, aggregateId: sessionId, idempotencyKey: key },
          take: 2, select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true, publishedAt: true } })
        if (rows.length !== 1 || rows[0]!.publishedAt !== null || rows[0]!.id !== nomination.outboxId) continue
        const { publishedAt: _publishedAt, ...value } = rows[0]!
        const row = parseReviewedFillHandoffOutboxRow(value)
        if (!row || row.payload.userId !== userId || row.payload.sessionId !== sessionId || row.payload.applicationTaskId !== task.id
          || row.payload.approvalId !== approval.id || row.payload.predecessorTurnId !== approval.turnId) continue
        const proof = await inspectReviewedFillHandoff(tx, { row, published: false }, now)
        if (proof.kind !== "ready" && proof.kind !== "deferred") continue
        // The publisher ACK does not acquire the Session lock: read task and outbox together.
        const stillPending = async () => {
          const current = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT task."id" FROM "application_tasks" AS task
          JOIN "Job" AS job ON job."id" = task."jobId" AND job."userId" = task."userId"
          JOIN "agent_sessions" AS owned_session ON owned_session."id" = task."sessionId" AND owned_session."userId" = task."userId"
            AND owned_session."status" NOT IN ('aborted', 'archived')
          JOIN "agent_outbox" AS outbox ON outbox."id" = ${row.id} AND outbox."aggregateId" = task."sessionId"
          JOIN "agent_approvals" AS approval ON approval."id" = ${approval.id} AND approval."userId" = task."userId"
            AND approval."sessionId" = task."sessionId" AND approval."taskId" = task."id" AND approval."jobId" = task."jobId"
          WHERE task."id" = ${task.id} AND task."userId" = ${userId} AND task."sessionId" = ${sessionId}
            AND task."jobId" = ${task.jobId} AND task."status" = 'waiting_for_user' AND task."checkpoint" = 'materials_ready'
            AND task."fillTurnId" IS NULL AND task."fillTurnSessionId" IS NULL AND task."fillTurnUserId" IS NULL
            AND task."workerTaskId" IS NULL AND task."startedAt" IS NULL AND task."completedAt" IS NULL
            AND approval."type" = 'review_application' AND approval."status" = 'approved' AND approval."consumedAt" IS NULL
            AND approval."turnId" = ${approval.turnId} AND approval."expiresAt" = ${approval.expiresAt}
            AND approval."expiresAt" > clock_timestamp()
            AND outbox."topic" = ${row.topic} AND outbox."idempotencyKey" = ${row.idempotencyKey}
            AND outbox."payload" = ${JSON.stringify(row.payload)}::jsonb AND outbox."publishedAt" IS NULL
          LIMIT 2
          `)
          return current.length === 1 && current[0]?.id === task.id
        }
        if (!await stillPending()) continue
        const binding = await readReviewedMaterialSourceBindingInTransaction(tx, { userId, sessionId,
          approvalId: approval.id, applicationTaskId: task.id, reviewTurnId: approval.turnId, jobId: task.jobId })
        if (!binding || binding.sourceTurnId === approval.turnId || (proof.kind === "ready"
          && (proof.jobId !== task.jobId || proof.sourceTurnId !== binding.sourceTurnId))) continue
        let savepoint = false
        const classification = await classifyReviewedFillMaterial(tx, { row, published: false }, task.jobId, binding.sourceTurnId, {
          onAuthenticated: async () => { await tx.$executeRaw`SAVEPOINT reviewed_fill_material`; savepoint = true },
          onMaterialError: async () => { await tx.$executeRaw`ROLLBACK TO SAVEPOINT reviewed_fill_material` },
        })
        if (savepoint) await tx.$executeRaw`RELEASE SAVEPOINT reviewed_fill_material`
        if (classification !== "invalid" && await stillPending()) result.tasks.push({ id: task.id,
          reviewedFillDelivery: classification === "valid" ? "pending" : "unavailable" })
      }
      return result
    })
  } catch {
    return empty
  }
}

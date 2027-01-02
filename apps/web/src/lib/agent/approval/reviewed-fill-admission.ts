import { Prisma, type PrismaClient } from "@prisma/client"

import { LegacyPolicyError, requireLegacyPolicy } from "@/lib/agent/policy/legacy"
import { acquireSourceMaterialFence } from "@/lib/agent/source-material-fence"
import {
  applicationFillTaskGraphEnabled, assertActiveAccount, assertUnattendedApplyEnabled,
  AutoApplyError, readApplicationJobPreflight, validateAutoApplyUrl,
} from "@/lib/auto-apply-guards"
import { lockApplicationFillTask } from "../control-plane/commands/application-fill-preflight"
import { AgentCommandError, isUniqueViolation } from "../control-plane/commands/errors"
import { lockOpenSession, type CommandTransaction } from "../control-plane/commands/transaction"
import type { CommandIdentity, CommandResult } from "../control-plane/commands/types"
import { assertFillSourceReservation, inspectReviewedFillHandoff, readFillPredecessor, type ReviewedFillInspection } from "./reviewed-fill-handoff"
import { readReviewedFillDelivery, ReviewedFillHandoffNotFoundError, type ReviewedFillDelivery, type ReviewedFillHandoffStatus } from "./reviewed-fill-handoff-receiver"

type JobCheck = Awaited<ReturnType<typeof readApplicationJobPreflight>>
type FillTask = NonNullable<Awaited<ReturnType<typeof lockApplicationFillTask>>["task"]>
type Launch = {
  identity: CommandIdentity; task: FillTask; sourceTurnId: string; expiresAt: Date
}
type CreateFill = (tx: CommandTransaction, input: Launch) => Promise<CommandResult>
type Identity = Pick<CommandIdentity, "userId" | "sessionId">

/** Runs the existing user and Job admission checks before opening the launch transaction. */
async function assertReviewedFillLaunchAllowed(
  input: Identity & { applicationTaskId: string; jobId: string },
): Promise<JobCheck> {
  if (!applicationFillTaskGraphEnabled()) throw new AutoApplyError("Reviewed material fill requires enabled TaskGraph fill.")
  await assertActiveAccount(input.userId)
  await assertUnattendedApplyEnabled(input.userId, { preserveUnexpectedErrors: true })
  const job = await readApplicationJobPreflight(input)
  validateAutoApplyUrl(job.url)
  try {
    requireLegacyPolicy({
      userId: input.userId, sessionId: `application:${input.applicationTaskId}`, turnId: `fill:${input.applicationTaskId}`,
      stepId: "application.fill", toolCallId: `fill:${input.applicationTaskId}`, toolName: "application.fill",
      domain: "application", risk: "internal_write", capabilities: ["read", "write", "browser"],
      input: { requiresReceipt: false, unknownSensitiveFacts: false, resumeAfterUserInput: false },
    })
  } catch (error: unknown) {
    if (!(error instanceof LegacyPolicyError)) throw error
    throw new AutoApplyError("Application fill was denied by policy.")
  }
  return job
}

async function assertLockedJobMatches(tx: CommandTransaction, identity: Identity, jobId: string, admitted: JobCheck): Promise<void> {
  const rows = await tx.$queryRaw<JobCheck[]>(Prisma.sql`
    SELECT job."company", job."description", job."source", job."url"
    FROM "Job" AS job WHERE job."id" = ${jobId} AND job."userId" = ${identity.userId} FOR SHARE
  `)
  const job = rows[0]
  if (rows.length !== 1 || !job || job.url !== admitted.url || job.description !== admitted.description
    || job.source !== admitted.source || job.company !== admitted.company || !applicationFillTaskGraphEnabled()) {
    throw new AutoApplyError("The application job or fill availability changed before launch.")
  }
}

function sameDelivery(input: ReviewedFillDelivery, current: ReviewedFillDelivery): boolean {
  const { row } = input, saved = current.row
  const intent = row.payload, found = saved.payload
  return row.id === saved.id && row.idempotencyKey === saved.idempotencyKey
    && intent.approvalId === found.approvalId && intent.predecessorTurnId === found.predecessorTurnId
    && intent.applicationTaskId === found.applicationTaskId && intent.sessionId === found.sessionId && intent.userId === found.userId
}

async function inspectCurrent(tx: CommandTransaction, delivery: ReviewedFillDelivery): Promise<ReviewedFillInspection> {
  const fresh = await readReviewedFillDelivery(tx, delivery.row.id)
  return fresh && sameDelivery(delivery, fresh) ? inspectReviewedFillHandoff(tx, fresh) : { kind: "terminal" }
}

function permanent(error: unknown): boolean {
  return error instanceof AutoApplyError || error instanceof ReviewedFillHandoffNotFoundError
    || (error instanceof AgentCommandError && ["invalid_command", "agent_session_not_found", "retry_target_invalid"].includes(error.code))
}

/** Checks read-only duplication first, then repeats the durable proof under the launch locks. */
export async function dispatchReviewedFillHandoff(db: PrismaClient, delivery: ReviewedFillDelivery, createFill: CreateFill): Promise<ReviewedFillHandoffStatus> {
  const { userId, sessionId, applicationTaskId } = delivery.row.payload
  const identity: CommandIdentity = { userId, sessionId, clientMessageId: delivery.row.idempotencyKey, source: "user" }
  const probe = () => db.$transaction(async tx => {
    await lockOpenSession(tx, sessionId, userId)
    return inspectCurrent(tx, delivery)
  })
  try {
    const preview = await probe()
    if (preview.kind !== "ready") return preview.kind
    const admitted = await assertReviewedFillLaunchAllowed({ ...identity, applicationTaskId, jobId: preview.jobId })
    return await db.$transaction(async tx => {
      await acquireSourceMaterialFence(tx, [userId])
      await lockOpenSession(tx, sessionId, userId)
      const { task } = await lockApplicationFillTask(tx, applicationTaskId, identity, false)
      if (!task) return "terminal"
      const proof = await inspectCurrent(tx, delivery)
      if (proof.kind !== "ready") return proof.kind
      if (proof.jobId !== preview.jobId || proof.sourceTurnId !== preview.sourceTurnId || proof.expiresAt.getTime() !== preview.expiresAt.getTime()
        || task.id !== applicationTaskId || task.fillTurnId !== null || task.status !== "waiting_for_user" || task.checkpoint !== "materials_ready") return "terminal"
      await assertLockedJobMatches(tx, identity, proof.jobId, admitted)
      const started = await createFill(tx, { identity, task, sourceTurnId: proof.sourceTurnId, expiresAt: proof.expiresAt })
      if (started.disposition !== "started") throw new Error("reviewed_fill_unexpected_launch_result")
      return "queued"
    })
  } catch (error: unknown) {
    if (error instanceof AgentCommandError && error.code === "retry_active_conflict") return "deferred"
    if (isUniqueViolation(error) || error instanceof AutoApplyError) {
      // A concurrent exact launch can finish while this delivery checks admission.
      const duplicate = await probe().catch((retryError: unknown) => {
        if (permanent(retryError)) return { kind: "terminal" } as const
        throw retryError
      })
      return duplicate.kind === "duplicate" ? "duplicate" : "terminal"
    }
    if (permanent(error)) return "terminal"
    throw error
  }
}

/** Protects the legacy queue claim against both an accepted handoff and a marked prior Fill. */
export async function claimUnmarkedLegacyApplicationFill(
  db: PrismaClient, input: { userId: string; jobId: string; applicationTaskId: string; resumeAfterUserInput?: boolean },
): Promise<boolean> {
  return db.$transaction(async tx => {
    await acquireSourceMaterialFence(tx, [input.userId])
    const task = await tx.applicationTask.findFirst({
      where: { id: input.applicationTaskId, userId: input.userId, jobId: input.jobId },
      select: { id: true, sessionId: true, fillTurnId: true, fillTurnSessionId: true, fillTurnUserId: true },
    })
    if (!task || task.id !== input.applicationTaskId) return false
    if (task.fillTurnId) {
      if (!task.sessionId || task.fillTurnSessionId !== task.sessionId || task.fillTurnUserId !== input.userId) return false
      const prior = await readFillPredecessor(tx, { userId: input.userId, sessionId: task.sessionId }, task.fillTurnId)
      if (prior.sourceTurnId) return false
    }
    if (task.sessionId) await assertFillSourceReservation(tx, { ...input, sessionId: task.sessionId })
    const claim = await tx.applicationTask.updateMany({
      where: { id: task.id, userId: input.userId, jobId: input.jobId, sessionId: task.sessionId, fillTurnId: task.fillTurnId,
        status: "waiting_for_user", checkpoint: input.resumeAfterUserInput ? "form_answer_required" : "materials_ready" },
      data: { status: "filling", checkpoint: "form_fill_queued", question: Prisma.DbNull, startedAt: new Date() },
    })
    return claim.count === 1
  })
}

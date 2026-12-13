import { NextRequest } from "next/server"
import { Prisma } from "@prisma/client"
import { db } from "@/lib/db"
import { err, isErrorResponse, ok, requireAuth } from "@/lib/api-helpers"
import { readApplicationSubmissionEvidence } from "@/lib/agent/application-submission-evidence-read"
import { projectApplicationTaskReadViews } from "@/lib/agent/application-task-view"
import type { ApplicationSubmissionEvidence } from "@/lib/agent/application-submission-evidence"
import { readReviewedFillAccountingEvidence, readReviewedFillAccountingVerificationKeys } from "@/lib/agent/reviewed-fill-accounting-evidence-read"
import { advanceRootTaskHistorySessionExitGeneration, lockRootTaskHistorySessionExit } from "@/lib/agent/control-plane/commands/root-task-history-session-invalidation"
import { bindSubmissionEvidenceToSnapshot, mergeSubmissionEvidenceFallback, recordAuthoritativeEvidenceVetoes, recordSnapshotDrift,
  recoverSubmissionEvidenceAfterTransactionFailure, unavailableSubmissionEvidence, verifySubmissionEvidenceSnapshot } from "./submission-evidence-fallback"

interface RouteCtx {
  params: Promise<{ id: string }>
}

function iso(date: Date | null) {
  return date?.toISOString() ?? null
}

function missingControlPlaneTable(error: unknown) {
  if (!error || typeof error !== "object") return false
  const code = (error as { code?: unknown }).code
  return code === "P2021" || code === "P2022"
}

async function optionalControlPlane<T>(query: () => Promise<T>, fallback: T) {
  try {
    return await query()
  } catch (error) {
    // Existing installations can temporarily run a newer web build before the
    // latest worker-control migration. Historical session replay must still
    // work even when optional execution metadata is unavailable.
    if (missingControlPlaneTable(error)) return fallback
    throw error
  }
}

function serializeSession(session: {
  id: string
  goal: string
  status: string
  source: string
  memorySummary: string
  qualityScore: number | null
  currentTaskId: string | null
  createdAt: Date
  updatedAt: Date
  completedAt: Date | null
  tasks: Array<{
    id: string
    role: string
    taskType: string
    status: string
    confidence: number | null
    failureReason: string | null
    createdAt: Date
    updatedAt: Date
  }>
  approvals: Array<{
    id: string
    type: string
    status: string
    title: string
    createdAt: Date
  }>
  applicationTasks: Array<{
    id: string
    status: string
    checkpoint: string | null
    error: string | null
    question: unknown | null
    job: { company: string; role: string }
    submissionEvidence: ApplicationSubmissionEvidence
    accountingStatus?: "pending"
  }>
  execution: { id: string; status: string; checkpoint: string; error: string | null; attemptCount: number } | null
  questions: Array<{ id: string; stage: string; question: string; options: unknown }>
}) {
  return {
    ...session,
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
    completedAt: iso(session.completedAt),
    tasks: session.tasks.map(task => ({
      ...task,
      createdAt: task.createdAt.toISOString(),
      updatedAt: task.updatedAt.toISOString(),
    })),
    approvals: session.approvals.map(approval => ({
      ...approval,
      createdAt: approval.createdAt.toISOString(),
    })),
    applicationTasks: session.applicationTasks,
    execution: session.execution,
  }
}

export async function GET(req: NextRequest, ctx: RouteCtx) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth

  const { id } = await ctx.params
  const session = await db.agentSession.findFirst({
    where: { id, userId: auth.userId },
    select: {
      id: true,
      goal: true,
      status: true,
      source: true,
      memorySummary: true,
      qualityScore: true,
      currentTaskId: true,
      createdAt: true,
      updatedAt: true,
      completedAt: true,
      tasks: {
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          role: true,
          taskType: true,
          status: true,
          confidence: true,
          failureReason: true,
          createdAt: true,
          updatedAt: true,
        },
      },
      approvals: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          type: true,
          status: true,
          title: true,
          createdAt: true,
        },
      },
    },
  })

  if (!session) return err("Session not found", 404)
  const [questions, applicationTasks, execution] = await Promise.all([
    optionalControlPlane(
      () => db.agentRunQuestion.findMany({
        where: { userId: auth.userId, runId: id, answer: null },
        orderBy: { createdAt: "asc" },
        select: { id: true, stage: true, question: true, options: true },
      }),
      [],
    ),
    optionalControlPlane(
      () => db.applicationTask.findMany({
        where: { userId: auth.userId, sessionId: id },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: 20,
        select: { id: true, userId: true, jobId: true, sessionId: true, fillTurnId: true, fillTurnSessionId: true,
          fillTurnUserId: true, workerTaskId: true, status: true, checkpoint: true, updatedAt: true, error: true,
          question: true, job: { select: { company: true, role: true } } },
      }),
      [],
    ),
    optionalControlPlane(
      () => db.agentExecution.findFirst({
        where: { userId: auth.userId, sessionId: id },
        select: { id: true, status: true, checkpoint: true, error: true, attemptCount: true },
      }),
      null,
    ),
  ])
  const ownedTasks = applicationTasks.filter(task => task.userId === auth.userId && task.sessionId === id)
  const independentEvidence = await readApplicationSubmissionEvidence(db, auth.userId, ownedTasks)
    .catch(() => unavailableSubmissionEvidence(new Map(), ownedTasks))
  let evidence = independentEvidence
  let pending: ReadonlySet<string> = new Set()
  const fallbackVetoes = new Set<string>()
  const keys = readReviewedFillAccountingVerificationKeys(process.env)
  if (ownedTasks.length > 0 && Object.keys(keys).length > 0) {
    try {
      const current = await db.$transaction(async tx => {
        const snapshot = await verifySubmissionEvidenceSnapshot(tx, auth.userId, id, ownedTasks)
        recordSnapshotDrift(fallbackVetoes, snapshot)
        if (snapshot.status !== "verified") {
          return { submission: unavailableSubmissionEvidence(independentEvidence, ownedTasks), accounting: new Set<string>() }
        }
        const submission = await readApplicationSubmissionEvidence(tx, auth.userId, ownedTasks)
        const currentSubmission = bindSubmissionEvidenceToSnapshot(submission, ownedTasks, snapshot, independentEvidence)
        recordAuthoritativeEvidenceVetoes(fallbackVetoes, currentSubmission, ownedTasks)
        const accountingRead = await readReviewedFillAccountingEvidence(tx, auth.userId, id, ownedTasks, currentSubmission, keys)
        const currentEvidenceIds = new Set([...currentSubmission].filter(([taskId, item]) =>
          !snapshot.driftedTaskIds.has(taskId) && item.availability === "available" && item.workerReport === "submitted").map(([taskId]) => taskId))
        const accounting = new Set([...accountingRead].filter(taskId => currentEvidenceIds.has(taskId)))
        return { submission: mergeSubmissionEvidenceFallback(independentEvidence, submission, ownedTasks, snapshot), accounting }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
      evidence = current.submission
      pending = current.accounting
    } catch {
      try {
        const snapshot = await db.$transaction(tx => verifySubmissionEvidenceSnapshot(tx, auth.userId, id, ownedTasks),
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
        evidence = recoverSubmissionEvidenceAfterTransactionFailure(independentEvidence, ownedTasks, snapshot, fallbackVetoes)
      } catch { evidence = unavailableSubmissionEvidence(independentEvidence, ownedTasks) }
    }
  }
  const projected = projectApplicationTaskReadViews(ownedTasks, evidence)
  const safeTasks = ownedTasks.map((task, index) => ({ id: task.id, status: task.status, checkpoint: task.checkpoint,
    error: task.error, question: task.question, job: { company: task.job.company, role: task.job.role },
    submissionEvidence: projected[index]!.submissionEvidence,
    ...(pending.has(task.id) && projected[index]!.submissionEvidence.availability === "available"
      && projected[index]!.submissionEvidence.workerReport === "submitted" ? { accountingStatus: "pending" as const } : {}) }))
  return ok({ session: serializeSession({ ...session, questions, applicationTasks: safeTasks, execution }) })
}

/** Records the user's own most recently opened conversation. */
export async function PATCH(req: NextRequest, ctx: RouteCtx) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth

  const { id } = await ctx.params
  const result = await db.agentSession.updateMany({
    where: { id, userId: auth.userId },
    data: { lastViewedAt: new Date() },
  })
  if (result.count === 0) return err("Session not found", 404)

  return ok({ id })
}

export async function DELETE(req: NextRequest, ctx: RouteCtx) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth

  const { id } = await ctx.params
  const deleted = await db.$transaction(async tx => {
    const fence = await lockRootTaskHistorySessionExit(tx, { userId: auth.userId, sessionId: id })
    if (!fence) return false
    const result = await tx.agentSession.deleteMany({
      where: { id, userId: auth.userId, status: fence.status, source: fence.source },
    })
    await advanceRootTaskHistorySessionExitGeneration(tx, fence, result.count)
    return result.count === 1
  })
  if (!deleted) return err("Session not found", 404)

  return new Response(null, { status: 204 })
}

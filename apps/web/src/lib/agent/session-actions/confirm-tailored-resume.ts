import { Prisma, type Job, type Resume } from '@prisma/client'
import { acquireSourceMaterialFence } from '@/lib/agent/source-material-fence'

export type ConfirmTailoredResumePayload = { jobId: string; resumeId: string }
type ConfirmedJob = Pick<Job, 'id' | 'company' | 'role' | 'url' | 'status'>
type ConfirmedResume = Pick<Resume, 'id' | 'name'>

export type ConfirmTailoredResumeWriteResult =
  | { kind: 'ready'; job: ConfirmedJob; resume: ConfirmedResume }
  | { kind: 'missing' }
  | { kind: 'submitted' }
  | { kind: 'changed' }

/** Revalidate and update an approved final-resume selection under the user's source fence. */
export async function confirmTailoredResumeSourceWrite(
  tx: Prisma.TransactionClient,
  userId: string,
  payload: ConfirmTailoredResumePayload,
): Promise<ConfirmTailoredResumeWriteResult> {
  await acquireSourceMaterialFence(tx, [userId])

  const resume = await tx.resume.findFirst({
    where: { id: payload.resumeId, userId, targetJobId: payload.jobId },
    select: { id: true, name: true },
  })
  if (!resume) return { kind: 'missing' }

  const lockedJobs = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "Job"
    WHERE "id" = ${payload.jobId} AND "userId" = ${userId}
    FOR UPDATE
  `)
  if (lockedJobs.length !== 1 || lockedJobs[0]?.id !== payload.jobId) return { kind: 'missing' }

  const job = await tx.job.findFirst({
    where: { id: payload.jobId, userId },
    select: { id: true, company: true, role: true, url: true, status: true, workflowState: true, finalResumeId: true },
  })
  if (!job) return { kind: 'missing' }
  if (job.status === 'applied') return { kind: 'submitted' }

  const updated = await tx.job.updateMany({
    where: { id: job.id, userId, status: job.status, workflowState: job.workflowState, finalResumeId: job.finalResumeId },
    data: {
      finalResumeId: resume.id,
      status: 'saved',
      workflowState: 'ready_to_apply',
      analysisNote: job.url
        ? '[Application ready] Open the employer form, use the ApplyMate extension to fill it, then review and submit it yourself.'
        : '[Application ready] Missing application URL.',
    },
  })
  return updated.count === 1 ? { kind: 'ready', job, resume } : { kind: 'changed' }
}
import { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { acquireSourceMaterialFence } from '@/lib/agent/source-material-fence'

type AuditScope = { userId: string; jobId: string }
type ApplicationAuditLockOptions = { sourceMaterialFence?: boolean }

export class AuditMaterialBusyError extends Error {
  constructor() { super('Application materials are being changed') }
}

function lockNotAvailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const value = error as { code?: unknown; meta?: { code?: unknown }; cause?: unknown }
  return value.code === '55P03' || value.meta?.code === '55P03' || (value.cause !== error && lockNotAvailable(value.cause))
}

/** Optionally takes the shared user source fence before the Job lock in one short transaction. */
export async function withApplicationAuditLock<T>(
  scope: AuditScope,
  run: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: ApplicationAuditLockOptions,
): Promise<T | null> {
  try {
    return await db.$transaction(async tx => {
      if (options?.sourceMaterialFence === true) {
        // Keep audit Job/Resume locks in the same order as scheduled Gate source reads.
        await acquireSourceMaterialFence(tx, [scope.userId])
      }
      const jobs = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id" FROM "Job" WHERE "id" = ${scope.jobId} AND "userId" = ${scope.userId} FOR UPDATE
      `)
      return jobs.length === 1 ? run(tx) : null
    })
  } catch (error) {
    if (lockNotAvailable(error)) throw new AuditMaterialBusyError()
    throw error
  }
}

/** Always acquire material locks in the same order, after the application lock. */
export async function lockApplicationAuditMaterials(
  tx: Prisma.TransactionClient, scope: AuditScope, resumeId: string, coverLetterId: string | null,
): Promise<boolean> {
  const resumes = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "Resume" WHERE "id" = ${resumeId} AND "userId" = ${scope.userId} FOR UPDATE NOWAIT
  `)
  if (resumes.length !== 1) return false
  if (!coverLetterId) return true
  const letters = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "CoverLetter" WHERE "id" = ${coverLetterId} AND "userId" = ${scope.userId}
      AND "jobId" = ${scope.jobId} FOR UPDATE NOWAIT
  `)
  return letters.length === 1
}

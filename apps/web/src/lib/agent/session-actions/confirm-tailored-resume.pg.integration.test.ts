import { randomBytes } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { acquireSourceMaterialFence } from '@/lib/agent/source-material-fence'
import { confirmTailoredResumeSourceWrite } from './confirm-tailored-resume'

const testUrl = process.env.CONFIRM_TAILORED_RESUME_PG_TEST_URL
const disposable = process.env.CONFIRM_TAILORED_RESUME_PG_TEST_DISPOSABLE
const required = process.env.CONFIRM_TAILORED_RESUME_PG_TEST_REQUIRED
const enabled = Boolean(testUrl || disposable || required)
if (required === 'true' && !testUrl) throw new Error('Confirmed tailored-resume PostgreSQL test requires its dedicated disposable database URL')
if (enabled) {
  let parsed: URL
  try { parsed = new URL(testUrl ?? '') } catch { throw new Error('Invalid confirmed tailored-resume PostgreSQL test URL') }
  if (disposable !== 'true' || !['postgres:', 'postgresql:'].includes(parsed.protocol)
    || parsed.hostname !== '127.0.0.1' || parsed.port !== '5432'
    || parsed.username !== 'postgres' || parsed.password !== 'postgres'
    || parsed.pathname !== '/applymate_confirm_tailored_resume_ci' || parsed.search || parsed.hash
    || process.env.DATABASE_URL !== testUrl) {
    throw new Error('Confirmed tailored-resume test accepts only its exact dedicated loopback disposable database')
  }
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function within<T>(promise: Promise<T>, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Confirmed tailored-resume PostgreSQL barrier timed out')), ms)
    })])
  } finally { if (timer) clearTimeout(timer) }
}

async function waitForFenceBlocker(admin: PrismaClient, waiterPid: number, holderPid: number) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const rows = await admin.$queryRaw<Array<{ distinctPids: boolean; blockedByConfirmation: boolean; sameAdvisoryLock: boolean }>>`
      SELECT ${waiterPid}::int <> ${holderPid}::int AS "distinctPids",
        ${holderPid}::int = ANY(pg_blocking_pids(${waiterPid}::int)) AS "blockedByConfirmation",
        EXISTS (
          SELECT 1 FROM pg_locks AS waiting
          JOIN pg_locks AS holding
            ON holding.locktype = 'advisory' AND holding.pid = ${holderPid}::int AND holding.granted
            AND holding.database IS NOT DISTINCT FROM waiting.database
            AND holding.classid = waiting.classid AND holding.objid = waiting.objid AND holding.objsubid = waiting.objsubid
            AND holding.mode = waiting.mode
          WHERE waiting.pid = ${waiterPid}::int AND waiting.locktype = 'advisory'
            AND NOT waiting.granted AND waiting.mode = 'ExclusiveLock'
        ) AS "sameAdvisoryLock"
    `
    const state = rows[0]
    if (state?.distinctPids && state.blockedByConfirmation && state.sameAdvisoryLock) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Same-user writer did not wait on the confirmation transaction source advisory fence')
}
const integration = enabled ? describe : describe.skip
integration('confirmed tailored-resume source fence on disposable PostgreSQL', () => {
  let admin: PrismaClient | undefined
  let clientA: PrismaClient | undefined
  let clientB: PrismaClient | undefined
  let schemaCreated = false
  const schema = `confirm_resume_${randomBytes(12).toString('hex')}`

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: testUrl! } } })
    await admin.$connect()
    const existing = await admin.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM pg_tables WHERE schemaname = 'public'
    `
    if ((existing[0]?.count ?? 0) !== 0) throw new Error('Expected a fresh dedicated confirmed-resume database')
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
    schemaCreated = true
    const schemaUrl = new URL(testUrl!)
    schemaUrl.searchParams.set('schema', schema)
    clientA = new PrismaClient({ datasources: { db: { url: schemaUrl.toString() } } })
    clientB = new PrismaClient({ datasources: { db: { url: schemaUrl.toString() } } })
    await Promise.all([clientA.$connect(), clientB.$connect()])
    await clientA.$executeRawUnsafe(`CREATE TYPE "${schema}"."JobStatus" AS ENUM ('saved', 'applied', 'interview', 'offer', 'rejected')`)
    await clientA.$executeRawUnsafe(`CREATE TYPE "${schema}"."JobWorkflowState" AS ENUM ('draft', 'ready_to_apply', 'queued', 'submitting', 'submitted')`)
    await clientA.$executeRawUnsafe(`CREATE TABLE "${schema}"."Job" (
      "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "company" TEXT NOT NULL, "role" TEXT NOT NULL,
      "url" TEXT, "status" "${schema}"."JobStatus" NOT NULL DEFAULT 'saved',
      "workflowState" "${schema}"."JobWorkflowState" NOT NULL DEFAULT 'draft',
      "analysisNote" TEXT, "finalResumeId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`)
    await clientA.$executeRawUnsafe(`CREATE TABLE "${schema}"."Resume" (
      "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "name" TEXT NOT NULL, "targetJobId" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`)
  }, 30_000)

  beforeEach(async () => {
    await clientA!.$executeRaw`TRUNCATE TABLE "Resume", "Job"`
    await clientA!.$executeRaw`INSERT INTO "Job" ("id", "userId", "company", "role", "url", "status") VALUES ('job-1', 'owner-a', 'Acme', 'Engineer', 'https://jobs.example/apply', 'interview')`
    await clientA!.$executeRaw`INSERT INTO "Resume" ("id", "userId", "name", "targetJobId") VALUES ('resume-1', 'owner-a', 'Tailored Resume', 'job-1')`
  })

  afterAll(async () => {
    await clientA?.$disconnect()
    await clientB?.$disconnect()
    if (schemaCreated && admin) await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`)
    await admin?.$disconnect()
  }, 30_000)

  it.each([{ rollback: false }, { rollback: true }])('holds the source fence through Job write and releases the competitor after transaction end (rollback=$rollback)', async ({ rollback }) => {
    const written = deferred<Awaited<ReturnType<typeof confirmTailoredResumeSourceWrite>>>()
    const finish = deferred<void>()
    const confirmationPid = deferred<number>()
    const confirmation = clientA!.$transaction(async tx => {
      const result = await confirmTailoredResumeSourceWrite(tx, 'owner-a', { jobId: 'job-1', resumeId: 'resume-1' })
      const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`
      confirmationPid.resolve(rows[0]?.pid ?? 0)
      written.resolve(result)
      await finish.promise
      if (rollback) throw new Error('forced rollback after fenced confirmation')
      return result
    })
    let sourceWriter: Promise<unknown> | undefined
    try {
      await expect(within(written.promise)).resolves.toMatchObject({ kind: 'ready' })
      const writerPid = deferred<number>()
      const sourceWriterPromise = clientB!.$transaction(async tx => {
        const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`
        writerPid.resolve(rows[0]?.pid ?? 0)
        await acquireSourceMaterialFence(tx, ['owner-a'])
        return tx.resume.updateMany({ where: { id: 'resume-1', userId: 'owner-a' }, data: { name: 'Concurrent source update' } })
      })
      sourceWriter = sourceWriterPromise
      const holderPid = await within(confirmationPid.promise)
      const waiterPid = await within(writerPid.promise)
      expect(Number.isInteger(holderPid) && holderPid > 0).toBe(true)
      expect(Number.isInteger(waiterPid) && waiterPid > 0).toBe(true)
      expect(holderPid !== waiterPid).toBe(true)
      await waitForFenceBlocker(admin!, waiterPid, holderPid)
      const before = await admin!.$queryRawUnsafe<Array<{ status: string }>>(
        `SELECT "status"::text AS "status" FROM "${schema}"."Job" WHERE "id" = $1`, 'job-1')
      expect(before).toEqual([{ status: 'interview' }])

      finish.resolve()
      if (rollback) await expect(within(confirmation)).rejects.toThrow('forced rollback after fenced confirmation')
      else await expect(within(confirmation)).resolves.toMatchObject({ kind: 'ready' })
      await within(sourceWriterPromise)

      const job = await admin!.$queryRawUnsafe<Array<{ status: string; finalResumeId: string | null }>>(
        `SELECT "status"::text AS "status", "finalResumeId" FROM "${schema}"."Job" WHERE "id" = $1`, 'job-1')
      const resume = await admin!.$queryRawUnsafe<Array<{ name: string }>>(
        `SELECT "name" FROM "${schema}"."Resume" WHERE "id" = $1`, 'resume-1')
      expect(job).toEqual([rollback ? { status: 'interview', finalResumeId: null } : { status: 'saved', finalResumeId: 'resume-1' }])
      expect(resume).toEqual([{ name: 'Concurrent source update' }])
    } finally {
      finish.resolve()
      await within(Promise.allSettled([confirmation, ...(sourceWriter ? [sourceWriter] : [])]))
    }
  }, 25_000)
})
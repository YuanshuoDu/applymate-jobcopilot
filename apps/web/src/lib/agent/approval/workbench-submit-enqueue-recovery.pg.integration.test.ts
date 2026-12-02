import { createHash } from "node:crypto"
import { Prisma, type PrismaClient } from "@prisma/client"
import {
  bindReviewedApplicationSubmissionMaterial, buildAgentSelectedJobMaterial, buildApplicationSubmissionManifest, hashAgentReceiptValue,
  type ReviewedApplicationMaterialProof,
} from "@jobcopilot/shared"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { hashArtifactContent } from "../artifacts/hash"
import { currentReviewedSource, reviewedSubmitBaseArtifactSelect } from "./reviewed-submit-material-source"
import { artifactReadColumns, provisionWorkbenchArtifactRole, readWorkbenchArtifactRoleTarget } from "./workbench-submit-enqueue-role.fixture"

// This suite uses an empty disposable database. It stages no approval, handoff, or submit attempt.
const target = readWorkbenchArtifactRoleTarget(process.env.WORKBENCH_SUBMIT_RECOVERY_ROLE_PG_URL,
  process.env.WORKBENCH_SUBMIT_RECOVERY_ROLE_PG_ISOLATED)
const STAMP = new Date("2026-09-10T12:00:00.000Z")
type Tx = Prisma.TransactionClient
type Fixture = Awaited<ReturnType<typeof provisionWorkbenchArtifactRole>>
const globalPrisma = globalThis as unknown as { prisma?: PrismaClient }

async function seedMaterial(tx: Tx, userId: string) {
  const sessionId = `session_${userId}`, sourceTurnId = `source_${userId}`, rootTaskId = `root_${userId}`
  const jobId = `job_${userId}`, resumeId = `resume_${userId}`, applicationTaskId = `application_${userId}`
  const artifactId = `draft_${userId}`, versionId = `version_${userId}`, reviewId = `review_${userId}`
  const baseId = `application:${applicationTaskId}`, writerTaskId = `writer_${userId}`, reviewerTaskId = `reviewer_${userId}`
  const graphRevision = 3, version = 2, reviewerToolCallId = `review_call_${userId}`
  const graphId = "task-graph-" + createHash("sha256").update(rootTaskId).digest("hex")
  const job = { id: jobId, company: "Synthetic company", role: "Engineer", location: "Dublin", status: "saved",
    score: null, url: null, source: null, salary: null, description: "Synthetic role", keywords: null }
  const baseResume = { id: resumeId, name: "Synthetic resume", kind: "base", origin: "manual", isDefault: true,
    content: { title: "Synthetic resume" }, createdAt: STAMP.toISOString(), updatedAt: STAMP.toISOString() }
  const sourceDigest = buildAgentSelectedJobMaterial({ job, baseResume, personaFacts: [] }).preparation.sourceDigest
  const draft = "Synthetic reviewed cover letter."
  const contentHash = hashArtifactContent(draft), reviewHash = hashArtifactContent({ verdict: "passed", version })
  const proof: ReviewedApplicationMaterialProof = { jobId, sourceTurnId, rootTaskId, graphRevision, artifactId, version, contentHash,
    sourceDigest, writerTaskId, reviewerTaskId, reviewerToolCallId, reviewHash }
  const manifest = buildApplicationSubmissionManifest(
    await bindReviewedApplicationSubmissionMaterial({ applicationTaskId, jobId, resumeId, coverLetterId: null }, proof),
    await hashAgentReceiptValue("answers", null),
  )
  if (!manifest) throw new Error("Synthetic reviewed material did not produce its manifest")
  const baseHash = hashArtifactContent(manifest), ref = `application-task:${applicationTaskId}`
  const constraint = hashArtifactContent({ applicationTaskId, jobId })
  const sourceInput = { clientMessageId: `prepare_${userId}`, goal: "Prepare synthetic job material", content: [], selectedJobPreparation: { jobId } }
  const draftHead = { kind: "agent_artifact_version", artifactId, version, contentHash }
  await tx.$executeRaw`INSERT INTO "agent_sessions" ("id", "userId") VALUES (${sessionId}, ${userId})`
  await tx.$executeRaw`INSERT INTO "agent_turns" ("id", "userId", "sessionId", "rootTaskId", "source", "executionMode", "status", "input")
    VALUES (${sourceTurnId}, ${userId}, ${sessionId}, ${rootTaskId}, 'user', 'canonical_task_graph', 'completed', ${JSON.stringify(sourceInput)}::jsonb)`
  await tx.$executeRaw`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "role", "taskType", "depth", "status")
    VALUES (${rootTaskId}, ${sessionId}, ${sourceTurnId}, ${rootTaskId}, 'orchestrator', 'root', 0, 'completed')`
  await tx.$executeRaw`INSERT INTO "agent_items" ("id", "sessionId", "turnId", "taskId", "type", "revision")
    VALUES (${graphId}, ${sessionId}, ${sourceTurnId}, ${rootTaskId}, 'task_graph', ${graphRevision})`
  await tx.$executeRaw`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "description", "createdAt", "updatedAt")
    VALUES (${jobId}, ${userId}, ${job.company}, ${job.role}, ${job.location}, ${job.status}, ${job.description}, ${STAMP}, ${STAMP})`
  await tx.$executeRaw`INSERT INTO "Resume" ("id", "userId", "name", "kind", "origin", "isDefault", "content", "createdAt", "updatedAt")
    VALUES (${resumeId}, ${userId}, ${baseResume.name}, ${baseResume.kind}, ${baseResume.origin}, true, ${JSON.stringify(baseResume.content)}::jsonb, ${STAMP}, ${STAMP})`
  await tx.$executeRaw`INSERT INTO "agent_artifact" ("id", "userId", "jobId", "artifactType", "lifecycle", "baseId", "baseHash",
    "content", "hash", "constraintHash", "provenanceRefs", "evidenceRefs", "version") VALUES
    (${baseId}, ${userId}, ${jobId}, 'application', 'base', ${baseId}, ${baseHash}, ${JSON.stringify(manifest)}::jsonb,
      ${baseHash}, ${constraint}, ARRAY[${ref}], ARRAY[${ref}], 1),
    (${artifactId}, ${userId}, ${jobId}, 'cover_letter', 'draft', ${baseId}, ${baseHash}, ${JSON.stringify(draftHead)}::jsonb,
      ${contentHash}, ${constraint}, ARRAY[${ref}], ARRAY[${ref}], ${version})`
  await tx.$executeRaw`INSERT INTO "agent_artifact_version" ("id", "artifactId", "version", "userId", "sessionId", "jobId", "artifactType",
    "content", "contentHash", "sourceDigest", "taskId", "requestHash")
    VALUES (${versionId}, ${artifactId}, ${version}, ${userId}, ${sessionId}, ${jobId}, 'cover_letter',
      ${JSON.stringify(draft)}::jsonb, ${contentHash}, ${sourceDigest}, ${writerTaskId}, ${hashArtifactContent({ writerTaskId })})`
  await tx.$executeRaw`INSERT INTO "agent_artifact_review" ("id", "artifactVersionId", "userId", "sessionId", "jobId", "artifactId", "version",
    "contentHash", "sourceDigest", "currentSourceDigest", "status", "taskId", "toolCallId", "reviewHash")
    VALUES (${reviewId}, ${versionId}, ${userId}, ${sessionId}, ${jobId}, ${artifactId}, ${version},
      ${contentHash}, ${sourceDigest}, ${sourceDigest}, 'passed', ${reviewerTaskId}, ${reviewerToolCallId}, ${reviewHash})`
  return { userId, sessionId, baseId, artifactId, versionId, reviewId, proof, manifest, baseHash }
}

type Material = Awaited<ReturnType<typeof seedMaterial>>
function readBase(tx: Tx, material: Material) {
  return tx.agentArtifact.findFirst({ where: { id: material.baseId, userId: material.userId }, select: reviewedSubmitBaseArtifactSelect })
}

function assertNoColumnAccess(withTenantContext: typeof import("../../db/tenant-context").withTenantContext, userId: string, query: Prisma.Sql) {
  return expect(withTenantContext(userId, tx => tx.$queryRaw(query))).rejects.toMatchObject({ code: "P2010", meta: { code: "42501" } })
}

describe.skipIf(target === null)("restricted Web Workbench material reads", () => {
  let fixture: Fixture | undefined, runtime: PrismaClient | undefined
  let withTenantContext: typeof import("../../db/tenant-context").withTenantContext
  let first: Material, second: Material

  beforeAll(async () => {
    if (!target || globalPrisma.prisma) throw new Error("Run the guarded material ACL suite in an isolated Web test process")
    fixture = await provisionWorkbenchArtifactRole(target)
    const [firstMaterial, secondMaterial] = await fixture.asAdministrator(async tx => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`
      return [await seedMaterial(tx, "fixture_owner_first"), await seedMaterial(tx, "fixture_owner_second")] as const
    })
    first = firstMaterial
    second = secondMaterial
    vi.stubEnv("DATABASE_URL", fixture.appUrl)
    vi.stubEnv("RLS_RUNTIME_MODE", "on")
    vi.stubEnv("RLS_CANDIDATE_ROLE", fixture.role)
    vi.resetModules()
    runtime = (await import("../../db")).db
    withTenantContext = (await import("../../db/tenant-context")).withTenantContext
  }, 30_000)

  afterAll(async () => {
    try { await runtime?.$disconnect() }
    finally {
      if (runtime) delete globalPrisma.prisma
      try { await fixture?.close() }
      finally { vi.unstubAllEnvs() }
    }
  }, 20_000)

  it("observes the real effective Web role, isolated database and transaction-local owner", async () => {
    const pids: number[] = []
    for (const owner of [first.userId, second.userId]) {
      const [row] = await withTenantContext(owner, tx => tx.$queryRaw<{
        pid: number; effective: string; login: string; owner: string; database: string; schema: string
        superuser: boolean; bypassRls: boolean; canLogin: boolean; active: boolean
      }[]>`SELECT pg_backend_pid() AS "pid", current_user::text AS "effective", session_user::text AS "login",
        current_setting('app.user_id', true) AS "owner", current_database() AS "database", current_schema() AS "schema",
        rolsuper AS "superuser", rolbypassrls AS "bypassRls", rolcanlogin AS "canLogin",
        row_security_active('agent_artifact') AND row_security_active('agent_artifact_version')
          AND row_security_active('agent_artifact_review') AS "active"
        FROM pg_roles WHERE rolname = current_user`)
      expect(row).toMatchObject({ effective: fixture!.role, login: fixture!.login, owner,
        database: fixture!.database, schema: fixture!.schema, superuser: false, bypassRls: false, canLogin: false, active: true })
      pids.push(row!.pid)
    }
    const [reset] = await runtime!.$queryRaw<{ pid: number; effective: string; owner: string | null }[]>`SELECT
      pg_backend_pid() AS "pid", current_user::text AS "effective", NULLIF(current_setting('app.user_id', true), '') AS "owner"`
    expect(pids).toEqual([reset?.pid, reset?.pid])
    expect(reset).toMatchObject({ effective: fixture!.login, owner: null })
  })

  it("reads each owner's real manifest and verifies their selected draft, version and review through production queries", async () => {
    for (const material of [first, second]) {
      await withTenantContext(material.userId, async tx => {
        expect(await readBase(tx, material)).toMatchObject({
          id: material.baseId, userId: material.userId, hash: material.baseHash, content: material.manifest,
        })
        expect(await currentReviewedSource(tx, material.userId, material.sessionId, material.proof)).toBe(true)
      })
    }
  })

  it("hides the other owner's actual rows and refuses a forged source scope", async () => {
    for (const [actual, foreign] of [[first, second], [second, first]] as const) {
      await withTenantContext(actual.userId, async tx => {
        expect(await readBase(tx, foreign)).toBeNull()
        expect(await currentReviewedSource(tx, foreign.userId, foreign.sessionId, foreign.proof)).toBe(false)
        // ID-only lookups prove RLS independently of an ORM owner predicate.
        expect(await tx.$queryRaw`SELECT "id" FROM "agent_artifact" WHERE "id" IN (${foreign.baseId}, ${foreign.artifactId})`).toEqual([])
        expect(await tx.$queryRaw`SELECT "id" FROM "agent_artifact_version" WHERE "id" = ${foreign.versionId}`).toEqual([])
        expect(await tx.$queryRaw`SELECT "id" FROM "agent_artifact_review" WHERE "id" = ${foreign.reviewId}`).toEqual([])
      })
    }
  })

  it("grants exactly the material SELECT columns and rejects artifact timestamps and unused metadata", async () => {
    const observed = await withTenantContext(first.userId, tx => tx.$queryRaw<{ relation: string; column: string }[]>`
      SELECT c.relname::text AS "relation", a.attname::text AS "column"
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = current_schema() AND c.relname IN ('agent_artifact', 'agent_artifact_version', 'agent_artifact_review')
        AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(current_user, c.oid, a.attnum, 'SELECT')
      ORDER BY c.relname, a.attname`)
    for (const [relation, columns] of Object.entries(artifactReadColumns)) {
      expect(observed.filter(row => row.relation === relation).map(row => row.column).sort()).toEqual([...columns].sort())
    }
    expect(Object.keys(reviewedSubmitBaseArtifactSelect).sort()).toEqual([...artifactReadColumns.agent_artifact].sort())
    await assertNoColumnAccess(withTenantContext, first.userId, Prisma.sql`SELECT "createdAt" FROM "agent_artifact"`)
    await assertNoColumnAccess(withTenantContext, first.userId, Prisma.sql`SELECT "updatedAt" FROM "agent_artifact"`)
    await assertNoColumnAccess(withTenantContext, first.userId, Prisma.sql`SELECT "requestHash" FROM "agent_artifact_version"`)
    await assertNoColumnAccess(withTenantContext, first.userId, Prisma.sql`SELECT "findings" FROM "agent_artifact_review"`)
  })

  it("fails closed when the verified role loses a required review column", async () => {
    const readSource = () => withTenantContext(first.userId, tx => currentReviewedSource(tx, first.userId, first.sessionId, first.proof))
    expect(await readSource()).toBe(true)
    await fixture!.grantReviewHash(false)
    try {
      await assertNoColumnAccess(withTenantContext, first.userId, Prisma.sql`SELECT "reviewHash" FROM "agent_artifact_review"`)
      await expect(readSource()).rejects.toThrow()
    } finally { await fixture!.grantReviewHash(true) }
    expect(await readSource()).toBe(true)
  })
})

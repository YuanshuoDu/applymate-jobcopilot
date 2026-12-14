import { randomUUID } from "node:crypto"
import { PrismaClient } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope, parseObjectiveApplicationApprovalSet } from "@jobcopilot/agent-protocol"
import { buildObjectiveApplicationResumeWitness, buildObjectiveApplicationReviewMemberProof } from "@jobcopilot/shared"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { protocolScope } from "../approval/types"
import { hashArtifactContent } from "../artifacts/hash"
import {
  loadLockedObjectiveApprovalSetMembers, type LoadedObjectiveApprovalSetMember,
} from "./objective-approval-set-decision-data"
import {
  parseObjectiveApplicationApprovalRetirement, readObjectiveApplicationApprovalRetirement,
  recordObjectiveApplicationApprovalRetirement,
} from "./objective-application-approval-retirement"

const EXPECTED_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_custom_agent_role_ci"

function guardedUrl(): string | null {
  const url = process.env.CUSTOM_AGENT_ROLE_PG_TEST_URL
  const requested = url !== undefined || process.env.CUSTOM_AGENT_ROLE_PG_TEST_DISPOSABLE !== undefined
    || process.env.CUSTOM_AGENT_ROLE_PG_TEST_REQUIRED !== undefined
  if (!requested) return null
  if (process.env.CI !== "true" || process.env.CUSTOM_AGENT_ROLE_PG_TEST_DISPOSABLE !== "true"
    || process.env.CUSTOM_AGENT_ROLE_PG_TEST_REQUIRED !== "true" || url !== EXPECTED_URL
    || process.env.DATABASE_URL !== EXPECTED_URL) {
    throw new Error("Objective retirement PostgreSQL tests require the fixed disposable Objective CI database")
  }
  return url
}

const databaseUrl = guardedUrl()
const describeWithDatabase = databaseUrl ? describe : describe.skip
let ownerClient: PrismaClient | undefined
let contenderClient: PrismaClient | undefined
let observerClient: PrismaClient | undefined
const testUserIds = new Set<string>()

function client(url: string): PrismaClient {
  const parsed = new URL(url)
  parsed.searchParams.set("connection_limit", "1")
  return new PrismaClient({ datasources: { db: { url: parsed.toString() } } })
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function createFixture(db: PrismaClient) {
  const suffix = randomUUID(), userId = `objective-retirement-lock-${suffix}`
  testUserIds.add(userId)
  await db.user.create({ data: { id: userId, email: `${userId}@example.invalid` } })
  const job = await db.job.create({ data: { userId, company: "Synthetic", role: "Current" } })
  const session = await db.agentSession.create({ data: { userId, goal: "Synthetic objective", source: "chat", status: "running" } })
  const [reviewTurn, sourceTurn] = await Promise.all([
    db.agentTurn.create({ data: { userId, sessionId: session.id, source: "user", status: "waiting_for_approval",
      input: {}, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } }),
    db.agentTurn.create({ data: { userId, sessionId: session.id, source: "user", status: "completed",
      input: {}, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } }),
  ])
  const task = await db.applicationTask.create({ data: { userId, jobId: job.id, sessionId: session.id } })
  const setId = `retirement-set-${suffix}`, slotOrdinal = 1, toolCallId = `review-call-${suffix}`
  const resumeWitness = buildObjectiveApplicationResumeWitness({ userId, jobId: job.id,
    resumeId: `resume-${suffix}`, finalResumeAssignmentRevision: 1, materialRevision: 1,
    material: { name: "Synthetic", content: { experience: ["verified"] }, templateId: "resume", templateOptions: null,
      kind: "adapted", targetJobId: job.id, parentResumeId: "resume-base", basicsDetached: false } })
  if (!resumeWitness) throw new Error("Synthetic Resume witness could not be built")
  const proof = buildObjectiveApplicationReviewMemberProof({ resumeWitness, source: {
    jobId: job.id, sourceTurnId: sourceTurn.id, rootTaskId: `root-${suffix}`, graphItemId: `graph-${suffix}`,
    graphRevision: 1, finalItemId: `final-${suffix}`, slotOrdinal, writerTaskId: `writer-${suffix}`,
    reviewerTaskId: `reviewer-${suffix}`, reviewerToolCallId: toolCallId, reviewHash: `sha256:${"a".repeat(64)}`,
    artifactId: `artifact-${suffix}`, version: 1, contentHash: `sha256:${"b".repeat(64)}`,
    sourceDigest: `sha256:${"c".repeat(64)}`,
  } })
  if (!proof) throw new Error("Synthetic review proof could not be built")
  const expiresAt = new Date(Date.now() + 60_000)
  const approvalId = `objective-review:${setId}:${slotOrdinal}`
  const resourceHash = bareHash(hashArtifactContent({ kind: "review_application", userId, sessionId: session.id,
    jobId: job.id, applicationTaskId: task.id, slotOrdinal }))
  const materialHash = proof.materialProofHash
  const answersHash = bareHash(hashArtifactContent({ kind: "review_application", formAnswers: null }))
  const nonceHash = await hashApprovalNonce(`objective-retirement-${suffix}`)
  const scopeHash = await hashApprovalScope(protocolScope({ userId, sessionId: session.id, turnId: reviewTurn.id,
    jobId: job.id, toolCallId, action: "review_application", resourceHash, materialHash, answersHash,
    revision: 0, expiresAt }, nonceHash))
  const approval = await db.agentApproval.create({ data: { userId, sessionId: session.id, turnId: reviewTurn.id,
    id: approvalId, taskId: task.id, jobId: job.id, toolCallId, type: "review_application", status: "pending",
    title: "Synthetic review", body: "Synthetic review", payload: { schema: "objective-application-approval-set-member.v1",
      setId, sourceTurnId: sourceTurn.id, slotOrdinal, proof }, resourceHash, materialHash, answersHash, scopeHash, nonceHash,
    revision: 0, expiresAt } })
  const approvalSet = parseObjectiveApplicationApprovalSet({ schema: "objective-application-approval-set.v1",
    waitKind: "approval_set", setId, sourceTurnId: sourceTurn.id, intentHash: "d".repeat(64),
    expiresAt: expiresAt.toISOString(), members: [{ slotOrdinal, approvalId }] })
  if (!approvalSet) throw new Error("Synthetic approval set could not be built")
  const members = await db.$transaction(tx => loadLockedObjectiveApprovalSetMembers(tx,
    { userId, sessionId: session.id, expectedTurnId: reviewTurn.id, approvalId }, approvalSet))
  if (members.length !== 1 || members[0]?.row.id !== approval.id) throw new Error("Synthetic scoped approval could not be loaded")
  const member: LoadedObjectiveApprovalSetMember = members[0]
  const expected = { userId, sessionId: session.id, reviewTurnId: reviewTurn.id, sourceTurnId: sourceTurn.id,
    setId, slotOrdinal, jobId: job.id, applicationTaskId: task.id, approvalId: approval.id,
    receiptRevision: approval.revision }
  return { task, approval, member, expected }
}

function bareHash(value: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) throw new Error("Synthetic approval hash is invalid")
  return value.slice("sha256:".length)
}

async function waitForBlocker(blockerPid: number, waitingPid: number): Promise<boolean> {
  const deadline = Date.now() + 1_500
  while (Date.now() < deadline) {
    const rows = await observerClient!.$queryRaw<Array<{ blocked: boolean }>>`
      SELECT ${blockerPid}::int = ANY(pg_blocking_pids(${waitingPid}::int)) AS blocked
    `
    if (rows[0]?.blocked) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return false
}

describeWithDatabase("Objective approval retirement task-row lock on disposable PostgreSQL", () => {
  beforeAll(async () => {
    ownerClient = client(databaseUrl!)
    contenderClient = client(databaseUrl!)
    observerClient = client(databaseUrl!)
    await Promise.all([ownerClient.$connect(), contenderClient.$connect(), observerClient.$connect()])
  })

  afterAll(async () => {
    try {
      if (ownerClient && testUserIds.size) await ownerClient.user.deleteMany({ where: { id: { in: [...testUserIds] } } })
    } finally {
      await Promise.all([ownerClient?.$disconnect(), contenderClient?.$disconnect(), observerClient?.$disconnect()])
    }
  })

  it("leaves normal expiry evidence unavailable when the exact Task was detached before its lock", async () => {
    const fixture = await createFixture(ownerClient!)
    await contenderClient!.applicationTask.update({ where: { id: fixture.task.id }, data: { sessionId: null } })
    await ownerClient!.$transaction(async tx => {
      await tx.agentApproval.update({ where: { id: fixture.approval.id }, data: { status: "expired", decidedAt: new Date() } })
      await recordObjectiveApplicationApprovalRetirement(tx, fixture.member, fixture.expected.setId,
        fixture.expected.sourceTurnId, "approval_ttl_reached")
    })
    expect(await ownerClient!.applicationTaskEvent.count({ where: { taskId: fixture.task.id } })).toBe(0)
    expect(await ownerClient!.agentApproval.findUnique({ where: { id: fixture.approval.id }, select: { status: true } }))
      .toEqual({ status: "expired" })
  })

  it("rechecks the exact Task scope after waiting behind a concurrent detach", async () => {
    const fixture = await createFixture(ownerClient!), detachReady = deferred<number>(), releaseDetach = deferred<void>()
    const detachment = contenderClient!.$transaction(async tx => {
      const pid = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      await tx.applicationTask.update({ where: { id: fixture.task.id }, data: { sessionId: null } })
      detachReady.resolve(pid[0]!.pid)
      await releaseDetach.promise
    })
    let retirement: Promise<void> | undefined
    try {
      const blockerPid = await Promise.race([detachReady.promise, detachment.then(() => {
        throw new Error("Detach transaction ended before its row lock was observed")
      })])
      const waiting = deferred<number>()
      retirement = ownerClient!.$transaction(async tx => {
        await tx.agentApproval.update({ where: { id: fixture.approval.id }, data: { status: "expired", decidedAt: new Date() } })
        const pid = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        waiting.resolve(pid[0]!.pid)
        await recordObjectiveApplicationApprovalRetirement(tx, fixture.member, fixture.expected.setId,
          fixture.expected.sourceTurnId, "approval_ttl_reached")
      })
      const waitingPid = await Promise.race([waiting.promise, retirement.then(() => {
        throw new Error("Retirement transaction ended before its exact Task lock was observed")
      })])
      expect(await waitForBlocker(blockerPid, waitingPid)).toBe(true)
      releaseDetach.resolve()
      await Promise.all([detachment, retirement])
      expect(await ownerClient!.applicationTaskEvent.count({ where: { taskId: fixture.task.id,
        type: "objective_application_review_retired" } })).toBe(0)
      expect(await ownerClient!.agentApproval.findUnique({ where: { id: fixture.approval.id }, select: { status: true } }))
        .toEqual({ status: "expired" })
      expect(await ownerClient!.applicationTask.findUnique({ where: { id: fixture.task.id }, select: { sessionId: true } }))
        .toEqual({ sessionId: null })
    } finally {
      releaseDetach.resolve()
      await Promise.allSettled([detachment, ...(retirement ? [retirement] : [])])
    }
  })

  it("holds the exact Task row through the receipt write before a concurrent detach", async () => {
    const fixture = await createFixture(ownerClient!), ready = deferred<number>(), release = deferred<void>()
    const holder = ownerClient!.$transaction(async tx => {
      await tx.agentApproval.update({ where: { id: fixture.approval.id }, data: { status: "expired", decidedAt: new Date() } })
      await recordObjectiveApplicationApprovalRetirement(tx, fixture.member, fixture.expected.setId,
        fixture.expected.sourceTurnId, "approval_ttl_reached")
      const pid = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      ready.resolve(pid[0]!.pid)
      await release.promise
    })
    let detachTransaction: Promise<unknown> | undefined
    try {
      const blockerPid = await Promise.race([ready.promise, holder.then(() => {
        throw new Error("Retirement transaction ended before lock observation")
      })])
      const waiting = deferred<number>()
      detachTransaction = contenderClient!.$transaction(async tx => {
        const pid = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        waiting.resolve(pid[0]!.pid)
        await tx.applicationTask.update({ where: { id: fixture.task.id }, data: { sessionId: null } })
      })
      const waitingPid = await waiting.promise
      expect(await waitForBlocker(blockerPid, waitingPid)).toBe(true)
      release.resolve()
      await Promise.all([holder, detachTransaction])
      const events = await ownerClient!.applicationTaskEvent.findMany({ where: { taskId: fixture.task.id,
        type: "objective_application_review_retired" }, select: { id: true, taskId: true, type: true,
        actor: true, body: true, data: true } })
      expect(events).toHaveLength(1)
      expect(parseObjectiveApplicationApprovalRetirement(events[0], fixture.expected)).toBe("approval_ttl_reached")
      await expect(readObjectiveApplicationApprovalRetirement(ownerClient!, fixture.expected)).resolves.toBeUndefined()
      expect(await ownerClient!.applicationTask.findUnique({ where: { id: fixture.task.id }, select: { sessionId: true } }))
        .toEqual({ sessionId: null })
    } finally {
      release.resolve()
      await Promise.allSettled([holder, ...(detachTransaction ? [detachTransaction] : [])])
    }
  })
})

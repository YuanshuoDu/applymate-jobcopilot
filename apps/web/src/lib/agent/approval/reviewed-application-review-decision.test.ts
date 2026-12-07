import { createHash } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, REVIEWED_APPLICATION_REVIEW_INTENT } from "@jobcopilot/agent-protocol"
import { buildAgentSelectedJobMaterial, hashReviewedApplicationMaterialProof } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { hashArtifactContent } from "../artifacts/hash"
import { readReviewedApplicationReviewDecision } from "./reviewed-application-review-decision"

const tenant = vi.hoisted(() => ({
  rls: vi.fn(() => false), userId: vi.fn(() => "owner-1"), authenticated: vi.fn(() => false),
}))
vi.mock("@/lib/db/tenant-store", () => ({
  tenantRlsEnabled: tenant.rls, currentTenantUserId: tenant.userId,
  isTenantContextAuthenticated: tenant.authenticated,
}))

const userId = "owner-1", sessionId = "session-1", turnId = "review-turn-1", jobId = "job-1", taskId = "task-1"
const sourceTurnId = "source-turn-1", rootTaskId = "source-root-1", artifactId = "artifact-1", version = 2
const approvalId = "reviewed-application-review:" + turnId, toolCallId = "review_application:" + turnId
const itemId = "agent-wait:approval:" + approvalId
const now = new Date("2026-12-01T04:02:06.000Z"), expiresAt = new Date("2026-12-01T04:17:06.000Z")
const nonce = "old-review-nonce", action = "review_application" as const

type Criteria = Record<string, unknown>
type Query = { where: Criteria }
function matches(row: object, where: Criteria): boolean {
  return Object.entries(where).every(([key, value]) => Reflect.get(row, key) === value)
}
function findFirst<T extends object>(row: T) {
  return vi.fn(async ({ where }: Query) => matches(row, where) ? row : null)
}

// Mirrors Worker issueInTransaction and the private event committed beside its Wait.
async function fixture() {
  const identity = { userId, sessionId, jobId }, revision = 3
  const job = { id: jobId, company: "Synthetic company", role: "Engineer", location: "Dublin", status: "saved",
    score: null, url: null, source: null, salary: null, description: "Current synthetic role", keywords: null }
  const baseResume = { id: "resume-1", name: "Base CV", kind: "base", origin: "manual", isDefault: true,
    content: { title: "Current resume" }, createdAt: now.toISOString(), updatedAt: now.toISOString() }
  const personaFacts = ["first", "second"].map(key => ({
    id: key, key, category: "work", value: "private " + key, source: "user", sourceRef: null, confidence: 1, allowedUses: ["cover_letter"],
  }))
  const material = buildAgentSelectedJobMaterial({ job, baseResume, personaFacts })
  const content = "Private synthetic cover letter"
  const proof = { jobId, sourceTurnId, rootTaskId, graphRevision: 4, writerTaskId: "writer-1", reviewerTaskId: "reviewer-1",
    reviewerToolCallId: "review-tool-1", reviewHash: hashArtifactContent("passed"), artifactId, version,
    contentHash: hashArtifactContent(content), sourceDigest: material.preparation.sourceDigest }
  const receiptScope = { action, toolCallId, revision, expiresAt: expiresAt.toISOString(),
    resourceHash: hashArtifactContent({ kind: action, ...identity, applicationTaskId: taskId }).slice(7),
    materialHash: (await hashReviewedApplicationMaterialProof(proof))!,
    answersHash: hashArtifactContent({ kind: action, formAnswers: null }).slice(7) }
  const scope = { ...identity, ...receiptScope, turnId, nonceHash: await hashApprovalNonce(nonce) }
  const impact = { externalSubmission: false, jobId }
  const approval = { ...identity, id: approvalId, turnId: turnId as string | null, taskId: taskId as string | null,
    toolCallId, type: action, status: "pending", title: "Review selected application", expiresAt, revision,
    body: "Approve these reviewed materials for a later form fill. This approval does not authorize submission.",
    payload: { applicationTaskId: taskId, jobId }, impact, resourceHash: receiptScope.resourceHash,
    materialHash: receiptScope.materialHash, answersHash: receiptScope.answersHash, nonceHash: scope.nonceHash,
    scopeHash: await hashApprovalScope(scope), decidedAt: null, consumedAt: null, session: { userId, status: "active" } }
  const reviewTurn = { userId, sessionId, id: turnId, rootTaskId: "review-root-1", source: "user",
    executionMode: "canonical_task_graph", status: "waiting_for_approval", revision: revision + 1,
    input: { clientMessageId: "review-command", intent: { ...REVIEWED_APPLICATION_REVIEW_INTENT, sourceTurnId, jobId } } as Criteria }
  const issueEvent = { taskId, type: "reviewed_application_review_issued", actor: "worker",
    body: "Reviewed application approval binding recorded.", data: {
      schemaVersion: "agent-harness.v2.reviewed-application-review-binding.v1", approvalId,
      reviewTurnId: turnId, applicationTaskId: taskId, ...identity, proof, receiptScope,
    } }
  const wait = { id: itemId, sessionId, turnId, stepId: null, taskId: null, type: "approval_request",
    phase: "commentary", status: "started", revision: 0, startedAt: now, completedAt: null, content: {
      waitKind: "approval", approvalId, toolCallId, action, title: approval.title, body: approval.body,
      impact, scopeHash: approval.scopeHash, receiptRevision: revision, expiresAt: expiresAt.toISOString(), decision: null,
    } }
  const request = { sessionId, turnId, taskId, itemId: null, actor: "orchestrator", type: "approval.requested",
    correlationId: approvalId, idempotencyKey: "approval:" + approvalId + ":requested",
    payload: { approvalId, action, scopeHash: approval.scopeHash, revision } }
  // projectApprovalWaitInTransaction emits item.started with taskId null.
  const started = { sessionId, turnId, taskId: null as string | null, itemId, actor: "orchestrator", type: "item.started",
    correlationId: itemId, idempotencyKey: "agent-wait:" + itemId + ":started",
    payload: { itemId, waitKind: "approval", approvalId, toolCallId } }
  const task = { ...identity, id: taskId, resumeId: baseResume.id, status: "waiting_for_user", checkpoint: "materials_ready",
    workerTaskId: null, fillTurnId: null, fillTurnSessionId: null, fillTurnUserId: null, startedAt: null, completedAt: null }
  const sourceTurn = { id: sourceTurnId, rootTaskId, userId, sessionId, source: "user", executionMode: "canonical_task_graph",
    status: "completed", input: { clientMessageId: "message-1", content: [], goal: "Prepare materials", selectedJobPreparation: { jobId } } as Criteria }
  const root = { id: rootTaskId, sessionId, turnId: sourceTurnId, rootTaskId, parentTaskId: null, role: "orchestrator",
    taskType: "root", depth: 0, status: "completed" }
  const graph = { id: "task-graph-" + createHash("sha256").update(rootTaskId).digest("hex"), sessionId, turnId: sourceTurnId,
    taskId: rootTaskId, type: "task_graph", revision: proof.graphRevision }
  const head = { id: artifactId, userId, jobId, lifecycle: "draft", artifactType: "cover_letter", version, hash: proof.contentHash,
    content: { kind: "agent_artifact_version", artifactId, version, contentHash: proof.contentHash } }
  const draft = { id: "version-2", ...identity, artifactId, version, artifactType: "cover_letter", taskId: proof.writerTaskId,
    content, contentHash: proof.contentHash, sourceDigest: proof.sourceDigest }
  const review = { id: "passed-review", ...identity, artifactVersionId: draft.id, artifactId, version,
    contentHash: proof.contentHash, sourceDigest: proof.sourceDigest, currentSourceDigest: proof.sourceDigest,
    status: "passed", taskId: proof.reviewerTaskId, toolCallId: proof.reviewerToolCallId, reviewHash: proof.reviewHash }
  const issueEvents = [issueEvent], auditEvents = [request, started], reviews = [review]
  const tx = {
    agentApproval: { findFirst: findFirst(approval) },
    agentTurn: { findFirst: vi.fn(async ({ where }: Query) => [reviewTurn, sourceTurn].find(row => matches(row, where)) ?? null) },
    agentItem: { findFirst: vi.fn(async ({ where }: Query) => [wait, graph].find(row => matches(row, where)) ?? null) },
    applicationTaskEvent: { findMany: vi.fn(async ({ where, take }: {
      where: { taskId: string; type: string; OR: { data: { path: [string]; equals: string } }[] }; take: number
    }) => issueEvents.filter(row => row.taskId === where.taskId && row.type === where.type
      && where.OR.some(({ data }) => Reflect.get(row.data, data.path[0]) === data.equals)).slice(0, take)) },
    agentEvent: { findMany: vi.fn(async ({ where, take }: {
      where: { sessionId: string; turnId: string; OR: Criteria[] }; take: number
    }) => auditEvents.filter(row => row.sessionId === where.sessionId && row.turnId === where.turnId
      && where.OR.some(condition => matches(row, condition))).slice(0, take)) },
    applicationTask: { findFirst: findFirst(task) },
    subAgentTask: { findFirst: findFirst(root) },
    agentArtifact: { findFirst: findFirst(head) },
    agentArtifactVersion: { findFirst: vi.fn(async ({ where, select }: {
      where: Criteria; select: { reviews?: { where: Criteria; take: number } }
    }) => {
      if (!matches(draft, where) || !select.reviews) return null
      return { content: draft.content, reviews: reviews.filter(row => matches(row, select.reviews!.where))
        .slice(0, select.reviews.take).map(row => ({ id: row.id })) }
    }) },
    agentArtifactReview: { findMany: vi.fn(async ({ where, take }: Query & { take: number }) =>
      reviews.filter(row => matches(row, where)).slice(0, take)) },
    $queryRaw: vi.fn(async (_query: unknown): Promise<unknown[]> => []),
    $queryRawUnsafe: vi.fn(async (sql: string, ...args: unknown[]) => {
      if (!sql.trimStart().startsWith("SELECT")) throw new Error("expected a read")
      if (sql.includes('FROM "Job"') && args[0] === jobId && args[1] === userId) return [job]
      if (sql.includes('FROM "Resume"') && args[0] === userId && args[1] === null) return [baseResume]
      if (sql.includes("FROM persona_facts") && args[0] === userId && args[1] === null && args[2] === "cover_letter") return personaFacts
      throw new Error("unexpected query or owner")
    }),
  }
  type Options = Partial<Parameters<typeof readReviewedApplicationReviewDecision>[1]>
  const decide = (options: Options = {}) => readReviewedApplicationReviewDecision(tx as unknown as Prisma.TransactionClient, {
    approvalId: approval.id, userId, sessionId, now, decision: "approved", sourceMaterialFenceAcquired: true,
    receiptNonce: nonce, ...options,
  })
  return { decide, tx, approval, scope, reviewTurn, sourceTurn, issueEvents, issueEvent, wait, request, started, auditEvents,
    task, graph, head, draft, review, reviews, job, baseResume, personaFacts }
}

const unavailable = { status: "unavailable" }
const approved = { status: "reviewed_approved", jobId, sourceTurnId }

describe("readReviewedApplicationReviewDecision", () => {
  beforeEach(() => {
    tenant.rls.mockReset().mockReturnValue(false)
    tenant.userId.mockReset().mockReturnValue(userId)
    tenant.authenticated.mockReset().mockReturnValue(false)
  })

  it("uses signed private material reads under the restricted login without direct artifact-table reads", async () => {
    tenant.rls.mockReturnValue(true)
    tenant.authenticated.mockReturnValue(true)
    const state = await fixture()
    state.tx.$queryRaw.mockImplementation(async query => {
      const sql = String(query)
      if (sql.includes("app_read_owned_cover_letter_head")) return [state.head]
      if (sql.includes("app_read_owned_reviewed_cover_letter_version")) return [{ content: state.draft.content }]
      throw new Error("unexpected private reader")
    })

    await expect(state.decide()).resolves.toEqual(approved)
    expect(state.tx.$queryRaw).toHaveBeenCalledTimes(2)
    expect(state.tx.agentArtifactVersion.findFirst).not.toHaveBeenCalled()
    expect(state.tx.agentArtifactReview.findMany).not.toHaveBeenCalled()
  })

  it("fails closed when the restricted read lacks authenticated tenant context", async () => {
    tenant.rls.mockReturnValue(true)
    const state = await fixture()

    await expect(state.decide()).resolves.toEqual(unavailable)
    expect(state.tx.$queryRaw).not.toHaveBeenCalled()
    expect(state.tx.agentArtifactVersion.findFirst).not.toHaveBeenCalled()
    expect(state.tx.agentArtifactReview.findMany).not.toHaveBeenCalled()
  })

  it("uses the current owned proof and returns the verified Job and issued source Turn", async () => {
    const state = await fixture()
    await expect(state.decide()).resolves.toEqual(approved)
    await expect(state.decide({ requestedSourceTurnId: sourceTurnId })).resolves.toEqual(approved)
    expect(state.tx.$queryRawUnsafe.mock.calls.map(([, ...values]) => values).slice(0, 3)).toEqual([
      [jobId, userId], [userId, null], [userId, null, "cover_letter"],
    ])
  })

  it("refuses a marked review when the owner source fence was not acquired", async () => {
    const state = await fixture()
    await expect(state.decide({ sourceMaterialFenceAcquired: false })).resolves.toEqual(unavailable)
    expect(state.tx.$queryRawUnsafe).not.toHaveBeenCalled()
  })

  it("accepts the exact earlier Objective-pinned selected-source envelope", async () => {
    const state = await fixture()
    state.sourceTurn.input.intent = OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT
    await expect(state.decide()).resolves.toEqual(approved)
  })

  it("uses the rotated scope and nonce without comparing them to the issuance hash", async () => {
    const state = await fixture(), rotated = "rotated-review-nonce"
    state.approval.nonceHash = await hashApprovalNonce(rotated)
    state.approval.scopeHash = await hashApprovalScope({ ...state.scope, nonceHash: state.approval.nonceHash })
    state.wait.content.scopeHash = state.approval.scopeHash
    expect(state.request.payload.scopeHash).not.toBe(state.approval.scopeHash)
    await expect(state.decide()).resolves.toEqual(unavailable)
    await expect(state.decide({ receiptNonce: rotated })).resolves.toEqual(approved)
  })

  it("permits exact rejection without a nonce or current material", async () => {
    const state = await fixture()
    state.job.description = "Source drift"
    state.draft.content = "Draft bytes have changed"
    state.task.resumeId = ""
    await expect(state.decide({ decision: "rejected", receiptNonce: undefined })).resolves.toEqual({ status: "reviewed_rejected" })
    expect(state.tx.agentArtifactVersion.findFirst).not.toHaveBeenCalled()
    expect(state.tx.$queryRawUnsafe).not.toHaveBeenCalled()
  })

  it.each([false, true])("preserves bare legacy decisions with an optional scoped Turn (%s)", async scoped => {
    const state = await fixture()
    state.approval.id = "legacy-receipt"
    state.approval.toolCallId = "legacy-review-tool"
    state.reviewTurn.input = { clientMessageId: "legacy-review" }
    state.issueEvents.length = 0
    if (!scoped) state.approval.turnId = null
    await expect(state.decide()).resolves.toEqual({ status: "legacy" })
    await expect(state.decide({ requestedSourceTurnId: sourceTurnId })).resolves.toEqual(unavailable)
    await expect(state.decide({ requestedSourceTurnId: null })).resolves.toEqual(unavailable)
    expect(state.tx.$queryRawUnsafe).not.toHaveBeenCalled()
  })

  it("rejects malformed matching typed intent independently of stable IDs and binding", async () => {
    const state = await fixture()
    state.approval.id = "no-stable-prefix"
    state.approval.toolCallId = "legacy-tool"
    state.issueEvents.length = 0
    state.reviewTurn.input.intent = { ...REVIEWED_APPLICATION_REVIEW_INTENT, version: 2, sourceTurnId, jobId }
    await expect(state.decide()).resolves.toEqual(unavailable)
  })

  it.each<[string, (state: Awaited<ReturnType<typeof fixture>>) => void]>([
    ["missing issued event", state => { state.issueEvents.length = 0 }],
    ["duplicate matching approval with a different review Turn", state => {
      state.issueEvents.push({ ...state.issueEvent, data: { ...state.issueEvent.data, reviewTurnId: "another-turn" } })
    }],
    ["incorrect event actor", state => { state.issueEvent.actor = "user" }],
    ["foreign issued scope", state => { state.issueEvent.data.userId = "foreign" }],
    ["extra private proof fields", state => { Object.assign(state.issueEvent.data.proof, { content: "surplus private data" }) }],
    ["unmarked review Turn", state => { state.reviewTurn.input = {} }],
    ["conflicting selected Job marker", state => { state.reviewTurn.input.selectedJobPreparation = { jobId } }],
    ["noncanonical Turn", state => { state.reviewTurn.executionMode = "legacy" }],
    ["stale Turn revision", state => { state.reviewTurn.revision++ }],
    ["foreign review Turn", state => { state.reviewTurn.userId = "foreign" }],
    ["foreign session owner", state => { state.approval.session.userId = "foreign" }],
    ["wrong Wait scope", state => { state.wait.content.scopeHash = "0".repeat(64) }],
    ["missing Wait start fact", state => { state.auditEvents.pop() }],
    ["wrong approval request task", state => { state.request.taskId = "another-task" }],
    ["wrong Wait owner task", state => { state.started.taskId = "another-task" }],
    ["resolved receipt", state => { state.approval.status = "approved" }],
    ["receipt hash drift", state => { state.approval.scopeHash = "0".repeat(64) }],
    ["unissued receipt text", state => { state.wait.content.body = state.approval.body = "Changed copy" }],
    ["changed task checkpoint", state => { state.task.checkpoint = "browser_active" }],
  ])("rejects %s before reading current sources", async (_label, change) => {
    const state = await fixture()
    change(state)
    await expect(state.decide()).resolves.toEqual(unavailable)
    expect(state.tx.$queryRawUnsafe).not.toHaveBeenCalled()
  })

  it("requires the current unexpired receipt, exact owner and same source selection", async () => {
    const state = await fixture()
    await expect(state.decide({ receiptNonce: undefined })).resolves.toEqual(unavailable)
    await expect(state.decide({ receiptNonce: "wrong-nonce" })).resolves.toEqual(unavailable)
    await expect(state.decide({ requestedSourceTurnId: "same-job-other-source" })).resolves.toEqual(unavailable)
    await expect(state.decide({ now: expiresAt })).resolves.toEqual(unavailable)
    await expect(state.decide({ userId: "other-owner" })).resolves.toEqual(unavailable)
    await expect(state.decide({ sessionId: "other-session" })).resolves.toEqual(unavailable)
  })

  it.each<[string, (state: Awaited<ReturnType<typeof fixture>>) => void]>([
    ["Job source change", state => { state.job.description = "Unreviewed source" }],
    ["base Resume change", state => { state.baseResume.content.title = "Unreviewed base" }],
    ["Persona rank change", state => { state.personaFacts.reverse() }],
    ["superseded artifact head", state => { state.head.version++ }],
    ["changed immutable draft bytes", state => { state.draft.content = "Wrong material" }],
    ["wrong immutable version writer", state => { state.draft.taskId = "another-writer" }],
    ["stale reviewer digest", state => { state.review.currentSourceDigest = hashArtifactContent("different source") }],
    ["ambiguous reviewer receipt", state => { state.reviews.push({ ...state.review, id: "another-review" }) }],
    ["changed source graph revision", state => { state.graph.revision++ }],
    ["same Job source under another Session", state => { state.sourceTurn.sessionId = "wrong-session" }],
  ])("denies approval after %s", async (_label, change) => {
    const state = await fixture()
    change(state)
    await expect(state.decide()).resolves.toEqual(unavailable)
  })
})

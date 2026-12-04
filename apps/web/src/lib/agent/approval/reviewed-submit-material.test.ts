import { createHash } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial, buildAgentSelectedJobMaterial, buildApplicationSubmissionManifest,
  hashAgentReceiptValue, hashApplicationSubmissionMaterial, REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA,
  REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA,
} from "@jobcopilot/shared"
import { afterEach, describe, expect, it, vi } from "vitest"

import { hashArtifactContent } from "../artifacts/hash"
import { protocolScope } from "./types"
import { lockAndReadReviewedSubmitMaterial, readCommittedSubmitReplayMode, replayReceiptScopeMatches, resolveReviewedSubmitMaterial } from "./reviewed-submit-material"

const queue = vi.hoisted(() => ({
  db: {
    user: { findUnique: vi.fn() }, job: { findFirst: vi.fn() }, applicationTask: { findFirst: vi.fn() },
    agentApproval: { findFirst: vi.fn() }, $transaction: vi.fn(),
  },
  entitlement: vi.fn(), aiAccess: vi.fn(), feature: vi.fn(), enqueue: vi.fn(),
}))
vi.mock("@/lib/db", () => ({ db: queue.db }))
vi.mock("@/lib/entitlements", () => ({ isFeatureAllowed: queue.entitlement, resolveAiAccess: queue.aiAccess }))
vi.mock("@/lib/runtime-feature-flags", () => ({ isRuntimeFeatureEnabled: queue.feature }))
vi.mock("@/lib/agent/control-plane/commands/agent-command-service", () => ({ AgentCommandService: vi.fn() }))
vi.mock("@/lib/apply-queue-client", async original => ({
  ...await original<typeof import("@/lib/apply-queue-client")>(), enqueueApplyTask: queue.enqueue,
}))

type Where = Record<string, unknown>
type Query = { where: Where }
function matches(row: object, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const actual = Reflect.get(row, key) as unknown
    if (key === "OR" && Array.isArray(condition)) return condition.some(item => matches(row, item as Where))
    if (condition && typeof condition === "object") {
      const expected = condition as Where
      if (Array.isArray(expected.in)) return expected.in.includes(actual)
      if (Array.isArray(expected.notIn)) return !expected.notIn.includes(actual)
      if ("not" in expected) return actual !== expected.not
      if (typeof expected.gt === "bigint") return typeof actual === "bigint" && actual > expected.gt
      if (expected.is && typeof expected.is === "object") return Boolean(actual && typeof actual === "object" && matches(actual, expected.is as Where))
      if (Array.isArray(expected.path)) return Boolean(actual && typeof actual === "object" && Reflect.get(actual, expected.path[0]) === expected.equals)
    }
    return actual === condition
  })
}
function findFirst<T extends object>(rows: T[]) {
  return vi.fn(async ({ where }: Query) => rows.find(row => matches(row, where)) ?? null)
}

const userId = "owner-1", sessionId = "session-1", applicationTaskId = "application-1", jobId = "job-1"
const fillTurnId = "fill-turn-1", fillRoot = "fill-root", sourceTurnId = "source-turn-1", rootTaskId = "source-root"
const now = new Date("2026-12-01T04:30:00Z"), decidedAt = new Date("2026-12-01T04:29:00Z")
const expiresAt = new Date("2026-12-01T04:35:00Z"), receiptNonce = "synthetic-explicit-nonce"
const body = "Synthetic private reviewed letter for the exact saved job"
const scope = { userId, sessionId, turnId: fillTurnId, jobId, applicationTaskId }
const ids = { userId, sessionId, applicationTaskId, jobId, fillTurnId, receiptNonce, now }

async function fixture(kind: "reviewed" | "legacy" | "objective" = "reviewed", taskResumeId = "resume-1") {
  const { applicationTaskId: taskId } = scope
  const reviewed = kind === "reviewed"
  const approvalId = reviewed || kind === "objective" ? `application-fill:${taskId}:${fillTurnId}` : "legacy-v1-approval"
  const input = { ...ids, approvalId }
  const session = { id: sessionId, userId, status: "waiting_for_user" }
  const job = { id: jobId, userId, company: "Acme", role: "Engineer", location: "Dublin", status: "saved",
    score: null, url: "https://jobs.lever.co/acme/synthetic-role", source: "lever", salary: null, description: "Join Acme. Build products.",
    keywords: null, workflowState: "ready_to_apply", appliedAt: null }
  const { userId: _owner, workflowState: _workflow, appliedAt: _applied, ...jobSnapshot } = job
  const resume = { id: "resume-1", kind: "base", userId, targetJobId: null, isDefault: true, name: "Synthetic CV",
    origin: "manual", content: { title: "Current base resume" }, createdAt: now.toISOString(), updatedAt: now.toISOString() }
  const { userId: _resumeOwner, targetJobId: _target, ...baseResume } = resume
  const taskResume = taskResumeId === resume.id ? resume : { ...resume, id: taskResumeId }
  const cover = { id: "legacy-letter", userId, jobId, resumeId: taskResume.id }
  const persona = ["first", "second"].map(key => ({
    id: key, key, category: "work", value: "private " + key, source: "user", sourceRef: null, confidence: 1, allowedUses: ["cover_letter"],
  }))
  const sourceDigest = buildAgentSelectedJobMaterial({ job: jobSnapshot, baseResume, personaFacts: persona }).preparation.sourceDigest
  const proof = { jobId, sourceTurnId, rootTaskId, graphRevision: 4, artifactId: "draft-1", version: 2, contentHash: hashArtifactContent(body),
    sourceDigest, writerTaskId: "writer-1", reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-call-1",
    reviewHash: hashArtifactContent({ verdict: "passed" }) }
  const payload = { applicationTaskId: taskId, jobId, resumeId: taskResume.id, coverLetterId: cover.id }
  const answers: Record<string, string> = { rightToWork: "confirmed" }
  const task = { id: taskId, userId, sessionId, jobId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId,
    status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null as string | null, question: null as unknown, confirmedAnswers: answers,
    resumeId: payload.resumeId, coverLetterId: payload.coverLetterId }
  const material = reviewed ? await bindReviewedApplicationSubmissionMaterial(payload, proof) : payload
  const answersHash = await hashAgentReceiptValue("answers", answers)
  const manifest = buildApplicationSubmissionManifest(material, answersHash)!
  const materialHash = (await hashApplicationSubmissionMaterial(material))!, artifactHash = hashArtifactContent(manifest)
  const ref = `application-task:${taskId}`
  const base = { id: `application:${taskId}`, userId, jobId, artifactType: "application", lifecycle: "base",
    baseId: `application:${taskId}`, baseHash: artifactHash, hash: artifactHash, content: manifest as unknown,
    constraintHash: hashArtifactContent({ applicationTaskId: taskId, jobId }), provenanceRefs: [ref], evidenceRefs: [ref],
    previousHash: null, version: 1 }
  const resourceHash = kind === "legacy" ? artifactHash : artifactHash.slice(7)
  const scopeInput = { userId, sessionId, turnId: fillTurnId, jobId, action: "submit_application" as const,
    toolCallId: `application-submit:${taskId}`, resourceHash, materialHash, answersHash, expiresAt, revision: 3 }
  const nonceHash = await hashApprovalNonce(receiptNonce)
  const approval = { ...scopeInput, nonceHash, id: approvalId, type: "submit_application", status: "approved",
    taskId, payload: payload as object, scopeHash: await hashApprovalScope(protocolScope(scopeInput, nonceHash)),
    consumedAt: null as Date | null, decidedAt: decidedAt as Date | null }
  const fill = { id: fillTurnId, sessionId, userId, rootTaskId: fillRoot, source: kind === "objective" ? "automation" : "user",
    status: "waiting_for_approval", input: (reviewed ? { reviewedApplicationMaterialSource: {
      schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId,
    } } : kind === "objective" ? { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } : null) as unknown }
  const filler = { id: "filler-1", rootTaskId: fillRoot, sessionId, turnId: fillTurnId, session, role: "application_filler",
    taskType: "application_fill_for_review", status: "completed", completedAt: decidedAt,
    leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, attemptCount: 2 }
  const start = { id: "browser-start", taskId, type: "reviewed_application_fill_browser_started", actor: "worker", data: {
    schemaVersion: REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA, userId, sessionId, fillTurnId, applicationTaskId: taskId,
    fillerTaskId: filler.id, leaseOwner: "worker-lease-1", leaseExpiresAt: "2026-12-01T04:28:00.000Z",
    attemptCount: filler.attemptCount, ...proof,
  } }
  const source = { id: sourceTurnId, rootTaskId, userId, sessionId, source: "user", executionMode: "canonical_task_graph", status: "completed",
    input: { clientMessageId: "source-message", goal: "Prepare materials", content: [], selectedJobPreparation: { jobId } } }
  const sourceRoot = { id: rootTaskId, rootTaskId, userId, sessionId, turnId: sourceTurnId, parentTaskId: null, role: "orchestrator",
    taskType: "root", depth: 0, status: "completed" }
  const graph = { id: "task-graph-" + createHash("sha256").update(rootTaskId).digest("hex"), sessionId, turnId: sourceTurnId,
    taskId: rootTaskId, type: "task_graph", revision: proof.graphRevision }
  const head = { id: proof.artifactId, userId, jobId, artifactType: "cover_letter", lifecycle: "draft", version: proof.version,
    hash: proof.contentHash, content: { kind: "agent_artifact_version", artifactId: proof.artifactId, version: proof.version, contentHash: proof.contentHash } }
  const draft = { id: "immutable-draft", userId, sessionId, jobId, artifactId: proof.artifactId, version: proof.version,
    artifactType: "cover_letter", taskId: proof.writerTaskId, contentHash: proof.contentHash, sourceDigest, content: body }
  const review = { id: "review-receipt", userId, sessionId, jobId, artifactId: proof.artifactId, version: proof.version,
    contentHash: proof.contentHash, sourceDigest, currentSourceDigest: sourceDigest, status: "passed",
    taskId: proof.reviewerTaskId, toolCallId: proof.reviewerToolCallId, reviewHash: proof.reviewHash }
  const audit = { id: "approval-requested", sessionId, turnId: fillTurnId, taskId, type: "approval.requested",
    actor: "orchestrator", correlationId: approvalId, idempotencyKey: "approval:" + approvalId + ":requested",
    sequence: BigInt(10), payload: { approvalId, action: "submit_application", revision: approval.revision, scopeHash: approval.scopeHash } }
  const starts = reviewed ? [start] : [], artifacts = [base, head], fillers = [filler], reviews = [review]
  const events: object[] = [audit]
  const trace: string[] = []
  const locks = { before: (_boundary: string) => {} }
  const tx = {
    agentSession: { findFirst: findFirst([session]) },
    agentTurn: { findFirst: vi.fn(async ({ where, select }: Query & { select: Where }) => {
      if (Object.keys(select).length === 1 && where.id === fillTurnId) trace.push("hint")
      return [fill, source].find(row => matches(row, where)) ?? null
    }) },
    applicationTask: { findFirst: findFirst([task]) },
    applicationTaskEvent: { findMany: vi.fn(async ({ where, take }: Query & { take: number }) =>
      starts.filter(row => matches(row, where)).slice(0, take)) },
    job: { findFirst: findFirst([job]) },
    agentApproval: { findFirst: findFirst([approval]) },
    agentArtifact: { findFirst: findFirst(artifacts) },
    subAgentTask: { findFirst: findFirst([sourceRoot]),
      findMany: vi.fn(async ({ where, take }: Query & { take: number }) => fillers.filter(row => matches(row, where)).slice(0, take)) },
    agentItem: { findFirst: findFirst([graph]) },
    agentArtifactVersion: { findFirst: vi.fn(async ({ where, select }: Query & { select: { reviews: Query & { take: number } } }) =>
      matches(draft, where) ? { ...draft, reviews: reviews.filter(row => matches(row, select.reviews.where)).slice(0, select.reviews.take) } : null) },
    resume: { findFirst: findFirst([taskResume]) },
    coverLetter: { findFirst: findFirst([cover]) },
    agentEvent: { findFirst: findFirst(events) },
    $queryRaw: vi.fn(async (sql: string[] | { text: string }) => {
      const text = Array.isArray(sql) ? sql.join("?") : sql.text
      if (text.includes("pg_advisory_xact_lock")) { trace.push("source-fence"); return [{ transaction_id: "28" }] }
      if (text.includes("pg_current_xact_id")) { trace.push("verify-fence"); return [{ transaction_id: "28" }] }
      if (text.includes('FROM "application_task_events"')) return starts.filter(row => row.taskId === taskId
        && row.type === "reviewed_application_fill_browser_started"
        && (row.data.fillTurnId === fillTurnId || row.data.fillTurnId == null)).slice(0, 2)
      for (const [table, boundary, id] of [
        ["agent_sessions", "session", sessionId], ["agent_turns", "turn", fillTurnId],
        ["application_tasks", "task", taskId], ["Job", "job", jobId], ["agent_approvals", "approval", approvalId],
      ] as const) {
        if (text.includes(`"${table}"`) && text.includes("FOR UPDATE")) {
          trace.push(boundary)
          locks.before(boundary)
          if (boundary === "approval" && (approval.status !== "approved" || approval.consumedAt !== null || approval.expiresAt <= new Date())) return []
          return [{ id }]
        }
      }
      throw new Error("Unrecognized SQL boundary")
    }),
    $queryRawUnsafe: vi.fn(async (sql: string, ...args: unknown[]) => {
      if (!sql.trimStart().startsWith("SELECT")) throw new Error("Expected read-only SQL")
      trace.push("source-read")
      if (sql.includes('FROM "Job"') && args[0] === jobId && args[1] === userId) return [{ ...jobSnapshot, description: job.description, url: job.url }]
      if (sql.includes('FROM "Resume"') && args[0] === userId && args[1] === null) return [{ ...baseResume, content: resume.content }]
      if (sql.includes("FROM persona_facts") && args[0] === userId && args[1] === null && args[2] === "cover_letter") return persona
      throw new Error("Unexpected material scope")
    }),
  }
  const client = tx as unknown as Prisma.TransactionClient
  const read = (changes: Partial<typeof input> = {}) => resolveReviewedSubmitMaterial(client, { ...input, ...changes })
  const locked = () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(now)
    return lockAndReadReviewedSubmitMaterial(client, input)
  }
  const expected = { mode: reviewed ? "reviewed" : "legacy", resourceHash, materialHash, answersHash, scopeHash: approval.scopeHash }
  return { input, client, tx, trace, locks, read, locked, expected, scopeInput, session, job, resume, baseResume, cover, persona, fill, task, approval, base,
    artifacts, start, starts, filler, fillers, source, graph, head, draft, review, reviews, audit, events }
}

const unavailable = { mode: "unavailable" }
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe("reviewed submit material", () => {
  it("uses the reviewed fence before scope locks and returns only matching digests", async () => {
    const state = await fixture()
    await expect(state.locked()).resolves.toEqual(state.expected)
    expect(state.trace).toEqual(["hint", "source-fence", "verify-fence", "session", "turn", "task", "job", "approval",
      "source-read", "source-read", "source-read"])
    expect(state.tx.subAgentTask.findMany).toHaveBeenCalledOnce()
  })

  it("rejects an approved task Resume ID that differs from the base Resume in the committed source digest", async () => {
    const state = await fixture("reviewed", "application-resume-2")
    expect(state.task.resumeId).not.toBe(state.baseResume.id)
    await expect(state.locked()).resolves.toEqual(unavailable)
  })

  it("rejects same-ID base Resume content drift from the committed source digest", async () => {
    const state = await fixture()
    expect(state.task.resumeId).toBe(state.resume.id)
    state.resume.content = { title: "Changed base resume bytes" }
    await expect(state.read()).resolves.toEqual(unavailable)
  })

  it.each(["legacy", "objective"] as const)("preserves the approved %s v1 artifact and existing resource encoding", async kind => {
    const state = await fixture(kind)
    if (kind === "legacy") state.approval.payload = { ...state.approval.payload, confirmedAnswers: state.task.confirmedAnswers }
    await expect(state.locked()).resolves.toEqual(state.expected)
    expect(state.trace).toEqual(["hint", "session", "turn", "task", "job", "approval"])
    expect(state.tx.$queryRawUnsafe).not.toHaveBeenCalled()
  })

  it("allows an older unmarked v1 receipt without a manifest, preserving the legacy signed scope", async () => {
    const state = await fixture("legacy")
    state.artifacts.shift()
    await expect(state.read()).resolves.toEqual(state.expected)
  })

  it("denies newer review evidence without the persisted selector even if the remaining receipt uses v1", async () => {
    const legacy = await fixture("legacy"), reviewed = await fixture()
    legacy.artifacts[0] = reviewed.base
    await expect(legacy.read()).resolves.toEqual(unavailable)
    legacy.artifacts.shift()
    legacy.starts.push(reviewed.start)
    await expect(legacy.read()).resolves.toEqual(unavailable)
    reviewed.fill.input = {}
    reviewed.starts.length = 0
    reviewed.artifacts.shift()
    await expect(reviewed.read()).resolves.toEqual(unavailable)
  })

  it("rejects a damaged browser-start record without a Fill Turn instead of treating it as legacy", async () => {
    const legacy = await fixture("legacy"), reviewed = await fixture()
    legacy.starts.push({ ...reviewed.start, data: { ...reviewed.start.data, fillTurnId: null as unknown as string } })
    await expect(legacy.locked()).resolves.toEqual(unavailable)
    expect(legacy.tx.$queryRaw).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(`"data"->>'fillTurnId' IS NULL`) }))
  })

  it("validates the fresh receipt again at a pre-dispatch retry checkpoint", async () => {
    const state = await fixture()
    state.task.checkpoint = "queue_retry"
    await expect(state.locked()).resolves.toEqual(state.expected)
    await expect(state.read({ now: expiresAt })).resolves.toEqual(unavailable)
  })

  it("requires the rotated nonce and preserves the immutable request event", async () => {
    const state = await fixture(), next = "rotated-nonce"
    state.approval.nonceHash = await hashApprovalNonce(next)
    state.approval.scopeHash = await hashApprovalScope(protocolScope(state.scopeInput, state.approval.nonceHash))
    expect(state.audit.payload.scopeHash).not.toBe(state.approval.scopeHash)
    await expect(state.read()).resolves.toEqual(unavailable)
    await expect(state.read({ receiptNonce: next })).resolves.toEqual({ ...state.expected, scopeHash: state.approval.scopeHash })
  })

  it("keeps historical receipt signature verification separate from new intent eligibility", async () => {
    const state = await fixture()
    state.approval.status = "consumed"
    state.approval.consumedAt = now
    await expect(replayReceiptScopeMatches(state.approval, state.input)).resolves.toBe(true)
    await expect(replayReceiptScopeMatches(state.approval, { userId, receiptNonce: "unknown" })).resolves.toBe(false)
    await expect(state.read()).resolves.toEqual(unavailable)
  })

  it("proves a committed v2 receipt without reading the changed current source", async () => {
    const state = await fixture()
    state.task.status = "completed"
    state.approval.status = "consumed"
    state.approval.consumedAt = now
    state.source.status = "failed"
    state.draft.content = "changed source"
    state.starts.length = 0
    state.artifacts.shift()
    await expect(readCommittedSubmitReplayMode(state.client, { ...state.input, now: new Date(expiresAt.getTime() + 1) })).resolves.toBe("reviewed")
    expect(state.tx.$queryRawUnsafe).not.toHaveBeenCalled()
    expect(state.tx.job.findFirst).not.toHaveBeenCalled()
    await expect(state.read()).resolves.toEqual(unavailable)
  })

  it.each([null, { reviewedApplicationMaterialSource: null }])("never downgrades committed reviewed proof when its selector is absent or invalid", async marker => {
    const state = await fixture()
    state.fill.input = marker
    await expect(readCommittedSubmitReplayMode(state.client, state.input)).resolves.toBe("unavailable")
  })

  it("retains committed legacy classification without reviewed evidence", async () => {
    const state = await fixture("legacy")
    Object.assign(state.task, { fillTurnSessionId: null, fillTurnUserId: null })
    await expect(readCommittedSubmitReplayMode(state.client, state.input)).resolves.toBe("legacy")
    const reviewed = await fixture()
    state.starts.push({ ...reviewed.start, data: { ...reviewed.start.data, fillTurnId: null as unknown as string } })
    await expect(readCommittedSubmitReplayMode(state.client, state.input)).resolves.toBe("unavailable")
  })

  it.each(["fillTurnSessionId", "fillTurnUserId"] as const)("rejects reviewed replay with missing %s", async field => {
    const state = await fixture()
    Object.assign(state.task, { [field]: null })
    await expect(readCommittedSubmitReplayMode(state.client, state.input)).resolves.toBe("unavailable")
  })

  it.each(["owner", "session", "fill-turn", "task-owner", "task-job"] as const)("rejects committed replay classification when %s differs", async fault => {
    const state = await fixture()
    if (fault === "owner") state.fill.userId = "foreign"
    if (fault === "session") state.fill.sessionId = "foreign"
    if (fault === "fill-turn") state.fill.id = "foreign"
    if (fault === "task-owner") state.task.userId = "foreign"
    if (fault === "task-job") state.task.jobId = "foreign"
    await expect(readCommittedSubmitReplayMode(state.client, state.input)).resolves.toBe("unavailable")
  })

  it("preserves historical non-hex receipt hashes while verifying nonce and exact scope", async () => {
    const state = await fixture("legacy")
    state.approval.resourceHash = "legacy-resource"
    state.approval.scopeHash = await hashApprovalScope(protocolScope({ ...state.scopeInput, resourceHash: state.approval.resourceHash }, state.approval.nonceHash))
    await expect(replayReceiptScopeMatches(state.approval, state.input)).resolves.toBe(true)
    await expect(replayReceiptScopeMatches(state.approval, { userId, receiptNonce: "wrong" })).resolves.toBe(false)
  })

  it("stops a legacy hint that changes before the scope locks without taking the source fence late", async () => {
    const state = await fixture("objective"), marked = await fixture()
    state.locks.before = boundary => { if (boundary === "turn") state.fill.input = marked.fill.input }
    await expect(state.locked()).resolves.toEqual(unavailable)
    expect(state.trace).not.toContain("source-fence")
    expect(state.tx.$queryRawUnsafe).not.toHaveBeenCalled()
  })

  it("compares the source again after obtaining the locks", async () => {
    const state = await fixture()
    state.locks.before = boundary => { if (boundary === "job") state.job.description = "Changed source under the lock" }
    await expect(state.locked()).resolves.toEqual(unavailable)
    expect(state.trace.slice(-3)).toEqual(["source-read", "source-read", "source-read"])
  })

  it.each<[string, (state: Awaited<ReturnType<typeof fixture>>) => void]>([
    ["foreign Session", s => { s.session.userId = "foreign" }],
    ["terminal Session", s => { s.session.status = "archived" }],
    ["cross-Session fill Turn", s => { s.fill.sessionId = "foreign" }],
    ["cancelled scoped fill Turn", s => { s.fill.status = "interrupted" }],
    ["superseded ApplicationTask", s => { s.task.fillTurnId = "changed-fill" }],
    ["foreign fill ownership", s => { s.task.fillTurnUserId = "foreign" }],
    ["Job phase already queued", s => { s.job.workflowState = "queued" }],
    ["unconfirmed answer wait", s => { s.task.question = { pending: true } }],
    ["malformed selector", s => { s.fill.input = { reviewedApplicationMaterialSource: null } }],
    ["missing browser start", s => { s.starts.length = 0 }],
    ["ambiguous browser start", s => { s.starts.push({ ...s.start, id: "duplicate" }) }],
    ["wrong browser start actor", s => { s.start.actor = "user" }],
    ["foreign browser proof", s => { s.start.data.sessionId = "foreign" }],
    ["unknown browser proof version", s => { Object.assign(s.start.data, { schemaVersion: "unknown" }) }],
    ["extra browser proof data", s => { Object.assign(s.start.data, { content: "private" }) }],
    ["changed filler attempt", s => { s.filler.attemptCount++ }],
    ["another completed filler", s => { s.fillers.push({ ...s.filler, id: "duplicate" }) }],
    ["filler not completed", s => { s.filler.status = "running" }],
    ["wrong filler root", s => { s.filler.rootTaskId = "other" }],
    ["missing immutable manifest", s => { s.artifacts.shift() }],
    ["bad manifest resource hash", s => { s.base.hash = hashArtifactContent("changed") }],
    ["bad manifest identity", s => { s.base.evidenceRefs = [] }],
    ["unknown manifest version", s => { s.base.content = { ...(s.base.content as object), schemaVersion: "unknown" } }],
    ["answers drift", s => { s.task.confirmedAnswers.rightToWork = "changed" }],
    ["unowned form CV", s => { s.resume.userId = "foreign" }],
    ["unowned form letter", s => { s.cover.jobId = "different-job" }],
    ["changed Resume source", s => { s.resume.content = { title: "Changed base resume" } }],
    ["changed Persona ordering", s => { s.persona.reverse() }],
    ["changed selected Job URL", s => { s.job.url = "https://example.invalid/another-role" }],
    ["unpinned source Turn", s => { s.source.executionMode = "legacy" }],
    ["changed source graph revision", s => { s.graph.revision++ }],
    ["superseded artifact head", s => { s.head.version++ }],
    ["changed immutable draft bytes", s => { s.draft.content = "Other letter" }],
    ["stale reviewer digest", s => { s.review.currentSourceDigest = hashArtifactContent("drift") }],
    ["ambiguous reviewer receipt", s => { s.reviews.push({ ...s.review, id: "duplicate" }) }],
    ["receipt material hash drift", s => { s.approval.materialHash = "0".repeat(64) }],
    ["receipt scope hash drift", s => { s.approval.scopeHash = "0".repeat(64) }],
    ["wrong receipt Job", s => { s.approval.jobId = "different-job" }],
    ["pending receipt", s => { s.approval.status = "pending" }],
    ["missing decision", s => { s.approval.decidedAt = null }],
    ["missing approval request lineage", s => { s.events.length = 0 }],
    ["later Session goal revision", s => { s.events.push({ sessionId, type: "goal.revision", sequence: BigInt(11) }) }],
  ])("rejects %s without a legacy downgrade", async (_label, change) => {
    const state = await fixture()
    change(state)
    await expect(state.read()).resolves.toEqual(unavailable)
  })
})

async function mountQueue(state: Awaited<ReturnType<typeof fixture>>) {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(now)
  const { queueAutonomousApplication } = await import("../../auto-apply")
  const { tx, task, job, trace } = state
  const intents: { id: string; idempotencyKey: string; payload: unknown }[] = []
  const events: { taskId: string; type: string; data: unknown }[] = []
  const producer = {
    ...tx,
    applicationTask: { ...tx.applicationTask, updateMany: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
      if (where.workerTaskId !== task.workerTaskId || where.status !== task.status || where.checkpoint !== task.checkpoint) return { count: 0 }
      trace.push("task-cas")
      Object.assign(task, data)
      return { count: 1 }
    }) },
    job: { ...tx.job, updateMany: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
      if (!matches(job, where)) return { count: 0 }
      trace.push("job-cas")
      Object.assign(job, data)
      return { count: 1 }
    }) },
    applicationTaskEvent: {
      findFirst: findFirst(events),
      findMany: (input: Query & { take: number }) => input.where.type === "submission_queued"
        ? Promise.resolve(events.filter(row => matches(row, input.where))) : tx.applicationTaskEvent.findMany(input),
      create: vi.fn(async ({ data }: { data: typeof events[number] }) => {
        trace.push("event-write")
        events.push(data)
      }),
    },
    agentOutbox: { findUnique: findFirst(intents), create: vi.fn(async ({ data }: { data: typeof intents[number] }) => {
      trace.push("outbox-write")
      intents.push(data)
    }) },
    activity: { create: vi.fn(async () => { trace.push("activity-write") }) },
  }
  queue.db.user.findUnique.mockResolvedValue({ accountStatus: "active" })
  queue.db.job.findFirst.mockImplementation(findFirst([job]))
  queue.db.applicationTask.findFirst.mockImplementation(async input => {
    const found = await tx.applicationTask.findFirst(input)
    return found && { ...found }
  })
  queue.db.agentApproval.findFirst.mockImplementation(async input => {
    const found = await tx.agentApproval.findFirst(input)
    return found && { ...found }
  })
  queue.db.$transaction.mockImplementation(async (callback: (client: typeof producer) => unknown) => {
    trace.push("transaction")
    const result = await callback(producer)
    trace.push("commit")
    return result
  })
  queue.entitlement.mockResolvedValue(true)
  queue.aiAccess.mockResolvedValue("allowed")
  queue.feature.mockResolvedValue(true)
  return {
    submit: (replayOnly = false) => queueAutonomousApplication({ ...state.input, applyUrl: replayOnly ? null : job.url, replayOnly }),
    producer, intents, events,
  }
}

describe("reviewed submit proof at the Web queue boundary", () => {
  it("writes one intent under the owner fence and the actual v2 proof, with identity only in durable data", async () => {
    const state = await fixture(), mounted = await mountQueue(state)
    const result = await mounted.submit()
    expect(state.trace).toEqual(["transaction", "hint", "source-fence", "verify-fence", "session", "turn", "task", "job",
      "approval", "source-read", "source-read", "source-read", "task-cas", "job-cas", "approval", "event-write", "outbox-write", "activity-write", "commit"])
    expect(state.task.workerTaskId).toBe(result.taskId)
    expect(mounted.intents).toHaveLength(1)
    expect(mounted.events).toHaveLength(1)
    expect(mounted.intents[0].payload).toMatchObject({ receiptId: state.approval.id, workerTaskId: result.taskId,
      sessionId, fillTurnId, applicationTaskId, jobId, userId, constraintHash: state.approval.scopeHash })
    const durable = JSON.stringify([mounted.intents, mounted.events])
    for (const secret of [receiptNonce, body, sourceTurnId, state.start.data.leaseOwner, state.review.reviewHash, "rightToWork"]) {
      expect(durable).not.toContain(secret)
    }
    expect(queue.enqueue).not.toHaveBeenCalled()
  })

  it("acknowledges only exact committed evidence after Worker consumption and source expiry", async () => {
    const state = await fixture(), mounted = await mountQueue(state)
    const first = await mounted.submit()
    state.approval.status = "consumed"
    state.approval.consumedAt = now
    state.task.status = "submitted"
    state.task.checkpoint = "submission_verified"
    state.starts.length = 0
    state.head.version++
    vi.setSystemTime(new Date(expiresAt.getTime() + 1_000))
    state.trace.length = 0
    queue.feature.mockResolvedValue(false).mockClear()
    await expect(mounted.submit(true)).resolves.toEqual(first)
    expect(state.trace).toEqual(["transaction", "hint", "commit"])
    expect(queue.feature).not.toHaveBeenCalled()
    expect(mounted.producer.applicationTask.updateMany).toHaveBeenCalledOnce()
    expect(mounted.intents).toHaveLength(1)
    mounted.events.length = 0
    await expect(mounted.submit(true)).rejects.toThrow("existing submit intent conflicts")
    expect(mounted.intents).toHaveLength(1)
    expect(queue.enqueue).not.toHaveBeenCalled()
  })

  it.each(["legacy", "objective"] as const)("queues the %s v1 artifact with its original receipt scope", async kind => {
    const state = await fixture(kind), mounted = await mountQueue(state)
    await expect(mounted.submit()).resolves.toHaveProperty("taskId", expect.stringMatching(/^apply-submit-/))
    expect(state.trace).not.toContain("source-fence")
    expect(mounted.intents[0]?.payload).toMatchObject({ constraintHash: state.approval.scopeHash })
    expect(queue.enqueue).not.toHaveBeenCalled()
  })

  it("keeps the existing queue_retry rejection for both direct and replay requests", async () => {
    const state = await fixture(), mounted = await mountQueue(state)
    state.task.checkpoint = "queue_retry"
    await expect(mounted.submit()).rejects.toThrow("no longer ready")
    expect(mounted.producer.applicationTask.updateMany).not.toHaveBeenCalled()
    await expect(mounted.submit(true)).rejects.toThrow("no longer ready")
    expect(mounted.producer.applicationTask.updateMany).not.toHaveBeenCalled()
    expect(mounted.intents).toHaveLength(0)
    expect(mounted.events).toHaveLength(0)
  })

  it("rejects a pre-dispatch retry when the same Fill Turn already has a queued event", async () => {
    const state = await fixture(), mounted = await mountQueue(state)
    state.task.checkpoint = "queue_retry"
    mounted.events.push({ taskId: applicationTaskId, type: "submission_queued", data: { fillTurnId, receiptId: "other-receipt" } })
    await expect(mounted.submit(true)).rejects.toThrow("no longer ready")
    expect(mounted.producer.applicationTask.updateMany).not.toHaveBeenCalled()
    expect(mounted.producer.agentOutbox.create).not.toHaveBeenCalled()
  })

  it.each<[string, (state: Awaited<ReturnType<typeof fixture>>) => void, string]>([
    ["lost selector with a v2 manifest", s => { s.fill.input = null }, "material proof is unavailable"],
    ["a missing browser receipt", s => { s.starts.length = 0 }, "material proof is unavailable"],
    ["source drift once the Job locks", s => {
      s.locks.before = boundary => { if (boundary === "job") s.job.description = "Source changed" }
    }, "material proof is unavailable"],
    ["changed confirmed answers", s => { s.task.confirmedAnswers.rightToWork = "changed" }, "explicit approval"],
    ["an expired receipt under the locks", s => {
      s.locks.before = boundary => { if (boundary === "approval") vi.setSystemTime(expiresAt) }
    }, "approval expired"],
    ["a retired receipt under the locks", s => {
      s.locks.before = boundary => { if (boundary === "approval") s.approval.status = "expired" }
    }, "material proof is unavailable"],
    ["a stopped Fill Turn", s => {
      s.locks.before = boundary => { if (boundary === "turn") s.task.status = "cancelled" }
    }, "no longer ready"],
    ["a source store exception", s => {
      s.tx.$queryRawUnsafe.mockRejectedValueOnce(new Error("private source store details"))
    }, "temporarily unavailable"],
  ])("rejects %s before the task, Job or outbox changes", async (_label, arrange, message) => {
    const state = await fixture(), mounted = await mountQueue(state)
    arrange(state)
    await expect(mounted.submit()).rejects.toThrow(message)
    expect(mounted.producer.applicationTask.updateMany).not.toHaveBeenCalled()
    expect(mounted.producer.job.updateMany).not.toHaveBeenCalled()
    expect(mounted.producer.applicationTaskEvent.create).not.toHaveBeenCalled()
    expect(mounted.producer.agentOutbox.create).not.toHaveBeenCalled()
    expect(queue.enqueue).not.toHaveBeenCalled()
  })
})

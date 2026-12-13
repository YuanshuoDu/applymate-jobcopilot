import type { PrismaClient } from "@prisma/client"
import { buildAgentSelectedJobMaterial, buildReviewedFillHandoffOutboxData, hashReviewedApplicationMaterialProof } from "@jobcopilot/shared"
import { hashApprovalNonce, hashApprovalScope } from "@jobcopilot/agent-protocol"
import { hashArtifactContent } from "../artifacts/hash"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  lockSource: vi.fn(), lockSession: vi.fn(), lockTask: vi.fn(), inspect: vi.fn(),
  taskGraphEnabled: vi.fn(), activeAccount: vi.fn(), checkUnattended: vi.fn(), aiAccess: vi.fn(), runtimeEnabled: vi.fn(),
  jobPreflight: vi.fn(), validateUrl: vi.fn(), policy: vi.fn(),
}))
vi.mock("@/lib/db", () => ({ db: {} }))
vi.mock("@/lib/entitlements", () => ({ isFeatureAllowed: mocks.checkUnattended, resolveAiAccess: mocks.aiAccess }))
vi.mock("@/lib/runtime-feature-flags", () => ({ isRuntimeFeatureEnabled: mocks.runtimeEnabled }))
vi.mock("@/lib/agent/source-material-fence", () => ({ acquireSourceMaterialFence: mocks.lockSource }))
vi.mock("../control-plane/commands/transaction", async original => ({
  ...await original<typeof import("../control-plane/commands/transaction")>(), lockOpenSession: mocks.lockSession,
}))
vi.mock("../control-plane/commands/application-fill-preflight", () => ({ lockApplicationFillTask: mocks.lockTask }))
vi.mock("./reviewed-fill-handoff", async original => ({
  ...await original<typeof import("./reviewed-fill-handoff")>(), inspectReviewedFillHandoff: mocks.inspect,
}))
vi.mock("@/lib/auto-apply-guards", async original => ({
  ...await original<typeof import("@/lib/auto-apply-guards")>(), applicationFillTaskGraphEnabled: mocks.taskGraphEnabled,
  assertActiveAccount: mocks.activeAccount,
  assertJobPreflight: mocks.jobPreflight, validateAutoApplyUrl: mocks.validateUrl,
}))
vi.mock("@/lib/agent/policy/legacy", async original => ({
  ...await original<typeof import("@/lib/agent/policy/legacy")>(), requireLegacyPolicy: mocks.policy,
}))

import { AutoApplyError } from "@/lib/auto-apply-guards"
import { classifyReviewedFillMaterial, dispatchReviewedFillHandoff } from "./reviewed-fill-admission"
import type { CommandTransaction } from "../control-plane/commands/transaction"
import type { ReviewedFillDelivery } from "./reviewed-fill-handoff-receiver"

const userId = "user_1", sessionId = "session_1", applicationTaskId = "application_1", jobId = "job_1", sourceTurnId = "turn_source"
const predecessorTurnId = "turn_review", approvalId = `reviewed-application-review:${predecessorTurnId}`
const row = { id: "outbox_1", ...buildReviewedFillHandoffOutboxData({ userId, sessionId, applicationTaskId, approvalId, predecessorTurnId })! }
const delivery: ReviewedFillDelivery = { row, published: false }
const expiresAt = new Date("2099-12-01T10:00:00.000Z")
const preview = { kind: "ready", jobId, sourceTurnId, expiresAt }
const task = { id: applicationTaskId, status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null }
const job = { url: "https://boards.greenhouse.io/acme/jobs/10", description: "Build products at Acme.", source: "greenhouse", company: "Acme" }
let currentMaterial: Awaited<ReturnType<typeof materialFixture>>
const started = { turnId: "turn_fill", inputId: "input_fill", disposition: "started", sequence: "3" }

async function materialFixture() {
  const baseResume = { id: "resume_1", name: "base", kind: "base", origin: "manual", isDefault: true,
    content: { title: "Synthetic" }, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" }
  const fullJob = { id: jobId, company: job.company, role: "Engineer", location: null, status: "saved", score: null,
    url: job.url, source: job.source, salary: null, description: job.description, keywords: null }
  const sourceDigest = buildAgentSelectedJobMaterial({ job: fullJob, baseResume, personaFacts: [] }).preparation.sourceDigest
  const content = "Synthetic reviewed letter"
  const proof = { jobId, sourceTurnId, rootTaskId: "source_root", graphRevision: 3, writerTaskId: "writer",
    reviewerTaskId: "reviewer", reviewerToolCallId: "review_tool", reviewHash: hashArtifactContent("review"),
    artifactId: "artifact", version: 1, contentHash: hashArtifactContent(content), sourceDigest }
  const scope = { action: "review_application" as const, toolCallId: `review_application:${predecessorTurnId}`,
    resourceHash: "a".repeat(64), materialHash: (await hashReviewedApplicationMaterialProof(proof))!,
    answersHash: "b".repeat(64), revision: 1, expiresAt: expiresAt.toISOString() }
  const nonceHash = await hashApprovalNonce("rotated nonce")
  const approval = { ...scope, id: approvalId, userId, sessionId, turnId: predecessorTurnId, taskId: applicationTaskId,
    jobId, type: "review_application", status: "approved", consumedAt: null, nonceHash, expiresAt,
    decidedAt: new Date("2026-12-01T10:00:00.000Z"),
    scopeHash: await hashApprovalScope({ ...scope, userId, sessionId, turnId: predecessorTurnId, jobId, nonceHash }) }
  const issuance = { taskId: applicationTaskId, actor: "worker", type: "reviewed_application_review_issued",
    body: "Reviewed application approval binding recorded.", data: { schemaVersion: "agent-harness.v2.reviewed-application-review-binding.v1",
      approvalId, reviewTurnId: predecessorTurnId, applicationTaskId, userId, sessionId, jobId, proof, receiptScope: scope } }
  const graphId = "task-graph-" + (await import("node:crypto")).createHash("sha256").update(proof.rootTaskId).digest("hex")
  return { baseResume, fullJob, proof, approval, issuance, content, graphId }
}

function harness() {
  let inside = false
  const tx = {
    agentOutbox: { findUnique: vi.fn().mockResolvedValue({ ...row, publishedAt: null }) },
    agentApproval: { findFirst: vi.fn().mockResolvedValue(currentMaterial.approval) },
    applicationTaskEvent: { findMany: vi.fn().mockResolvedValue([currentMaterial.issuance]) },
    agentTurn: { findFirst: vi.fn().mockResolvedValue({ id: sourceTurnId, input: { clientMessageId: "source-message",
      goal: "Prepare materials", content: [], selectedJobPreparation: { jobId } } }) },
    subAgentTask: { findFirst: vi.fn().mockResolvedValue({ id: currentMaterial.proof.rootTaskId }) },
    agentItem: { findFirst: vi.fn().mockResolvedValue({ id: currentMaterial.graphId }) },
    agentArtifact: { findFirst: vi.fn().mockResolvedValue({ id: currentMaterial.proof.artifactId,
      content: { kind: "agent_artifact_version", artifactId: currentMaterial.proof.artifactId,
        version: currentMaterial.proof.version, contentHash: currentMaterial.proof.contentHash } }) },
    agentArtifactVersion: { findFirst: vi.fn().mockResolvedValue({ id: "version_1", content: currentMaterial.content }) },
    agentArtifactReview: { findMany: vi.fn().mockResolvedValue([{ id: "review_1" }]) },
    applicationTask: { findFirst: vi.fn().mockResolvedValue({ resumeId: currentMaterial.baseResume.id }) },
    $queryRawUnsafe: vi.fn(async (sql: string) => {
      if (sql.includes('FROM "Job"')) return [currentMaterial.fullJob]
      if (sql.includes('FROM "Resume"')) return [currentMaterial.baseResume]
      if (sql.includes('FROM persona_facts')) return []
      throw new Error("unexpected material query")
    }),
    $queryRaw: vi.fn().mockResolvedValue([job]),
  }
  const transactions = vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => {
    inside = true
    try { return await work(tx) } finally { inside = false }
  })
  const jobRead = vi.fn().mockResolvedValue(job)
  const db = { $transaction: transactions, job: { findFirst: jobRead } } as unknown as PrismaClient
  const create = vi.fn().mockImplementation(async () => {
    expect(inside).toBe(true)
    return started
  })
  mocks.checkUnattended.mockImplementation(async () => { expect(inside).toBe(false); return true })
  return { tx, create, transactions, jobRead, dispatch: () => dispatchReviewedFillHandoff(db, delivery, create) }
}

describe("reviewed fill admission", () => {
  beforeEach(async () => {
    currentMaterial = await materialFixture()
    Object.values(mocks).forEach(mock => mock.mockReset())
    mocks.taskGraphEnabled.mockReturnValue(true)
    mocks.aiAccess.mockResolvedValue("allowed")
    mocks.runtimeEnabled.mockResolvedValue(true)
    mocks.jobPreflight.mockResolvedValue(job)
    mocks.inspect.mockResolvedValue(preview)
    mocks.lockTask.mockResolvedValue({ task })
  })

  it("revalidates the persisted delivery and source under the same ordered transaction before creating work", async () => {
    const fake = harness()
    await expect(fake.dispatch()).resolves.toBe("queued")
    expect(fake.transactions).toHaveBeenCalledTimes(2)
    expect(fake.tx.agentOutbox.findUnique).toHaveBeenCalledTimes(2)
    expect(mocks.checkUnattended).toHaveBeenCalledExactlyOnceWith(userId, "auto_apply")
    expect(mocks.jobPreflight).toHaveBeenCalledWith(expect.objectContaining({ userId, jobId }))
    expect(mocks.validateUrl).toHaveBeenCalledExactlyOnceWith(job.url)
    expect(mocks.policy).toHaveBeenCalledWith(expect.objectContaining({ toolName: "application.fill", risk: "internal_write",
      input: { requiresReceipt: false, unknownSensitiveFacts: false, resumeAfterUserInput: false } }))
    expect(mocks.lockSource).toHaveBeenCalledExactlyOnceWith(fake.tx, [userId])
    expect(mocks.lockSource.mock.invocationCallOrder[0]).toBeLessThan(mocks.lockSession.mock.invocationCallOrder[1]!)
    expect(mocks.lockSession.mock.invocationCallOrder[1]).toBeLessThan(mocks.lockTask.mock.invocationCallOrder[0]!)
    expect(mocks.lockTask.mock.invocationCallOrder[0]).toBeLessThan(mocks.inspect.mock.invocationCallOrder[1]!)
    expect(mocks.inspect.mock.invocationCallOrder[1]).toBeLessThan(fake.create.mock.invocationCallOrder[0]!)
    expect(fake.tx.$queryRaw).toHaveBeenCalledWith(expect.objectContaining({ values: [jobId, userId] }))
    expect(fake.create).toHaveBeenCalledExactlyOnceWith(fake.tx, {
      identity: { userId, sessionId, clientMessageId: row.idempotencyKey, source: "user" }, task, sourceTurnId, expiresAt,
    })
  })

  it("rechecks the actual Job snapshot even when the earlier preflight passed", async () => {
    const fake = harness()
    fake.jobRead.mockResolvedValue({ ...job, description: "" })
    await expect(fake.dispatch()).resolves.toBe("terminal")
    expect(mocks.jobPreflight).toHaveBeenCalledOnce()
    expect(mocks.lockSource).not.toHaveBeenCalled()
    expect(fake.create).not.toHaveBeenCalled()
  })

  it("rejects changed issuance, source, graph, draft, review or current material before launch", async () => {
    for (const change of [
      (fake: ReturnType<typeof harness>) => fake.tx.applicationTaskEvent.findMany.mockResolvedValue([]),
      (fake: ReturnType<typeof harness>) => fake.tx.applicationTaskEvent.findMany.mockResolvedValue([{ ...currentMaterial.issuance, actor: "user" }]),
      (fake: ReturnType<typeof harness>) => fake.tx.agentApproval.findFirst.mockResolvedValue({ ...currentMaterial.approval, userId: "foreign" }),
      (fake: ReturnType<typeof harness>) => fake.tx.applicationTaskEvent.findMany.mockResolvedValue([currentMaterial.issuance, currentMaterial.issuance]),
      (fake: ReturnType<typeof harness>) => fake.tx.agentApproval.findFirst.mockResolvedValue({ ...currentMaterial.approval, nonceHash: "a".repeat(64) }),
      (fake: ReturnType<typeof harness>) => fake.tx.agentTurn.findFirst.mockResolvedValue({ id: sourceTurnId, input: {} }),
      (fake: ReturnType<typeof harness>) => fake.tx.agentItem.findFirst.mockResolvedValue(null),
      (fake: ReturnType<typeof harness>) => fake.tx.agentArtifact.findFirst.mockResolvedValue(null),
      (fake: ReturnType<typeof harness>) => fake.tx.agentArtifactVersion.findFirst.mockResolvedValue({ id: "version_1", content: "changed" }),
      (fake: ReturnType<typeof harness>) => fake.tx.agentArtifactReview.findMany.mockResolvedValue([]),
      (fake: ReturnType<typeof harness>) => fake.tx.agentArtifactReview.findMany.mockResolvedValue([{ id: "one" }, { id: "two" }]),
      (fake: ReturnType<typeof harness>) => fake.tx.applicationTask.findFirst.mockResolvedValue({ resumeId: "different" }),
      (fake: ReturnType<typeof harness>) => fake.tx.$queryRawUnsafe.mockImplementation(async () => []),
      (fake: ReturnType<typeof harness>) => fake.tx.$queryRawUnsafe.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM "Job"')) return [{ ...currentMaterial.fullJob, description: "changed" }]
        if (sql.includes('FROM "Resume"')) return [currentMaterial.baseResume]
        return []
      }),
    ]) {
      const fake = harness()
      change(fake)
      await expect(fake.dispatch()).resolves.toBe("terminal")
      expect(fake.create).not.toHaveBeenCalled()
    }
  })

  it("classifies only authenticated issuance and source as material drift", async () => {
    const classify = (fake: ReturnType<typeof harness>) => classifyReviewedFillMaterial(fake.tx as unknown as CommandTransaction, delivery, jobId, sourceTurnId)
    const valid = harness()
    await expect(classify(valid)).resolves.toBe("valid")
    const noIssuance = harness(); noIssuance.tx.applicationTaskEvent.findMany.mockResolvedValue([])
    await expect(classify(noIssuance)).resolves.toBe("invalid")
    const badScope = harness(); badScope.tx.agentApproval.findFirst.mockResolvedValue({ ...currentMaterial.approval, scopeHash: "a".repeat(64) })
    await expect(classify(badScope)).resolves.toBe("invalid")
    const foreign = harness(); foreign.tx.agentApproval.findFirst.mockResolvedValue({ ...currentMaterial.approval, userId: "foreign" })
    await expect(classify(foreign)).resolves.toBe("invalid")
    const missingSource = harness(); missingSource.tx.agentTurn.findFirst.mockResolvedValue(null)
    await expect(classify(missingSource)).resolves.toBe("invalid")
    const missingRoot = harness(); missingRoot.tx.subAgentTask.findFirst.mockResolvedValue(null)
    await expect(classify(missingRoot)).resolves.toBe("invalid")
    const missingGraph = harness(); missingGraph.tx.agentItem.findFirst.mockResolvedValue(null)
    await expect(classify(missingGraph)).resolves.toBe("invalid")
    const duplicateIssuance = harness(); duplicateIssuance.tx.applicationTaskEvent.findMany.mockResolvedValue([currentMaterial.issuance, currentMaterial.issuance])
    await expect(classify(duplicateIssuance)).resolves.toBe("invalid")
    const malformedIssuance = harness(); malformedIssuance.tx.applicationTaskEvent.findMany.mockResolvedValue([{ ...currentMaterial.issuance,
      data: { ...currentMaterial.issuance.data, proof: { ...currentMaterial.proof, extra: true } } }])
    await expect(classify(malformedIssuance)).resolves.toBe("invalid")
    const changes = [
      (fake: ReturnType<typeof harness>) => fake.tx.$queryRawUnsafe.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM "Job"')) return [{ ...currentMaterial.fullJob, description: "changed" }]
        if (sql.includes('FROM "Resume"')) return [currentMaterial.baseResume]
        return []
      }),
      (fake: ReturnType<typeof harness>) => fake.tx.applicationTask.findFirst.mockResolvedValue({ resumeId: "different" }),
      (fake: ReturnType<typeof harness>) => fake.tx.$queryRawUnsafe.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM "Job"')) return [currentMaterial.fullJob]
        if (sql.includes('FROM "Resume"')) return [{ ...currentMaterial.baseResume, content: { title: "Changed synthetic resume" } }]
        return []
      }),
      (fake: ReturnType<typeof harness>) => fake.tx.agentArtifactReview.findMany.mockResolvedValue([]),
      (fake: ReturnType<typeof harness>) => fake.tx.agentArtifact.findFirst.mockResolvedValue(null),
      (fake: ReturnType<typeof harness>) => fake.tx.agentArtifactVersion.findFirst.mockResolvedValue({ id: "version_1", content: "changed" }),
    ]
    for (const change of changes) {
      const fake = harness(); change(fake)
      await expect(classify(fake)).resolves.toBe("unavailable")
    }
  })

  it("rejects Root or graph drift after the display authentication boundary", async () => {
    for (const target of ["root", "graph"] as const) {
      const fake = harness(), authenticated = vi.fn(), recover = vi.fn()
      if (target === "root") fake.tx.subAgentTask.findFirst.mockResolvedValueOnce({ id: currentMaterial.proof.rootTaskId }).mockResolvedValueOnce(null)
      else fake.tx.agentItem.findFirst.mockResolvedValueOnce({ id: currentMaterial.graphId }).mockResolvedValueOnce(null)
      await expect(classifyReviewedFillMaterial(fake.tx as unknown as CommandTransaction, delivery, jobId, sourceTurnId,
        { onAuthenticated: authenticated, onMaterialError: recover })).resolves.toBe("invalid")
      expect(authenticated).toHaveBeenCalledOnce(); expect(recover).not.toHaveBeenCalled()
    }
  })

  it.each(["root", "graph", "root-and-material", "graph-and-material", "material"] as const)(
    "rechecks authority after a second %s read failure", async (kind) => {
      const fake = harness(), failure = new Error("private read failure"), authenticated = vi.fn(), recover = vi.fn()
      if (kind.startsWith("root")) fake.tx.subAgentTask.findFirst.mockResolvedValueOnce({ id: currentMaterial.proof.rootTaskId }).mockRejectedValueOnce(failure)
      if (kind.startsWith("graph")) fake.tx.agentItem.findFirst.mockResolvedValueOnce({ id: currentMaterial.graphId }).mockRejectedValueOnce(failure)
      if (kind.endsWith("material")) fake.tx.agentArtifact.findFirst.mockRejectedValue(failure)
      await expect(classifyReviewedFillMaterial(fake.tx as unknown as CommandTransaction, delivery, jobId, sourceTurnId,
        { onAuthenticated: authenticated, onMaterialError: recover })).resolves.toBe("unavailable")
      expect(authenticated).toHaveBeenCalledOnce(); expect(recover).toHaveBeenCalledOnce()
    },
  )

  it.each(["root_missing", "graph_missing", "root_error", "graph_error"] as const)(
    "does not project when authority is %s after rollback", async kind => {
      const fake = harness(), failure = new Error("private storage failure"), recover = vi.fn()
      fake.tx.agentArtifact.findFirst.mockRejectedValue(failure)
      if (kind.startsWith("root")) {
        fake.tx.subAgentTask.findFirst.mockResolvedValueOnce({ id: currentMaterial.proof.rootTaskId })
        if (kind.endsWith("missing")) fake.tx.subAgentTask.findFirst.mockResolvedValue(null)
        else fake.tx.subAgentTask.findFirst.mockRejectedValue(failure)
      } else {
        fake.tx.agentItem.findFirst.mockResolvedValueOnce({ id: currentMaterial.graphId })
        if (kind.endsWith("missing")) fake.tx.agentItem.findFirst.mockResolvedValue(null)
        else fake.tx.agentItem.findFirst.mockRejectedValue(failure)
      }
      await expect(classifyReviewedFillMaterial(fake.tx as unknown as CommandTransaction, delivery, jobId, sourceTurnId,
        { onAuthenticated: vi.fn(), onMaterialError: recover })).resolves.toBe("invalid")
      expect(recover).toHaveBeenCalledOnce()
    },
  )

  it("does not turn a failed savepoint rollback into a display status", async () => {
    const fake = harness(), failure = new Error("rollback failed"), recover = vi.fn().mockRejectedValue(failure)
    fake.tx.agentArtifact.findFirst.mockRejectedValue(new Error("material failure"))
    await expect(classifyReviewedFillMaterial(fake.tx as unknown as CommandTransaction, delivery, jobId, sourceTurnId,
      { onAuthenticated: vi.fn(), onMaterialError: recover })).rejects.toBe(failure)
    expect(recover).toHaveBeenCalledOnce()
  })

  it("only converts material read errors after authentication when the display hook recovers", async () => {
    const fake = harness(), failure = new Error("private storage failure"), authenticated = vi.fn(), recover = vi.fn()
    fake.tx.$queryRawUnsafe.mockRejectedValue(failure)
    const tx = fake.tx as unknown as CommandTransaction
    await expect(classifyReviewedFillMaterial(tx, delivery, jobId, sourceTurnId)).rejects.toBe(failure)
    await expect(classifyReviewedFillMaterial(tx, delivery, jobId, sourceTurnId, { onAuthenticated: authenticated, onMaterialError: recover })).resolves.toBe("unavailable")
    expect(authenticated).toHaveBeenCalledOnce(); expect(recover).toHaveBeenCalledOnce()
    const early = harness(); early.tx.agentApproval.findFirst.mockRejectedValue(failure)
    await expect(classifyReviewedFillMaterial(early.tx as unknown as CommandTransaction, delivery, jobId, sourceTurnId,
      { onAuthenticated: authenticated, onMaterialError: recover })).rejects.toBe(failure)
    expect(authenticated).toHaveBeenCalledOnce(); expect(recover).toHaveBeenCalledOnce()
  })

  it("accepts the current rotated nonce scope with the same issued material", async () => {
    const fake = harness(), nonceHash = await hashApprovalNonce("new rotated nonce")
    const receiptScope = currentMaterial.issuance.data.receiptScope
    const scopeHash = await hashApprovalScope({ ...receiptScope, userId, sessionId, turnId: predecessorTurnId, jobId, nonceHash })
    fake.tx.agentApproval.findFirst.mockResolvedValue({ ...currentMaterial.approval, nonceHash, scopeHash })
    await expect(fake.dispatch()).resolves.toBe("queued")
    expect(fake.create).toHaveBeenCalledOnce()
  })

  it("keeps a simultaneous missing Root and material read failure retryable", async () => {
    const fake = harness(), failure = new Error("material unavailable")
    fake.tx.subAgentTask.findFirst.mockResolvedValue(null)
    fake.tx.agentArtifact.findFirst.mockRejectedValue(failure)
    await expect(fake.dispatch()).rejects.toBe(failure)
    expect(fake.create).not.toHaveBeenCalled()
  })

  it("keeps unexpected material read errors retryable", async () => {
    const fake = harness(), failure = new Error("read unavailable")
    fake.tx.$queryRawUnsafe.mockRejectedValue(failure)
    await expect(fake.dispatch()).rejects.toBe(failure)
    expect(fake.create).not.toHaveBeenCalled()
  })

  it.each(["duplicate", "deferred", "terminal"] as const)("keeps %s reads independent of current admission and launch", async kind => {
    const fake = harness()
    mocks.inspect.mockResolvedValueOnce({ kind })
    mocks.taskGraphEnabled.mockReturnValue(false)
    await expect(fake.dispatch()).resolves.toBe(kind)
    expect(mocks.taskGraphEnabled).not.toHaveBeenCalled()
    expect(mocks.checkUnattended).not.toHaveBeenCalled()
    expect(mocks.lockSource).not.toHaveBeenCalled()
    expect(fake.create).not.toHaveBeenCalled()
  })

  it("acknowledges a concurrent exact launch after a current entitlement denial", async () => {
    const fake = harness()
    mocks.checkUnattended.mockRejectedValueOnce(new AutoApplyError("Unavailable"))
    mocks.inspect.mockResolvedValueOnce(preview).mockResolvedValueOnce({ kind: "duplicate" })
    await expect(fake.dispatch()).resolves.toBe("duplicate")
    expect(fake.create).not.toHaveBeenCalled()
  })

  it("settles known admission denial, and leaves unexpected database failure retryable", async () => {
    const fake = harness(), failure = new Error("temporary lookup failure")
    mocks.checkUnattended.mockRejectedValueOnce(new AutoApplyError("Denied")).mockRejectedValueOnce(failure)
    await expect(fake.dispatch()).resolves.toBe("terminal")
    await expect(fake.dispatch()).rejects.toBe(failure)
    expect(mocks.lockSource).not.toHaveBeenCalled()
    expect(fake.create).not.toHaveBeenCalled()
  })

  it("settles changed source, Job destination or outbox without a launch", async () => {
    const fake = harness()
    mocks.inspect.mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, sourceTurnId: "new_source" })
    await expect(fake.dispatch()).resolves.toBe("terminal")
    fake.tx.$queryRaw.mockResolvedValueOnce([{ ...job, url: "https://other.invalid/apply" }])
    await expect(fake.dispatch()).resolves.toBe("terminal")
    fake.tx.agentOutbox.findUnique.mockResolvedValueOnce({ ...row, publishedAt: null })
      .mockResolvedValueOnce({ ...row, publishedAt: null, payload: { ...row.payload, applicationTaskId: "new_task" } })
    await expect(fake.dispatch()).resolves.toBe("terminal")
    expect(fake.create).not.toHaveBeenCalled()
  })
})

import type { PrismaClient } from "@prisma/client"
import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  lockSource: vi.fn(), lockSession: vi.fn(), lockTask: vi.fn(), inspect: vi.fn(),
  taskGraphEnabled: vi.fn(), activeAccount: vi.fn(), checkUnattended: vi.fn(), jobPreflight: vi.fn(), validateUrl: vi.fn(), policy: vi.fn(),
}))
vi.mock("@/lib/db", () => ({ db: {} }))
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
  assertActiveAccount: mocks.activeAccount, assertUnattendedApplyEnabled: mocks.checkUnattended,
  readApplicationJobPreflight: mocks.jobPreflight, validateAutoApplyUrl: mocks.validateUrl,
}))
vi.mock("@/lib/agent/policy/legacy", async original => ({
  ...await original<typeof import("@/lib/agent/policy/legacy")>(), requireLegacyPolicy: mocks.policy,
}))

import { AutoApplyError } from "@/lib/auto-apply-guards"
import { dispatchReviewedFillHandoff } from "./reviewed-fill-admission"
import type { ReviewedFillDelivery } from "./reviewed-fill-handoff-receiver"

const userId = "user_1", sessionId = "session_1", applicationTaskId = "application_1", jobId = "job_1", sourceTurnId = "turn_source"
const predecessorTurnId = "turn_review", approvalId = `reviewed-application-review:${predecessorTurnId}`
const row = { id: "outbox_1", ...buildReviewedFillHandoffOutboxData({ userId, sessionId, applicationTaskId, approvalId, predecessorTurnId })! }
const delivery: ReviewedFillDelivery = { row, published: false }
const expiresAt = new Date("2099-12-01T10:00:00.000Z")
const preview = { kind: "ready", jobId, sourceTurnId, expiresAt }
const task = { id: applicationTaskId, status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null }
const job = { url: "https://boards.greenhouse.io/acme/jobs/10", description: "Build products at Acme.", source: "greenhouse", company: "Acme" }
const started = { turnId: "turn_fill", inputId: "input_fill", disposition: "started", sequence: "3" }

function harness() {
  let inside = false
  const tx = {
    agentOutbox: { findUnique: vi.fn().mockResolvedValue({ ...row, publishedAt: null }) },
    $queryRaw: vi.fn().mockResolvedValue([job]),
  }
  const transactions = vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => {
    inside = true
    try { return await work(tx) } finally { inside = false }
  })
  const db = { $transaction: transactions } as unknown as PrismaClient
  const create = vi.fn().mockImplementation(async () => {
    expect(inside).toBe(true)
    return started
  })
  mocks.checkUnattended.mockImplementation(async () => { expect(inside).toBe(false) })
  return { tx, create, transactions, dispatch: () => dispatchReviewedFillHandoff(db, delivery, create) }
}

describe("reviewed fill admission", () => {
  beforeEach(() => {
    Object.values(mocks).forEach(mock => mock.mockReset())
    mocks.taskGraphEnabled.mockReturnValue(true)
    mocks.jobPreflight.mockResolvedValue(job)
    mocks.inspect.mockResolvedValue(preview)
    mocks.lockTask.mockResolvedValue({ task })
  })

  it("revalidates the persisted delivery and source under the same ordered transaction before creating work", async () => {
    const fake = harness()
    await expect(fake.dispatch()).resolves.toBe("queued")
    expect(fake.transactions).toHaveBeenCalledTimes(2)
    expect(fake.tx.agentOutbox.findUnique).toHaveBeenCalledTimes(2)
    expect(mocks.checkUnattended).toHaveBeenCalledExactlyOnceWith(userId, { preserveUnexpectedErrors: true })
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

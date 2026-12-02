import { createHash } from "node:crypto"
import { Prisma, type PrismaClient } from "@prisma/client"
import { hashApprovalNonce, hashApprovalScope } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial, buildAgentSelectedJobMaterial, buildApplicationSubmissionManifest, canonicalJson,
  hashAgentReceiptValue, hashApplicationSubmissionMaterial, REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA, REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA,
} from "@jobcopilot/shared"
import { describe, expect, it, vi } from "vitest"

import { queueAutonomousApplication, recoverWorkbenchSubmitEnqueueHandoff } from "../../auto-apply"
import { hashArtifactContent } from "../artifacts/hash"
import { waitItemId } from "../broker/item-ids"
import { resolveWorkbenchApprovalAtRevision } from "./legacy-receipt"
import { protocolScope } from "./types"
import { createWorkbenchSubmitEnqueueCapability, WORKBENCH_SUBMIT_ENQUEUE_HANDOFF_TOPIC } from "./workbench-submit-enqueue-handoff"

const adapter = vi.hoisted(() => ({ db: {} as object, enqueue: vi.fn() }))
vi.mock("@/lib/db", () => ({ get db() { return adapter.db } }))
vi.mock("@/lib/db/tenant-store", async original => ({
  ...await original<typeof import("@/lib/db/tenant-store")>(),
  runWithTenantContext: (_owner: string, callback: () => unknown) => callback(),
}))
vi.mock("@/lib/entitlements", () => ({
  isFeatureAllowed: vi.fn(async () => true), resolveAiAccess: vi.fn(async () => "available"),
}))
vi.mock("@/lib/runtime-feature-flags", () => ({ isRuntimeFeatureEnabled: vi.fn(async () => true) }))
vi.mock("../../apply-queue-client", async original => ({
  ...await original<typeof import("../../apply-queue-client")>(), enqueueApplyTask: adapter.enqueue,
}))

type Row = Record<string, unknown>
type Args = { where: Row; select?: Row; take?: number; include?: Row }
type Write = { where: Row; data: Row }
const userId = "owner_1", sessionId = "session_1", jobId = "job_1", applicationTaskId = "task_1"
const fillTurnId = "fill_1", fillRoot = "fill_root", sourceTurnId = "source_1", sourceRoot = "source_root"
const approvalId = `application-fill:${applicationTaskId}:${fillTurnId}`, toolCallId = `application-submit:${applicationTaskId}`
const itemId = waitItemId("approval", approvalId)
const nonce = "only-the-explicit-user-test-has-this-nonce", applyUrl = "https://jobs.lever.co/synthetic/role"
const queueTopic = "application.submit.dispatch"
const key = { userId, sessionId, jobId, applicationTaskId, fillTurnId }

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([name, expected]) => {
    const actual = row[name]
    if (name === "OR") return (expected as Row[]).some(part => matches(row, part))
    if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
    if (expected && typeof expected === "object") {
      const rule = expected as Row
      if ("in" in rule) return (rule.in as unknown[]).includes(actual)
      if ("notIn" in rule) return !(rule.notIn as unknown[]).includes(actual)
      if ("not" in rule) return actual !== rule.not
      if ("gt" in rule) return typeof actual === "bigint" && actual > (rule.gt as bigint)
      if ("lt" in rule) return typeof actual === "bigint" && actual < (rule.lt as bigint)
      if ("is" in rule) return !!actual && matches(actual as Row, rule.is as Row)
      if ("path" in rule) return (actual as Row | null)?.[(rule.path as string[])[0]!] === rule.equals
      if ("equals" in rule) return rule.equals === Prisma.DbNull ? actual === null : canonicalJson(actual) === canonicalJson(rule.equals)
      throw new Error("Unmodeled fixture predicate")
    }
    return actual === expected
  })
}
function find(rows: Row[], { where }: Args): Row | null {
  const row = rows.find(candidate => matches(candidate, where))
  return row ? structuredClone(row) : null
}
function update(row: Row, { where, data }: Write) {
  if (!matches(row, where)) return { count: 0 }
  const revision = row.revision
  for (const [name, value] of Object.entries(data)) row[name] = value === Prisma.DbNull ? null : value
  if (typeof revision === "number" && (data.revision as Row | undefined)?.increment === 1) row.revision = revision + 1
  return { count: 1 }
}
function signal() {
  let release!: () => void
  const reached = new Promise<void>(resolve => { release = resolve })
  return { reached, release }
}

async function fixture() {
  const now = new Date(), expiresAt = new Date(now.getTime() + 15 * 60_000)
  const job = { id: jobId, company: "Synthetic Co", role: "Engineer", location: "Dublin", status: "saved",
    score: null, url: applyUrl, source: "lever", salary: null, description: "Build products.", keywords: null }
  const resume = { id: "resume_1", kind: "base", userId, targetJobId: null, isDefault: true, name: "Synthetic CV",
    origin: "manual", content: { title: "Current base resume" }, createdAt: now.toISOString(), updatedAt: now.toISOString() }
  const { userId: _owner, targetJobId: _target, ...baseResume } = resume
  const sourceDigest = buildAgentSelectedJobMaterial({ job, baseResume, personaFacts: [] }).preparation.sourceDigest
  const body = "Synthetic reviewed draft."
  const reviewed = { jobId, sourceTurnId, rootTaskId: sourceRoot, graphRevision: 7, artifactId: "draft_1", version: 2,
    contentHash: hashArtifactContent(body), sourceDigest, writerTaskId: "writer_1", reviewerTaskId: "reviewer_1",
    reviewerToolCallId: "review_call_1", reviewHash: hashArtifactContent({ verdict: "passed" }) }
  const payload = { applicationTaskId, jobId, resumeId: resume.id, coverLetterId: null }
  const material = await bindReviewedApplicationSubmissionMaterial(payload, reviewed)
  const answersHash = await hashAgentReceiptValue("answers", null)
  const manifest = buildApplicationSubmissionManifest(material, answersHash)!
  const artifactHash = hashArtifactContent(manifest), ref = `application-task:${applicationTaskId}`
  const receiptScope = { userId, sessionId, turnId: fillTurnId, jobId, toolCallId, action: "submit_application" as const,
    resourceHash: artifactHash.slice(7), materialHash: (await hashApplicationSubmissionMaterial(material))!, answersHash, revision: 4, expiresAt }
  const nonceHash = await hashApprovalNonce(nonce)
  const scopeHash = await hashApprovalScope(protocolScope(receiptScope, nonceHash)), impact = { externalSubmission: true, jobId }
  const approval = { ...receiptScope, id: approvalId, type: receiptScope.action, taskId: applicationTaskId, status: "pending", impact, payload,
    title: "Final submission authorization", body: "Review before authorizing submission.", nonceHash, scopeHash,
    decidedAt: null, consumedAt: null, createdAt: now }
  const item: Row = { id: itemId, sessionId, turnId: fillTurnId, stepId: null, taskId: null, phase: "commentary", type: "approval_request",
    status: "started", revision: 0, completedAt: null, content: { waitKind: "approval", approvalId, toolCallId, action: receiptScope.action,
      title: approval.title, body: approval.body, impact, scopeHash, receiptRevision: 4, expiresAt: expiresAt.toISOString(), decision: null } }
  const initial = {
    session: { id: sessionId, userId, status: "waiting_for_user" } as Row,
    fill: { id: fillTurnId, sessionId, userId, status: "waiting_for_approval", revision: 5, rootTaskId: fillRoot, source: "user", executionMode: "canonical_task_graph",
      input: { reviewedApplicationMaterialSource: { schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId } } } as Row,
    source: { id: sourceTurnId, sessionId, userId, status: "completed", rootTaskId: sourceRoot, source: "user", executionMode: "canonical_task_graph",
      input: { clientMessageId: "message_1", goal: "Prepare materials", content: [], selectedJobPreparation: { jobId } } } as Row,
    fillRoot: { id: fillRoot, sessionId, turnId: fillTurnId, rootTaskId: fillRoot, role: "orchestrator", taskType: "root",
      parentTaskId: null, status: "waiting", interruptRequestedAt: null } as Row,
    sourceRoot: { id: sourceRoot, sessionId, turnId: sourceTurnId, rootTaskId: sourceRoot, parentTaskId: null,
      role: "orchestrator", taskType: "root", depth: 0, status: "completed" } as Row,
    filler: { id: "filler_1", rootTaskId: fillRoot, sessionId, turnId: fillTurnId, session: { userId },
      role: "application_filler", taskType: "application_fill_for_review", status: "completed", completedAt: now,
      leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, attemptCount: 1 } as Row,
    graph: { id: "task-graph-" + createHash("sha256").update(sourceRoot).digest("hex"), sessionId,
      turnId: sourceTurnId, taskId: sourceRoot, type: "task_graph", revision: reviewed.graphRevision } as Row,
    job: { ...job, userId, workflowState: "ready_to_apply", appliedAt: null } as Row,
    task: { ...key, ...payload, id: applicationTaskId, fillTurnSessionId: sessionId, fillTurnUserId: userId,
      status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null, confirmedAnswers: null, question: null } as Row,
    approval: { ...approval } as Row, item,
    artifacts: [{ id: "application:" + applicationTaskId, userId, jobId, artifactType: "application", lifecycle: "base",
      baseId: "application:" + applicationTaskId, baseHash: artifactHash, hash: artifactHash, content: manifest, previousHash: null, version: 1,
      constraintHash: hashArtifactContent({ applicationTaskId, jobId }), provenanceRefs: [ref], evidenceRefs: [ref] },
    { id: reviewed.artifactId, userId, jobId, artifactType: "cover_letter", lifecycle: "draft", version: 2, hash: reviewed.contentHash,
      content: { kind: "agent_artifact_version", artifactId: reviewed.artifactId, version: 2, contentHash: reviewed.contentHash } }] as Row[],
    version: { ...reviewed, userId, sessionId, artifactType: "cover_letter", taskId: reviewed.writerTaskId, content: body, reviews: [{ id: "review_1" }] } as Row,
    events: [{ id: "request_1", type: "approval.requested", actor: "orchestrator", sessionId, turnId: fillTurnId, taskId: applicationTaskId,
      itemId: null, correlationId: approvalId, idempotencyKey: "approval:" + approvalId + ":requested", sequence: BigInt(2),
      payload: { approvalId, scopeHash, action: "submit_application", revision: 4 } }] as Row[],
    taskEvents: [{ id: "fill_browser_start", taskId: applicationTaskId, type: "reviewed_application_fill_browser_started", actor: "worker",
      data: { schemaVersion: REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA, ...key, ...reviewed,
        fillerTaskId: "filler_1", attemptCount: 1, leaseOwner: "lease_1", leaseExpiresAt: now.toISOString() } }] as Row[],
    outboxes: [] as Row[], activity: [] as Row[], sequence: BigInt(2),
  }
  let state = initial
  const trace: string[] = []
  const control = { ack: "normal", beforeClaim: undefined as (() => Promise<void>) | undefined }
  let xact = 0
  function client(current: () => typeof initial, xid?: string) {
    let tenant: unknown
    const rows = (items: Row[], args: Args) => items.filter(row => matches(row, args.where)).slice(0, args.take ?? items.length)
    type Query = TemplateStringsArray | { strings: readonly string[]; values: readonly unknown[] }
    const sql = (query: Query, args: unknown[]) => "strings" in query ? [query.strings.join(" "), query.values] as const : [query.join(" "), args] as const
    return {
      $queryRaw: async (query: Query, ...args: unknown[]) => {
        const [text, binds] = sql(query, args), local = current()
        if (text.includes("pg_current_xact_id")) {
          if (text.includes("pg_advisory_xact_lock")) trace.push("source")
          return [{ transaction_id: xid }]
        }
        if (text.includes('UPDATE "agent_sessions"')) return [{ eventSequence: ++local.sequence }]
        if (text.includes("WITH request AS")) return [{ hasRequest: local.events.some(event => event.idempotencyKey === binds[3]), hasGoalRevision: false }]
        if (text.includes('FROM "agent_outbox" AS outbox')) {
          const locking = text.includes("FOR UPDATE OF outbox")
          trace.push(locking ? "lock-handoff" : "read-handoff")
          expect(tenant).toBe(binds[0])
          return local.outboxes.filter(row => row.aggregateId === local.session.id && local.session.userId === binds[0]
            && row.id === binds[1] && row.topic === binds[2]).map(row => structuredClone(row))
        }
        const locks = [["agent_sessions", "session", local.session], ["agent_turns", "turn", local.fill],
          ["application_tasks", "task", local.task], ["Job", "job", local.job], ["agent_approvals", "receipt", local.approval]] as const
        const lock = locks.find(([table]) => text.includes(`FROM "${table}"`) && text.includes("FOR UPDATE"))
        if (lock) {
          trace.push(lock[1])
          if (lock[0] === "agent_approvals" && text.includes("clock_timestamp()")
            && (local.approval.status !== "approved" || (local.approval.expiresAt as Date) <= new Date())) return []
          return binds[0] === lock[2].id ? [{ id: lock[2].id }] : []
        }
        throw new Error("Unmodeled fixture query")
      },
      $executeRaw: async (query: Query, ...args: unknown[]) => {
        const [text, binds] = sql(query, args)
        if (text.includes("set_config")) { tenant = binds[0]; return 1 }
        if (!text.includes('UPDATE "agent_outbox"')) throw new Error("Unmodeled fixture update")
        trace.push("private-ack")
        if (control.ack === "error") throw new Error("synthetic transaction failure")
        const row = current().outboxes.find(candidate => candidate.id === binds[0] && candidate.topic === binds[1]
          && candidate.aggregateId === binds[2] && candidate.idempotencyKey === binds[3] && candidate.publishedAt === null
          && canonicalJson(candidate.payload) === canonicalJson(JSON.parse(String(binds[4]))))
        if (!row || control.ack === "zero") return 0
        row.publishedAt = new Date()
        return 1
      },
      $queryRawUnsafe: async (text: string) => {
        if (text.includes('FROM "Job"')) return [{ ...current().job, createdAt: now, updatedAt: now }]
        if (text.includes('FROM "Resume"')) return [baseResume]
        if (text.includes("persona_facts")) return []
        throw new Error("Unmodeled fixture read")
      },
      agentSession: { findFirst: async (a: Args) => find([current().session], a) },
      agentTurn: { findFirst: async (a: Args) => find([current().fill, current().source], a),
        updateMany: async (a: Write) => update(current().fill, a) },
      agentItem: { findFirst: async (a: Args) => find([current().item, current().graph], a), updateMany: async (a: Write) => update(current().item, a) },
      agentApproval: { findFirst: async (a: Args) => {
        const row = find([current().approval], a)
        if (row && a.select) return Object.fromEntries(Object.keys(a.select).map(name => [name, row[name]]))
        return row && a.include ? { ...row, session: { ...current().session } } : row
      }, updateMany: async (a: Write) => update(current().approval, a) },
      agentEvent: { findFirst: async (a: Args) => find([...current().events].reverse(), a),
        create: async ({ data }: { data: Row }) => { current().events.push(data); return data } },
      applicationTask: { findFirst: async (a: Args) => find([current().task], a), updateMany: async (a: Write) => {
        trace.push("claim")
        await control.beforeClaim?.()
        return update(current().task, a)
      } },
      job: { findFirst: async (a: Args) => find([current().job], a), updateMany: async (a: Write) => update(current().job, a) },
      user: { findUnique: async (a: Args) => find([{ id: userId, accountStatus: "active" }], a) },
      applicationTaskEvent: { findFirst: async (a: Args) => find(current().taskEvents, a), findMany: async (a: Args) => rows(current().taskEvents, a),
        create: async ({ data }: { data: Row }) => { current().taskEvents.push({ ...data, id: "queued_event" }); return data } },
      agentOutbox: { findUnique: async (a: Args) => find(current().outboxes, a), create: async ({ data }: { data: Row }) => {
        if (data.topic === queueTopic) trace.push("canonical-outbox")
        current().outboxes.push({ ...structuredClone(data), publishedAt: null, lastError: null, attemptCount: 0 }); return data
      }, createMany: async ({ data }: { data: Row }) => {
        current().outboxes.push({ ...structuredClone(data), publishedAt: null, lastError: null, attemptCount: 0 }); return { count: 1 }
      } },
      subAgentTask: { findFirst: async (a: Args) => find([current().fillRoot, current().sourceRoot], a), findMany: async (a: Args) => rows([current().filler], a) },
      agentArtifact: { findFirst: async (a: Args) => find(current().artifacts, a) },
      agentArtifactVersion: { findFirst: async (a: Args) => find([current().version], a) },
      resume: { findFirst: async (a: Args) => find([resume], a) },
      activity: { create: async ({ data }: { data: Row }) => { current().activity.push(data); return data } },
    }
  }
  let previous: Promise<unknown> = Promise.resolve()
  const db = { ...client(() => state), $transaction: async <T>(run: (tx: ReturnType<typeof client>) => Promise<T>) => {
    const pending = previous.then(async () => {
      const working = structuredClone(state)
      const result = await run(client(() => working, String(++xact)))
      state = working
      return result
    })
    previous = pending.catch(() => {})
    return pending
  } }
  adapter.db = db
  const handoff = () => state.outboxes.find(row => row.topic === WORKBENCH_SUBMIT_ENQUEUE_HANDOFF_TOPIC)!
  await resolveWorkbenchApprovalAtRevision(db as unknown as PrismaClient, { approval, userId, sessionId, expectedTurnId: fillTurnId,
    expectedRevision: 5, decision: "approved", nonce }, createWorkbenchSubmitEnqueueCapability())
  trace.length = 0
  return { handoff, control, trace, state: () => state, queueRows: () => state.outboxes.filter(row => row.topic === queueTopic),
    queuedEvents: () => state.taskEvents.filter(row => row.type === "submission_queued"),
    recover: () => recoverWorkbenchSubmitEnqueueHandoff({ userId, candidateId: String(handoff().id) }),
    frontend: (receiptNonce = nonce) => queueAutonomousApplication({ ...key, approvalId, receiptNonce, applyUrl, replayOnly: true }) }
}

describe("single Workbench submit handoff recovery", () => {
  it("recovers the real approved Wait without a second request and acknowledges the same intent again", async () => {
    const fake = await fixture()
    expect(fake.state().approval).toMatchObject({ status: "approved", revision: 4, consumedAt: null })
    expect(fake.handoff().payload).toMatchObject({ approvedTurnRevision: 6 })
    expect(await fake.recover()).toEqual({ status: "enqueued" })
    expect(await fake.recover()).toEqual({ status: "acknowledged" })
    expect(fake.trace.slice(0, 12)).toEqual(["read-handoff", "source", "session", "turn", "task", "job", "receipt",
      "lock-handoff", "claim", "canonical-outbox", "private-ack", "read-handoff"])
    expect(fake.queueRows()).toHaveLength(1)
    expect(fake.queuedEvents()).toHaveLength(1)
    expect(fake.state().approval).toMatchObject({ status: "approved", consumedAt: null, revision: 4 })
    expect(fake.handoff().publishedAt).toBeInstanceOf(Date)
    expect(fake.handoff().attemptCount).toBe(0)
    expect(adapter.enqueue).not.toHaveBeenCalled()
    await expect(fake.frontend("invented-nonce")).rejects.toThrow("explicit approval")
    await expect(fake.frontend()).resolves.toEqual({ taskId: fake.state().task.workerTaskId })
  })

  it.each(["frontend", "background"] as const)("serializes a %s winner against the other real entry point", async winner => {
    const fake = await fixture()
    const entered = signal(), finish = signal()
    fake.control.beforeClaim = async () => { entered.release(); await finish.reached }
    const foreground = winner === "frontend", first = foreground ? fake.frontend() : fake.recover()
    await Promise.race([entered.reached, first.then(() => { throw new Error("Winner did not reach the shared claim") })])
    const second = foreground ? fake.recover() : fake.frontend()
    finish.release()
    const results = await Promise.all([first, second])
    expect(results).toEqual(foreground ? [{ taskId: fake.state().task.workerTaskId }, { status: "acknowledged" }]
      : [{ status: "enqueued" }, { taskId: fake.state().task.workerTaskId }])
    expect(fake.queueRows()).toHaveLength(1)
    expect(fake.queuedEvents()).toHaveLength(1)
    expect(fake.trace.filter(entry => entry === "claim")).toHaveLength(1)
    expect(fake.handoff().publishedAt).toBeInstanceOf(Date)
  })

  it.each([["zero", "conflict"], ["error", "retryable"]] as const)("rolls back a newly queued intent on %s ACK failure", async (ack, status) => {
    const fake = await fixture()
    fake.control.ack = ack
    expect(await fake.recover()).toEqual({ status })
    expect(fake.trace.slice(-3)).toEqual(["claim", "canonical-outbox", "private-ack"])
    expect(fake.state().task).toMatchObject({ status: "waiting_for_authorization", checkpoint: "form_filled", workerTaskId: null })
    expect(fake.state().job.workflowState).toBe("ready_to_apply")
    expect(fake.state().activity).toEqual([])
    expect(fake.handoff().publishedAt).toBeNull()
    expect(fake.queueRows()).toEqual([])
    expect(fake.queuedEvents()).toEqual([])
    fake.control.ack = "normal"
    expect(await fake.recover()).toEqual({ status: "enqueued" })
  })

  it.each([
    ["invalid version", "conflict", (f: Awaited<ReturnType<typeof fixture>>) => { (f.handoff().payload as Row).schemaVersion = "later" }],
    ["receipt vs Turn revision", "conflict", (f: Awaited<ReturnType<typeof fixture>>) => { (f.handoff().payload as Row).approvedTurnRevision = 4 }],
    ["unknown decision", "conflict", (f: Awaited<ReturnType<typeof fixture>>) => { (f.handoff().payload as Row).decisionEventId = "other_event" }],
    ["stale material", "ineligible", (f: Awaited<ReturnType<typeof fixture>>) => { f.state().job.description = "Changed source." }],
    ["revised original Fill", "ineligible", (f: Awaited<ReturnType<typeof fixture>>) => { f.state().fill.revision = 8 }],
    ["stopped Root", "stopped", (f: Awaited<ReturnType<typeof fixture>>) => { f.state().fillRoot.interruptRequestedAt = new Date() }],
    ["durable interrupt before terminal or Root propagation", "stopped", (f: Awaited<ReturnType<typeof fixture>>) => {
      f.state().events.push({ id: "interrupt_requested", sessionId, turnId: fillTurnId, type: "turn.interrupt.requested",
        sequence: f.state().sequence + BigInt(1), actor: "system" })
    }],
    ["queue retry", "conflict", (f: Awaited<ReturnType<typeof fixture>>) => { f.state().task.checkpoint = "queue_retry" }],
  ] as const)("refuses %s without writing or acknowledging", async (_label, status, arrange) => {
    const fake = await fixture()
    arrange(fake)
    expect(await fake.recover()).toEqual({ status })
    expect(fake.queueRows()).toEqual([])
    expect(fake.handoff().publishedAt).toBeNull()
  })

  it("cannot nominate an absent or foreign row", async () => {
    const fake = await fixture()
    const candidateId = String(fake.handoff().id)
    await expect(recoverWorkbenchSubmitEnqueueHandoff({ userId: "other_owner", candidateId })).resolves.toEqual({ status: "unavailable" })
    await expect(recoverWorkbenchSubmitEnqueueHandoff({ userId, candidateId: "application-submit-enqueue-handoff-" + "0".repeat(64) }))
      .resolves.toEqual({ status: "unavailable" })
    expect(fake.queueRows()).toEqual([])
  })

  it("refuses an expired receipt even when the foreground already committed the intent", async () => {
    const fake = await fixture()
    await fake.frontend()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime((fake.state().approval.expiresAt as Date).getTime() + 1)
    try { expect(await fake.recover()).toEqual({ status: "expired" }) }
    finally { vi.useRealTimers() }
    expect(fake.handoff().publishedAt).toBeNull()
    expect(fake.queueRows()).toHaveLength(1)
  })

  it("acknowledges a verified submit as read-only against its original intent and exact stored Worker evidence", async () => {
    const fake = await fixture()
    const { taskId: workerTaskId } = await fake.frontend()
    const state = fake.state(), constraintHash = state.approval.scopeHash
    Object.assign(state.approval, { status: "consumed", consumedAt: new Date() })
    Object.assign(state.fill, { status: "completed", revision: 12 })
    Object.assign(state.fillRoot, { status: "completed" })
    Object.assign(state.session, { status: "completed" })
    Object.assign(state.task, { status: "submitted", checkpoint: "submission_verified" })
    Object.assign(state.job, { status: "applied", workflowState: "submitted", appliedAt: new Date() })
    const binding = { ...key, workerTaskId, approvalId, constraintHash, executionId: "execution_1" }
    const facts = ["submission_execution_started", "submission_execution_settled", "submission_evidence_recorded"]
    state.taskEvents.push(...facts.map((type, index) => ({ id: "submitted_" + index, type, taskId: applicationTaskId, actor: "worker",
      data: index < 2 ? binding : { ...binding, schemaVersion: 1, attemptId: "attempt_1", artifactHash: state.approval.resourceHash,
        workerReport: "recorded_submitted", localRecord: "correlated", siteOutcome: "unverified" } })))
    expect(await fake.recover()).toEqual({ status: "acknowledged" })
    expect(fake.queueRows()).toHaveLength(1)
    expect(fake.trace.filter(entry => entry === "claim")).toHaveLength(1)
    expect(fake.state().task).toMatchObject({ status: "submitted", checkpoint: "submission_verified", workerTaskId })
  })

  it.each(["partial", "ambiguous", "uncertain", "tampered", "other worker task"] as const)("refuses %s foreground intent readback", async caseName => {
    const fake = await fixture()
    await fake.frontend()
    if (caseName === "partial") fake.state().outboxes = fake.state().outboxes.filter(row => row.topic !== queueTopic)
    if (caseName === "ambiguous") fake.state().taskEvents.push({ ...fake.queuedEvents()[0], id: "duplicate_event" })
    if (caseName === "uncertain") Object.assign(fake.state().task, { status: "waiting_for_user", checkpoint: "submission_uncertain" })
    if (caseName === "tampered") (fake.queueRows()[0]!.payload as Row).unknown = true
    if (caseName === "other worker task") fake.state().task.workerTaskId = "other_attempt"
    expect((await fake.recover()).status).toMatch(/^(?:conflict|ineligible)$/)
    expect(fake.handoff().publishedAt).toBeNull()
    expect(fake.trace.filter(entry => entry === "claim")).toHaveLength(1)
  })
})

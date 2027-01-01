import { afterEach, describe, expect, it, vi } from "vitest"
import type { PrismaClient } from "@prisma/client"
import { buildReviewedFillHandoffOutboxData, REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA } from "@jobcopilot/shared"

const executionMocks = vi.hoisted(() => ({ interruptActiveTurn: vi.fn(), dispatchReviewedFillHandoff: vi.fn() }))
vi.mock("./execution-cancellation", () => ({ interruptActiveTurn: executionMocks.interruptActiveTurn }))
vi.mock("../../approval/reviewed-fill-admission", () => ({ dispatchReviewedFillHandoff: executionMocks.dispatchReviewedFillHandoff }))

import { startApplicationFillForReview, startReviewedApplicationFillForReview } from "./application-fill-command"
import { ROOT_OUTPUT_TOKEN_BUDGET_ENV } from "../root-output-token-budget"
import { REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, REVIEWED_MATERIAL_SOURCE_BOUND } from "../../approval/reviewed-fill-source-binding"
import type { dispatchReviewedFillHandoff } from "../../approval/reviewed-fill-admission"
import type { ReviewedFillDelivery } from "../../approval/reviewed-fill-handoff-receiver"

afterEach(() => vi.unstubAllEnvs())

type Row = Record<string, unknown>
type Task = { id: string; userId: string; sessionId: string; jobId: string; resumeId: string | null; coverLetterId: string | null; status: string; checkpoint: string | null; fillTurnId: string | null; fillTurnSessionId: string | null; fillTurnUserId: string | null; confirmedAnswers?: unknown }
type ResumeSeed = { waitEvents?: Row[]; answerEvents?: Row[]; fillers?: Row[]; rootLeaseOwnerId?: string | null; rootLeaseExpiresAt?: Date | null; sessionStatus?: string; turnStatus?: string; turnSessionId?: string; turnUserId?: string; activeTurn?: boolean }
type MaterialSeed = { jobOwned?: boolean; resumeAssociated?: boolean; coverLetterAssociated?: boolean; reservations?: Row[] }

function harness(seed: Partial<Task> = {}, failOutbox = false, resume?: ResumeSeed, materialSeed: MaterialSeed = {}) {
  let task: Task = { id: "application_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", resumeId: "resume_1", coverLetterId: null, status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null, fillTurnSessionId: null, fillTurnUserId: null, confirmedAnswers: null, ...seed }
  let sessionStatus = resume?.sessionStatus ?? (resume ? "waiting_for_user" : "running")
  let turns: Row[] = seed.fillTurnId ? [{ id: seed.fillTurnId, sessionId: resume?.turnSessionId ?? "session_1", userId: resume?.turnUserId ?? "user_1", status: resume?.turnStatus ?? (resume ? "waiting_for_user" : "completed"), revision: 0, input: {}, leaseOwnerId: resume?.rootLeaseOwnerId ?? null, leaseExpiresAt: resume?.rootLeaseExpiresAt ?? null }] : []
  if (seed.fillTurnId) turns[0].budgetSnapshot = {}
  if (resume?.activeTurn) turns.push({ id: "turn_active", sessionId: "session_1", userId: "user_1", status: "in_progress", revision: 0, input: {} })
  const fillers = resume?.fillers ?? []
  let inputs: Row[] = []
  let items: Row[] = []
  let events: Row[] = []
  let outbox: Row[] = []
  let eventSequence = BigInt(0)
  let applicationEventRead = 0
  let queue = Promise.resolve()
  const tx = {
    $queryRaw: vi.fn(async (query: unknown) => {
      const sql = (Array.isArray(query) ? query : ((query as { strings?: readonly string[] }).strings ?? [])).join(" ")
      if (sql.includes("pg_current_xact_id")) return [{ transaction_id: "77" }]
      if (sql.includes('FROM "agent_sessions"')) return [{ id: "session_1" }]
      if (sql.includes('FROM "agent_turns"')) return turns.filter(turn => turn.id === "turn_previous" && turn.sessionId === "session_1" && turn.userId === "user_1").map(turn => ({ id: turn.id, status: turn.status, leaseOwnerId: turn.leaseOwnerId, leaseExpiresAt: turn.leaseExpiresAt }))
      if (sql.includes('JOIN "application_task_events" AS event')) return materialSeed.reservations ?? []
      if (sql.includes('FROM "application_tasks" AS app')) {
        if (task.resumeId === null || materialSeed.jobOwned === false || materialSeed.resumeAssociated === false) return []
        return [{ jobId: task.jobId, resumeId: task.resumeId, coverLetterId: task.coverLetterId }]
      }
      if (sql.includes('FROM "CoverLetter" AS cover')) return materialSeed.coverLetterAssociated === false ? [] : [{ id: task.coverLetterId }]
      if (sql.includes('FROM "application_tasks"')) return [{ ...task }]
      if (sql.includes('FROM "application_task_events"')) {
        applicationEventRead += 1
        return applicationEventRead === 1 ? resume?.waitEvents ?? [] : resume?.answerEvents ?? []
      }
      if (sql.includes('FROM "sub_agent_tasks"')) return fillers.map(filler => ({ role: "application_filler", taskType: "application_fill_for_review", ...filler }))
      if (sql.includes('UPDATE "agent_sessions"')) return [{ eventSequence: ++eventSequence }]
      return []
    }),
    $executeRaw: vi.fn(async (query: { sql: string; values: string[] }) => {
      const [marker, id, sessionId, userId, clientMessageId] = query.values
      if (!query.sql.includes('"executionMode" = \'canonical_task_graph\'')) return 0
      const turn = turns.find(row => row.id === id && row.sessionId === sessionId && row.userId === userId && row.status === "queued" && row.source === "user")
      const input = turn?.input as Row | undefined
      if (!turn || !input || input.clientMessageId !== clientMessageId || "reviewedApplicationMaterialSource" in input) return 0
      turn.input = { ...input, reviewedApplicationMaterialSource: JSON.parse(marker) }
      turn.executionMode = "canonical_task_graph"
      return 1
    }),
    agentInput: {
      findFirst: vi.fn(async (args: unknown) => {
        const where = (args as { where: Row }).where
        if (where.clientMessageId) return inputs.find(input => input.sessionId === where.sessionId && input.clientMessageId === where.clientMessageId) ?? null
        return inputs.find(input => input.targetTurnId === where.targetTurnId && input.userId === where.userId) ?? null
      }),
      create: vi.fn(async ({ data }: { data: Row }) => { inputs.push(data); return data }),
    },
    agentTurn: {
      findFirst: vi.fn(async (args: unknown) => {
        const where = (args as { where: Row }).where
        if (where.id) return turns.find(turn => turn.id === where.id && turn.sessionId === where.sessionId && turn.userId === where.userId) ?? null
        return turns.find(turn => turn.sessionId === where.sessionId && turn.userId === where.userId && (where.status as { in: string[] }).in.includes(String(turn.status))) ?? null
      }),
      create: vi.fn(async ({ data }: { data: Row }) => { turns.push(data); return { id: data.id } }),
    },
    agentItem: { create: vi.fn(async ({ data }: { data: Row }) => { items.push(data); return data }) },
    agentEvent: {
      findFirst: vi.fn(async (args: unknown) => {
        const where = (args as { where: Row }).where
        return events.find(event => event.sessionId === where.sessionId && event.idempotencyKey === where.idempotencyKey) ?? null
      }),
      create: vi.fn(async ({ data }: { data: Row }) => { const event = { ...data }; events.push(event); return event }),
    },
    agentOutbox: { create: vi.fn(async ({ data }: { data: Row }) => { if (failOutbox) throw new Error("outbox unavailable"); outbox.push(data); return data }) },
    applicationTask: {
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        if (task.id !== where.id || task.userId !== where.userId || task.sessionId !== where.sessionId || task.status !== where.status || task.checkpoint !== where.checkpoint || task.fillTurnId !== where.fillTurnId) return { count: 0 }
        task = { ...task, ...data } as Task
        return { count: 1 }
      }),
    },
    agentSession: {
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        if (where.id !== "session_1" || where.userId !== "user_1" || where.status !== sessionStatus) return { count: 0 }
        sessionStatus = String(data.status)
        return { count: 1 }
      }),
    },
  }
  const db = { $transaction: vi.fn(<T>(work: (transaction: typeof tx) => Promise<T>) => {
    const run = queue.then(async () => {
      const before = { task: { ...task }, sessionStatus, turns: turns.map(row => ({ ...row })), inputs: inputs.map(row => ({ ...row })), items: [...items], events: [...events], outbox: [...outbox], fillers: fillers.map(row => ({ ...row })), eventSequence }
      try { return await work(tx) } catch (error) {
        task = before.task; sessionStatus = before.sessionStatus; turns = before.turns; inputs = before.inputs; items = before.items; events = before.events; outbox = before.outbox
        fillers.splice(0, fillers.length, ...before.fillers); eventSequence = before.eventSequence
        throw error
      }
    })
    queue = run.then(() => undefined, () => undefined)
    return run
  }) } as unknown as PrismaClient
  executionMocks.interruptActiveTurn.mockReset().mockImplementation(async (_tx: unknown, _command: unknown, active: Row) => {
    const prior = turns.find(turn => turn.id === active.id)
    if (prior) { prior.status = "interrupted"; prior.revision = Number(prior.revision) + 1 }
    for (const filler of fillers) filler.status = "interrupted"
    return { inputId: "interrupt_input", turnId: active.id, disposition: "interrupted", sequence: "2" }
  })
  return { db, tx, state: { get task() { return task }, get sessionStatus() { return sessionStatus }, get turns() { return turns }, get inputs() { return inputs }, get items() { return items }, get events() { return events }, get outbox() { return outbox } } }
}

const command = (clientMessageId: string, retry = false, resumeAfterUserInput = false) => ({ sessionId: "session_1", userId: "user_1", applicationTaskId: "application_1", clientMessageId, ...(retry ? { retry: true } : {}), ...(resumeAfterUserInput ? { resumeAfterUserInput: true } : {}) })

const identity = { applicationTaskId: "application_1", userId: "user_1", sessionId: "session_1" }
const approvalId = "reviewed-application-review:turn_review", jobId = "job_1", reviewTurnId = "turn_review", sourceTurnId = "turn_source"
const acceptedSource = { schemaVersion: REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA, sourceTurnId }
const reservation = { taskId: identity.applicationTaskId, actor: "user", type: REVIEWED_MATERIAL_SOURCE_BOUND,
  body: "Reviewed material source bound.", approvalId, jobId, reviewTurnId,
  data: { schemaVersion: REVIEWED_MATERIAL_SOURCE_BINDING_SCHEMA, ...identity, approvalId, jobId, reviewTurnId, sourceTurnId } }
const delivery: ReviewedFillDelivery = { row: { id: "outbox_review", ...buildReviewedFillHandoffOutboxData({
  ...identity, approvalId, predecessorTurnId: reviewTurnId,
})! }, published: false }

function reviewedCommand(harnessResult: ReturnType<typeof harness>, expiresAt = new Date("2099-12-01T10:00:00.000Z")) {
  executionMocks.dispatchReviewedFillHandoff.mockImplementation(async (
    db: PrismaClient, handoff: ReviewedFillDelivery, create: Parameters<typeof dispatchReviewedFillHandoff>[2],
  ) => {
    await db.$transaction(tx => create(tx, {
      identity: { userId: identity.userId, sessionId: identity.sessionId, source: "user", clientMessageId: handoff.row.idempotencyKey },
      task: { ...harnessResult.state.task }, sourceTurnId, expiresAt,
    }))
    return "queued"
  })
  return startReviewedApplicationFillForReview(harnessResult.db, delivery)
}

function readyToResume() {
  const waitAt = new Date("2026-10-15T10:00:00.000Z")
  return {
    waitEvents: [{ id: "wait_event_1", createdAt: waitAt }],
    answerEvents: [{ id: "answer_event_1", createdAt: new Date("2026-10-15T10:00:01.000Z"), answeredFieldCount: "1" }],
    fillers: [{ id: "subagent_fill_1", status: "waiting_for_user", leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null }],
  }
}

describe("startReviewedApplicationFillForReview", () => {
  it("commits the canonical marker, original command, exact task pointer and dispatch together", async () => {
    const fake = harness({}, false, undefined, { reservations: [reservation] })
    await expect(reviewedCommand(fake)).resolves.toBe("queued")
    const turnId = fake.state.task.fillTurnId
    expect(turnId).toBeTruthy()
    expect(fake.state.turns).toEqual([expect.objectContaining({ id: turnId, executionMode: "canonical_task_graph",
      input: expect.objectContaining({ clientMessageId: delivery.row.idempotencyKey, reviewedApplicationMaterialSource: acceptedSource }),
    })])
    expect(fake.state.inputs).toEqual([expect.objectContaining({ userId: identity.userId, sessionId: identity.sessionId,
      targetTurnId: turnId, clientMessageId: delivery.row.idempotencyKey, delivery: "follow_up" })])
    expect(fake.state.task).toMatchObject({ fillTurnId: turnId, fillTurnSessionId: identity.sessionId, fillTurnUserId: identity.userId })
    expect(fake.state.outbox.filter(entry => entry.topic === "agent.turn.dispatch")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ turnId, sessionId: identity.sessionId }) }),
    ])
    const duplicate = await startApplicationFillForReview(fake.db, command("ordinary_click_after_launch"))
    expect(duplicate).toMatchObject({ disposition: "duplicate", turnId })
    expect(fake.state.turns).toHaveLength(1)
  })

  it("rolls back the queued Turn and dispatch if the reviewed marker cannot be bound", async () => {
    const fake = harness()
    fake.tx.$executeRaw.mockResolvedValueOnce(0)
    await expect(reviewedCommand(fake)).rejects.toMatchObject({ code: "retry_target_invalid" })
    expect(fake.state.turns).toEqual([])
    expect(fake.state.inputs).toEqual([])
    expect(fake.state.outbox).toEqual([])
    expect(fake.state.task).toMatchObject({ fillTurnId: null, checkpoint: "materials_ready" })
  })

  it("creates no work if the receipt crossed its expiry during admission", async () => {
    const fake = harness()
    await expect(reviewedCommand(fake, new Date(0))).rejects.toMatchObject({ code: "retry_target_invalid" })
    expect(fake.state.outbox).toEqual([])
    expect(fake.state.turns).toEqual([])
    expect(fake.state.task.fillTurnId).toBeNull()
  })
})

describe("startApplicationFillForReview", () => {
  it("atomically binds one canonical Turn, accepted input, task claim, and dispatch outbox", async () => {
    vi.stubEnv(ROOT_OUTPUT_TOKEN_BUDGET_ENV, "32")
    const fake = harness()
    const result = await startApplicationFillForReview(fake.db, command("fill_start_1"))
    expect(result).toMatchObject({ disposition: "started" })
    expect(fake.state.task).toMatchObject({ fillTurnId: result.turnId, fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "filling", checkpoint: "taskgraph_fill_queued" })
    expect(fake.state.turns).toEqual([expect.objectContaining({
      id: result.turnId, budgetSnapshot: { limits: { maxOutputTokens: 32 } },
    })])
    expect(fake.state.inputs).toHaveLength(1)
    expect(fake.state.turns[0]?.input).not.toHaveProperty("reviewedApplicationMaterialSource")
    expect(fake.state.events.map(event => event.type)).toEqual(["turn.started", "input.accepted"])
    expect(fake.state.outbox.filter(entry => entry.topic === "agent.turn.dispatch")).toHaveLength(1)
    const preflightIndex = fake.tx.$queryRaw.mock.calls.findIndex(([query]) => ((query as { strings?: readonly string[] }).strings ?? []).join(" ").includes('FROM "application_tasks" AS app'))
    expect(preflightIndex).toBeGreaterThanOrEqual(0)
    expect(fake.tx.agentTurn.create.mock.invocationCallOrder[0]).toBeGreaterThan(fake.tx.$queryRaw.mock.invocationCallOrder[preflightIndex] ?? Number.POSITIVE_INFINITY)
  })

  it("rejects an ordinary start while the exact accepted reviewed source waits for its publisher", async () => {
    const fake = harness({}, false, undefined, { reservations: [reservation] })
    await expect(startApplicationFillForReview(fake.db, command("ordinary_fill_start")))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.state.task).toMatchObject({ status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null })
    expect(fake.state.turns).toEqual([])
    expect(fake.state.inputs).toEqual([])
    expect(fake.state.outbox).toEqual([])
    const queryIndex = fake.tx.$queryRaw.mock.calls.findIndex(([sql]) => Array.isArray(sql) && sql.join(" ").includes("pg_advisory_xact_lock"))
    const sessionIndex = fake.tx.$queryRaw.mock.calls.findIndex(([sql]) => (sql as { sql?: string }).sql?.includes('FROM "agent_sessions"'))
    expect(queryIndex).toBeGreaterThanOrEqual(0)
    expect(sessionIndex).toBeGreaterThan(queryIndex)
  })

  it("rejects the reserved handoff key at the ordinary entry point", async () => {
    const fake = harness()
    await expect(startApplicationFillForReview(fake.db, command(delivery.row.idempotencyKey)))
      .rejects.toMatchObject({ code: "invalid_command" })
    expect(fake.db.$transaction).not.toHaveBeenCalled()
  })

  it.each([
    ["job ownership", { jobOwned: false }, { coverLetterId: null }],
    ["required resume association", { resumeAssociated: false }, { coverLetterId: null }],
    ["referenced cover-letter ownership and association", { coverLetterAssociated: false }, { coverLetterId: "cover_1" }],
  ])("rejects missing or mismatched persisted %s before creating fill work", async (_label, materialSeed, taskSeed) => {
    const fake = harness(taskSeed, false, undefined, materialSeed)

    await expect(startApplicationFillForReview(fake.db, command("fill_invalid_material")))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.state.task).toMatchObject({ status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null })
    expect(fake.state.turns).toHaveLength(0)
    expect(fake.state.inputs).toHaveLength(0)
    expect(fake.state.outbox).toHaveLength(0)
  })

  it("returns the same Turn for duplicate and concurrent requests", async () => {
    const fake = harness()
    const [first, replay, concurrent] = await Promise.all([
      startApplicationFillForReview(fake.db, command("fill_start_1")),
      startApplicationFillForReview(fake.db, command("fill_start_1")),
      startApplicationFillForReview(fake.db, command("fill_start_other_key")),
    ])
    expect(new Set([first.turnId, replay.turnId, concurrent.turnId])).toHaveLength(1)
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.inputs).toHaveLength(1)
    expect(fake.state.outbox.filter(entry => entry.topic === "agent.turn.dispatch")).toHaveLength(1)
  })

  it("rolls back the task claim and Turn if dispatch outbox creation fails", async () => {
    const fake = harness({}, true)
    await expect(startApplicationFillForReview(fake.db, command("fill_outbox_failure"))).rejects.toThrow("outbox unavailable")
    expect(fake.state.task).toMatchObject({ status: "waiting_for_user", checkpoint: "materials_ready", fillTurnId: null })
    expect(fake.state.turns).toHaveLength(0)
    expect(fake.state.inputs).toHaveLength(0)
    expect(fake.state.events).toHaveLength(0)
    expect(fake.state.outbox).toHaveLength(0)
  })

  it("requires the explicit persisted-answer resume path for an unbound form-answer wait", async () => {
    const fake = harness({ status: "waiting_for_user", checkpoint: "form_answer_required" })
    await expect(startApplicationFillForReview(fake.db, command("fill_start_without_resume")))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.state.task).toMatchObject({ fillTurnId: null, status: "waiting_for_user", checkpoint: "form_answer_required" })
    expect(fake.state.turns).toHaveLength(0)
    expect(fake.state.outbox).toHaveLength(0)
  })

  it("only creates a new Turn after an explicit retry of a safe terminal failure", async () => {
    const fake = harness(
      { status: "failed", checkpoint: "fill_prestart_failed", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1" },
      false,
      { turnStatus: "failed", fillers: [{ id: "subagent_fill_1", status: "failed", leaseOwner: null, leaseExpiresAt: null }] },
    )
    const result = await startApplicationFillForReview(fake.db, command("fill_retry_1", true))
    expect(result.disposition).toBe("started")
    expect(result.turnId).not.toBe("turn_previous")
    expect(fake.state.task).toMatchObject({ fillTurnId: result.turnId, status: "filling", checkpoint: "taskgraph_fill_queued" })
    expect(fake.state.turns).toHaveLength(2)
  })

  it.each(["retry", "resume"] as const)("keeps the exact source marker and canonical mode on reviewed %s", async action => {
    const resume = action === "resume"
    const fake = harness({ status: resume ? "waiting_for_user" : "failed", checkpoint: resume ? "form_answer_required" : "fill_prestart_failed",
      fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", confirmedAnswers: { location: "Dublin" } }, false,
    resume ? readyToResume() : { turnStatus: "failed", fillers: [{ id: "filler_1", status: "failed", leaseOwner: null, leaseExpiresAt: null }] },
    { reservations: [reservation] })
    Object.assign(fake.state.turns[0], { source: "user", executionMode: "canonical_task_graph", input: { reviewedApplicationMaterialSource: acceptedSource } })
    const result = await startApplicationFillForReview(fake.db, command(`fill_${action}`, !resume, resume))
    expect(result.disposition).toBe("started")
    expect(fake.state.task.fillTurnId).toBe(result.turnId)
    expect(fake.state.turns.find(turn => turn.id === result.turnId)).toMatchObject({
      executionMode: "canonical_task_graph", input: { reviewedApplicationMaterialSource: acceptedSource },
    })
  })

  it.each([undefined, null, { ...acceptedSource, sourceTurnId: "unaccepted_source" }])("fails closed when the predecessor marker is missing, malformed or changed", async marker => {
    const fake = harness({ status: "failed", checkpoint: "fill_prestart_failed", fillTurnId: "turn_previous",
      fillTurnSessionId: "session_1", fillTurnUserId: "user_1" }, false,
    { turnStatus: "failed", fillers: [{ id: "filler_1", status: "failed", leaseOwner: null, leaseExpiresAt: null }] },
    { reservations: [reservation] })
    Object.assign(fake.state.turns[0], { source: "user", executionMode: "canonical_task_graph",
      input: marker === undefined ? {} : { reviewedApplicationMaterialSource: marker } })
    await expect(startApplicationFillForReview(fake.db, command("fill_retry", true))).rejects.toMatchObject({ code: "retry_target_invalid" })
    expect(fake.state.task.fillTurnId).toBe("turn_previous")
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.outbox).toEqual([])
  })

  it.each([undefined, "999", "invalid"])("preserves the entire fill retry budget with current setting %s", async setting => {
    vi.stubEnv(ROOT_OUTPUT_TOKEN_BUDGET_ENV, setting)
    const fake = harness(
      { status: "failed", checkpoint: "fill_prestart_failed", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1" },
      false,
      { turnStatus: "failed", fillers: [{ id: "subagent_fill_1", status: "failed", leaseOwner: null, leaseExpiresAt: null }] },
    )
    const budgetSnapshot = { limits: { maxOutputTokens: 32 }, policyVersion: 1 }
    fake.state.turns[0].budgetSnapshot = budgetSnapshot

    const result = await startApplicationFillForReview(fake.db, command("fill_retry_budget", true))

    expect(fake.state.turns.find(turn => turn.id === result.turnId)?.budgetSnapshot).toEqual(budgetSnapshot)
    expect(fake.state.turns[0].budgetSnapshot).toEqual(budgetSnapshot)
  })

  it("rejects a failed fill retry bound to a Turn owned by another user", async () => {
    const fake = harness(
      { status: "failed", checkpoint: "fill_prestart_failed", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1" },
      false,
      { turnStatus: "failed", turnUserId: "other_user", fillers: [{ id: "subagent_fill_1", status: "failed", leaseOwner: null, leaseExpiresAt: null }] },
    )

    await expect(startApplicationFillForReview(fake.db, command("fill_retry_foreign_turn", true)))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.tx.agentTurn.create).not.toHaveBeenCalled()
    expect(fake.state.outbox).toHaveLength(0)
  })

  it("waits for a Stop-cancelled filler to become terminal and lease-free before an explicit retry", async () => {
    const retrySeed = { fillers: [{ id: "subagent_fill_1", status: "running", leaseOwner: "worker_1", leaseExpiresAt: new Date("2026-10-15T10:05:00.000Z"), interruptRequestedAt: new Date() } as Row], turnStatus: "interrupted" }
    const stopped = harness(
      { status: "cancelled", checkpoint: "turn_stopped_before_submit", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1" },
      false,
      retrySeed,
    )

    await expect(startApplicationFillForReview(stopped.db, command("fill_retry_while_running", true)))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(stopped.state.task).toMatchObject({ status: "cancelled", checkpoint: "turn_stopped_before_submit", fillTurnId: "turn_previous" })
    expect(stopped.state.turns).toHaveLength(1)
    expect(stopped.state.outbox).toHaveLength(0)

    retrySeed.fillers[0].status = "interrupted"
    retrySeed.fillers[0].leaseOwner = null
    retrySeed.fillers[0].leaseExpiresAt = null
    const retried = await startApplicationFillForReview(stopped.db, command("fill_retry_after_worker_ack", true))

    expect(retried.disposition).toBe("started")
    expect(retried.turnId).not.toBe("turn_previous")
    expect(stopped.state.task).toMatchObject({ fillTurnId: retried.turnId, fillTurnSessionId: "session_1", fillTurnUserId: "user_1", status: "filling", checkpoint: "taskgraph_fill_queued" })
    expect(stopped.state.turns).toHaveLength(2)
    expect(JSON.stringify(stopped.state.items)).toContain("Never submit it.")
    const queries = stopped.tx.$queryRaw.mock.calls.map(([query]) => ((query as { strings?: readonly string[] }).strings ?? []).join(" "))
    const previewLock = queries.findIndex(sql => sql.includes('FROM "application_tasks"') && !sql.includes("FOR UPDATE"))
    const sessionLock = queries.findIndex(sql => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const priorTurnLock = queries.findIndex(sql => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    const fillerLock = queries.findIndex(sql => sql.includes('FROM "sub_agent_tasks"') && sql.includes("FOR UPDATE OF task"))
    const taskLock = queries.findIndex(sql => sql.includes('FROM "application_tasks"') && sql.includes("FOR UPDATE"))
    expect([sessionLock, previewLock, priorTurnLock, fillerLock, taskLock]).toEqual([
      expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number),
    ])
    expect(sessionLock).toBeLessThan(previewLock)
    expect(previewLock).toBeLessThan(priorTurnLock)
    expect(priorTurnLock).toBeLessThan(fillerLock)
    expect(fillerLock).toBeLessThan(taskLock)
  })

  it.each(["turn_stopped_before_submit", "cancelled_by_user"])("rejects a %s retry when no filler exists", async checkpoint => {
    const fake = harness({
      status: "cancelled", checkpoint, fillTurnId: "turn_previous",
      fillTurnSessionId: "session_1", fillTurnUserId: "user_1",
    }, false, { fillers: [], turnStatus: "interrupted" })

    await expect(startApplicationFillForReview(fake.db, command("fill_retry_without_filler", true)))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.state.task).toMatchObject({ status: "cancelled", checkpoint, fillTurnId: "turn_previous" })
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.outbox).toHaveLength(0)
  })

  it.each([
    ["nonterminal Turn", { fillers: [], turnStatus: "in_progress" }],
    ["running filler", { fillers: [{ id: "subagent_fill_1", status: "running", leaseOwner: "worker_1", leaseExpiresAt: new Date(), interruptRequestedAt: null }] }],
    ["terminal filler with a stale lease", { fillers: [{ id: "subagent_fill_1", status: "interrupted", leaseOwner: null, leaseExpiresAt: new Date(), interruptRequestedAt: new Date() }] }],
    ["terminal but leased Turn", { fillers: [{ id: "subagent_fill_1", status: "interrupted", leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: new Date() }], rootLeaseOwnerId: "turn_worker_1" }],
  ] as Array<[string, ResumeSeed]>)('keeps a user-cancelled retry closed while its %s is not safe', async (_reason, retrySeed) => {
    const fake = harness({
      status: "cancelled", checkpoint: "cancelled_by_user", fillTurnId: "turn_previous",
      fillTurnSessionId: "session_1", fillTurnUserId: "user_1",
    }, false, { turnStatus: "interrupted", ...retrySeed })

    await expect(startApplicationFillForReview(fake.db, command("fill_user_cancel_retry_unsafe", true)))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.state.task).toMatchObject({ status: "cancelled", checkpoint: "cancelled_by_user", fillTurnId: "turn_previous" })
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.outbox).toHaveLength(0)
  })

  it.each([
    ["application binding", { fillTurnUserId: "other_user" }, { turnStatus: "interrupted" }],
    ["application session binding", { fillTurnSessionId: "other_session" }, { turnStatus: "interrupted" }],
    ["Turn owner", {}, { turnStatus: "interrupted", turnUserId: "other_user" }],
    ["Turn session", {}, { turnStatus: "interrupted", turnSessionId: "other_session" }],
  ] as const)("rejects a Stop retry with a mismatched %s", async (_scope, taskScope, turnScope) => {
    const fake = harness({
      status: "cancelled", checkpoint: "turn_stopped_before_submit", fillTurnId: "turn_previous",
      fillTurnSessionId: "session_1", fillTurnUserId: "user_1", ...taskScope,
    }, false, { fillers: [{ id: "subagent_fill_1", status: "interrupted", leaseOwner: null, leaseExpiresAt: null }], ...turnScope })

    await expect(startApplicationFillForReview(fake.db, command("fill_retry_wrong_scope", true)))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.state.task.fillTurnId).toBe("turn_previous")
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.outbox).toHaveLength(0)
  })

  it("rejects a safe stopped retry while another Turn is active in the same session", async () => {
    const fake = harness({
      status: "cancelled", checkpoint: "turn_stopped_before_submit", fillTurnId: "turn_previous",
      fillTurnSessionId: "session_1", fillTurnUserId: "user_1",
    }, false, {
      fillers: [{ id: "subagent_fill_1", status: "interrupted", leaseOwner: null, leaseExpiresAt: null }],
      turnStatus: "interrupted", activeTurn: true,
    })

    await expect(startApplicationFillForReview(fake.db, command("fill_retry_with_active_turn", true)))
      .rejects.toMatchObject({ code: "retry_active_conflict", status: 409 })
    expect(fake.state.task.fillTurnId).toBe("turn_previous")
    expect(fake.state.turns).toHaveLength(2)
    expect(fake.state.outbox).toHaveLength(0)
  })

  it("does not auto-retry an ambiguous or non-terminal previous attempt", async () => {
    const fake = harness({ status: "waiting_for_user", checkpoint: "fill_outcome_uncertain", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1" })
    await expect(startApplicationFillForReview(fake.db, command("fill_retry_ambiguous", true)))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.task.checkpoint).toBe("fill_outcome_uncertain")
  })

  it("resumes only after persisted answers and a lease-free application-filler wait, preserving the old Turn", async () => {
    vi.stubEnv(ROOT_OUTPUT_TOKEN_BUDGET_ENV, "999")
    const fake = harness({ status: "waiting_for_user", checkpoint: "form_answer_required", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", confirmedAnswers: { location: "Dublin" } }, false, readyToResume())
    const result = await startApplicationFillForReview(fake.db, command("application-fill-resume:application_1", false, true))

    expect(result.disposition).toBe("started")
    expect(result.turnId).not.toBe("turn_previous")
    expect(fake.state.task).toMatchObject({ fillTurnId: result.turnId, status: "filling", checkpoint: "taskgraph_fill_queued" })
    expect(fake.state.sessionStatus).toBe("running")
    expect(fake.state.turns.find(turn => turn.id === "turn_previous")?.status).toBe("interrupted")
    expect(fake.state.turns.find(turn => turn.id === result.turnId)?.budgetSnapshot).toEqual({})
    expect(fake.state.turns).toHaveLength(2)
    expect(fake.state.inputs.find(input => input.targetTurnId === result.turnId)?.clientMessageId).toMatch(/^application-fill-resume:application_1:/)
    expect(fake.state.outbox.filter(entry => entry.topic === "agent.turn.dispatch")).toHaveLength(1)
    expect(executionMocks.interruptActiveTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ expectedTurnId: "turn_previous", expectedRevision: 0 }),
      expect.objectContaining({ id: "turn_previous" }),
      { taskGraphFillCancellation: "preserve" },
    )
  })

  it("rejects invalid persisted materials before interrupting a resumable fill Turn", async () => {
    const fake = harness({ status: "waiting_for_user", checkpoint: "form_answer_required", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", confirmedAnswers: { location: "Dublin" } }, false, readyToResume(), { resumeAssociated: false })

    await expect(startApplicationFillForReview(fake.db, command("application-fill-resume:application_1", false, true)))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(executionMocks.interruptActiveTurn).not.toHaveBeenCalled()
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.turns[0]?.status).toBe("waiting_for_user")
    expect(fake.state.outbox).toHaveLength(0)
  })

  it("returns the currently bound resumed Turn for duplicate and concurrent requests", async () => {
    const fake = harness({ status: "waiting_for_user", checkpoint: "form_answer_required", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", confirmedAnswers: { location: "Dublin" } }, false, readyToResume())
    const first = await startApplicationFillForReview(fake.db, command("application-fill-resume:application_1", false, true))
    const [replay, concurrent] = await Promise.all([
      startApplicationFillForReview(fake.db, command("application-fill-resume:application_1", false, true)),
      startApplicationFillForReview(fake.db, command("application-fill-resume:application_1", false, true)),
    ])
    expect(replay).toMatchObject({ turnId: first.turnId, disposition: "duplicate" })
    expect(concurrent).toMatchObject({ turnId: first.turnId, disposition: "duplicate" })
    expect(fake.state.turns).toHaveLength(2)
    expect(fake.state.outbox.filter(entry => entry.topic === "agent.turn.dispatch")).toHaveLength(1)
  })

  const unsafeResumeCases: Array<[string, Partial<Task>, ResumeSeed]> = [
    ["uncertain fill outcome", { status: "waiting_for_user", checkpoint: "fill_outcome_uncertain" }, readyToResume()],
    ["missing persisted answer event", { status: "waiting_for_user", checkpoint: "form_answer_required", confirmedAnswers: { location: "Dublin" } }, { ...readyToResume(), answerEvents: [] }],
    ["active browser lease", { status: "waiting_for_user", checkpoint: "form_answer_required", confirmedAnswers: { location: "Dublin" } }, { ...readyToResume(), fillers: [{ id: "subagent_fill_1", status: "running", leaseOwner: "worker_1", leaseExpiresAt: new Date("2026-10-15T10:05:00.000Z"), interruptRequestedAt: null }] }],
    ["active Turn lease", { status: "waiting_for_user", checkpoint: "form_answer_required", confirmedAnswers: { location: "Dublin" } }, { ...readyToResume(), rootLeaseOwnerId: "turn_worker_1", rootLeaseExpiresAt: new Date("2026-10-15T10:05:00.000Z") }],
  ]
  it.each(unsafeResumeCases)("does not resume when %s", async (_label, taskSeed, resumeSeed) => {
    const fake = harness({ ...taskSeed, fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1" }, false, resumeSeed)
    await expect(startApplicationFillForReview(fake.db, command("application-fill-resume:application_1", false, true)))
      .rejects.toMatchObject({ code: "retry_target_invalid", status: 409 })
    expect(fake.state.task.fillTurnId).toBe("turn_previous")
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.outbox).toHaveLength(0)
    expect(executionMocks.interruptActiveTurn).not.toHaveBeenCalled()
  })

  it("rolls back old-Turn terminalization and the task claim if the new dispatch outbox fails", async () => {
    const fake = harness({ status: "waiting_for_user", checkpoint: "form_answer_required", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", confirmedAnswers: { location: "Dublin" } }, true, readyToResume())
    await expect(startApplicationFillForReview(fake.db, command("application-fill-resume:application_1", false, true))).rejects.toThrow("outbox unavailable")
    expect(fake.state.task).toMatchObject({ fillTurnId: "turn_previous", status: "waiting_for_user", checkpoint: "form_answer_required" })
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.turns[0].status).toBe("waiting_for_user")
    expect(fake.state.sessionStatus).toBe("waiting_for_user")
    expect(fake.state.outbox).toHaveLength(0)
  })

  it("does not resume a fill while its Agent session is no longer waiting for user input", async () => {
    const fake = harness({ status: "waiting_for_user", checkpoint: "form_answer_required", fillTurnId: "turn_previous", fillTurnSessionId: "session_1", fillTurnUserId: "user_1", confirmedAnswers: { location: "Dublin" } }, false, { ...readyToResume(), sessionStatus: "paused" })
    await expect(startApplicationFillForReview(fake.db, command("application-fill-resume:application_1", false, true)))
      .rejects.toMatchObject({ code: "retry_active_conflict", status: 409 })
    expect(fake.state.task.fillTurnId).toBe("turn_previous")
    expect(fake.state.sessionStatus).toBe("paused")
    expect(fake.state.turns).toHaveLength(1)
    expect(fake.state.outbox).toHaveLength(0)
  })
})

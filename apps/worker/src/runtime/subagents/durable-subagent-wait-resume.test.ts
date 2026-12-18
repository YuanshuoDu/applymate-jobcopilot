import { beforeEach, describe, expect, it, vi } from "vitest"

const sourceLifecycle = vi.hoisted(() => ({ reconcile: vi.fn() }))
vi.mock("./child-resume-source-wait-lifecycle.js", () => ({ reconcileChildWaitSourceLifecycle: sourceLifecycle.reconcile }))

import { commitDurableSubagentWaitResume, loadDurableSubagentWaitResume } from "./durable-subagent-wait-resume.js"

const now = new Date("2026-10-22T10:00:00.000Z")
const lease = {
  id: "parent-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
  ownerId: "worker-1", attemptCount: 3, leaseExpiresAt: new Date(now.getTime() + 60_000),
}
function fixture(options: { consumed?: boolean; nextStep?: boolean; laterOrdinals?: number[]; sourceOrdinal?: number; ownerId?: string; waitId?: string; receiptWaitId?: string; missingResult?: boolean; callStatus?: string; resultStatus?: string; callToolCallId?: string; callIdempotencyKey?: string; lateTerminal?: boolean; waitStatus?: "ready" | "timed_out"; mode?: string; requestMode?: string; targetId?: string; taskRole?: string; taskType?: string; sponsorshipObservations?: unknown; taskResultNote?: string; waitTargetTaskIds?: unknown; requestTaskIds?: unknown; inputTaskIds?: unknown; outcomeTaskIds?: unknown; outcomeTaskId?: unknown; receiptTaskIds?: unknown; receiptTaskId?: unknown; receiptDeadlineAt?: string; misboundTarget?: boolean; waitMatchedTaskIds?: string[] } = {}) {
  const calls: { sql: string; params: unknown[] }[] = []
  const state = { consumedAt: options.consumed ? now : null, acknowledgements: 0 }
  const waitStatus = options.waitStatus ?? "ready"
  const mode = options.mode ?? "any"
  const targetId = options.targetId ?? "child-1"
  const waitId = options.waitId ?? "wait-1", taskRole = options.taskRole ?? "writer", taskType = options.taskType ?? "research"
  const targetTaskIds: unknown = options.waitTargetTaskIds ?? (options.lateTerminal ? [targetId, "child-2"] : [targetId])
  const deadlineAt = new Date(now.getTime() + (waitStatus === "timed_out" ? -5_000 : 5_000))
  const matchedTaskIds = [targetId], waitMatchedTaskIds = options.waitMatchedTaskIds ?? matchedTaskIds
  const taskResult = options.sponsorshipObservations === undefined
    ? options.taskResultNote ? { answer: 42, note: options.taskResultNote } : { answer: 42 }
    : { answer: 42, sponsorshipObservations: options.sponsorshipObservations }
  const snapshotTasks = [
    { taskId: options.outcomeTaskId ?? targetId, status: "completed", role: taskRole, result: taskResult, failureReason: null },
    ...(options.lateTerminal ? [{ taskId: "child-2", status: "running", role: "analyst", result: null, failureReason: null }] : []),
  ]
  const outcome = { waitId, status: waitStatus, taskIds: options.outcomeTaskIds ?? targetTaskIds, deadlineAt: deadlineAt.toISOString(), matchedTaskIds,
    tasks: snapshotTasks }
  const wait = { id: waitId, userId: "user-1", sessionId: "session-1", turnId: "turn-1", parentTaskId: "parent-1", stepId: "step-1",
    idempotencyKey: "wait-key", targetTaskIds, mode: "any", status: waitStatus, deadlineAt, resolvedAt: now, matchedTaskIds: waitMatchedTaskIds,
    result: { request: { targetTaskIds: options.requestTaskIds ?? targetTaskIds, mode: options.requestMode ?? mode, timeoutMs: 5_000 }, outcome }, suspendedAt: now, consumedAt: state.consumedAt }
  wait.mode = mode
  const currentTargets = [
    { id: targetId, parentTaskId: options.misboundTarget ? "other-parent" : "parent-1", rootTaskId: "root-1", turnId: "turn-1", sessionId: "session-1", status: "completed", role: taskRole, taskType, result: taskResult, failureReason: null },
    ...(options.lateTerminal ? [{ id: "child-2", parentTaskId: "parent-1", rootTaskId: "root-1", turnId: "turn-1", sessionId: "session-1", status: "completed", role: "analyst", result: { answer: 7 }, failureReason: null }] : []),
  ]
  const callContent = { toolCallId: options.callToolCallId ?? "call-1", toolName: "wait_subagents", input: { idempotencyKey: options.callIdempotencyKey ?? "wait-key", taskIds: options.inputTaskIds ?? targetTaskIds, mode, timeoutMs: 5_000 } }
  const resultContent = { toolCallId: "call-1", output: { ...outcome, deadlineAt: options.receiptDeadlineAt ?? outcome.deadlineAt, taskIds: options.receiptTaskIds ?? outcome.taskIds,
    tasks: options.receiptTaskId === undefined ? outcome.tasks : [{ ...snapshotTasks[0], taskId: options.receiptTaskId }],
    status: "waiting", waitId: options.receiptWaitId ?? waitId, matchedTaskIds: [] }, errorCode: null }
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params })
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [], rowCount: 1 }
      if (sql.startsWith('SELECT "id", "userId", "status" FROM "agent_sessions" AS session')) return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks" AS task') && !sql.includes("ANY($1::text[])")) return { rows: [{
        id: "parent-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
        status: "running", attemptCount: 3, leaseOwner: options.ownerId ?? "worker-1", leaseExpiresAt: lease.leaseExpiresAt,
        interruptRequestedAt: null, turnStatus: "in_progress", rootStatus: "running",
      }], rowCount: 1 }
      if (sql.includes('FROM "agent_steps"') && sql.includes('ORDER BY step."ordinal" DESC')) return { rows: [{ id: "step-1", taskId: "parent-1", attempt: 3, ordinal: options.sourceOrdinal ?? 4, status: "waiting_for_tool" }], rowCount: 1 }
      if (sql.includes('FROM "agent_steps"') && sql.includes('"ordinal" > $5')) {
        const ordinals = options.nextStep === false ? [] : options.laterOrdinals ?? [5]
        return { rows: ordinals.slice(0, 2).map((ordinal, index) => ({ id: `step-next-${index}`, ordinal, attempt: 3, status: "streaming" })), rowCount: Math.min(ordinals.length, 2) }
      }
      if (sql.includes('FROM "agent_steps"') && sql.includes('WHERE "id" = $1') && params[0] === "step-1") return { rows: [{ id: "step-1", ordinal: 4, attempt: 3, status: "waiting_for_tool" }], rowCount: 1 }
      if (sql.includes('FROM "agent_wait_conditions"') && sql.includes('WHERE "id" IN')) return { rows: [wait], rowCount: 1 }
      if (sql.includes('FROM "agent_wait_conditions"') && sql.includes('WHERE "id" = $1')) return { rows: [wait], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("ANY($1::text[])")) return { rows: currentTargets, rowCount: currentTargets.length }
      if (sql.includes('SELECT "id" AS "callItemId"') || sql.includes('FROM "agent_items" AS call JOIN')) return { rows: [{
        callItemId: "item-call-1", callContent, callStatus: options.callStatus ?? "completed",
      }], rowCount: 1 }
      if (sql.includes('SELECT "id", "content", "status" FROM "agent_items"')) return options.missingResult
        ? { rows: [], rowCount: 0 }
        : { rows: [{ id: "item-result-1", content: resultContent, status: options.resultStatus ?? "completed" }], rowCount: 1 }
      if (sql.includes('UPDATE "agent_wait_conditions"')) { state.consumedAt = now; wait.consumedAt = now; state.acknowledgements += 1; return { rows: [], rowCount: 1 } }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  return { pool: { connect: async () => client }, calls, state, wait }
}

describe("durable child wait resume", () => {
  beforeEach(() => {
    sourceLifecycle.reconcile.mockResolvedValue({ state: "waiting", toolCallId: "call-1", callItemId: "item-call-1", resultItemId: "item-result-1" })
  })
  it("loads the exact resolved outcome and original result item without consuming it", async () => {
    const fake = fixture()
    await expect(loadDurableSubagentWaitResume(fake.pool as never, lease, now)).resolves.toMatchObject({
      waitId: "wait-1", stepId: "step-1", attempt: 3, ordinal: 4, toolCallId: "call-1", sourceItemId: "item-result-1",
      output: { status: "ready", taskIds: ["child-1"] },
    })
    const waitRead = fake.calls.find(call => call.sql.includes('FROM "agent_wait_conditions"') && call.sql.includes('WHERE "id" IN'))
    expect(waitRead?.sql).toContain('"resolvedAt"')
    expect(fake.state.consumedAt).toBeNull()
    expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_wait_conditions"'))).toBe(false)
  })

  it("rehydrates only the exact completed Scout job-discovery status through resume sanitization", async () => {
    const targetId = "subagent-00000000-0000-4000-8000-000000000001", waitId = "00000000-0000-4000-8000-000000000000"
    const frame = { jobId: "00000000-0000-4000-8000-000000000002", sourceRef: "saved_job_listing",
      observation: { schemaVersion: "agent-harness.v2.job-sponsorship-observation-public.v1", status: "unavailable", reason: "source_missing" },
      guidance: "Use owner-scoped jobs.get for this Job. Sponsorship interpretation remains unverified without an independent same-role, same-country review bound to the exact source." }
    const options = { targetId, waitId, taskRole: "scout", taskType: "job_discovery", sponsorshipObservations: [frame] }
    const resumed = await loadDurableSubagentWaitResume(fixture(options).pool as never, lease, now)
    expect((resumed?.output.tasks[0]?.result as Record<string, unknown>).sponsorshipObservations).toEqual([frame])
    expect(JSON.stringify(resumed?.output)).not.toContain("privateProof")

    const wrongTaskType = await loadDurableSubagentWaitResume(fixture({ ...options, taskType: "research" }).pool as never, lease, now)
    expect(wrongTaskType?.output.tasks[0]?.result).not.toHaveProperty("sponsorshipObservations")
    const malformed = await loadDurableSubagentWaitResume(fixture({ ...options, sponsorshipObservations: [{ ...frame, jobId: "forged" }] }).pool as never, lease, now)
    expect(malformed?.output.tasks[0]?.result).not.toHaveProperty("sponsorshipObservations")
  })

  it("preserves the validated phone-shaped target through unconsumed and consumed acknowledgements", async () => {
    const targetId = "subagent-00000000-0000-4000-8000-000000000001"
    const fake = fixture({ targetId, taskResultNote: "Contact +353 87 123 4567" })
    const resumed = await loadDurableSubagentWaitResume(fake.pool as never, lease, now)

    expect(resumed?.input).toMatchObject({ taskIds: [targetId] })
    expect(resumed?.output).toMatchObject({ taskIds: [targetId], tasks: [{ taskId: targetId }] })
    expect(JSON.stringify({ input: resumed?.input, output: resumed?.output })).toContain(targetId)
    expect(JSON.stringify(resumed?.output)).not.toContain("+353 87 123 4567")
    await expect(commitDurableSubagentWaitResume(fake.pool as never, lease,
      { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now })).resolves.toBe(true)

    const alreadyConsumed = fixture({ consumed: true, targetId })
    await expect(commitDurableSubagentWaitResume(alreadyConsumed.pool as never, lease,
      { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now })).resolves.toBe(true)
    expect(alreadyConsumed.state.acknowledgements).toBe(0)
  })

  it("preserves permitted reordering while rejecting malformed, foreign, and misbound target IDs", async () => {
    const reordered = fixture({ lateTerminal: true, inputTaskIds: ["child-2", "child-1"], receiptTaskIds: ["child-2", "child-1"] })
    const resumed = await loadDurableSubagentWaitResume(reordered.pool as never, lease, now)
    expect(resumed?.input).toMatchObject({ taskIds: ["child-2", "child-1"] })
    expect(resumed?.output).toMatchObject({ taskIds: ["child-1", "child-2"] })

    for (const waitTargetTaskIds of [[], ["child-1", "child-1"], ["child-1", 7], ["foreign-child"], ["child-1", "extra-child"]]) {
      const invalid = fixture({ waitTargetTaskIds })
      await expect(loadDurableSubagentWaitResume(invalid.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
    }
    const misbound = fixture({ misboundTarget: true })
    await expect(loadDurableSubagentWaitResume(misbound.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
  })

  it("rejects malformed or foreign IDs in the persisted call, outcome, and receipt", async () => {
    for (const inputTaskIds of [[], ["child-1", "child-1"], ["child-1", 9], ["foreign-child"]]) {
      const invalid = fixture({ inputTaskIds })
      await expect(loadDurableSubagentWaitResume(invalid.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
    }
    for (const outcomeTaskIds of [[], ["child-1", "child-1"], ["child-1", false], ["foreign-child"]]) {
      const invalid = fixture({ outcomeTaskIds })
      await expect(loadDurableSubagentWaitResume(invalid.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
    }
    for (const receiptTaskIds of [[], ["child-1", "child-1"], ["child-1", null], ["foreign-child"]]) {
      const invalid = fixture({ receiptTaskIds })
      await expect(loadDurableSubagentWaitResume(invalid.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
    }
    const malformedReceiptTask = fixture({ receiptTaskId: 12 })
    await expect(loadDurableSubagentWaitResume(malformedReceiptTask.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
  })

  it.each(["ready", "timed_out"] as const)("keeps the persisted %s snapshot when another target becomes terminal later", async waitStatus => {
    const fake = fixture({ lateTerminal: true, waitStatus })
    const resumed = await loadDurableSubagentWaitResume(fake.pool as never, lease, now)

    expect(resumed?.output).toMatchObject({
      status: waitStatus, taskIds: ["child-1", "child-2"], matchedTaskIds: ["child-1"],
      tasks: [{ taskId: "child-1", status: "completed" }, { taskId: "child-2", status: "running" }],
    })
    await expect(commitDurableSubagentWaitResume(fake.pool as never, lease,
      { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now })).resolves.toBe(true)
    expect(fake.state.acknowledgements).toBe(1)
  })

  it("rejects an invalid persisted mode during acknowledgement", async () => {
    const fake = fixture({ mode: "neither" })
    await expect(commitDurableSubagentWaitResume(fake.pool as never, lease,
      { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now })).rejects.toMatchObject({ code: "wait_scope_error" })
  })

  it("replays a resolved unconsumed wait and recovers only its exact missing receipt", async () => {
    const fake = fixture({ missingResult: true, callStatus: "started" })
    const resumed = await loadDurableSubagentWaitResume(fake.pool as never, lease, now)

    expect(resumed).toMatchObject({ waitId: "wait-1", stepId: "step-1", attempt: 3, ordinal: 4,
      toolCallId: "call-1", sourceItemId: "recovered-wait-result:wait-1", input: { idempotencyKey: "wait-key", taskIds: ["child-1"] },
      output: { waitId: "wait-1", status: "ready", taskIds: ["child-1"] } })
    expect(fake.wait.consumedAt).toBeNull()
    expect(fake.calls.some(call => call.sql.includes('JOIN "agent_wait_conditions" AS wait') && call.sql.includes('wait."consumedAt" IS NULL'))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes('FROM "agent_items"') && call.sql.includes('tool_result'))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_wait_conditions"'))).toBe(false)
  })

  it("returns the validated streaming continuation identity while leaving source-only waits unannotated", async () => {
    const continuation = fixture({ laterOrdinals: [39], sourceOrdinal: 18 })
    await expect(loadDurableSubagentWaitResume(continuation.pool as never, lease, now)).resolves.toMatchObject({
      continuationStepId: "step-next-0", continuationOrdinal: 39,
    })

    const sourceOnly = fixture({ nextStep: false, sourceOrdinal: 18 })
    const resumed = await loadDurableSubagentWaitResume(sourceOnly.pool as never, lease, now)
    expect(resumed).toBeDefined()
    expect(resumed).not.toHaveProperty("continuationStepId")
    expect(resumed).not.toHaveProperty("continuationOrdinal")
  })

  it("leaves consumed-wait replay to the child continuation loader", async () => {
    const fake = fixture({ consumed: true })
    await expect(loadDurableSubagentWaitResume(fake.pool as never, lease, now)).resolves.toBeUndefined()
    expect(fake.state.consumedAt).toEqual(now)
  })

  it("rejects ambiguous pending continuations instead of selecting one by row order", async () => {
    const fake = fixture({ laterOrdinals: [8, 9] })
    await expect(loadDurableSubagentWaitResume(fake.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_conflict" })
  })

  it("fails closed for a stale lease and a tool result receipt for another wait", async () => {
    const stale = fixture({ ownerId: "other-worker" })
    await expect(loadDurableSubagentWaitResume(stale.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
    const foreignReceipt = fixture({ receiptWaitId: "wait-other" })
    await expect(loadDurableSubagentWaitResume(foreignReceipt.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
    const arbitraryRecovery = fixture({ missingResult: true, callStatus: "started", callIdempotencyKey: "other-wait-key" })
    await expect(loadDurableSubagentWaitResume(arbitraryRecovery.pool as never, lease, now)).rejects.toMatchObject({ code: "wait_scope_error" })
  })

  it("reports fixed validation stages while preserving wait-scope failures", async () => {
    const stale = fixture({ ownerId: "other-worker" })
    await expect(loadDurableSubagentWaitResume(stale.pool as never, lease, now)).rejects.toMatchObject({
      code: "wait_scope_error", resumeValidationStage: "lease_fence",
    })
    const invalidTargets = fixture({ waitTargetTaskIds: ["foreign-child"] })
    await expect(loadDurableSubagentWaitResume(invalidTargets.pool as never, lease, now)).rejects.toMatchObject({
      code: "wait_scope_error", resumeValidationStage: "wait_result_shape",
    })
    const foreignTarget = fixture({ misboundTarget: true })
    await expect(loadDurableSubagentWaitResume(foreignTarget.pool as never, lease, now)).rejects.toMatchObject({
      code: "wait_scope_error", resumeValidationStage: "target_scope",
    })
    const inconsistentMatch = fixture({ waitMatchedTaskIds: [] })
    await expect(loadDurableSubagentWaitResume(inconsistentMatch.pool as never, lease, now)).rejects.toMatchObject({
      code: "wait_scope_error", resumeValidationStage: "resolved_outcome",
    })
    const unavailableCall = fixture({ callStatus: "failed" })
    await expect(loadDurableSubagentWaitResume(unavailableCall.pool as never, lease, now)).rejects.toMatchObject({
      code: "wait_scope_error", resumeValidationStage: "tool_call",
    })
    const foreignReceipt = fixture({ receiptWaitId: "wait-other" })
    await expect(loadDurableSubagentWaitResume(foreignReceipt.pool as never, lease, now)).rejects.toMatchObject({
      code: "wait_scope_error", resumeValidationStage: "receipt_identity",
    })
  })

  it.each([
    ["call_binding", { callToolCallId: "" }],
    ["call_binding", { requestTaskIds: ["foreign-child"] }],
    ["call_binding", { requestMode: "all" }],
    ["receipt_pair", { callStatus: "started" }],
    ["receipt_pair", { resultStatus: "failed" }],
    ["receipt_identity", { receiptWaitId: "wait-other" }],
    ["receipt_ids", { receiptTaskIds: ["foreign-child"] }],
    ["receipt_deadline", { receiptDeadlineAt: "2026-10-22T10:00:05.001Z" }],
    ["receipt_deadline", { receiptDeadlineAt: "invalid" }],
  ] as const)("reports the %s tool receipt substage without changing the failure", async (resumeValidationStage, options) => {
    const fake = fixture(options)
    await expect(loadDurableSubagentWaitResume(fake.pool as never, lease, now)).rejects.toMatchObject({
      code: "wait_scope_error", resumeValidationStage,
    })
    expect(fake.state.acknowledgements).toBe(0)
  })

  it("fences acknowledgement by the current owner after a same-attempt reissue", async () => {
    const reissuedLease = { ...lease, ownerId: "expired-child-wait-worker-2" }
    const reissued = fixture({ ownerId: reissuedLease.ownerId })
    await expect(commitDurableSubagentWaitResume(reissued.pool as never, reissuedLease, { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now }))
      .resolves.toBe(true)

    sourceLifecycle.reconcile.mockClear()
    const stale = fixture({ ownerId: reissuedLease.ownerId })
    const oldLease = { ...lease, ownerId: "expired-child-wait-worker-1" }
    await expect(commitDurableSubagentWaitResume(stale.pool as never, oldLease, { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now }))
      .rejects.toMatchObject({ code: "wait_scope_error" })
    expect(sourceLifecycle.reconcile).not.toHaveBeenCalled()
    expect(stale.state.acknowledgements).toBe(0)
  })

  it("acknowledges only after the same-attempt next step and immutable waiting receipt exist", async () => {
    const missingStep = fixture({ nextStep: false })
    await expect(commitDurableSubagentWaitResume(missingStep.pool as never, lease, { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now }))
      .resolves.toBe(false)
    expect(missingStep.state.consumedAt).toBeNull()

    const fake = fixture()
    await expect(commitDurableSubagentWaitResume(fake.pool as never, lease, { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now })).resolves.toBe(true)
    const acknowledgedWaitRead = fake.calls.find(call => call.sql.includes('FROM "agent_wait_conditions"')
      && call.sql.includes('WHERE "id" = $1') && call.sql.includes("FOR UPDATE"))
    expect(acknowledgedWaitRead?.sql).toContain('"resolvedAt"')
    expect(sourceLifecycle.reconcile).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(),
      expect.objectContaining({ resolvedAt: now }), "step-1", expect.anything(), now)
    expect(fake.calls.some(call => call.sql.startsWith('SELECT "id", "userId", "status" FROM "agent_sessions" AS session')
      && call.sql.includes(`session."status" NOT IN ('aborted', 'archived')`))).toBe(true)
    expect(fake.state.consumedAt).toEqual(now)
    expect(fake.state.acknowledgements).toBe(1)
    expect(sourceLifecycle.reconcile).toHaveBeenCalled()
    expect(fake.calls.some(call => call.sql.includes("outputMatches"))).toBe(false)
    await expect(commitDurableSubagentWaitResume(fake.pool as never, lease, { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now })).resolves.toBe(true)
    expect(fake.state.acknowledgements).toBe(1)
  })

  it("acknowledges an exact recovered wait receipt after the persisted continuation is replayed", async () => {
    const fake = fixture({ missingResult: true, callStatus: "started" })
    await expect(commitDurableSubagentWaitResume(fake.pool as never, lease,
      { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 5, now })).resolves.toBe(true)
    expect(fake.state.consumedAt).toEqual(now)
    expect(fake.state.acknowledgements).toBe(1)
  })

  it("acknowledges the first later child step across a Turn-global ordinal gap", async () => {
    const fake = fixture({ laterOrdinals: [9], sourceOrdinal: 4 })
    await expect(commitDurableSubagentWaitResume(fake.pool as never, lease,
      { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 9, now })).resolves.toBe(true)
    const continuationQuery = fake.calls.find(call => call.sql.includes('"ordinal" > $5'))
    expect(continuationQuery?.params).toEqual([lease.sessionId, lease.turnId, lease.id, lease.attemptCount, 4])
    expect(fake.state.acknowledgements).toBe(1)
  })

  it("rejects multiple later rows when acknowledging an unconsumed wait", async () => {
    const fake = fixture({ laterOrdinals: [8, 9], sourceOrdinal: 4 })
    await expect(commitDurableSubagentWaitResume(fake.pool as never, lease,
      { waitId: "wait-1", stepId: "step-1", nextStepOrdinal: 8, now })).rejects.toMatchObject({ code: "wait_conflict" })
    expect(fake.state.acknowledgements).toBe(0)
  })
})

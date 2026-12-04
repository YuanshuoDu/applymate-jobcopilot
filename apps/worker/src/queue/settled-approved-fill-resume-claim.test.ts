import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { reviewedFillDependencyWaitReceipt } from "./settled-approved-fill-dependency-park.js"
import { claimParkedSettledFillResume, lockSettledFillResumeScope, readSettledApprovedFillAccounting,
  type SettledFillResumeReceipt } from "./settled-approved-fill-resume-claim.js"

const payload: SettledFillResumeReceipt["payload"] = {
  schemaVersion: "agent-harness.v2.settled-approved-fill-resume.v1", userId: "owner", sessionId: "session", fillTurnId: "fill",
  rootTaskId: "root", applicationTaskId: "application", jobId: "job", approvalId: "application-fill:application:fill",
  constraintHash: "a".repeat(64), workerTaskId: "worker", submissionAttemptId: "attempt", executionId: "execution",
  startedEventId: "evt_execution", settledEventId: "settled", terminalEventId: "observed",
}
const decidedAt = new Date("2026-12-01T10:00:00Z"), expiresAt = new Date("2026-12-01T10:15:00Z")
const itemId = "agent-wait:approval:" + payload.approvalId, toolCallId = "application-submit:application"
const resolved = {
  title: "Final submission authorization", body: "Review before sending.", revision: 3, expiresAt, decidedAt,
  content: {
    waitKind: "approval", approvalId: payload.approvalId, toolCallId, action: "submit_application",
    title: "Final submission authorization", body: "Review before sending.", impact: { externalSubmission: true, jobId: "job" },
    scopeHash: payload.constraintHash, receiptRevision: 3, expiresAt: expiresAt.toISOString(),
    decision: "approved", respondedAt: decidedAt.toISOString(), responseAvailable: true,
  },
  resolution: { waitKind: "approval", waitId: payload.approvalId, itemId, turnId: "fill", toolCallId, status: "approved", nextTurnRevision: 5, answerAvailable: false },
}
const waitingResult = { status: "waiting_for_approval", stepCount: 2, toolCallCount: 1, finalItemId: null, waitId: payload.approvalId }
function event(type: string, id: string, sequence: string, actor: string, item: string | null, causation: string | null,
  key: string, payload: unknown, explicitCorrelation?: string) {
  const body = payload as Record<string, unknown>
  const approvalId = body.approvalId ?? body.waitId
  return { id, sessionId: "session", turnId: "fill", itemId: item, taskId: "application", sequence, type, actor,
    correlationId: explicitCorrelation ?? approvalId, causationId: causation, idempotencyKey: key, payload }
}
function lineageWait(currentHash: string, initialHash = currentHash, rotationHash?: string) {
  const approvalId = payload.approvalId
  const issued = event("approval.requested", "event-issued", "1", "orchestrator", null, null,
    "approval:" + approvalId + ":requested", { approvalId, action: "submit_application", scopeHash: initialHash, revision: 3 })
  const rotation = rotationHash ? event("approval.receipt_rotated", "event-rotation", "2", "system", itemId, null,
    "approval:" + approvalId + ":receipt-rotated:" + rotationHash,
    { approvalId: "[REDACTED]", scopeHash: rotationHash, revision: 3 }, approvalId) : null
  const resolutionPayload = { waitKind: "approval", waitId: approvalId, itemId, turnId: "fill", toolCallId,
    status: "approved", nextTurnRevision: 5, answerAvailable: false }
  const resolutionEvent = event("approval.resolved", "event-resolved", "3", "user", itemId, itemId,
    "agent-wait-command:decision-a", resolutionPayload)
  return { ...resolved, content: { ...resolved.content, scopeHash: currentHash },
    resolution: resolutionPayload, lineageIssued: issued, lineageRotation: rotation, lineageResolved: resolutionEvent }
}
function fixture(options: { noSession?: boolean; noRoot?: boolean; turn?: Record<string, unknown>; wait?: unknown; rootResult?: unknown;
  rootStatus?: "waiting_for_user" | "waiting"; leaseCount?: number | null; currentHash?: string; initialHash?: string; rotationHash?: string;
  dependency?: { stepCount: number; toolCallCount: number }; accounting?: { steps?: Record<string, unknown>[];
    items?: Record<string, unknown>[]; events?: Record<string, unknown>[]; maxOrdinal?: number | null } } = {}) {
  const currentPayload = { ...payload, constraintHash: options.currentHash ?? payload.constraintHash }
  const currentWait = lineageWait(currentPayload.constraintHash, options.initialHash ?? currentPayload.constraintHash, options.rotationHash)
  const turn = { status: "waiting_for_approval", revision: 5, leaseVersion: 4, completedAt: null, finalResponse: null, ...options.turn }
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM "agent_sessions" AS session')) return { rows: options.noSession ? [] : [{ id: "session" }] }
    if (sql.startsWith('SELECT "status","revision"')) return { rows: [turn] }
    if (sql.includes('FROM "sub_agent_tasks"') && sql.includes('"role"=\'orchestrator\'')) {
      const status = options.rootStatus ?? "waiting_for_user", allowed = params?.[3]
      const visible = Array.isArray(allowed) ? allowed.includes(status) : allowed === status
      return { rows: options.noRoot || !visible ? [] : [{ id: "root", status,
        result: options.rootResult === undefined ? waitingResult : options.rootResult }] }
    }
    if (sql.includes('FROM "agent_approvals"')) return { rows: options.wait === null ? [] : [options.wait ?? currentWait] }
    if (sql.includes('SELECT "id","taskId","ordinal"')) return { rows:
      params?.[0] === payload.sessionId && params?.[1] === payload.fillTurnId && params?.[2] === payload.rootTaskId
        ? options.accounting?.steps ?? [
      { id: "step-a", taskId: "root", ordinal: 0, attempt: 1, status: "completed", completedAt: decidedAt,
        inputThroughSequence: "1", inputTokens: 7, outputTokens: 2, estimatedCostUsd: "0.00100000" },
      { id: "step-b", taskId: "root", ordinal: 1, attempt: 1, status: "waiting_for_tool", completedAt: decidedAt,
        inputThroughSequence: "9007199254740993", inputTokens: 3, outputTokens: 5, estimatedCostUsd: "0.00200000" },
    ] : [] }
    if (sql.includes('FROM "agent_items"')) return { rows:
      params?.[0] === payload.sessionId && params?.[1] === payload.fillTurnId && params?.[2] === payload.rootTaskId
        ? options.accounting?.items ?? [{ id: "tool", stepId: "step-a", type: "tool_call", status: "completed" }] : [] }
    const dependency = options.dependency
    if (sql.includes('FROM "application_task_events"')) return { rows: dependency ? [{ ...reviewedFillDependencyWaitReceipt(payload,
      { ...dependency, waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a", waitStepId: "step-b", waitToolCallId: "tool", fillerTaskId: "filler", fillerAttemptCount: 2 },
      decidedAt), createdAt: decidedAt }] : [] }
    if (sql.includes('FROM "agent_wait_conditions"')) return { rows: dependency ? [
      { id: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a", sessionId: "session", userId: "owner", consumedAt: decidedAt },
    ] : [] }
    if (sql.includes('FROM "sub_agent_tasks" AS filler')) return { rows: dependency ? [{ id: "filler", attemptCount: 2,
      taskType: "application_fill_for_review", status: "completed", completedAt: decidedAt, leaseOwner: null, leaseExpiresAt: null,
      interruptRequestedAt: null, closedAt: null, nextAttemptAt: null, failureReason: null }] : [] }
    if (sql.includes('FROM "agent_events"')) return { rows:
      params?.[0] === payload.sessionId && params?.[1] === payload.fillTurnId && params?.[2] === payload.rootTaskId
        && params?.[3] === payload.userId ? options.accounting?.events ?? [] : [] }
    if (sql.includes('SELECT MAX("ordinal")')) {
      const exactTurn = params?.[0] === payload.sessionId && params?.[1] === payload.fillTurnId
      const configuredMax = options.accounting?.maxOrdinal
      return { rows: [{ maxOrdinal: exactTurn ? (configuredMax === undefined ? 3 : configuredMax) : null }] }
    }
    if (sql.includes('UPDATE "agent_turns" AS turn')) return { rowCount: options.leaseCount === undefined ? 1 : options.leaseCount,
      rows: [{ leaseVersion: 5, leaseStartedAt: decidedAt, leaseExpiresAt: new Date(decidedAt.getTime() + 30_000) }] }
    throw new Error("Unexpected parked scope query")
  })
  const client = { query } as unknown as PoolClient
  const lock = () => lockSettledFillResumeScope(client, currentPayload)
  return { query, lock, readAccounting: (scope = { userId: currentPayload.userId, sessionId: currentPayload.sessionId,
    fillTurnId: currentPayload.fillTurnId, rootTaskId: currentPayload.rootTaskId }) => readSettledApprovedFillAccounting(client, scope),
  claim: async (observer?: (stage: string, disposition: string) => void) => {
    const scope = await lock()
    return scope && claimParkedSettledFillResume(client, scope, currentPayload, observer)
  } }
}

function closedWaitAccountingRows(toolCallCount = 2) {
  const stepId = "step-closed-wait", toolCallId = "wait-call", callItemId = "call-item", createdAt = decidedAt
  const scope = { userId: payload.userId, sessionId: payload.sessionId, turnId: payload.fillTurnId, taskId: payload.rootTaskId }
  const event = (id: string, type: string, sequence: string, correlationId: string, idempotencyKey: string,
    eventPayload: unknown, itemId: string | null = null, causationId: string | null = null) => ({
      id, ...scope, type, sequence, correlationId, idempotencyKey, itemId, causationId, actor: "orchestrator", payload: eventPayload,
    })
  return {
    steps: [{ id: stepId, taskId: payload.rootTaskId, ordinal: 4, attempt: 1, status: "waiting_for_tool", finishReason: "tool_calls",
      errorCode: null, inputThroughSequence: "9007199254740993", consumedInputIds: ["input-1"], inputTokens: 17, outputTokens: 5,
      estimatedCostUsd: "0.00300000", completedAt: decidedAt }],
    items: [
      { id: callItemId, stepId, taskId: payload.rootTaskId, type: "tool_call", status: "completed", revision: 1, createdAt,
        content: { toolCallId, toolName: "agent.wait", input: { taskIds: ["child"] }, status: "completed" } },
      { id: "result-item", stepId, taskId: payload.rootTaskId, type: "tool_result", status: "completed", revision: 1, createdAt,
        content: { toolCallId, output: { waited: true } } },
    ],
    events: [
      event("model-started", "model.started", "1", stepId, `turn:${payload.fillTurnId}:event:model-started:${stepId}`,
        { taskId: payload.rootTaskId, provider: "fixture", model: "test" }),
      event("model-completed", "model.completed", "2", stepId, `turn:${payload.fillTurnId}:event:model-completed:${stepId}`,
        { taskId: payload.rootTaskId, provider: "fixture", model: "test", toolCallCount }, null, "model-started"),
      event("model-usage", "model.usage", "3", stepId, `turn:${payload.fillTurnId}:event:model-usage:${stepId}`,
        { taskId: payload.rootTaskId, provider: "fixture", model: "test", usage: { inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 } },
        null, "model-completed"),
      event("tool-finished", "tool_call.completed", "4", toolCallId, `turn:${payload.fillTurnId}:event:tool-finished:${toolCallId}`,
        { taskId: payload.rootTaskId, toolCallId, toolName: "agent.wait", status: "completed" }, callItemId),
      event("step-completed", "step.completed", "5", stepId, `turn:${payload.fillTurnId}:event:step-completed:${stepId}`,
        { stepId, status: "waiting_for_dependency", toolCallCount, taskId: payload.rootTaskId }),
    ],
    maxOrdinal: 4,
  }
}

describe("settled approved Fill root accounting", () => {
  it("reuses exact persisted counters and the closed archived Wait receipt without parked admission", async () => {
    const test = fixture({ accounting: closedWaitAccountingRows() })
    const scope = { userId: payload.userId, sessionId: payload.sessionId, fillTurnId: payload.fillTurnId, rootTaskId: payload.rootTaskId }
    await expect(test.lock()).resolves.not.toBeNull()

    await expect(test.readAccounting(scope)).resolves.toMatchObject({ nextOrdinal: 5, stepCount: 1, toolCallCount: 2,
      inputThroughSequence: 9007199254740993n, consumedInputIds: ["input-1"],
      usage: { inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 } })
    const calls = test.query.mock.calls
    expect(calls.some(([sql]) => sql.includes('SELECT event."id"'))).toBe(true)
    expect(calls.some(([sql]) => sql.includes('FROM "agent_approvals"') || sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(calls.find(([sql]) => sql.includes('SELECT event."id"'))?.[1]).toEqual([
      payload.sessionId, payload.fillTurnId, payload.rootTaskId, payload.userId,
    ])
  })

  it("rejects an open Step, unresolved tool item, wrong root scope and invalid persisted counters", async () => {
    const openStep = closedWaitAccountingRows()
    const openStepRow = openStep.steps[0] as unknown as Record<string, unknown>
    openStepRow.completedAt = null
    await expect(fixture({ accounting: openStep }).readAccounting()).resolves.toBeNull()

    const openTool = closedWaitAccountingRows()
    openTool.items[0]!.status = "started"
    await expect(fixture({ accounting: openTool }).readAccounting()).resolves.toBeNull()

    const wrongScope = fixture({ accounting: closedWaitAccountingRows() })
    await expect(wrongScope.readAccounting({ userId: payload.userId, sessionId: payload.sessionId,
      fillTurnId: payload.fillTurnId, rootTaskId: "another-root" })).resolves.toBeNull()

    const invalidCounter = closedWaitAccountingRows()
    invalidCounter.steps[0]!.inputTokens = -1
    await expect(fixture({ accounting: invalidCounter }).readAccounting()).resolves.toBeNull()

    const exhaustedOrdinal = closedWaitAccountingRows()
    exhaustedOrdinal.maxOrdinal = 2_147_483_647
    await expect(fixture({ accounting: exhaustedOrdinal }).readAccounting()).resolves.toBeNull()
  })

  it("fails closed when the archived Wait tool count conflicts with its model receipt", async () => {
    const accounting = closedWaitAccountingRows()
    const completion = accounting.events.find(event => event.type === "step.completed")
    const body = completion?.payload as Record<string, unknown> | undefined
    if (!body) throw new Error("missing test completion payload")
    body.toolCallCount = 3

    await expect(fixture({ accounting }).readAccounting()).rejects.toThrow("archived_wait_accounting_invalid")
  })
})

describe("parked settled Fill claim", () => {
  it("reports only the actual Wait, accounting and dependency results without affecting the claim", async () => {
    const rootResult = { ...waitingResult, status: "waiting_for_dependency", waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a" }
    const report = vi.fn(() => { throw new Error("private observation failure") })
    const success = fixture({ rootStatus: "waiting", rootResult, dependency: { stepCount: 2, toolCallCount: 1 } })
    expect(await success.claim(report)).toMatchObject({ lease: { turnId: "fill" } })
    expect(report.mock.calls).toEqual([["approval_wait", "entered"], ["approval_wait", "advanced"],
      ["accounting", "entered"], ["accounting", "advanced"], ["dependency", "entered"], ["dependency", "advanced"],
      ["claim", "entered"], ["claim", "advanced"]])
    const denied = fixture({ rootStatus: "waiting", rootResult: { ...rootResult, stepCount: 3 },
      dependency: { stepCount: 3, toolCallCount: 1 } })
    report.mockClear()
    expect(await denied.claim(report)).toBeNull()
    expect(report.mock.calls.at(-1)).toEqual(["dependency", "unavailable"])
    const waitMissing = fixture({ wait: null })
    report.mockClear()
    expect(await waitMissing.claim(report)).toBeNull()
    expect(report.mock.calls.at(-1)).toEqual(["approval_wait", "unavailable"])
  })
  it("locks exact Session then Turn then Root, and derives an unpublished lease from the approved Wait and exact accounting", async () => {
    const test = fixture(), picked = await test.claim()
    expect(picked?.lease).toMatchObject({ userId: "owner", turnId: "fill", sessionId: "session", leaseVersion: 5,
      leaseStartedAt: decidedAt, leaseExpiresAt: new Date(decidedAt.getTime() + 30_000) })
    expect(picked?.accounting).toMatchObject({ nextOrdinal: 4, stepCount: 2, toolCallCount: 1,
      inputThroughSequence: 9007199254740993n, usage: { inputTokens: 10, outputTokens: 7, estimatedCostUsd: 0.003 } })
    const calls = test.query.mock.calls
    expect(calls.slice(0, 3).map(([sql]) => sql.match(/FROM "[^"]+"/)?.[0])).toEqual(['FROM "agent_sessions"', 'FROM "agent_turns"', 'FROM "sub_agent_tasks"'])
    expect(calls.slice(0, 3).every(([sql]) => sql.includes("FOR UPDATE"))).toBe(true)
    expect(calls[3]?.[0]).toContain("'turn.resumed'")
    expect(calls[3]?.[0]).toContain("'agent.turn.wakeup','agent.turn.dispatch'")
    expect(calls[3]?.[0]).toContain('pending."consumedByStepId" IS NULL')
    expect(calls.at(-1)?.[0]).toContain('turn."leaseStartedAt" IS NULL')
  })

  it("admits the current hash authenticated by a canonical rotation while retaining the original issuance", async () => {
    const currentHash = "b".repeat(64), initialHash = "a".repeat(64)
    const test = fixture({ currentHash, initialHash, rotationHash: currentHash })
    expect(await test.claim()).toMatchObject({ lease: { turnId: "fill" } })
    const read = test.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_approvals"'))?.[0] ?? ""
    expect(read).toContain("approval.receipt_rotated")
    expect(read.includes("issued.\"payload\"->>'scopeHash'=$9")).toBe(false)
  })

  it("does not claim when the current receipt is not the latest authenticated rotation", async () => {
    const test = fixture({ currentHash: "b".repeat(64), initialHash: "a".repeat(64), rotationHash: "c".repeat(64) })
    expect(await test.claim()).toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
  })

  it("does not lease a dependency Root from its result and the exact approval alone", async () => {
    const test = fixture({ rootStatus: "waiting", rootResult: { ...waitingResult,
      status: "waiting_for_dependency", waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a" } })
    await expect(test.claim()).resolves.toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
  })

  it("leases the original dependency-parked Root only once its exact consumed Wait matches recovered accounting", async () => {
    const rootResult = { ...waitingResult, status: "waiting_for_dependency", waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a" }
    const test = fixture({ rootStatus: "waiting", rootResult, dependency: { stepCount: 2, toolCallCount: 1 } })
    await expect(test.claim()).resolves.toMatchObject({ lease: { turnId: "fill" }, accounting: { stepCount: 2, toolCallCount: 1 } })
    expect(test.query.mock.calls.at(-1)?.[0]).toContain('UPDATE "agent_turns" AS turn')
    const changed = fixture({ rootStatus: "waiting", rootResult: { ...rootResult, stepCount: 3 },
      dependency: { stepCount: 3, toolCallCount: 1 } })
    await expect(changed.claim()).resolves.toBeNull()
    expect(changed.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
  })

  it.each(["missing rotation", "cross-approval rotation", "post-decision rotation", "unredacted rotation payload"] as const)(
    "does not claim on %s lineage", async fault => {
      const currentHash = "b".repeat(64), initialHash = "a".repeat(64)
      const wait = lineageWait(currentHash, initialHash, currentHash)
      const rotationRow = wait.lineageRotation
      if (fault === "missing rotation") wait.lineageRotation = null
      else if (rotationRow && fault === "cross-approval rotation") wait.lineageRotation = { ...rotationRow, correlationId: "other-approval" }
      else if (rotationRow && fault === "post-decision rotation") wait.lineageRotation = { ...rotationRow, sequence: "4" }
      else if (rotationRow && fault === "unredacted rotation payload") wait.lineageRotation = { ...rotationRow,
        payload: { approvalId: payload.approvalId, scopeHash: currentHash, revision: 3 } }
      const test = fixture({ currentHash, initialHash, wait })
      expect(await test.claim()).toBeNull()
      expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    })

  it.each([
    { noSession: true },
    { noRoot: true },
    { turn: { status: "in_progress" } },
    { turn: { status: "queued" } },
    { turn: { revision: 6 } },
    { wait: null },
    { wait: { ...resolved, resolution: { ...resolved.resolution, status: "rejected" } } },
    { wait: { ...resolved, content: { ...resolved.content, scopeHash: "b".repeat(64) } } },
    { rootResult: { ...waitingResult, toolCallCount: 2 } },
    { rootResult: { ...waitingResult, finalItemId: "other-final" } },
  ])("rejects unavailable ownership, changed Wait or incompatible pending result before the provisional write", async options => {
    const test = fixture(options)
    expect(await test.claim()).toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
  })

  it("treats a known failed CAS as unavailable and an unknown lease write as an error", async () => {
    await expect(fixture({ leaseCount: 0 }).claim()).resolves.toBeNull()
    await expect(fixture({ leaseCount: null }).claim()).rejects.toThrow("settled_fill_resume_lease_unconfirmed")
  })
})

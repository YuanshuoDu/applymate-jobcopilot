import { beforeEach, describe, expect, it, vi } from "vitest"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { readRootContinuationLedger, rootBudgetAllTerminalEvaluationStepId } from "./turn-engine-root-continuation-ledger.js"

const waitState = vi.hoisted(() => ({ validate: true, bound: true, lockedWait: null as Record<string, unknown> | null,
  lockScopes: [] as Array<Record<string, unknown>>, calls: [] as string[] }))
const terminalResults = { schemaVersion: "agent-harness.v2.root-terminal-results.v1", graphRevision: 1,
  nodes: [{ slot: 0, key: "child-1", status: "completed" }] }
vi.mock("./turn-engine-root-terminal-result-projection.js", () => ({
  readRootAllTerminalResultProjection: vi.fn(async () => terminalResults),
}))
vi.mock("../subagents/root-budget-wait-db.js", () => ({
  lockRootBudgetWaitScope: async (_client: unknown, scope: Record<string, unknown>) => {
    waitState.calls.push("scope")
    waitState.lockScopes.push(scope)
    return { wait: waitState.lockedWait }
  },
  rootBudgetWaitText: (value: unknown) => typeof value === "string" && value.length > 0 && value.trim() === value && value.length <= 256,
  validateRootBudgetWaitAnchor: async () => { waitState.calls.push("anchor"); return waitState.validate },
  hasExactRootBudgetWaitBinding: async () => { waitState.calls.push("binding"); return waitState.bound },
  outcomeFromRootBudgetWaitRow: () => ({}),
}))

const owner = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const anchor = { kind: "task_graph" as const, receiptEventId: "plan-event", stepId: "root-step-1", stepOrdinal: 0, revision: 1 }
const baseWait = () => ({ id: "wait-1", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId,
  rootTaskId: owner.rootTaskId, stepId: "root-step-2", idempotencyKey: "wait-1", protocolVersion: 1,
  anchorKind: anchor.kind, anchorReceiptEventId: anchor.receiptEventId, anchorStepId: anchor.stepId,
  anchorStepOrdinal: anchor.stepOrdinal, anchorRevision: anchor.revision, targetTaskIds: ["child-1"],
  status: "waiting", consumedAt: null, result: null, waitStepId: "root-step-2", waitStepTaskId: owner.rootTaskId,
  waitStepAttempt: 1, waitStepOrdinal: 1, waitStepStatus: "waiting_for_dependency" })

function client(options: { wait?: Record<string, unknown>; candidate?: Record<string, unknown>; binding?: boolean; evaluation?: Record<string, unknown> } = {}) {
  waitState.lockedWait = options.wait ?? null
  waitState.lockScopes = []
  waitState.calls = []
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql.includes('FROM "agent_root_budget_waits" AS wait')) return { rows: options.wait ? [options.wait] : [] }
    if (sql.includes('FROM "agent_root_budget_wait_bindings"')) return { rows: options.binding ? [{ waitId: "wait-1" }] : [] }
    if (sql.includes('FROM "agent_steps"') && String(values?.[0]) === String(options.wait?.stepId)) {
      const stepStatus = options.wait?.status === "waiting" ? "waiting_for_dependency"
        : options.wait?.status === "interrupted" || options.wait?.status === "closed" ? "interrupted" : "completed"
      return { rows: [{ id: options.wait?.stepId, taskId: owner.rootTaskId, attempt: 1, ordinal: 1, status: stepStatus }] }
    }
    if (sql.includes('FROM "agent_steps"') && String(values?.[0]).startsWith("root-budget-wake:")) return { rows: options.candidate ? [options.candidate] : [] }
    if (sql.includes('FROM "agent_steps"') && String(values?.[0]).startsWith("root-budget-evaluate:")) return { rows: options.evaluation ? [options.evaluation] : [] }
    if (sql.includes('FROM "agent_events"') && String(values?.[3]).includes("root-budget-evaluate:")) {
      const stepId = String(values?.[3]).split(":event:step-started:")[1]
      return { rows: [{ id: "step-started", taskId: owner.rootTaskId, type: "step.started", actor: "orchestrator",
        correlationId: stepId, causationId: null, idempotencyKey: values?.[3], payload: { stepId, ordinal: 4, taskId: owner.rootTaskId } }] }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  })
  return { query }
}
const ledgerInput = (activeTaskRows: number, totalTaskRows = 1) => ({ owner, anchor, activeTaskRows, totalTaskRows })

describe("durable Root continuation reservation ledger", () => {
  beforeEach(() => { waitState.validate = true; waitState.bound = true })

  it("keeps both slots reserved until a durable Wait Step exists, regardless of earlier Root Steps", async () => {
    await expect(readRootContinuationLedger(client() as never, ledgerInput(1))).resolves.toEqual({ remaining: 2, phase: "wait_and_wake" })
  })

  it("keeps the wake slot after the durable Wait Step and before a terminal result", async () => {
    await expect(readRootContinuationLedger(client({ wait: baseWait() }) as never, ledgerInput(1)))
      .resolves.toEqual({ remaining: 1, phase: "wait_pending", waitId: "wait-1" })
    const ready = { ...baseWait(), status: "ready", result: { status: "ready" } }
    await expect(readRootContinuationLedger(client({ wait: ready }) as never, ledgerInput(0)))
      .resolves.toEqual({ remaining: 1, phase: "wake_pending", waitId: "wait-1" })
  })

  it("does not double-reserve the persisted wake candidate, including before binding", async () => {
    const candidateId = rootBudgetWaitCandidateStepId("wait-1")!
    const candidate = { id: candidateId, taskId: owner.rootTaskId, attempt: 1, ordinal: 2, status: "queued" }
    const ready = { ...baseWait(), status: "ready", result: { status: "ready" } }
    await expect(readRootContinuationLedger(client({ wait: ready, candidate }) as never, ledgerInput(1)))
      .resolves.toEqual({ remaining: 0, phase: "wake_candidate", waitId: "wait-1", stepId: candidateId })
    const boundWait = { ...ready, consumedAt: new Date() }
    waitState.bound = true
    const boundClient = client({ wait: boundWait, candidate: { ...candidate, status: "streaming" }, binding: true })
    await expect(readRootContinuationLedger(boundClient as never, ledgerInput(0)))
      .resolves.toMatchObject({ remaining: 0, phase: "wake_candidate", waitId: "wait-1", stepId: candidateId })
    expect(waitState.lockScopes).toEqual([{ userId: owner.userId, sessionId: owner.sessionId, waitId: "wait-1" }])
    expect(waitState.calls.indexOf("scope")).toBeLessThan(waitState.calls.indexOf("anchor"))
    expect(waitState.calls.indexOf("anchor")).toBeLessThan(waitState.calls.indexOf("binding"))
  })

  it("fails closed when the locked Wait belongs to another Turn", async () => {
    const wait = { ...baseWait(), status: "ready", result: { status: "ready" } }
    const ledgerClient = client({ wait })
    waitState.lockedWait = { ...wait, turnId: "foreign-turn" }
    await expect(readRootContinuationLedger(ledgerClient as never, ledgerInput(0)))
      .rejects.toThrow("root_step_budget_history_invalid")
    expect(waitState.calls).toEqual(["scope"])
  })

  it("reserves one evaluation slot for a non-empty fully terminal child family", async () => {
    await expect(readRootContinuationLedger(client() as never, ledgerInput(0))).resolves.toMatchObject({
      remaining: 1, phase: "all_terminal_evaluation",
      stepId: rootBudgetAllTerminalEvaluationStepId(owner.rootTaskId, anchor.receiptEventId),
    })
    await expect(readRootContinuationLedger(client() as never, ledgerInput(0, 0))).rejects.toThrow("root_step_budget_history_invalid")
  })

  it("recognizes an already-started terminal evaluation without reserving it twice", async () => {
    const stepId = rootBudgetAllTerminalEvaluationStepId(owner.rootTaskId, anchor.receiptEventId)
    const evaluation = { id: stepId, taskId: owner.rootTaskId, attempt: 1, ordinal: 4, status: "streaming" }
    await expect(readRootContinuationLedger(client({ evaluation }) as never, ledgerInput(0))).resolves.toMatchObject({
      remaining: 0, phase: "all_terminal_consumed", stepId, terminalResults,
    })
  })

  it.each([
    { name: "wait anchor drift", options: { wait: { ...baseWait(), anchorRevision: 2 } } },
    { name: "candidate lineage drift", options: { wait: baseWait(), candidate: { id: rootBudgetWaitCandidateStepId("wait-1"), taskId: "foreign-root", attempt: 1, ordinal: 2, status: "queued" } } },
    { name: "binding without consumed fence", options: { wait: baseWait(), candidate: { id: rootBudgetWaitCandidateStepId("wait-1"), taskId: owner.rootTaskId, attempt: 1, ordinal: 2, status: "queued" }, binding: true } },
  ])("fails closed on $name", async ({ options }) => {
    await expect(readRootContinuationLedger(client(options) as never, ledgerInput(1))).rejects.toThrow("root_step_budget_history_invalid")
  })
})

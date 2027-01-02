import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { lockRootBudgetWakeStep } from "./root-budget-wake-step-fence.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { rootBudgetWaitContextInputFromOutcome } from "../subagents/root-budget-wait-model-request.js"

const waitId = "wait-a"
const candidateId = rootBudgetWaitCandidateStepId(waitId)!
const outcome = { protocol: "agent.root-budget-wait.v1", waitId, status: "timed_out", errorCode: null,
  deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"], matchedTaskIds: [],
  tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
    pendingDescendantCount: 0, resultSummary: null, failureReason: null }] }
const proof = rootBudgetWaitContextInputFromOutcome(outcome)!

function fixture(options: { streaming?: boolean; rootAttemptCount?: number; row?: Record<string, unknown> } = {}) {
  const row: Record<string, unknown> = {
    id: waitId, userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", stepId: "wait-step",
    protocolVersion: 1, status: "timed_out", errorCode: null, deadlineAt: new Date(outcome.deadlineAt),
    targetTaskIds: outcome.targetTaskIds, matchedTaskIds: outcome.matchedTaskIds, result: outcome,
    resolvedAt: new Date("2026-09-01T17:00:02.000Z"), suspendedAt: new Date("2026-09-01T16:59:59.000Z"), consumedAt: null,
    waitStepRowId: "wait-step", waitStepTaskId: "root-a", waitStepAttempt: 1, waitStepOrdinal: 2, waitStepStatus: "waiting_for_dependency",
    candidateId, candidateTaskId: "root-a", candidateAttempt: 1, candidateOrdinal: 4, candidateStatus: "queued",
    ...options.row,
  }
  const query = vi.fn(async (sql: string, _values: readonly unknown[] = []) => sql.includes("status" ) && sql.includes("streaming")
    ? { rows: options.streaming ? [{ id: candidateId }] : [] }
    : { rows: [row] })
  const client = { query } as unknown as pg.PoolClient
  const input = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a",
    rootAttemptCount: options.rootAttemptCount ?? 1, stepId: candidateId, rootBudgetWait: proof }
  return { client, input, query }
}

describe("Root Task History Root Wait wake Step fence", () => {
  it("keeps the normal streaming Step path and locks the exact Step", async () => {
    const f = fixture({ streaming: true, rootAttemptCount: 2 })
    await expect(lockRootBudgetWakeStep(f.client, f.input)).resolves.toBe("streaming")
    expect(f.query).toHaveBeenCalledOnce()
    const [sql, values] = f.query.mock.calls[0]!
    expect(sql).toContain('"attempt"=1')
    expect(sql).toContain("status" )
    expect(values).toEqual([candidateId, "session-a", "turn-a", "root-a"])
  })

  it("admits only the exact queued, unbound candidate with a matching durable Wait outcome", async () => {
    const f = fixture()
    await expect(lockRootBudgetWakeStep(f.client, f.input)).resolves.toBe("queued_root_wake")
    expect(f.query).toHaveBeenCalledTimes(2)
    const [sql, values] = f.query.mock.calls[1]!
    expect(sql).toContain('FOR UPDATE OF wait, wait_step, candidate')
    expect(sql).toContain('wait."consumedAt" IS NULL')
    expect(sql).toContain('candidate."status"=\'queued\'')
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM "agent_root_budget_wait_bindings"')
    expect(values).toEqual([waitId, "user-a", "session-a", "turn-a", "root-a", candidateId])
  })

  it.each([
    ["digest drift", { rootBudgetWait: { ...proof, outcomeDigest: "0".repeat(64) } }],
    ["different deterministic candidate", { stepId: "foreign-step" }],
    ["foreign owner row", { row: { userId: "user-b" } }],
    ["foreign Root row", { row: { rootTaskId: "root-b" } }],
    ["changed candidate status", { row: { candidateStatus: "streaming" } }],
    ["changed wait Step status", { row: { waitStepStatus: "completed" } }],
    ["consumed Wait", { row: { consumedAt: new Date() } }],
    ["unsupported Wait protocol", { row: { protocolVersion: 2 } }],
  ] as const)("rejects %s without relaxing the Step fence", async (_label, change) => {
    const f = fixture({ row: "row" in change ? change.row : undefined })
    const input = "rootBudgetWait" in change || "stepId" in change ? { ...f.input, ...change } : f.input
    await expect(lockRootBudgetWakeStep(f.client, input)).rejects.toMatchObject({ code: "lease_lost" })
  })
})

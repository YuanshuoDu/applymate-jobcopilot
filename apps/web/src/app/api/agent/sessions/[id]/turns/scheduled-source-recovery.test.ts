import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(), execution: vi.fn(), turn: vi.fn(), turnQuery: vi.fn(), root: vi.fn(), newest: vi.fn(), active: vi.fn(),
}))

vi.mock("@/lib/db", () => ({ db: { $transaction: mocks.transaction } }))

import { readScheduledSourceRecoveryReason } from "./scheduled-source-recovery"

const owner = {
  userId: "user_1", sessionId: "session_1", turnId: "turn_1", rootTaskId: "root_1", rootAttemptCount: 2,
  executionId: "execution_1", executionAttemptCount: 4,
}
const reason = "scheduled_pipeline_source_changed"

function fixture(overrides: {
  execution?: Record<string, unknown> | null; owner?: Record<string, unknown>; markerExtra?: Record<string, unknown>;
  turn?: Record<string, unknown> | null; root?: Record<string, unknown> | null; newestId?: string | null; activeId?: string | null;
} = {}) {
  const markerOwner = { ...owner, ...overrides.owner }
  const execution = overrides.execution === null ? null : {
    id: owner.executionId, status: "failed", error: reason, attemptCount: owner.executionAttemptCount,
    state: { scheduledTaskGraphSourceChangeTerminal: {
      schemaVersion: "agent-harness.v2.scheduled-pipeline-source-change-terminal.v1", owner: markerOwner, ...overrides.markerExtra,
    } },
    ...overrides.execution,
  }
  const turn = overrides.turn === null ? null : {
    id: owner.turnId, source: "automation", status: "waiting_for_dependency", executionMode: "canonical_task_graph",
    rootTaskId: owner.rootTaskId, input: { automationRunMode: "scheduled" }, ...overrides.turn,
  }
  const root = overrides.root === null ? null : { id: owner.rootTaskId, attemptCount: owner.rootAttemptCount, ...overrides.root }
  mocks.execution.mockResolvedValue(execution)
  mocks.turn.mockResolvedValue(turn)
  mocks.root.mockResolvedValue(root)
  mocks.newest.mockResolvedValue(overrides.newestId === null ? null : { id: overrides.newestId ?? owner.turnId })
  mocks.active.mockResolvedValue(overrides.activeId === null ? null : { id: overrides.activeId ?? owner.turnId })
  mocks.turnQuery.mockImplementation((args: { where: Record<string, unknown> }) =>
    "status" in args.where ? mocks.active() : "orderBy" in args ? mocks.newest() : mocks.turn())
  mocks.transaction.mockImplementation((callback: (tx: unknown) => unknown) => callback({
    agentExecution: { findFirst: mocks.execution }, agentTurn: { findFirst: mocks.turnQuery },
    subAgentTask: { findFirst: mocks.root },
  }))
}

describe("readScheduledSourceRecoveryReason", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset()
    fixture()
  })

  it("returns only the fixed reason for the exact latest waiting scheduled turn", async () => {
    await expect(readScheduledSourceRecoveryReason({ userId: owner.userId, sessionId: owner.sessionId, activeTurnId: owner.turnId }))
      .resolves.toBe(reason)
    expect(mocks.execution).toHaveBeenCalledWith({
      where: { userId: owner.userId, sessionId: owner.sessionId },
      select: { id: true, status: true, error: true, state: true, attemptCount: true },
    })
    expect(mocks.turnQuery).toHaveBeenCalledWith({
      where: { id: owner.turnId, userId: owner.userId, sessionId: owner.sessionId },
      select: { id: true, source: true, status: true, executionMode: true, rootTaskId: true, input: true },
    })
    expect(mocks.root).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: owner.rootTaskId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
        parentTaskId: null, role: "orchestrator", taskType: "root" },
    }))
    expect(mocks.transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: "RepeatableRead" })
  })

  it("keeps the fixed reason available for a stopped exact latest turn", async () => {
    fixture({ turn: { status: "interrupted" }, activeId: null })
    await expect(readScheduledSourceRecoveryReason({ userId: owner.userId, sessionId: owner.sessionId, activeTurnId: null }))
      .resolves.toBe(reason)
  })

  it.each([
    ["foreign owner", { owner: { userId: "user_2" } }],
    ["foreign session", { owner: { sessionId: "session_2" } }],
    ["old execution attempt", { owner: { executionAttemptCount: 3 } }],
    ["old Root attempt", { owner: { rootAttemptCount: 1 } }],
    ["different execution identity", { execution: { id: "execution_2" } }],
    ["different Turn identity", { turn: { id: "turn_2" } }],
    ["different Root identity", { turn: { rootTaskId: "root_2" } }],
    ["different Root row", { root: { id: "root_2" } }],
    ["superseded Turn", { newestId: "turn_2" }],
    ["different active Turn", { activeId: "turn_2" }],
    ["non-scheduled source", { turn: { source: "user" } }],
    ["noncanonical execution", { turn: { executionMode: "legacy" } }],
    ["unsupported Turn state", { turn: { status: "completed" } }],
    ["manual run", { turn: { input: { automationRunMode: "manual" } } }],
    ["Root attempt mismatch", { root: { attemptCount: 3 } }],
    ["execution state mismatch", { execution: { error: "private_error" } }],
    ["extra marker key", { markerExtra: { privateValue: true } }],
  ] as const)("hides %s", async (_label, overrides) => {
    fixture(overrides)
    await expect(readScheduledSourceRecoveryReason({ userId: owner.userId, sessionId: owner.sessionId, activeTurnId: owner.turnId }))
      .resolves.toBeNull()
  })

  it("hides the reason when the authenticated route snapshot has another active Turn", async () => {
    await expect(readScheduledSourceRecoveryReason({ userId: owner.userId, sessionId: owner.sessionId, activeTurnId: null }))
      .resolves.toBeNull()
  })

  it("requires a waiting Turn to remain the exact active Turn", async () => {
    fixture({ activeId: null })
    await expect(readScheduledSourceRecoveryReason({ userId: owner.userId, sessionId: owner.sessionId, activeTurnId: null }))
      .resolves.toBeNull()
  })

  it("hides an interrupted notice while any other Turn is active", async () => {
    fixture({ turn: { status: "interrupted" }, activeId: "turn_2" })
    await expect(readScheduledSourceRecoveryReason({ userId: owner.userId, sessionId: owner.sessionId, activeTurnId: "turn_2" }))
      .resolves.toBeNull()
  })

  it("fails closed when any optional recovery read fails", async () => {
    mocks.root.mockRejectedValue(new Error("private query detail"))
    await expect(readScheduledSourceRecoveryReason({ userId: owner.userId, sessionId: owner.sessionId, activeTurnId: owner.turnId }))
      .resolves.toBeNull()
  })
})

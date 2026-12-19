import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import { assertRootTaskHistoryChronologyTransaction } from "../context/root-task-history-chronology-witness.js"
import { readRootTaskHistoryOwnerBuildStartAnchor } from "../../queue/root-task-history-owner-build-start-anchor.js"
import { persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent } from "../../queue/root-task-history-eligible-owner-build-intent.js"
import {
  prepareExplicitObjectiveTerminalBuildRefresh, stageExplicitObjectiveTerminalBuildRefresh,
} from "./explicit-objective-terminal-build-refresh.js"

vi.mock("../context/root-task-history-chronology-witness.js", () => ({ assertRootTaskHistoryChronologyTransaction: vi.fn() }))
vi.mock("../../queue/root-task-history-owner-build-start-anchor.js", () => ({ readRootTaskHistoryOwnerBuildStartAnchor: vi.fn() }))
vi.mock("../../queue/root-task-history-eligible-owner-build-intent.js", () => ({
  persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent: vi.fn(),
}))

const owner = Object.freeze({ userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" })
const lock = { userId: owner.userId, xid8: "42" } as RootTaskHistoryChronologyLock
const anchor = Object.freeze({ userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId })
const event = { id: "start-event", sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
  type: "turn.started", actor: "orchestrator", itemId: null, correlationId: owner.turnId,
  idempotencyKey: `turn:${owner.turnId}:event:turn-started`, payload: { taskId: owner.rootTaskId, rootTaskId: owner.rootTaskId } }
const assertChronology = vi.mocked(assertRootTaskHistoryChronologyTransaction)
const readAnchor = vi.mocked(readRootTaskHistoryOwnerBuildStartAnchor)
const persistIntent = vi.mocked(persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent)
const invalidated = { status: "invalidated", reason: "coverage_unavailable", generation: "12" } as const

function client(options: { consent?: boolean; epoch?: number; generation?: string; start?: unknown } = {}) {
  const trace: string[] = []
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('FROM "User"')) {
      trace.push("consent")
      return options.consent === false ? { rowCount: 1, rows: [{ id: owner.userId, agentTaskHistoryMemoryEnabled: false, agentTaskHistoryMemoryConsentVersion: options.epoch ?? 7 }] }
        : { rowCount: 1, rows: [{ id: owner.userId, agentTaskHistoryMemoryEnabled: true, agentTaskHistoryMemoryConsentVersion: options.epoch ?? 7 }] }
    }
    if (sql.includes("current_setting('app.user_id'")) {
      trace.push("tenant")
      return { rowCount: 1, rows: [{ userId: owner.userId, isolation: "read committed" }] }
    }
    if (sql.includes("agent_root_history_eligible_source_generations")) {
      trace.push("generation")
      return { rowCount: 1, rows: [{ userId: owner.userId, semanticsVersion: 3, generation: options.generation ?? "12", consentVersion: 7 }] }
    }
    if (sql.includes("FROM \"agent_events\"")) {
      trace.push("start-event")
      return options.start === null ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [options.start ?? event] }
    }
    if (sql.includes("pg_advisory_xact_lock")) { trace.push("consent-lock"); return { rowCount: 1, rows: [{}] } }
    throw new Error("unexpected_refresh_query")
  })
  return { client: { query } as unknown as pg.PoolClient, trace, query }
}

beforeEach(() => {
  vi.resetAllMocks()
  readAnchor.mockResolvedValue(anchor as never)
  persistIntent.mockResolvedValue({ status: "exact", sessionId: owner.sessionId, jobId: "v3-advance" } as never)
})

describe("explicit Objective terminal build refresh", () => {
  it("locks consent before generation and stages an exact advance for the actual new generation", async () => {
    const db = client()
    const prepared = await prepareExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock)
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock, prepared, invalidated)).resolves.toBe(true)
    expect(db.trace.indexOf("consent-lock")).toBeLessThan(db.trace.indexOf("generation"))
    expect(db.trace.indexOf("generation")).toBeLessThan(db.trace.indexOf("start-event"))
    expect(assertChronology).toHaveBeenCalled()
    expect(readAnchor).toHaveBeenCalledWith(db.client, { userId: owner.userId }, {
      sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, nativeStartEventId: event.id,
    }, lock, "explicit-objective-v3")
    expect(persistIntent).toHaveBeenCalledWith(db.client, { userId: owner.userId }, owner.sessionId,
      { kind: "advance", expectedConsentVersion: 7, expectedSourceGeneration: "12" }, anchor)
  })

  it.each([
    { status: "maintained", projection: "exact" },
    { status: "invalidated", reason: "source_incompatible", generation: "12" },
    { status: "invalidated", reason: "candidate_integrity_conflict", generation: "12" },
  ] as const)("does not refresh for $status / $reason", async result => {
    const db = client(), prepared = await prepareExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock)
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock, prepared, result)).resolves.toBe(false)
    expect(db.trace).not.toContain("generation")
    expect(persistIntent).not.toHaveBeenCalled()
  })

  it("keeps reader-only and disabled-consent paths from obtaining refresh authority", async () => {
    const db = client({ consent: false })
    const prepared = await prepareExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock)
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock, prepared, invalidated)).resolves.toBe(false)
    expect(db.trace).not.toContain("generation")
    expect(persistIntent).not.toHaveBeenCalled()
  })

  it("does not stage when the terminal has no native start event", async () => {
    const db = client({ start: null }), prepared = await prepareExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock)
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock, prepared, invalidated)).resolves.toBe(false)
    expect(readAnchor).not.toHaveBeenCalled()
    expect(persistIntent).not.toHaveBeenCalled()
  })

  it("rejects a refresh receipt on a different client, owner or chronology transaction", async () => {
    const db = client(), prepared = await prepareExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock)
    const otherOwner = { ...owner, turnId: "turn-2" }
    const otherLock = { ...lock, xid8: "43" } as RootTaskHistoryChronologyLock
    await expect(stageExplicitObjectiveTerminalBuildRefresh(client().client, owner, lock, prepared, invalidated))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, otherOwner, lock, prepared, invalidated))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, owner, otherLock, prepared, invalidated))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(persistIntent).not.toHaveBeenCalled()
  })

  it("rejects an exact start key whose stored event belongs to another Turn", async () => {
    const db = client({ start: { ...event, turnId: "turn-2" } })
    const prepared = await prepareExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock)
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock, prepared, invalidated))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(readAnchor).not.toHaveBeenCalled()
    expect(persistIntent).not.toHaveBeenCalled()
  })

  it.each([
    { name: "wrong actual generation", generation: "13", epoch: 7 },
    { name: "rotated consent epoch", generation: "12", epoch: 8 },
  ])("fails closed for $name", async ({ generation, epoch }) => {
    const db = client(), prepared = await prepareExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock)
    db.query.mockImplementation(async (sql: string) => sql.includes("FROM \"User\"")
      ? { rowCount: 1, rows: [{ id: owner.userId, agentTaskHistoryMemoryEnabled: true, agentTaskHistoryMemoryConsentVersion: epoch }] }
      : sql.includes("agent_root_history_eligible_source_generations")
        ? { rowCount: 1, rows: [{ userId: owner.userId, semanticsVersion: 3, generation, consentVersion: epoch }] }
        : sql.includes("current_setting('app.user_id'") ? { rowCount: 1, rows: [{ userId: owner.userId, isolation: "read committed" }] }
          : sql.includes("FROM \"agent_events\"") ? { rowCount: 1, rows: [event] }
            : sql.includes("pg_advisory_xact_lock") ? { rowCount: 1, rows: [{}] } : { rowCount: 0, rows: [] })
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock, prepared, invalidated)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(persistIntent).not.toHaveBeenCalled()
  })

  it("rolls the parent terminal transaction back when the exact intent write cannot be confirmed", async () => {
    const db = client(), prepared = await prepareExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock)
    persistIntent.mockRejectedValueOnce(new Error("intent_write_unconfirmed"))
    await expect(stageExplicitObjectiveTerminalBuildRefresh(db.client, owner, lock, prepared, invalidated))
      .rejects.toThrow("intent_write_unconfirmed")
  })
})

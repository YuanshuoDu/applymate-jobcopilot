import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { describe, expect, it, vi } from "vitest"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import { revalidateRootTaskHistoryCertifiedReplay } from "./root-task-history-certified-replay.js"
import { rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window-scope.js"
import { readRootTaskHistoryEligibleSource, type RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import { rootTaskHistoryObjectiveDigest, type RootTaskHistoryFence, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN } from "./root-task-history-origin.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"

vi.mock("./root-task-history-eligible-window-source.js", () => ({ readRootTaskHistoryEligibleSource: vi.fn() }))

const owner = "owner", session = "current-session", turn = "current-turn", root = "current-root"
const now = new Date(20), xid8 = "18446744073709551614", sequence = 9007199254740993n
const goal = "Compare matching roles"
const successCriteria = ["Report a result"]
const objective = { goal, successCriteria, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
  verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v2",
    requirements: [{ id: "where", check: { kind: "candidate_location_in", locations: ["Dublin", "Berlin"] } }] } }
const request: RootTaskHistoryFenceInput = {
  lease: { userId: owner, sessionId: session, turnId: turn, ownerId: "worker", leaseVersion: 1,
    leaseStartedAt: new Date(10), leaseExpiresAt: new Date(30) },
  rootTaskId: root, rootAttemptCount: 1, stepId: "current-step", now,
  crossSessionRootTaskHistoryEnabled: true, explicitObjectiveHistoryEnabled: true,
}
const fence: RootTaskHistoryFence = { currentStartSequence: 4n, currentStartWitness: { eventId: "start-witness", xid8: "18446744073709551613" },
  objectiveDigest: rootTaskHistoryObjectiveDigest(objective, { goal, successCriteria })!, currentOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN }
const semanticsVersion = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
const replaySavepoint = "root_task_history_certified_replay_source"
const scopeKey = rootTaskHistoryEligibleScopeKey({ objectiveDigest: fence.objectiveDigest, canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN,
  scheduledCriteria: null, semanticsVersion })
type Row = Record<string, unknown>

function retained(index: number) {
  const turnId = `source-turn-${index}`, rootTaskId = `source-root-${index}`, sessionId = `source-session-${index}`,
    terminalEventId = `terminal-${index}`, witnessEventId = `witness-${index}`, terminalXid8 = String(9007199254740993n - BigInt(index))
  const source: RootTaskHistoryEligibleSourceTuple = { userId: owner, turnId, rootTaskId, sessionId, terminalEventId,
    witnessEventId, xid8: terminalXid8, scopeKey, semanticsVersion }
  const outcome: ValidatedRootTaskHistoryOutcome = Object.freeze({ sourceTurnId: turnId, sourceRootTaskId: rootTaskId,
    terminalSequence: sequence, terminalXid8, terminalWitnessEventId: witnessEventId, sourceSessionDiffers: true,
    taskGraph: { revision: 1, nodes: [] } })
  const projection = {
    userId: owner, sessionId, turnId, rootTaskId, turnStatus: "failed", turnSource: "user", turnExecutionMode: "canonical_task_graph",
    sourceSessionUserId: owner, sourceSessionStatus: "completed", input: objective, goal, successCriteria,
    taskId: rootTaskId, taskRootTaskId: rootTaskId, taskTurnId: turnId, parentTaskId: null, taskRole: "orchestrator", taskType: "root", taskStatus: "failed",
    startTurnId: turnId, startTaskId: rootTaskId, startItemId: null, startSequence: "1", startType: "turn.started",
    startActor: "orchestrator", startCorrelationId: turnId, startIdempotencyKey: `turn:${turnId}:event:turn-started`,
    startPayload: { taskId: rootTaskId, rootTaskId }, startEventCount: "1",
    terminalTurnId: turnId, terminalTaskId: rootTaskId, terminalItemId: null, terminalSequence: sequence.toString(), terminalType: "turn.failed",
    terminalActor: "orchestrator", terminalCorrelationId: turnId, terminalIdempotencyKey: `turn:${turnId}:event:turn-failed:no_progress`,
    terminalPayload: { taskId: rootTaskId, turnId, errorCode: "no_progress", finalItemId: null }, terminalEventCount: "1",
    terminalEventId, terminalWitnessEventId: witnessEventId, terminalWitnessXid8: terminalXid8, terminalWitnessCount: "1",
    candidatePresent: true, boundTerminalEventId: terminalEventId, boundWitnessEventId: witnessEventId,
    boundXid8: terminalXid8, boundWitnessCount: "1",
  }
  return { source, outcome, projection }
}
type Retained = ReturnType<typeof retained>

async function fixture(sources: Retained[]) {
  const state = { locator: [] as string[], deleted: new Set<string>(), queryFailure: new Set<string>(), missingScope: new Set<string>(),
    lockTimeoutSource: new Set<string>(), lockTimeout: "23ms", badRollback: false, badSourceLockRollback: false,
    badRelease: false, badTimeoutRestore: false, sourceSetupFailure: null as Error | null,
    queryFailureError: new Error("fixture SQL failure"), transactionXid8: xid8 }
  const savepointTimeouts = new Map<string, string>()
  let aborted = false
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    const reply = (rows: Row[], command = "SELECT") => ({ rows, rowCount: rows.length, command })
    if (sql.startsWith("ROLLBACK TO SAVEPOINT")) {
      const sourceLock = sql === "ROLLBACK TO SAVEPOINT root_task_history_certified_source_lock"
      if (state.badRollback || (sourceLock && state.badSourceLockRollback)) return reply([], "SELECT")
      const savepoint = sql.slice("ROLLBACK TO SAVEPOINT ".length)
      aborted = false
      state.lockTimeout = savepointTimeouts.get(savepoint) ?? state.lockTimeout
      return reply([], "ROLLBACK")
    }
    if (aborted) throw new Error("transaction aborted")
    if (sql.startsWith("SAVEPOINT ")) {
      savepointTimeouts.set(sql.slice("SAVEPOINT ".length), state.lockTimeout)
      return reply([], "SAVEPOINT")
    }
    if (sql.startsWith("RELEASE SAVEPOINT ")) {
      const savepoint = sql.slice("RELEASE SAVEPOINT ".length)
      if (savepoint === "root_task_history_certified_source_lock" && state.badRelease) return reply([], "SELECT")
      savepointTimeouts.delete(savepoint)
      return reply([], "RELEASE")
    }
    if (sql.includes("current_setting('lock_timeout')")) return reply([{ lockTimeout: state.lockTimeout }])
    if (sql.includes("set_config('lock_timeout'")) {
      const requested = String(args[0])
      if (state.sourceSetupFailure && requested === "1ms") {
        aborted = true
        throw state.sourceSetupFailure
      }
      if (state.badTimeoutRestore && requested === "23ms") return reply([{ lockTimeout: "0" }])
      state.lockTimeout = requested
      return reply([{ lockTimeout: state.lockTimeout }])
    }
    if (sql === "SELECT ordinary follow-up") return reply([{ usable: true }])
    if (sql.startsWith("SELECT pg_advisory_xact_lock")) return reply([])
    if (sql.startsWith("SELECT pg_current_xact_id()")) return reply([{ xid8: state.transactionXid8 }])
    if (sql.includes('AS "retainedSourceSessionId"')) {
      const match = sources.find(item => item.source.turnId === args[0])
      if (!match) return reply([])
      const source = match.source
      expect(args).toEqual([source.turnId, source.rootTaskId, owner, session, match.outcome.terminalWitnessEventId, match.outcome.terminalXid8])
      state.locator.push(source.turnId)
      if (state.lockTimeoutSource.has(source.turnId)) {
        aborted = true
        throw Object.assign(new Error("fixture lock timeout"), { code: "55P03" })
      }
      return reply(state.deleted.has(source.turnId) ? [] : [
        { retainedSourceSessionId: source.sessionId, retainedTerminalEventId: source.terminalEventId },
      ])
    }
    if (sql.includes('AS "boundTerminalEventId"')) {
      const match = sources.find(item => item.source.terminalEventId === args[5])!
      if (state.queryFailure.has(match.source.turnId)) {
        aborted = true
        throw state.queryFailureError
      }
      return reply([match.projection])
    }
    if (sql.startsWith("WITH owned_terminal AS")) {
      const match = sources.find(item => item.source.turnId === args[2])!, source = match.source
      expect(args.slice(0, 8)).toEqual([source.sessionId, owner, source.turnId, source.rootTaskId,
        source.terminalEventId, source.witnessEventId, source.xid8, sequence.toString()])
      return reply(state.missingScope.has(source.turnId) ? [] : [
        { ...source, expected: null, stepId: null, toolCallId: null, locationSteers: [] },
      ])
    }
    throw new Error("Unexpected certified replay query")
  })
  const client = { query } as unknown as pg.PoolClient
  const lock = await acquireRootTaskHistoryChronologyLock(client, owner)
  vi.mocked(readRootTaskHistoryEligibleSource).mockReset().mockImplementation(async (callClient, scope, callLock, version) => {
    expect(callClient).toBe(client)
    expect(callLock).toBe(lock)
    expect(version).toBe(semanticsVersion)
    const match = sources.find(item => item.source.turnId === scope.turnId)!
    expect(scope).toEqual({ userId: owner, sessionId: match.source.sessionId, turnId: match.source.turnId, rootTaskId: match.source.rootTaskId })
    return { status: "proved", source: match.source }
  })
  return { client, lock, query, state, read: (outcomes = sources.map(item => item.outcome)) =>
    revalidateRootTaskHistoryCertifiedReplay(client, request, fence, lock, outcomes) }
}

describe("certified Objective history replay source proof", () => {
  it("rebinds each retained exact source in order and returns the original matching outcome objects", async () => {
    const first = retained(0), second = retained(1), db = await fixture([first, second])
    const result = await db.read()
    expect(result).toHaveLength(2)
    expect(result[0]).toBe(first.outcome)
    expect(result[1]).toBe(second.outcome)
    const sql = db.query.mock.calls.find(([sql]) => sql.includes('AS "retainedSourceSessionId"'))?.[0]
    expect(sql).toContain('turn."rootTaskId" = $2 AND turn."userId" = $3 AND turn."sessionId" <> $4')
    expect(sql).toContain('session."userId" = $3')
    expect(sql).toContain('turn."terminalWitnessEventId" = $5 AND turn."terminalWitnessXid8" = $6::xid8 LIMIT 2')
    expect(db.state.lockTimeout).toBe("23ms")
    await expect(db.query("SELECT ordinary follow-up")).resolves.toMatchObject({ rows: [{ usable: true }] })
    expect(db.query.mock.calls.every(([sql]) => !/^(?:INSERT|UPDATE|DELETE)|agent_root_history_eligible_candidates/u.test(sql))).toBe(true)
  })

  it.each(["deleted", "witness drift", "XID drift", "scope key drift", "foreign source", "sequence drift", "missing scope", "SQL error"])(
    "discards only the source with %s and keeps searching within the snapshot", async problem => {
      const first = retained(0), second = retained(1), db = await fixture([first, second])
      const id = first.source.turnId
      if (problem === "deleted") db.state.deleted.add(id)
      if (problem === "witness drift") first.source = { ...first.source, witnessEventId: "other-witness" }
      if (problem === "XID drift") first.source = { ...first.source, xid8: "100" }
      if (problem === "scope key drift") first.source = { ...first.source, scopeKey: "mismatched-scope" }
      if (problem === "foreign source") first.source = { ...first.source, userId: "another-owner" }
      if (problem === "sequence drift") first.projection.terminalSequence = (sequence + 1n).toString()
      if (problem === "missing scope") db.state.missingScope.add(id)
      if (problem === "SQL error") db.state.queryFailure.add(id)
      await expect(db.read()).resolves.toEqual([second.outcome])
      expect(db.query.mock.calls.some(([sql]) => sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)
    },
  )

  it("fails the owning transaction if the replay savepoint cannot be recovered", async () => {
    const first = retained(0), second = retained(1), db = await fixture([first, second])
    db.state.deleted.add(first.source.turnId)
    db.state.badRollback = true
    await expect(db.read()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.state.locator).toEqual([first.source.turnId])
  })

  it("returns no unconfirmed source if RELEASE fails after a valid proof", async () => {
    const first = retained(0), db = await fixture([first])
    db.state.badRelease = true
    await expect(db.read()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.state.locator).toEqual([first.source.turnId])
    expect(db.query.mock.calls.some(([sql]) => sql === `ROLLBACK TO SAVEPOINT ${replaySavepoint}`)).toBe(false)
  })

  it("continues after a bounded historical-source lock timeout and preserves later sources", async () => {
    const first = retained(0), second = retained(1), db = await fixture([first, second])
    db.state.lockTimeoutSource.add(first.source.turnId)
    await expect(db.read()).resolves.toEqual([second.outcome])
    expect(db.state.locator).toEqual([first.source.turnId, second.source.turnId])
    expect(db.state.lockTimeout).toBe("23ms")
    expect(db.query.mock.calls.some(([sql, args]) => sql.includes("set_config('lock_timeout'") && args?.[0] === "1ms")).toBe(true)
    expect(db.query.mock.calls.some(([sql, args]) => sql.includes("set_config('lock_timeout'") && args?.[0] === "23ms")).toBe(true)
    expect(db.query.mock.calls.filter(([sql]) => sql.startsWith("ROLLBACK TO SAVEPOINT"))).toHaveLength(2)
    await expect(db.query("SELECT ordinary follow-up")).resolves.toMatchObject({ rows: [{ usable: true }] })
  })

  it.each(["source lock rollback", "source lock release", "lock timeout restoration"])(
    "fails closed when %s cannot be confirmed", async cleanup => {
      const first = retained(0), second = retained(1), db = await fixture([first, second])
      if (cleanup === "source lock rollback") {
        db.state.lockTimeoutSource.add(first.source.turnId)
        db.state.badSourceLockRollback = true
      } else if (cleanup === "source lock release") db.state.badRelease = true
      else db.state.badTimeoutRestore = true

      await expect(db.read()).rejects.toMatchObject({ code: "persistence_conflict" })
      expect(db.state.locator).toEqual([first.source.turnId])
      expect(db.query.mock.calls.some(([sql]) => sql === `ROLLBACK TO SAVEPOINT ${replaySavepoint}`)).toBe(false)
    },
  )

  it("keeps the original timeout and transaction usable after an ordinary source SQL failure", async () => {
    const first = retained(0), second = retained(1), db = await fixture([first, second])
    db.state.queryFailure.add(first.source.turnId)
    await expect(db.read()).resolves.toEqual([second.outcome])
    expect(db.state.lockTimeout).toBe("23ms")
    await expect(db.query("SELECT ordinary follow-up")).resolves.toMatchObject({ rows: [{ usable: true }] })
  })

  it("uses callback error identity rather than cleanup text when preserving per-source fallback", async () => {
    const first = retained(0), second = retained(1), db = await fixture([first, second])
    const callbackError = new TurnEngineError("persistence_conflict", "Certified root history lock cleanup could not be verified.")
    db.state.queryFailure.add(first.source.turnId)
    db.state.queryFailureError = callbackError

    await expect(db.read()).resolves.toEqual([second.outcome])
    expect(db.state.locator).toEqual([first.source.turnId, second.source.turnId])
    expect(db.query.mock.calls.some(([sql]) => sql === `ROLLBACK TO SAVEPOINT ${replaySavepoint}`)).toBe(true)
  })

  it("propagates a native lock-timeout setup error after the inner source savepoint is restored", async () => {
    const first = retained(0), db = await fixture([first]), setupError = new Error("fixture lock timeout setup failure")
    db.state.sourceSetupFailure = setupError

    await expect(db.read()).rejects.toBe(setupError)
    expect(db.state.locator).toEqual([])
    expect(db.state.lockTimeout).toBe("23ms")
    expect(db.query.mock.calls.some(([sql]) => sql === "ROLLBACK TO SAVEPOINT root_task_history_certified_source_lock")).toBe(true)
    expect(db.query.mock.calls.some(([sql]) => sql === `ROLLBACK TO SAVEPOINT ${replaySavepoint}`)).toBe(false)
  })

  it("requires the same branded owner transaction before looking up any retained source", async () => {
    const first = retained(0), db = await fixture([first])
    db.state.transactionXid8 = "1234"
    await expect(db.read()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.state.locator).toEqual([])
  })
})

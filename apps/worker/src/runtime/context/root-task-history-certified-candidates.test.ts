import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { readRootTaskHistoryCertifiedCandidates } from "./root-task-history-certified-candidates.js"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import { rootTaskHistoryEligibleScopeKey, type RootTaskHistoryEligibleCandidate } from "./root-task-history-eligible-window.js"
import type { RootTaskHistoryEligibleSourceResult, RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import { rootTaskHistoryObjectiveDigest, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"

const mocks = vi.hoisted(() => ({ certificate: vi.fn(), eligibleSource: vi.fn(), witness: vi.fn() }))
vi.mock("./root-task-history-eligible-coverage-certificate.js", () => ({
  readRootTaskHistoryEligibleCoverageCertificate: mocks.certificate,
}))
vi.mock("./root-task-history-eligible-window-source.js", () => ({
  readRootTaskHistoryEligibleSource: mocks.eligibleSource,
}))
vi.mock("./root-task-history-chronology-witness.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-chronology-witness.js")>(),
  readRootTaskHistoryChronologyWitness: mocks.witness,
}))

type Row = Record<string, unknown>
type Tuple = RootTaskHistoryEligibleCandidate
const input: RootTaskHistoryFenceInput = {
  lease: { userId: "owner", sessionId: "current-session", turnId: "current-turn", ownerId: "worker", leaseVersion: 1,
    leaseStartedAt: new Date(10), leaseExpiresAt: new Date(30) },
  rootTaskId: "current-root", rootAttemptCount: 1, stepId: "current-step", now: new Date(20),
  crossSessionRootTaskHistoryEnabled: true,
}
const { userId, sessionId: currentSession, turnId: currentTurn, ownerId } = input.lease
const startXid8 = "18446744073709551614"
const objective = { goal: "Compare matching roles", successCriteria: ["Report a result"] }
const semanticsVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const certificate: RootTaskHistoryEligibleCoverageCertificate = {
  userId, semanticsVersion, sourceGeneration: "4", producerRevision: "6", verifierRevision: "12",
}
const scopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion, canonicalOrigin: '["user","none"]',
  objectiveDigest: rootTaskHistoryObjectiveDigest(objective, objective)!, scheduledCriteria: null })

function tuple(index: number, overrides: Partial<Tuple> = {}): Tuple {
  return { userId, sourceGeneration: certificate.sourceGeneration, sessionId: "prior-session",
    turnId: `turn-${index}`, rootTaskId: `root-${index}`, terminalEventId: `terminal-${index}`,
    witnessEventId: `witness-${index}`, xid8: String(300 - index), ...overrides }
}

function richRow(source: Tuple, sequence: string, extra: Row = {}): Row {
  const { rootTaskId, sessionId, turnId } = source
  const step = `step-${turnId}`, final = `final-${turnId}`
  const prefix = `turn:${turnId}:event:`
  return {
    ...objective, userId, sessionId, turnId, rootTaskId, turnStatus: "completed", turnSource: "user", input: objective,
    sourceSessionUserId: userId, sourceSessionStatus: "completed",
    taskId: rootTaskId, taskTurnId: turnId, taskRootTaskId: rootTaskId, parentTaskId: null,
    taskRole: "orchestrator", taskType: "root", taskStatus: "completed",
    startTurnId: turnId, startTaskId: rootTaskId, startItemId: null, startSequence: "1",
    startType: "turn.started", startActor: "orchestrator", startCorrelationId: turnId,
    startIdempotencyKey: prefix + "turn-started", startPayload: { taskId: rootTaskId, rootTaskId }, startEventCount: "1",
    terminalTurnId: turnId, terminalTaskId: rootTaskId, terminalItemId: final, terminalEventId: source.terminalEventId,
    terminalSequence: sequence, terminalType: "turn.completed", terminalActor: "orchestrator",
    terminalCorrelationId: step, terminalIdempotencyKey: prefix + "turn-completed", terminalEventCount: "1",
    terminalPayload: { taskId: rootTaskId, turnId, finalItemId: final, usage: {} },
    terminalStepId: step, terminalStepSessionId: sessionId, terminalStepTurnId: turnId, terminalStepTaskId: rootTaskId,
    terminalStepStatus: "completed", terminalStepEventSessionId: sessionId, terminalStepEventTurnId: turnId,
    terminalStepEventTaskId: rootTaskId, terminalStepEventItemId: null, terminalStepEventSequence: "2",
    terminalStepEventType: "step.completed", terminalStepEventActor: "orchestrator", terminalStepEventCorrelationId: step,
    terminalStepEventIdempotencyKey: prefix + "step-completed:" + step, terminalStepEventCount: "1",
    terminalStepEventPayload: { stepId: step, status: "completed", taskId: rootTaskId },
    terminalWitnessEventId: source.witnessEventId, terminalWitnessXid8: source.xid8, terminalWitnessCount: "1",
    candidatePresent: true, boundTerminalEventId: source.terminalEventId, boundWitnessEventId: source.witnessEventId,
    boundXid8: source.xid8, boundWitnessCount: "1", ...extra,
  }
}

function sameSessionPage(local: Tuple | undefined): readonly Row[] {
  return [{
    ...(local ? richRow(local, "30") : {}),
    isPageWatermark: !local, pageRawRowCount: local ? 1 : 0, pageSentinelCount: 1, pageServerEncoding: "UTF8",
    pageCursorSequence: local ? "30" : null, pageCursorTurnId: local?.turnId ?? null,
    pageCursorTerminalEventId: local?.terminalEventId ?? null, pageCursorXid8: null, pageCursorWitnessEventId: null,
  }]
}

type Options = {
  tuples?: readonly Tuple[]
  local?: Tuple
  currentWitnessMissing?: boolean
  localWitnessMissing?: boolean
  txXid?: string
  proof?: (source: RootTaskHistoryEligibleSourceTuple, index: number) => RootTaskHistoryEligibleSourceResult
  cert?: (index: number) => RootTaskHistoryEligibleCoverageCertificate | undefined
  projection?: (base: Row, index: number) => readonly Row[]
  failRelease?: boolean
}

function fixture(options: Options = {}) {
  const first = tuple(0)
  const tuples = options.tuples ?? [first]
  const calls: { sql: string; args: readonly unknown[] }[] = []
  const trace: string[] = []
  let certificateReads = 0, releaseFailed = false
  const project = (tuple: Tuple, index: number) => {
    const row = richRow(tuple, "9007199254740993")
    return options.projection ? options.projection(row, index) : [row]
  }
  const reply = (rows: readonly Row[], command = "SELECT") => ({ rows, rowCount: rows.length, command })
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    calls.push({ sql, args })
    if (sql.startsWith("SELECT pg_advisory_xact_lock")) return reply([])
    if (sql.startsWith("SELECT pg_current_xact_id()")) return reply([{ xid8: options.txXid ?? "18446744073709551615" }])
    if (sql.startsWith("SAVEPOINT")) return reply([], "SAVEPOINT")
    if (sql.startsWith("ROLLBACK TO SAVEPOINT")) return reply([], "ROLLBACK")
    if (sql.startsWith("RELEASE SAVEPOINT")) {
      if (options.failRelease && !releaseFailed && sql.endsWith("root_task_history_certified_candidates")) {
        releaseFailed = true
        throw new Error("untrusted detail")
      }
      return reply([], "RELEASE")
    }
    if (sql.startsWith('SELECT "id" FROM "agent_sessions"')) return reply([{ id: currentSession }])
    if (sql.startsWith('SELECT "id" FROM "agent_turns"')) return reply([{ id: currentTurn }])
    if (sql.startsWith('SELECT task.*')) return reply([{ ...objective, id: input.rootTaskId, userId, sessionId: currentSession,
      turnId: currentTurn, rootTaskId: input.rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root",
      status: "running", leaseOwner: ownerId, attemptCount: 1, interruptRequestedAt: null }])
    if (sql.startsWith('SELECT "id" FROM "agent_steps"')) return reply([{ id: input.stepId }])
    if (sql.startsWith("WITH wall_clock")) return reply([{ turnLeaseValid: true, parentLeaseValid: true }])
    if (sql.startsWith('SELECT "id", "sessionId", "turnId", "taskId", "attempt", "status"')) {
      return reply([{ id: input.stepId, taskId: input.rootTaskId, attempt: 1, status: "streaming" }])
    }
    if (sql.startsWith('SELECT "id", "sessionId", "userId", "rootTaskId", "status", "source", "input"')) {
      return reply([{ id: currentTurn, userId, rootTaskId: input.rootTaskId, sessionId: currentSession,
        status: "in_progress", source: "user", input: objective }])
    }
    if (sql.includes('AS "startEventCount"') && sql.startsWith('SELECT event."id"')) {
      return reply([{ id: "current-start", userId, sessionId: currentSession, turnId: currentTurn,
        taskId: input.rootTaskId, itemId: null, sequence: "70", type: "turn.started", actor: "orchestrator",
        correlationId: currentTurn, idempotencyKey: `turn:${currentTurn}:event:turn-started`,
        payload: { taskId: input.rootTaskId, rootTaskId: input.rootTaskId }, startEventCount: "1" }])
    }
    if (sql.includes('FROM "agent_root_history_eligible_candidates" AS candidate')) {
      trace.push("directory")
      const previous = args.length === 5 ? -1 : tuples.findIndex(value => value.terminalEventId === args[6])
      const row = tuples[previous + 1]
      return reply(row ? [{ ...row, semanticsVersion, scopeKey, terminalWitnessEventId: row.witnessEventId,
        serverEncoding: "UTF8" }] : [])
    }
    if (sql.includes('AS "boundTerminalEventId"')) {
      trace.push("projection")
      const index = tuples.findIndex(value => value.terminalEventId === args[5])
      return reply(index !== -1 ? project(tuples[index]!, index) : [])
    }
    if (sql.includes("page_meta") && !sql.includes('event."sessionId" <> $1')) {
      trace.push("same-session")
      return reply(sameSessionPage(options.local))
    }
    throw new Error("Unexpected query in certified history fixture")
  })
  const client = { query } as unknown as pg.PoolClient
  mocks.certificate.mockImplementation(async () => {
    trace.push("certificate")
    const result = options.cert ? options.cert(++certificateReads) : certificate
    return result ? { status: "exact", certificate: result } : { status: "unavailable" }
  })
  mocks.eligibleSource.mockImplementation(async (_client, owner: { turnId: string; rootTaskId: string }) => {
    trace.push("source-proof")
    const index = tuples.findIndex(value => value.turnId === owner.turnId && value.rootTaskId === owner.rootTaskId)
    const matched = tuples[index]
    if (!matched) return { status: "ineligible" }
    const { userId, sessionId, turnId, rootTaskId, xid8, terminalEventId, witnessEventId } = matched
    const source = { userId, sessionId, turnId, rootTaskId, xid8, terminalEventId, witnessEventId, scopeKey, semanticsVersion }
    return options.proof ? options.proof(source, index) : { status: "proved", source }
  })
  mocks.witness.mockImplementation(async (_client, boundary: { boundary: string }) => {
    if (boundary.boundary === "turn_start") return options.currentWitnessMissing ? undefined : { eventId: "current-witness", xid8: startXid8 }
    return options.local && !options.localWitnessMissing ? { eventId: options.local.witnessEventId, xid8: options.local.xid8 } : undefined
  })
  const lock = () => acquireRootTaskHistoryChronologyLock(client, userId)
  return { client, calls, trace, lock, read: async () => readRootTaskHistoryCertifiedCandidates(client, input, await lock()) }
}

beforeEach(() => { vi.resetAllMocks() })

describe("certified root history candidate materialization", () => {
  it("uses the current owned fence, same client and C8A tuple, then rechecks coverage after exact projection", async () => {
    const prior = tuple(0, { xid8: "18446744073709551613", turnId: "turn-z" })
    const same = tuple(200, { sessionId: currentSession, turnId: "turn-é", xid8: prior.xid8 })
    const fixtureDb = fixture({ tuples: [prior], local: same })
    const lock = await fixtureDb.lock()
    const result = await readRootTaskHistoryCertifiedCandidates(fixtureDb.client, input, lock)
    expect(result).toEqual({ status: "exact", candidates: [same, prior].map((record, index) => ({
      sessionId: record.sessionId, turnId: record.turnId, rootTaskId: record.rootTaskId,
      terminalEventId: record.terminalEventId, terminalWitnessEventId: record.witnessEventId, terminalXid8: record.xid8,
      terminalSequence: index === 0 ? 30n : 9007199254740993n,
    })) })
    expect(mocks.eligibleSource).toHaveBeenCalledExactlyOnceWith(fixtureDb.client,
      { userId, sessionId: prior.sessionId, turnId: prior.turnId, rootTaskId: prior.rootTaskId }, lock)
    expect(mocks.certificate.mock.calls).toEqual(Array.from({ length: 3 }, () => [fixtureDb.client, { userId, semanticsVersion }, lock]))
    expect(fixtureDb.trace).toEqual(["same-session", "certificate", "directory", "directory", "certificate",
      "source-proof", "projection", "certificate"])
    expect(fixtureDb.calls.find(call => call.sql.includes('FROM "agent_root_history_eligible_candidates" AS candidate'))?.args)
      .toEqual([userId, semanticsVersion, certificate.sourceGeneration, scopeKey, startXid8])
    expect(fixtureDb.calls.find(call => call.sql.includes('AS "boundTerminalEventId"'))?.args)
      .toEqual([prior.sessionId, userId, currentTurn, prior.turnId, prior.rootTaskId, prior.terminalEventId, prior.witnessEventId, prior.xid8])
    expect(fixtureDb.calls.at(-1)?.sql).toBe("RELEASE SAVEPOINT root_task_history_certified_candidates")
    expect(fixtureDb.calls.some(call => call.sql.includes("WITH eligible_candidates AS"))).toBe(false)
  })

  it("requires the actual chronology transaction before locking the current source rows", async () => {
    const other = fixture({ txXid: "700" })
    const lock = await other.lock()
    const db = fixture({ txXid: "701" })
    await expect(readRootTaskHistoryCertifiedCandidates(db.client, input, lock)).resolves.toEqual({ status: "unavailable" })
    expect(db.calls.map(call => call.sql)).toEqual(['SELECT pg_current_xact_id()::text AS "xid8"'])
    expect(mocks.certificate).not.toHaveBeenCalled()
  })

  it("preserves the prior opt-in and requires its supported current start witness", async () => {
    const db = fixture({ currentWitnessMissing: true })
    const lock = await db.lock()
    const before = db.calls.length
    await expect(readRootTaskHistoryCertifiedCandidates(db.client, { ...input, crossSessionRootTaskHistoryEnabled: false }, lock))
      .resolves.toEqual({ status: "unavailable" })
    expect(db.calls).toHaveLength(before)
    await expect(readRootTaskHistoryCertifiedCandidates(db.client, input, lock)).resolves.toEqual({ status: "unavailable" })
    expect(db.trace).toEqual([])
  })

  it("keeps an unwitnessed same-Session read independent and never mixes it with a certified lane", async () => {
    const local = tuple(200, { sessionId: currentSession })
    const db = fixture({ local, localWitnessMissing: true })
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(db.trace).toEqual(["same-session"])
  })

  it("uses the current native start boundary even for a directory row with valid-looking IDs", async () => {
    const db = fixture({ tuples: [tuple(0, { xid8: startXid8 })] })
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(mocks.eligibleSource).not.toHaveBeenCalled()
    expect(db.trace).not.toContain("projection")
  })

  it("does not hydrate a repeated raw position or a replay of the current Turn from a foreign Session", async () => {
    const repeated = tuple(0)
    const duplicate = fixture({ tuples: [repeated, repeated] })
    await expect(duplicate.read()).resolves.toEqual({ status: "unavailable" })
    const currentFromOtherSession = fixture({ tuples: [tuple(0, { turnId: currentTurn })] })
    await expect(currentFromOtherSession.read()).resolves.toEqual({ status: "unavailable" })
    expect(mocks.eligibleSource).not.toHaveBeenCalled()
  })

  it("passes only a valid empty result through both certificate checks", async () => {
    const db = fixture({ tuples: [] })
    await expect(db.read()).resolves.toEqual({ status: "exact", candidates: [] })
    expect(mocks.certificate).toHaveBeenCalledTimes(3)
    expect(mocks.eligibleSource).not.toHaveBeenCalled()
  })

  it("refuses a missing certificate and never reads the directory or legacy cross-Session SQL", async () => {
    const db = fixture({ cert: () => undefined })
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(db.trace).toEqual(["same-session", "certificate"])
    expect(db.calls.some(call => call.sql.includes("WITH eligible_candidates AS"))).toBe(false)
  })

  it.each<Partial<RootTaskHistoryEligibleSourceTuple>>([
    { userId: "foreign" }, { sessionId: "other-session" }, { turnId: "other-turn" }, { rootTaskId: "other-root" },
    { terminalEventId: "other-terminal" }, { witnessEventId: "other-witness" }, { xid8: "301" },
    { semanticsVersion: -1 }, { scopeKey: "foreign-scope" },
  ])("returns unavailable before rich SQL when the C8A identity differs (%j)", async drift => {
    const db = fixture({ proof: source => ({ status: "proved", source: { ...source, ...drift } }) })
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(db.trace).not.toContain("projection")
    expect(db.calls.at(-2)?.sql).toBe("ROLLBACK TO SAVEPOINT root_task_history_certified_candidates")
  })

  it("discards already validated candidates when C8A cannot prove a later source", async () => {
    const db = fixture({ tuples: [tuple(0), tuple(1)], proof: (source, index) => index === 0
      ? { status: "proved", source } : { status: "ineligible" } })
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(db.trace.filter(value => value === "projection")).toHaveLength(1)
  })

  it.each<Partial<RootTaskHistoryEligibleCoverageCertificate>>([
    { userId: "foreign" }, { semanticsVersion: -1 }, { sourceGeneration: "8" },
    { producerRevision: "7" }, { verifierRevision: "13" },
  ])("refuses coverage drift after otherwise valid materialization (%j)", async drift => {
    const db = fixture({ cert: index => index === 3 ? { ...certificate, ...drift } : certificate })
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(db.trace.slice(-2)).toEqual(["projection", "certificate"])
  })

  it("keeps historical duplicate starts, terminal receipts and Step receipts out of the accepted lane", async () => {
    const tuples = Array.from({ length: 4 }, (_, index) => tuple(index))
    const invalid: readonly Row[] = [{ startEventCount: "2" }, { terminalEventCount: "2" }, { terminalStepEventCount: "2" }]
    const db = fixture({ tuples, projection: (row, index) => [{ ...row, ...invalid[index] }] })
    const result = await db.read()
    expect(result.status === "exact" && result.candidates.map(value => value.turnId)).toEqual([tuples[3]!.turnId])
    expect(mocks.eligibleSource).toHaveBeenCalledTimes(4)
  })

  it("caps the lane at 64 accepted candidates even when more proved raw positions exist", async () => {
    const tuples = Array.from({ length: 140 }, (_, index) => tuple(index))
    const local = tuple(200, { sessionId: currentSession, xid8: "301" })
    const db = fixture({ tuples, local, projection: (row, index) => [index < 20 ? { ...row, startEventCount: "2" } : row] })
    const result = await db.read()
    expect(result.status === "exact" && result.candidates.map(value => value.turnId))
      .toEqual([local.turnId, ...tuples.slice(20, 84).map(value => value.turnId)])
    expect(mocks.eligibleSource).toHaveBeenCalledTimes(84)
    expect(db.trace.filter(value => value === "directory")).toHaveLength(128)
  })

  it("counts rejected positions toward the 128 raw limit and leaves the same-Session lane available", async () => {
    const tuples = Array.from({ length: 140 }, (_, index) => tuple(index))
    const local = tuple(200, { sessionId: currentSession })
    const db = fixture({ tuples, local, projection: (row, index) => [index < 128 ? { ...row, startEventCount: "2" } : row] })
    const result = await db.read()
    expect(result.status === "exact" && result.candidates.map(value => value.turnId)).toEqual([local.turnId])
    expect(mocks.eligibleSource).toHaveBeenCalledTimes(128)
  })

  it("does not return candidate data if the source binding disappears or savepoint release fails", async () => {
    const missing = fixture({ projection: () => [] })
    await expect(missing.read()).resolves.toEqual({ status: "unavailable" })
    const rejected = fixture({ failRelease: true })
    await expect(rejected.read()).resolves.toEqual({ status: "unavailable" })
    expect(rejected.calls.at(-2)?.sql).toBe("ROLLBACK TO SAVEPOINT root_task_history_certified_candidates")
  })
})

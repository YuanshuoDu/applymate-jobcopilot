import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN } from "./root-task-history-origin.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildCanonicalRootTaskHistoryContext } from "../canonical-turn-root-task-history.js"
import { createPgInputClaimStore } from "./input-claim-store.js"
import { StepContextBuilder, type StepContext, type StepContextRequest } from "./step-context-builder.js"
import { createPgDirectRootTaskHistoryStore } from "./root-task-history-direct-store.js"
import { ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE } from "./root-task-history-objective-snapshot.js"
import { ROOT_TASK_HISTORY_SESSION_AUTHORIZATION_EVENT_TYPE } from "./root-task-history-session-memory.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { readRootTaskHistoryCertifiedCandidates } from "./root-task-history-certified-candidates.js"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import { rootTaskHistoryEligibleScopeKey, type RootTaskHistoryEligibleCandidate } from "./root-task-history-eligible-window.js"
import type { RootTaskHistoryEligibleSourceResult, RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import { rootTaskHistoryObjectiveDigest, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"

const mocks = vi.hoisted(() => ({ certificate: vi.fn(), eligibleSource: vi.fn(), witness: vi.fn(), graph: vi.fn(), graphProjection: vi.fn() }))
vi.mock("../subagents/task-graph-pg-state.js", async importOriginal => ({
  ...await importOriginal<typeof import("../subagents/task-graph-pg-state.js")>(),
  loadTaskGraph: mocks.graph,
}))
vi.mock("./root-task-history-lesson-projection.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-lesson-projection.js")>(),
  projectLoadedRootTaskHistoryGraph: mocks.graphProjection,
}))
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
const explicitInput = { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
const explicitVersion = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
const explicitCertificate = { ...certificate, semanticsVersion: explicitVersion }
const scopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion, canonicalOrigin: '["user","none"]',
  objectiveDigest: rootTaskHistoryObjectiveDigest(objective, objective)!, scheduledCriteria: null })
const explicitScopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion: explicitVersion, canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN,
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

type GraphRead = "missing-item" | "missing-snapshot" | "missing-state" | "evidence-error" | "owner-error" | "unprojectable" | "empty"

type Options = {
  explicit?: boolean
  currentInput?: unknown
  executionMode?: string
  stamp?: (read: number) => { sourceGeneration: string; consentVersion: number; userId?: string } | undefined
  revokeDuringHydration?: boolean
  tuples?: readonly Tuple[]
  local?: Tuple
  currentWitnessMissing?: boolean
  startSequence?: (read: number) => string
  localWitnessMissing?: boolean
  txXid?: string
  proof?: (source: RootTaskHistoryEligibleSourceTuple, index: number) => RootTaskHistoryEligibleSourceResult
  cert?: (index: number) => RootTaskHistoryEligibleCoverageCertificate | undefined
  projection?: (base: Row, index: number) => readonly Row[]
  failRelease?: boolean
  failRollbackTo?: "throw" | "wrong-command"
  failOuterRecovery?: boolean
  failLocalRead?: boolean
  sourceLockBusy?: boolean
  crossGraph?: GraphRead
  commit?: "rolled-back" | "lost-ack"
}

function fixture(options: Options = {}) {
  const first = tuple(0)
  const tuples = options.tuples ?? [first]
  const windowCertificate = options.explicit ? explicitCertificate : certificate
  const windowScope = options.explicit ? explicitScopeKey : scopeKey
  const calls: { sql: string; args: readonly unknown[] }[] = []
  const trace: string[] = []
  const events: Row[] = [], outboxes: Row[] = []
  const consent = { id: userId, agentTaskHistoryMemoryEnabled: true, agentTaskHistoryMemoryConsentVersion: 4 }
  const release = vi.fn()
  let certificateReads = 0, stampReads = 0, startReads = 0, sequence = 70, checkpoint = 12n
  let lockTimeout = "0"
  let startingPosition: { events: number; outboxes: number; sequence: number; checkpoint: bigint } | undefined
  function rollback() {
    if (!startingPosition) return
    events.length = startingPosition.events
    outboxes.length = startingPosition.outboxes
    sequence = startingPosition.sequence
    checkpoint = startingPosition.checkpoint
    startingPosition = undefined
  }
  const project = (tuple: Tuple, index: number) => {
    const row = richRow(tuple, "9007199254740993", options.explicit
      ? { input: explicitInput, turnExecutionMode: "canonical_task_graph" } : {})
    return options.projection ? options.projection(row, index) : [row]
  }
  const reply = (rows: readonly Row[], command = "SELECT") => ({ rows, rowCount: rows.length, command })
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    calls.push({ sql, args })
    if (sql.startsWith("BEGIN ")) {
      startingPosition = { events: events.length, outboxes: outboxes.length, sequence, checkpoint }
      return reply([], "BEGIN")
    }
    if (sql === "COMMIT") {
      const outcome = options.commit
      delete options.commit
      if (outcome === "rolled-back") { rollback(); return reply([], "ROLLBACK") }
      startingPosition = undefined
      if (outcome === "lost-ack") throw new Error("untrusted detail")
      return reply([], "COMMIT")
    }
    if (sql === "ROLLBACK") { rollback(); return reply([], "ROLLBACK") }
    if (sql.startsWith("SELECT pg_advisory_xact_lock")) return reply([])
    if (sql.startsWith("SELECT pg_current_xact_id()")) return reply([{ xid8: options.txXid ?? "18446744073709551615" }])
    if (sql.startsWith("SAVEPOINT")) return reply([], "SAVEPOINT")
    if (sql.startsWith("ROLLBACK TO SAVEPOINT")) {
      if (sql.includes("root_history_certified_read_")) {
        if (options.failOuterRecovery) throw new Error("outer rollback failed")
        lockTimeout = "0"
      }
      if (sql.endsWith("root_task_history_certified_candidates")) {
        if (options.failRollbackTo === "throw") throw new Error("untrusted detail")
        if (options.failRollbackTo === "wrong-command") return reply([], "SELECT")
      }
      return reply([], "ROLLBACK")
    }
    if (sql.startsWith("RELEASE SAVEPOINT")) {
      if (options.failRelease && sql.endsWith("root_task_history_certified_candidates")) throw new Error("untrusted detail")
      return reply([], "RELEASE")
    }
    if (sql.startsWith('SELECT "id" FROM "agent_sessions"')) {
      if (sql.includes("SKIP LOCKED")) return reply(options.sourceLockBusy ? [] : [{ id: args[0] }])
      return reply([{ id: currentSession }])
    }
    if (sql.startsWith('SELECT session."id" FROM "agent_sessions"') || sql.includes('SELECT "id"\n     FROM "agent_sessions"')) {
      return reply([{ id: currentSession }])
    }
    if (sql.startsWith("SELECT set_config('lock_timeout'")) { lockTimeout = String(args[0]); return reply([{ value: lockTimeout }]) }
    if (sql.startsWith("SELECT current_setting('lock_timeout'")) return reply([{ value: lockTimeout }])
    if (sql.startsWith("SELECT set_config")) return reply([])
    if (sql.startsWith("SELECT current_setting")) return reply([{ userId }])
    if (sql.startsWith('SELECT "id","agentTaskHistoryMemoryEnabled"')) return reply([consent])
    if (sql.startsWith('SELECT "id" FROM "User"')) {
      trace.push("live-consent")
      expect(args[0]).toBe(userId)
      return reply(consent.agentTaskHistoryMemoryEnabled && args[1] === consent.agentTaskHistoryMemoryConsentVersion ? [{ id: userId }] : [])
    }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"') && sql.includes('"consentVersion"')) {
      trace.push("epoch-stamp")
      expect(args).toEqual([userId, explicitVersion])
      const stamp = options.stamp ? options.stamp(++stampReads) : { sourceGeneration: explicitCertificate.sourceGeneration, consentVersion: 4 }
      return reply(stamp ? [{ userId: stamp.userId ?? userId, semanticsVersion: explicitVersion,
        generation: stamp.sourceGeneration, consentVersion: stamp.consentVersion }] : [])
    }
    if (sql.includes('FROM "agent_events"') && sql.includes('WHERE "idempotencyKey"=$1 OR "id"=$2')) {
      return reply(events.filter(row => row.idempotencyKey === args[0] || row.id === args[1]))
    }
    if (sql.includes('FROM "agent_outbox"') && sql.includes('WHERE "idempotencyKey"=$1 OR "id"=$2')) {
      return reply(outboxes.filter(row => row.idempotencyKey === args[0] || row.id === args[1]))
    }
    if (sql.startsWith('UPDATE "agent_sessions"')) return reply([{ eventSequence: String(++sequence) }], "UPDATE")
    if (sql.startsWith('INSERT INTO "agent_events"')) {
      const [id, sessionId, turnId, taskId, eventSequence, type, idempotencyKey, payload] = args
      events.push({ id, sessionId, turnId, taskId, sequence: eventSequence, type, actor: "orchestrator", itemId: null,
        correlationId: taskId, causationId: null, idempotencyKey, payload: JSON.parse(String(payload)) as unknown })
      return reply([], "INSERT")
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) {
      const [id, topic, aggregateId, idempotencyKey, payload] = args
      outboxes.push({ id, topic, aggregateId, idempotencyKey, payload: JSON.parse(String(payload)) as unknown })
      return reply([], "INSERT")
    }
    if (sql.startsWith('SELECT turn."id", root."id" AS "rootId"')) return reply([{ id: currentTurn, rootId: input.rootTaskId }])
    if (sql.startsWith('SELECT task."id" FROM "sub_agent_tasks" task') || sql.startsWith('SELECT root."id" FROM "agent_turns"')) {
      return reply([{ id: input.rootTaskId }])
    }
    if (sql.startsWith('SELECT turn."id"')) return reply([{ id: currentTurn }])
    if (sql.startsWith('SELECT "inputThroughSequence", "consumedInputIds"')) {
      return reply([{ inputThroughSequence: checkpoint.toString(), consumedInputIds: [] }])
    }
    if (sql.startsWith('UPDATE "agent_steps"')) { checkpoint = BigInt(String(args[0])); return { ...reply([], "UPDATE"), rowCount: 1 } }
    if (sql.includes('FROM "agent_inputs"') || sql.includes('AS "acceptedEventId"') || sql.includes('outbox."idempotencyKey" AS "outboxIdempotencyKey"')) {
      return reply([])
    }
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
        status: "in_progress", source: "user", input: options.currentInput ?? (options.explicit ? explicitInput : objective),
        executionMode: options.executionMode ?? (options.explicit ? "canonical_task_graph" : undefined) }])
    }
    if (sql.includes('AS "startEventCount"') && sql.startsWith('SELECT event."id"')) {
      return reply([{ id: "current-start", userId, sessionId: currentSession, turnId: currentTurn,
        taskId: input.rootTaskId, itemId: null, sequence: options.startSequence?.(++startReads) ?? "70", type: "turn.started", actor: "orchestrator",
        correlationId: currentTurn, idempotencyKey: `turn:${currentTurn}:event:turn-started`,
        payload: { taskId: input.rootTaskId, rootTaskId: input.rootTaskId }, startEventCount: "1" }])
    }
    if (sql.includes('FROM "agent_root_history_eligible_candidates" AS candidate')) {
      trace.push("directory")
      const previous = args.length === 5 ? -1 : tuples.findIndex(value => value.terminalEventId === args[6])
      const row = tuples[previous + 1]
      return reply(row ? [{ ...row, semanticsVersion: windowCertificate.semanticsVersion, scopeKey: windowScope,
        terminalWitnessEventId: row.witnessEventId, serverEncoding: "UTF8" }] : [])
    }
    if (sql.includes('AS "boundTerminalEventId"')) {
      trace.push("projection")
      const index = tuples.findIndex(value => value.terminalEventId === args[5])
      return reply(index !== -1 ? project(tuples[index]!, index) : [])
    }
    if (sql.includes("WITH bounded_witnesses AS MATERIALIZED")) {
      trace.push("projection")
      const index = tuples.findIndex(value => value.terminalEventId === args[6])
      const row = index !== -1 ? project(tuples[index]!, index)[0] : undefined
      return reply([{ ...(row ?? {}), isPageWatermark: !row, pageRawRowCount: row ? 1 : 0,
        pageSentinelCount: 1, pageServerEncoding: "UTF8", pageCursorSequence: null,
        pageCursorXid8: row?.terminalWitnessXid8 ?? null, pageCursorTurnId: row?.turnId ?? null,
        pageCursorTerminalEventId: row?.terminalEventId ?? null, pageCursorWitnessEventId: row?.terminalWitnessEventId ?? null }])
    }
    if (sql.includes("page_meta") && !sql.includes('event."sessionId" <> $1')) {
      if (options.failLocalRead) throw new Error("local row busy")
      trace.push("same-session")
      return reply(sameSessionPage(options.local))
    }
    if (sql.includes("page_meta") && sql.includes('event."sessionId" <> $1')) {
      trace.push("legacy-directory")
      return reply(sameSessionPage(undefined))
    }
    throw new Error("Unexpected query in certified history fixture")
  })
  const client = { query, release } as unknown as pg.PoolClient
  mocks.certificate.mockImplementation(async () => {
    trace.push("certificate")
    const result = options.cert ? options.cert(++certificateReads) : windowCertificate
    return result ? { status: "exact", certificate: result } : { status: "unavailable" }
  })
  mocks.eligibleSource.mockImplementation(async (_client, owner: { turnId: string; rootTaskId: string }) => {
    trace.push("source-proof")
    const index = tuples.findIndex(value => value.turnId === owner.turnId && value.rootTaskId === owner.rootTaskId)
    const matched = tuples[index]
    if (!matched) return { status: "ineligible" }
    const { userId, sessionId, turnId, rootTaskId, xid8, terminalEventId, witnessEventId } = matched
    const source = { userId, sessionId, turnId, rootTaskId, xid8, terminalEventId, witnessEventId,
      scopeKey: windowScope, semanticsVersion: windowCertificate.semanticsVersion }
    return options.proof ? options.proof(source, index) : { status: "proved", source }
  })
  mocks.witness.mockImplementation(async (_client, boundary: { boundary: string; boundaryEventId?: string }) => {
    if (boundary.boundary === "turn_start") return options.currentWitnessMissing ? undefined : { eventId: "current-witness", xid8: startXid8 }
    const source = tuples.find(value => value.terminalEventId === boundary.boundaryEventId)
    if (source) return { eventId: source.witnessEventId, xid8: source.xid8 }
    return options.local && !options.localWitnessMissing ? { eventId: options.local.witnessEventId, xid8: options.local.xid8 } : undefined
  })
  mocks.graph.mockImplementation(async (_client, scope: { sessionId: string; turnId: string }) => {
    const cross = scope.sessionId !== currentSession
    trace.push(cross ? "cross-graph" : "local-graph")
    if (cross && options.revokeDuringHydration) consent.agentTaskHistoryMemoryEnabled = false
    const graphRead = cross ? options.crossGraph : undefined
    if (graphRead === "evidence-error") throw new Error("task_graph_snapshot_invalid")
    if (graphRead === "owner-error") throw new Error("task_graph_task_scope_invalid")
    const nodes = graphRead === "empty" ? [] : [{}]
    return {
      item: graphRead === "missing-item" ? null : { ...scope, revision: 1 },
      snapshot: graphRead === "missing-snapshot" ? null : { nodes },
      state: graphRead === "missing-state" ? null : { nodes, revision: 1 },
    }
  })
  mocks.graphProjection.mockImplementation(loaded => {
    const cross = loaded.item.sessionId !== currentSession
    if (cross && options.crossGraph === "unprojectable") return undefined
    return {
      taskGraph: { revision: 1, nodes: [{ key: "historical-node", templateId: "scout", goal: "Retained synthetic goal",
        successCriteria: [], dependsOn: [], taskId: loaded.item.turnId, status: cross ? "completed" : "failed", readiness: "terminal" }] },
      sourceNodeOrdinals: [1],
    }
  })
  const pool = { connect: async () => client }, scope = { userId }
  const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [],
    toolObservations: [{ id: "root-task-history", content: { forged: true } }] }
  const request: StepContextRequest = { scope, sessionId: currentSession, turnId: currentTurn, stepId: input.stepId,
    snapshot, lease: { ownerId, leaseVersion: input.lease.leaseVersion, now: input.now }, now: input.now, mode: "rebuild" }
  const lock = () => acquireRootTaskHistoryChronologyLock(client, userId)
  return {
    client, calls, trace, lock, release, consent, events, outboxes,
    read: async () => readRootTaskHistoryCertifiedCandidates(client, input, await lock()),
    build: (optIn: boolean | "certified-explicit" = true, gate = true) => buildCanonicalRootTaskHistoryContext({
      ...input, reader: createPgDirectRootTaskHistoryStore(pool, optIn ? { certifiedObjectiveSnapshot: optIn } : undefined),
      base: new StepContextBuilder(createPgInputClaimStore(pool, scope)),
      pool, scope, request, snapshot, crossSessionRootTaskHistoryEnabled: gate,
    }),
  }
}

beforeEach(() => { vi.resetAllMocks(); vi.stubEnv("ENABLE_AGENT_SEARCH_FOOTPRINT_MEMORY", "0") })
afterEach(() => vi.unstubAllEnvs())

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
      { userId, sessionId: prior.sessionId, turnId: prior.turnId, rootTaskId: prior.rootTaskId }, lock, semanticsVersion, { lockMode: "skip_locked" })
    expect(mocks.certificate.mock.calls).toEqual(Array.from({ length: 3 }, () => [fixtureDb.client, { userId, semanticsVersion }, lock]))
    expect(fixtureDb.trace).toEqual(["same-session", "certificate", "directory", "directory", "certificate",
      "source-proof", "projection", "certificate"])
    expect(fixtureDb.calls.find(call => call.sql.includes('FROM "agent_root_history_eligible_candidates" AS candidate'))?.args)
      .toEqual([userId, semanticsVersion, certificate.sourceGeneration, scopeKey, startXid8])
    expect(fixtureDb.calls.find(call => call.sql.includes('WITH bounded_witnesses AS MATERIALIZED'))?.args)
      .toEqual([currentSession, userId, currentTurn, prior.sessionId, prior.turnId, prior.rootTaskId, prior.terminalEventId, prior.witnessEventId, prior.xid8])
    expect(fixtureDb.calls.some(call => call.sql === "RELEASE SAVEPOINT root_task_history_certified_candidates")).toBe(true)
    expect(fixtureDb.calls.some(call => call.sql.includes("WITH eligible_candidates AS"))).toBe(false)
  })

  it("requires the actual chronology transaction before locking the current source rows", async () => {
    const other = fixture({ txXid: "700" })
    const lock = await other.lock()
    const db = fixture({ txXid: "701" })
    await expect(readRootTaskHistoryCertifiedCandidates(db.client, input, lock)).resolves.toEqual({ status: "unavailable" })
    expect(db.calls.some(call => call.sql === 'SELECT pg_current_xact_id()::text AS "xid8"')).toBe(true)
    expect(db.calls.some(call => call.sql.includes('FROM "agent_sessions"'))).toBe(false)
    expect(mocks.certificate).not.toHaveBeenCalled()
  })

  it("propagates an unconfirmed outer rollback to the direct caller", async () => {
    const db = fixture({ currentWitnessMissing: true, failOuterRecovery: true })
    await expect(db.read()).rejects.toThrow("root_task_history_certified_transaction_uncertain")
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
    expect(db.calls.some(call => call.sql === "ROLLBACK TO SAVEPOINT root_task_history_certified_candidates")).toBe(true)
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
    expect(result).toEqual({ status: "unavailable" })
    expect(mocks.eligibleSource).toHaveBeenCalledTimes(1)
  })

  it("proves the complete raw window and caps accepted results at 64", async () => {
    const tuples = Array.from({ length: 140 }, (_, index) => tuple(index))
    const local = tuple(200, { sessionId: currentSession, xid8: "301" })
    const db = fixture({ tuples, local })
    const result = await db.read()
    expect(result.status === "exact" && result.candidates.map(value => value.turnId))
      .toEqual([local.turnId, ...tuples.slice(0, 64).map(value => value.turnId)])
    expect(mocks.eligibleSource).toHaveBeenCalledTimes(128)
    expect(db.trace.filter(value => value === "directory")).toHaveLength(128)
  })

  it("does not return a partial certified lane if a later raw receipt is ambiguous", async () => {
    const tuples = Array.from({ length: 140 }, (_, index) => tuple(index))
    const local = tuple(200, { sessionId: currentSession })
    const db = fixture({ tuples, local, projection: (row, index) => [index === 100 ? { ...row, startEventCount: "2" } : row] })
    await expect(db.read()).resolves.toEqual({ status: "unavailable" })
    expect(mocks.eligibleSource).toHaveBeenCalledTimes(101)
  })

  it("does not return candidate data if the source binding disappears or savepoint release fails", async () => {
    const missing = fixture({ projection: () => [] })
    await expect(missing.read()).resolves.toEqual({ status: "unavailable" })
    expect(missing.calls.some(call => call.sql === "ROLLBACK TO SAVEPOINT root_task_history_certified_candidates")).toBe(true)
    const rejected = fixture({ failRelease: true })
    await expect(rejected.read()).resolves.toEqual({ status: "unavailable" })
    expect(rejected.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT root_history_certified_read_"))).toBe(true)
  })
})

const local = tuple(200, { sessionId: currentSession, xid8: "200" })
function history(context: StepContext) {
  return context.blocks.find(block => block.id === "observation:root-task-history")?.content as {
    historical?: true; turns: Array<{ nodes: Array<{ status: string }> }>
  } | undefined
}

function objectiveEvents(db: ReturnType<typeof fixture>): Row[] {
  return db.events.filter(event => event.type === ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE)
}

describe("canonical context with a private explicit Objective reader", () => {
  const mode = "certified-explicit"
  const stamp = { sourceGeneration: explicitCertificate.sourceGeneration, consentVersion: 4 }

  it("continues the current Objective without a cold capture after a safely recovered local read", async () => {
    const db = fixture({ explicit: true, local, failLocalRead: true })
    const context = await db.build(mode)
    expect(context.inputThroughSequence).toBe(12n)
    expect(history(context)).toBeUndefined()
    expect(objectiveEvents(db)).toEqual([])
    expect(db.trace).not.toContain("directory")
    expect(db.trace).not.toContain("legacy-directory")
    expect(mocks.certificate).not.toHaveBeenCalled()
    expect(db.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT root_history_certified_read_"))).toBe(true)
    expect(db.calls.some(call => call.sql.startsWith("RELEASE SAVEPOINT root_history_certified_read_"))).toBe(true)
    expect(db.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("replays the already authorized snapshot after a safely recovered local read without a new cold load", async () => {
    const options: Options = { explicit: true, local }
    const db = fixture(options)
    await db.build(mode)
    const [captured] = objectiveEvents(db)
    expect(captured).toBeDefined()
    options.failLocalRead = true
    db.trace.length = 0
    mocks.certificate.mockClear()
    mocks.eligibleSource.mockClear()
    const replay = await db.build(mode)
    expect(history(replay)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["completed"])
    expect(objectiveEvents(db)).toEqual([captured])
    expect(db.outboxes).toHaveLength(2)
    expect(db.trace).not.toContain("directory")
    expect(db.trace).not.toContain("legacy-directory")
    expect(mocks.certificate).not.toHaveBeenCalled()
    expect(mocks.eligibleSource).not.toHaveBeenCalled()
    expect(db.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("fails the owner transaction when prepare cannot safely recover a busy local read", async () => {
    const db = fixture({ explicit: true, failLocalRead: true, failOuterRecovery: true })
    await expect(db.build(mode)).rejects.toThrow("root_task_history_certified_transaction_uncertain")
    expect(db.calls.at(-1)?.sql).toBe("ROLLBACK")
    expect(objectiveEvents(db)).toEqual([])
  })

  it.each([3, 4])("refuses start-sequence drift at proof read %i", async at => {
    const db = fixture({ explicit: true, local, stamp: () => stamp, startSequence: read => read >= at ? "71" : "70" })
    await db.build(mode)
    expect(objectiveEvents(db)).toEqual([])
  })

  it("uses v3 from the real canonical snapshot callback and replays the immutable v2 event", async () => {
    let current = true
    const db = fixture({ explicit: true, local, stamp: () => current ? stamp : undefined,
      cert: () => current ? explicitCertificate : undefined })
    const cold = await db.build(mode)
    expect(history(cold)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["completed", "failed"])
    expect(cold.blocks.find(block => block.id === "observation:root-task-history")?.trust).toBe("external_untrusted")
    const [captured] = objectiveEvents(db)
    expect(captured?.payload).toMatchObject({ userId, sessionId: currentSession, consentVersion: 4,
      canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, intentKind: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind,
      intentVersion: 1, startWitnessXid8: startXid8,
      outcomes: [expect.objectContaining({ sourceTurnId: "turn-0", terminalXid8: "300" })] })
    expect(captured?.idempotencyKey).toMatch(/:v2$/)
    expect(captured?.payload).not.toHaveProperty("sourceGeneration")
    expect(cold.canonicalJson).not.toContain("forged")
    const firstSeek = db.calls.find(call => call.sql.includes('FROM "agent_root_history_eligible_candidates" AS candidate'))
    expect(firstSeek?.args).toEqual([userId, explicitVersion, stamp.sourceGeneration, explicitScopeKey, startXid8])
    expect(mocks.eligibleSource).toHaveBeenCalledExactlyOnceWith(db.client,
      { userId, sessionId: "prior-session", turnId: "turn-0", rootTaskId: "root-0" }, expect.anything(), explicitVersion, { lockMode: "skip_locked" })
    expect(db.trace.filter(label => ["live-consent", "epoch-stamp", "directory", "cross-graph"].includes(label))).toEqual([
      "live-consent", "epoch-stamp", "directory", "directory", "epoch-stamp", "cross-graph", "epoch-stamp", "epoch-stamp", "live-consent",
    ])

    current = false
    db.consent.agentTaskHistoryMemoryEnabled = false
    db.trace.length = 0
    expect((await db.build(mode)).canonicalJson).toBe(cold.canonicalJson)
    expect(db.trace).toEqual(["same-session", "local-graph"])
    expect(objectiveEvents(db)).toEqual([captured])
  })

  it.each([
    { name: "no stamp", options: { stamp: () => undefined } },
    { name: "a different epoch", options: { stamp: () => ({ ...stamp, consentVersion: 3 }) } },
    { name: "a foreign stamp owner", options: { stamp: () => ({ ...stamp, userId: "foreign" }) } },
    { name: "a different generation", options: { stamp: () => ({ ...stamp, sourceGeneration: "3" }) } },
    { name: "an older-domain certificate", options: { cert: () => certificate } },
    { name: "a foreign certificate", options: { cert: () => ({ ...explicitCertificate, userId: "foreign" }) } },
  ] satisfies Array<{ name: string; options: Options }>)("leaves cold history unavailable before any seek with $name", async ({ options }) => {
    const db = fixture({ explicit: true, local, stamp: () => stamp, ...options })
    expect(history(await db.build(mode))?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(db.trace).not.toContain("directory")
    expect(objectiveEvents(db)).toEqual([])
  })

  it.each([
    { name: "a foreign indexed position", options: { tuples: [tuple(0, { userId: "foreign" })] } },
    { name: "a position at the current start", options: { tuples: [tuple(0, { xid8: startXid8 })] } },
    { name: "a missing rich candidate row", options: { projection: () => [] } },
    { name: "a source with an incompatible execution mode", options: { projection: (row: Row) => [{ ...row, turnExecutionMode: "legacy" }] } },
    { name: "a missing source graph", options: { crossGraph: "missing-state" } },
    { name: "a changed stamp across hydration", options: { stamp: (n: number) => n < 3 ? stamp : undefined } },
    { name: "a changed live User epoch across hydration", options: { revokeDuringHydration: true } },
  ] satisfies Array<{ name: string; options: Options }>)("keeps local history when v3 sees $name", async ({ options }) => {
    const db = fixture({ explicit: true, local, stamp: () => stamp, ...options })
    expect(history(await db.build(mode))?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(db.trace).toContain("directory")
    expect(objectiveEvents(db)).toEqual([])
  })

  it("compares the live epoch with the Session pin before probing v3 coverage", async () => {
    let available = false
    const db = fixture({ explicit: true, stamp: () => available ? stamp : undefined })
    await db.build(mode)
    expect(objectiveEvents(db)).toEqual([])
    db.consent.agentTaskHistoryMemoryConsentVersion = 5
    available = true
    db.trace.length = 0
    await db.build(mode)
    expect(db.trace).toContain("live-consent")
    expect(db.trace).not.toContain("epoch-stamp")
    expect(db.trace).not.toContain("directory")
    expect(objectiveEvents(db)).toEqual([])
  })

  it("preserves the independent v3 raw, candidate and source graph limits", async () => {
    const db = fixture({ explicit: true, tuples: Array.from({ length: 129 }, (_, index) => tuple(index)), stamp: () => stamp })
    await db.build(mode)
    expect(db.trace.filter(label => label === "directory")).toHaveLength(128)
    expect(mocks.eligibleSource).toHaveBeenCalledTimes(128)
    expect(db.trace.filter(label => label === "cross-graph")).toHaveLength(8)
    expect(objectiveEvents(db)).toHaveLength(1)
  })

  it("captures a proved empty v3 window but keeps an unavailable window retryable", async () => {
    let ready = false
    const db = fixture({ tuples: [], explicit: true, stamp: () => ready ? stamp : undefined })
    await db.build(mode)
    expect(objectiveEvents(db)).toEqual([])
    ready = true
    await db.build(mode)
    expect(objectiveEvents(db)).toHaveLength(1)
    expect(objectiveEvents(db)[0]?.payload).toMatchObject({ canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, outcomes: [] })
  })

  it.each([
    { currentInput: { ...explicitInput, input: { intent: explicitInput.intent } } },
    { currentInput: { ...explicitInput, selectedJobPreparation: { jobId: "excluded" } } },
    { executionMode: "legacy" },
    { currentWitnessMissing: true },
  ] satisfies Options[])("rejects unsupported current provenance before cold lookup", async options => {
    const db = fixture({ explicit: true, stamp: () => stamp, ...options })
    await db.build(mode)
    expect(db.trace).not.toContain("epoch-stamp")
    expect(db.trace).not.toContain("legacy-directory")
    expect(objectiveEvents(db)).toEqual([])
  })

  it("keeps an explicit Objective out of ordinary cold readers including the direct load path", async () => {
    const db = fixture({ explicit: true, cert: () => certificate, stamp: () => stamp })
    await db.build(false)
    await db.build(true)
    const reader = createPgDirectRootTaskHistoryStore({ connect: async () => db.client })
    await reader.loadWithClient(db.client, { ...input, explicitObjectiveHistoryEnabled: true })
    expect(db.trace).not.toContain("legacy-directory")
    expect(db.trace).not.toContain("directory")
    expect(mocks.certificate).not.toHaveBeenCalled()
    expect(objectiveEvents(db)).toEqual([])
  })

  it("keeps ordinary origins in the v2 certified domain when the private explicit mode is enabled", async () => {
    const db = fixture({ local })
    expect(history(await db.build(mode))?.historical).toBe(true)
    expect(db.trace).not.toContain("epoch-stamp")
    expect(db.calls.find(call => call.sql.includes('FROM "agent_root_history_eligible_candidates" AS candidate'))?.args[1]).toBe(semanticsVersion)
  })
})

describe("canonical context with a private certified Objective reader", () => {
  it("captures from exact owned evidence and replays the same v2 snapshot without cross-Session reads", async () => {
    let covered = true
    const db = fixture({ local, cert: () => covered ? certificate : undefined })
    const first = await db.build()
    expect(history(first)?.historical).toBe(true)
    expect(history(first)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["completed", "failed"])
    expect(first.inputThroughSequence).toBe(12n)
    expect(db.events.map(row => row.type)).toEqual([ROOT_TASK_HISTORY_SESSION_AUTHORIZATION_EVENT_TYPE, ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE])
    const [captured] = objectiveEvents(db)
    expect(captured?.payload).toMatchObject({ userId, sessionId: currentSession, authorizationEventId: db.events[0]?.id,
      consentVersion: 4, acceptedInputRevision: "12", startWitnessEventId: "current-witness", startWitnessXid8: startXid8,
      outcomes: [expect.objectContaining({ sourceTurnId: "turn-0", terminalXid8: "300" })] })
    expect(captured?.payload).not.toHaveProperty("sourceGeneration")
    expect(captured?.payload).not.toHaveProperty("readerVersion")
    expect(first.canonicalJson).not.toContain("prior-session")
    expect(first.canonicalJson).not.toContain("forged")
    const sql = db.calls.map(call => call.sql)
    const chronology = db.calls.findIndex(call => call.args.length === 2 && call.sql.startsWith("SELECT pg_advisory_xact_lock"))
    const consent = sql.findIndex(statement => statement.includes("applymate:agent-task-history-memory:"))
    const owner = sql.findIndex(statement => statement.startsWith('SELECT "id" FROM "agent_sessions"'))
    expect(chronology).toBeGreaterThan(0)
    expect(chronology).toBeLessThan(consent)
    expect(consent).toBeLessThan(owner)
    expect(db.trace).toEqual(["same-session", "local-graph", "live-consent", "certificate", "directory", "directory",
      "certificate", "source-proof", "projection", "certificate", "cross-graph", "local-graph", "certificate"])
    expect(mocks.witness.mock.calls.filter(call => call[1].boundary === "root_terminal")).toHaveLength(3)

    covered = false
    db.trace.length = 0
    const replay = await db.build()
    expect(replay.canonicalJson).toBe(first.canonicalJson)
    expect(db.trace).toEqual(["same-session", "local-graph"])
    expect(objectiveEvents(db)).toEqual([captured])
    expect(db.outboxes).toHaveLength(2)
  })

  it("retains same-Session history on recovered unavailability and can capture later under the same key", async () => {
    let covered = false
    const db = fixture({ local, cert: () => covered ? certificate : undefined })
    const fallback = await db.build()
    expect(history(fallback)?.historical).toBeUndefined()
    expect(history(fallback)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(objectiveEvents(db)).toEqual([])
    expect(db.outboxes).toHaveLength(1)
    expect(db.calls.map(call => call.sql)).toEqual(expect.arrayContaining([
      "ROLLBACK TO SAVEPOINT root_task_history_certified_candidates", "RELEASE SAVEPOINT root_task_history_certified_candidates", "COMMIT",
    ]))

    covered = true
    expect(history(await db.build())?.historical).toBe(true)
    expect(objectiveEvents(db)).toHaveLength(1)
    expect(db.outboxes).toHaveLength(2)
  })

  it("persists a certified empty result and replays it after the certificate is unavailable", async () => {
    let covered = true
    const db = fixture({ local, tuples: [], cert: () => covered ? certificate : undefined })
    const first = await db.build()
    expect(history(first)?.turns).toHaveLength(1)
    const [event] = objectiveEvents(db)
    expect(event?.payload).toMatchObject({ outcomes: [] })
    const proofReads = mocks.certificate.mock.calls.length
    expect(proofReads).toBeGreaterThan(0)

    covered = false
    db.trace.length = 0
    expect((await db.build()).canonicalJson).toBe(first.canonicalJson)
    expect(db.trace).toEqual(["same-session", "local-graph"])
    expect(mocks.certificate).toHaveBeenCalledTimes(proofReads)
    expect(objectiveEvents(db)).toEqual([event])
  })

  it("keeps the legacy reader default and replays its v2 key after the private mode is injected", async () => {
    const db = fixture({ tuples: [], cert: () => { throw new Error("certified read on legacy replay") } })
    const legacy = await db.build(false)
    expect(db.trace).not.toContain("live-consent")
    expect(db.calls.some(call => call.sql.includes("pg_current_xact_id"))).toBe(false)
    const [prior] = objectiveEvents(db)
    expect(prior?.payload).toMatchObject({ outcomes: [] })
    db.trace.length = 0
    expect((await db.build()).canonicalJson).toBe(legacy.canonicalJson)
    expect(db.trace).toEqual(["same-session"])
    expect(mocks.certificate).not.toHaveBeenCalled()
    expect(objectiveEvents(db)).toEqual([prior])
  })

  it("requires both the existing gate and the live pinned consent version for cold capture", async () => {
    const db = fixture({ local })
    await db.build(true, false)
    expect(db.calls.some(call => call.sql.includes("pg_current_xact_id"))).toBe(false)
    expect(db.trace).not.toContain("live-consent")
    db.consent.agentTaskHistoryMemoryConsentVersion += 1
    expect(history(await db.build())?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(db.trace).toContain("live-consent")
    expect(mocks.certificate).not.toHaveBeenCalled()
    expect(objectiveEvents(db)).toEqual([])
  })

  it("shares the existing graph load budget between the local and certified lanes", async () => {
    const db = fixture({ local: { ...local, xid8: "350" }, tuples: Array.from({ length: 12 }, (_, index) => tuple(index)) })
    expect(history(await db.build())?.historical).toBe(true)
    expect(db.trace.filter(value => value === "same-session")).toHaveLength(1)
    expect(db.trace.filter(value => value === "local-graph")).toHaveLength(2)
    expect(db.trace.filter(value => value === "cross-graph")).toHaveLength(7)
    expect(mocks.eligibleSource).toHaveBeenCalledTimes(12)
  })

  it("does not freeze empty history when a certified graph source is temporarily locked", async () => {
    const options = { local, sourceLockBusy: true }
    const db = fixture(options)
    expect(history(await db.build())?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(objectiveEvents(db)).toEqual([])
    expect(db.trace).toContain("source-proof")
    expect(db.trace).not.toContain("cross-graph")
    options.sourceLockBusy = false
    expect(history(await db.build())?.historical).toBe(true)
    expect(objectiveEvents(db)).toHaveLength(1)
  })

  it.each<GraphRead>(["missing-item", "missing-snapshot", "missing-state", "evidence-error", "owner-error", "unprojectable"])(
    "keeps cold capture retryable when exact source proof leads to an unavailable graph (%s)", async crossGraph => {
      const options: Options = { local, crossGraph }
      const db = fixture(options)
      const fallback = await db.build()
      expect(history(fallback)?.historical).toBeUndefined()
      expect(history(fallback)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
      expect(db.trace).toEqual(expect.arrayContaining(["certificate", "source-proof", "projection", "cross-graph"]))
      expect(objectiveEvents(db)).toEqual([])
      expect(db.outboxes).toHaveLength(1)

      delete options.crossGraph
      expect(history(await db.build())?.historical).toBe(true)
      expect(objectiveEvents(db)).toHaveLength(1)
      expect(db.outboxes).toHaveLength(2)
    },
  )

  it("can persist an empty Objective outcome for a successfully loaded empty graph", async () => {
    const db = fixture({ local, crossGraph: "empty" })
    expect(history(await db.build())?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(db.trace).toContain("cross-graph")
    expect(objectiveEvents(db).map(event => event.payload)).toEqual([expect.objectContaining({ outcomes: [] })])
    expect(db.outboxes).toHaveLength(2)
  })

  it("continues ordinary same-Session context when its own native ordering cannot be verified", async () => {
    const db = fixture({ local, localWitnessMissing: true })
    const built = await db.build()
    expect(history(built)?.historical).toBeUndefined()
    expect(history(built)?.turns).toHaveLength(1)
    expect(mocks.certificate).not.toHaveBeenCalled()
    expect(objectiveEvents(db)).toEqual([])
  })

  it.each<Options>([
    { failRelease: true, cert: () => undefined },
    { failRollbackTo: "throw", cert: () => undefined },
    { failRollbackTo: "wrong-command", cert: () => undefined },
  ])("keeps only local context when outer recovery safely rolls back a failed inner savepoint (%j)", async options => {
    const db = fixture({ ...options, local })
    await expect(db.build()).resolves.toBeDefined()
    expect(db.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT root_history_certified_read_"))).toBe(true)
    expect(objectiveEvents(db)).toEqual([])
  })

  it("fails context and discards the connection when COMMIT reports ROLLBACK", async () => {
    const db = fixture({ local, commit: "rolled-back" })
    await expect(db.build()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.calls.slice(-2).map(call => call.sql)).toEqual(["COMMIT", "ROLLBACK"])
    expect(db.release).toHaveBeenCalledWith(true)
    expect(db.events).toEqual([])
    expect(db.outboxes).toEqual([])
  })

  it("fails on a lost COMMIT acknowledgement and replays the retained snapshot on rebuild", async () => {
    let covered = true
    const db = fixture({ local, commit: "lost-ack", cert: () => covered ? certificate : undefined })
    await expect(db.build()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.release).toHaveBeenCalledWith(true)
    const [saved] = objectiveEvents(db)
    expect(saved).toBeDefined()
    covered = false
    db.trace.length = 0
    expect(history(await db.build())?.historical).toBe(true)
    expect(objectiveEvents(db)).toEqual([saved])
    expect(db.trace).toEqual(["same-session", "local-graph"])
  })
})

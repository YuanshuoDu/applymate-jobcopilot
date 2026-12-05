import type pg from "pg"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { evaluateTaskGraphObjectiveCoverage } from "../planning/task-graph-objective-coverage.js"
import { appendTaskGraphProposal, createInitialTaskGraphState } from "../planning/task-graph.js"
import {
  evaluateTaskGraphVerification, TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
  TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2, validateTaskGraphVerificationContract, type TaskGraphVerificationContract,
} from "../planning/task-graph-verification.js"
import type { TaskGraphCommandPort, TaskGraphCurrentNode } from "../subagents/task-graph-command-port.js"
import { ROLE_RESULT_SCHEMA, validateRoleResult } from "../subagents/role-results.js"
import { taskGraphResultDigest } from "../subagents/task-graph-pg-verification.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "../subagents/task-graph-verification-report.js"
import { projectValidatedRoleResult } from "../subagents/task-graph-result-projection.js"
import { createTaskGraphPlanningTool } from "../tools/planning-executors.js"
import { buildModelRequest } from "../turns/turn-engine-messages.js"
import { resolveRootTaskVerificationRequirements } from "./root-task-objective.js"
import { deriveRootTaskHistoryPassedCriteria } from "./root-task-history-passed-criteria.js"
import type { RootTaskHistoryNodeLesson } from "./root-task-history-lesson-schema.js"
import type { LoadedRootTaskHistoryGraphProjection } from "./root-task-history-lesson-projection.js"
import type { RootTaskHistorySafeNode } from "./root-task-history-candidate-codec.js"
import { readRootTaskHistorySteerEvidence } from "./root-task-history-steer-evidence.js"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN } from "./root-task-history-origin.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildCanonicalRootTaskHistoryContext } from "../canonical-turn-root-task-history.js"
import { createPgInputClaimStore } from "./input-claim-store.js"
import { StepContextBuilder, type StepContext, type StepContextRequest } from "./step-context-builder.js"
import { createPgDirectRootTaskHistoryStore } from "./root-task-history-direct-store.js"
import { ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE } from "./root-task-history-objective-snapshot.js"
import { rootTaskHistoryObjectiveCountsKey } from "./root-task-history-objective-snapshot-counts.js"
import { ROOT_TASK_HISTORY_SESSION_AUTHORIZATION_EVENT_TYPE } from "./root-task-history-session-memory.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { issueNativeQuestionControlReceipt } from "../turns/native-question-attestation.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, parseTurnQuestionArguments } from "../turns/turn-question-contract.js"
import { issueObjectiveLocationQuestion, readObjectiveLocationQuestionProof } from "../turns/turn-question-objective-location-choice.js"
import { TURN_QUESTION_PLANNING_SCHEMA_VERSION, type TurnQuestionPlanningReceipt } from "../turns/turn-question-planning-contract.js"
import { questionId, questionItemId, type TurnQuestionQueryClient } from "../turns/turn-question-store-guards.js"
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
function explicitHistoryScope(sourceInput = explicitInput) {
  return rootTaskHistoryEligibleScopeKey({ semanticsVersion: explicitVersion, canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN,
    objectiveDigest: rootTaskHistoryObjectiveDigest(sourceInput, objective)!, scheduledCriteria: null })
}
const explicitScopeKey = explicitHistoryScope()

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

function sameSessionPage(local: Tuple | undefined, turnInput?: typeof explicitInput): readonly Row[] {
  return [{
    ...(local ? richRow(local, "30", turnInput ? { input: turnInput, turnExecutionMode: "canonical_task_graph" } : {}) : {}),
    isPageWatermark: !local, pageRawRowCount: local ? 1 : 0, pageSentinelCount: 1, pageServerEncoding: "UTF8",
    pageCursorSequence: local ? "30" : null, pageCursorTurnId: local?.turnId ?? null,
    pageCursorTerminalEventId: local?.terminalEventId ?? null, pageCursorXid8: null, pageCursorWitnessEventId: null,
  }]
}

type GraphRead = "missing-item" | "missing-snapshot" | "missing-state" | "evidence-error" | "owner-error" | "unprojectable" | "empty"

type SourceLocation = {
  tuple: Tuple
  mark: Row
  omitOwnedTerminal?: boolean
  read(sql: string, args: readonly unknown[]): readonly Row[] | undefined
}

type Options = {
  sourceLocation?: SourceLocation
  unprovedSourceTurns?: ReadonlySet<string>
  explicit?: boolean
  explicitSourceInput?: typeof explicitInput
  graphProjection?: (turnId: string) => LoadedRootTaskHistoryGraphProjection
  acceptedSteer?: boolean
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
  const sourceInput = options.explicitSourceInput ?? explicitInput
  const windowCertificate = options.explicit ? explicitCertificate : certificate
  const windowScope = options.explicit ? explicitHistoryScope(sourceInput) : scopeKey
  const steer = options.acceptedSteer ? scopedSteerReceipt() : undefined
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
      ? { input: sourceInput, turnExecutionMode: "canonical_task_graph" } : {})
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
    if (sql.includes('FROM "agent_inputs"') && sql.includes("LIMIT 65 FOR SHARE")) {
      return reply(steer ? [steer.input] : [])
    }
    if (sql.includes('AS "acceptedEventId"')) return reply(steer ? [steer.event] : [])
    if (sql.includes('FROM "agent_inputs"') || sql.includes('outbox."idempotencyKey" AS "outboxIdempotencyKey"')) {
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
        status: "in_progress", source: "user", input: options.currentInput ?? (options.explicit ? sourceInput : objective),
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
    if (sql.includes('AS "retainedSourceSessionId"')) {
      trace.push("replay-source")
      const source = tuples.find(value => value.turnId === args[0])
      if (!source) return reply([])
      expect(args).toEqual([source.turnId, source.rootTaskId, source.userId, currentSession, source.witnessEventId, source.xid8])
      return reply([{ retainedSourceSessionId: source.sessionId, retainedTerminalEventId: source.terminalEventId }])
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
    if (sql.startsWith("WITH owned_terminal AS")) {
      trace.push("terminal-location-proof")
      const source = tuples.find(value => value.turnId === args[2])!
      expect(args.slice(0, 8)).toEqual([source.sessionId, source.userId, source.turnId, source.rootTaskId,
        source.terminalEventId, source.witnessEventId, source.xid8, "9007199254740993"])
      if (options.unprovedSourceTurns?.has(source.turnId)) return reply([])
      const location = options.sourceLocation
      const mark = location?.tuple.turnId === source.turnId ? location.mark : { userId: source.userId, sessionId: source.sessionId,
        turnId: source.turnId, rootTaskId: source.rootTaskId, expected: null, stepId: null, toolCallId: null }
      return reply(location?.tuple.turnId === source.turnId && location.omitOwnedTerminal ? [] : [{ ...mark, locationSteers: [] }])
    }
    if (sql.includes('AS "planningSequence"')) trace.push("source-location-issuance")
    const sourceLocationRows = options.sourceLocation?.read(sql, args)
    if (sourceLocationRows) return reply(sourceLocationRows)
    if (sql.includes("page_meta") && !sql.includes('event."sessionId" <> $1')) {
      if (options.failLocalRead) throw new Error("local row busy")
      trace.push("same-session")
      return reply(sameSessionPage(options.local, options.explicitSourceInput))
    }
    if (sql.includes("page_meta") && sql.includes('event."sessionId" <> $1')) {
      trace.push("legacy-directory")
      return reply(sameSessionPage(undefined))
    }
    if (sql.startsWith("WITH current_step AS (") && sql.includes('AS "askOrdinal"')) {
      expect(args.slice(0, 9)).toEqual([currentSession, currentTurn, input.rootTaskId, userId, input.stepId, ownerId,
        input.lease.leaseVersion, OBJECTIVE_ANALYST_LOCATION_PURPOSE, "agent.plan.objective_location_question"])
      expect(args).toHaveLength(10)
      expect(args[9]).toBeGreaterThan(0)
      return reply([{ currentOrdinal: 8, turnRevision: 4, stepId: null, toolCallId: null, askOrdinal: null,
        askStatus: null, askAttempt: null, expected: null }])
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
    if (options.graphProjection) return options.graphProjection(loaded.item.turnId)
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
    historical?: true; advisoryOnly: true; notCurrentEvidence: true
    turns: Array<{ nodes: RootTaskHistorySafeNode[] }>
  } | undefined
}

function objectiveEvents(db: ReturnType<typeof fixture>): Row[] {
  return db.events.filter(event => event.type === ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_EVENT_TYPE)
}

function expectOnlySavedSourceLookups(db: ReturnType<typeof fixture>, savedTurnIds: readonly string[]) {
  expect(db.calls.filter(call => call.sql.includes('AS "retainedSourceSessionId"')).map(call => call.args[0])).toEqual(savedTurnIds)
  expect(db.trace.filter(label => ["directory", "certificate", "epoch-stamp", "cross-graph"].includes(label))).toEqual([])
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
    expect(mocks.eligibleSource).toHaveBeenCalledOnce()
    expect(mocks.eligibleSource).toHaveBeenCalledWith(expect.anything(),
      { userId: "owner", sessionId: "prior-session", turnId: "turn-0", rootTaskId: "root-0" }, expect.anything(), 3)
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
    db.trace.length = 0
    expect((await db.build(mode)).canonicalJson).toBe(cold.canonicalJson)
    expectOnlySavedSourceLookups(db, ["turn-0"])
    expect(objectiveEvents(db)).toEqual([captured])

    db.consent.agentTaskHistoryMemoryEnabled = false
    db.trace.length = 0
    const revoked = await db.build(mode)
    expect(history(revoked)?.historical).toBeUndefined()
    expect(history(revoked)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(db.trace).toEqual(["same-session", "local-graph", "live-consent"])
    expectOnlySavedSourceLookups(db, ["turn-0"])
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


const currentFinding = { id: "current-finding", check: { kind: "finding_count_gte", minimum: 1 } } as const
const historicalEvidenceCount = { id: "independent-reads", check: { kind: "evidence_count_gte", minimum: 2 } } as const

function verifiedObjectiveInput(minimum = 1) {
  return { ...explicitInput, verificationRequirements: {
    schemaVersion: "agent-harness.v2.objective-requirements.v1",
    requirements: [{ ...currentFinding, check: { ...currentFinding.check, minimum } }],
  } }
}

function scopedSteerReceipt() {
  const id = "accepted-steer", clientMessageId = "steer-message", itemId = "steer-item", sequence = "11"
  const content = [{ type: "text", text: "Narrow the search to Dublin roles" }]
  const disposition = "steered", source = "user", delivery = "steer"
  const now = input.now
  return {
    input: { id, userId, sessionId: currentSession, targetTurnId: currentTurn, clientMessageId, delivery, status: "consumed",
      content, acceptedSequence: sequence, consumedByStepId: "earlier-step", consumedAt: now, cancelledAt: null, createdAt: now },
    event: {
      acceptedEventId: "exact-steer-event", acceptedEventSessionId: currentSession, acceptedEventTurnId: currentTurn,
      acceptedEventItemId: itemId, acceptedTaskId: null, acceptedEventSequence: sequence, acceptedType: "input.accepted",
      acceptedActor: "user", acceptedCorrelationId: currentTurn, acceptedEventCausationId: null,
      acceptedEventIdempotencyKey: "input.accepted:accepted-steer",
      acceptedPayload: { inputId: id, clientMessageId, delivery, disposition, source }, acceptedEventCreatedAt: now,
      acceptedItemId: itemId, acceptedItemSessionId: currentSession, acceptedItemTurnId: currentTurn, acceptedItemStepId: null,
      acceptedItemTaskId: null, acceptedItemType: "user_message", acceptedItemStatus: "completed",
      acceptedItemContent: { clientMessageId, disposition, parts: content, source }, acceptedItemCreatedAt: now, acceptedItemUpdatedAt: now,
    },
  }
}

function analystContract(criteria: TaskGraphVerificationContract["criteria"]): TaskGraphVerificationContract {
  const parsed = validateTaskGraphVerificationContract({ schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria }, "analyst")
  if (!parsed.ok) throw new Error("invalid test contract")
  return parsed.contract
}
function analystEvidence(tag: string, independentRead: boolean) {
  const jobId = `job-${tag}`
  const evidenceIds = [`read:job:${jobId}`, ...(independentRead ? [`read:persona:evidence-${tag}`] : [])]
  return {
    schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "analyst" as const,
    findings: [{ jobId, score: 7, evidenceIds }], evidenceIds,
  }
}
function evidenceCheckFromRequest(request: HarnessModelRequest) {
  for (const part of request.messages.flatMap(message => message.content)) {
    if (part.type !== "text" || !part.text.startsWith("[harness context layer=tool_observation ")) continue
    const value = JSON.parse(part.text.slice(part.text.indexOf("\n") + 1)) as {
      kind: string; historical: boolean; advisoryOnly: boolean; notCurrentEvidence: boolean
      turns: { nodes: { lesson?: RootTaskHistoryNodeLesson }[] }[]
    }
    if (value.kind !== "root_task_history" || !value.historical || !value.advisoryOnly || value.notCurrentEvidence !== true) continue
    const criteria = value.turns.flatMap(turn => turn.nodes.flatMap(node => node.lesson?.passedCriteria ?? []))
    const verified = criteria.find(({ check }) => check.role === "analyst" && check.kind === "evidence_count_gte")
    if (verified?.check.kind === "evidence_count_gte") return { kind: verified.check.kind, minimum: verified.check.minimum } as const
  }
  return undefined
}

const wideLocationCheck = { id: "where", check: { kind: "candidate_location_in", locations: ["berlin", "dublin"] } } as const
const wideObjectiveInput = { ...explicitInput, verificationRequirements: {
  schemaVersion: "agent-harness.v2.objective-requirements.v2",
  requirements: [{ ...wideLocationCheck, check: { ...wideLocationCheck.check, locations: ["Dublin", "Berlin"] } }],
} }

async function planFromRealBuilder(context: StepContext, wideLocation = false) {
  const { sessionId, turnId, userId } = input.lease, { stepId, rootTaskId } = input
  const scope = { userId }
  const templates = {
    analyst: { role: "analyst", taskType: "job_analysis", allowedActions: ["jobs.read"] },
    ...(wideLocation ? { scout: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.discover"] } } : {}),
  } as const
  const readyTaskId = wideLocation ? "fresh-current-scout" : "fresh-current-analyst"
  const requirements = resolveRootTaskVerificationRequirements(wideLocation ? wideObjectiveInput : verifiedObjectiveInput())
  expect(requirements.status).toBe("valid")
  let plannedContract: TaskGraphVerificationContract | undefined
  const port: TaskGraphCommandPort = {
    async readCurrent() { throw new Error("unexpected plan read") },
    async appendAndSchedule() { throw new Error("unexpected legacy append") },
    async appendAndScheduleWithReconciliation(input) {
      expect(input.scope).toMatchObject({ userId, sessionId, turnId, rootTaskId })
      const planned = appendTaskGraphProposal(createInitialTaskGraphState(), input.proposal, {
        registeredTemplateIds: new Set(Object.keys(templates)), maxNodes: 8, maxDepth: 3,
      })
      if (!planned.ok) throw new Error(planned.error.message)
      expect(evaluateTaskGraphObjectiveCoverage(requirements, planned.addedNodes, templates, rootTaskId).status).toBe("covered")
      plannedContract = planned.addedNodes.find(node => node.templateId === "analyst")?.verification
      return { status: "accepted", revision: planned.state.revision, nodes: planned.addedNodes.map(node => ({
        key: node.key, taskId: `fresh-current-${node.templateId}`, status: "queued",
      })), readyTaskIds: [readyTaskId] }
    },
  }
  const tool = createTaskGraphPlanningTool({
    commandPort: port, templates, verificationRequirements: requirements, turnLeaseOwner: ownerId, turnLeaseVersion: 1,
    parentLeaseOwner: ownerId, parentAttemptCount: () => 1,
  })
  const model: ModelAdapter = {
    id: "objective-history-fixture",
    profile: {
      provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false,
      supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
      supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
      maxContextTokens: null, maxOutputTokens: null, costClass: "low",
    },
    async *stream(request) {
      const historicalCheck = evidenceCheckFromRequest(request)
      const criteria = historicalCheck ? [currentFinding, { id: historicalEvidenceCount.id, check: historicalCheck }] : [currentFinding]
      const scout = wideLocation ? [{ key: "fresh-scout", templateId: "scout", goal: objective.goal,
        successCriteria: objective.successCriteria, dependsOn: [], verification: {
          schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2, role: "scout", criteria: [wideLocationCheck],
        } }] : []
      yield { type: "tool_call_completed", name: tool.name, callId: "fixture-plan-call", arguments: { expectedRevision: 0, nodes: [...scout, {
        key: "fresh-analyst", templateId: "analyst", goal: objective.goal, successCriteria: objective.successCriteria,
        dependsOn: wideLocation ? ["fresh-scout"] : [], verification: analystContract(criteria),
      }] } }
    },
  }
  const signal = new AbortController().signal
  const request = buildModelRequest({ context, model, tools: [{ name: tool.name, inputSchema: tool.inputSchema }],
    sessionId, turnId, stepId, userId, taskId: rootTaskId, rootTaskId, signal })
  expect(JSON.stringify(request.messages)).not.toContain("old-private-source")
  for await (const event of model.stream(request)) {
    if (event.type !== "tool_call_completed" || event.name !== "agent.plan") throw new Error("expected an Analyst proposal")
    const scheduled = await tool.execute({ scope, sessionId, turnId, stepId, toolCallId: event.callId, taskId: rootTaskId, rootTaskId,
      signal, remainingTurnSteps: 3, capabilities: ["canManageChildren"], reportProgress: async () => {} }, event.arguments)
    expect(scheduled).toMatchObject({ status: "accepted", readyTaskIds: [readyTaskId] })
  }
  if (!plannedContract) throw new Error("no verified plan")
  return { plannedContract, request }
}


type HistoryNode = Pick<TaskGraphCurrentNode, "templateId" | "status" | "resultProjection">

function historyGraph(nodes: readonly HistoryNode[], nodeLessons?: readonly (RootTaskHistoryNodeLesson | undefined)[]): LoadedRootTaskHistoryGraphProjection {
  return { taskGraph: { revision: 1, nodes: nodes.map((node, index) => ({
    ...node, key: `node-${index}`, taskId: `task-${index}`, goal: "Historical work",
    successCriteria: [], dependsOn: [], readiness: "terminal", resultSummary: null, failureReason: null,
  })) }, sourceNodeOrdinals: nodes.map((_, index) => index + 1),
    ...(nodeLessons ? { nodeLessons } : {}) }
}

function scoutProjection(count: number, dependencyCandidates?: readonly { jobId: string; evidenceIds: string[] }[]) {
  const candidates = Array.from({ length: count }, (_, index) => ({
    jobId: `prior-private-scout-${index}`, evidenceIds: [`prior-scout-evidence-${index}`], ...dependencyCandidates?.[index],
    source: "greenhouse", url: "https://local-fixture.invalid/prior-job",
  }))
  return projectValidatedRoleResult(validateRoleResult({
    schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates,
    evidence: candidates.map(candidate => ({ id: candidate.evidenceIds[0], kind: "job", ref: candidate.jobId, source: "fixture" })),
    summary: "Private historical Scout output",
  }, "scout"))
}

function verifiedPriorGraph(withScoutDependency: boolean, minimum: number = historicalEvidenceCount.check.minimum, scoutCount = 5) {
  const findings = Array.from({ length: 6 }, (_, index) => ({ jobId: `old-private-source-${index}`, score: 7,
    evidenceIds: [`read:job:old-private-source-${index}`] }))
  const evidenceIds = findings.flatMap(finding => finding.evidenceIds)
  const dependency = { id: "in-scout", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: "node-0" } } as const
  const independent = { ...historicalEvidenceCount, check: { ...historicalEvidenceCount.check, minimum } }
  const criterion = withScoutDependency ? dependency : independent
  const candidates = findings.map(({ jobId, evidenceIds }) => ({ jobId, evidenceIds }))
  const dependencies = withScoutDependency ? new Map([["node-0", {
    schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout" as const, candidates, evidenceIds,
  }]]) : undefined
  const evaluation = evaluateTaskGraphVerification(analystContract([criterion]), {
    schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "analyst", findings, evidenceIds,
  }, dependencies)
  expect(evaluation.status).toBe("passed")
  const structuredResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings,
    evidence: findings.map(finding => ({ id: finding.evidenceIds[0], kind: "job", ref: finding.jobId, source: "fixture" })),
    summary: "Private historical Analyst output" }
  const validated = validateRoleResult(structuredResult, "analyst")
  const report = { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, ...evaluation, evidenceDigest: "a".repeat(64),
    resultDigest: taskGraphResultDigest(validated) }
  const proofInput = { role: "analyst", templateId: "analyst", taskRole: "analyst", verificationRole: "analyst",
    verificationDisposition: "typed", status: "completed", failureReason: null, attemptCount: 1,
    isRepair: false, isNative: false, criterionIds: [criterion.id], currentReport: report, persistedReport: report,
    structuredResult, checkDescriptors: [withScoutDependency
      ? { role: "analyst", kind: dependency.check.kind, dependencyNodeOrdinal: 1 } as const
      : { role: "analyst", ...independent.check } as const] }
  const passedCriteria = deriveRootTaskHistoryPassedCriteria(proofInput)
  expect(passedCriteria).toHaveLength(1)
  expect(deriveRootTaskHistoryPassedCriteria({ ...proofInput, persistedReport: { ...report, resultDigest: "f".repeat(64) } })).toBeUndefined()
  const scoutNode = { templateId: "scout", status: "completed" } as const
  return historyGraph([
    { ...scoutNode, resultProjection: withScoutDependency ? scoutProjection(candidates.length, candidates) : scoutProjection(scoutCount) },
    { templateId: "analyst", status: "completed", resultProjection: projectValidatedRoleResult(validated) },
    { ...scoutNode, resultProjection: scoutProjection(0) },
    scoutNode,
    { ...scoutNode, resultProjection: scoutProjection(1) },
  ], [undefined, { ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true,
    nodeOrdinal: 2, criterionFailures: [], passedCriteria }, undefined, undefined, undefined])
}


const mixedLocal = tuple(200, { sessionId: currentSession, xid8: "301" })
const priorLessonEnvelope = { ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true } as const
type MixedHistoryOptions = Options & {
  localNodes?: number; older?: "failed-check" | "passed-repair"; verified?: boolean; withScoutDependency?: boolean
}

function mixedHistory(options: MixedHistoryOptions = {}) {
  const { localNodes = 1, older, verified = true, withScoutDependency = false, ...fixtureOptions } = options
  const tuples = [tuple(0, { sessionId: "prior-latest" }), tuple(1, { sessionId: "prior-next" }),
    tuple(2, { sessionId: "prior-verified" })]
  return fixture({
    explicit: true, explicitSourceInput: verifiedObjectiveInput(), tuples, local: mixedLocal,
    graphProjection(turnId) {
      if (turnId === mixedLocal.turnId) {
        return historyGraph(Array.from({ length: localNodes }, () => ({ templateId: "cover_letter_writer", status: "failed" })))
      }
      if (turnId === (fixtureOptions.tuples?.[2]?.turnId ?? "turn-2") && verified) return verifiedPriorGraph(withScoutDependency)
      if (turnId !== "turn-0") return historyGraph([{ templateId: "analyst", status: "failed" }])
      if (older) {
        const failed: RootTaskHistoryNodeLesson = { ...priorLessonEnvelope, nodeOrdinal: 1,
          criterionFailures: [{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met" }] }
        const node = { templateId: "analyst", status: "failed" } as const
        return older === "failed-check" ? historyGraph([node], [failed])
          : historyGraph([node, { ...node, status: "completed" }], [failed, {
            ...priorLessonEnvelope, nodeOrdinal: 2, criterionFailures: [],
            successfulRepairs: [{ targetNodeOrdinal: 1, targetCriterionOrdinals: [1], status: "passed" }],
          }])
      }
      return historyGraph(Array.from({ length: 4 }, () => ({ templateId: "scout", status: "interrupted" })))
    },
    ...fixtureOptions,
  })
}

function reopenedHistory(db: ReturnType<typeof fixture>, options: MixedHistoryOptions = {}) {
  const reopened = mixedHistory({ ...options, stamp: () => undefined, cert: () => undefined })
  reopened.events.push(...structuredClone(db.events))
  reopened.outboxes.push(...structuredClone(db.outboxes))
  return reopened
}

const verifiedReportedOutputs = [
  { role: "analyst", findingCount: 6, resultStatus: "completed" },
  { role: "scout", candidateCount: 5, resultStatus: "completed" },
  { role: "scout", candidateCount: 0, resultStatus: "completed" },
] as const

it("keeps exact source input private while capturing verified counts in the real request", async () => {
  const marker = "synthetic-private-exact-input-9c52"
  const sourceInput = { ...verifiedObjectiveInput(), privateFixtureMarker: marker }
  const db = mixedHistory({ projection: row => [{ ...row, input: sourceInput }] })
  const context = await db.build("certified-explicit")
  const events = objectiveEvents(db)
  expect(events).toHaveLength(2)
  expect(events[1]?.payload).toMatchObject({ entries: expect.arrayContaining([
    expect.objectContaining({ role: "scout", count: 5 }),
    expect.objectContaining({ role: "analyst", count: 6 }),
    expect.objectContaining({ role: "scout", count: 0 }),
  ]) })
  const { request } = await planFromRealBuilder(context)
  expect(JSON.stringify({ request, events, outboxes: db.outboxes })).not.toContain(marker)
  expect(db.calls.some(call => call.sql.includes("WITH bounded_witnesses AS MATERIALIZED"))).toBe(true)
  expect(db.trace).not.toContain("legacy-directory")
})

it("does not admit malformed exact source requirements or use the broad reader", async () => {
  const malformed = { ...verifiedObjectiveInput(), verificationRequirements: { schemaVersion: "invalid", requirements: [] } }
  const db = mixedHistory({ projection: row => [{ ...row, input: malformed }] })
  const context = await db.build("certified-explicit")
  expect(history(context)?.historical).toBeUndefined()
  expect(db.trace).toContain("projection")
  expect(db.trace).not.toContain("legacy-directory")
  expect(db.trace).not.toContain("cross-graph")
  expect(JSON.stringify({ events: db.events, outboxes: db.outboxes })).not.toContain("invalid")
})

function expectSavedLesson(db: ReturnType<typeof fixture>, allSourceNodes = false) {
  const events = objectiveEvents(db)
  expect(events).toHaveLength(2)
  const [base, counts] = events
  expect(base?.idempotencyKey).toMatch(/:v2$/)
  expect(base?.payload).toMatchObject({ userId, sessionId: currentSession, consentVersion: 4,
    canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, outcomes: [
      { sourceTurnId: "turn-0", terminalXid8: "300" },
      { sourceTurnId: "turn-2", terminalXid8: "298", sourceNodeOrdinals: allSourceNodes ? [1, 2, 3, 4, 5] : [1, 2, 3, 4], nodeLessons: [
        null, { nodeOrdinal: 2, passedCriteria: [
          { criterionOrdinal: 1, status: "passed", check: { role: "analyst", ...historicalEvidenceCount.check } },
        ] }, null, null, ...(allSourceNodes ? [null] : []),
      ] },
    ] })
  expect(counts?.idempotencyKey).toBe(rootTaskHistoryObjectiveCountsKey(String(base!.id)))
  expect(counts?.payload).toMatchObject({ snapshotEventId: base!.id, entries: [
    { outcomePosition: 2, nodeOrdinal: 1, role: "scout", count: 5, resultStatus: "completed" },
    { outcomePosition: 2, nodeOrdinal: 2, role: "analyst", count: 6, resultStatus: "completed" },
    { outcomePosition: 2, nodeOrdinal: 3, role: "scout", count: 0, resultStatus: "completed" },
    ...(allSourceNodes ? [{ outcomePosition: 2, nodeOrdinal: 5, role: "scout", count: 1, resultStatus: "completed" }] : []),
  ] })
  expect(Buffer.byteLength(JSON.stringify(base!.payload), "utf8") + Buffer.byteLength(JSON.stringify(counts!.payload), "utf8"))
    .toBeLessThanOrEqual(8 * 1024)
  for (const event of [base!, counts!]) expect(db.outboxes).toContainEqual(expect.objectContaining({
    topic: "agent.events", aggregateId: currentSession, idempotencyKey: `agent-event:${event.id}`,
  }))
}

describe("certified memory in the final explicit Objective request", () => {
  const mode = "certified-explicit"

  it("uses the retained lesson alongside the newest same-Session outcome on capture and reconnect", async () => {
    const db = mixedHistory()
    const cold = await db.build(mode)
    expectSavedLesson(db)
    const visible = history(cold)!
    expect(visible).toMatchObject({ advisoryOnly: true, notCurrentEvidence: true, historical: true })
    expect(visible.turns).toHaveLength(2)
    expect(visible.turns[0]?.nodes).toEqual([{ taskKind: "writer", status: "failed" }])
    const olderNodes = visible.turns[1]!.nodes
    expect(olderNodes.map(node => node.reportedOutput)).toEqual([...verifiedReportedOutputs, undefined])
    expect(olderNodes.map(({ taskKind, status }) => [taskKind, status])).toEqual([
      ["analyst", "completed"], ["scout", "completed"], ["scout", "completed"], ["scout", "completed"],
    ])
    expect(olderNodes[0]?.lesson).toMatchObject({ ...priorLessonEnvelope, nodeOrdinal: 2, passedCriteria: [
      { criterionOrdinal: 1, status: "passed", check: { role: "analyst", ...historicalEvidenceCount.check } },
    ] })
    const savedEvents = structuredClone(db.events), savedOutboxes = structuredClone(db.outboxes)
    db.trace.length = 0
    expect((await db.build(mode)).canonicalJson).toBe(cold.canonicalJson)
    expectOnlySavedSourceLookups(db, ["turn-0", "turn-2"])
    expect(db.events).toEqual(savedEvents)
    expect(db.outboxes).toEqual(savedOutboxes)

    const reopened = reopenedHistory(db)
    const replay = await reopened.build(mode)
    expect(replay.canonicalJson).toBe(cold.canonicalJson)
    expectOnlySavedSourceLookups(reopened, ["turn-0", "turn-2"])
    expect(reopened.events).toEqual(db.events)
    expect(reopened.outboxes).toEqual(db.outboxes)

    const { plannedContract, request } = await planFromRealBuilder(replay)
    expect(JSON.stringify(request.messages)).not.toContain("prior-private-scout")
    expect(plannedContract.criteria).toEqual([currentFinding, historicalEvidenceCount])
    expect(evaluateTaskGraphVerification(plannedContract, analystEvidence("current", false)).status).toBe("failed")
    expect(evaluateTaskGraphVerification(plannedContract, analystEvidence("current", true)).status).toBe("passed")
    expect(evaluateTaskGraphVerification(plannedContract, { ...analystEvidence("current", true), findings: [] }).status).toBe("failed")
  })

  it.each(["failed-check", "passed-repair"] as const)("preserves an earlier retained %s", async older => {
    const db = mixedHistory({ older })
    const context = await db.build(mode)
    expectSavedLesson(db, true)
    const turns = history(context)?.turns
    expect(turns?.flatMap(turn => turn.nodes).every(node => !node.lesson?.passedCriteria)).toBe(true)
    const kept = turns?.[1]?.nodes
    expect(kept?.find(node => node.lesson?.nodeOrdinal === 1)?.lesson?.criterionFailures)
      .toEqual([{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met" }])
    if (older === "passed-repair") expect(kept?.find(node => node.lesson?.nodeOrdinal === 2)?.lesson?.successfulRepairs).toEqual([
      { targetNodeOrdinal: 1, targetCriterionOrdinals: [1], status: "passed" },
    ])
  })

  it("keeps the existing selection when the eight-node cap cuts the lesson's required Scout", async () => {
    const db = mixedHistory({ localNodes: 7, withScoutDependency: true })
    const context = await db.build(mode)
    expect(objectiveEvents(db)[0]?.payload).toMatchObject({ outcomes: [
      { sourceTurnId: "turn-0" },
      { sourceTurnId: "turn-2", nodeLessons: expect.arrayContaining([expect.objectContaining({ passedCriteria: [
        { criterionOrdinal: 1, status: "passed", check: { role: "analyst", kind: "findings_from_scout_dependency", dependencyNodeOrdinal: 1 } },
      ] })]) },
    ] })
    const visible = history(context)!
    expect(visible.turns.map(turn => turn.nodes.length)).toEqual([7, 1])
    expect(visible.turns[1]?.nodes).toEqual([{ taskKind: "scout", status: "interrupted" }])
    expect(Buffer.byteLength(JSON.stringify({ id: "root-task-history", content: visible }), "utf8")).toBeLessThanOrEqual(8 * 1024)
  })

  it("preserves ordinary mixed recency when the snapshot has no independently verified passed check", async () => {
    const db = mixedHistory({ verified: false })
    const context = await db.build(mode)
    expect(objectiveEvents(db)[0]?.payload).toMatchObject({ outcomes: [
      { sourceTurnId: "turn-0" }, { sourceTurnId: "turn-1" },
    ] })
    expect(history(context)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed", "interrupted"])
    const { plannedContract } = await planFromRealBuilder(context)
    expect(plannedContract.criteria).toEqual([currentFinding])
  })

  it("keeps a cold opted-out owner on same-Session history", async () => {
    const db = mixedHistory()
    db.consent.agentTaskHistoryMemoryEnabled = false
    const context = await db.build(mode)
    expect(history(context)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(history(context)?.historical).toBeUndefined()
    expect(objectiveEvents(db)).toEqual([])
    expect(db.trace).not.toContain("cross-graph")
  })

  it("keeps saved history out of the request after a real accepted-input scope narrowing", async () => {
    const original = mixedHistory()
    await original.build(mode)
    expectSavedLesson(original)
    const narrowed = reopenedHistory(original, { acceptedSteer: true })
    await expect(readRootTaskHistorySteerEvidence(narrowed.client, { userId }, {
      sessionId: currentSession, turnId: currentTurn, stepId: input.stepId,
      lease: { ownerId, leaseVersion: input.lease.leaseVersion, now: input.now },
    })).resolves.toEqual({ kind: "accepted_steer" })
    const context = await narrowed.build(mode)
    expect(history(context)?.historical).toBeUndefined()
    expect(history(context)?.turns.map(turn => turn.nodes[0]?.status)).toEqual(["failed"])
    expect(narrowed.trace).not.toContain("cross-graph")
    expect(narrowed.events).toEqual(original.events)
    expect(narrowed.outboxes).toEqual(original.outboxes)
  })
})

function answeredSourceTuple(): Tuple {
  const terminalEventId = "source-turn-completed"
  const witnessKey = `root-task-history-chronology-witness:root_terminal:${terminalEventId}:v1`
  return tuple(2, { sessionId: "session", turnId: "turn", rootTaskId: "root", terminalEventId,
    witnessEventId: `agent-root-task-history-chronology-${createHash("sha256").update(witnessKey).digest("hex")}` })
}

async function nativeSourceLocation(source: Tuple, answered = true): Promise<SourceLocation> {
  const { userId, sessionId, turnId, rootTaskId } = source
  const owner = { userId, sessionId, turnId, rootTaskId }
  const stepId = "ask-step", toolCallId = "ask-call", waitId = questionId(owner, stepId, toolCallId)
  const wait = { waitId, questionItemId: questionItemId(waitId), stepId, toolCallId }
  const plan: TurnQuestionPlanningReceipt = { ...wait, schemaVersion: TURN_QUESTION_PLANNING_SCHEMA_VERSION, sessionId, turnId, rootTaskId,
    observedPlanRevision: 2, graphRevisionAtAsk: 3, pendingSteers: [], inputCheckpoint: { throughSequence: "8", consumedInputIds: [] } }
  const request = { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE }, intent = parseTurnQuestionArguments(request)!
  const attestation = issueNativeQuestionControlReceipt({ identity: { ...owner, taskId: rootTaskId, stepId },
    actorRole: "orchestrator", capabilities: ["canManageChildren"], toolName: "agent.ask_user", toolVersion: "1",
    toolCallId, requestInput: request, effectiveInput: request, toolOutput: intent })!.attestation
  const pair = { callItemId: "call-item", resultItemId: "result-item", intent }
  let issuance: Row | undefined
  function read(sql: string, args: readonly unknown[]): readonly Row[] | undefined {
    if (sql.includes('AS "planningSequence"')) return issuance ? [issuance] : []
    if (sql.startsWith('SELECT turn."input"')) return [{ input: wideObjectiveInput, ...objective, attemptCount: 1, inputThroughSequence: "8" }]
    if (sql.startsWith('UPDATE "agent_sessions" AS session')) return [{ eventSequence: "10" }]
    if (sql.startsWith('INSERT INTO "agent_events"')) {
      const [id, sessionId, turnId, itemId, taskId, sequence, type, actor, causationId, idempotencyKey, payload] = args
      issuance = { id, sessionId, turnId, itemId, taskId, sequence, type, actor, correlationId: turnId,
        causationId, idempotencyKey, payload: JSON.parse(String(payload)), planning: plan, planningSequence: "11", published: false }
      return []
    }
    if (sql.includes('AS "turnSource"') && args[0] === sessionId && args[1] === turnId) return []
    if (sql.includes(`AND "type" = 'tool_call'`)) return [{ id: pair.callItemId, userId, status: "completed",
      content: { toolCallId, toolName: "agent.ask_user", toolVersion: "1", status: "completed", errorCode: null, input: request } }]
    if (sql.includes(`AND "type" = 'tool_result'`)) return [{ id: pair.resultItemId, status: "completed",
      content: { toolCallId, output: { question: "[REDACTED]", choices: [] }, errorCode: null, nativeQuestionAttestation: attestation } }]
    return undefined
  }
  const issuer = { query: async (sql: string, args: readonly unknown[]) => ({ rows: read(sql, args) ?? [] }) } as TurnQuestionQueryClient
  const lease = { ...input.lease, ...owner, kind: "turn" as const, taskId: rootTaskId }
  const question = await issueObjectiveLocationQuestion(issuer, lease, plan, pair)
  const selected = question.options.find(option => option.label === "dublin")
  expect(selected).toBeDefined()
  const content = { ...question, questionId: waitId, toolCallId, waitKind: "question", stage: "user_input",
    answer: answered ? selected!.value : null, answerAvailable: answered,
    ...(answered ? { answeredAt: input.now.toISOString() } : {}) }
  expect(await readObjectiveLocationQuestionProof(issuer, owner, wait, pair, content))
    .toMatchObject({ selectedLocation: answered ? "dublin" : null })
  return {
    tuple: source, mark: { ...owner, stepId, toolCallId, expected: true, issued: true, late: false,
      attemptCount: 1, askAttempt: 1, askStatus: "waiting_for_user" },
    read(sql, args) {
      if (sql.startsWith('SELECT "id", "stepId", "taskId"')) {
        expect(args.slice(0, 7)).toEqual([sessionId, turnId, wait.questionItemId, stepId, toolCallId, waitId, rootTaskId])
        return [{ id: wait.questionItemId, stepId, taskId: rootTaskId, type: "question",
          status: answered ? "completed" : "interrupted", revision: 1, content }]
      }
      if (sql.startsWith('SELECT "id" FROM "agent_events"') && sql.includes('"type" = ANY($6::text[])')) {
        expect(args).toEqual([sessionId, turnId, wait.questionItemId, waitId, toolCallId, ["question.answered", "turn.wakeup", "turn.resumed"]])
        return []
      }
      return read(sql, args)
    },
  }
}

it("keeps a completed Dublin answer out of a new broad Objective and its accepted plan", async () => {
  const source = answeredSourceTuple()
  const peers = [tuple(0, { sessionId: "prior-latest" }), tuple(1, { sessionId: "prior-next" })]
  const opts = { explicitSourceInput: wideObjectiveInput, tuples: [...peers, source], sourceLocation: await nativeSourceLocation(source) }
  const db = mixedHistory(opts)
  const cold = await db.build("certified-explicit")
  expect(objectiveEvents(db)[0]?.payload).toMatchObject({ outcomes: peers.map(peer => ({ sourceTurnId: peer.turnId })) })
  expect(db.trace).toContain("source-location-issuance")
  const exactReads = db.calls.filter(call => call.sql.includes("WITH bounded_witnesses AS MATERIALIZED"))
  expect(exactReads).toHaveLength(3)
  expect(exactReads.find(call => call.args[5] === source.rootTaskId)?.args).toEqual([
    currentSession, userId, currentTurn, source.sessionId, source.turnId, source.rootTaskId,
    source.terminalEventId, source.witnessEventId, source.xid8,
  ])
  expect(db.calls.some(call => call.sql.includes('AS "boundTerminalEventId"'))).toBe(false)
  expect(mocks.graph.mock.calls.some(([, scope]) => scope.turnId === source.turnId)).toBe(false)
  const { plannedContract } = await planFromRealBuilder(cold, true)
  expect(plannedContract.criteria).toEqual([currentFinding])
  expect(evaluateTaskGraphVerification(plannedContract, analystEvidence("current", false)).status).toBe("passed")

  const reopened = reopenedHistory(db, opts)
  expect((await reopened.build("certified-explicit")).canonicalJson).toBe(cold.canonicalJson)
  expectOnlySavedSourceLookups(reopened, peers.map(peer => peer.turnId))
})

it("continues within the certified raw window when the first 64 sources do not prove their original scope", async () => {
  const tuples = Array.from({ length: 129 }, (_, index) => tuple(index, { sessionId: `older-${index}` }))
  const match = tuples[64]!, beyondWindow = tuples[128]!
  const unprovedSourceTurns = new Set(tuples.filter(value => value !== match && value !== beyondWindow).map(value => value.turnId))
  const db = mixedHistory({ explicitSourceInput: wideObjectiveInput, tuples, unprovedSourceTurns,
    graphProjection: turnId => turnId === match.turnId ? verifiedPriorGraph(false) : historyGraph([{ templateId: "scout", status: "failed" }]),
  })
  const cold = await db.build("certified-explicit")
  expect(objectiveEvents(db)[0]?.payload).toMatchObject({ outcomes: [{ sourceTurnId: match.turnId }] })
  expect(db.trace.filter(entry => entry === "terminal-location-proof")).toHaveLength(128)
  expect(mocks.graph.mock.calls.filter(([, scope]) => scope.sessionId !== currentSession).map(([, scope]) => scope.turnId)).toEqual([match.turnId])
  expect((await planFromRealBuilder(cold, true)).plannedContract.criteria).toEqual([currentFinding, historicalEvidenceCount])
})

it.each(["answered", "deleted", "foreign", "revoked"] as const)("rechecks source and count eligibility during replay (%s)", async change => {
  const source = answeredSourceTuple(), match = tuple(3, { sessionId: "prior-matching-scope" })
  const matchedCriterion = { ...historicalEvidenceCount, check: { ...historicalEvidenceCount.check, minimum: 3 } }
  const opts = { explicitSourceInput: wideObjectiveInput, tuples: [source, match],
    graphProjection: (turnId: string) => turnId === mixedLocal.turnId
      ? historyGraph([{ templateId: "cover_letter_writer", status: "failed" }])
      : turnId === match.turnId ? verifiedPriorGraph(false, matchedCriterion.check.minimum)
        : verifiedPriorGraph(false, historicalEvidenceCount.check.minimum, 7) }
  const db = mixedHistory({ ...opts, sourceLocation: await nativeSourceLocation(source, false) })
  const cold = await db.build("certified-explicit")
  const [base, sidecar] = objectiveEvents(db)
  expect(base?.payload).toMatchObject({ outcomes: [{ sourceTurnId: source.turnId }, { sourceTurnId: match.turnId }] })
  expect(sidecar?.idempotencyKey).toBe(rootTaskHistoryObjectiveCountsKey(String(base?.id)))
  expect(sidecar?.payload).toMatchObject({ entries: expect.arrayContaining([
    { outcomePosition: 1, nodeOrdinal: 1, role: "scout", count: 7, resultStatus: "completed" },
    { outcomePosition: 2, nodeOrdinal: 1, role: "scout", count: 5, resultStatus: "completed" },
    { outcomePosition: 2, nodeOrdinal: 2, role: "analyst", count: 6, resultStatus: "completed" },
    { outcomePosition: 2, nodeOrdinal: 3, role: "scout", count: 0, resultStatus: "completed" },
  ]) })
  expect(history(cold)?.turns[1]?.nodes.some(node => node.reportedOutput?.role === "scout" && node.reportedOutput.candidateCount === 7))
    .toBe(true)
  expect((await planFromRealBuilder(cold, true)).plannedContract.criteria).toEqual([currentFinding, historicalEvidenceCount])

  const reopened = reopenedHistory(db, {
    ...opts, tuples: change === "deleted" ? [match] : opts.tuples,
    ...(change === "answered" ? { sourceLocation: await nativeSourceLocation(source) } : {}),
    ...(change === "foreign" ? { proof: (candidate: RootTaskHistoryEligibleSourceTuple) => ({ status: "proved" as const,
      source: candidate.turnId === source.turnId ? { ...candidate, userId: "foreign-owner" } : candidate }) } : {}),
  })
  const revoked = change === "revoked"
  if (revoked) reopened.consent.agentTaskHistoryMemoryEnabled = false
  const replay = await reopened.build("certified-explicit")
  expectOnlySavedSourceLookups(reopened, revoked ? [] : [source.turnId, match.turnId])
  if (change === "answered") expect(reopened.trace).toContain("source-location-issuance")
  expect(history(replay)?.turns[0]?.nodes).toEqual([{ taskKind: "writer", status: "failed" }])
  const { plannedContract, request } = await planFromRealBuilder(replay, true)
  const modelText = request.messages.flatMap(message => message.content.flatMap(part => part.type === "text" ? [part.text] : [])).join("\n")
  expect(modelText).not.toContain('"candidateCount":7')
  if (revoked) {
    expect(history(replay)?.historical).toBeUndefined()
    expect(modelText).not.toContain('"reportedOutput"')
    expect(plannedContract.criteria).toEqual([currentFinding])
  } else {
    expect(history(replay)?.turns[1]?.nodes.map(node => node.reportedOutput)).toEqual(verifiedReportedOutputs)
    expect(modelText).toContain('"candidateCount":5')
    expect(modelText).toContain('"findingCount":6')
    expect(modelText).toContain('"candidateCount":0')
    expect(plannedContract.criteria).toEqual([currentFinding, matchedCriterion])
    expect(evaluateTaskGraphVerification(plannedContract, analystEvidence("current", true)).status).toBe("failed")
  }
  expect(reopened.events).toEqual(db.events)
  expect(reopened.outboxes).toEqual(db.outboxes)
})

it.each([true, false])("retains another independently proved broad source when the narrowed source proof is available=%s", async available => {
  const narrowed = answeredSourceTuple()
  const matched = tuple(3, { sessionId: "prior-matching-scope" })
  const peers = [tuple(0, { sessionId: "prior-latest" }), tuple(1, { sessionId: "prior-next" })]
  const matchedCriterion = { ...historicalEvidenceCount, check: { ...historicalEvidenceCount.check, minimum: 3 } }
  const graphProjection = (turnId: string): LoadedRootTaskHistoryGraphProjection => {
    if (turnId === narrowed.turnId) return verifiedPriorGraph(false, historicalEvidenceCount.check.minimum, 7)
    if (turnId === matched.turnId) return verifiedPriorGraph(false, matchedCriterion.check.minimum)
    if (turnId === mixedLocal.turnId) return historyGraph([{ templateId: "cover_letter_writer", status: "failed" }])
    return historyGraph([{ templateId: "scout", status: "interrupted" }])
  }

  const opts = { explicitSourceInput: wideObjectiveInput, graphProjection, tuples: [...peers, narrowed, matched],
    sourceLocation: { ...await nativeSourceLocation(narrowed), omitOwnedTerminal: !available } }
  const db = mixedHistory(opts)
  const cold = await db.build("certified-explicit")
  expect(objectiveEvents(db)[0]?.payload).toMatchObject({
    outcomes: [{ sourceTurnId: peers[0]!.turnId }, { sourceTurnId: matched.turnId }],
  })
  const { plannedContract, request } = await planFromRealBuilder(cold, true)
  const modelText = request.messages.flatMap(message => message.content.flatMap(part => part.type === "text" ? [part.text] : [])).join("\n")
  expect(modelText).not.toContain('"candidateCount":7')
  expect(modelText).toContain('"candidateCount":5')
  expect(modelText).toContain('"findingCount":6')
  expect(modelText).toContain('"candidateCount":0')
  expect(plannedContract.criteria).toEqual([currentFinding, matchedCriterion])
  expect(evaluateTaskGraphVerification(plannedContract, analystEvidence("current", true)).status).toBe("failed")
  const reopened = reopenedHistory(db, opts)
  expect((await reopened.build("certified-explicit")).canonicalJson).toBe(cold.canonicalJson)
  expectOnlySavedSourceLookups(reopened, [peers[0]!.turnId, matched.turnId])

  const disabled = mixedHistory(opts)
  const localOnly = await disabled.build("certified-explicit", false)
  expect(history(localOnly)?.historical).toBeUndefined()
  expect(objectiveEvents(disabled)).toEqual([])
  expect(disabled.trace).not.toContain("terminal-location-proof")
})

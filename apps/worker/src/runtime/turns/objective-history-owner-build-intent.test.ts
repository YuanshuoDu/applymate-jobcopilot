import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"
import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC as INTENT_TOPIC } from "../../queue/root-task-history-eligible-owner-build-intent.js"
import {
  parseRootTaskHistoryEligibleOwnerBuildJobData, restoreRootTaskHistoryEligibleOwnerBuildJobBinding,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2,
} from "../../queue/root-task-history-eligible-owner-build-job.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "../../queue/root-task-history-eligible-owner-build-job-wire.js"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "../context/root-task-history-origin.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { SESSION_WORK_ADMISSION } from "../session-gate.js"
import { objectiveHistoryRuntimeOptions, prepareNativeRootStart, type ObjectiveHistoryBuildIntentMode } from "./objective-history-owner-build-intent.js"
import { createPgTurnEngineStore } from "./turn-engine-store.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1",
  taskId: "root-1", rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-01T00:01:00Z") }
const highGeneration = "9007199254740993"
const savepoint = "objective_history_owner_build_intent"
const FIXED_TRACE_PHASES = new Set([
  "begin", "commit", "rollback", `save:${savepoint}`, `undo:${savepoint}`, `release:${savepoint}`,
  "unconfirmed-rollback", "unconfirmed-release", "tenant", "consent-lock", "generation-consent-lock", "chronology", "xid",
  "native-start-anchor", "intent-session-lock", "native-session-lock", "native-turn-lock", "objective-consent",
  "explicit-generation", "generation", "intent-tenant", "intent-consent", "intent-readback", "native-start", "native-witness", "intent-write",
])
function fixedTracePhases(db: ReturnType<typeof database>): string {
  if (db.trace.length > 64) throw new Error("objective_history_trace_overflow")
  return db.trace.map(phase => FIXED_TRACE_PHASES.has(phase) ? phase : "other").join(" > ")
}
function fixedV3Diagnostic(db: ReturnType<typeof database>): string {
  return db.v3Diagnostic()
}
type Row = Record<string, unknown>
type Packet = { command: string; rows: Row[]; rowCount: number }
const packet = (command: string, rows: Row[] = [], rowCount = rows.length): Packet => ({ command, rows, rowCount })
type Settings = {
  source?: string
  sessionOwner?: string
  root?: string
  rootInterrupted?: boolean
  sessionStatus?: string
  unresolvedPause?: boolean
  executionMode?: string
  planningIntent?: unknown
  nestedObjectiveIntentOnly?: boolean
  liveLease?: boolean
  sameTransactionTenant?: string
  consentEnabled?: boolean
  consentEpoch?: unknown
  generation?: unknown
  generationFailure?: Error
  generationAmbiguous?: boolean
  explicitGeneration?: { generation?: unknown; consentVersion?: unknown } | null
  explicitGenerationFailure?: Error
  explicitGenerationAmbiguous?: boolean
  writeFailure?: Error
  rollbackUnconfirmed?: boolean
  rollbackReleaseUnconfirmed?: boolean
  consentLockFailure?: Error
  consentLockReply?: Packet
  missingNativeAnchor?: boolean
}
function startEvent(fence = owner, id = "first-native-start"): TurnEngineEventInput {
  return { owner: fence, id, type: "turn.started", itemId: null, correlationId: fence.turnId, causationId: null,
    idempotencyKey: `turn:${fence.turnId}:event:turn-started`, payload: { goal: "Plan", taskId: fence.taskId, rootTaskId: fence.rootTaskId } }
}

function database(settings: Settings = {}) {
  const events = new Map<string, Row>(), outbox = new Map<string, Row>()
  const sessionStatuses = new Map<string, string>([[owner.sessionId, settings.sessionStatus ?? "running"]])
  const trace: string[] = []
  let sequence = 0, currentOwner = owner, tenant = ""
  const snapshot = () => ({ events: new Map(events), outbox: new Map(outbox), sequence })
  let initial = snapshot()
  const savepoints: Array<ReturnType<typeof snapshot> & { name: string; rolledBack?: boolean }> = []
  const restore = (saved: ReturnType<typeof snapshot>) => {
    events.clear(); outbox.clear()
    for (const [k,v] of saved.events) events.set(k,v)
    for (const [k,v] of saved.outbox) outbox.set(k,v)
    sequence = saved.sequence
  }
  const exactConsent = () => ({ id: currentOwner.userId, agentTaskHistoryMemoryEnabled: settings.consentEnabled ?? true,
    agentTaskHistoryMemoryConsentVersion: settings.consentEpoch ?? 8 })
  const record = (stage: string, result = packet("SELECT")) => { trace.push(stage); return result }
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql === "BEGIN") {
      initial = snapshot()
      return record("begin", packet("BEGIN"))
    }
    if (sql === "COMMIT") return record("commit", packet("COMMIT"))
    if (sql === "ROLLBACK") {
      restore(initial)
      savepoints.length = 0
      return record("rollback", packet("ROLLBACK"))
    }
    const savepointCommand = /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) (\w+)$/.exec(sql)
    if (savepointCommand) {
      const [, command, name] = savepointCommand
      if (command === "SAVEPOINT") {
        savepoints.push({ ...snapshot(), name: name! })
        return record("save:" + name, packet("SAVEPOINT"))
      }
      const saved = savepoints.at(-1)
      if (!saved || saved.name !== name) throw new Error("unexpected savepoint")
      if (command === "ROLLBACK TO SAVEPOINT") {
        if (settings.rollbackUnconfirmed && name === savepoint) return record("unconfirmed-rollback", packet("UNKNOWN"))
        restore(saved)
        saved.rolledBack = true
        return record("undo:" + name, packet("ROLLBACK"))
      }
      if (settings.rollbackReleaseUnconfirmed && saved.rolledBack && name === savepoint)
        return record("unconfirmed-release", packet("UNKNOWN"))
      savepoints.pop()
      return record("release:" + name, packet("RELEASE"))
    }
    if (sql.includes("set_config")) {
      expect(values).toEqual(["app.user_id", currentOwner.userId])
      tenant = settings.sameTransactionTenant ?? currentOwner.userId
      return record("tenant")
    }
    if (sql.includes("applymate:agent-task-history-memory:")) {
      if (sql.includes("pg_try_advisory_xact_lock")) {
        expect(values).toEqual([currentOwner.userId])
        if (settings.consentLockFailure) throw settings.consentLockFailure
        return record("consent-lock", settings.consentLockReply ?? packet("SELECT", [{ acquired: true }]))
      }
      expect(values).toEqual([currentOwner.userId])
      return record("generation-consent-lock", packet("SELECT", [{}]))
    }
    if (sql.includes("pg_advisory_xact_lock")) {
      expect(values).toEqual([ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE, currentOwner.userId])
      return record("chronology", packet("SELECT", [{}]))
    }
    if (sql.includes("pg_current_xact_id")) return record("xid", packet("SELECT", [{ xid8: "701" }]))
    if (sql.includes('FOR SHARE OF session,turn,root')) {
      const explicitV3 = sql.includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))
      expect(values).toEqual([currentOwner.sessionId, currentOwner.userId, currentOwner.turnId,
        currentOwner.rootTaskId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT),
        ...(explicitV3 ? [EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS] : [])])
      return record("native-start-anchor", packet("SELECT", settings.missingNativeAnchor ? [] : [{ sessionId: currentOwner.sessionId, userId: currentOwner.userId,
        sessionStatus: sessionStatuses.get(currentOwner.sessionId) ?? "running", turnId: currentOwner.turnId, turnUserId: currentOwner.userId,
        turnSource: settings.source ?? "user", executionMode: settings.executionMode ?? "canonical_task_graph",
        intent: settings.planningIntent ?? OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, rootTaskId: currentOwner.rootTaskId,
        rootSessionId: currentOwner.sessionId, rootTurnId: currentOwner.turnId, rootRootTaskId: currentOwner.rootTaskId,
        parentTaskId: null, role: "orchestrator", taskType: "root" }]))
    }
    if (sql.includes('FROM "agent_sessions" AS session') && sql.includes("FOR SHARE OF session"))
      return record("intent-session-lock", packet("SELECT", ["aborted", "archived"].includes(sessionStatuses.get(currentOwner.sessionId) ?? "running")
        ? [] : [{ id: currentOwner.sessionId, userId: currentOwner.userId }]))
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) {
      expect(values).toEqual([currentOwner.sessionId, currentOwner.userId])
      return record("native-session-lock", packet("SELECT", [{ id: currentOwner.sessionId }]))
    }
    if (sql.includes('SELECT turn."id"')) {
      expect(values).toEqual([currentOwner.userId, currentOwner.ownerId, currentOwner.leaseVersion,
        currentOwner.taskId, currentOwner.turnId, currentOwner.sessionId])
      return record("native-turn-lock", packet("SELECT", settings.liveLease === false ? [] : [{ id: currentOwner.turnId }]))
    }
    if (sql.includes('SELECT profile."id"')) {
      const explicitV3 = sql.includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$8", "$9"))
      expect(values).toEqual([currentOwner.sessionId, currentOwner.userId, currentOwner.turnId, currentOwner.userId,
        currentOwner.ownerId, currentOwner.leaseVersion, currentOwner.taskId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT),
        ...(explicitV3 ? [EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS] : [])])
      expect(sql).toContain(explicitV3 ? 'turn."source" = \'user\'' : 'turn."source"=\'user\'')
      expect(sql).toContain(explicitV3 ? 'turn."executionMode" = \'canonical_task_graph\'' : 'turn."executionMode"=\'canonical_task_graph\'')
      for (const clause of [
        'session."userId"=turn."userId"', 'turn."rootTaskId"=$7', 'turn."leaseOwnerId" = $5', 'turn."leaseVersion" = $6',
        'turn."sessionId"=$1 AND turn."userId"=$2 AND turn."id"=$3', 'turn."leaseExpiresAt" > clock_timestamp()',
        'root."id"=turn."rootTaskId" AND root."rootTaskId"=root."id"', 'root."sessionId"=session."id" AND root."turnId"=turn."id"',
        'root."interruptRequestedAt" IS NULL', "FOR SHARE OF root", SESSION_WORK_ADMISSION,
        "current_setting('app.user_id', true)", "current_setting('transaction_isolation')='read committed'",
      ]) expect(sql).toContain(clause)
      const admitted = (settings.source ?? "user") === "user" && (settings.executionMode ?? "canonical_task_graph") === "canonical_task_graph"
        && (settings.sessionOwner ?? currentOwner.userId) === currentOwner.userId && (settings.root ?? currentOwner.rootTaskId) === currentOwner.rootTaskId
        && tenant === currentOwner.userId && (settings.nestedObjectiveIntentOnly ? explicitV3 : JSON.stringify(settings.planningIntent ?? OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT) === values[7])
        && (settings.sessionStatus ?? "running") === "running" && !settings.unresolvedPause && !settings.rootInterrupted
      return record("objective-consent", packet("SELECT", admitted ? [exactConsent()] : []))
    }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
      if (values[1] === 3) {
        if (settings.explicitGenerationFailure) throw settings.explicitGenerationFailure
        const row = settings.explicitGeneration === undefined ? undefined : {
          userId: currentOwner.userId, semanticsVersion: 3, generation: settings.explicitGeneration?.generation,
          consentVersion: settings.explicitGeneration?.consentVersion,
        }
        return record("explicit-generation", packet("SELECT", row ? [row] : [], settings.explicitGenerationAmbiguous ? 2 : undefined))
      }
      expect(values).toEqual([currentOwner.userId, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION])
      if (settings.generationFailure) throw settings.generationFailure
      return record("generation", packet("SELECT", settings.generation === undefined ? [] : [{
        userId: currentOwner.userId, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, generation: settings.generation,
      }], settings.generationAmbiguous ? 2 : undefined))
    }
    if (sql.includes('AS "userId", current_setting(\'transaction_isolation\')')) {
      return record("intent-tenant", packet("SELECT", [{ userId: tenant, isolation: "read committed" }]))
    }
    if (sql.includes('FROM "User"')) return record("intent-consent", packet("SELECT", [exactConsent()]))
    if (sql.includes('FROM "agent_outbox" AS intent')) {
      const row = outbox.get(String(values[0]))
      if (settings.writeFailure) throw settings.writeFailure
      return record("intent-readback", packet("SELECT", row ? [{ ...row, published: false, userId: tenant }] : []))
    }
    if (sql.includes('FROM "agent_events"')) {
      const row = [...events.values()].find(event => sql.includes('WHERE "id"=$1 AND "sessionId"=$2')
        ? event.id === values[0] && event.sessionId === values[1] && event.turnId === values[2] && event.taskId === values[3]
        : event.idempotencyKey === values[0] || event.id === values[1] || event.idempotencyKey === values[1])
      return packet("SELECT", row ? [row] : [])
    }
    if (sql.includes('FROM "agent_outbox"')) {
      const row = [...outbox.values()].find(entry => entry.idempotencyKey === values[0] || entry.id === values[1])
      return packet("SELECT", row ? [row] : [])
    }
    if (sql.includes('UPDATE "agent_sessions"')) return packet("UPDATE", [{ eventSequence: String(++sequence) }])
    if (sql.includes('INSERT INTO "agent_events"')) {
      let event: Row
      if (/VALUES\s*\(\$1,\s*\$2,\s*\$3,\s*NULL,\s*\$4,\s*\$5,\s*\$6,\s*'orchestrator'/.test(sql)) {
        const [id, sessionId, turnId, taskId, sequence, type, causationId, idempotencyKey, payload] = values
        event = { id, sessionId, turnId, taskId, sequence, type, actor: "orchestrator", itemId: null,
          correlationId: taskId, causationId, idempotencyKey, payload: JSON.parse(String(payload)) }
      } else {
        const [id, sessionId, turnId, itemId, taskId, sequence, type, actor, correlationId, causationId, idempotencyKey, payload] = values
        event = { id, sessionId, turnId, itemId, taskId, sequence, type, actor, correlationId, causationId, idempotencyKey, payload: JSON.parse(String(payload)) }
      }
      expect(events.has(String(event.idempotencyKey))).toBe(false)
      events.set(String(event.idempotencyKey), event)
      return record(event.type === "turn.started" ? "native-start" : "native-witness", packet("INSERT", [], 1))
    }
    if (sql.includes('INSERT INTO "agent_outbox"')) {
      const [id, topic, aggregateId, idempotencyKey, payload] = values.length === 5 ? values : [values[0], "agent.events", ...values.slice(1)]
      const key = String(id), optional = topic === INTENT_TOPIC
      if (sql.includes("ON CONFLICT") && outbox.has(key)) return packet("INSERT")
      outbox.set(key, { id, topic, aggregateId, idempotencyKey, payload: JSON.parse(String(payload)) })
      return optional ? record("intent-write", packet("INSERT", [{ id }])) : packet("INSERT", [], 1)
    }
    throw new Error("unexpected Objective history fixture query")
  })
  const client = { query, release: vi.fn() } as unknown as pg.PoolClient
  const pool = { connect: vi.fn(async () => client) } as Pick<pg.Pool, "connect">
  const append = (enabled?: true | "explicit-v3", input = startEvent(), nativeWriter = enabled !== undefined) => {
    if (input.owner.kind !== "turn") throw new Error("expected a root turn fixture")
    currentOwner = input.owner
    return createPgTurnEngineStore(pool, undefined, {
      objectiveHistoryBuildIntent: enabled,
      ...(nativeWriter ? { terminalLocatorOptions: { persistTerminalLocator: true, maintainEligibleDirectory: true,
        ...(enabled === "explicit-v3" ? { maintainExplicitObjectiveDirectory: true } : {}) } } : {}),
    }).appendEvent(input)
  }
  const intents = () => [...outbox.values()].filter(row => row.topic === INTENT_TOPIC)
  const v3Diagnostic = () => {
    const calls = query.mock.calls
    const consentCall = calls.find(([sql]) => typeof sql === "string" && sql.includes('SELECT profile."id"'))
    const consentSqlMatched = consentCall !== undefined
    const predicateMatched = consentCall !== undefined
      && String(consentCall[0]).includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$8", "$9"))
    const values = consentCall?.[1] ?? []
    const expectedValues = [currentOwner.sessionId, currentOwner.userId, currentOwner.turnId, currentOwner.userId,
      currentOwner.ownerId, currentOwner.leaseVersion, currentOwner.taskId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT),
      EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS]
    const bindShapeMatched = values.length === expectedValues.length
      && values.every((value, index) => Object.is(value, expectedValues[index]))
    const stageSaveCount = trace.filter(phase => phase === `save:${savepoint}`).length
    const stageReleaseCount = trace.filter(phase => phase === `release:${savepoint}`).length
    return `v3-consent-sql=${consentSqlMatched};v3-predicate=${predicateMatched};v3-bind-shape=${bindShapeMatched}`
      + `;native-start=${trace.includes("native-start")};native-witness=${trace.includes("native-witness")}`
      + `;stage-effect-entered=${stageSaveCount >= 2};consent-stage=${trace.includes("objective-consent")}`
      + `;stage-effect-released=${stageReleaseCount >= 2};stage-effect-rolled-back=${trace.includes(`undo:${savepoint}`)}`
      + `;generation-stage=${trace.includes("explicit-generation")};anchor-stage=${trace.includes("native-start-anchor")}`
      + `;intent-write=${trace.includes("intent-write")};intent-readback=${trace.includes("intent-readback")}`
      + `;phase-labels-valid=${trace.every(phase => FIXED_TRACE_PHASES.has(phase))}`
  }
  return { client, query, events, intents, sessionStatuses, trace, append, v3Diagnostic }
}

describe("first native Objective start build intent", () => {
  it("keeps terminal refresh private to the enabled explicit-v3 native store", () => {
    const options = objectiveHistoryRuntimeOptions({ privateTerminalHistoryMaintenance: "certified-explicit",
      privateObjectiveHistoryBuildIntent: "explicit-v3", productionFlags: { crossSessionRootTaskHistoryEnabled: true },
    } as unknown as Parameters<typeof objectiveHistoryRuntimeOptions>[0])
    const ordinary = { persistTerminalLocator: true, maintainEligibleDirectory: true, maintainExplicitObjectiveDirectory: true }
    expect(options.terminalLocatorOptions).toEqual(ordinary)
    expect(options.turnStoreOptions(true)).toMatchObject({ objectiveHistoryBuildIntent: "explicit-v3",
      terminalLocatorOptions: { ...ordinary, refreshExplicitObjectiveBuild: true } })
    expect(Object.isFrozen(options.turnStoreOptions(true)?.terminalLocatorOptions)).toBe(true)
    expect(options.turnStoreOptions(false)?.terminalLocatorOptions).toEqual(ordinary)

    const readerOnly = objectiveHistoryRuntimeOptions({ privateTerminalHistoryMaintenance: "certified-explicit",
      productionFlags: { crossSessionRootTaskHistoryEnabled: true },
    } as unknown as Parameters<typeof objectiveHistoryRuntimeOptions>[0])
    expect(readerOnly.terminalLocatorOptions).toEqual(ordinary)
    expect(readerOnly.turnStoreOptions(true)?.terminalLocatorOptions).toEqual(ordinary)
    expect(readerOnly.turnStoreOptions(true)?.objectiveHistoryBuildIntent).toBeUndefined()
  })

  it("does not map an unsupported private mode to either builder", () => {
    const options = objectiveHistoryRuntimeOptions({ privateTerminalHistoryMaintenance: "certified-explicit",
      privateObjectiveHistoryBuildIntent: "unsupported", productionFlags: { crossSessionRootTaskHistoryEnabled: true },
    } as unknown as Parameters<typeof objectiveHistoryRuntimeOptions>[0])
    expect(options.terminalLocatorOptions).toBeDefined()
    expect(options.turnStoreOptions(true)?.objectiveHistoryBuildIntent).toBeUndefined()
  })

  it("closes the native-start mode discriminant at consent-lock preparation", async () => {
    const db = database()
    const unsupported = "explicit-v4" as unknown as ObjectiveHistoryBuildIntentMode
    await prepareNativeRootStart(db.client, owner, unsupported)
    expect(db.trace).not.toContain("consent-lock")
    expect(db.intents()).toEqual([])
  })

  it("stages exactly one v3 bootstrap with the branded native start anchor", async () => {
    const db = database()
    await expect(db.append("explicit-v3")).resolves.toEqual({ id: "first-native-start" })
    const data = parseRootTaskHistoryEligibleOwnerBuildJobData(db.intents()[0]?.payload)
    expect(data?.schemaVersion, `v3 staging phases: ${fixedTracePhases(db)}; ${fixedV3Diagnostic(db)}`).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3)
    expect(data).toMatchObject({ kind: "bootstrap", expectedConsentVersion: 8, userId: owner.userId,
      sourceSessionId: owner.sessionId, sourceTurnId: owner.turnId, sourceRootTaskId: owner.rootTaskId,
      nativeStartEventId: "first-native-start", nativeStartEventIdempotencyKey: `turn:${owner.turnId}:event:turn-started`,
      nativeStartOutboxId: "agent-outbox-first-native-start", nativeStartOutboxTopic: "agent.events",
      nativeStartOutboxIdempotencyKey: "agent-event:first-native-start" })
    const binding = data && restoreRootTaskHistoryEligibleOwnerBuildJobBinding(data)
    expect(binding).toBeDefined()
    expect(db.intents()).toEqual([expect.objectContaining({ id: `agent-outbox-${binding?.id}`,
      aggregateId: owner.sessionId, payload: data })])
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6")))).toBe(true)
    const order = ["begin", "tenant", "chronology", "consent-lock", "native-session-lock", "native-turn-lock",
      "native-start", "native-witness", "objective-consent", "explicit-generation", "native-start-anchor", "intent-write", "intent-readback", "commit"]
    const observed = order.map(stage => db.trace.indexOf(stage))
    expect(observed.every((index, i) => index >= 0 && (i === 0 || index > observed[i - 1]!))).toBe(true)
  })

  it("uses the shared nested-aware eligibility predicate before staging a nested-only v3 Objective", async () => {
    const db = database({ nestedObjectiveIntentOnly: true })
    await expect(db.append("explicit-v3")).resolves.toEqual({ id: "first-native-start" })
    const consent = db.query.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes('SELECT profile."id"'))
    expect(consent?.[0]).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$8", "$9"))
    expect(consent?.[1]).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.userId, owner.ownerId,
      owner.leaseVersion, owner.taskId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
    expect(db.intents(), `v3 staging phases: ${fixedTracePhases(db)}; ${fixedV3Diagnostic(db)}`).toHaveLength(1)
  })

  it.each([
    { name: "older stamp", stamp: { generation: "8", consentVersion: 7 }, kind: "bootstrap" },
    { name: "current stamp", stamp: { generation: highGeneration, consentVersion: 8 }, kind: "advance" },
    { name: "future stamp", stamp: { generation: "10", consentVersion: 9 } },
    { name: "malformed generation", stamp: { generation: "01", consentVersion: 8 } },
    { name: "missing stamp fields", stamp: { generation: "8" } },
    { name: "null stamp fields", stamp: { generation: null, consentVersion: null } },
    { name: "duplicate stamp", stamp: { generation: "8", consentVersion: 8 }, duplicate: true },
  ])("uses only the exact v3 stamp class for $name", async ({ stamp, kind, duplicate }) => {
    const db = database({ explicitGeneration: stamp, explicitGenerationAmbiguous: duplicate })
    await expect(db.append("explicit-v3")).resolves.toEqual({ id: "first-native-start" })
    if (kind) {
      const data = parseRootTaskHistoryEligibleOwnerBuildJobData(db.intents()[0]?.payload)
      expect(data?.schemaVersion, `v3 staging phases: ${fixedTracePhases(db)}; ${fixedV3Diagnostic(db)}`).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3)
      expect(data?.kind).toBe(kind)
      if (kind === "advance") expect(data).toMatchObject({ expectedSourceGeneration: highGeneration })
    } else {
      expect(db.intents()).toEqual([])
      expect(db.trace).toContain("undo:" + savepoint)
    }
  })

  it("does not stage twice after a duplicate explicit-v3 native start", async () => {
    const db = database()
    await db.append("explicit-v3")
    db.trace.length = 0
    await expect(db.append("explicit-v3", startEvent(owner, "duplicate-v3-start"))).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace).not.toContain("explicit-generation")
    expect(db.trace).not.toContain("intent-write")
    expect(db.intents(), `v3 staging phases: ${fixedTracePhases(db)}; ${fixedV3Diagnostic(db)}`).toHaveLength(1)
  })

  it.each<Settings>([
    { consentEnabled: false }, { consentEpoch: "8" }, { consentEpoch: -1 }, { missingNativeAnchor: true },
    { explicitGenerationFailure: new Error("generation read failed") },
  ])("fails closed for v3 staging when its consent, stamp read, or native anchor is unavailable (%j)", async settings => {
    const db = database(settings)
    await expect(db.append("explicit-v3")).resolves.toEqual({ id: "first-native-start" })
    expect(db.intents()).toEqual([])
    expect(db.trace).toContain("undo:" + savepoint)
    expect(db.events.size).toBe(2)
    expect(db.trace.at(-1)).toBe("commit")
  })

  it("uses the same transaction and stages one bootstrap after the persisted start and witness", async () => {
    const db = database()
    await expect(db.append(true)).resolves.toEqual({ id: "first-native-start" })
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6")))).toBe(false)
    const data = parseRootTaskHistoryEligibleOwnerBuildJobData(db.intents()[0]?.payload)
    expect(data?.schemaVersion).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2)
    const job = data && restoreRootTaskHistoryEligibleOwnerBuildJobBinding(data)
    expect(job).toBeDefined()
    if (!job) throw new Error("test_v2_binding_missing")
    expect(db.intents()).toEqual([expect.objectContaining({ id: "agent-outbox-" + job.id, aggregateId: owner.sessionId, payload: job.data })])
    const order = ["begin", "tenant", "chronology", "consent-lock", "native-session-lock", "native-turn-lock",
      "native-start", "native-witness", "objective-consent", "generation", "native-start-anchor", "intent-session-lock",
      "intent-write", "intent-readback", "commit"]
    const observed = order.map(stage => db.trace.indexOf(stage))
    expect(observed.every((index, i) => index >= 0 && (i === 0 || index > observed[i - 1]!))).toBe(true)
  })

  it("does not retarget a replay after bootstrap and lets a later fresh start request exact advance", async () => {
    const settings: Settings = {}
    const db = database(settings)
    await db.append(true)
    settings.generation = highGeneration
    db.trace.length = 0

    await expect(db.append(true, startEvent(owner, "replayed-start"))).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace).not.toContain("objective-consent")
    expect(db.trace).not.toContain("generation")
    expect(db.trace).not.toContain("intent-write")
    expect(db.intents()).toHaveLength(1)

    const later = { ...owner, sessionId: "session-2", turnId: "turn-2", taskId: "root-2", rootTaskId: "root-2" }
    await expect(db.append(true, startEvent(later, "later-native-start"))).resolves.toEqual({ id: "later-native-start" })
    const data = parseRootTaskHistoryEligibleOwnerBuildJobData(db.intents()[1]?.payload)
    expect(data?.schemaVersion).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2)
    expect(data && "sourceSessionId" in data ? data.sourceSessionId : undefined).toBe(later.sessionId)
    const job = data && restoreRootTaskHistoryEligibleOwnerBuildJobBinding(data)
    expect(job).toBeDefined()
    if (!job) throw new Error("test_v2_binding_missing")
    expect(db.intents()).toHaveLength(2)
    expect(db.intents()[1]).toMatchObject({ id: "agent-outbox-" + job.id, aggregateId: later.sessionId, payload: job.data })
  })

  it("keeps an exited native start immutable and stages a distinct v2 request from the fresh Session", async () => {
    const settings: Settings = {}
    const db = database(settings)
    await expect(db.append(true)).resolves.toEqual({ id: "first-native-start" })
    const retired = parseRootTaskHistoryEligibleOwnerBuildJobData(db.intents()[0]?.payload)
    expect(retired?.schemaVersion).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2)
    if (!retired || retired.schemaVersion !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2)
      throw new Error("test_retired_anchor_missing")

    db.sessionStatuses.set(owner.sessionId, "aborted")
    settings.generation = highGeneration
    const fresh = { ...owner, sessionId: "session-fresh", turnId: "turn-fresh", taskId: "root-fresh", rootTaskId: "root-fresh" }
    await expect(db.append(true, startEvent(fresh, "fresh-native-start"))).resolves.toEqual({ id: "fresh-native-start" })
    const requests = db.intents()
    expect(requests).toHaveLength(2)
    const current = parseRootTaskHistoryEligibleOwnerBuildJobData(requests[1]?.payload)
    expect(current).toMatchObject({ schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2,
      sourceSessionId: fresh.sessionId, sourceTurnId: fresh.turnId, sourceRootTaskId: fresh.rootTaskId,
      expectedSourceGeneration: highGeneration })
    if (!current || current.schemaVersion !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2)
      throw new Error("test_fresh_anchor_missing")
    expect(current.sourceSessionId).not.toBe(retired.sourceSessionId)
    expect(requests.map(row => row.aggregateId)).toEqual([owner.sessionId, fresh.sessionId])
    expect(requests[0]?.payload).toEqual(retired)
    expect(requests[1]?.id).not.toBe(requests[0]?.id)
  })

  it("preserves the native start and witness when the trigger is disabled or the key is ordinary", async () => {
    const disabled = database()
    await expect(disabled.append()).resolves.toEqual({ id: "first-native-start" })
    expect(disabled.trace).not.toContain("consent-lock")
    expect(disabled.trace).not.toContain("generation")
    expect(disabled.trace).toContain("native-witness")
    const ordinary = database()
    await expect(ordinary.append(true, { ...startEvent(), idempotencyKey: "other-start" })).resolves.toEqual({ id: "first-native-start" })
    expect(ordinary.trace).not.toContain("consent-lock")
    expect(ordinary.intents()).toEqual([])
  })

  it.each<Settings>([{ sessionStatus: "paused" }, { unresolvedPause: true }, { rootInterrupted: true }])(
    "keeps the normal native start while denying new work under %j", async settings => {
      const db = database(settings)
      await expect(db.append(true)).resolves.toEqual({ id: "first-native-start" })
      expect(db.trace).toContain("objective-consent")
      expect(db.trace).not.toContain("generation")
      expect(db.trace.slice(-3)).toEqual(["undo:" + savepoint, "release:" + savepoint, "commit"])
      expect(db.events.size).toBe(2)
      expect(db.intents()).toEqual([])
    },
  )

  it("does not start optional work without the native terminal writer", async () => {
    const db = database()
    await expect(db.append(true, startEvent(), false)).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace).not.toContain("consent-lock")
    expect(db.trace).toContain("native-witness")
    expect(db.intents()).toEqual([])
  })

  it.each<Settings>([
    { source: "automation" }, { executionMode: "legacy" }, { sessionOwner: "other-user" }, { root: "other-root" },
    { sameTransactionTenant: "other-user" }, { consentEnabled: false }, { consentEpoch: "8" }, { consentEpoch: -1 },
    { planningIntent: { kind: "selected_job_batch_preparation", version: 1 } },
    { planningIntent: { kind: "objective_task_graph_execution", version: 1, generation: "1" } },
  ])("rejects a wrong persisted Objective or current consent before checking generation (%j)", async settings => {
    const db = database(settings)
    await expect(db.append(true)).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace).not.toContain("generation")
    expect(db.trace).toContain("undo:" + savepoint)
    expect(db.trace.at(-1)).toBe("commit")
    expect(db.intents()).toEqual([])
  })

  it("rejects a lost native lease before any native or optional write", async () => {
    const db = database({ liveLease: false })
    await expect(db.append(true)).rejects.toThrow("turn turn-1")
    expect(db.trace).not.toContain("objective-consent")
    expect(db.events.size).toBe(0)
    expect(db.intents()).toEqual([])
    expect(db.trace.at(-1)).toBe("rollback")
  })

  it.each<Settings>([
    { generationFailure: new Error("permission denied") }, { generationAmbiguous: true }, { generation: "01" },
    { consentLockFailure: new Error("consent lock I/O") },
  ])("keeps unavailable database proof out of bootstrap while preserving the start (%j)", async settings => {
    const db = database(settings)
    await expect(db.append(true)).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace).toContain("undo:" + savepoint)
    expect(db.intents()).toEqual([])
    expect(db.trace.at(-1)).toBe("commit")
  })

  it("keeps the native start and does not restage after a contended consent lock", async () => {
    const settings: Settings = { consentLockReply: packet("SELECT", [{ acquired: false }]) }
    const db = database(settings)
    await expect(db.append("explicit-v3")).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace.indexOf("chronology")).toBeLessThan(db.trace.indexOf("consent-lock"))
    expect(db.trace.indexOf("consent-lock")).toBeLessThan(db.trace.indexOf("native-session-lock"))
    expect(db.trace).toContain("undo:" + savepoint)
    expect(db.trace).toContain("native-start")
    expect(db.trace).toContain("native-witness")
    expect(db.trace).not.toContain("objective-consent")
    expect(db.intents()).toEqual([])
    expect(db.events.size).toBe(2)

    settings.consentLockReply = packet("SELECT", [{ acquired: true }])
    db.trace.length = 0
    await expect(db.append("explicit-v3")).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace).not.toContain("explicit-generation")
    expect(db.trace).not.toContain("intent-write")
    expect(db.intents()).toEqual([])
    expect(db.events.size).toBe(2)
  })

  it.each([
    { name: "missing acquisition value", reply: packet("SELECT", [{}]) },
    { name: "truthy non-boolean acquisition value", reply: packet("SELECT", [{ acquired: "true" }]) },
    { name: "unexpected command", reply: packet("UPDATE", [{ acquired: true }]) },
    { name: "unexpected row count", reply: packet("SELECT", [{ acquired: true }], 0) },
    { name: "ambiguous rows", reply: packet("SELECT", [{ acquired: true }, { acquired: true }], 2) },
  ])("fails closed for malformed optional lock result: $name", async ({ reply }) => {
    const db = database({ consentLockReply: reply })
    await expect(db.append("explicit-v3")).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace).toContain("undo:" + savepoint)
    expect(db.trace.indexOf("consent-lock")).toBeLessThan(db.trace.indexOf("native-session-lock"))
    expect(db.trace).toContain("native-start")
    expect(db.trace).toContain("native-witness")
    expect(db.trace).not.toContain("objective-consent")
    expect(db.intents()).toEqual([])
    expect(db.events.size).toBe(2)
    expect(db.trace.at(-1)).toBe("commit")
  })

  it("keeps the normal start after a confirmed rollback of the optional write", async () => {
    const db = database({ writeFailure: new Error("intent read-back failed") })
    await expect(db.append(true)).resolves.toEqual({ id: "first-native-start" })
    expect(db.trace).toContain("intent-write")
    expect(db.trace.slice(-3)).toEqual(["undo:" + savepoint, "release:" + savepoint, "commit"])
    expect(db.intents()).toEqual([])
    expect(db.events.size).toBe(2)
  })

  it.each<Settings>([{ rollbackUnconfirmed: true }, { rollbackReleaseUnconfirmed: true }])(
    "rolls back the primary start if the optional rollback cannot be proved", async fault => {
      const db = database({ writeFailure: new Error("optional effect failed"), ...fault })
      await expect(db.append(true)).rejects.toMatchObject({ code: "persistence_conflict" })
      expect(db.trace).not.toContain("commit")
      expect(db.trace.at(-1)).toBe("rollback")
      expect(db.intents()).toEqual([])
      expect(db.events.size).toBe(0)
    },
  )
})

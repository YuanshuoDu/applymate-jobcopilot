import { createHash } from "node:crypto"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN,
  EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES } from "./root-task-history-origin.js"
import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { readRootTaskHistoryEligibleCoverageCertificateStrict } from "./root-task-history-eligible-coverage-certificate.js"
import {
  runExplicitObjectiveRootTaskHistoryEligibleOwnerBuildStep, type RootTaskHistoryEligibleOwnerBuildIntent,
} from "./root-task-history-eligible-owner-build-step.js"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  acquireRootTaskHistoryChronologyLock, ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE,
} from "./root-task-history-chronology-witness.js"
import { insertRootTaskHistoryEligibleCandidate } from "./root-task-history-eligible-window-insert.js"
import { rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window.js"
import { rootTaskHistoryObjectiveDigest } from "./root-task-history-fence.js"

const owner = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const objective = { goal: "Compare matching roles", successCriteria: ["Report a result"] }
const digest = rootTaskHistoryObjectiveDigest(objective, objective)!
const version = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const terminalId = `turn:${owner.turnId}:event:turn-failed:no_progress`
const startKey = `turn:${owner.turnId}:event:turn-started`
const witnessKey = `root-task-history-chronology-witness:root_terminal:${terminalId}:v1`
const witnessId = `agent-root-task-history-chronology-${createHash("sha256").update(witnessKey).digest("hex")}`
const xid8 = "18446744073709551614"

type Call = { sql: string; args: readonly unknown[] }
type Overrides = {
  source?: string
  executionMode?: string
  coverageVersion?: number
  input?: unknown
  digest?: string
  sessionStatus?: string
  sessionUser?: string
  noTerminal?: boolean
  noRaw?: boolean
  extraRaw?: boolean
  locator?: "missing" | "stale"
  invalidFinal?: boolean
  invalidWitnessOutbox?: boolean
  generation?: string | null
}

function fixture(options: Overrides = {}) {
  const calls: Call[] = []
  let currentXid = "800"
  const event = {
    id: terminalId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, sequence: "2",
    type: "turn.failed", actor: "orchestrator", itemId: null, correlationId: owner.turnId, causationId: "start-event",
    idempotencyKey: terminalId, payload: { turnId: owner.turnId, taskId: owner.rootTaskId, errorCode: "no_progress", finalItemId: null },
  }
  const witness = { ...event, id: witnessId, type: ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE, sequence: "3",
    correlationId: owner.rootTaskId, causationId: terminalId, idempotencyKey: witnessKey,
    payload: { schemaVersion: "agent-harness.v2.root-task-history-chronology-witness.v1",
      boundary: "root_terminal", boundaryEventId: terminalId, xid8 },
  }
  const rawRow = { terminalEventId: terminalId, witnessEventId: witnessId, xid8 }
  function dispatch(row: typeof event | typeof witness) {
    return { id: `agent-outbox-${row.id}`, topic: "agent.events", aggregateId: row.sessionId, idempotencyKey: `agent-event:${row.id}`,
      payload: { eventId: row.id, sessionId: row.sessionId, turnId: row.turnId, taskId: row.taskId, itemId: row.itemId,
        sequence: row.sequence, type: row.type, actor: row.actor, correlationId: row.correlationId,
        causationId: row.causationId, idempotencyKey: row.idempotencyKey, payload: row.payload } }
  }
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    calls.push({ sql, args })
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] }
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: currentXid }] }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) return {
      rows: options.generation === null ? [] : [{ userId: owner.userId, semanticsVersion: options.coverageVersion ?? version,
        generation: options.generation ?? "7", ...(options.coverageVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
          ? { consentVersion: 4 } : {}) }],
      rowCount: options.generation === null ? 0 : 1,
    }
    if (sql.startsWith('SELECT "id", "userId", "status"')) {
      expect(args).toEqual([owner.sessionId, owner.userId])
      return { rows: [{ id: owner.sessionId, userId: options.sessionUser ?? owner.userId, status: options.sessionStatus ?? "completed" }] }
    }
    if (sql.startsWith('SELECT turn."input"')) {
      expect(args).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId])
      return { rows: options.noTerminal ? [] : [{ ...objective, input: options.input ?? objective, status: "failed",
        source: options.source ?? "user", objectiveDigest: options.digest ?? digest, objectiveIndexSemanticsVersion: version,
        executionMode: options.executionMode, serverEncoding: "UTF8" }] }
    }
    if (sql.startsWith('SELECT turn."terminalEventId"')) {
      expect(args).toEqual([owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, "failed", taskGraphItemId(owner.rootTaskId)])
      return { rows: options.locator === "missing" ? [] : [{ terminalEventId: terminalId, terminalWitnessEventId: witnessId,
        terminalWitnessXid8: options.locator === "stale" ? "50" : xid8 }] }
    }
    if (sql.startsWith('SELECT event."id" AS "terminalEventId"')) {
      return { rows: options.noRaw ? [] : options.extraRaw ? [rawRow, { ...rawRow, terminalEventId: "different-parent" }] : [rawRow] }
    }
    if (sql.startsWith('SELECT turn."status" AS "turnStatus"')) {
      expect(args).toEqual([owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, terminalId])
      return { rows: [{ turnStatus: "failed", rootStatus: "failed", sessionId: owner.sessionId,
        terminalCount: options.invalidFinal ? 2 : 1, terminalTaskId: owner.rootTaskId, terminalItemId: null,
        terminalSequence: event.sequence, terminalType: event.type, terminalActor: event.actor, terminalCorrelationId: event.correlationId,
        terminalIdempotencyKey: event.idempotencyKey, terminalPayload: event.payload, terminalAt: new Date("2026-12-01T10:00:00Z"),
        startTurnId: owner.turnId, startTaskId: owner.rootTaskId, startItemId: null, startSequence: "1", startType: "turn.started",
        startActor: "orchestrator", startCorrelationId: owner.turnId, startIdempotencyKey: startKey,
        startPayload: { taskId: owner.rootTaskId, rootTaskId: owner.rootTaskId }, startCount: 1 }] }
    }
    if (sql.includes('WHERE "id"=$1 AND "sessionId"=$2')) {
      expect(args).toEqual([terminalId, owner.sessionId, owner.turnId, owner.rootTaskId])
      return { rows: [event] }
    }
    if (sql.includes('FROM "agent_events"') && sql.includes('WHERE "idempotencyKey"=$1 OR "id"=$2')) {
      expect(args).toEqual([witnessKey, witnessId])
      return { rows: [witness] }
    }
    if (sql.includes('FROM "agent_outbox"') && sql.startsWith('SELECT "id","topic"')) {
      if (args[0] === `agent-event:${terminalId}`) return { rows: [dispatch(event)] }
      if (args[0] === `agent-event:${witnessId}`) return { rows: options.invalidWitnessOutbox ? [] : [dispatch(witness)] }
    }
    if (sql.includes('FROM "agent_root_history_eligible_candidates" AS candidate')
      || sql.startsWith("WITH nearest") || sql.startsWith('SELECT 1 FROM "agent_root_history_session_runs"')
      || /^(SAVEPOINT|RELEASE SAVEPOINT)/.test(sql)) return { rows: [] }
    if (sql.startsWith('INSERT INTO "agent_root_history_eligible_candidates"')) return { rows: [{ candidateId: "123" }], rowCount: 1 }
    if (sql.startsWith('INSERT INTO "agent_root_history_session_runs"')) return { rows: [], rowCount: 1 }
    throw new Error(`Unexpected fixture query: ${sql}`)
  })
  const client = { query } as unknown as Parameters<typeof insertRootTaskHistoryEligibleCandidate>[0]
  return { client, calls, setXid(xid: string) { currentXid = xid } }
}

const candidateWrite = ({ sql }: Call) => sql.startsWith('INSERT INTO "agent_root_history_eligible_candidates"')
const runWrite = ({ sql }: Call) => sql.startsWith('INSERT INTO "agent_root_history_session_runs"')

describe("ordinary eligible history insertion", () => {
  it("uses the same client and the historical witness's full xid8 to insert a dormant candidate and run", async () => {
    const fake = fixture()
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, owner.userId)
    await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, lock)).resolves.toEqual({ status: "inserted" })

    const key = rootTaskHistoryEligibleScopeKey({ semanticsVersion: version, objectiveDigest: digest,
      canonicalOrigin: JSON.stringify(["user", "none"]), scheduledCriteria: null })
    expect(fake.calls.slice(2, 6).map(call => call.sql.split("\n")[0])).toEqual([
      'SELECT pg_current_xact_id()::text AS "xid8"',
      'SELECT "id", "userId", "status" FROM "agent_sessions"',
      'SELECT turn."input", turn."source", turn."status", turn."objectiveDigest",',
      'SELECT turn."terminalEventId", turn."terminalWitnessEventId",',
    ])
    const raw = fake.calls.find(call => call.sql.startsWith('SELECT event."id" AS "terminalEventId"'))!
    expect(raw.args).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, null, version, digest])
    expect(raw.sql).toContain('terminal_dispatch."payload" = jsonb_build_object')
    expect(raw.sql).toContain('dispatch."payload" = jsonb_build_object')
    expect(raw.sql).toContain("selectedJobPreparation")
    expect(raw.sql).toContain('FROM "agent_items" AS graph_item')
    expect(raw.sql).toContain("LIMIT 2")
    expect(raw.sql).toContain("IS NOT FALSE")
    expect(raw.sql).not.toContain('turn."terminalWitnessXid8"')
    expect(fake.calls.find(candidateWrite)?.args).toEqual([owner.userId, version, "7", key, owner.sessionId, owner.rootTaskId,
      xid8, owner.turnId, terminalId, witnessId])
    const rawIndex = fake.calls.findIndex(call => call.sql.startsWith('SELECT event."id" AS "terminalEventId"'))
    const generationIndex = fake.calls.findIndex(call => call.sql.includes('FROM "agent_root_history_eligible_source_generations"'))
    const candidateIndex = fake.calls.findIndex(candidateWrite)
    expect(rawIndex).toBeGreaterThanOrEqual(0)
    expect(generationIndex).toBeGreaterThan(rawIndex)
    expect(candidateIndex).toBeGreaterThan(generationIndex)
    const run = fake.calls.find(runWrite)
    expect(run?.args).toEqual([owner.userId, version, "7", key, owner.sessionId, xid8, owner.turnId, terminalId, witnessId,
      xid8, owner.turnId, terminalId, witnessId, "123", "123"])
    expect(run?.sql).toContain("FALSE)")
    expect(fake.calls.at(-1)?.sql).toBe("RELEASE SAVEPOINT root_task_history_eligible_insert")
    expect(fake.calls.some(call => call.sql.includes("readiness"))).toBe(false)
  })

  it("projects the exact explicit source using the v3 candidate, run, and durable generation", async () => {
    const coverageVersion = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    const input = { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
    const fake = fixture({ coverageVersion, input, executionMode: "canonical_task_graph" })
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, owner.userId)
    await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, lock, undefined, coverageVersion))
      .resolves.toEqual({ status: "incompatible", reason: "generation_mismatch" })
    await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, lock, "7", coverageVersion))
      .resolves.toEqual({ status: "inserted" })

    const key = rootTaskHistoryEligibleScopeKey({ semanticsVersion: coverageVersion, objectiveDigest: digest,
      canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, scheduledCriteria: null })
    const raw = fake.calls.find(call => call.sql.startsWith('SELECT event."id" AS "terminalEventId"'))
    expect(raw?.args).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, null, version, digest,
      ...EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES])
    expect(fake.calls.find(call => call.sql.includes('FROM "agent_root_history_eligible_source_generations"'))?.args)
      .toEqual([owner.userId, coverageVersion])
    expect(fake.calls.find(candidateWrite)?.args).toEqual([owner.userId, coverageVersion, "7", key, owner.sessionId,
      owner.rootTaskId, xid8, owner.turnId, terminalId, witnessId])
    expect(fake.calls.find(runWrite)?.args.slice(0, 4)).toEqual([owner.userId, coverageVersion, "7", key])
  })

  it("uses the shared ordinary scope encoder with normalized, ordered scheduled criteria", async () => {
    const scheduledCriteria = { targetRoles: ["Engineer", "Analyst"], targetLocations: ["Dublin"], minScore: 70 }
    const input = { ...objective, automationRunMode: "scheduled", scheduledAutomationSnapshot: {
      schemaVersion: "agent-harness.v2.scheduled-automation-snapshot.v1", targetRoles: [" Engineer ", "Analyst"],
      targetLocations: [" Dublin"], minScore: 70, dailyCap: 4, requireApproval: true, autoApply: false,
    } }
    const fake = fixture({ source: "automation", input })
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, owner.userId)
    await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, lock)).resolves.toEqual({ status: "inserted" })

    const key = rootTaskHistoryEligibleScopeKey({ semanticsVersion: version, objectiveDigest: digest,
      canonicalOrigin: JSON.stringify(["automation", "none"]), scheduledCriteria })
    expect(fake.calls.find(candidateWrite)?.args[3]).toBe(key)
    const raw = fake.calls.find(call => call.sql.startsWith('SELECT event."id" AS "terminalEventId"'))
    expect(raw?.args[4]).toBe(JSON.stringify(scheduledCriteria))
    expect(raw?.sql).toContain("$5::jsonb")
  })

  it.each<Overrides>([{ noRaw: true, locator: "missing" }, { sessionStatus: "archived" }, { noTerminal: true }])(
    "does not project an ineligible source %j", async options => {
      const fake = fixture(options)
      const lock = await acquireRootTaskHistoryChronologyLock(fake.client, owner.userId)
      await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, lock)).resolves.toEqual({ status: "ineligible" })
      expect(fake.calls.some(candidateWrite)).toBe(false)
      expect(fake.calls.some(runWrite)).toBe(false)
    },
  )

  it.each<{ options: Overrides; reason: string }>([
    { options: { extraRaw: true }, reason: "ambiguous_raw_candidates" },
    { options: { locator: "missing" }, reason: "locator_mismatch" },
    { options: { locator: "stale" }, reason: "locator_mismatch" },
    { options: { digest: "b".repeat(64) }, reason: "invalid_scope" },
    { options: { source: "s".repeat(300) }, reason: "invalid_scope" },
    { options: { input: { ...objective, intent: { kind: null, version: 1 } } }, reason: "invalid_scope" },
    { options: { invalidFinal: true }, reason: "invalid_receipt" },
    { options: { invalidWitnessOutbox: true }, reason: "invalid_receipt" },
    { options: { generation: null }, reason: "generation_unavailable" },
  ])("returns an explicit incompatibility for a raw position with $options", async ({ options, reason }) => {
    const fake = fixture(options)
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, owner.userId)
    await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, lock)).resolves.toEqual({ status: "incompatible", reason })
    expect(fake.calls.some(call => call.sql.includes("agent_root_history_eligible_candidates"))).toBe(false)
  })

  it("binds an explicit canonical generation to the same-client owner read", async () => {
    const fake = fixture({ generation: "9007199254740993" })
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, owner.userId)
    await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, lock, "9007199254740993"))
      .resolves.toEqual({ status: "inserted" })
    expect(fake.calls.find(candidateWrite)?.args[2]).toBe("9007199254740993")
    expect(fake.calls.find(runWrite)?.args[2]).toBe("9007199254740993")

    const stale = fixture()
    const staleLock = await acquireRootTaskHistoryChronologyLock(stale.client, owner.userId)
    await expect(insertRootTaskHistoryEligibleCandidate(stale.client, owner, staleLock, "8"))
      .resolves.toEqual({ status: "incompatible", reason: "generation_mismatch" })
    expect(stale.calls.some(candidateWrite)).toBe(false)
    expect(stale.calls.some(runWrite)).toBe(false)
  })

  it("rejects a lock from another owner, another transaction, or inconsistent owned Session before candidate work", async () => {
    const fake = fixture()
    const otherOwner = await acquireRootTaskHistoryChronologyLock(fake.client, "user-other")
    await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, otherOwner)).rejects.toMatchObject({ code: "persistence_conflict" })
    const lock = await acquireRootTaskHistoryChronologyLock(fake.client, owner.userId)
    fake.setXid("801")
    await expect(insertRootTaskHistoryEligibleCandidate(fake.client, owner, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.some(call => call.sql.includes('FROM "agent_sessions"'))).toBe(false)

    const wrongSession = fixture({ sessionUser: "user-other" })
    const scopedLock = await acquireRootTaskHistoryChronologyLock(wrongSession.client, owner.userId)
    await expect(insertRootTaskHistoryEligibleCandidate(wrongSession.client, owner, scopedLock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(wrongSession.calls.some(call => call.sql.startsWith('SELECT turn."input"'))).toBe(false)
  })
})


describe("explicit Objective coverage owner build", () => {
  it("uses the same nonempty v3 source through C7 insertion, all C8 checks, and durable certification", async () => {
    const semanticsVersion = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    const tenant = { userId: owner.userId }
    const explicit = { ...tenant, semanticsVersion }
    const sourceGeneration = "1"
    const consent = { expectedConsentVersion: 4 }
    const advance = { ...consent, kind: "advance", expectedSourceGeneration: sourceGeneration } as const
    const source = fixture({ coverageVersion: semanticsVersion, executionMode: "canonical_task_graph",
      input: { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } })
    const scopeKey = rootTaskHistoryEligibleScopeKey({ semanticsVersion, objectiveDigest: digest,
      canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, scheduledCriteria: null })
    const scopeArgs = [owner.userId, semanticsVersion, sourceGeneration, scopeKey]
    const position = [xid8, owner.turnId, terminalId, witnessId]
    const producerColumns = ["phase", "lastExhaustedSessionId", "activeSessionId", "activeTurnCreatedAt", "activeTurnId"]
    const verifierColumns = ["phase", "rawLastSessionId", "rawActiveSessionId", "rawActiveTurnCreatedAt", "rawActiveTurnId",
      "candidateScopeKey", "candidateXid8", "candidateTurnId", "candidateTerminalEventId", "candidateWitnessEventId",
      "runScopeKey", "runSessionId", "runNewestXid8", "runNewestTurnId", "runNewestTerminalEventId", "runNewestWitnessEventId"]
    const runColumns = ["oldestXid8", "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId",
      "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId", "oldestCandidateId", "newestCandidateId"]
    const tableNames = {
      generation: '"agent_root_history_eligible_source_generations"',
      producer: '"agent_root_history_eligible_coverage_checkpoints"',
      verifier: '"agent_root_history_eligible_verifier_checkpoints"',
      certificate: '"agent_root_history_eligible_coverage_certificates"',
    }
    type Table = keyof typeof tableNames
    type Row = Record<string, unknown>
    const legacy = { ...tenant, semanticsVersion: version }
    const old = { ...legacy, sourceGeneration: "10", producerRevision: "41", verifierRevision: "87" }
    const columnValues = (columns: string[], values: readonly unknown[]) =>
      Object.fromEntries(columns.map((name, i) => [name, values[i]]))
    const legacyRows: Record<Table, Row> = {
      generation: { ...legacy, generation: old.sourceGeneration },
      producer: { ...legacy, sourceGeneration: old.sourceGeneration, revision: old.producerRevision,
        ...columnValues(producerColumns, ["raw_scan_exhausted", null, null, null, null]) },
      verifier: { ...legacy, sourceGeneration: old.sourceGeneration, producerRevision: old.producerRevision,
        revision: old.verifierRevision, ...columnValues(verifierColumns, ["scans_exhausted", ...Array(16).fill(null)]) },
      certificate: old,
    }
    type State = Partial<Record<Table | "candidate" | "run", Row>>
    let durable: State = {}, pending: State | undefined, xid = 40, revokeAfterRebind = false, revocationReads = 0
    const rows = (items: Row[] = [], command = "SELECT") => ({ rows: structuredClone(items), rowCount: items.length, command })
    const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED") { pending = structuredClone(durable); xid++; return rows([], "BEGIN") }
      if (sql === "COMMIT" && pending) { durable = pending; pending = undefined; return rows([], "COMMIT") }
      if (sql === "ROLLBACK") { pending = undefined; return rows([], "ROLLBACK") }
      if (!pending) throw new Error("Missing test transaction")
      if (sql.includes("pg_advisory_xact_lock")) return rows([{}])
      if (sql.includes("pg_current_xact_id()")) return rows([{ xid8: String(xid) }])
      if (sql.includes("set_config")) return rows([{ owner: values[1] }])
      if (sql.includes('FROM "User"')) return rows([{ id: tenant.userId, agentTaskHistoryMemoryEnabled: true,
        agentTaskHistoryMemoryConsentVersion: revokeAfterRebind ? (revocationReads++ === 0 ? 5 : 6) : consent.expectedConsentVersion }])
      const savepointCommand = /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) /.exec(sql)?.[1]?.split(" ")[0]
      if (savepointCommand) return rows([], savepointCommand)

      for (const [table, name] of Object.entries(tableNames) as [Table, string][]) {
        if (sql.includes("FROM " + name)) {
          expect(values[0]).toBe(tenant.userId)
          expect([version, semanticsVersion]).toContain(values[1])
          const row = values[1] === semanticsVersion ? pending[table] : legacyRows[table]
          return rows(row ? [row] : [])
        }
        const insert = sql.startsWith("INSERT INTO " + name)
        if (!insert && !sql.startsWith("UPDATE " + name)) continue
        const offset = table === "producer" && !insert ? 5 : 0
        expect(values.slice(offset, offset + 2)).toEqual([tenant.userId, semanticsVersion])
        const current = pending[table]
        expect(!!current).toBe(!insert)
        const revision = table === "generation" || insert ? "1" : String(BigInt(String(current?.revision)) + 1n)
        if (table === "generation") {
          if (insert) {
            expect(values).toEqual([tenant.userId, semanticsVersion, consent.expectedConsentVersion])
            pending.generation = { ...explicit, generation: "1", consentVersion: values[2] }
          } else {
            expect(values).toEqual([tenant.userId, semanticsVersion, current?.generation, current?.consentVersion, consent.expectedConsentVersion])
            pending.generation = { ...explicit, generation: String(BigInt(String(current?.generation)) + 1n), consentVersion: values[4] }
          }
        }
        else if (table === "producer") pending.producer = { ...explicit, sourceGeneration: values[offset + 2], revision,
          ...columnValues(producerColumns, insert ? values.slice(3) : values.slice(0, 5)) }
        else if (table === "verifier") pending.verifier = { ...explicit, sourceGeneration: values[2], producerRevision: values[3],
          revision, ...columnValues(verifierColumns, values.slice(insert ? 4 : 5)) }
        else pending.certificate = { ...explicit, sourceGeneration: values[2], producerRevision: values[3], verifierRevision: values[4] }
        return rows(table === "generation" ? [pending.generation!] : [{}], insert ? "INSERT" : "UPDATE")
      }

      if (sql.includes('FROM "agent_sessions" AS session')) {
        expect(values).toEqual(values.length === 2 ? [tenant.userId, owner.sessionId] : [tenant.userId])
        return rows(values.length === 2 ? [] : [{ id: owner.sessionId, userId: owner.userId, status: "completed" }])
      }
      if (sql.startsWith('SELECT "id" FROM "agent_sessions"')) {
        expect(values).toEqual([owner.sessionId, owner.userId])
        return rows([{ id: owner.sessionId }])
      }
      if (sql.startsWith('SELECT turn."id" AS "turnId"')) {
        expect(values).toEqual([owner.sessionId, owner.userId, null, null, 64, ...EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES])
        expect(sql).toContain('turn."executionMode" = \'canonical_task_graph\'')
        return rows([{ turnId: owner.turnId, rootTaskId: owner.rootTaskId, status: "failed", hasLocator: true,
          createdAt: "2026-12-01T10:00:00.000Z" }])
      }
      if (sql.startsWith('INSERT INTO "agent_root_history_eligible_candidates"')) {
        expect(values).toEqual([...scopeArgs, owner.sessionId, owner.rootTaskId, ...position])
        expect(pending.candidate).toBeUndefined()
        pending.candidate = { ...owner, semanticsVersion, sourceGeneration, scopeKey, xid8,
          terminalEventId: terminalId, witnessEventId: witnessId, serverEncoding: "UTF8", candidateId: "123" }
        return rows([{ candidateId: "123" }], "INSERT")
      }
      if (sql.startsWith('INSERT INTO "agent_root_history_session_runs"')) {
        expect(values).toEqual([...scopeArgs, owner.sessionId, ...position, ...position, "123", "123"])
        expect(pending.run).toBeUndefined()
        pending.run = { ...explicit, sourceGeneration, scopeKey, sessionId: owner.sessionId,
          serverEncoding: "UTF8", ...columnValues(runColumns, values.slice(5)) }
        return { ...rows([], "INSERT"), rowCount: 1 }
      }
      if (sql.includes('FROM "agent_root_history_eligible_candidates" AS candidate')) {
        expect(values.slice(0, 3)).toEqual(scopeArgs.slice(0, 3))
        if (!pending.candidate) return rows([])
        if (sql.endsWith("LIMIT 2 FOR SHARE")) {
          expect(values).toEqual([...scopeArgs, owner.sessionId, ...position])
          const { witnessEventId, serverEncoding: _encoding, ...candidate } = pending.candidate
          return rows([{ ...candidate, terminalWitnessEventId: witnessEventId }])
        }
        return rows([pending.candidate])
      }
      if (sql.includes('FROM "agent_root_history_session_runs" AS run')) {
        expect(values.slice(0, 3)).toEqual(scopeArgs.slice(0, 3))
        return rows(pending.run ? [pending.run] : [])
      }
      return source.client.query(sql, [...values])
    })
    const client = { query, release: vi.fn() } as unknown as pg.PoolClient
    const pool = { connect: async () => client }
    const build = (intent: RootTaskHistoryEligibleOwnerBuildIntent = advance) =>
      runExplicitObjectiveRootTaskHistoryEligibleOwnerBuildStep(pool, tenant, intent, async () => true)
    const readProof = async (target: { userId: string; semanticsVersion: number }) => {
      await query("BEGIN ISOLATION LEVEL READ COMMITTED")
      try {
        const lock = await acquireRootTaskHistoryChronologyLock(client, owner.userId)
        return await readRootTaskHistoryEligibleCoverageCertificateStrict(client, target, lock)
      } finally { await query("ROLLBACK") }
    }

    await expect(readProof(legacy)).resolves.toEqual({ status: "exact", certificate: old })
    await expect(readProof(explicit)).resolves.toEqual({ status: "unavailable" })
    await expect(build({ ...advance, expectedSourceGeneration: old.sourceGeneration })).resolves.toEqual({ status: "unavailable" })
    expect(durable).toEqual({})
    await expect(runExplicitObjectiveRootTaskHistoryEligibleOwnerBuildStep(pool, tenant,
      { ...consent, kind: "bootstrap" })).resolves.toEqual({ status: "unavailable" })
    expect(durable).toEqual({})
    await expect(build({ ...consent, kind: "bootstrap" })).resolves.toEqual({ status: "bootstrapped", sourceGeneration, replayed: false })
    expect(Object.keys(durable)).toEqual(["generation"])
    expect(durable.generation).toMatchObject({ ...explicit, generation: sourceGeneration, consentVersion: consent.expectedConsentVersion })

    await expect(build()).resolves.toEqual({ status: "advanced", phase: "producer", sourceGeneration })
    expect(durable.producer).toMatchObject({ ...explicit, revision: "2", lastExhaustedSessionId: owner.sessionId })
    expect(durable.candidate).toMatchObject({ ...explicit, scopeKey, terminalEventId: terminalId, witnessEventId: witnessId })
    expect(durable.run).toMatchObject({ ...explicit, scopeKey, oldestCandidateId: "123", newestCandidateId: "123" })
    await expect(build()).resolves.toEqual({ status: "advanced", phase: "producer", sourceGeneration })
    expect(durable.producer).toMatchObject({ ...explicit, revision: "3", phase: "raw_scan_exhausted" })
    expect(durable.verifier).toBeUndefined()

    for (const phase of ["raw_to_candidate", "candidate_to_source", "run_integrity", "scans_exhausted"]) {
      await expect(build()).resolves.toEqual({ status: "advanced", phase: "verifier", sourceGeneration })
      expect(durable.verifier).toMatchObject({ ...explicit, phase, producerRevision: "3", rawLastSessionId: owner.sessionId })
      expect(durable.certificate).toBeUndefined()
    }
    const certificate = { ...explicit, sourceGeneration, producerRevision: "3", verifierRevision: "5" }
    await expect(build()).resolves.toEqual({ status: "ready", certificate, replayed: false })
    await expect(build()).resolves.toEqual({ status: "ready", certificate, replayed: true })
    expect(durable.certificate).toEqual(certificate)
    expect(source.calls.filter(call => call.sql.startsWith('SELECT event."id" AS "terminalEventId"')).map(call => call.args))
      .toEqual(Array.from({ length: 3 }, () => [owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, null, version, digest,
        ...EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES]))
    expect(query.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO " + tableNames.certificate))).toHaveLength(1)
    await expect(readProof(explicit)).resolves.toEqual({ status: "exact", certificate })
    await expect(readProof(legacy)).resolves.toEqual({ status: "exact", certificate: old })

    const beforeRevokedRebind = structuredClone(durable.generation)
    consent.expectedConsentVersion = 5
    revokeAfterRebind = true
    await expect(build({ kind: "bootstrap", expectedConsentVersion: 5 })).resolves.toEqual({ status: "unavailable" })
    expect(durable.generation).toEqual(beforeRevokedRebind)
    expect(durable.certificate).toEqual(certificate)
  })
})

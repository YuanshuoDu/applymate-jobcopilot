import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import type { RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import {
  beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint, compareAndSetRootTaskHistoryEligibleVerifierCheckpoint,
  readRootTaskHistoryEligibleVerifierCheckpoint, type RootTaskHistoryEligibleVerifierCheckpoint,
} from "./root-task-history-eligible-verifier-checkpoint.js"
import {
  type RootTaskHistoryEligibleVerifierProgress, type RootTaskHistoryEligibleVerifierRawCursor,
} from "./root-task-history-eligible-verifier-cursor.js"

const mocks = vi.hoisted(() => ({
  assert: vi.fn(), generation: vi.fn(), coverage: vi.fn(), order: [] as string[],
}))
vi.mock("./root-task-history-chronology-witness.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-chronology-witness.js")>(),
  assertRootTaskHistoryChronologyTransaction: mocks.assert,
}))
vi.mock("./root-task-history-eligible-generation.js", () => ({ readRootTaskHistoryEligibleSourceGeneration: mocks.generation }))
vi.mock("./root-task-history-eligible-coverage-checkpoint.js", () => ({ readRootTaskHistoryEligibleCoverageCheckpoint: mocks.coverage }))

const owner = { userId: "owner-1", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
const lock = { userId: owner.userId, xid8: "92" } as RootTaskHistoryChronologyLock
const generation = "9223372036854775806"
const initial: RootTaskHistoryEligibleVerifierProgress = {
  phase: "raw_to_candidate", rawCursor: null, candidateCursor: null, runCursor: null,
}
const names = ["phase", "rawLastSessionId", "rawActiveSessionId", "rawActiveTurnCreatedAt", "rawActiveTurnId",
  "candidateScopeKey", "candidateXid8", "candidateTurnId", "candidateTerminalEventId", "candidateWitnessEventId",
  "runScopeKey", "runSessionId", "runNewestXid8", "runNewestTurnId", "runNewestTerminalEventId", "runNewestWitnessEventId"]
type Row = Record<string, unknown>
type Call = { sql: string; values: unknown[] }

function progressFrom(values: readonly unknown[]): RootTaskHistoryEligibleVerifierProgress {
  return {
    phase: values[0] as RootTaskHistoryEligibleVerifierProgress["phase"],
    rawCursor: values[1] === null && values[2] === null ? null : {
      lastSessionId: values[1] as string | null, activeSessionId: values[2] as string | null,
      activeTurnCreatedAt: values[3] as string | null, activeTurnId: values[4] as string | null,
    },
    candidateCursor: values[5] === null ? null : { scopeKey: values[5] as string, xid8: values[6] as string,
      turnId: values[7] as string, terminalEventId: values[8] as string, witnessEventId: values[9] as string },
    runCursor: values[10] === null ? null : { scopeKey: values[10] as string, sessionId: values[11] as string,
      newestXid8: values[12] as string, newestTurnId: values[13] as string,
      newestTerminalEventId: values[14] as string, newestWitnessEventId: values[15] as string },
  }
}
function makeRow(progress: RootTaskHistoryEligibleVerifierProgress, source = generation, producer = "8", revision = "1"): Row {
  const raw = progress.rawCursor, candidate = progress.candidateCursor, run = progress.runCursor
  return { userId: owner.userId, semanticsVersion: owner.semanticsVersion, sourceGeneration: source,
    producerRevision: producer, revision, phase: progress.phase,
    rawLastSessionId: raw?.lastSessionId ?? null, rawActiveSessionId: raw?.activeSessionId ?? null,
    rawActiveTurnCreatedAt: raw?.activeTurnCreatedAt ?? null, rawActiveTurnId: raw?.activeTurnId ?? null,
    candidateScopeKey: candidate?.scopeKey ?? null, candidateXid8: candidate?.xid8 ?? null,
    candidateTurnId: candidate?.turnId ?? null, candidateTerminalEventId: candidate?.terminalEventId ?? null,
    candidateWitnessEventId: candidate?.witnessEventId ?? null,
    runScopeKey: run?.scopeKey ?? null, runSessionId: run?.sessionId ?? null, runNewestXid8: run?.newestXid8 ?? null,
    runNewestTurnId: run?.newestTurnId ?? null, runNewestTerminalEventId: run?.newestTerminalEventId ?? null,
    runNewestWitnessEventId: run?.newestWitnessEventId ?? null }
}
function rowValues(row: Row): unknown[] { return names.map(name => row[name]) }
function fake(initialRow: Row | null = null, cursorOrder = true, ambiguous = false, failUpdate = false) {
  let saved = initialRow, snapshot: Row | null = null
  let ordered = cursorOrder
  const calls: Call[] = []
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values: [...values] })
    if (sql.startsWith("SAVEPOINT ")) { snapshot = saved ? { ...saved } : null; return { rows: [], rowCount: 0 } }
    if (sql.startsWith("ROLLBACK TO SAVEPOINT")) { saved = snapshot; return { rows: [], rowCount: 0 } }
    if (sql.startsWith("RELEASE SAVEPOINT")) { snapshot = null; return { rows: [], rowCount: 0 } }
    if (sql.includes('AS "advances"')) return { rows: [{ advances: ordered }], rowCount: 1 }
    if (sql.includes('FROM "agent_root_history_eligible_verifier_checkpoints"'))
      return { rows: saved ? Array.from({ length: ambiguous ? 2 : 1 }, () => ({ ...saved })) : [], rowCount: saved ? ambiguous ? 2 : 1 : 0 }
    if (sql.startsWith('INSERT INTO "agent_root_history_eligible_verifier_checkpoints"')) {
      if (saved) return { rows: [], rowCount: 0 }
      saved = makeRow(progressFrom(values.slice(4)), String(values[2]), String(values[3]), "1")
      return { rows: [{}], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE "agent_root_history_eligible_verifier_checkpoints"')) {
      if (failUpdate) return { rows: [], rowCount: 0 }
      if (!saved) return { rows: [], rowCount: 0 }
      const restarting = sql.includes('"sourceGeneration"=$1::bigint')
      const oldState = restarting ? values.slice(23, 39) : values.slice(21, 37)
      const identityMatches = restarting
        ? saved.sourceGeneration === values[20] && saved.producerRevision === values[21] && saved.revision === values[22]
          && JSON.stringify(rowValues(saved)) === JSON.stringify(oldState)
        : saved.userId === values[0] && saved.semanticsVersion === values[1] && saved.sourceGeneration === values[2]
          && saved.producerRevision === values[3] && saved.revision === values[4]
          && JSON.stringify(rowValues(saved)) === JSON.stringify(oldState)
      if (!identityMatches || BigInt(String(saved.revision)) >= BigInt(String(values.at(-1)))) return { rows: [], rowCount: 0 }
      const nextState = restarting ? values.slice(2, 18) : values.slice(5, 21)
      saved = makeRow(progressFrom(nextState), restarting ? String(values[0]) : String(saved.sourceGeneration),
        restarting ? String(values[1]) : String(saved.producerRevision), (BigInt(String(saved.revision)) + 1n).toString())
      return { rows: [{}], rowCount: 1 }
    }
    throw new Error("unexpected verifier checkpoint SQL")
  })
  return { client: { query } as unknown as Parameters<typeof beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint>[0],
    calls, setCursorOrder(value: boolean) { ordered = value }, get checkpoint() { return saved } }
}
function configure(options: { generation?: string | null; coverage?: "exact" | "absent"; phase?: string; coverageGeneration?: string; producerRevision?: string } = {}) {
  mocks.order.length = 0
  mocks.assert.mockImplementation(async () => { mocks.order.push("lock") })
  mocks.generation.mockImplementation(async () => {
    mocks.order.push("generation")
    return options.generation === null ? { status: "absent" } : { status: "exact", generation: options.generation ?? generation }
  })
  mocks.coverage.mockImplementation(async () => {
    mocks.order.push("coverage")
    return options.coverage === "absent" ? { status: "absent", sourceGeneration: options.generation ?? generation }
      : { status: "exact", checkpoint: { ...owner, sourceGeneration: options.coverageGeneration ?? options.generation ?? generation,
        revision: options.producerRevision ?? "8", phase: options.phase ?? "raw_scan_exhausted",
        rawCursor: null, candidateCursor: null, runCursor: null } }
  })
}
async function begin(db: ReturnType<typeof fake>) {
  const result = await beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, lock)
  if (result.status !== "exact") throw new Error("checkpoint unavailable")
  return result.checkpoint
}
async function advance(db: ReturnType<typeof fake>, expected: RootTaskHistoryEligibleVerifierCheckpoint,
  next: RootTaskHistoryEligibleVerifierProgress) {
  return compareAndSetRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, expected, next, lock)
}

beforeEach(() => { vi.clearAllMocks(); configure() })

describe("private eligible history verifier checkpoint", () => {
  it("initializes and replays only the exact current C7 exhausted revision", async () => {
    const db = fake()
    const first = await begin(db)
    expect(first).toMatchObject({ sourceGeneration: generation, producerRevision: "8", revision: "1", ...initial })
    await expect(beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, lock))
      .resolves.toMatchObject({ status: "exact", replayed: true, checkpoint: { revision: "1" } })
    expect(db.calls.filter(call => call.sql.startsWith("INSERT INTO")).length).toBe(1)
    expect(mocks.order.slice(0, 4)).toEqual(["lock", "lock", "generation", "coverage"])
    expect(mocks.coverage).toHaveBeenCalledWith(db.client, owner, lock)
  })

  it.each([
    { generation: null }, { coverage: "absent" as const }, { phase: "session_scan" },
  ])("does not create verifier progress without an exhausted current producer proof %j", async options => {
    configure(options)
    const db = fake()
    await expect(beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, lock))
      .resolves.toEqual({ status: "unavailable" })
    await expect(readRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, lock)).resolves.toEqual({ status: "unavailable" })
    expect(db.calls.some(call => call.sql.startsWith("INSERT INTO"))).toBe(false)
  })

  it("rejects wrong owner, stale generation and a changed producer revision", async () => {
    const db = fake(makeRow(initial, generation, "7", "9"))
    await expect(readRootTaskHistoryEligibleVerifierCheckpoint(db.client, { ...owner, userId: "owner-2" }, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    await expect(readRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    configure({ producerRevision: "9" })
    await expect(beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.calls.some(call => call.sql.startsWith("UPDATE "))).toBe(false)
  })

  it("rejects ambiguous stored progress and a producer proof from another generation", async () => {
    const ambiguous = fake(makeRow(initial), true, true)
    await expect(readRootTaskHistoryEligibleVerifierCheckpoint(ambiguous.client, owner, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    configure({ generation: "7", coverageGeneration: "6" })
    const drift = fake()
    await expect(beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(drift.client, owner, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(drift.calls.some(call => call.sql.startsWith("INSERT INTO"))).toBe(false)
  })

  it("advances each independent cursor and phase in order and replays only an exact committed step", async () => {
    const db = fake()
    let current = await begin(db)
    const active: RootTaskHistoryEligibleVerifierRawCursor = { lastSessionId: null, activeSessionId: "session-a",
      activeTurnCreatedAt: null, activeTurnId: null }
    const raw = { ...initial, rawCursor: active }
    current = (await advance(db, current, raw)).checkpoint
    const turn = { ...raw, rawCursor: { ...active, activeTurnCreatedAt: "2026-12-01T10:00:00.000Z", activeTurnId: "turn-a" } }
    const committed = await advance(db, current, turn)
    expect(committed).toMatchObject({ status: "exact", replayed: false, checkpoint: { revision: "3" } })
    await expect(advance(db, current, turn)).resolves.toMatchObject({ status: "exact", replayed: true, checkpoint: { revision: "3" } })
    current = committed.checkpoint
    const finishedRaw = { ...turn, rawCursor: { lastSessionId: "session-a", activeSessionId: null,
      activeTurnCreatedAt: null, activeTurnId: null } }
    current = (await advance(db, current, finishedRaw)).checkpoint
    const candidatePhase = { ...finishedRaw, phase: "candidate_to_source" as const }
    current = (await advance(db, current, candidatePhase)).checkpoint
    const candidate = { ...candidatePhase, candidateCursor: { scopeKey: "a".repeat(64), xid8: "18446744073709551614",
      turnId: "turn-z", terminalEventId: "event-z", witnessEventId: "witness-z" } }
    current = (await advance(db, current, candidate)).checkpoint
    const olderCandidate = { ...candidate, candidateCursor: { ...candidate.candidateCursor, xid8: "18446744073709551613" } }
    const candidateExpected = current
    current = (await advance(db, current, olderCandidate)).checkpoint
    const candidateOrder = db.calls.find(call => call.sql.includes('AS "advances"'))
    expect(candidateOrder?.sql).toContain('COLLATE "C"')
    expect(candidateOrder?.sql).toContain('ROW($2::xid8,$3::text COLLATE "C"')
    db.setCursorOrder(false)
    await expect(advance(db, candidateExpected, olderCandidate)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.checkpoint).toEqual(makeRow(olderCandidate, generation, "8", "7"))
    db.setCursorOrder(true)
    const runPhase = { ...olderCandidate, phase: "run_integrity" as const }
    current = (await advance(db, current, runPhase)).checkpoint
    const run = { ...runPhase, runCursor: { scopeKey: "a".repeat(64), sessionId: "session-a", newestXid8: "50",
      newestTurnId: "turn-a", newestTerminalEventId: "event-a", newestWitnessEventId: "witness-a" } }
    current = (await advance(db, current, run)).checkpoint
    const nextRun = { ...run, runCursor: { ...run.runCursor, newestXid8: "51" } }
    current = (await advance(db, current, nextRun)).checkpoint
    const runOrder = db.calls.filter(call => call.sql.includes('AS "advances"')).at(-1)
    expect(runOrder?.sql).toContain('ROW($1::varchar(64) COLLATE "C",$2::text,$3::xid8')
    expect(runOrder?.sql).not.toContain('$2::text COLLATE "C"')
    const done = { ...nextRun, phase: "scans_exhausted" as const }
    current = (await advance(db, current, done)).checkpoint
    expect(current).toMatchObject({ revision: "11", phase: "scans_exhausted", sourceGeneration: generation, producerRevision: "8" })
    await expect(advance(db, current, { ...done, phase: "raw_to_candidate" })).rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it("rejects injected, malformed, regressing and phase-skipping cursor progress without writes", async () => {
    const db = fake()
    const current = await begin(db)
    const bad: unknown[] = [
      { ...initial, candidateCursor: { scopeKey: "f".repeat(64), xid8: "1", turnId: "t", terminalEventId: "e", witnessEventId: "w" } },
      { ...initial, phase: "run_integrity", runCursor: null },
      { ...initial, rawCursor: { lastSessionId: "session-z", activeSessionId: "session-a", activeTurnCreatedAt: null, activeTurnId: null } },
      { ...initial, rawCursor: { lastSessionId: null, activeSessionId: "session-a", activeTurnCreatedAt: "2026-12-01T10:00:00.000Z", activeTurnId: "" } },
      { ...initial, unknown: true },
    ]
    for (const value of bad) await expect(advance(db, current, value as RootTaskHistoryEligibleVerifierProgress))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.calls.some(call => call.sql.startsWith("UPDATE "))).toBe(false)
    await expect(advance(db, current, initial)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.calls.some(call => call.sql.startsWith("UPDATE "))).toBe(false)
  })

  it("rejects candidate or run keyset regression under the indexed PostgreSQL collation", async () => {
    const db = fake(null, false)
    let current = await begin(db)
    const raw = { ...initial, rawCursor: { lastSessionId: "session-a", activeSessionId: null,
      activeTurnCreatedAt: null, activeTurnId: null } }
    current = (await advance(db, current, raw)).checkpoint
    const candidatePhase = { ...raw, phase: "candidate_to_source" as const }
    current = (await advance(db, current, candidatePhase)).checkpoint
    const first = { ...candidatePhase, candidateCursor: { scopeKey: "a".repeat(64), xid8: "5", turnId: "turn-a",
      terminalEventId: "event-a", witnessEventId: "witness-a" } }
    current = (await advance(db, current, first)).checkpoint
    const regressed = { ...first, candidateCursor: { ...first.candidateCursor, scopeKey: "0".repeat(64) } }
    await expect(advance(db, current, regressed)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.checkpoint).toEqual(makeRow(first, generation, "8", "4"))
    expect(db.calls.some(call => call.sql.includes('AS "advances"') && call.values[0] === first.candidateCursor.scopeKey)).toBe(true)
    expect(db.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)
  })

  it("restarts only on a newer generation with fresh exhausted proof and discards every old cursor", async () => {
    const oldProgress: RootTaskHistoryEligibleVerifierProgress = { ...initial, rawCursor: {
      lastSessionId: "session-z", activeSessionId: null, activeTurnCreatedAt: null, activeTurnId: null,
    } }
    const db = fake(makeRow(oldProgress, "4", "7", "9"))
    configure({ generation: "5", coverageGeneration: "5", producerRevision: "2" })
    const result = await beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, lock)
    expect(result).toMatchObject({ status: "exact", replayed: false, checkpoint: {
      sourceGeneration: "5", producerRevision: "2", revision: "10", phase: "raw_to_candidate",
      rawCursor: null, candidateCursor: null, runCursor: null,
    } })
    const update = db.calls.find(call => call.sql.startsWith("UPDATE "))
    expect(update?.sql).toContain('"sourceGeneration"=$21::bigint')
    expect(update?.values.slice(20, 23)).toEqual(["4", "7", "9"])
    const stale: RootTaskHistoryEligibleVerifierCheckpoint = { ...owner, sourceGeneration: "4", producerRevision: "7",
      revision: "9", ...oldProgress }
    await expect(compareAndSetRootTaskHistoryEligibleVerifierCheckpoint(db.client, owner, stale, oldProgress, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it("rolls back failed compare-and-set and refuses native revision overflow", async () => {
    const overflowDb = fake(makeRow(initial, generation, "8", "9223372036854775807"))
    configure({ generation: "9223372036854775807", coverageGeneration: "9223372036854775807", producerRevision: "8" })
    await expect(beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(overflowDb.client, owner, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(overflowDb.calls.some(call => call.sql.startsWith("UPDATE "))).toBe(false)

    configure()
    const db = fake()
    const current = await begin(db)
    const next = { ...initial, rawCursor: { lastSessionId: null, activeSessionId: "session-a",
      activeTurnCreatedAt: null, activeTurnId: null } }
    const prior = db.checkpoint
    const update = db.calls.length
    db.calls.push({ sql: "simulate stale row", values: [] })
    const stale = { ...current, revision: "9" }
    await expect(advance(db, stale, next)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.checkpoint).toEqual(prior)
    expect(db.calls.slice(update).some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)

    const dbFailure = fake(null, true, false, true)
    const beforeFailure = await begin(dbFailure)
    await expect(advance(dbFailure, beforeFailure, next)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(dbFailure.checkpoint).toMatchObject({ revision: "1", phase: "raw_to_candidate" })
    expect(dbFailure.calls.some(call => call.sql.startsWith('UPDATE "agent_root_history_eligible_verifier_checkpoints"'))).toBe(true)
    expect(dbFailure.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)

    const maxRevision: RootTaskHistoryEligibleVerifierCheckpoint = { ...owner, sourceGeneration: generation,
      producerRevision: "8", revision: "9223372036854775807", ...initial }
    const atLimit = fake(makeRow(initial, generation, "8", "9223372036854775807"))
    await expect(advance(atLimit, maxRevision, next)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(atLimit.calls.some(call => call.sql.startsWith('UPDATE "agent_root_history_eligible_verifier_checkpoints"'))).toBe(false)
  })
})

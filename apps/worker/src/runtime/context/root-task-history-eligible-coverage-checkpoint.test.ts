import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { assertRootTaskHistoryChronologyTransaction, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import {
  beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint, compareAndSetRootTaskHistoryEligibleCoverageCheckpoint,
  readRootTaskHistoryEligibleCoverageCheckpoint,
  type RootTaskHistoryEligibleCoverageCheckpoint, type RootTaskHistoryEligibleCoverageProgress,
} from "./root-task-history-eligible-coverage-checkpoint.js"

vi.mock("./root-task-history-chronology-witness.js", () => ({ assertRootTaskHistoryChronologyTransaction: vi.fn() }))

const owner = { userId: "owner-1", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
const generation = "9223372036854775806"
const lock = { userId: owner.userId, xid8: "92" } as RootTaskHistoryChronologyLock
const initial: RootTaskHistoryEligibleCoverageProgress = { phase: "session_scan", lastExhaustedSessionId: null, activeSession: null }
type QueryCall = { sql: string; values: unknown[] }
type DbRow = Record<string, unknown>

function fromCheckpoint(value: RootTaskHistoryEligibleCoverageCheckpoint | null): DbRow | null {
  if (!value) return null
  const active = value.activeSession
  return { userId: value.userId, semanticsVersion: value.semanticsVersion, sourceGeneration: value.sourceGeneration,
    revision: value.revision, phase: value.phase, lastExhaustedSessionId: value.lastExhaustedSessionId,
    activeSessionId: active?.sessionId ?? null, activeTurnCreatedAt: active?.lastTurnKey?.createdAt ?? null,
    activeTurnId: active?.lastTurnKey?.turnId ?? null }
}
function fromProgress(progress: RootTaskHistoryEligibleCoverageProgress, revision: string,
  sourceGeneration = generation): RootTaskHistoryEligibleCoverageCheckpoint {
  return { ...owner, sourceGeneration, revision, ...progress }
}
function fake(options: { generation?: string | null; generationReads?: readonly (string | null)[]; checkpoint?: RootTaskHistoryEligibleCoverageCheckpoint | null } = {}) {
  let saved = options.checkpoint ?? null
  let savepointSnapshot: RootTaskHistoryEligibleCoverageCheckpoint | null = null
  let generationRead = 0
  const calls: QueryCall[] = []
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values: [...values] })
    if (sql.includes("ROLLBACK TO SAVEPOINT")) { saved = savepointSnapshot; return { rows: [], rowCount: 0 } }
    if (sql.includes("SAVEPOINT ")) { savepointSnapshot = saved; return { rows: [], rowCount: 0 } }
    if (sql.includes("RELEASE SAVEPOINT")) { savepointSnapshot = null; return { rows: [], rowCount: 0 } }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
      const read = options.generationReads && generationRead < options.generationReads.length
        ? options.generationReads[generationRead++]
        : Object.prototype.hasOwnProperty.call(options, "generation") ? options.generation : generation
      return read === null ? { rows: [], rowCount: 0 }
        : { rows: [{ userId: owner.userId, semanticsVersion: owner.semanticsVersion, generation: read }], rowCount: 1 }
    }
    if (sql.startsWith("INSERT INTO \"agent_root_history_eligible_coverage_checkpoints\"")) {
      if (saved) return { rows: [], rowCount: 0 }
      saved = fromProgress({ phase: values[3] as "session_scan" | "raw_scan_exhausted",
        lastExhaustedSessionId: values[4] as string | null,
        activeSession: values[5] === null ? null : { sessionId: values[5] as string, lastTurnKey: values[6] === null ? null
          : { createdAt: values[6] as string, turnId: values[7] as string } } }, "1")
      return { rows: [{ userId: owner.userId }], rowCount: 1 }
    }
    if (sql.startsWith("UPDATE \"agent_root_history_eligible_coverage_checkpoints\"")) {
      const current = fromCheckpoint(saved)
      if (sql.includes('SET "sourceGeneration"=$1::bigint')) {
        const matches = current && current.sourceGeneration === values[3] && current.revision === values[4]
          && current.phase === values[5] && current.lastExhaustedSessionId === values[6]
          && current.activeSessionId === values[7] && current.activeTurnCreatedAt === values[8] && current.activeTurnId === values[9]
        if (!matches) return { rows: [], rowCount: 0 }
        saved = fromProgress(initial, (BigInt(String(current.revision)) + 1n).toString(), String(values[0]))
        return { rows: [{ userId: owner.userId }], rowCount: 1 }
      }
      const matches = current && current.phase === values[8] && current.revision === values[9]
        && current.lastExhaustedSessionId === values[10] && current.activeSessionId === values[11]
        && current.activeTurnCreatedAt === values[12] && current.activeTurnId === values[13]
        && current.sourceGeneration === values[7] && current.userId === values[5] && current.semanticsVersion === values[6]
      if (!matches || BigInt(String(current.revision)) >= BigInt(String(values[14]))) return { rows: [], rowCount: 0 }
      saved = fromProgress({ phase: values[0] as "session_scan" | "raw_scan_exhausted",
        lastExhaustedSessionId: values[1] as string | null,
        activeSession: values[2] === null ? null : { sessionId: values[2] as string, lastTurnKey: values[3] === null ? null
          : { createdAt: values[3] as string, turnId: values[4] as string } } }, (BigInt(String(current.revision)) + 1n).toString())
      return { rows: [{ userId: owner.userId }], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_root_history_eligible_coverage_checkpoints"')) {
      const row = fromCheckpoint(saved)
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    throw new Error("unexpected_checkpoint_sql")
  })
  return { client: { query } as unknown as Parameters<typeof readRootTaskHistoryEligibleCoverageCheckpoint>[0], calls,
    get checkpoint() { return saved } }
}
function advance(fakeDb: ReturnType<typeof fake>, expected: RootTaskHistoryEligibleCoverageCheckpoint | null,
  next: RootTaskHistoryEligibleCoverageProgress, sourceGeneration = generation) {
  return compareAndSetRootTaskHistoryEligibleCoverageCheckpoint(fakeDb.client, { ...owner, sourceGeneration, expected, next }, lock)
}

describe("private eligible history coverage checkpoint", () => {
  it("reads absent state only after the same-client owner chronology proof and exact existing generation", async () => {
    const db = fake()
    await expect(readRootTaskHistoryEligibleCoverageCheckpoint(db.client, owner, lock))
      .resolves.toEqual({ status: "absent", sourceGeneration: generation })
    expect(vi.mocked(assertRootTaskHistoryChronologyTransaction)).toHaveBeenCalledWith(db.client, owner.userId, lock)
    expect(db.calls.map(call => call.sql.includes('FROM "agent_root_history_eligible_source_generations"'))).toEqual([true, false])
    expect(db.calls[0]?.sql).toContain("FOR SHARE")
  })

  it("initializes only the empty cursor for an exact existing generation and replays without a write", async () => {
    const db = fake()
    const created = await advance(db, null, initial)
    expect(created).toMatchObject({ status: "exact", replayed: false, checkpoint: { revision: "1", sourceGeneration: generation } })
    const replay = await advance(db, null, initial)
    expect(replay).toMatchObject({ status: "exact", replayed: true, checkpoint: { revision: "1" } })
    expect(db.calls.filter(call => call.sql.startsWith("INSERT INTO")).length).toBe(1)
    expect(db.calls.some(call => call.sql.startsWith("UPDATE "))).toBe(false)
  })

  it("begins from current durable state and restarts a stale generation without carrying cursors", async () => {
    const empty = fake()
    const first = await beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint(empty.client, owner, lock)
    expect(first).toMatchObject({ status: "exact", replayed: false,
      checkpoint: { sourceGeneration: generation, revision: "1", phase: "session_scan", lastExhaustedSessionId: null, activeSession: null } })
    await expect(beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint(empty.client, owner, lock))
      .resolves.toMatchObject({ replayed: true, checkpoint: { revision: "1" } })

    const oldProgress: RootTaskHistoryEligibleCoverageProgress = { phase: "session_scan", lastExhaustedSessionId: "session-a",
      activeSession: { sessionId: "session-b", lastTurnKey: { createdAt: "2026-12-01T10:00:00.000Z", turnId: "turn-z" } } }
    const old = fromProgress(oldProgress, "9", "4")
    const changed = fake({ generation: "7", checkpoint: old })
    const restarted = await beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint(changed.client, owner, lock)
    expect(restarted).toMatchObject({ status: "exact", replayed: false, checkpoint: {
      sourceGeneration: "7", revision: "10", phase: "session_scan", lastExhaustedSessionId: null, activeSession: null,
    } })
    expect(changed.calls.find(call => call.sql.startsWith("UPDATE "))?.sql).toContain('"sourceGeneration"=$1::bigint')
    await expect(advance(changed, old, { ...initial, activeSession: { sessionId: "session-b", lastTurnKey: null } }, "4"))
      .rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it("rolls back a restart if the authoritative generation changes during verification", async () => {
    const old = fromProgress(initial, "9", "4")
    const race = fake({ generation: "7", generationReads: ["7", "8"], checkpoint: old })
    await expect(beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint(race.client, owner, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(race.checkpoint).toEqual(old)
    expect(race.calls.some(call => call.sql.includes("ROLLBACK TO SAVEPOINT root_history_eligible_coverage_restart"))).toBe(true)
  })

  it("enforces monotonic C-ordered Session and immutable Turn cursors through terminal phase", async () => {
    const db = fake()
    let current = (await advance(db, null, initial)).checkpoint
    const active: RootTaskHistoryEligibleCoverageProgress = { ...initial,
      activeSession: { sessionId: "session-a", lastTurnKey: null } }
    current = (await advance(db, current, active)).checkpoint
    const firstTurn: RootTaskHistoryEligibleCoverageProgress = { ...active,
      activeSession: { sessionId: "session-a", lastTurnKey: { createdAt: "2026-12-01T10:00:00.000Z", turnId: "turn-a" } } }
    current = (await advance(db, current, firstTurn)).checkpoint
    const secondTurn: RootTaskHistoryEligibleCoverageProgress = { ...firstTurn,
      activeSession: { sessionId: "session-a", lastTurnKey: { createdAt: "2026-12-01T10:00:00.000Z", turnId: "turn-b" } } }
    current = (await advance(db, current, secondTurn)).checkpoint
    const misorderedTurn: RootTaskHistoryEligibleCoverageProgress = { ...secondTurn,
      activeSession: { sessionId: "session-a", lastTurnKey: { createdAt: "2026-12-01T10:00:00.000Z", turnId: "turn-aa" } } }
    await expect(advance(db, current, misorderedTurn)).rejects.toMatchObject({ code: "persistence_conflict" })
    const completed: RootTaskHistoryEligibleCoverageProgress = { phase: "session_scan", lastExhaustedSessionId: "session-a", activeSession: null }
    current = (await advance(db, current, completed)).checkpoint
    const exhausted: RootTaskHistoryEligibleCoverageProgress = { ...completed, phase: "raw_scan_exhausted" }
    current = (await advance(db, current, exhausted)).checkpoint
    await expect(advance(db, current, completed)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(current).toMatchObject({ revision: "6", phase: "raw_scan_exhausted", lastExhaustedSessionId: "session-a" })
    const update = db.calls.find(call => call.sql.startsWith("UPDATE "))
    expect(update?.sql).toContain('"sourceGeneration"=$8::bigint')
    expect(update?.sql).toContain('"phase"=$9 AND "revision"=$10::bigint')
    expect(update?.sql).toContain('"activeTurnCreatedAt" IS NOT DISTINCT FROM $13::timestamp(3)')
  })

  it("rejects stale generation, wrong owner, unavailable generation and malformed progress without writes", async () => {
    const staleCheckpoint = { ...fromProgress(initial, "1"), sourceGeneration: "41" }
    const stale = fake({ checkpoint: staleCheckpoint })
    await expect(readRootTaskHistoryEligibleCoverageCheckpoint(stale.client, owner, lock)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(stale.calls.some(call => call.sql.startsWith("UPDATE ") || call.sql.startsWith("INSERT INTO"))).toBe(false)

    const wrongLock = { ...lock, userId: "owner-2" } as RootTaskHistoryChronologyLock
    const unavailable = fake({ generation: null })
    await expect(advance(unavailable, null, initial)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(unavailable.calls.some(call => call.sql.startsWith("INSERT INTO"))).toBe(false)
    const mismatchedGeneration = fake()
    await expect(advance(mismatchedGeneration, null, initial, "41")).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(mismatchedGeneration.calls.some(call => call.sql.startsWith("INSERT INTO"))).toBe(false)
    const malformed = fake()
    const invalid: RootTaskHistoryEligibleCoverageProgress = { ...initial,
      activeSession: { sessionId: "session-a", lastTurnKey: { createdAt: "not-a-date", turnId: "turn-a" } } }
    await expect(advance(malformed, null, invalid)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(malformed.calls).toHaveLength(0)
    const cOrder = fake()
    const skippedSession: RootTaskHistoryEligibleCoverageProgress = { phase: "session_scan", lastExhaustedSessionId: "session-a",
      activeSession: { sessionId: "session-AA", lastTurnKey: null } }
    await expect(advance(cOrder, null, skippedSession)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(cOrder.calls).toHaveLength(0)
    const noncanonicalGeneration = fake()
    await expect(advance(noncanonicalGeneration, null, initial, "01")).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(noncanonicalGeneration.calls).toHaveLength(0)
    const overflowState = fromProgress(initial, "9223372036854775807")!
    const overflow = fake({ checkpoint: overflowState })
    await expect(advance(overflow, overflowState, { ...initial,
      activeSession: { sessionId: "session-a", lastTurnKey: null } })).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(overflow.calls.some(call => call.sql.startsWith("UPDATE "))).toBe(false)
    vi.mocked(assertRootTaskHistoryChronologyTransaction).mockReset().mockImplementation(async (_client, userId, passedLock) => {
      if (userId !== passedLock.userId) throw Object.assign(new Error("owner_chronology_mismatch"), { code: "persistence_conflict" })
    })
    await expect(compareAndSetRootTaskHistoryEligibleCoverageCheckpoint(malformed.client,
      { ...owner, sourceGeneration: generation, expected: null, next: initial }, wrongLock)).rejects.toMatchObject({ code: "persistence_conflict" })
  })

  it("preserves the prior checkpoint on a stale CAS and rolls back a write if generation changes before verification", async () => {
    const db = fake()
    const before = (await advance(db, null, initial)).checkpoint
    const next: RootTaskHistoryEligibleCoverageProgress = { ...initial,
      activeSession: { sessionId: "session-a", lastTurnKey: null } }
    const after = (await advance(db, before, next)).checkpoint
    await expect(advance(db, before, { ...next, activeSession: { sessionId: "session-b", lastTurnKey: null } }))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.checkpoint).toEqual(after)

    const race = fake({ generationReads: [generation, "17"] })
    await expect(advance(race, null, initial)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(race.checkpoint).toBeNull()
    expect(race.calls.some(call => call.sql.includes("ROLLBACK TO SAVEPOINT"))).toBe(true)
  })
})

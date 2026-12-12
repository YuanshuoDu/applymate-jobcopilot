import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "./root-task-history-origin.js"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleSourceResult, RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import {
  prepareRootTaskHistoryEligibleTerminalMaintenance,
} from "./root-task-history-eligible-terminal-maintenance.js"

const mocks = vi.hoisted(() => ({
  source: vi.fn(), certificate: vi.fn(), insert: vi.fn(), relevant: vi.fn(), membership: vi.fn(),
}))
vi.mock("./root-task-history-eligible-window-source.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-eligible-window-source.js")>(),
  readRootTaskHistoryEligibleSource: mocks.source,
}))
vi.mock("./root-task-history-eligible-coverage-certificate.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-eligible-coverage-certificate.js")>(),
  readRootTaskHistoryEligibleCoverageCertificateStrict: mocks.certificate,
}))
vi.mock("./root-task-history-explicit-terminal-maintenance.js", () => ({
  isRelevantExplicitObjectiveTerminal: mocks.relevant,
  verifyExplicitObjectiveTerminalMembership: mocks.membership,
}))
vi.mock("./root-task-history-eligible-run-insert.js", async importOriginal => ({
  ...await importOriginal<typeof import("./root-task-history-eligible-run-insert.js")>(),
  insertRootTaskHistoryEligibleRunCandidate: mocks.insert,
}))

type Client = Pick<pg.PoolClient, "query">
const userId = "owner-1", sessionId = "session-1", turnId = "turn-1", rootTaskId = "root-1"
const semanticsVersion = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const owner = { userId, sessionId, turnId, rootTaskId }
const source: RootTaskHistoryEligibleSourceTuple = { ...owner, terminalEventId: "terminal-1", witnessEventId: "witness-1",
  xid8: "100", semanticsVersion, scopeKey: "a".repeat(64) }
const exactCertificate = { userId, semanticsVersion, sourceGeneration: "7", producerRevision: "12", verifierRevision: "19" }
const certificateExact = { status: "exact", certificate: exactCertificate }
const certificateUnavailable = { status: "unavailable" }

function fixture(options: { generation?: string; certificates?: unknown[]; source?: RootTaskHistoryEligibleSourceResult
  coverageVersion?: number; relevant?: boolean } = {}) {
  const version = options.coverageVersion ?? semanticsVersion
  const exactSource = { ...source, semanticsVersion: version }
  const exact = { status: "exact", certificate: { ...exactCertificate, semanticsVersion: version } }
  const state = { generation: Object.hasOwn(options, "generation") ? options.generation : "7", projectionRows: 0, projectionSnapshot: 0,
    certificates: [...(options.certificates ?? [exact, exact])],
    source: options.source ?? { status: "proved", source: exactSource }, insertResult: "inserted" as "inserted" | "exact",
    insertError: undefined as unknown, bumpError: undefined as unknown, membershipError: undefined as unknown, trace: [] as string[] }
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("pg_advisory_xact_lock")) { state.trace.push("owner-lock"); return { rows: [], rowCount: 1, command: "SELECT" } }
    if (sql.includes("pg_current_xact_id()")) { state.trace.push("xid"); return { rows: [{ xid8: "100" }], rowCount: 1, command: "SELECT" } }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
      state.trace.push("generation-read")
      expect(values).toEqual([userId, version])
      return state.generation === undefined ? { rows: [], rowCount: 0, command: "SELECT" }
        : { rows: [{ userId, semanticsVersion: version, generation: state.generation,
          ...(version === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION ? { consentVersion: 4 } : {}) }],
        rowCount: 1, command: "SELECT" }
    }
    if (sql.startsWith("UPDATE \"agent_root_history_eligible_source_generations\"")) {
      state.trace.push("generation-bump")
      expect(values.slice(0, 2)).toEqual([userId, version])
      if (state.bumpError) throw state.bumpError
      const current = values[2]
      if (state.generation === undefined || current !== state.generation) return { rows: [], rowCount: 0, command: "UPDATE" }
      state.generation = (BigInt(state.generation) + 1n).toString()
      return { rows: [{ userId, semanticsVersion: version, generation: state.generation }], rowCount: 1, command: "UPDATE" }
    }
    if (sql === "SAVEPOINT root_history_eligible_terminal_projection") {
      state.trace.push("savepoint")
      state.projectionSnapshot = state.projectionRows
      return { rows: [], rowCount: null, command: "SAVEPOINT" }
    }
    if (sql === "ROLLBACK TO SAVEPOINT root_history_eligible_terminal_projection") {
      state.trace.push("rollback-projection")
      state.projectionRows = state.projectionSnapshot
      return { rows: [], rowCount: null, command: "ROLLBACK" }
    }
    if (sql === "RELEASE SAVEPOINT root_history_eligible_terminal_projection") {
      state.trace.push("release-projection")
      return { rows: [], rowCount: null, command: "RELEASE" }
    }
    throw new Error("unexpected_sql")
  })
  const client = { query } as unknown as Client
  mocks.relevant.mockImplementation(async (sameClient: unknown, scopedOwner: unknown) => {
    expect(sameClient).toBe(client)
    expect(scopedOwner).toEqual(owner)
    state.trace.push("explicit-relevance")
    return options.relevant ?? true
  })
  mocks.membership.mockImplementation(async (sameClient: unknown, candidate: unknown) => {
    expect(sameClient).toBe(client)
    expect(candidate).toMatchObject({ ...owner, semanticsVersion: version, sourceGeneration: "7" })
    state.trace.push("membership")
    if (state.membershipError) throw state.membershipError
  })
  mocks.source.mockImplementation(async (sameClient: unknown, scopedOwner: unknown, lock: unknown, coverage: number) => {
    expect(sameClient).toBe(client)
    expect(scopedOwner).toEqual(owner)
    expect(Object.isFrozen(scopedOwner)).toBe(true)
    expect(lock).toBe(fake.lock)
    expect(coverage).toBe(version)
    state.trace.push("source-proof")
    return state.source
  })
  mocks.certificate.mockImplementation(async (sameClient: unknown, scope: unknown, lock: unknown) => {
    expect(sameClient).toBe(client)
    expect(scope).toEqual({ userId, semanticsVersion: version })
    expect(Object.isFrozen(scope)).toBe(true)
    expect(lock).toBe(fake.lock)
    state.trace.push("certificate")
    return state.certificates.shift() ?? exact
  })
  mocks.insert.mockImplementation(async (sameClient: unknown, candidate: unknown) => {
    expect(sameClient).toBe(client)
    expect(candidate).toMatchObject({ ...exactSource, sourceGeneration: "7" })
    expect(Object.isFrozen(candidate)).toBe(true)
    state.trace.push("candidate-insert")
    if (state.insertError) {
      state.projectionRows++
      throw state.insertError
    }
    if (state.insertResult === "inserted") state.projectionRows++
    const result = state.insertResult
    state.insertResult = "exact"
    return result
  })
  const fake = { client, query, state, lock: undefined as unknown as Awaited<ReturnType<typeof acquireRootTaskHistoryChronologyLock>> }
  return (async () => {
    fake.lock = await acquireRootTaskHistoryChronologyLock(client, userId)
    query.mockClear()
    state.trace.length = 0
    return fake
  })()
}

describe("private eligible terminal maintenance", () => {
  beforeEach(() => { vi.clearAllMocks() })

  it("keeps absent generations dormant without reading a certificate or terminal source", async () => {
    const db = await fixture({ generation: undefined })
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    expect(prepared).toEqual({ status: "dormant" })
    expect(mocks.certificate).not.toHaveBeenCalled()
    expect(mocks.source).not.toHaveBeenCalled()
    expect(db.state.trace).not.toContain("generation-bump")
  })

  it("maintains a certified exact source and supports exact replay on the captured client", async () => {
    const db = await fixture()
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    expect(prepared.status).toBe("prepared")
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    expect(db.state.trace.indexOf("generation-read")).toBeLessThan(db.state.trace.indexOf("certificate"))
    await expect(prepared.maintain()).resolves.toEqual({ status: "maintained", projection: "inserted" })
    await expect(prepared.maintain()).resolves.toEqual({ status: "maintained", projection: "exact" })
    expect(db.state.generation).toBe("7")
    expect(db.state.projectionRows).toBe(1)
    expect(mocks.source).toHaveBeenCalledTimes(2)
    expect(mocks.certificate).toHaveBeenCalledTimes(3)
    expect(mocks.relevant).not.toHaveBeenCalled()
    expect(mocks.membership).not.toHaveBeenCalled()
  })

  it("leaves admitted ineligible work unchanged even when coverage is unavailable", async () => {
    const db = await fixture({ certificates: [certificateUnavailable], source: { status: "ineligible" } })
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).resolves.toEqual({ status: "ineligible" })
    expect(db.state.generation).toBe("7")
    expect(db.state.trace).not.toContain("generation-bump")
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it("invalidates an eligible source when initial coverage is unavailable", async () => {
    const db = await fixture({ certificates: [certificateUnavailable] })
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).resolves.toEqual({ status: "invalidated", reason: "coverage_unavailable", generation: "8" })
    expect(db.state.generation).toBe("8")
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it.each([
    ["foreign source owner", { ...source, userId: "owner-2" }],
    ["source from another XID8", { ...source, xid8: "101" }],
  ])("invalidates on %s", async (_label, foreignSource) => {
    const db = await fixture({ source: { status: "proved", source: foreignSource as RootTaskHistoryEligibleSourceTuple } })
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).resolves.toMatchObject({ status: "invalidated", reason: "source_incompatible", generation: "8" })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it("invalidates a reported incompatible source without attempting a projection", async () => {
    const db = await fixture({ source: { status: "incompatible", reason: "invalid_receipt" } })
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).resolves.toMatchObject({ status: "invalidated", reason: "source_incompatible" })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it("rolls back a partial recognized candidate conflict before the exact generation bump", async () => {
    const db = await fixture()
    db.state.insertError = new TurnEngineError("persistence_conflict", "fixed candidate conflict")
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).resolves.toMatchObject({
      status: "invalidated", reason: "candidate_integrity_conflict", generation: "8",
    })
    expect(db.state.projectionRows).toBe(0)
    expect(db.state.trace.indexOf("rollback-projection")).toBeLessThan(db.state.trace.indexOf("generation-bump"))
    expect(db.state.generation).toBe("8")
  })

  it("rolls back a projection when the final certificate changed, then restarts exactly once", async () => {
    const db = await fixture({ certificates: [certificateExact, certificateUnavailable] })
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).resolves.toMatchObject({ status: "invalidated", generation: "8" })
    expect(db.state.projectionRows).toBe(0)
    expect(db.state.generation).toBe("8")
    expect(db.state.trace.indexOf("rollback-projection")).toBeLessThan(db.state.trace.indexOf("generation-bump"))
  })

  it("propagates unknown source, candidate and generation errors without treating them as repairable conflicts", async () => {
    const sourceFailure = Object.assign(new Error("source query failure"), { code: "40001" })
    let db = await fixture()
    mocks.source.mockRejectedValueOnce(sourceFailure)
    let prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).rejects.toBe(sourceFailure)
    expect(db.state.generation).toBe("7")

    const candidateFailure = Object.assign(new Error("candidate query failure"), { code: "40001" })
    db = await fixture()
    db.state.insertError = candidateFailure
    prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).rejects.toBe(candidateFailure)
    expect(db.state.projectionRows).toBe(0)
    expect(db.state.generation).toBe("7")

    const bumpFailure = new Error("generation update failed")
    db = await fixture({ certificates: [certificateUnavailable] })
    db.state.bumpError = bumpFailure
    prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    await expect(prepared.maintain()).rejects.toBe(bumpFailure)
    expect(db.state.generation).toBe("7")
  })

  describe("private explicit Objective coverage", () => {
    const coverageVersion = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    type Fixture = Awaited<ReturnType<typeof fixture>>
    const prepare = async (db: Fixture) => {
      const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock, coverageVersion)
      if (prepared.status !== "prepared") throw new Error("expected prepared explicit maintenance")
      return prepared
    }

    it("keeps an absent v3 generation dormant", async () => {
      const db = await fixture({ coverageVersion, generation: undefined })
      await expect(prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock, coverageVersion))
        .resolves.toEqual({ status: "dormant" })
      expect(mocks.certificate).not.toHaveBeenCalled()
      expect(mocks.relevant).not.toHaveBeenCalled()
      expect(mocks.source).not.toHaveBeenCalled()
    })

    it("maintains a new exact source only after re-reading its current v3 candidate membership", async () => {
      const db = await fixture({ coverageVersion })
      const prepared = await prepare(db)
      await expect(prepared.maintain()).resolves.toEqual({ status: "maintained", projection: "inserted" })
      expect(db.state.trace.filter(event => ["explicit-relevance", "source-proof", "candidate-insert", "membership", "certificate"].includes(event)))
        .toEqual(["certificate", "explicit-relevance", "source-proof", "candidate-insert", "membership", "certificate"])
      expect(db.state.generation).toBe("7")
      expect(db.state.projectionRows).toBe(1)
    })

    it("preserves v3 for an irrelevant terminal without probing the source or mutating a candidate", async () => {
      const db = await fixture({ coverageVersion, relevant: false, certificates: [certificateUnavailable] })
      const prepared = await prepare(db)
      await expect(prepared.maintain("unavailable")).resolves.toEqual({ status: "ineligible" })
      expect(db.state.generation).toBe("7")
      expect(mocks.source).not.toHaveBeenCalled()
      expect(mocks.insert).not.toHaveBeenCalled()
    })

    it.each([
      { status: "ineligible" },
      { status: "incompatible", reason: "invalid_receipt" },
      { status: "proved", source },
    ] satisfies RootTaskHistoryEligibleSourceResult[])("invalidates only v3 when relevant source proof is missing or wrong: $status", async proof => {
      const db = await fixture({ coverageVersion, source: proof })
      const prepared = await prepare(db)
      await expect(prepared.maintain()).resolves.toEqual({ status: "invalidated", reason: "source_incompatible", generation: "8" })
      expect(mocks.insert).not.toHaveBeenCalled()
    })

    it("fences an exact relevant release with no witness without opening candidate persistence", async () => {
      const db = await fixture({ coverageVersion })
      const prepared = await prepare(db)
      await expect(prepared.maintain("unavailable")).resolves.toEqual({ status: "invalidated", reason: "source_incompatible", generation: "8" })
      expect(mocks.source).not.toHaveBeenCalled()
      expect(mocks.insert).not.toHaveBeenCalled()
    })

    it("preserves an earlier exact witness only by verifying existing v3 membership", async () => {
      const prior = { terminalEventId: source.terminalEventId, eventId: source.witnessEventId, xid8: "99" }
      const db = await fixture({ coverageVersion, source: { status: "proved", source: { ...source, semanticsVersion: coverageVersion, xid8: prior.xid8 } } })
      const prepared = await prepare(db)
      await expect(prepared.maintain(prior)).resolves.toEqual({ status: "maintained", projection: "exact" })
      expect(mocks.insert).not.toHaveBeenCalled()
      expect(mocks.membership).toHaveBeenCalledOnce()
      expect(db.state.generation).toBe("7")
    })

    it("invalidates a relevant source while its v3 certificate is incomplete", async () => {
      const db = await fixture({ coverageVersion, certificates: [certificateUnavailable] })
      const prepared = await prepare(db)
      await expect(prepared.maintain()).resolves.toEqual({ status: "invalidated", reason: "coverage_unavailable", generation: "8" })
      expect(mocks.insert).not.toHaveBeenCalled()
    })

    it("rolls back a candidate write before invalidating an unproved current v3 membership", async () => {
      const db = await fixture({ coverageVersion })
      db.state.membershipError = new TurnEngineError("persistence_conflict", "fixture membership conflict")
      const prepared = await prepare(db)
      await expect(prepared.maintain()).resolves.toEqual({ status: "invalidated", reason: "candidate_integrity_conflict", generation: "8" })
      expect(db.state.projectionRows).toBe(0)
      expect(db.state.trace.indexOf("rollback-projection")).toBeLessThan(db.state.trace.indexOf("generation-bump"))
    })
  })

  it("fails closed on generation drift before reading a terminal source", async () => {
    const db = await fixture()
    const prepared = await prepareRootTaskHistoryEligibleTerminalMaintenance(db.client, owner, db.lock)
    if (prepared.status !== "prepared") throw new Error("expected prepared maintenance")
    db.state.generation = "8"
    await expect(prepared.maintain()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(mocks.source).not.toHaveBeenCalled()
    expect(mocks.insert).not.toHaveBeenCalled()
    expect(db.state.generation).toBe("8")
  })
})

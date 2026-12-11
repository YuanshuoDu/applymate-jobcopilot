import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import {
  issueRootTaskHistoryEligibleCoverageCertificate, readRootTaskHistoryEligibleCoverageCertificate,
  readRootTaskHistoryEligibleCoverageCertificateStrict,
} from "./root-task-history-eligible-coverage-certificate.js"

type Row = Record<string, unknown>
const owner = { userId: "owner", semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
const unavailable = { status: "unavailable" }
const savepoint = "SAVEPOINT root_history_eligible_coverage_certificate"
const certificateTable = '"agent_root_history_eligible_coverage_certificates"'

function identity(sourceGeneration = "10", producerRevision = "41", verifierRevision = "87") {
  return { ...owner, sourceGeneration, producerRevision, verifierRevision }
}

function producer(sourceGeneration = "10", revision = "41"): Row {
  return { ...owner, sourceGeneration, revision, phase: "raw_scan_exhausted", lastExhaustedSessionId: "session",
    activeSessionId: null, activeTurnCreatedAt: null, activeTurnId: null }
}

function verifier(sourceGeneration = "10", producerRevision = "41", revision = "87"): Row {
  return { ...owner, sourceGeneration, producerRevision, revision, phase: "scans_exhausted",
    rawLastSessionId: "session", rawActiveSessionId: null, rawActiveTurnCreatedAt: null, rawActiveTurnId: null,
    candidateScopeKey: "a".repeat(64), candidateXid8: "6", candidateTurnId: "turn",
    candidateTerminalEventId: "terminal", candidateWitnessEventId: "witness",
    runScopeKey: "a".repeat(64), runSessionId: "session", runNewestXid8: "6", runNewestTurnId: "turn",
    runNewestTerminalEventId: "terminal", runNewestWitnessEventId: "witness" }
}

function rows(result: Row[] = [], command = "SELECT") {
  return { rows: structuredClone(result), rowCount: result.length, command }
}

function store() {
  const state = {
    xid8: "37",
    generation: [{ ...owner, generation: "10" }] as Row[],
    producer: [producer()],
    verifier: [verifier()],
    certificates: [] as Row[],
    fault: undefined as ((sql: string) => Error | undefined) | undefined,
    afterWrite: undefined as (() => void) | undefined,
    casLost: false,
  }
  let saved: Row[] | undefined
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    const fault = state.fault?.(sql)
    if (fault) throw fault
    if (sql.includes("pg_advisory_xact_lock")) return rows([{}])
    if (sql.includes("pg_current_xact_id()")) return rows([{ xid8: state.xid8 }])
    if (sql === savepoint) {
      saved = structuredClone(state.certificates)
      return rows([], "SAVEPOINT")
    }
    if (sql === "ROLLBACK TO " + savepoint) {
      if (!saved) throw new Error("Missing test savepoint")
      state.certificates = structuredClone(saved)
      return rows([], "ROLLBACK")
    }
    if (sql === "RELEASE " + savepoint) {
      if (!saved) throw new Error("Missing test savepoint")
      saved = undefined
      return rows([], "RELEASE")
    }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) return rows(state.generation)
    if (sql.includes('FROM "agent_root_history_eligible_coverage_checkpoints"')) return rows(state.producer)
    if (sql.includes('FROM "agent_root_history_eligible_verifier_checkpoints"')) return rows(state.verifier)
    if (sql.includes("FROM " + certificateTable)) return rows(state.certificates)
    if (sql.startsWith("INSERT INTO " + certificateTable) || sql.startsWith("UPDATE " + certificateTable)) {
      if (state.casLost) return rows([], sql.startsWith("UPDATE") ? "UPDATE" : "INSERT")
      const [userId, semanticsVersion, sourceGeneration, producerRevision, verifierRevision] = values
      state.certificates = [{ userId, semanticsVersion, sourceGeneration, producerRevision, verifierRevision }]
      state.afterWrite?.()
      return rows([{ "?column?": 1 }], sql.startsWith("UPDATE") ? "UPDATE" : "INSERT")
    }
    throw new Error("Unexpected certificate test query")
  })
  const client = { query } as unknown as pg.PoolClient
  const statements = () => query.mock.calls.map(([sql]) => sql)
  const writes = () => query.mock.calls.filter(([sql]) => /^(?:INSERT INTO|UPDATE) /.test(sql))
  return { state, client, query, statements, writes }
}

async function setup() {
  const db = store()
  const lock = await acquireRootTaskHistoryChronologyLock(db.client, owner.userId)
  db.query.mockClear()
  return { ...db, lock,
    read: () => readRootTaskHistoryEligibleCoverageCertificate(db.client, owner, lock),
    readStrict: () => readRootTaskHistoryEligibleCoverageCertificateStrict(db.client, owner, lock),
    issue: () => issueRootTaskHistoryEligibleCoverageCertificate(db.client, owner, lock) }
}

describe("root task history eligible coverage certificate", () => {
  it("writes the exact durable identity, rereads the underlying proofs, and reads only that identity", async () => {
    const db = await setup()
    const exact = { status: "exact", certificate: identity() }
    await expect(db.read()).resolves.toEqual(unavailable)
    db.query.mockClear()

    await expect(db.issue()).resolves.toEqual({ ...exact, replayed: false })
    expect(db.state.certificates).toEqual([identity()])
    expect(db.writes()).toHaveLength(1)
    const [insert, values] = db.writes()[0]!
    expect(insert).toContain('ON CONFLICT ("userId","semanticsVersion") DO NOTHING')
    expect(values).toEqual([owner.userId, owner.semanticsVersion, "10", "41", "87"])
    const sql = db.statements()
    const afterWrite = sql.slice(sql.indexOf(insert) + 1, -1)
    expect(afterWrite.filter(statement => statement.includes('FROM "agent_root_history_eligible_source_generations"'))).toHaveLength(2)
    expect(afterWrite.some(statement => statement.includes('FROM "agent_root_history_eligible_coverage_checkpoints"'))).toBe(true)
    expect(afterWrite.at(-1)).toContain('FROM "agent_root_history_eligible_verifier_checkpoints"')
    expect(sql.at(-1)).toBe("RELEASE " + savepoint)
    await expect(db.read()).resolves.toEqual(exact)
  })

  it("replays the exact identity without another write", async () => {
    const db = await setup()
    db.state.certificates = [identity()]
    await expect(db.issue()).resolves.toEqual({ status: "exact", replayed: true, certificate: identity() })
    expect(db.writes()).toHaveLength(0)
    expect(db.statements().some(sql => sql.includes(certificateTable) && sql.endsWith("FOR UPDATE"))).toBe(true)
  })

  it("keeps an older certificate unavailable until CAS replaces it with the current generation", async () => {
    const db = await setup()
    const old = identity("9", "40", "86")
    db.state.certificates = [old]
    await expect(db.read()).resolves.toEqual(unavailable)
    await expect(db.issue()).resolves.toEqual({ status: "exact", replayed: false, certificate: identity() })
    const [sql, values] = db.writes()[0]!
    expect(sql).toContain('"sourceGeneration"=$6::bigint')
    expect(sql).toContain('"producerRevision"=$7::bigint')
    expect(sql).toContain('"verifierRevision"=$8::bigint')
    expect(sql).toContain('"sourceGeneration"<$3::bigint')
    expect(values).toEqual([owner.userId, owner.semanticsVersion, "10", "41", "87", "9", "40", "86"])
    await expect(db.read()).resolves.toEqual({ status: "exact", certificate: identity() })
  })

  it.each([
    ["same generation with another producer revision", identity("10", "40", "87")],
    ["same generation with another verifier revision", identity("10", "41", "86")],
    ["future generation", identity("11", "42", "88")],
  ])("refuses replacement for %s", async (_label, certificate) => {
    const db = await setup()
    db.state.certificates = [certificate]
    await expect(db.issue()).resolves.toEqual({ status: "conflict" })
    await expect(db.read()).resolves.toEqual(unavailable)
    expect(db.writes()).toHaveLength(0)
    expect(db.state.certificates).toEqual([certificate])
  })

  it.each(["raw_to_candidate", "candidate_to_source", "run_integrity"])("requires exhaustion from %s", async phase => {
    const db = await setup()
    const base = verifier()
    const noRun = { runScopeKey: null, runSessionId: null, runNewestXid8: null, runNewestTurnId: null,
      runNewestTerminalEventId: null, runNewestWitnessEventId: null }
    const noCandidate = { candidateScopeKey: null, candidateXid8: null, candidateTurnId: null, candidateTerminalEventId: null,
      candidateWitnessEventId: null }
    db.state.verifier = [{ ...base, ...noRun, ...(phase === "raw_to_candidate" ? noCandidate : {}), phase }]
    db.state.certificates = [identity()]
    await expect(db.issue()).resolves.toEqual(unavailable)
    await expect(db.read()).resolves.toEqual(unavailable)
    expect(db.writes()).toHaveLength(0)
    expect(db.statements().some(sql => sql.includes(certificateTable))).toBe(false)
  })

  it.each([
    { label: "missing generation", generation: [] },
    { label: "malformed generation", generation: [{ ...owner, generation: "010" }] },
    { label: "foreign generation", generation: [{ ...owner, userId: "foreign", generation: "10" }] },
    { label: "missing producer", producer: [] },
    { label: "scanning producer", producer: [{ ...producer(), phase: "session_scan" }] },
    { label: "active cursor on exhausted producer", producer: [{ ...producer(), activeSessionId: "active" }] },
    { label: "older producer generation", producer: [producer("9")] },
    { label: "duplicate producer", producer: [producer(), producer()] },
    { label: "missing verifier", verifier: [] },
    { label: "future verifier generation", verifier: [verifier("11")] },
    { label: "wrong producer revision", verifier: [verifier("10", "42")] },
    { label: "invalid verifier revision", verifier: [verifier("10", "41", "9223372036854775808")] },
    { label: "partial verifier cursor", verifier: [{ ...verifier(), runNewestWitnessEventId: null }] },
    { label: "foreign exhausted verifier", verifier: [{ ...verifier(), userId: "foreign" }] },
  ])("leaves certificates unavailable with $label", async ({ label: _label, ...proof }) => {
    const db = await setup()
    Object.assign(db.state, proof, { certificates: [identity()] })
    await expect(db.issue()).resolves.toEqual(unavailable)
    await expect(db.read()).resolves.toEqual(unavailable)
    expect(db.writes()).toHaveLength(0)
    expect(db.state.certificates).toEqual([identity()])
  })

  it.each([
    [{ ...identity(), userId: "foreign" }],
    [{ ...identity(), semanticsVersion: owner.semanticsVersion + 1 }],
    [{ ...identity(), sourceGeneration: "0" }],
    [{ ...identity(), sourceGeneration: "9223372036854775808" }],
    [{ ...identity(), producerRevision: 41 }],
    [{ ...identity(), verifierRevision: "087" }],
    [{ ...identity(), verifierRevision: "87\n" }],
    [{ ...identity(), extra: "unexpected" }],
    [identity(), identity()],
  ].map(certificates => ({ certificates })))("rejects malformed, duplicate or wrong-scope certificate rows", async ({ certificates }) => {
    const db = await setup()
    db.state.certificates = certificates
    await expect(db.issue()).resolves.toEqual(unavailable)
    await expect(db.read()).resolves.toEqual(unavailable)
    expect(db.writes()).toHaveLength(0)
  })

  it("rejects a foreign owner, a forged lock and caller-supplied revisions before any savepoint", async () => {
    const db = await setup()
    await expect(db.issue()).resolves.toMatchObject({ status: "exact" })
    db.query.mockClear()
    const foreign = { ...owner, userId: "foreign" }
    const injected = { ...owner, sourceGeneration: "10", producerRevision: "41", verifierRevision: "87" }
    const unbranded = { userId: owner.userId, xid8: db.lock.xid8 } as typeof db.lock
    await expect(issueRootTaskHistoryEligibleCoverageCertificate(db.client, foreign, db.lock)).resolves.toEqual(unavailable)
    await expect(readRootTaskHistoryEligibleCoverageCertificate(db.client, owner, unbranded)).resolves.toEqual(unavailable)
    await expect(issueRootTaskHistoryEligibleCoverageCertificate(db.client, injected, db.lock)).resolves.toEqual(unavailable)
    expect(db.query).not.toHaveBeenCalled()
  })

  it("rejects a different client's transaction and an expired transaction on the same client", async () => {
    const db = await setup(), other = store()
    other.state.xid8 = "38"
    await expect(issueRootTaskHistoryEligibleCoverageCertificate(other.client, owner, db.lock)).resolves.toEqual(unavailable)
    expect(other.statements()).toHaveLength(1)
    db.state.xid8 = "39"
    await expect(db.read()).resolves.toEqual(unavailable)
    expect(db.statements()).toHaveLength(1)
    expect([...other.statements(), ...db.statements()].every(sql => sql.includes("pg_current_xact_id()"))).toBe(true)
  })

  it("keeps a concurrent call on the same client out of the active savepoint", async () => {
    const db = await setup()
    const issuing = db.issue()
    await expect(db.read()).resolves.toEqual(unavailable)
    await expect(issuing).resolves.toEqual({ status: "exact", replayed: false, certificate: identity() })
    expect(db.statements().filter(sql => sql === savepoint)).toHaveLength(1)
    await expect(db.read()).resolves.toEqual({ status: "exact", certificate: identity() })
  })

  it("recovers its savepoint on missing infrastructure and never returns a positive read", async () => {
    const db = await setup()
    db.state.fault = sql => sql.includes(certificateTable) ? Object.assign(new Error("raw database details"), { code: "42P01" }) : undefined
    await expect(db.read()).resolves.toEqual(unavailable)
    expect(db.statements().slice(-2)).toEqual(["ROLLBACK TO " + savepoint, "RELEASE " + savepoint])
    await expect(db.issue()).resolves.toEqual(unavailable)
    expect(db.writes()).toHaveLength(0)
    db.state.fault = undefined
    await expect(db.issue()).resolves.toEqual({ status: "exact", replayed: false, certificate: identity() })
  })

  it("strictly reads a current certificate after locking its generation and propagates operational SQL errors", async () => {
    const db = await setup()
    db.state.certificates = [identity()]
    await expect(db.readStrict()).resolves.toEqual({ status: "exact", certificate: identity() })
    const statements = db.statements()
    const generationLock = statements.findIndex(sql => sql.includes('FROM "agent_root_history_eligible_source_generations"') && sql.endsWith("FOR UPDATE"))
    const certificateRead = statements.findIndex(sql => sql.includes(certificateTable) && sql.endsWith("FOR SHARE"))
    const producerRead = statements.findIndex(sql => sql.includes('FROM "agent_root_history_eligible_coverage_checkpoints"'))
    expect(generationLock).toBeGreaterThan(-1)
    expect(generationLock).toBeLessThan(certificateRead)
    expect(certificateRead).toBeLessThan(producerRead)
    expect(statements.some(sql => sql.startsWith("SAVEPOINT"))).toBe(false)

    for (const failedRead of [
      (sql: string) => sql.includes('FROM "agent_root_history_eligible_source_generations"'),
      (sql: string) => sql.includes(certificateTable),
      (sql: string) => sql.includes('FROM "agent_root_history_eligible_verifier_checkpoints"'),
    ]) {
      const failure = Object.assign(new Error("private SQL detail"), { code: "42P01" })
      db.state.fault = sql => failedRead(sql) ? failure : undefined
      await expect(db.readStrict()).rejects.toBe(failure)
    }
  })

  it("does not probe stale verifier state for absent, older, future or malformed certificates", async () => {
    const db = await setup()
    db.state.generation = []
    db.state.certificates = [identity()]
    await expect(db.readStrict()).resolves.toEqual(unavailable)
    expect(db.statements().some(sql => sql.includes(certificateTable))).toBe(false)
    expect(db.statements().some(sql => sql.includes("coverage_checkpoints") || sql.includes("verifier_checkpoints"))).toBe(false)

    db.state.generation = [{ ...owner, generation: "10" }]
    for (const certificate of [identity("9", "40", "86"), identity("11", "42", "88"),
      { ...identity(), unexpected: true }]) {
      db.state.certificates = [certificate]
      db.query.mockClear()
      await expect(db.readStrict()).resolves.toEqual(unavailable)
      expect(db.statements().some(sql => sql.includes("coverage_checkpoints") || sql.includes("verifier_checkpoints"))).toBe(false)
    }
  })

  it("requires exact current C7/C8 revisions and treats corrupt checkpoint proof as unavailable", async () => {
    const db = await setup()
    db.state.certificates = [identity()]
    db.state.verifier = [verifier("10", "42", "87")]
    await expect(db.readStrict()).resolves.toEqual(unavailable)
    db.state.verifier = [verifier()]
    db.state.fault = sql => sql.includes('FROM "agent_root_history_eligible_verifier_checkpoints"')
      ? new (class extends Error {})() : undefined
    await expect(db.readStrict()).rejects.toThrow()
  })

  it.each([undefined, identity("9")])("rolls back a lost compare-and-set with prior certificate %j", async prior => {
    const db = await setup()
    db.state.certificates = prior ? [prior] : []
    db.state.casLost = true
    await expect(db.issue()).resolves.toEqual(unavailable)
    expect(db.writes()).toHaveLength(1)
    expect(db.statements().slice(-2)).toEqual(["ROLLBACK TO " + savepoint, "RELEASE " + savepoint])
    expect(db.state.certificates).toEqual(prior ? [prior] : [])
  })

  it.each(["generation", "producer", "verifier", "certificate"] as const)("rolls back issuance when %s drifts after a write", async drift => {
    const db = await setup()
    const prior = identity("9")
    db.state.certificates = [prior]
    db.state.afterWrite = () => {
      if (drift === "generation") db.state.generation = [{ ...owner, generation: "11" }]
      if (drift === "producer") {
        db.state.producer = [producer("10", "42")]
        db.state.verifier = [verifier("10", "42")]
      }
      if (drift === "verifier") db.state.verifier = [verifier("10", "41", "88")]
      if (drift === "certificate") db.state.certificates = [identity("10", "41", "88")]
    }
    await expect(db.issue()).resolves.toEqual(unavailable)
    expect(db.writes()).toHaveLength(1)
    expect(db.state.certificates).toEqual([prior])
    expect(db.statements().slice(-2)).toEqual(["ROLLBACK TO " + savepoint, "RELEASE " + savepoint])
  })

  it("rolls back a late SQL failure without leaving a certificate", async () => {
    const db = await setup()
    db.state.afterWrite = () => {
      db.state.fault = sql => sql.includes('FROM "agent_root_history_eligible_verifier_checkpoints"')
        ? new Error("raw error with row contents") : undefined
    }
    await expect(db.issue()).resolves.toEqual(unavailable)
    expect(db.state.certificates).toEqual([])
    expect(db.statements().slice(-2)).toEqual(["ROLLBACK TO " + savepoint, "RELEASE " + savepoint])
  })

  it("requires the transaction owner to roll back when the issuance savepoint cannot be recovered", async () => {
    const db = await setup()
    db.state.afterWrite = () => {
      db.state.verifier = [verifier("10", "41", "88")]
      db.state.fault = sql => sql === "ROLLBACK TO " + savepoint ? new Error("unconfirmed rollback") : undefined
    }
    await expect(db.issue()).rejects.toMatchObject({
      code: "persistence_conflict", message: "Root task history coverage certificate could not be verified.",
    })
    expect(db.statements().at(-1)).toBe("ROLLBACK TO " + savepoint)
  })
})

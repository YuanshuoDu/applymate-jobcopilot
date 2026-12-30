import { createHash } from "node:crypto"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  runRootTaskHistoryEligibleOwnerBuildStep, type RootTaskHistoryEligibleOwnerBuildAdmission, type RootTaskHistoryEligibleOwnerBuildIntent,
} from "./root-task-history-eligible-owner-build-step.js"
import type { RootTaskHistoryEligibleCoverageCheckpoint } from "./root-task-history-eligible-coverage-checkpoint.js"
import type { RootTaskHistoryEligibleVerifierCheckpoint } from "./root-task-history-eligible-verifier-checkpoint.js"
import type { RootTaskHistoryEligibleCoverageCertificate } from "./root-task-history-eligible-coverage-certificate.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC as INTENT_TOPIC,
  readRootTaskHistoryEligibleOwnerBuildIntent, verifyLockedRootTaskHistoryEligibleOwnerBuildIntent,
} from "../../queue/root-task-history-eligible-owner-build-intent.js"
import { bindRootTaskHistoryEligibleOwnerBuildJob } from "../../queue/root-task-history-eligible-owner-build-job.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "../../queue/root-task-history-eligible-owner-build-job-wire.js"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "./root-task-history-origin.js"

const mocks = vi.hoisted(() => ({
  startProducer: vi.fn(), readProducer: vi.fn(), runProducer: vi.fn(), startVerifier: vi.fn(),
  readVerifier: vi.fn(), runVerifier: vi.fn(), issue: vi.fn(), readCertificate: vi.fn(),
}))
vi.mock("./root-task-history-eligible-coverage-checkpoint.js", () => ({
  beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint: mocks.startProducer,
  readRootTaskHistoryEligibleCoverageCheckpoint: mocks.readProducer,
}))
vi.mock("./root-task-history-eligible-coverage-step.js", () => ({ runRootTaskHistoryEligibleCoverageStep: mocks.runProducer }))
vi.mock("./root-task-history-eligible-verifier-checkpoint.js", () => ({
  beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint: mocks.startVerifier,
  readRootTaskHistoryEligibleVerifierCheckpoint: mocks.readVerifier,
}))
vi.mock("./root-task-history-eligible-verifier-step.js", () => ({ runRootTaskHistoryEligibleVerifierStep: mocks.runVerifier }))
vi.mock("./root-task-history-eligible-coverage-certificate.js", () => ({
  issueRootTaskHistoryEligibleCoverageCertificate: mocks.issue,
  readRootTaskHistoryEligibleCoverageCertificate: mocks.readCertificate,
}))

const scope = { userId: "owner-a" }
const owner = { ...scope, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION }
const bootstrap = { kind: "bootstrap", expectedConsentVersion: 4 } as const
const advance = { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "1" } as const
const unavailable = { status: "unavailable" }
const planningSession = "planning-session"
const bootstrapBinding = bindRootTaskHistoryEligibleOwnerBuildJob(scope, bootstrap)
const outboxId = "agent-outbox-" + bootstrapBinding.id
const intentKey = INTENT_TOPIC + ":" + createHash("sha256").update(JSON.stringify([bootstrapBinding.id, planningSession])).digest("hex")
type Producer = RootTaskHistoryEligibleCoverageCheckpoint
type Verifier = RootTaskHistoryEligibleVerifierCheckpoint
type Certificate = RootTaskHistoryEligibleCoverageCertificate
type State = { generation?: string; producer?: Producer; verifier?: Verifier; certificate?: Certificate }
const nextPhase = { raw_to_candidate: "candidate_to_source", candidate_to_source: "run_integrity",
  run_integrity: "scans_exhausted" } as const

function producer(phase: Producer["phase"], sourceGeneration = "1", revision = "3"): Producer {
  return { ...owner, phase, sourceGeneration, revision, lastExhaustedSessionId: null, activeSession: null }
}
function verifier(phase: Verifier["phase"], producerRevision = "3", sourceGeneration = "1", revision = "5"): Verifier {
  return { ...owner, phase, sourceGeneration, producerRevision, revision, rawCursor: null, candidateCursor: null, runCursor: null }
}
type Options = State & {
  consent?: (read: number) => { id: string; enabled: boolean; version: number } | undefined
  generationOnRead?: (current: string | undefined, read: number) => string | undefined
  onChronology?: () => Promise<void>
  commitFailure?: Error | "ROLLBACK"
  rollbackFailure?: Error
}
type Row = Record<string, unknown>

function fixture(options: Options = {}) {
  let durable: State = {
    generation: options.generation, producer: options.producer, verifier: options.verifier, certificate: options.certificate,
  }
  let pending: State | undefined, consentReads = 0, generationReads = 0, commitFailure = options.commitFailure
  let openAnchor = true
  const trace: string[] = []
  const calls: { sql: string; args: readonly unknown[] }[] = []
  const release = vi.fn()
  const respond = (command: string, rows: readonly Row[] = []) => ({ command, rows, rowCount: rows.length })
  const active = () => {
    if (!pending) throw new Error("Missing test transaction")
    return pending
  }
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    calls.push({ sql, args })
    if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED") { trace.push("begin"); return respond("BEGIN") }
    if (sql.includes("set_config")) { trace.push("tenant"); return respond("SELECT", [{ owner: args[1] }]) }
    if (sql.startsWith("SELECT pg_advisory_xact_lock") && args.length === 2) {
      trace.push("chronology")
      expect(args).toEqual([ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE, scope.userId])
      await options.onChronology?.()
      pending = structuredClone(durable)
      return respond("SELECT", [{}])
    }
    if (sql.startsWith("SELECT pg_current_xact_id()")) return respond("SELECT", [{ xid8: "481516" }])
    if (sql.includes("applymate:agent-task-history-memory:")) {
      trace.push("consent-lock")
      expect(args).toEqual([scope.userId])
      return respond("SELECT", [{}])
    }
    if (sql.includes('FROM "User"')) {
      trace.push("consent")
      expect(args).toEqual([scope.userId])
      const row = options.consent ? options.consent(++consentReads) : { id: scope.userId, enabled: true, version: 4 }
      return respond("SELECT", row ? [{ id: row.id, agentTaskHistoryMemoryEnabled: row.enabled,
        agentTaskHistoryMemoryConsentVersion: row.version }] : [])
    }
    if (sql.includes('FROM "agent_outbox" AS intent')) {
      const locked = sql.includes("FOR SHARE OF session")
      trace.push(locked ? "intent-fence" : "intent-read")
      expect(sql).toContain(`intent."payload"->>'schemaVersion'=$6`)
      expect(sql).toContain(`intent."payload"->>'schemaVersion' IS DISTINCT FROM $6`)
      expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$3", "$7"))
      expect(sql).toContain('turn."input"->\'intent\'=$3::jsonb')
      const expectedArgs = [outboxId, scope.userId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), INTENT_TOPIC,
        locked ? planningSession : null, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS]
      if (locked) {
        active()
        expect(sql).toContain('AND session."id"=$5 FOR SHARE OF session')
      } else expect(sql).toContain("AND $5::text IS NULL")
      expect(args).toEqual(expectedArgs)
      return respond("SELECT", openAnchor
        ? [{ id: outboxId, topic: INTENT_TOPIC, aggregateId: planningSession, idempotencyKey: intentKey,
          payload: bootstrapBinding.data, published: false, userId: scope.userId }]
        : [])
    }
    if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
      trace.push("generation-lock")
      expect(sql).toContain("FOR UPDATE")
      expect(args).toEqual([scope.userId, owner.semanticsVersion])
      const observed = active().generation
      const generation = options.generationOnRead ? options.generationOnRead(observed, ++generationReads) : observed
      return respond("SELECT", generation ? [{ ...owner, generation }] : [])
    }
    if (sql.startsWith('INSERT INTO "agent_root_history_eligible_source_generations"')) {
      trace.push("generation-init")
      expect(sql).toContain("DO NOTHING")
      expect(active().generation).toBeUndefined()
      active().generation = "1"
      return respond("INSERT", [{ ...owner, generation: "1" }])
    }
    if (sql === "COMMIT") {
      trace.push("commit")
      const failure = commitFailure
      commitFailure = undefined
      if (failure === "ROLLBACK") { pending = undefined; return respond("ROLLBACK") }
      durable = structuredClone(active())
      pending = undefined
      if (failure) throw failure
      return respond("COMMIT")
    }
    if (sql === "ROLLBACK") {
      trace.push("rollback")
      pending = undefined
      if (options.rollbackFailure) throw options.rollbackFailure
      return respond("ROLLBACK")
    }
    throw new Error("Unexpected query in owner build unit test")
  })
  const client = { query, release } as unknown as pg.PoolClient
  const connect = vi.fn(async () => client)

  mocks.startProducer.mockImplementation(async () => {
    trace.push("producer-open")
    const row = active(), prior = row.producer
    if (prior?.sourceGeneration === row.generation) return { status: "exact", checkpoint: prior, replayed: true }
    row.producer = producer("session_scan", row.generation, prior ? String(BigInt(prior.revision) + 1n) : "1")
    return { status: "exact", checkpoint: row.producer, replayed: false }
  })
  mocks.runProducer.mockImplementation(async () => {
    trace.push("producer-step")
    const row = active(), prior = row.producer!
    row.producer = { ...prior, revision: String(BigInt(prior.revision) + 1n), phase: "raw_scan_exhausted" }
    return { status: "raw_scan_exhausted", scanned: 0, inserted: 0, exact: 0, ineligible: 0 }
  })
  mocks.readProducer.mockImplementation(async () => {
    trace.push("producer-read")
    return { status: "exact", checkpoint: active().producer }
  })
  mocks.startVerifier.mockImplementation(async () => {
    trace.push("verifier-open")
    const row = active(), prior = row.verifier
    if (prior?.sourceGeneration === row.generation) return { status: "exact", checkpoint: prior, replayed: true }
    row.verifier = verifier("raw_to_candidate", row.producer!.revision, row.generation, prior ? String(BigInt(prior.revision) + 1n) : "1")
    return { status: "exact", checkpoint: row.verifier, replayed: false }
  })
  mocks.runVerifier.mockImplementation(async () => {
    trace.push("verifier-step")
    const row = active(), prior = row.verifier!
    if (prior.phase === "scans_exhausted") throw new Error("Unexpected verifier replay")
    const phase = nextPhase[prior.phase]
    row.verifier = { ...prior, phase, revision: String(BigInt(prior.revision) + 1n) }
    return { status: phase === "scans_exhausted" ? phase : "phase_advanced", phase, verifiedCount: 0 }
  })
  mocks.readVerifier.mockImplementation(async () => {
    trace.push("verifier-read")
    return { status: "exact", checkpoint: active().verifier }
  })
  mocks.issue.mockImplementation(async () => {
    trace.push("issue")
    const row = active(), replayed = row.certificate?.sourceGeneration === row.generation
    row.certificate = { ...owner, sourceGeneration: row.generation!, producerRevision: row.producer!.revision,
      verifierRevision: row.verifier!.revision }
    return { status: "exact", replayed, certificate: row.certificate }
  })
  mocks.readCertificate.mockImplementation(async () => {
    trace.push("certificate-read")
    return { status: "exact", certificate: active().certificate }
  })

  const pool = { connect } as Pick<pg.Pool, "connect">
  return { trace, client, calls, release, pool, connect, durable: () => durable,
    rekey: (generation: string) => { durable.generation = generation },
    exitPlanningSession: () => { openAnchor = false },
    run: (intent: RootTaskHistoryEligibleOwnerBuildIntent = advance, requireCurrentIntent?: RootTaskHistoryEligibleOwnerBuildAdmission) =>
      runRootTaskHistoryEligibleOwnerBuildStep(pool, scope, intent, requireCurrentIntent) }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(complete => { resolve = complete })
  return { promise, resolve }
}
beforeEach(() => { vi.resetAllMocks() })


describe("private owner history build", () => {
  it("initializes only an absent generation and replays exactly generation one without opening checkpoints", async () => {
    const db = fixture()
    await expect(db.run(bootstrap)).resolves.toEqual({ status: "bootstrapped", sourceGeneration: "1", replayed: false })
    expect(db.trace).toEqual(["begin", "tenant", "chronology", "consent-lock", "consent", "generation-lock",
      "generation-init", "consent", "generation-lock", "commit"])
    expect(db.durable().generation).toBe("1")
    await expect(db.run(bootstrap)).resolves.toEqual({ status: "bootstrapped", sourceGeneration: "1", replayed: true })
    expect(db.trace.filter(item => item === "generation-init")).toHaveLength(1)
    expect(mocks.startProducer).not.toHaveBeenCalled()
  })

  it("does not adopt an unexpected generation through bootstrap or advance an absent generation", async () => {
    const absent = fixture()
    await expect(absent.run()).resolves.toEqual(unavailable)
    expect(absent.durable().generation).toBeUndefined()
    const newer = fixture({ generation: "2" })
    await expect(newer.run(bootstrap)).resolves.toEqual(unavailable)
    expect(newer.durable().generation).toBe("2")
    expect(newer.trace).not.toContain("generation-init")
    expect(mocks.startProducer).not.toHaveBeenCalled()
  })

  it("uses only durable checkpoints to choose one producer, verifier or certificate step", async () => {
    const db = fixture({ generation: "1" })
    await expect(db.run()).resolves.toEqual({ status: "advanced", phase: "producer", sourceGeneration: "1" })
    expect(db.durable().producer).toMatchObject({ phase: "raw_scan_exhausted", revision: "2" })
    expect(mocks.startVerifier).not.toHaveBeenCalled()
    const chronology = db.trace.indexOf("chronology"), consent = db.trace.indexOf("consent-lock")
    expect(chronology).toBeLessThan(consent)
    expect(consent).toBeLessThan(db.trace.indexOf("generation-lock"))
    expect(db.trace.indexOf("generation-lock")).toBeLessThan(db.trace.indexOf("producer-open"))
    const proof = mocks.startProducer.mock.calls[0]?.[2]
    expect(mocks.startProducer).toHaveBeenCalledExactlyOnceWith(db.client, owner, proof)
    expect(mocks.runProducer).toHaveBeenCalledExactlyOnceWith(db.client, scope.userId, proof, owner.semanticsVersion)
    expect(mocks.readProducer).toHaveBeenCalledExactlyOnceWith(db.client, owner, proof)

    for (const phase of ["candidate_to_source", "run_integrity", "scans_exhausted"]) {
      await expect(db.run()).resolves.toEqual({ status: "advanced", phase: "verifier", sourceGeneration: "1" })
      expect(db.durable().verifier?.phase).toBe(phase)
      expect(mocks.issue).not.toHaveBeenCalled()
    }
    const certificate = { ...owner, sourceGeneration: "1", producerRevision: "2", verifierRevision: "4" }
    await expect(db.run()).resolves.toEqual({ status: "ready", certificate, replayed: false })
    expect(db.trace.slice(-5)).toEqual(["issue", "certificate-read", "consent", "generation-lock", "commit"])
    await expect(db.run()).resolves.toEqual({ status: "ready", certificate, replayed: true })
    expect(mocks.runProducer).toHaveBeenCalledTimes(1)
    expect(mocks.runVerifier).toHaveBeenCalledTimes(3)
  })

  it.each([
    { id: scope.userId, enabled: false, version: 4 },
    { id: scope.userId, enabled: true, version: 5 },
    { id: "another-owner", enabled: true, version: 4 },
    undefined,
  ])("declines missing, revoked, stale or foreign consent (%j) before any checkpoint or generation access", async row => {
    const db = fixture({ generation: "1", consent: () => row })
    await expect(db.run()).resolves.toEqual(unavailable)
    expect(db.trace).toEqual(["begin", "tenant", "chronology", "consent-lock", "consent", "rollback"])
    expect(mocks.startProducer).not.toHaveBeenCalled()
  })

  it.each([
    { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "01" },
    { kind: "bootstrap", expectedConsentVersion: -1 },
    { kind: "bootstrap", expectedConsentVersion: 4, expectedSourceGeneration: "1" },
    { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "1", userId: "foreign" },
  ])("rejects malformed or mixed intent (%j) before checking out a connection", async input => {
    const db = fixture()
    await expect(db.run(input as RootTaskHistoryEligibleOwnerBuildIntent)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.connect).not.toHaveBeenCalled()
  })

  it("waits at chronology first, declines a stale post-rekey request, and opens only the exact newer generation", async () => {
    const entered = deferred(), resume = deferred()
    const db = fixture({ generation: "1", producer: producer("raw_scan_exhausted"),
      onChronology: async () => { entered.resolve(); await resume.promise } })
    const blocked = db.run()
    try {
      await entered.promise
      expect(db.trace).toEqual(["begin", "tenant", "chronology"])
      db.rekey("2")
    } finally { resume.resolve() }
    await expect(blocked).resolves.toEqual(unavailable)
    expect(mocks.startProducer).not.toHaveBeenCalled()
    expect(db.durable().producer?.sourceGeneration).toBe("1")
    await expect(db.run({ ...advance, expectedSourceGeneration: "2" }))
      .resolves.toEqual({ status: "advanced", phase: "producer", sourceGeneration: "2" })
    expect(db.durable().producer).toMatchObject({ sourceGeneration: "2", phase: "raw_scan_exhausted", revision: "5" })
    expect(mocks.startVerifier).not.toHaveBeenCalled()
  })

  it("rolls back tentative progression after a late consent or generation change", async () => {
    const revoked = fixture({ generation: "1", consent: read => ({ id: scope.userId, enabled: read === 1, version: 4 }) })
    await expect(revoked.run()).resolves.toEqual(unavailable)
    expect(revoked.durable().producer).toBeUndefined()
    expect(revoked.trace.slice(-3)).toEqual(["producer-read", "consent", "rollback"])
    const drift = fixture({ generation: "1", generationOnRead: (value, read) => read === 1 ? value : "2" })
    await expect(drift.run()).resolves.toEqual(unavailable)
    expect(drift.durable().producer).toBeUndefined()
    expect(drift.trace.at(-1)).toBe("rollback")
  })

  it.each([
    { status: "unavailable" },
    { status: "incompatible", phase: "raw_to_candidate", reason: "candidate_missing" },
  ])("rolls back a declined verifier page (%j) including its newly prepared checkpoint", async step => {
    const db = fixture({ generation: "1", producer: producer("raw_scan_exhausted") })
    mocks.runVerifier.mockResolvedValueOnce(step)
    await expect(db.run()).resolves.toEqual(unavailable)
    expect(db.durable().verifier).toBeUndefined()
    expect(mocks.runVerifier).toHaveBeenCalledTimes(1)
    expect(mocks.issue).not.toHaveBeenCalled()
    expect(db.trace.at(-1)).toBe("rollback")
  })

  it("rejects a producer result with missing or contradictory progress and does not open the verifier", async () => {
    const db = fixture({ generation: "1" })
    mocks.runProducer.mockResolvedValueOnce({ status: "raw_scan_exhausted", scanned: 1, inserted: 1, exact: 0, ineligible: 0 })
    await expect(db.run()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.durable().producer).toBeUndefined()
    expect(mocks.startVerifier).not.toHaveBeenCalled()
  })

  it("does not accept an exhausted verifier from a different producer revision", async () => {
    const db = fixture({ generation: "1", producer: producer("raw_scan_exhausted"), verifier: verifier("scans_exhausted", "2") })
    await expect(db.run()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(mocks.issue).not.toHaveBeenCalled()
    expect(db.trace.at(-1)).toBe("rollback")
  })

  it("keeps explicit certificate issuer conflict as a typed denial", async () => {
    const db = fixture({ generation: "1", producer: producer("raw_scan_exhausted"), verifier: verifier("scans_exhausted") })
    mocks.issue.mockResolvedValueOnce({ status: "conflict" })
    await expect(db.run()).resolves.toEqual(unavailable)
    expect(mocks.readCertificate).not.toHaveBeenCalled()
    expect(db.trace.at(-1)).toBe("rollback")
  })

  it("propagates unavailable issuance under exact exhausted checkpoints as a persistence conflict", async () => {
    const db = fixture({ generation: "1", producer: producer("raw_scan_exhausted"), verifier: verifier("scans_exhausted") })
    mocks.issue.mockResolvedValueOnce({ status: "unavailable" })
    await expect(db.run()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(mocks.readCertificate).not.toHaveBeenCalled()
    expect(db.trace).not.toContain("commit")
    expect(db.trace.at(-1)).toBe("rollback")
  })

  it.each([
    { status: "unavailable" },
    { status: "exact", certificate: { ...owner, sourceGeneration: "1", producerRevision: "3", verifierRevision: "9" } },
  ])("rolls back with a persistence conflict when the issued certificate cannot be reread exactly (%j)", async reread => {
    const db = fixture({ generation: "1", producer: producer("raw_scan_exhausted"), verifier: verifier("scans_exhausted") })
    mocks.readCertificate.mockResolvedValueOnce(reread)
    await expect(db.run()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(mocks.issue).toHaveBeenCalledTimes(1)
    expect(db.durable().certificate).toBeUndefined()
    expect(db.trace).not.toContain("commit")
    expect(db.trace.at(-1)).toBe("rollback")
  })

  it("propagates lost COMMIT acknowledgement and replays only the durable exact certificate on a new transaction", async () => {
    const transport = new Error("transport closed after commit")
    const db = fixture({ generation: "1", producer: producer("raw_scan_exhausted"), verifier: verifier("scans_exhausted"),
      commitFailure: transport })
    await expect(db.run()).rejects.toBe(transport)
    expect(db.release).toHaveBeenLastCalledWith(true)
    const certificate = { ...owner, sourceGeneration: "1", producerRevision: "3", verifierRevision: "5" }
    expect(db.durable().certificate).toEqual(certificate)
    await expect(db.run()).resolves.toEqual({ status: "ready", certificate, replayed: true })
    expect(mocks.runProducer).not.toHaveBeenCalled()
    expect(mocks.runVerifier).not.toHaveBeenCalled()
  })

  it("never returns ready on a COMMIT that replies with ROLLBACK", async () => {
    const db = fixture({ generation: "1", producer: producer("raw_scan_exhausted"), verifier: verifier("scans_exhausted"),
      commitFailure: "ROLLBACK" })
    await expect(db.run()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.durable().certificate).toBeUndefined()
    expect(db.release).toHaveBeenLastCalledWith(true)
  })

  it("propagates an operational failure and discards a client when rollback cannot be proved", async () => {
    const failure = new Error("checkpoint I/O")
    const db = fixture({ generation: "1", rollbackFailure: new Error("client failed") })
    mocks.startProducer.mockRejectedValueOnce(failure)
    await expect(db.run()).rejects.toBe(failure)
    expect(db.trace.at(-1)).toBe("rollback")
    expect(db.release).toHaveBeenLastCalledWith(true)
    expect(mocks.startVerifier).not.toHaveBeenCalled()
  })
})

describe("private durable intent admission", () => {
  it("blocks bootstrap when the Session exits after the initial read and before the owner lock", async () => {
    const waiting = deferred(), afterExit = deferred()
    const db = fixture({ onChronology: async () => { waiting.resolve(); await afterExit.promise } })
    const original = await readRootTaskHistoryEligibleOwnerBuildIntent(db.client, scope, bootstrapBinding.id)
    if (original.status !== "exact") throw new Error("expected an admitted request before the Session exit")
    const guard = vi.fn<RootTaskHistoryEligibleOwnerBuildAdmission>((client, owner) =>
      verifyLockedRootTaskHistoryEligibleOwnerBuildIntent(client, owner, original))
    const blocked = db.run(bootstrap, guard)
    try {
      await waiting.promise
      expect(db.trace).toEqual(["intent-read", "begin", "tenant", "chronology"])
      db.exitPlanningSession()
    } finally { afterExit.resolve() }

    await expect(blocked).resolves.toEqual(unavailable)
    expect(guard).toHaveBeenCalledExactlyOnceWith(db.client, scope)
    expect(db.trace.slice(-4)).toEqual(["consent-lock", "consent", "intent-fence", "rollback"])
    expect(db.durable().generation).toBeUndefined()
    expect(mocks.startProducer).not.toHaveBeenCalled()
  })

  it("holds the original planning Session on the same client through bootstrap and commit", async () => {
    const db = fixture()
    const original = await readRootTaskHistoryEligibleOwnerBuildIntent(db.client, scope, bootstrapBinding.id)
    if (original.status !== "exact") throw new Error("expected the original durable intent")
    const guard = vi.fn<RootTaskHistoryEligibleOwnerBuildAdmission>((client, capturedScope) => {
      expect(client).toBe(db.client)
      expect(Object.isFrozen(capturedScope)).toBe(true)
      return verifyLockedRootTaskHistoryEligibleOwnerBuildIntent(client, capturedScope, original)
    })
    await expect(db.run(bootstrap, guard)).resolves.toEqual({ status: "bootstrapped", sourceGeneration: "1", replayed: false })
    expect(guard).toHaveBeenCalledExactlyOnceWith(db.client, scope)
    expect(db.trace).toEqual(["intent-read", "begin", "tenant", "chronology", "consent-lock", "consent", "intent-fence",
      "generation-lock", "generation-init", "consent", "generation-lock", "commit"])
    expect(db.durable().generation).toBe("1")
  })

  it("awaits the guard before starting an advance on the same client", async () => {
    const db = fixture({ generation: "1" })
    const entered = deferred(), letWork = deferred()
    const guard = vi.fn<RootTaskHistoryEligibleOwnerBuildAdmission>(async () => {
      entered.resolve()
      await letWork.promise
      return true
    })
    const running = db.run(advance, guard)
    try {
      await entered.promise
      expect(db.trace).toEqual(["begin", "tenant", "chronology", "consent-lock", "consent"])
      expect(mocks.startProducer).not.toHaveBeenCalled()
    } finally { letWork.resolve() }

    await expect(running).resolves.toEqual({ status: "advanced", phase: "producer", sourceGeneration: "1" })
    expect(guard).toHaveBeenCalledExactlyOnceWith(db.client, scope)
    expect(mocks.startProducer.mock.calls[0]?.[0]).toBe(db.client)
    expect(db.trace.at(-1)).toBe("commit")
  })

  it("does not call the guard with revoked consent", async () => {
    const db = fixture({ consent: () => ({ id: scope.userId, enabled: false, version: 4 }) })
    const guard = vi.fn(async () => true)
    await expect(db.run(bootstrap, guard)).resolves.toEqual(unavailable)
    expect(guard).not.toHaveBeenCalled()
    expect(db.trace.at(-1)).toBe("rollback")
  })

  it.each([false, { status: "unavailable" }])("requires exact positive admission before any advance", async decision => {
    const db = fixture({ generation: "1" })
    const guard = vi.fn<RootTaskHistoryEligibleOwnerBuildAdmission>().mockResolvedValue(decision as boolean)
    await expect(db.run(advance, guard)).resolves.toEqual(unavailable)
    expect(db.trace).toEqual(["begin", "tenant", "chronology", "consent-lock", "consent", "rollback"])
    expect(mocks.startProducer).not.toHaveBeenCalled()
  })

  it("rolls back and propagates an operational guard failure for the queue retry", async () => {
    const db = fixture()
    const failure = new Error("intent fence I/O")
    const guard = vi.fn<RootTaskHistoryEligibleOwnerBuildAdmission>().mockRejectedValue(failure)
    await expect(db.run(bootstrap, guard)).rejects.toBe(failure)
    expect(db.trace).toEqual(["begin", "tenant", "chronology", "consent-lock", "consent", "rollback"])
    expect(db.durable().generation).toBeUndefined()
  })
})

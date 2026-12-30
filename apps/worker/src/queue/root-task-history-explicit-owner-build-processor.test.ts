import { createHash } from "node:crypto"
import { setTimeout as leaseSleep } from "node:timers/promises"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"
import { DelayedError, UnrecoverableError } from "bullmq"
import type pg from "pg"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RootTaskHistoryEligibleOwnerBuildIntent } from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "../runtime/context/root-task-history-origin.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC as INTENT } from "./root-task-history-eligible-owner-build-intent.js"
import { restoreRootTaskHistoryEligibleOwnerBuildJobBinding, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS as LOCK_MS } from "./root-task-history-eligible-owner-build-job.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 as SCHEMA } from "./root-task-history-eligible-owner-build-job-wire.js"
import { processRootTaskHistoryExplicitOwnerBuildJob } from "./root-task-history-explicit-owner-build-processor.js"

const mocks = vi.hoisted(() => ({
  witness: vi.fn(), producerStart: vi.fn(), producerPage: vi.fn(), producerSaved: vi.fn(),
  verifierStart: vi.fn(), verifierPage: vi.fn(), verifierSaved: vi.fn(), issue: vi.fn(), readCertificate: vi.fn(),
}))
vi.mock("node:timers/promises", async original => {
  const timers = await original<typeof import("node:timers/promises")>()
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) }
})
vi.mock("../runtime/context/root-task-history-chronology-witness.js", async original => ({
  ...await original<typeof import("../runtime/context/root-task-history-chronology-witness.js")>(),
  readRootTaskHistoryChronologyWitness: mocks.witness,
}))
vi.mock("../runtime/context/root-task-history-eligible-coverage-checkpoint.js", () => ({
  beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint: mocks.producerStart,
  readRootTaskHistoryEligibleCoverageCheckpoint: mocks.producerSaved,
}))
vi.mock("../runtime/context/root-task-history-eligible-coverage-step.js", () => ({
  runRootTaskHistoryEligibleCoverageStep: mocks.producerPage,
}))
vi.mock("../runtime/context/root-task-history-eligible-verifier-checkpoint.js", () => ({
  beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint: mocks.verifierStart,
  readRootTaskHistoryEligibleVerifierCheckpoint: mocks.verifierSaved,
}))
vi.mock("../runtime/context/root-task-history-eligible-verifier-step.js", () => ({
  runRootTaskHistoryEligibleVerifierStep: mocks.verifierPage,
}))
vi.mock("../runtime/context/root-task-history-eligible-coverage-certificate.js", () => ({
  issueRootTaskHistoryEligibleCoverageCertificate: mocks.issue,
  readRootTaskHistoryEligibleCoverageCertificate: mocks.readCertificate,
}))

const LINK = "agent.root-task-history.owner-build.bootstrap-continuation.v1"
const userId = "fixture-v3-owner"
const sessionId = "fixture-v3-session"
const turnId = "fixture-v3-turn"
const rootTaskId = "fixture-v3-root"
const eventId = "fixture-v3-start"
const witnessId = "fixture-v3-witness"
const witnessXid8 = "9007199254740993"
const expectedConsentVersion = 4
const token = "fixture-active:21"
const bootstrap = { kind: "bootstrap", expectedConsentVersion } as const
const coverage = { semanticsVersion: 3, userId }
const anchorFields = { sourceSessionId: sessionId, sourceTurnId: turnId, sourceRootTaskId: rootTaskId,
  nativeStartEventId: eventId, nativeStartEventIdempotencyKey: `turn:${turnId}:event:turn-started`,
  nativeStartOutboxId: "agent-outbox-" + eventId, nativeStartOutboxTopic: "agent.events",
  nativeStartOutboxIdempotencyKey: "agent-event:" + eventId, startWitnessEventId: witnessId, startWitnessXid8: witnessXid8 }

function bound(intent: RootTaskHistoryEligibleOwnerBuildIntent) {
  const binding = restoreRootTaskHistoryEligibleOwnerBuildJobBinding({ ...intent, schemaVersion: SCHEMA, ...coverage, ...anchorFields })
  if (!binding) throw new Error("Missing v3 fixture binding")
  return binding
}
function advance(generation: string) {
  return { kind: "advance", expectedConsentVersion, expectedSourceGeneration: generation } as const
}
const nativeRow = { sessionId, userId, sessionStatus: "running", turnId, turnUserId: userId, turnSource: "user",
  executionMode: "canonical_task_graph", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, rootTaskId,
  rootSessionId: sessionId, rootTurnId: turnId, rootRootTaskId: rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root" }

type Generation = typeof coverage & { generation: string; consentVersion: number }
type Outbox = { id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown; published: boolean; userId: string }
type BuildWrite = "producer" | "verifier" | "certificate"
type Store = { generation?: Generation; rows: Map<string, Outbox>; buildWrites: string[] }
type Fault = "successor_insert" | "link_insert" | "link_read" | "commit_lost" | "commit_rollback"
const operationalFailure = new Error("synthetic acknowledgement lost")
const STAGE_BUILD_WRITE = "fixture stage coverage change"

function fixture(intent: RootTaskHistoryEligibleOwnerBuildIntent = bootstrap, previous?: { generation: string; consentVersion: number }) {
  const binding = bound(intent)
  let committed: Store = { rows: new Map(), buildWrites: [], generation: previous && { ...coverage, ...previous } }
  const id = "agent-outbox-" + binding.id, linkId = id + "-continuation"
  committed.rows.set(id, { id, topic: INTENT, aggregateId: sessionId, userId, published: true,
    idempotencyKey: INTENT + ":" + createHash("sha256").update(JSON.stringify([binding.id, sessionId])).digest("hex"),
    payload: structuredClone(binding.data) })
  const state = { fault: undefined as Fault | undefined, consent: true, anchorOpen: true, witnessXid8 }
  const trace: string[] = []
  const release = vi.fn((_discard?: boolean) => { trace.push("release") })
  const written: Outbox[] = []
  const job = { ...binding, data: structuredClone(binding.data) as unknown, token, attemptsStarted: 1, repeatJobKey: undefined,
    extendLock: vi.fn(async (_token: string, _ms: number) => { trace.push("lease"); return 1 }),
    moveToDelayed: vi.fn(async (_timestamp: number, _token?: string) => { trace.push("park") }) }
  const response = (command: string, rows: ReadonlyArray<Record<string, unknown>> = []) => ({ command, rowCount: rows.length, rows })
  let clientNumber = 0
  const connect = vi.fn(async () => {
    let active: Store | undefined, savepoint: Store | undefined
    const xid8 = String(60 + ++clientNumber)
    const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED") {
        expect(active).toBeUndefined()
        active = structuredClone(committed)
        trace.push("begin")
        return response("BEGIN")
      }
      if (sql === "ROLLBACK") { active = undefined; trace.push("rollback"); return response("ROLLBACK") }
      if (!active) throw new Error("Fixture query outside the build transaction")
      if (sql === "COMMIT") {
        trace.push("commit")
        if (state.fault !== "commit_rollback") committed = active
        active = undefined
        if (state.fault === "commit_lost") throw operationalFailure
        return response(state.fault === "commit_rollback" ? "ROLLBACK" : "COMMIT")
      }
      if (sql === STAGE_BUILD_WRITE) {
        const [phase] = values
        active.buildWrites.push(String(phase))
        trace.push("write." + phase)
        return response("INSERT")
      }
      if (sql === "SELECT set_config($1, $2, true) AS owner") {
        expect(values).toEqual(["app.user_id", userId])
        return response("SELECT", [{ owner: userId }])
      }
      if (sql.includes("AS isolation")) return response("SELECT", [{ userId, isolation: "read committed" }])
      if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
        trace.push(values[0] === ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE ? "chronology" : "consent-lock")
        return response("SELECT")
      }
      if (sql.startsWith("SELECT pg_current_xact_id()")) return response("SELECT", [{ xid8 }])
      if (sql.includes('FROM "User"')) {
        expect(values).toEqual([userId])
        trace.push("consent")
        return response("SELECT", [{ id: userId, agentTaskHistoryMemoryEnabled: state.consent, agentTaskHistoryMemoryConsentVersion: expectedConsentVersion }])
      }
      if (sql.includes('FROM "agent_root_history_eligible_source_generations"')) {
        expect(values).toEqual([userId, 3])
        expect(sql).toContain("FOR UPDATE")
        trace.push("generation.read")
        return response("SELECT", active.generation ? [active.generation] : [])
      }
      if (sql.startsWith('INSERT INTO "agent_root_history_eligible_source_generations"')) {
        expect(values).toEqual([userId, 3, expectedConsentVersion])
        trace.push("generation.insert")
        active.generation = { ...coverage, generation: "1", consentVersion: expectedConsentVersion }
        return response("INSERT", [active.generation])
      }
      if (sql.startsWith('UPDATE "agent_root_history_eligible_source_generations"')) {
        const old = active.generation
        if (!old) throw new Error("Fixture has no prior generation")
        expect(values).toEqual([userId, 3, old.generation, old.consentVersion, expectedConsentVersion])
        trace.push("generation.rotate")
        active.generation = { ...coverage, generation: String(BigInt(old.generation) + 1n), consentVersion: expectedConsentVersion }
        return response("UPDATE", [active.generation])
      }
      if (sql.includes('FROM "agent_outbox" AS intent')) {
        expect(values.slice(1, 4)).toEqual([userId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), INTENT])
        if (values.length === 5) { expect(values[4]).toBe(sessionId); expect(sql).toContain("FOR SHARE OF session") }
        trace.push(values[0] === id ? "bootstrap.read" : "intent.read")
        const row = active.rows.get(String(values[0]))
        return response("SELECT", state.anchorOpen && row ? [row] : [])
      }
      if (sql.includes('JOIN "sub_agent_tasks" AS root')) {
        expect(values).toEqual([sessionId, userId, turnId, rootTaskId,
          JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
        expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))
        expect(sql).toContain("FOR SHARE OF session,turn,root")
        trace.push("anchor.read")
        return response("SELECT", state.anchorOpen ? [nativeRow] : [])
      }
      if (sql.startsWith('SELECT session."id",session."userId"')) {
        const explicitV3 = sql.includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$3", "$4"))
        expect(values).toEqual([sessionId, userId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT),
          ...(explicitV3 ? [EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS] : [])])
        if (explicitV3) expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$3", "$4"))
        else expect(sql).toContain('turn."input"->\'intent\'=$3::jsonb')
        return response("SELECT", state.anchorOpen ? [{ id: sessionId, userId }] : [])
      }
      if (sql.startsWith("SAVEPOINT")) { savepoint = structuredClone(active); return response("SAVEPOINT") }
      if (sql.startsWith("ROLLBACK TO SAVEPOINT")) { active = savepoint; return response("ROLLBACK") }
      if (sql.startsWith("RELEASE SAVEPOINT")) { savepoint = undefined; return response("RELEASE") }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) {
        const [id, topic, aggregateId, key, payload] = values.map(String)
        const isLink = topic === LINK
        expect(topic).toBe(isLink ? LINK : INTENT)
        expect(sql).toContain("ON CONFLICT DO NOTHING")
        const row = { id, topic, aggregateId, idempotencyKey: key, payload: JSON.parse(payload) as unknown, published: false, userId }
        trace.push(isLink ? "link.insert" : "intent.insert")
        if (active.rows.has(id)) return response("INSERT")
        active.rows.set(id, row)
        written.push(row)
        if (state.fault === (isLink ? "link_insert" : "successor_insert")) return response("INSERT", [{ id: "unconfirmed" }])
        return response("INSERT", [{ id }])
      }
      if (sql.includes('FROM "agent_outbox" AS receipt')) {
        expect(values.slice(0, 3)).toEqual([linkId, LINK, sessionId])
        expect(values[5]).toBe(userId)
        expect(sql).toContain('session."userId"=$6 AND session."userId"=NULLIF')
        expect(sql).toContain('receipt."payload"=$5::jsonb')
        trace.push("link.read")
        const row = active.rows.get(linkId)
        const matches = row?.topic === LINK && row.aggregateId === sessionId && row.idempotencyKey === values[3]
          && JSON.stringify(row.payload) === values[4] && row.userId === userId
        return response("SELECT", matches && state.fault !== "link_read" ? [{ id: linkId }] : [])
      }
      throw new Error("Unexpected v3 fixture query")
    })
    return { query, release } as unknown as pg.PoolClient
  })
  mocks.witness.mockImplementation(async (_client, input) => {
    expect(input).toEqual({ userId, sessionId, turnId, rootTaskId, boundary: "turn_start", boundaryEventId: eventId })
    return { eventId: witnessId, xid8: state.witnessXid8 }
  })
  const process = () => processRootTaskHistoryExplicitOwnerBuildJob({ connect }, job, token, { sessionId, binding })
  return { binding, process, connect, release, state, job, trace, id, linkId, written, durable: () => committed }
}

function arrangeBuildWrite(generation: string, phase: BuildWrite) {
  const producer = { ...coverage, sourceGeneration: generation, revision: "5", phase: phase === "producer" ? "session_scan" : "raw_scan_exhausted" }
  mocks.producerStart.mockResolvedValueOnce({ status: "exact", checkpoint: producer, replayed: true })
  if (phase === "producer") {
    mocks.producerPage.mockImplementationOnce(async (client: pg.PoolClient) => {
      await client.query(STAGE_BUILD_WRITE, [phase])
      return { status: "advanced", scanned: 1, inserted: 1, exact: 0, ineligible: 0 }
    })
    mocks.producerSaved.mockResolvedValueOnce({ status: "exact", checkpoint: { ...producer, revision: "6" } })
    return
  }
  const verifier = { ...coverage, sourceGeneration: generation, revision: "7", producerRevision: "5",
    phase: phase === "verifier" ? "raw_to_candidate" : "scans_exhausted" }
  mocks.verifierStart.mockResolvedValueOnce({ status: "exact", checkpoint: verifier, replayed: true })
  if (phase === "verifier") {
    mocks.verifierPage.mockImplementationOnce(async (client: pg.PoolClient) => {
      await client.query(STAGE_BUILD_WRITE, [phase])
      return { status: "advanced", phase: "raw_to_candidate", verifiedCount: 1 }
    })
    mocks.verifierSaved.mockResolvedValueOnce({ status: "exact", checkpoint: { ...verifier, revision: "8" } })
    return
  }
  const certificate = { ...coverage, sourceGeneration: generation, producerRevision: "5", verifierRevision: "7" }
  mocks.issue.mockImplementationOnce(async (client: pg.PoolClient) => {
    await client.query(STAGE_BUILD_WRITE, [phase])
    return { status: "exact", certificate, replayed: false }
  })
  mocks.readCertificate.mockResolvedValueOnce({ status: "exact", certificate })
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset()
  vi.mocked(leaseSleep).mockReset()
  vi.spyOn(Date, "now").mockReturnValue(10_000)
})
afterEach(() => vi.restoreAllMocks())

describe("private explicit v3 owner-history processor", () => {
  it.each([
    { previous: undefined, generation: "1" },
    { previous: { generation: "9007199254740993", consentVersion: 3 }, generation: "9007199254740994" },
  ])("commits one bound advance and its immutable receipt for generation $generation", async ({ previous, generation }) => {
    const db = fixture(bootstrap, previous), successor = bound(advance(generation))
    await expect(db.process()).resolves.toEqual({ status: "bootstrapped", sourceGeneration: generation, successorJobId: successor.id, replayed: false })
    expect(db.connect).toHaveBeenCalledOnce()
    expect(db.durable().generation).toEqual({ ...coverage, generation, consentVersion: expectedConsentVersion })
    const outbox = db.durable().rows.get("agent-outbox-" + successor.id)
    expect(outbox).toMatchObject({ aggregateId: sessionId, userId, topic: INTENT, published: false })
    expect(JSON.stringify(outbox?.payload)).toBe(JSON.stringify({ ...advance(generation), schemaVersion: SCHEMA, ...coverage, ...anchorFields }))
    expect(db.durable().rows.get(db.linkId)).toMatchObject({
      topic: LINK, aggregateId: sessionId, idempotencyKey: LINK + ":" + db.binding.id,
      payload: { bootstrapJobId: db.binding.id, successorJobId: successor.id,
        sourceGeneration: generation, expectedConsentVersion },
    })
    expect(db.durable().rows.get(db.id)?.payload).toEqual(db.binding.data)
    expect(db.trace.indexOf("generation.read")).toBeLessThan(db.trace.indexOf("bootstrap.read"))
    expect(db.trace.indexOf("anchor.read")).toBeLessThan(db.trace.indexOf(previous ? "generation.rotate" : "generation.insert"))
    expect(db.trace.slice(-6)).toEqual(["intent.read", "link.insert", "link.read", "lease", "commit", "release"])
    expect(db.job.extendLock).toHaveBeenCalledTimes(3)
    expect(db.job.extendLock).toHaveBeenLastCalledWith(token, LOCK_MS)
    expect(db.job.moveToDelayed).not.toHaveBeenCalled()
    expect(mocks.producerStart).not.toHaveBeenCalled()
    expect(mocks.issue).not.toHaveBeenCalled()
  })

  it("reconnects after a lost COMMIT ACK and replays the original pair without a write", async () => {
    const db = fixture(), successor = bound(advance("1"))
    db.state.fault = "commit_lost"
    await expect(db.process()).rejects.toBe(operationalFailure)
    expect(db.release).toHaveBeenLastCalledWith(true)
    expect(db.durable().rows.size).toBe(3)
    db.state.fault = undefined
    db.job.attemptsStarted += 1
    await expect(db.process()).resolves.toEqual({ status: "bootstrapped", sourceGeneration: "1", successorJobId: successor.id, replayed: true })
    expect(db.connect).toHaveBeenCalledTimes(2)
    expect(db.written.map(row => row.id)).toEqual(["agent-outbox-" + successor.id, db.linkId])
    expect(db.release).toHaveBeenLastCalledWith(false)
  })

  it.each(["successor_insert", "link_insert", "link_read", "commit_rollback"] as const)(
    "rolls back both generation and handoff after an unconfirmed %s", async fault => {
      const db = fixture()
      db.state.fault = fault
      await expect(db.process()).rejects.toMatchObject({ code: "persistence_conflict" })
      expect(db.durable().generation).toBeUndefined()
      expect([...db.durable().rows.keys()]).toEqual([db.id])
      expect(db.trace.slice(-2)).toEqual(["rollback", "release"])
      expect(db.release).toHaveBeenLastCalledWith(fault === "commit_rollback")
      expect(db.job.moveToDelayed).not.toHaveBeenCalled()
    },
  )

  it("keeps a later generation from relinking the original request", async () => {
    const db = fixture()
    await expect(db.process()).resolves.toMatchObject({ status: "bootstrapped" })
    const oldReceipt = structuredClone(db.durable().rows.get(db.linkId))
    db.durable().generation = { ...coverage, generation: "2", consentVersion: expectedConsentVersion }
    db.job.attemptsStarted += 1
    await expect(db.process()).resolves.toEqual({ status: "unavailable" })
    expect(db.durable().rows.has("agent-outbox-" + bound(advance("2")).id)).toBe(false)
    expect(db.durable().rows.get(db.linkId)).toEqual(oldReceipt)
    expect(db.written).toHaveLength(2)
  })

  it("rolls back a fresh generation if its receipt already belongs to an incompatible link", async () => {
    const db = fixture()
    const conflicting = { id: db.linkId, topic: LINK, userId, aggregateId: sessionId, published: false,
      idempotencyKey: LINK + ":" + db.binding.id, payload: { bootstrapJobId: db.binding.id, successorJobId: "foreign-fixture" } }
    db.durable().rows.set(db.linkId, conflicting)
    await expect(db.process()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.durable().generation).toBeUndefined()
    expect([...db.durable().rows.keys()]).toEqual([db.id, db.linkId])
    expect(db.durable().rows.get(db.linkId)).toEqual(conflicting)
  })

  it.each(["revoked", "closed", "changed witness"] as const)("declines bootstrap with %s authority", async authority => {
    const db = fixture()
    if (authority === "revoked") db.state.consent = false
    if (authority === "closed") db.state.anchorOpen = false
    if (authority === "changed witness") db.state.witnessXid8 = "9"
    await expect(db.process()).resolves.toEqual({ status: "unavailable" })
    expect(db.durable().generation).toBeUndefined()
    expect(db.written).toHaveLength(0)
    expect(db.trace.slice(-2)).toEqual(["rollback", "release"])
  })

  it.each([2, 3])("rejects a lease lost at confirmation %s and rolls back any tentative work", async confirmation => {
    const db = fixture()
    for (let count = 1; count < confirmation; count++) db.job.extendLock.mockResolvedValueOnce(1)
    db.job.extendLock.mockResolvedValueOnce(0)
    await expect(db.process()).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
    expect(db.durable().generation).toBeUndefined()
    expect([...db.durable().rows.keys()]).toEqual([db.id])
    expect(db.written).toHaveLength(confirmation === 3 ? 2 : 0)
    expect(db.job.moveToDelayed).not.toHaveBeenCalled()
  })

  it("rejects foreign job bytes before taking the Redis lease or PostgreSQL transaction", async () => {
    const db = fixture()
    db.job.data = { ...db.binding.data, userId: "foreign-fixture" }
    await expect(db.process()).rejects.toBeInstanceOf(UnrecoverableError)
    expect(db.job.extendLock).not.toHaveBeenCalled()
    expect(db.connect).not.toHaveBeenCalled()
  })

  it.each(["producer", "verifier"] as const)("commits one %s page then delays the exact original advance", async phase => {
    const generation = "3", db = fixture(advance(generation), { generation, consentVersion: expectedConsentVersion })
    arrangeBuildWrite(generation, phase)
    await expect(db.process()).rejects.toBeInstanceOf(DelayedError)
    expect(db.trace.slice(-4)).toEqual(["lease", "commit", "release", "park"])
    expect(db.durable().buildWrites).toEqual([phase])
    expect(db.job.moveToDelayed).toHaveBeenCalledExactlyOnceWith(10_500, token)
    expect(db.job.extendLock).toHaveBeenCalledTimes(3)
    expect(db.written).toHaveLength(0)
    expect(mocks.issue).not.toHaveBeenCalled()
  })

  it.each(["producer", "verifier", "certificate"] as const)("rolls back a written %s when the final lease is lost", async phase => {
    const generation = "3", db = fixture(advance(generation), { generation, consentVersion: expectedConsentVersion })
    arrangeBuildWrite(generation, phase)
    db.job.extendLock.mockResolvedValueOnce(1).mockResolvedValueOnce(1).mockImplementationOnce(async () => {
      expect(db.trace).toContain("write." + phase)
      db.trace.push("lease.lost")
      return 0
    })

    await expect(db.process()).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
    expect(db.trace.slice(-3)).toEqual(["lease.lost", "rollback", "release"])
    expect(db.trace).not.toContain("commit")
    expect(db.durable().buildWrites).toEqual([])
    expect(db.job.moveToDelayed).not.toHaveBeenCalled()
    expect(db.release).toHaveBeenCalledExactlyOnceWith(false)
  })

  it("rolls back a written certificate when the last lease confirmation times out", async () => {
    const generation = "3", db = fixture(advance(generation), { generation, consentVersion: expectedConsentVersion })
    arrangeBuildWrite(generation, "certificate")
    const realTimers = await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises")
    vi.mocked(leaseSleep).mockImplementationOnce(realTimers.setTimeout).mockImplementationOnce(realTimers.setTimeout).mockResolvedValueOnce(undefined)
    let acknowledge!: (value: number) => void
    const pending = new Promise<number>(resolve => { acknowledge = resolve })
    db.job.extendLock.mockResolvedValueOnce(1).mockResolvedValueOnce(1).mockImplementationOnce(() => {
      expect(db.trace).toContain("write.certificate")
      return pending
    })

    await expect(db.process()).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
    expect(leaseSleep).toHaveBeenLastCalledWith(LOCK_MS / 2, undefined, { signal: expect.any(AbortSignal), ref: false })
    acknowledge(1)
    await pending
    expect(db.trace.slice(-2)).toEqual(["rollback", "release"])
    expect(db.trace).not.toContain("commit")
    expect(db.durable().buildWrites).toEqual([])
    expect(db.job.moveToDelayed).not.toHaveBeenCalled()
  })

  it("advances only the exact stamped generation and recognizes a re-read v3 certificate", async () => {
    const generation = "3", db = fixture(advance(generation), { generation: "4", consentVersion: expectedConsentVersion })
    await expect(db.process()).resolves.toEqual({ status: "unavailable" })
    expect(mocks.producerStart).not.toHaveBeenCalled()
    const producer = { ...coverage, sourceGeneration: generation, revision: "5", phase: "raw_scan_exhausted" }
    const verifier = { ...coverage, sourceGeneration: generation, revision: "7", producerRevision: "5", phase: "scans_exhausted" }
    const certificate = { ...coverage, sourceGeneration: generation, producerRevision: "5", verifierRevision: "7" }
    db.durable().generation = { ...coverage, generation, consentVersion: expectedConsentVersion }
    mocks.producerStart.mockResolvedValue({ status: "exact", checkpoint: producer, replayed: true })
    mocks.verifierStart.mockResolvedValue({ status: "exact", checkpoint: verifier, replayed: true })
    mocks.issue.mockResolvedValue({ status: "exact", certificate, replayed: false })
    mocks.readCertificate.mockResolvedValueOnce({ status: "exact", certificate: { ...certificate, semanticsVersion: 2 } })
    await expect(db.process()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(db.trace.slice(-2)).toEqual(["rollback", "release"])
    mocks.readCertificate.mockResolvedValueOnce({ status: "exact", certificate })
    await expect(db.process()).resolves.toEqual({ status: "ready", replayed: false })
    expect(db.trace.slice(-3)).toEqual(["lease", "commit", "release"])
    expect(db.job.moveToDelayed).not.toHaveBeenCalled()
  })
})

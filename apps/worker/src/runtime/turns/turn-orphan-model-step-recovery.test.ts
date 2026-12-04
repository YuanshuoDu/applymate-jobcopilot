import { createHmac } from "node:crypto"
import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ORPHAN_MODEL_START_SCHEMA_VERSION, ORPHAN_MODEL_STEP_TOPIC, ORPHAN_MODEL_STEP_WITNESS_SCHEMA_VERSION, orphanModelStepWitnessLocator, prepareOrphanModelStartWitness, sealOrphanModelStepWitness, verifyOrphanModelStartWitness, verifyOrphanModelStepWitness } from "./turn-orphan-model-step-recovery.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import "./turn-ordinary-objective-agenda-admission.js"

const facts = {
  schemaVersion: ORPHAN_MODEL_STEP_WITNESS_SCHEMA_VERSION, userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", rootAttempt: 1,
  stepId: "step", stepOrdinal: 12, stepStartedEventId: "step-start", stepStartedSequence: "100", agendaEventId: "agenda",
  agendaSequence: "101", modelStartedEventId: "model-start", modelStartedSequence: "102", oldLeaseOwnerId: "worker",
  oldLeaseVersion: 4, oldLeaseStartedAt: "2026-12-01T10:00:00.000Z", oldLeaseExpiresAt: "2026-12-01T10:01:00.000Z",
  reclaimedAt: "2026-12-01T10:01:00.000Z", queuedLeaseVersion: 5, queuedRevision: 20,
}
const claim = { userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", rootAttempt: 1, leaseOwnerId: "worker", leaseVersion: 6 }
const secret = "synthetic-only-secret"

describe("private orphan model Step witness", () => {
  it("round-trips an exact next claim even with the same owner name", () => {
    const sealed = sealOrphanModelStepWitness(facts, secret)!
    expect(sealed.topic).toBe(ORPHAN_MODEL_STEP_TOPIC)
    expect(sealed.aggregateId).toBe(facts.sessionId)
    expect(orphanModelStepWitnessLocator(claim, secret)).toEqual({ id: sealed.id, topic: sealed.topic,
      aggregateId: sealed.aggregateId, idempotencyKey: sealed.idempotencyKey })
    expect(orphanModelStepWitnessLocator({ ...claim, leaseVersion: 7 }, secret)?.id).not.toBe(sealed.id)
    expect(sealOrphanModelStepWitness(facts, secret)).toEqual(sealed)
    expect(verifyOrphanModelStepWitness(sealed, claim, secret)).toEqual(facts)
    expect(Object.isFrozen(sealed)).toBe(true)
    expect(Object.isFrozen(sealed.payload)).toBe(true)
  })

  it("rejects missing or rotated secrets, changed signed facts and envelope identities", () => {
    const sealed = sealOrphanModelStepWitness(facts, secret)!
    expect(sealOrphanModelStepWitness(facts, " ")).toBeUndefined()
    expect(verifyOrphanModelStepWitness(sealed, claim, "other-secret")).toBeUndefined()
    expect(verifyOrphanModelStepWitness({ ...sealed, payload: { ...sealed.payload, stepId: "other" } }, claim, secret)).toBeUndefined()
    expect(verifyOrphanModelStepWitness({ ...sealed, payload: { ...sealed.payload, mac: "0".repeat(64) } }, claim, secret)).toBeUndefined()
    expect(verifyOrphanModelStepWitness({ ...sealed, id: sealed.id + "x" }, claim, secret)).toBeUndefined()
    expect(verifyOrphanModelStepWitness({ ...sealed, topic: "agent.events" }, claim, secret)).toBeUndefined()
    expect(verifyOrphanModelStepWitness({ ...sealed, payload: { ...sealed.payload, extra: true } }, claim, secret)).toBeUndefined()
    expect(verifyOrphanModelStepWitness({ ...sealed, extra: true }, claim, secret)).toBeUndefined()
  })

  it.each([
    { leaseVersion: 5 }, { leaseVersion: 7 }, { userId: "other" }, { sessionId: "other" }, { turnId: "other" },
    { rootTaskId: "other" }, { rootAttempt: 2 }, { leaseOwnerId: "" },
  ])("rejects an unrelated or non-next claim %#", changed => {
    expect(verifyOrphanModelStepWitness(sealOrphanModelStepWitness(facts, secret), { ...claim, ...changed }, secret)).toBeUndefined()
  })

  it.each([
    { queuedLeaseVersion: 6 }, { oldLeaseVersion: 0 }, { rootAttempt: 2 }, { stepOrdinal: -1 }, { queuedRevision: 0 },
    { stepStartedSequence: "0" }, { agendaSequence: "100" }, { modelStartedSequence: "9223372036854775808" },
    { agendaEventId: "step-start" }, { userId: " user" }, { stepId: "x".repeat(257) },
    { oldLeaseExpiresAt: "2026-12-01T10:00:00.000Z" }, { reclaimedAt: "2026-12-01T10:00:59.999Z" },
    { reclaimedAt: "2026-12-01T10:01:00Z" }, { extra: "private" },
  ])("rejects malformed or contradictory signed facts %#", changed => {
    expect(sealOrphanModelStepWitness({ ...facts, ...changed }, secret)).toBeUndefined()
  })
})

describe("model-start lease binding", () => {
  const owner = { kind: "turn" as const, userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", taskId: "root",
    ownerId: "worker", leaseVersion: 4, leaseExpiresAt: new Date("2026-12-01T10:01:00.000Z") }
  const event: TurnEngineEventInput = { owner, id: "model-start", type: "model.started", itemId: null,
    correlationId: "step", causationId: "agenda", idempotencyKey: "turn:turn:event:model-started:step",
    payload: { taskId: "root", provider: "fixture", model: "fixture" } }
  const row = { source: "user", executionMode: "canonical_task_graph", rootTaskId: "root", eventExists: false,
    leaseStartedAt: new Date("2026-12-01T10:00:00.000Z"), input: { goal: "Find work", clientMessageId: "start",
      content: [{ type: "text", text: "Find work" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } }
  function fixture(rows: unknown[] = [row], inserted = 1) {
    const query = vi.fn(async (sql: string, _values?: unknown[]) => sql.startsWith("INSERT")
      ? { rows: [], rowCount: inserted } : { rows, rowCount: rows.length })
    return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
  }
  afterEach(() => vi.unstubAllEnvs())
  it("signs and inserts the exact admitted event and its persisted lease", async () => {
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    const f = fixture(), record = await prepareOrphanModelStartWitness(f.client, event)
    expect(record).toBeTypeOf("function")
    expect(f.query.mock.calls[0]?.[1]).toEqual(["session", "turn", "user", "root", "worker", 4, event.idempotencyKey, "step"])
    expect(f.query.mock.calls[0]?.[0]).toContain('turn."leaseExpiresAt" > clock_timestamp()')
    await record!(event.id)
    const [sql, values] = f.query.mock.calls[1]!
    expect(sql).toContain('INSERT INTO "agent_outbox"')
    expect(values?.[1]).toBe("agent.turn.orphan_model_start")
    expect(values?.[2]).toBe("session")
    const payload = JSON.parse(String(values?.[4])) as Record<string, unknown>
    const keys = ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "rootAttempt", "stepId",
      "modelStartedEventId", "leaseOwnerId", "leaseVersion", "leaseStartedAt"]
    expect(payload).toMatchObject({ userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", rootAttempt: 1,
      stepId: "step", modelStartedEventId: "model-start", leaseOwnerId: "worker", leaseVersion: 4, leaseStartedAt: row.leaseStartedAt.toISOString() })
    expect(payload.mac).toBe(createHmac("sha256", secret).update(`applymate.orphan-model-start-binding.v1:mac\0${JSON.stringify(keys.map(key => payload[key]))}`).digest("hex"))
  })
  it("never queries without a secret and does not sign a previously persisted event", async () => {
    vi.stubEnv("AGENT_WORKER_SECRET", "")
    const absent = fixture()
    expect(await prepareOrphanModelStartWitness(absent.client, event)).toBeUndefined()
    expect(absent.query).not.toHaveBeenCalled()
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    const existing = fixture([{ ...row, eventExists: true }])
    expect(await prepareOrphanModelStartWitness(existing.client, event)).toBeUndefined()
    expect(existing.query).toHaveBeenCalledOnce()
  })
  it.each([{ ...row, source: "automation" }, { ...row, executionMode: "legacy" },
    { ...row, input: { ...row.input, intent: { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, extra: true } } },
    { ...row, leaseStartedAt: null }, { ...row, eventExists: null }])("does not bind invalid persisted objective or lease %#", async invalid => {
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    const f = fixture([invalid])
    expect(await prepareOrphanModelStartWitness(f.client, event)).toBeUndefined()
    expect(f.query).toHaveBeenCalledOnce()
  })
  it("does not bind a foreign scope or malformed event", async () => {
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    const foreign = fixture([])
    expect(await prepareOrphanModelStartWitness(foreign.client, event)).toBeUndefined()
    const malformed = fixture()
    expect(await prepareOrphanModelStartWitness(malformed.client, { ...event, idempotencyKey: "wrong" })).toBeUndefined()
    expect(malformed.query).not.toHaveBeenCalled()
  })
  it("rejects an unexpected persisted event ID and a conflicting witness insert", async () => {
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    const mismatch = fixture(), mismatchRecord = await prepareOrphanModelStartWitness(mismatch.client, event)
    await expect(mismatchRecord!("other")).rejects.toThrow("orphan_model_start_identity_conflict")
    expect(mismatch.query).toHaveBeenCalledOnce()
    const conflict = fixture([row], 0), conflictRecord = await prepareOrphanModelStartWitness(conflict.client, event)
    await expect(conflictRecord!(event.id)).rejects.toThrow("orphan_model_start_witness_conflict")
  })
  it("verifies only the exact recorded start, original lease and tenant", async () => {
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    const f = fixture(), record = await prepareOrphanModelStartWitness(f.client, event)
    await record!(event.id)
    const values = f.query.mock.calls[1]![1]!
    const envelope = { id: values[0], topic: values[1], aggregateId: values[2], idempotencyKey: values[3],
      payload: JSON.parse(String(values[4])) as Record<string, unknown> }
    const expected = { schemaVersion: ORPHAN_MODEL_START_SCHEMA_VERSION, userId: "user", sessionId: "session", turnId: "turn",
      rootTaskId: "root", rootAttempt: 1 as const, stepId: "step", modelStartedEventId: "model-start", leaseOwnerId: "worker",
      leaseVersion: 4, leaseStartedAt: row.leaseStartedAt.toISOString() } as const
    expect(verifyOrphanModelStartWitness(envelope, expected, secret)).toBe(true)
    for (const changed of [{ leaseVersion: 3 }, { leaseVersion: 5 }, { leaseOwnerId: "other" }, { stepId: "other" },
      { modelStartedEventId: "other" }, { userId: "other" }, { sessionId: "other" }, { turnId: "other" }, { rootTaskId: "other" }]) {
      expect(verifyOrphanModelStartWitness(envelope, { ...expected, ...changed }, secret)).toBe(false)
    }
    expect(verifyOrphanModelStartWitness({ ...envelope, payload: { ...envelope.payload, extra: true } }, expected, secret)).toBe(false)
    expect(verifyOrphanModelStartWitness({ ...envelope, payload: { ...envelope.payload, mac: "0".repeat(64) } }, expected, secret)).toBe(false)
    expect(verifyOrphanModelStartWitness(envelope, expected, "rotated-secret")).toBe(false)
  })
})

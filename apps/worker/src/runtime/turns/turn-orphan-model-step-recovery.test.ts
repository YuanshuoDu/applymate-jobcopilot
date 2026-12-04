import { describe, expect, it } from "vitest"
import { ORPHAN_MODEL_STEP_TOPIC, ORPHAN_MODEL_STEP_WITNESS_SCHEMA_VERSION, orphanModelStepWitnessLocator, sealOrphanModelStepWitness, verifyOrphanModelStepWitness } from "./turn-orphan-model-step-recovery.js"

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

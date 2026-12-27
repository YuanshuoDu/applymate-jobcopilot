import { beforeEach, describe, expect, it, vi } from "vitest"
import { canonicalJson, OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT, OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT, projectObjectivePlanningPersonaFacts, utf8ByteLength } from "@jobcopilot/shared"
import {
  checkObjectivePlanningPersonaCapacity, evaluateObjectivePlanningPersonaCapacity,
  checkObjectivePlanningPersonaFactConfirmCapacity, readObjectivePlanningPersonaCapacityState,
  type ObjectivePlanningCapacityFact,
} from "./objective-planning-persona-capacity"

const now = new Date("2026-10-24T12:00:00.000Z")
const mocks = vi.hoisted(() => ({ clock: vi.fn(), findMany: vi.fn() }))
function fact(index: number, value = `value-${index}`, patch: Record<string, unknown> = {}): ObjectivePlanningCapacityFact {
  return { id: `fact-${index}`, userId: "user-1", key: `key-${index}`, category: "preference", value,
    normalizedValue: value.trim().toLowerCase(), source: "manual", evidence: { label: `Label ${index}` }, updatedAt: now,
    allowedUses: ["objective_planning"], status: "confirmed", revokedAt: null, expiresAt: null, ...patch }
}
function tx(rows: readonly ObjectivePlanningCapacityFact[] = []) {
  mocks.clock.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(
    strings.join("").includes("clock_timestamp") ? [{ now }] : []))
  mocks.findMany.mockResolvedValue(rows)
  return { $queryRaw: mocks.clock, personaFact: { findMany: mocks.findMany } } as never
}
function projectedBytes(row: ObjectivePlanningCapacityFact): number | null {
  const projection = projectObjectivePlanningPersonaFacts([row])
  return projection.kind === "accepted" ? projection.payload.canonicalUtf8Bytes
    : projection.payload.reason === "byte_limit" ? projection.payload.canonicalUtf8Bytes : null
}
function factAtProjectedByteSize(target: number): ObjectivePlanningCapacityFact {
  let low = 1, high = target
  while (low <= high) {
    const length = Math.floor((low + high) / 2), candidate = fact(0, "value-0", { evidence: { label: "x".repeat(length) } })
    const bytes = projectedBytes(candidate)
    if (bytes === target) return candidate
    if (bytes !== null && bytes < target) low = length + 1
    else high = length - 1
  }
  throw new Error("Could not construct a fact at the requested shared projection byte size")
}

describe("objective-planning prospective capacity", () => {
  beforeEach(() => { mocks.clock.mockReset(); mocks.findMany.mockReset() })

  it("reads the database clock and the exact bounded Worker fact selection", async () => {
    const client = tx([fact(0)])
    const state = await readObjectivePlanningPersonaCapacityState(client, "user-1")
    expect(state).toMatchObject({ kind: "ready", userId: "user-1", now })
    expect(mocks.clock).toHaveBeenCalledOnce()
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: "user-1", status: "confirmed", revokedAt: null,
        allowedUses: { has: "objective_planning" }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }),
      orderBy: [{ key: "asc" }, { normalizedValue: "asc" }, { id: "asc" }], take: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1,
    }))
  })

  it("blocks the prospective 33rd fact before a write", async () => {
    const rows = Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT }, (_, index) => fact(index))
    expect(await checkObjectivePlanningPersonaCapacity(tx(rows), "user-1", [{ before: null, after: fact(99) }]))
      .toEqual({ kind: "capacity_exceeded", reason: "fact_limit" })
  })

  it("blocks a UTF-8 byte overflow while the fact count is below the limit", async () => {
    const rows = Array.from({ length: 4 }, (_, index) => fact(index, "x".repeat(1_100)))
    const candidate = fact(5, "y".repeat(1_100))
    expect(projectObjectivePlanningPersonaFacts([...rows, candidate]).kind).toBe("overflow")
    expect(await checkObjectivePlanningPersonaCapacity(tx(rows), "user-1", [{ before: null, after: candidate }]))
      .toEqual({ kind: "capacity_exceeded", reason: "byte_limit" })
  })

  it("admits exactly the shared UTF-8 byte limit and rejects the next byte prospectively", async () => {
    const atLimit = factAtProjectedByteSize(OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT)
    const exactProjection = projectObjectivePlanningPersonaFacts([atLimit])
    expect(exactProjection.kind).toBe("accepted")
    if (exactProjection.kind !== "accepted") throw new Error("Expected the exact shared byte limit to be accepted")
    expect(exactProjection.payload.canonicalUtf8Bytes).toBe(OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT)
    expect(await checkObjectivePlanningPersonaCapacity(tx(), "user-1", [{ before: null, after: atLimit }]))
      .toEqual({ kind: "within_limit" })

    const nextByte = { ...atLimit, evidence: { label: `${String((atLimit.evidence as { label: string }).label)}x` } }
    const overflowProjection = projectObjectivePlanningPersonaFacts([nextByte])
    expect(overflowProjection).toMatchObject({ kind: "overflow", payload: {
      reason: "byte_limit", canonicalUtf8Bytes: OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT + 1,
    } })
    expect(await checkObjectivePlanningPersonaCapacity(tx(), "user-1", [{ before: null, after: nextByte }]))
      .toEqual({ kind: "capacity_exceeded", reason: "byte_limit" })
  })

  it("allows byte-reducing replacements when a legacy set already overflows", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => fact(index, "x".repeat(1_000)))
    expect(projectObjectivePlanningPersonaFacts(rows)).toMatchObject({ kind: "overflow", payload: { reason: "byte_limit" } })
    const after = { ...rows[0]!, value: "x".repeat(500), normalizedValue: "x".repeat(500) }
    expect(await checkObjectivePlanningPersonaCapacity(tx(rows), "user-1", [{ before: rows[0]!, after }]))
      .toEqual({ kind: "within_limit" })
  })

  it("rejects a same-value confirm update whose label grows an already full projection", async () => {
    const rows = Array.from({ length: 4 }, (_, index) => fact(index, "x".repeat(1_100)))
    expect(await checkObjectivePlanningPersonaFactConfirmCapacity(tx(rows), "user-1", [{ key: rows[0]!.key,
      category: rows[0]!.category, label: "L".repeat(120), value: rows[0]!.value, source: rows[0]!.source }]))
      .toEqual({ kind: "capacity_exceeded", reason: "byte_limit", now })
  })

  it("checks a multi-fact confirm batch as one exact projection and allows a net reduction", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => fact(index, "x".repeat(1_000)))
    const result = await checkObjectivePlanningPersonaFactConfirmCapacity(tx(rows), "user-1", [
      { key: rows[0]!.key, category: rows[0]!.category, label: "Short", value: rows[0]!.value, source: rows[0]!.source },
      { key: rows[1]!.key, category: rows[1]!.category, label: "Changed", value: "new value", source: rows[1]!.source },
    ])
    expect(result).toEqual({ kind: "within_limit", now })
  })

  it("allows exact revocation of a fact whose single-row projection exceeds the byte limit", async () => {
    const oversized = fact(0, "x".repeat(5_000)), client = tx([oversized])
    expect(projectObjectivePlanningPersonaFacts([oversized])).toMatchObject({ kind: "overflow", payload: { reason: "byte_limit" } })
    expect(await checkObjectivePlanningPersonaCapacity(client, "user-1", [{ before: oversized, after: null }]))
      .toEqual({ kind: "within_limit" })
    expect(await checkObjectivePlanningPersonaCapacity(tx([oversized]), "user-1", [{
      before: { ...oversized, value: "y".repeat(5_000), normalizedValue: "y".repeat(5_000) }, after: null,
    }])).toEqual({ kind: "stale" })
  })

  it("allows reductions and no-ops on an already over-count set but rejects additions", async () => {
    const rows = Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1 }, (_, index) => fact(index))
    const client = tx(rows)
    expect(await evaluateObjectivePlanningPersonaCapacity(await readObjectivePlanningPersonaCapacityState(client, "user-1"), []))
      .toEqual({ kind: "within_limit" })
    expect(await checkObjectivePlanningPersonaCapacity(tx(rows), "user-1", [{ before: rows[0]!, after: null }]))
      .toEqual({ kind: "within_limit" })
    expect(await checkObjectivePlanningPersonaCapacity(tx(rows), "user-1", [{ before: null, after: fact(99) }]))
      .toEqual({ kind: "capacity_exceeded", reason: "fact_limit" })
  })

  it("rejects a count-overflow confirm batch whose net canonical bytes grow after one row is removed", async () => {
    const rows = Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1 }, (_, index) => fact(index, "x".repeat(250)))
    const a = rows[0]!, b = rows[1]!
    const projectedB = projectObjectivePlanningPersonaFacts([b])
    if (projectedB.kind !== "accepted") throw new Error("fixture projection rejected")
    const bBytes = utf8ByteLength(canonicalJson(projectedB.payload.projection.facts[0]))
    const projectionEnvelope = projectedB.payload.canonicalUtf8Bytes - bBytes
    const growth = bBytes + 41
    const changedSource = "s".repeat(growth)
    const fields = [
      { key: a.key, category: a.category, label: "Label 0", value: a.value, source: changedSource },
      { key: b.key, category: b.category, label: "Label 1", value: "replacement", source: b.source },
    ]
    const before = projectObjectivePlanningPersonaFacts(rows.filter(row => row.id !== b.id))
    const after = projectObjectivePlanningPersonaFacts(rows.filter(row => row.id !== b.id).map(row => row.id === a.id
      ? { ...row, source: changedSource } : row))
    if (before.kind !== "overflow" || before.payload.reason !== "byte_limit" || after.kind !== "overflow" || after.payload.reason !== "byte_limit") {
      throw new Error("fixture must remain byte-over-limit")
    }
    expect(after.payload.canonicalUtf8Bytes).toBeGreaterThan(before.payload.canonicalUtf8Bytes!)
    const trueByteDelta = growth - "manual".length - bBytes - 1
    expect(trueByteDelta).toBeGreaterThan(0)
    expect(trueByteDelta - projectionEnvelope).toBeLessThanOrEqual(0)
    const client = tx()
    mocks.findMany.mockReset().mockResolvedValueOnce([a, b]).mockResolvedValueOnce(rows)
    const result = await checkObjectivePlanningPersonaFactConfirmCapacity(client, "user-1", fields)
    expect(result).toEqual({ kind: "capacity_exceeded", reason: "fact_limit", now })
  })

  it("binds over-limit reductions to exact affected rows beyond the bounded prefix", async () => {
    const prefix = Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1 }, (_, index) => fact(index))
    const affected = fact(99)
    const client = tx()
    mocks.findMany.mockReset().mockResolvedValueOnce(prefix).mockResolvedValueOnce([affected])
    expect(await checkObjectivePlanningPersonaCapacity(client, "user-1", [{ before: affected, after: null }]))
      .toEqual({ kind: "within_limit" })
    expect(mocks.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: expect.objectContaining({
      userId: "user-1", id: { in: [affected.id] }, allowedUses: { has: "objective_planning" },
    }) }))
  })

  it("fails closed for stale replacements, foreign candidates and malformed database clocks", async () => {
    const rows = [fact(0)], wrongBefore = { ...rows[0]!, value: "stale", normalizedValue: "stale" }
    expect(await checkObjectivePlanningPersonaCapacity(tx(rows), "user-1", [{ before: wrongBefore, after: fact(0, "next") }]))
      .toEqual({ kind: "stale" })
    expect(await checkObjectivePlanningPersonaCapacity(tx(rows), "user-1", [{ before: null, after: fact(1, "next", { userId: "other" }) }]))
      .toEqual({ kind: "stale" })
    const client = tx(rows)
    mocks.clock.mockResolvedValueOnce([{ now: "not-a-date" }])
    expect(await readObjectivePlanningPersonaCapacityState(client, "user-1")).toEqual({ kind: "unavailable" })
    expect(mocks.findMany).toHaveBeenCalledTimes(2)
    const failingClock = tx(rows)
    mocks.clock.mockRejectedValueOnce(new Error("unavailable"))
    expect(await readObjectivePlanningPersonaCapacityState(failingClock, "user-1")).toEqual({ kind: "unavailable" })
  })

  it("sanitizes capacity-read database errors into unavailable outcomes", async () => {
    const client = tx()
    mocks.findMany.mockRejectedValue(new Error("private database details"))
    const current = await checkObjectivePlanningPersonaCapacity(client, "user-1", [{ before: null, after: fact(1) }])
    const confirm = await checkObjectivePlanningPersonaFactConfirmCapacity(client, "user-1", [{ key: "key-1",
      category: "preference", label: "Label", value: "value", source: "manual" }])
    expect(current).toEqual({ kind: "unavailable" })
    expect(confirm).toEqual({ kind: "unavailable", now: null })
    expect(JSON.stringify([current, confirm])).not.toContain("private database details")
  })
})

import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { PrismaClient } from "@prisma/client"
import { projectObjectivePlanningPersonaFacts } from "@jobcopilot/shared"

import type { PersonaField } from "@/lib/persona"
import {
  confirmPersonaFacts, listConfirmedPersonaFacts, listDiscoveryPersonaFacts, listObjectivePlanningPersonaFacts,
  revokePersonaFact, setDiscoveryPersonaFactConsent, setObjectivePlanningPersonaFactConsent,
} from "./persona-facts"

const DATABASE_NAME = "applymate_agent_brain_ci"
function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("PersonaFact PostgreSQL tests need the disposable CI service URL")
    return null
  }
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres" || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("PersonaFact PostgreSQL tests require the dedicated loopback disposable URL")
  }
  return value
}

const databaseUrl = disposableUrl()
const describePg = databaseUrl ? describe : describe.skip
let prisma: PrismaClient | undefined
const ownerIds = new Set<string>()

async function createOwner(client: PrismaClient): Promise<string> {
  const id = `persona-fact-owner-${randomUUID()}`
  ownerIds.add(id)
  await client.user.create({ data: { id, email: `${id}@example.invalid` } })
  return id
}

function fact(key: string, value: string): PersonaField {
  return { key, category: "preferences", label: key, value,
    confidence: 1, source: "manual", updatedAt: new Date().toISOString() }
}

function consentInput(row: { id: string; key: string; value: string; normalizedValue: string; updatedAt: Date }, enabled: boolean) {
  return {
    factId: row.id, key: row.key, expectedValue: row.value, expectedNormalizedValue: row.normalizedValue,
    expectedUpdatedAt: row.updatedAt.toISOString(), enabled,
  }
}

describePg("PersonaFact PostgreSQL consent serialization", () => {
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } })
    await prisma.$connect()
  })

  afterEach(async () => {
    if (!prisma) return
    for (const id of ownerIds) await prisma.user.delete({ where: { id } }).catch(() => undefined)
    ownerIds.clear()
    vi.useRealTimers()
  })

  afterAll(async () => { await prisma?.$disconnect() })

  it("advances same-millisecond consent versions and rejects a stale grant after purpose-only revoke", async () => {
    const client = prisma!
    const userId = await createOwner(client)
    const fixed = new Date("2026-10-24T12:00:00.000Z")
    const row = await client.personaFact.create({ data: {
      id: `fact-${randomUUID()}`, userId, key: "target_location", category: "preferences", value: "Dublin",
      normalizedValue: "dublin", source: "manual", evidence: { label: "Location" }, status: "confirmed",
      allowedUses: ["form_fill"], consentAt: fixed, updatedAt: fixed,
    } })
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(fixed)
    try {
      const granted = await setDiscoveryPersonaFactConsent(userId, consentInput(row, true), client)
      expect(granted.kind).toBe("updated")
      if (granted.kind !== "updated") throw new Error("Expected consent grant")
      expect(granted.fact.allowedUses).toContain("discovery")
      expect(new Date(granted.fact.updatedAt).getTime()).toBe(fixed.getTime() + 1)

      const databaseClock = await client.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`
      const databaseNow = databaseClock[0]?.now
      if (!(databaseNow instanceof Date) || !Number.isFinite(databaseNow.getTime())) {
        throw new Error("Expected the disposable PostgreSQL clock")
      }
      const objectiveGranted = await setObjectivePlanningPersonaFactConsent(userId, consentInput({
        ...row, updatedAt: new Date(granted.fact.updatedAt),
      }, true), client)
      expect(objectiveGranted.kind).toBe("updated")
      if (objectiveGranted.kind !== "updated") throw new Error("Expected objective-planning grant")
      expect(objectiveGranted.fact.allowedUses).toContain("discovery")
      expect(objectiveGranted.fact.allowedUses).toContain("objective_planning")
      const objectiveGrantVersion = new Date(objectiveGranted.fact.updatedAt).getTime()
      expect(objectiveGrantVersion).toBeGreaterThanOrEqual(databaseNow.getTime())
      expect(objectiveGrantVersion).toBeGreaterThan(new Date(granted.fact.updatedAt).getTime())

      const revoked = await setObjectivePlanningPersonaFactConsent(userId, {
        ...consentInput({ ...row, updatedAt: new Date(objectiveGranted.fact.updatedAt) }, false),
      }, client)
      expect(revoked.kind).toBe("updated")
      if (revoked.kind !== "updated") throw new Error("Expected objective-planning revoke")
      expect(revoked.fact.allowedUses).not.toContain("objective_planning")
      expect(revoked.fact.allowedUses).toContain("discovery")
      const objectiveRevokeVersion = new Date(revoked.fact.updatedAt).getTime()
      expect(objectiveRevokeVersion).toBe(objectiveGrantVersion + 1)

      const staleObjectiveGrant = await setObjectivePlanningPersonaFactConsent(userId, consentInput({
        ...row, updatedAt: new Date(objectiveGranted.fact.updatedAt),
      }, true), client)
      expect(staleObjectiveGrant).toEqual({ kind: "stale" })

      const discoveryRevoked = await setDiscoveryPersonaFactConsent(userId, {
        ...consentInput({ ...row, updatedAt: new Date(revoked.fact.updatedAt) }, false),
      }, client)
      expect(discoveryRevoked.kind).toBe("updated")
      if (discoveryRevoked.kind !== "updated") throw new Error("Expected discovery revoke")
      expect(discoveryRevoked.fact.allowedUses).not.toContain("discovery")
      expect(discoveryRevoked.fact.allowedUses).not.toContain("objective_planning")
      expect(new Date(discoveryRevoked.fact.updatedAt).getTime()).toBe(objectiveRevokeVersion + 1)

      const staleGrant = await setDiscoveryPersonaFactConsent(userId, {
        ...consentInput({ ...row, updatedAt: new Date(granted.fact.updatedAt) }, false),
      }, client)
      expect(staleGrant).toEqual({ kind: "stale" })
      const stored = await client.personaFact.findUniqueOrThrow({ where: { id: row.id } })
      expect(stored.allowedUses).not.toContain("discovery")
      expect(stored.allowedUses).not.toContain("objective_planning")
      expect(stored.updatedAt.toISOString()).toBe(discoveryRevoked.fact.updatedAt)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps generic batch confirmation default-off and does not carry a grant to a replacement value", async () => {
    const client = prisma!
    const userId = await createOwner(client)
    const location = fact("target_location", "Dublin")
    const salary = fact("salary_expectation", "75000 EUR")
    const created = await confirmPersonaFacts(userId, [location, salary], client)
    expect(created).toHaveLength(2)
    const initialRows = await client.personaFact.findMany({ where: { userId } })
    expect(initialRows.every(row => !row.allowedUses.includes("discovery") && !row.allowedUses.includes("objective_planning"))).toBe(true)
    const first = await client.personaFact.findFirstOrThrow({ where: { userId, key: location.key } })
    expect(first.allowedUses).not.toContain("discovery")

    const grant = await setDiscoveryPersonaFactConsent(userId, consentInput(first, true), client)
    expect(grant.kind).toBe("updated")
    if (grant.kind !== "updated") throw new Error("Expected discovery grant")
    const objectiveGrant = await setObjectivePlanningPersonaFactConsent(userId, consentInput({
      ...first, updatedAt: new Date(grant.fact.updatedAt),
    }, true), client)
    expect(objectiveGrant.kind).toBe("updated")
    await confirmPersonaFacts(userId, [{ ...location, updatedAt: new Date().toISOString() }], client)
    const preserved = await client.personaFact.findUniqueOrThrow({ where: { id: first.id } })
    expect(preserved.allowedUses).toContain("discovery")
    expect(preserved.allowedUses).toContain("objective_planning")

    const replacement = { ...location, value: "Cork", updatedAt: new Date().toISOString() }
    await confirmPersonaFacts(userId, [replacement], client)
    const rows = await client.personaFact.findMany({ where: { userId, key: location.key } })
    expect(rows.find(row => row.status === "superseded")).toBeDefined()
    const replacementRow = rows.find(row => row.status === "confirmed")
    expect(replacementRow?.allowedUses).not.toContain("discovery")
    expect(replacementRow?.allowedUses).not.toContain("objective_planning")

    await revokePersonaFact(userId, replacement.key, client)
    await confirmPersonaFacts(userId, [replacement], client)
    const reactivated = await client.personaFact.findFirstOrThrow({ where: { userId, key: replacement.key, normalizedValue: "cork", status: "confirmed" } })
    expect(reactivated.allowedUses).not.toContain("discovery")
    expect(reactivated.allowedUses).not.toContain("objective_planning")
  })

  it("keeps planning instructions out of both generic consent purposes and Persona retrieval", async () => {
    const client = prisma!, userId = await createOwner(client), sourceRef = randomUUID(), now = new Date()
    const row = await client.personaFact.create({ data: {
      id: `instruction-${randomUUID()}`, userId, key: `objective_planning_instruction:${randomUUID()}`,
      category: "planning_instruction", value: "Prefer concise plans", normalizedValue: "prefer concise plans",
      source: "manual", sourceRef, evidence: { schemaVersion: "applymate.objective-planning-instruction.v1",
        label: "Objective planning instruction", sourceSessionId: "source-session", sourceTurnId: "source-turn",
        sourceInputId: sourceRef, requestId: randomUUID() }, confidence: 1, status: "confirmed",
      allowedUses: ["objective_planning"], consentAt: now,
    } })
    expect(await listConfirmedPersonaFacts(userId, undefined, client)).toEqual([])
    expect(await listDiscoveryPersonaFacts(userId, client)).toEqual([])
    expect(await listObjectivePlanningPersonaFacts(userId, client)).toEqual([])
    const input = consentInput(row, true)
    expect(await setDiscoveryPersonaFactConsent(userId, input, client)).toEqual({ kind: "not_found" })
    expect(await setObjectivePlanningPersonaFactConsent(userId, input, client)).toEqual({ kind: "not_found" })
    const retained = await client.personaFact.findUniqueOrThrow({ where: { id: row.id } })
    expect(retained.allowedUses).toEqual(["objective_planning"])
  })

  it("keeps a legacy overflow grant no-op idempotent and allows a purpose revoke", async () => {
    const client = prisma!, userId = await createOwner(client), rows = []
    for (let index = 0; index < 33; index += 1) {
      rows.push(await client.personaFact.create({ data: {
        id: `overflow-${randomUUID()}`, userId, key: `overflow-${String(index).padStart(2, "0")}`,
        category: "preferences", value: `value-${index}`, normalizedValue: `value-${index}`, source: "manual",
        evidence: { label: `Label ${index}` }, status: "confirmed", allowedUses: ["objective_planning"], consentAt: new Date(),
      } }))
    }
    expect(projectObjectivePlanningPersonaFacts(rows.map(row => ({ ...row, updatedAt: row.updatedAt }))).kind).toBe("overflow")
    const first = rows[0]!
    const noOp = await setObjectivePlanningPersonaFactConsent(userId, consentInput(first, true), client)
    expect(noOp.kind).toBe("updated")
    if (noOp.kind !== "updated") throw new Error("Expected the existing consent to remain idempotent")
    expect(noOp.fact.updatedAt).toBe(first.updatedAt.toISOString())
    const unchanged = await client.personaFact.findUniqueOrThrow({ where: { id: first.id } })
    expect(unchanged.allowedUses).toEqual(["objective_planning"])
    expect(unchanged.updatedAt).toEqual(first.updatedAt)

    const revoked = await setObjectivePlanningPersonaFactConsent(userId, consentInput(unchanged, false), client)
    expect(revoked.kind).toBe("updated")
    if (revoked.kind !== "updated") throw new Error("Expected a purpose revoke to remain available during legacy overflow")
    expect(revoked.fact.allowedUses).not.toContain("objective_planning")
    expect(await client.personaFact.count({ where: { userId, status: "confirmed", revokedAt: null,
      allowedUses: { has: "objective_planning" } } })).toBe(32)
  })

  it("rejects an overflowing multi-fact confirmation before changing either objective-planning fact", async () => {
    const client = prisma!, userId = await createOwner(client), updatedAt = new Date("2026-10-24T12:00:00.000Z")
    const labels = ["é".repeat(1_500), "界".repeat(1_000)]
    const keys = ["target_location", "target_role"]
    const values = ["Dublin", "Engineer"]
    const rows = await Promise.all(keys.map((key, index) => client.personaFact.create({ data: {
      id: `batch-${randomUUID()}`, userId, key, category: "preferences", value: values[index]!,
      normalizedValue: values[index]!.toLowerCase(), source: "manual", evidence: { label: labels[index] },
      status: "confirmed", allowedUses: ["form_fill", "objective_planning"], consentAt: updatedAt, updatedAt,
    } })))
    const rowProjection = (row: typeof rows[number], label: string) => ({ id: row.id, key: row.key,
      category: row.category, value: row.value, normalizedValue: row.normalizedValue, source: row.source,
      evidence: { label }, updatedAt })
    const changedLabels = ["é".repeat(2_200), "界".repeat(1_500)]
    expect(projectObjectivePlanningPersonaFacts(rows.map((row, index) => rowProjection(row, changedLabels[index]!))).kind).toBe("overflow")
    for (let index = 0; index < rows.length; index += 1) {
      const singleChange = rows.map((row, rowIndex) => rowProjection(row,
        rowIndex === index ? changedLabels[rowIndex]! : labels[rowIndex]!))
      expect(projectObjectivePlanningPersonaFacts(singleChange).kind).toBe("accepted")
    }
    const before = rows.map(row => ({ id: row.id, key: row.key, category: row.category, evidence: row.evidence,
      allowedUses: row.allowedUses, updatedAt: row.updatedAt }))
    const fields: PersonaField[] = rows.map((row, index) => ({ key: row.key, category: row.category,
      label: changedLabels[index]!, value: row.value, confidence: 1, source: row.source, updatedAt: updatedAt.toISOString() }))
    await expect(confirmPersonaFacts(userId, fields, client)).rejects.toMatchObject({ code: "objective_planning_capacity_exceeded" })
    const after = await client.personaFact.findMany({ where: { id: { in: rows.map(row => row.id) } }, orderBy: { key: "asc" } })
    expect(after.map(row => ({ id: row.id, key: row.key, category: row.category, evidence: row.evidence,
      allowedUses: row.allowedUses, updatedAt: row.updatedAt }))).toEqual(before.sort((left, right) => left.key.localeCompare(right.key)))
  })
})

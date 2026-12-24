import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { PrismaClient } from "@prisma/client"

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

      const objectiveGranted = await setObjectivePlanningPersonaFactConsent(userId, consentInput({
        ...row, updatedAt: new Date(granted.fact.updatedAt),
      }, true), client)
      expect(objectiveGranted.kind).toBe("updated")
      if (objectiveGranted.kind !== "updated") throw new Error("Expected objective-planning grant")
      expect(objectiveGranted.fact.allowedUses).toContain("discovery")
      expect(objectiveGranted.fact.allowedUses).toContain("objective_planning")
      expect(new Date(objectiveGranted.fact.updatedAt).getTime()).toBe(fixed.getTime() + 2)

      const revoked = await setObjectivePlanningPersonaFactConsent(userId, {
        ...consentInput({ ...row, updatedAt: new Date(objectiveGranted.fact.updatedAt) }, false),
      }, client)
      expect(revoked.kind).toBe("updated")
      if (revoked.kind !== "updated") throw new Error("Expected objective-planning revoke")
      expect(revoked.fact.allowedUses).not.toContain("objective_planning")
      expect(revoked.fact.allowedUses).toContain("discovery")
      expect(new Date(revoked.fact.updatedAt).getTime()).toBe(fixed.getTime() + 3)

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
      expect(new Date(discoveryRevoked.fact.updatedAt).getTime()).toBe(fixed.getTime() + 4)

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
})

import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { Pool } from "pg"
import {
  OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT, projectObjectivePlanningPersonaFacts,
} from "@jobcopilot/shared"

// The Worker Vitest config resolves this Web-only adapter for the cross-workspace PostgreSQL proof.
// @ts-expect-error The Worker TypeScript project does not compile Web aliases.
import { confirmPersonaFacts, setObjectivePlanningPersonaFactConsent } from "@/lib/persona-facts"
import { loadOrCreateObjectivePlanningPersonaSnapshot } from "./objective-planning-persona-memory-pg.js"
import type { TurnLease } from "../turns/lease.js"

type FactRow = {
  id: string; userId: string; key: string; category: string; value: string; normalizedValue: string; source: string
  evidence: unknown; status: string; allowedUses: string[]; consentAt: Date | null; updatedAt: Date; expiresAt: Date | null
}
type WebPrisma = {
  $connect(): Promise<void>; $disconnect(): Promise<void>
  user: { create(args: { data: { id: string; email: string } }): Promise<unknown>; delete(args: { where: { id: string } }): Promise<unknown> }
  personaFact: {
    create(args: { data: Record<string, unknown> }): Promise<FactRow>
    findUniqueOrThrow(args: { where: { id: string } }): Promise<FactRow>
    findMany(args: unknown): Promise<FactRow[]>
  }
}
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))
const PrismaClient = (webRequire("@prisma/client") as {
  PrismaClient: new (options: { datasources: { db: { url: string } } }) => WebPrisma
}).PrismaClient
const DATABASE_NAME = "applymate_agent_brain_ci"
function disposableUrl(): string | null {
  if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") return null
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (process.env.CI === "true" && process.env.DATABASE_URL !== value) {
    throw new Error("Objective-planning capacity CI must require the exact disposable PostgreSQL URL")
  }
  if (!value) {
    throw new Error("Objective-planning capacity tests require disposable PostgreSQL")
  }
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres" || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Objective-planning capacity tests require the dedicated loopback disposable URL")
  }
  return value
}

const databaseUrl = disposableUrl(), describePg = databaseUrl ? describe : describe.skip
let prisma: WebPrisma | undefined
let pool: Pool | undefined
const owners = new Set<string>(), sessions = new Set<string>()
type Fixture = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string; lease: TurnLease }>
async function createOwner(): Promise<string> {
  const id = `objective-capacity-user-${randomUUID()}`
  owners.add(id)
  await prisma!.user.create({ data: { id, email: `${id}@example.invalid` } })
  return id
}
async function createSession(userId: string): Promise<string> {
  const id = `objective-capacity-session-${randomUUID()}`
  sessions.add(id)
  await pool!.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")
    VALUES ($1,$2,'Capacity projection proof','running','test',0,CURRENT_TIMESTAMP)`, [id, userId])
  return id
}
async function createTurn(userId: string, sessionId: string): Promise<Fixture> {
  const turnId = `objective-capacity-turn-${randomUUID()}`, rootTaskId = `objective-capacity-root-${randomUUID()}`
  const stepId = `objective-capacity-step-${randomUUID()}`, ownerId = `objective-capacity-owner-${randomUUID()}`
  const now = new Date(), expiresAt = new Date(now.getTime() + 300_000)
  await pool!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
    VALUES ($1,$2,$3,'in_progress','user',$4::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,$6,$7,$8,1,$8)`,
  [turnId, sessionId, userId, JSON.stringify({ goal: "Capacity projection proof" }), rootTaskId, ownerId, expiresAt, now])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType","status","goal",
    "constraints","successCriteria","allowedActions","context","expectedOutputSchema","attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,$4,0,'orchestrator','root','running','Capacity projection proof','[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,1,2,$5,$6,$7)`,
  [rootTaskId, sessionId, turnId, `/${rootTaskId}`, ownerId, expiresAt, now])
  await pool!.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot")
    VALUES ($1,$2,$3,$4,1,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`, [stepId, sessionId, turnId, rootTaskId])
  const lease: TurnLease = { turnId, sessionId, userId, ownerId, leaseVersion: 1, leaseStartedAt: now, leaseExpiresAt: expiresAt }
  return { userId, sessionId, turnId, rootTaskId, stepId, lease }
}
async function seedFact(userId: string, index: number, allowedUses: string[], options: { value?: string; label?: string } = {}): Promise<FactRow> {
  const value = options.value ?? `value-${String(index).padStart(2, "0")}`, key = `objective_capacity_${String(index).padStart(2, "0")}`
  return prisma!.personaFact.create({ data: { id: `objective-capacity-fact-${randomUUID()}`, userId, key, category: "preferences",
    value, normalizedValue: value.trim().toLowerCase(), source: "manual", evidence: { label: options.label ?? `Label ${index}` }, status: "confirmed",
    allowedUses, consentAt: new Date(), updatedAt: new Date() } })
}
function consentInput(row: FactRow) {
  return { factId: row.id, key: row.key, expectedValue: row.value, expectedNormalizedValue: row.normalizedValue,
    expectedUpdatedAt: row.updatedAt.toISOString(), enabled: true }
}

describePg("objective-planning capacity and Worker snapshot on disposable PostgreSQL", () => {
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } })
    pool = new Pool({ connectionString: databaseUrl!, max: 6 })
    await prisma.$connect()
    await pool.query("SELECT 1")
  })
  afterEach(async () => {
    for (const sessionId of sessions) await pool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, [sessionId]).catch(() => undefined)
    for (const userId of owners) await prisma!.user.delete({ where: { id: userId } }).catch(() => undefined)
    owners.clear(); sessions.clear()
  })
  afterAll(async () => { await prisma?.$disconnect(); await pool?.end() })

  it("captures the exact accepted count-boundary writes and leaves an over-limit grant untouched", async () => {
    const userId = await createOwner()
    // Keep this count-boundary proof below the independent UTF-8 byte limit.
    const granted = await Promise.all(Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT - 1 }, (_, index) =>
      seedFact(userId, index, ["form_fill", "objective_planning"], { label: "L" })))
    const expired = await seedFact(userId, OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT - 1, ["form_fill", "objective_planning"])
    await pool!.query(`UPDATE "persona_facts" SET "expires_at"=clock_timestamp()-INTERVAL '1 minute' WHERE "id"=$1`, [expired.id])
    const expiry = await pool!.query<{ expired: boolean }>(`SELECT "expires_at"<clock_timestamp() AS expired FROM "persona_facts" WHERE "id"=$1`, [expired.id])
    expect(expiry.rows).toEqual([{ expired: true }])
    const acceptedCandidate = await seedFact(userId, OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT, ["form_fill"])
    const rejectedCandidate = await seedFact(userId, OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1, ["form_fill"])
    const accepted = await setObjectivePlanningPersonaFactConsent(userId, consentInput(acceptedCandidate), prisma!)
    expect(accepted).toMatchObject({ kind: "updated", fact: { id: acceptedCandidate.id, key: acceptedCandidate.key,
      label: "Label 32", category: "preferences", source: "manual", value: "value-32", normalizedValue: "value-32",
      allowedUses: ["form_fill", "objective_planning"] } })
    const rejected = await setObjectivePlanningPersonaFactConsent(userId, consentInput(rejectedCandidate), prisma!)
    expect(rejected).toEqual({ kind: "capacity_exceeded" })
    const unchanged = await prisma!.personaFact.findUniqueOrThrow({ where: { id: rejectedCandidate.id } })
    expect(unchanged.allowedUses).toEqual(["form_fill"])
    expect(unchanged.updatedAt).toEqual(rejectedCandidate.updatedAt)

    const selected = await prisma!.personaFact.findMany({ where: { userId, status: "confirmed", revokedAt: null,
      allowedUses: { has: "objective_planning" }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      orderBy: [{ key: "asc" }, { normalizedValue: "asc" }, { id: "asc" }],
      select: { id: true, key: true, category: true, value: true, normalizedValue: true, source: true, evidence: true, updatedAt: true } })
    const expected = projectObjectivePlanningPersonaFacts(selected)
    expect(expected.kind).toBe("accepted")
    if (expected.kind !== "accepted") throw new Error("The writer must keep the Worker projection within its count limit")
    expect(expected.payload.projection.facts.map(fact => fact.factId)).toEqual([...granted, acceptedCandidate]
      .sort((left, right) => left.key.localeCompare(right.key)).map(fact => fact.id))
    expect(expected.payload.projection.facts.some(fact => fact.factId === expired.id)).toBe(false)

    const sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const snapshot = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, { scope: { userId }, lease: fixture.lease,
      rootTaskId: fixture.rootTaskId, rootAttemptCount: 1, stepId: fixture.stepId })
    expect(snapshot).toEqual({ kind: "accepted", projection: expected.payload.projection })
    expect(snapshot.kind === "accepted" ? snapshot.projection.facts : []).toHaveLength(OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT)
    const events = await pool!.query<{ type: string; idempotencyKey: string; payload: Record<string, unknown> }>(
      `SELECT "type","idempotencyKey","payload" FROM "agent_events" WHERE "sessionId"=$1 ORDER BY "sequence"`, [sessionId])
    expect(events.rows).toHaveLength(1)
    expect(events.rows[0]).toMatchObject({ type: "agent.plan.objective_planning_persona_snapshot",
      idempotencyKey: `objective-planning-persona-snapshot:${sessionId}:v1` })
    expect(await pool!.query(`SELECT 1 FROM "agent_outbox" WHERE "aggregateId"=$1 AND "topic"='agent.events'`, [sessionId]))
      .toMatchObject({ rowCount: 1 })
  })

  it("rejects an exact UTF-8 byte overflow and still yields a bounded real Worker snapshot", async () => {
    const userId = await createOwner()
    const retained = await seedFact(userId, 0, ["objective_planning"], { value: "Dublin", label: "é".repeat(3_000) })
    const candidate = await seedFact(userId, 1, ["form_fill"], { value: "Engineer", label: "界".repeat(1_200) })
    const row = (fact: FactRow) => ({ id: fact.id, key: fact.key, category: fact.category, value: fact.value,
      normalizedValue: fact.normalizedValue, source: fact.source, evidence: fact.evidence, updatedAt: fact.updatedAt })
    expect(projectObjectivePlanningPersonaFacts([row(retained)]).kind).toBe("accepted")
    expect(projectObjectivePlanningPersonaFacts([row(retained), row(candidate)])).toMatchObject({
      kind: "overflow", payload: { reason: "byte_limit" },
    })
    const rejected = await setObjectivePlanningPersonaFactConsent(userId, consentInput(candidate), prisma!)
    expect(rejected).toEqual({ kind: "capacity_exceeded" })
    const unchanged = await prisma!.personaFact.findUniqueOrThrow({ where: { id: candidate.id } })
    expect(unchanged.allowedUses).toEqual(["form_fill"])
    expect(unchanged.updatedAt).toEqual(candidate.updatedAt)

    const sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const snapshot = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, { scope: { userId }, lease: fixture.lease,
      rootTaskId: fixture.rootTaskId, rootAttemptCount: 1, stepId: fixture.stepId })
    const expected = projectObjectivePlanningPersonaFacts([row(retained)])
    expect(expected.kind).toBe("accepted")
    if (expected.kind !== "accepted") throw new Error("The retained single fact must remain below the Worker byte limit")
    expect(snapshot).toEqual({ kind: "accepted", projection: expected.payload.projection })
  })

  it("keeps same-value fact updates inside the exact count boundary and rejects a byte-growing update atomically", async () => {
    const userId = await createOwner()
    const rows = await Promise.all(Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT }, (_, index) =>
      seedFact(userId, index, ["objective_planning"], { label: "L" })))
    const target = rows[0]!
    const sameValueField = { key: target.key, category: "location", label: "Preferred work region", value: target.value,
      confidence: 1, source: "resume", updatedAt: target.updatedAt.toISOString() }

    await expect(confirmPersonaFacts(userId, [sameValueField], prisma!)).resolves.toBeDefined()
    const updated = await prisma!.personaFact.findUniqueOrThrow({ where: { id: target.id } })
    expect(updated).toMatchObject({ id: target.id, key: target.key, category: "location", value: target.value,
      normalizedValue: target.normalizedValue, source: "resume", allowedUses: ["objective_planning"],
      evidence: { label: "Preferred work region" } })
    expect(updated.updatedAt.getTime()).toBeGreaterThan(target.updatedAt.getTime())

    const sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const projectCurrentFacts = async () => {
      const selected = await prisma!.personaFact.findMany({ where: { userId, status: "confirmed", revokedAt: null,
        allowedUses: { has: "objective_planning" }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        orderBy: [{ key: "asc" }, { normalizedValue: "asc" }, { id: "asc" }],
        select: { id: true, key: true, category: true, value: true, normalizedValue: true, source: true, evidence: true, updatedAt: true } })
      return projectObjectivePlanningPersonaFacts(selected)
    }
    const expected = await projectCurrentFacts()
    expect(expected.kind).toBe("accepted")
    if (expected.kind !== "accepted") throw new Error("The same-value update must keep the count-boundary projection valid")
    expect(expected.payload.projection.facts.map(fact => fact.factId)).toEqual(rows
      .sort((left, right) => left.key.localeCompare(right.key)).map(fact => fact.id))
    const captured = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, { scope: { userId }, lease: fixture.lease,
      rootTaskId: fixture.rootTaskId, rootAttemptCount: 1, stepId: fixture.stepId })
    expect(captured).toEqual({ kind: "accepted", projection: expected.payload.projection })

    const beforeRejectedUpdate = await prisma!.personaFact.findUniqueOrThrow({ where: { id: target.id } })
    const oversizedField = { ...sameValueField, label: "界".repeat(3_000) }
    const prospective = projectObjectivePlanningPersonaFacts(expected.payload.projection.facts.map(fact => fact.factId === target.id
      ? { id: fact.factId, key: fact.key, category: oversizedField.category, value: target.value,
        normalizedValue: target.normalizedValue, source: oversizedField.source, evidence: { label: oversizedField.label },
        updatedAt: beforeRejectedUpdate.updatedAt }
      : { id: fact.factId, key: fact.key, category: fact.category, value: fact.value, normalizedValue: fact.normalizedValue,
        source: fact.source, evidence: { label: fact.label }, updatedAt: new Date(fact.updatedAt) }))
    expect(prospective).toMatchObject({ kind: "overflow", payload: { reason: "byte_limit" } })
    await expect(confirmPersonaFacts(userId, [oversizedField], prisma!))
      .rejects.toMatchObject({ code: "objective_planning_capacity_exceeded", status: 409 })
    expect(await prisma!.personaFact.findUniqueOrThrow({ where: { id: target.id } })).toEqual(beforeRejectedUpdate)
    expect(await projectCurrentFacts()).toEqual(expected)
    expect(await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, { scope: { userId }, lease: fixture.lease,
      rootTaskId: fixture.rootTaskId, rootAttemptCount: 1, stepId: fixture.stepId })).toEqual(captured)
  })
})

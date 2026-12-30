import { createHash, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { Pool, type PoolClient } from "pg"

// This Web alias is intentionally supplied by the Worker Vitest configuration for the cross-workspace PG proof.
// @ts-expect-error The Worker TypeScript project does not compile Web path aliases; Vitest resolves this test-only import.
import { setObjectivePlanningPersonaFactConsent } from "@/lib/persona-facts"
import {
  OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT,
  loadOrCreateObjectivePlanningPersonaSnapshot, type ObjectivePlanningPersonaSnapshotResult,
} from "./objective-planning-persona-memory-pg.js"
import { OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT } from "./objective-planning-persona-memory.js"
import type { TurnLease } from "../turns/lease.js"

type PersonaFactRow = {
  id: string; userId: string; key: string; category: string; value: string; normalizedValue: string; source: string
  sourceRef?: string | null; evidence: unknown; status: string; allowedUses: string[]; consentAt: Date | null; updatedAt: Date; expiresAt: Date | null
}
type WebPrismaClient = {
  $connect(): Promise<void>; $disconnect(): Promise<void>
  user: { create(args: { data: { id: string; email: string } }): Promise<unknown> }
  personaFact: {
    create(args: { data: Omit<PersonaFactRow, "consentAt" | "expiresAt"> & { userId: string; consentAt: Date; expiresAt?: Date } }): Promise<PersonaFactRow>
    findUniqueOrThrow(args: { where: { id: string } }): Promise<PersonaFactRow>
  }
}
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))
const PrismaClient = (webRequire("@prisma/client") as {
  PrismaClient: new (options: { datasources: { db: { url: string } } }) => WebPrismaClient
}).PrismaClient

const DATABASE_NAME = "applymate_agent_brain_ci"
const WAIT_TIMEOUT_MS = 8_000
const ORIGIN_V2_WRITE_FLAG = "ENABLE_OBJECTIVE_PLANNING_PERSONA_ORIGIN_V2"
function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Objective-planning persona tests need the disposable PostgreSQL CI service")
    return null
  }
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres" || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Objective-planning persona tests require the dedicated loopback disposable URL")
  }
  return value
}

const databaseUrl = disposableUrl()
const describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID()
const prismaApplication = `objective-planning-web-${suffix}`
const workerApplication = `objective-planning-worker-${suffix}`
let prisma: WebPrismaClient | undefined
let pool: Pool | undefined
const owners = new Set<string>()
const sessions = new Set<string>()
type Fixture = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string; lease: TurnLease }>
function workerInput(fixture: Fixture) {
  return { scope: { userId: fixture.userId }, lease: fixture.lease, rootTaskId: fixture.rootTaskId,
    rootAttemptCount: 1, stepId: fixture.stepId }
}
async function createOwner(): Promise<string> {
  const id = `objective-planning-user-${randomUUID()}`
  owners.add(id)
  await prisma!.user.create({ data: { id, email: `${id}@example.invalid` } })
  return id
}
async function createSession(userId: string): Promise<string> {
  const sessionId = `objective-planning-session-${randomUUID()}`
  sessions.add(sessionId)
  await pool!.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")
    VALUES ($1,$2,'Objective planning memory test','running','test',0,CURRENT_TIMESTAMP)`, [sessionId, userId])
  return sessionId
}
async function createTurn(userId: string, sessionId: string, now = new Date()): Promise<Fixture> {
  const turnId = `objective-planning-turn-${randomUUID()}`, rootTaskId = `objective-planning-root-${randomUUID()}`
  const stepId = `objective-planning-step-${randomUUID()}`, ownerId = `objective-planning-owner-${randomUUID()}`
  const expiresAt = new Date(now.getTime() + 5 * 60_000)
  await pool!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
    VALUES ($1,$2,$3,'in_progress','user',$4::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$5,$6,$7,$8,1,$8)`,
  [turnId, sessionId, userId, JSON.stringify({ goal: "Objective planning memory test" }), rootTaskId, ownerId, expiresAt, now])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType","status","goal",
    "constraints","successCriteria","allowedActions","context","expectedOutputSchema","attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,$4,0,'orchestrator','root','running','Objective planning memory test','[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,1,2,$5,$6,$7)`,
  [rootTaskId, sessionId, turnId, `/${rootTaskId}`, ownerId, expiresAt, now])
  await pool!.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot")
    VALUES ($1,$2,$3,$4,1,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`, [stepId, sessionId, turnId, rootTaskId])
  return { userId, sessionId, turnId, rootTaskId, stepId,
    lease: { turnId, sessionId, userId, ownerId, leaseVersion: 1, leaseStartedAt: now, leaseExpiresAt: expiresAt } }
}
async function advanceTurn(current: Fixture): Promise<Fixture> {
  await pool!.query(`UPDATE "agent_steps" SET "status"='completed' WHERE "id"=$1`, [current.stepId])
  await pool!.query(`UPDATE "sub_agent_tasks" SET "status"='completed',"completedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [current.rootTaskId])
  await pool!.query(`UPDATE "agent_turns" SET "status"='completed',"completedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [current.turnId])
  return createTurn(current.userId, current.sessionId)
}
async function seedFact(userId: string, key: string, value: string, allowedUses = ["form_fill"], id = `objective-planning-fact-${randomUUID()}`): Promise<PersonaFactRow> {
  return prisma!.personaFact.create({ data: { id, userId, key, category: "preferences",
    value, normalizedValue: value.trim().toLowerCase(), source: "manual", evidence: { label: key }, status: "confirmed", allowedUses,
    consentAt: new Date(), updatedAt: new Date() } })
}
function consentInput(row: Pick<PersonaFactRow, "id" | "key" | "value" | "normalizedValue" | "updatedAt">, enabled: boolean) {
  return { factId: row.id, key: row.key, expectedValue: row.value, expectedNormalizedValue: row.normalizedValue,
    expectedUpdatedAt: row.updatedAt.toISOString(), enabled }
}
async function beginLockBlocker(userId: string): Promise<PoolClient> {
  const client = await pool!.connect()
  await client.query("BEGIN")
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('applymate:persona-facts:' || $1::text, 0))", [userId])
  return client
}
async function waitForAdvisoryWait(applicationName: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  while (Date.now() < deadline) {
    const waiting = await pool!.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM pg_stat_activity
      WHERE application_name=$1 AND wait_event_type='Lock' AND wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock%'`, [applicationName])
    if (Number(waiting.rows[0]?.count) > 0) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${applicationName} to queue on the persona-facts advisory lock`)
}
async function eventRows(sessionId: string) {
  return (await pool!.query<{ id: string; type: string; payload: Record<string, unknown>; idempotencyKey: string; turnId: string }>(
    `SELECT "id","type","payload","idempotencyKey","turnId" FROM "agent_events" WHERE "sessionId"=$1 AND "type"=ANY($2::text[]) ORDER BY "sequence"`,
    [sessionId, [OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT]],
  )).rows
}
async function outboxRows(sessionId: string) {
  return (await pool!.query<{ idempotencyKey: string; payload: Record<string, unknown> }>(
    `SELECT "idempotencyKey","payload" FROM "agent_outbox" WHERE "aggregateId"=$1 AND "topic"='agent.events' ORDER BY "idempotencyKey"`, [sessionId],
  )).rows
}

describePg("objective-planning Persona Worker/Web PostgreSQL serialization", () => {
  beforeEach(() => vi.stubEnv(ORIGIN_V2_WRITE_FLAG, undefined))
  beforeAll(async () => {
    const webUrl = new URL(databaseUrl!)
    webUrl.searchParams.set("application_name", prismaApplication)
    prisma = new PrismaClient({ datasources: { db: { url: webUrl.toString() } } })
    pool = new Pool({ connectionString: databaseUrl!, application_name: workerApplication, max: 8 })
    await prisma.$connect()
    await pool.query("SELECT 1")
  })
  afterEach(async () => {
    for (const sessionId of sessions) await pool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, [sessionId]).catch(() => undefined)
    for (const userId of owners) await pool!.query(`DELETE FROM "User" WHERE "id"=$1`, [userId]).catch(() => undefined)
    owners.clear(); sessions.clear()
    vi.unstubAllEnvs()
  })
  afterAll(async () => { await prisma?.$disconnect(); await pool?.end() })

  it("captures only explicitly granted objective_planning facts and replays one immutable Session snapshot", async () => {
    const userId = await createOwner(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const granted = await seedFact(userId, "target_location", "Dublin")
    await setObjectivePlanningPersonaFactConsent(userId, consentInput(granted, true), prisma!)
    await seedFact(userId, "discovery_only", "Not for objective planning", ["form_fill", "discovery"])
    const first = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(fixture))
    expect(first).toMatchObject({ kind: "accepted", projection: { purpose: "objective_planning", facts: [{ factId: granted.id, value: "Dublin" }] } })
    if (first.kind !== "accepted") throw new Error("Expected objective-planning snapshot")
    expect(JSON.stringify(first)).not.toContain("Not for objective planning")
    const events = await eventRows(sessionId)
    expect(events.map(row => row.type)).toEqual([OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
    expect(events[0]?.idempotencyKey).toBe(`objective-planning-persona-snapshot:${sessionId}:v1`)
    expect(JSON.stringify(events[0]?.payload)).not.toContain("allowedUses")
    expect(await outboxRows(sessionId)).toHaveLength(1)
    const later = await advanceTurn(fixture)
    const currentFact = await prisma!.personaFact.findUniqueOrThrow({ where: { id: granted.id } })
    await setObjectivePlanningPersonaFactConsent(userId, consentInput(currentFact, false), prisma!)
    expect(await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(later))).toEqual(first)
    expect((await eventRows(sessionId)).map(row => row.turnId)).toEqual([fixture.turnId])
    expect(await outboxRows(sessionId)).toHaveLength(1)
  })

  it("writes a gated v2 origin snapshot and replays it after the writer gate is disabled", async () => {
    const userId = await createOwner(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const sourceId = randomUUID(), requestId = randomUUID()
    const instruction = await prisma!.personaFact.create({ data: { id: `objective-planning-instruction-${randomUUID()}`,
      userId, key: `objective_planning_instruction:pg-${randomUUID()}`, category: "planning_instruction", value: "Prefer concise plans",
      normalizedValue: "prefer concise plans", source: "manual", sourceRef: `objective-planning-source:agent_input:${sourceId}`,
      evidence: { schemaVersion: "applymate.objective-planning-instruction.v2", label: "Objective planning instruction",
        sourceKind: "agent_input", sourceId, sourceSessionId: sessionId, sourceTurnId: fixture.turnId,
        delivery: "steer", acceptedSequence: "19", requestId }, status: "confirmed", allowedUses: ["objective_planning"],
      consentAt: new Date(), updatedAt: new Date() } })
    vi.stubEnv(ORIGIN_V2_WRITE_FLAG, "1")
    const first = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(fixture))
    expect(first).toMatchObject({ kind: "accepted", projection: {
      purpose: "objective_planning", facts: [{ factId: instruction.id, value: "Prefer concise plans" }],
    } })
    if (first.kind !== "accepted") throw new Error("Expected objective-planning snapshot")
    expect(JSON.stringify(first)).not.toContain(sourceId)
    const events = await eventRows(sessionId)
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({ schemaVersion: "applymate.objective-planning-persona-snapshot.v2",
      instructionOrigins: { schemaVersion: "applymate.objective-planning-persona-origins.v1", instructionCount: 1,
        entries: [{ factId: instruction.id, selector: { sourceKind: "agent_input", sourceId }, sourceSessionId: sessionId,
          sourceTurnId: fixture.turnId, delivery: "steer", acceptedSequence: "19" }] } })
    expect(JSON.stringify(events[0]?.payload.instructionOrigins)).not.toContain(requestId)
    expect(JSON.stringify(events[0]?.payload.projection)).not.toContain(sourceId)
    expect(events[0]?.idempotencyKey).toBe(`objective-planning-persona-snapshot:${sessionId}:v1`)
    expect(await outboxRows(sessionId)).toHaveLength(1)

    vi.stubEnv(ORIGIN_V2_WRITE_FLAG, undefined)
    const later = await advanceTurn(fixture)
    expect(await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(later))).toEqual(first)
    expect((await eventRows(sessionId)).map(row => row.turnId)).toEqual([fixture.turnId])
    expect(await outboxRows(sessionId)).toHaveLength(1)
  })

  it("persists an empty snapshot before later opt-in so an existing Session cannot gain memory", async () => {
    const userId = await createOwner(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const fact = await seedFact(userId, "future_location", "Cork")
    const empty = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(fixture))
    expect(empty).toEqual({ kind: "accepted", projection: {
      schemaVersion: "applymate.objective-planning-persona-projection.v1", purpose: "objective_planning", facts: [],
    } })
    expect((await eventRows(sessionId)).map(row => row.type)).toEqual([OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
    await setObjectivePlanningPersonaFactConsent(userId, consentInput(fact, true), prisma!)
    const later = await advanceTurn(fixture)
    expect(await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(later))).toEqual(empty)
    expect((await eventRows(sessionId)).map(row => row.type)).toEqual([OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
    expect(JSON.stringify((await eventRows(sessionId))[0]?.payload)).not.toContain("Cork")
    expect(await outboxRows(sessionId)).toHaveLength(1)
  })

  it("revokes prior consent before an existing Session captures its first snapshot", async () => {
    const userId = await createOwner(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const fact = await seedFact(userId, "revoked_before_capture", "Dublin")
    const granted = await setObjectivePlanningPersonaFactConsent(userId, consentInput(fact, true), prisma!)
    if (granted.kind !== "updated") throw new Error("Expected objective-planning opt-in")
    expect(granted.fact.allowedUses).toContain("objective_planning")
    expect(await eventRows(sessionId)).toEqual([])

    const grantedRow = await prisma!.personaFact.findUniqueOrThrow({ where: { id: fact.id } })
    const revoked = await setObjectivePlanningPersonaFactConsent(userId, consentInput(grantedRow, false), prisma!)
    if (revoked.kind !== "updated") throw new Error("Expected objective-planning revocation")
    expect(revoked.fact.allowedUses).not.toContain("objective_planning")

    const firstCapture = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(fixture))
    expect(firstCapture).toEqual({ kind: "accepted", projection: {
      schemaVersion: "applymate.objective-planning-persona-projection.v1", purpose: "objective_planning", facts: [],
    } })
    const events = await eventRows(sessionId)
    expect(events.map(row => row.type)).toEqual([OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
    expect(events[0]?.turnId).toBe(fixture.turnId)
    expect(events[0]?.payload).toMatchObject({ factCount: 0, projection: { facts: [] } })
    expect(JSON.stringify(events[0]?.payload)).not.toContain("Dublin")
    expect(await outboxRows(sessionId)).toHaveLength(1)
  })

  it("serializes the Worker snapshot against the real Web purpose-consent lock", async () => {
    const userId = await createOwner(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const fact = await seedFact(userId, "target_location", "Galway", ["form_fill", "objective_planning"])
    const blocker = await beginLockBlocker(userId)
    let read: Promise<ObjectivePlanningPersonaSnapshotResult> | undefined, revoke: Promise<unknown> | undefined
    try {
      read = loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(fixture))
      await waitForAdvisoryWait(workerApplication)
      revoke = setObjectivePlanningPersonaFactConsent(userId, consentInput(fact, false), prisma!)
      await waitForAdvisoryWait(prismaApplication)
      await blocker.query("COMMIT")
      const [snapshot] = await Promise.all([read, revoke]) as [ObjectivePlanningPersonaSnapshotResult, unknown]
      expect(snapshot).toMatchObject({ kind: "accepted", projection: { facts: [{ factId: fact.id, value: "Galway" }] } })
      expect((await eventRows(sessionId)).map(row => row.type)).toEqual([OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
      expect(await outboxRows(sessionId)).toHaveLength(1)
      const later = await advanceTurn(fixture)
      expect(await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(later))).toEqual(snapshot)
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined)
      await Promise.all([read, revoke].filter((value): value is Promise<unknown> => !!value).map(value => value.catch(() => undefined)))
      blocker.release()
    }
  })

  it("emits value-free per-Turn overflow and captures a later bounded Session snapshot", async () => {
    const userId = await createOwner(), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const factIdPrefix = randomUUID().replaceAll("-", "").slice(0, 16)
    const facts = await Promise.all(Array.from({ length: 33 }, (_, index) => seedFact(userId,
      `f${String(index).padStart(2, "0")}`, "PRIVATE_OBJECTIVE_FACT_", ["form_fill", "objective_planning"],
      `opf-${factIdPrefix}-${String(index).padStart(2, "0")}`)))
    const overflow = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(fixture))
    expect(overflow).toMatchObject({ kind: "overflow", reason: "fact_limit", observedFactCount: 33, canonicalUtf8Bytes: null })
    const firstEvent = (await eventRows(sessionId))[0]!
    expect(firstEvent.type).toBe(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT)
    expect(firstEvent.idempotencyKey).toBe(`objective-planning-persona-overflow:${sessionId}:${fixture.turnId}:v1`)
    expect(JSON.stringify(firstEvent.payload)).not.toContain("PRIVATE_OBJECTIVE_FACT_")
    expect(await outboxRows(sessionId)).toHaveLength(1)
    const revoke = await setObjectivePlanningPersonaFactConsent(userId, consentInput(facts[0]!, false), prisma!)
    if (revoke.kind !== "updated") throw new Error("Expected objective-planning fact revocation")
    expect(revoke.fact.allowedUses).not.toContain("objective_planning")
    expect(await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(fixture))).toEqual(overflow)
    const later = await advanceTurn(fixture)
    const accepted = await loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(later))
    expect(accepted).toMatchObject({ kind: "accepted", projection: { facts: expect.any(Array) } })
    if (accepted.kind !== "accepted") throw new Error("Expected bounded objective-planning snapshot")
    expect(accepted.projection.facts).toHaveLength(32)
    expect(accepted.projection.facts.some(entry => entry.factId === facts[0]!.id)).toBe(false)
    const events = await eventRows(sessionId)
    expect(events.map(row => row.type)).toEqual([OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
    expect(events[1]?.payload).toMatchObject({ factCount: 32, projection: { facts: expect.any(Array) } })
    const canonicalUtf8Bytes = events[1]?.payload.canonicalUtf8Bytes
    expect(typeof canonicalUtf8Bytes).toBe("number")
    if (typeof canonicalUtf8Bytes !== "number") throw new Error("Expected bounded canonical snapshot bytes")
    expect(canonicalUtf8Bytes).toBeLessThanOrEqual(OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT)
    expect(await outboxRows(sessionId)).toHaveLength(2)
  })

  it("rejects scope/owner mismatch before reading Persona facts", async () => {
    const userId = await createOwner(), foreignUserId = await createOwner(), sessionId = await createSession(userId)
    const fixture = await createTurn(userId, sessionId)
    const input = workerInput(fixture)
    await expect(loadOrCreateObjectivePlanningPersonaSnapshot(pool!, { ...input, scope: { userId: foreignUserId } }))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(await eventRows(sessionId)).toEqual([])
    expect(await outboxRows(sessionId)).toHaveLength(0)
    await expect(loadOrCreateObjectivePlanningPersonaSnapshot(pool!, {
      ...input, scope: { userId: foreignUserId }, lease: { ...fixture.lease, userId: foreignUserId },
    })).rejects.toMatchObject({ name: "TurnLeaseError", code: "lease_lost" })
    expect(await eventRows(sessionId)).toEqual([])
    expect(await outboxRows(sessionId)).toHaveLength(0)
  })
})

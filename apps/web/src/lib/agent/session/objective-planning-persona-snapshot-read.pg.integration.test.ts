import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import { PrismaClient } from "@prisma/client"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { setObjectivePlanningPersonaFactConsent } from "@/lib/persona-facts"
import { OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT } from "@jobcopilot/shared"
import { readObjectivePlanningPersonaSnapshot } from "./objective-planning-persona-snapshot-read"

declare global {
  interface ImportMeta { glob(pattern: string): Record<string, () => Promise<unknown>> }
}

const routeMocks = vi.hoisted(() => {
  const state = { database: undefined as unknown }
  const requireAuth = vi.fn()
  const databaseProxy = new Proxy({}, { get: (_target, property) => {
    if (!state.database) return undefined
    const value = Reflect.get(state.database as object, property)
    return typeof value === "function" ? value.bind(state.database) : value
  } })
  return { state, requireAuth, databaseProxy }
})
vi.mock("@/lib/api-helpers", () => ({
  requireAuth: routeMocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
}))
vi.mock("@/lib/db", () => ({ db: routeMocks.databaseProxy }))

const DATABASE_NAME = "applymate_agent_brain_ci"
function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Persona snapshot read tests require disposable PostgreSQL")
    return null
  }
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || process.env.DATABASE_URL !== value
    || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Persona snapshot read tests require the exact loopback disposable URL")
  }
  return value
}

const databaseUrl = disposableUrl()
const describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID()
const prisma = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined)
const workerWriterPattern = "../../../../../worker/dist/runtime/context/objective-planning-persona-memory-pg.js"
const workerWriterModules = import.meta.glob("../../../../../worker/dist/runtime/context/objective-planning-persona-memory-pg.js")
const workerWriterBuilt = existsSync(fileURLToPath(new URL(workerWriterPattern, import.meta.url)))
type PgPoolLike = { query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<{ rows: Row[] }>; end(): Promise<void> }
function createWorkerPool(url: string): PgPoolLike {
  const workerRequire = createRequire(new URL("../../../../../worker/package.json", import.meta.url))
  const Pool = (workerRequire("pg") as { Pool: new (options: { connectionString: string }) => PgPoolLike }).Pool
  return new Pool({ connectionString: url })
}
const pool = databaseUrl ? createWorkerPool(databaseUrl) : undefined
const owners = new Set<string>(), sessions = new Set<string>()
type Fixture = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string
  lease: Readonly<{ turnId: string; sessionId: string; userId: string; ownerId: string; leaseVersion: number; leaseStartedAt: Date; leaseExpiresAt: Date }>
}>

async function createOwner(label: string): Promise<string> {
  const userId = `persona-read-${label}-${suffix}-${randomUUID()}`
  owners.add(userId)
  await prisma.user.create({ data: { id: userId, email: `${userId}@example.invalid` } })
  return userId
}
async function createSession(userId: string): Promise<string> {
  const sessionId = `persona-read-session-${randomUUID()}`
  sessions.add(sessionId)
  await pool!.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")
    VALUES ($1,$2,'Objective planning reader integration','running','user',0,CURRENT_TIMESTAMP)`, [sessionId, userId])
  return sessionId
}
async function createTurn(userId: string, sessionId: string): Promise<Fixture> {
  const now = new Date(), turnId = `persona-read-turn-${randomUUID()}`, rootTaskId = `persona-read-root-${randomUUID()}`
  const stepId = `persona-read-step-${randomUUID()}`, ownerId = `persona-read-owner-${randomUUID()}`
  const expiresAt = new Date(now.getTime() + 5 * 60_000)
  await pool!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
    "toolPolicySnapshot","budgetSnapshot","executionMode","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
    VALUES ($1,$2,$3,'in_progress','user',$4::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'canonical_task_graph',$5,$6,$7,$8,1,$8)`,
  [turnId, sessionId, userId, JSON.stringify({ goal: "Objective planning reader integration" }), rootTaskId, ownerId, expiresAt, now])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType","status","goal",
    "constraints","successCriteria","allowedActions","context","expectedOutputSchema","attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","updatedAt")
    VALUES ($1,$2,$3,$1,NULL,$4,0,'orchestrator','root','running','Objective planning reader integration','[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,1,2,$5,$6,$7)`,
  [rootTaskId, sessionId, turnId, `/${rootTaskId}`, ownerId, expiresAt, now])
  await pool!.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot")
    VALUES ($1,$2,$3,$4,1,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`, [stepId, sessionId, turnId, rootTaskId])
  return { userId, sessionId, turnId, rootTaskId, stepId,
    lease: { turnId, sessionId, userId, ownerId, leaseVersion: 1, leaseStartedAt: now, leaseExpiresAt: expiresAt } }
}
async function seedFact(userId: string, key: string, value: string, allowedUses = ["form_fill"]) {
  return prisma.personaFact.create({ data: { id: `persona-read-fact-${randomUUID()}`, userId, key, category: "preferences",
    value, normalizedValue: value.trim().toLowerCase(), source: "manual", evidence: { label: key }, status: "confirmed",
    allowedUses, consentAt: new Date(), updatedAt: new Date() } })
}
async function consent(userId: string, row: Awaited<ReturnType<typeof seedFact>>, enabled: boolean) {
  return setObjectivePlanningPersonaFactConsent(userId, { factId: row.id, key: row.key, expectedValue: row.value,
    expectedNormalizedValue: row.normalizedValue, expectedUpdatedAt: row.updatedAt.toISOString(), enabled }, prisma)
}
function workerInput(fixture: Fixture) {
  return { scope: { userId: fixture.userId }, lease: fixture.lease, rootTaskId: fixture.rootTaskId,
    rootAttemptCount: 1, stepId: fixture.stepId }
}
async function writeWorkerSnapshot(fixture: Fixture): Promise<unknown> {
  const load = workerWriterModules[workerWriterPattern]
  if (!load) throw new Error("Compiled Worker snapshot writer is unavailable")
  const workerModule = await load() as { loadOrCreateObjectivePlanningPersonaSnapshot(pool: unknown, input: unknown): Promise<unknown> }
  return workerModule.loadOrCreateObjectivePlanningPersonaSnapshot(pool!, workerInput(fixture))
}
async function eventCount(sessionId: string, type?: string): Promise<number> {
  const rows = await pool!.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM "agent_events" WHERE "sessionId"=$1 AND ($2::text IS NULL OR "type"=$2)`,
    [sessionId, type ?? null])
  return Number(rows.rows[0]?.count ?? 0)
}
async function outboxCount(sessionId: string): Promise<number> {
  const rows = await pool!.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM "agent_outbox" WHERE "aggregateId"=$1
    AND "idempotencyKey" LIKE 'agent-event:agent-objective-planning-persona-%'`, [sessionId])
  return Number(rows.rows[0]?.count ?? 0)
}
async function routeGet(userId: string, sessionId: string): Promise<Response> {
  routeMocks.requireAuth.mockResolvedValue({ userId })
  const { GET } = await import("../../../app/api/agent/sessions/[id]/persona-memory/route")
  return GET(new Request(`http://localhost/api/agent/sessions/${sessionId}/persona-memory`) as never,
    { params: Promise.resolve({ id: sessionId }) })
}

describe("Web-to-Worker snapshot writer build handoff", () => {
  it.skipIf(!workerWriterBuilt)("loads the compiled Worker writer through the Web Vitest module graph", async () => {
    const load = workerWriterModules[workerWriterPattern]
    expect(load).toBeTypeOf("function")
    const workerExports = await load!() as { loadOrCreateObjectivePlanningPersonaSnapshot?: unknown }
    expect(workerExports.loadOrCreateObjectivePlanningPersonaSnapshot).toBeTypeOf("function")
  }, 30_000)
})

describePg("Objective-planning snapshot Web reader on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await prisma.$connect()
    await pool!.query("SELECT 1")
    routeMocks.state.database = prisma
  })
  afterEach(async () => {
    for (const sessionId of sessions) await pool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, [sessionId]).catch(() => undefined)
    for (const userId of owners) await pool!.query(`DELETE FROM "User" WHERE "id"=$1`, [userId]).catch(() => undefined)
    owners.clear(); sessions.clear(); routeMocks.requireAuth.mockReset()
  })
  afterAll(async () => { await prisma.$disconnect(); await pool?.end() })

  it("reads only the owner snapshot, preserves it after consent changes, replays idempotently, and serves private no-store", async () => {
    const userId = await createOwner("owner"), foreignUserId = await createOwner("foreign")
    const sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const fact = await seedFact(userId, "target_location", "Dublin")
    expect((await consent(userId, fact, true)).kind).toBe("updated")
    await seedFact(userId, "discovery_only", "Not selected for objective planning", ["form_fill", "discovery"])

    const written = await writeWorkerSnapshot(fixture)
    expect(written).toMatchObject({ kind: "accepted", projection: { facts: [{ factId: fact.id, value: "Dublin" }] } })
    const first = await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })
    expect(first).toMatchObject({ kind: "captured", facts: [{ key: "target_location", value: "Dublin" }] })
    expect(JSON.stringify(first)).not.toContain(fact.id)
    expect(JSON.stringify(first)).not.toContain("Not selected for objective planning")
    await expect(readObjectivePlanningPersonaSnapshot(prisma, { userId: foreignUserId, sessionId })).resolves.toEqual({ kind: "not_found" })
    await expect(readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId: `missing-${randomUUID()}` })).resolves.toEqual({ kind: "not_found" })

    const response = await routeGet(userId, sessionId)
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(response.json()).resolves.toEqual({ snapshot: first })
    const foreignResponse = await routeGet(foreignUserId, sessionId)
    expect(foreignResponse.status).toBe(404)
    expect(foreignResponse.headers.get("Cache-Control")).toBe("private, no-store")

    const currentFact = await prisma.personaFact.findUniqueOrThrow({ where: { id: fact.id } })
    expect((await consent(userId, currentFact, false)).kind).toBe("updated")
    expect(await writeWorkerSnapshot(fixture)).toEqual(written)
    expect(await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })).toEqual(first)
    expect(await eventCount(sessionId, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT)).toBe(1)
    expect(await outboxCount(sessionId)).toBe(1)
  })

  it("keeps an empty captured snapshot after later opt-in", async () => {
    const userId = await createOwner("empty"), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const fact = await seedFact(userId, "future_location", "Cork")
    const empty = await writeWorkerSnapshot(fixture)
    expect(empty).toMatchObject({ kind: "accepted", projection: { facts: [] } })
    expect(await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })).toMatchObject({ kind: "captured", facts: [] })
    const currentFact = await prisma.personaFact.findUniqueOrThrow({ where: { id: fact.id } })
    expect((await consent(userId, currentFact, true)).kind).toBe("updated")
    expect(await writeWorkerSnapshot(fixture)).toEqual(empty)
    expect(await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })).toMatchObject({ kind: "captured", facts: [] })
    expect(await eventCount(sessionId, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT)).toBe(1)
    expect(await outboxCount(sessionId)).toBe(1)
  })

  it("reads value-free overflow and preserves it when live consent later changes", async () => {
    const userId = await createOwner("overflow"), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const facts = await Promise.all(Array.from({ length: 33 }, (_, index) => seedFact(userId,
      `objective_fact_${String(index).padStart(2, "0")}`, `PRIVATE_OBJECTIVE_FACT_${index}`, ["form_fill", "objective_planning"])))
    const overflow = await writeWorkerSnapshot(fixture)
    expect(overflow).toMatchObject({ kind: "overflow", reason: "fact_limit", observedFactCount: 33 })
    const view = await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })
    expect(view).toEqual({ kind: "overflow", reason: "fact_limit", observedFactCount: 33 })
    expect(JSON.stringify(view)).not.toContain("PRIVATE_OBJECTIVE_FACT_")
    expect(await writeWorkerSnapshot(fixture)).toEqual(overflow)
    const currentFact = await prisma.personaFact.findUniqueOrThrow({ where: { id: facts[0]!.id } })
    expect((await consent(userId, currentFact, false)).kind).toBe("updated")
    expect(await writeWorkerSnapshot(fixture)).toEqual(overflow)
    expect(await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })).toEqual(view)
    expect(await eventCount(sessionId, OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT)).toBe(1)
    expect(await outboxCount(sessionId)).toBe(1)
  })

  it("fails closed when the durable snapshot digest is damaged", async () => {
    const userId = await createOwner("damaged"), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const fact = await seedFact(userId, "target_country", "Ireland", ["form_fill", "objective_planning"])
    await writeWorkerSnapshot(fixture)
    await pool!.query(`UPDATE "agent_events" SET "payload"=jsonb_set("payload",'{digest}',to_jsonb($2::text))
      WHERE "sessionId"=$1 AND "type"=$3`, [sessionId, "0".repeat(64), OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
    await expect(readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })).resolves.toEqual({ kind: "unavailable" })
    const response = await routeGet(userId, sessionId)
    expect(response.status).toBe(503)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    const body = await response.text()
    expect(body).not.toContain(fact.id)
    expect(body).not.toContain("Ireland")
  })
})

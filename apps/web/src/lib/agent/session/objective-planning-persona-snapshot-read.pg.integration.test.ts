import { createHash, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import { PrismaClient } from "@prisma/client"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { setObjectivePlanningPersonaFactConsent } from "@/lib/persona-facts"
import {
  OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, canonicalJson,
  parseObjectivePlanningPersonaOverflowPayload, parseObjectivePlanningPersonaSnapshotPayload,
} from "@jobcopilot/shared"
import { readObjectivePlanningPersonaSnapshot } from "./objective-planning-persona-snapshot-read"

declare global {
  interface ImportMeta { glob(pattern: string): Record<string, () => Promise<unknown>> }
}

const routeMocks = vi.hoisted(() => {
  const state = { userId: "", database: undefined as unknown, requireAuth: vi.fn() }
  const databaseProxy = new Proxy({}, { get: (_target, property) => {
    if (!state.database) return undefined
    const value = Reflect.get(state.database as object, property)
    return typeof value === "function" ? value.bind(state.database) : value
  } })
  return { state, requireAuth: state.requireAuth, databaseProxy }
})
vi.mock("@/lib/api-helpers", () => ({
  requireAuth: routeMocks.state.requireAuth,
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
  const sessionId = randomUUID()
  sessions.add(sessionId)
  await pool!.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")
    VALUES ($1,$2,'Objective planning reader integration','running','user',0,CURRENT_TIMESTAMP)`, [sessionId, userId])
  return sessionId
}
async function createTurn(userId: string, sessionId: string): Promise<Fixture> {
  const now = new Date(), turnId = randomUUID(), rootTaskId = `persona-read-root-${randomUUID()}`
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
type RouteDiagnosticCase = "owner" | "foreign" | "damaged"
async function routeGet(userId: string, sessionId: string, caseName: RouteDiagnosticCase): Promise<Response> {
  routeMocks.state.userId = userId
  routeMocks.state.requireAuth.mockResolvedValue({ userId })
  const { GET } = await import("../../../app/api/agent/sessions/[id]/persona-memory/route")
  const report = (routeReturned: boolean) => console.error("[persona-memory-route-proxy-diagnostic]", JSON.stringify({ case: caseName, routeReturned,
    sharedDatabaseAssigned: routeMocks.state.database !== undefined && routeMocks.state.database !== null,
    proxyTransactionIsFunction: typeof Reflect.get(routeMocks.databaseProxy, "$transaction") === "function", prismaTransactionIsFunction: typeof prisma.$transaction === "function" }))
  try {
    const response = await GET(new Request(`http://localhost/api/agent/sessions/${sessionId}/persona-memory`) as never,
      { params: Promise.resolve({ id: sessionId }) })
    if (typeof Reflect.get(routeMocks.databaseProxy, "$transaction") !== "function") report(true)
    return response
  } catch (error) { report(false); throw error }
}

type ReaderDiagnosticStage = "session_owner" | "event_history_bound" | "candidate_envelope" | "candidate_key" | "candidate_payload" | "candidate_history_collision" | "turn_owner" | "root_owner" | "outbox_cardinality" | "outbox_identity" | "history_collision" | "snapshot_wins" | "overflow_missing" | "overflow_result" | "none" | "diagnostic_query"
async function reportOverflowReaderDiagnostic(fixture: Fixture): Promise<void> {
  try {
    const sp = `objective-planning-persona-snapshot:${fixture.sessionId}:`, op = `objective-planning-persona-overflow:${fixture.sessionId}:`
    const [ss, es] = await Promise.all([
      pool!.query<Record<string, unknown>>(`SELECT "id","userId" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 LIMIT 513`, [fixture.sessionId, fixture.userId]),
      pool!.query<Record<string, unknown>>(`SELECT "id","sessionId","turnId","taskId","itemId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload","createdAt" FROM "agent_events" WHERE "sessionId"=$1 AND ("type" IN ($2,$3) OR "idempotencyKey" LIKE $4 OR "idempotencyKey" LIKE $5) ORDER BY "sequence" ASC LIMIT 513`, [fixture.sessionId, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, `${sp}%`, `${op}%`]),
    ])
    const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128 && v.trim() === v
    const rows = es.rows.map(e => {
      const key = typeof e.idempotencyKey === "string" ? e.idempotencyKey : "", seq = typeof e.sequence === "bigint" ? e.sequence : typeof e.sequence === "string" && /^\d+$/.test(e.sequence) ? BigInt(e.sequence) : BigInt(0)
      const kind = e.type === OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT ? "snapshot" : e.type === OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT ? "overflow" : null
      const eventIdValid = id(e.id), turnIdValid = id(e.turnId), taskIdValid = id(e.taskId), itemNull = e.itemId === null
      const actorValid = e.actor === "orchestrator", correlationValid = e.correlationId === e.taskId, causationNull = e.causationId === null, sequencePositive = seq > BigInt(0)
      const envelope = e.sessionId === fixture.sessionId && eventIdValid && turnIdValid && taskIdValid && itemNull && actorValid && correlationValid && causationNull && sequencePositive && id(key)
      const expected = kind === "snapshot" ? `${sp}v1` : kind === "overflow" && id(e.turnId) ? `${op}${e.turnId}:v1` : ""
      const keyExpected = id(key) && key === expected, keyDerivedId = eventIdValid && id(key) && e.id === `agent-objective-planning-persona-${createHash("sha256").update(key).digest("hex")}`
      const keyOk = keyExpected && keyDerivedId
      let payload = e.payload
      if (typeof payload === "string") { try { payload = JSON.parse(payload) as unknown } catch { payload = undefined } }
      const parsed = kind === "snapshot" ? parseObjectivePlanningPersonaSnapshotPayload(payload) !== null : kind === "overflow" && parseObjectivePlanningPersonaOverflowPayload(payload) !== null
      return { e, key, seq, kind, payload, envelope, keyOk, parsed, eventIdValid, turnIdValid, taskIdValid, itemNull, actorValid, correlationValid, causationNull, sequencePositive, keyExpected, keyDerivedId }
    })
    const c = rows.filter(r => r.envelope && r.keyOk && r.parsed && r.kind && r.seq > BigInt(0)), sn = c.filter(r => r.kind === "snapshot"), ov = c.filter(r => r.kind === "overflow")
    const duplicateOverflowTurn = new Set(ov.map(r => r.e.turnId)).size !== ov.length, tids = c.map(r => r.e.turnId as string), roots = c.map(r => r.e.taskId as string)
    const [ts, rs, os] = await Promise.all([
      pool!.query<Record<string, unknown>>(`SELECT t."id",t."sessionId",t."userId",t."source",t."executionMode",t."rootTaskId" FROM "agent_turns" t WHERE t."sessionId"=$1 AND t."userId"=$2 AND EXISTS (SELECT 1 FROM unnest($3::text[],$4::text[]) c("tid","rid") WHERE t."id"=c."tid" AND t."rootTaskId"=c."rid") LIMIT 513`, [fixture.sessionId, fixture.userId, tids, roots]),
      pool!.query<Record<string, unknown>>(`SELECT r."id",r."sessionId",r."turnId",r."rootTaskId",r."parentTaskId",r."role",r."taskType" FROM "sub_agent_tasks" r WHERE r."sessionId"=$1 AND EXISTS (SELECT 1 FROM unnest($2::text[],$3::text[],$4::text[]) c("rid","tid","rtid") WHERE r."id"=c."rid" AND r."turnId"=c."tid" AND r."rootTaskId"=c."rtid" AND r."parentTaskId" IS NULL AND r."role"='orchestrator' AND r."taskType"='root') LIMIT 513`, [fixture.sessionId, roots, tids, roots]),
      pool!.query<Record<string, unknown>>(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox" WHERE "aggregateId"=$1 AND ("idempotencyKey" LIKE $2 OR "id" LIKE $3) LIMIT 513`, [fixture.sessionId, "agent-event:agent-objective-planning-persona-%", "agent-outbox-agent-objective-planning-persona-%"]),
    ])
    const turnOk = c.length === ts.rows.length && c.every(({ e }) => ts.rows.some(r => r.id === e.turnId && r.sessionId === fixture.sessionId && r.userId === fixture.userId && r.rootTaskId === e.taskId && r.source === "user" && r.executionMode === "canonical_task_graph"))
    const rootOk = c.length === rs.rows.length && c.every(({ e }) => rs.rows.some(r => r.id === e.taskId && r.sessionId === fixture.sessionId && r.turnId === e.turnId && r.rootTaskId === e.taskId && r.parentTaskId === null && r.role === "orchestrator" && r.taskType === "root"))
    const byKey = new Map<string, Record<string, unknown>>(os.rows.flatMap(r => typeof r.idempotencyKey === "string" ? [[r.idempotencyKey, r] as [string, Record<string, unknown>]] : []))
    const outboxOk = os.rows.length <= 512 && os.rows.length === c.length && byKey.size === os.rows.length && c.every(({ e, key, payload, seq }) => {
      const eventId = e.id as string, k = `agent-event:${eventId}`, outbox = byKey.get(k), expected = { eventId, sessionId: fixture.sessionId, turnId: e.turnId, taskId: e.taskId, itemId: null, sequence: seq.toString(), type: e.type, actor: "orchestrator", correlationId: e.taskId, causationId: null, idempotencyKey: key, payload }
      try { return !!outbox && outbox.id === `agent-outbox-${eventId}` && outbox.topic === "agent.events" && outbox.aggregateId === fixture.sessionId && outbox.idempotencyKey === k && canonicalJson(outbox.payload) === canonicalJson(expected) } catch { return false }
    })
    const collision = new Set(ov.map(r => r.e.turnId)).size !== ov.length || sn.length > 1 || sn.some(s => ov.some(o => o.e.turnId === s.e.turnId || o.seq >= s.seq))
    const latest = parseObjectivePlanningPersonaOverflowPayload(ov.at(-1)?.payload), outcomeOk = latest?.reason === "fact_limit" && latest.observedFactCount === 33
    const failedStage: ReaderDiagnosticStage = ss.rows.length !== 1 ? "session_owner" : es.rows.length > 512 ? "event_history_bound" : rows.some(r => !r.envelope) ? "candidate_envelope" : rows.some(r => !r.keyOk) ? "candidate_key" : rows.some(r => !r.parsed) ? "candidate_payload" : duplicateOverflowTurn ? "candidate_history_collision" : !turnOk ? "turn_owner" : !rootOk ? "root_owner" : os.rows.length > 512 || os.rows.length !== c.length ? "outbox_cardinality" : !outboxOk ? "outbox_identity" : collision ? "history_collision" : sn.length === 1 ? "snapshot_wins" : ov.length === 0 ? "overflow_missing" : !outcomeOk ? "overflow_result" : "none"
    console.error("[persona-memory-overflow-reader-diagnostic]", JSON.stringify({ failedStage, eventRowCount: es.rows.length, turnCount: ts.rows.length, rootCount: rs.rows.length, outboxCount: os.rows.length, sessionOwnerMatches: ss.rows.length === 1,
      candidateEnvelopeValid: rows.every(r => r.envelope), eventIdValid: rows.every(r => r.eventIdValid), turnIdValid: rows.every(r => r.turnIdValid), taskIdValid: rows.every(r => r.taskIdValid), itemNull: rows.every(r => r.itemNull), actor: rows.every(r => r.actorValid), correlation: rows.every(r => r.correlationValid), causationNull: rows.every(r => r.causationNull), sequencePositive: rows.every(r => r.sequencePositive), keyExpected: rows.every(r => r.keyExpected), keyDerivedId: rows.every(r => r.keyDerivedId), sharedPayloadParserValid: rows.every(r => r.parsed), outcomeOk, turnOwnerMatches: turnOk, rootOwnerMatches: rootOk, outboxIdentityMatches: outboxOk, historyCollision: collision }))
  } catch {
    console.error("[persona-memory-overflow-reader-diagnostic]", JSON.stringify({ failedStage: "diagnostic_query" }))
  }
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
    owners.clear(); sessions.clear(); routeMocks.state.requireAuth.mockReset()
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

    const response = await routeGet(userId, sessionId, "owner")
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(response.json()).resolves.toEqual({ snapshot: first })
    const foreignResponse = await routeGet(foreignUserId, sessionId, "foreign")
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
    try {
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
    } catch (error) {
      await reportOverflowReaderDiagnostic(fixture)
      throw error
    }
  })

  it("fails closed when the durable snapshot digest is damaged", async () => {
    const userId = await createOwner("damaged"), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const fact = await seedFact(userId, "target_country", "Ireland", ["form_fill", "objective_planning"])
    await writeWorkerSnapshot(fixture)
    await pool!.query(`UPDATE "agent_events" SET "payload"=jsonb_set("payload",'{digest}',to_jsonb($2::text))
      WHERE "sessionId"=$1 AND "type"=$3`, [sessionId, "0".repeat(64), OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
    await expect(readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })).resolves.toEqual({ kind: "unavailable" })
    const response = await routeGet(userId, sessionId, "damaged")
    expect(response.status).toBe(503)
    expect(response.headers.get("Cache-Control")).toBe("private, no-store")
    const body = await response.text()
    expect(body).not.toContain(fact.id)
    expect(body).not.toContain("Ireland")
  })
})

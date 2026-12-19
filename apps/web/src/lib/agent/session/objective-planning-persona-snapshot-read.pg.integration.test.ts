import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import { PrismaClient } from "@prisma/client"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { setObjectivePlanningPersonaFactConsent } from "@/lib/persona-facts"
import { commandEventKey } from "@/lib/agent/control-plane/commands/transaction"
import { TaskMessageService } from "@/lib/agent/control-plane/commands/task-message-service"
import { OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, redactSensitiveText } from "@jobcopilot/shared"
import { editObjectivePlanningInstruction, revokeObjectivePlanningInstruction, saveObjectivePlanningInstruction } from "./objective-planning-instruction"
import { readObjectivePlanningPersonaSnapshot } from "./objective-planning-persona-snapshot-read"

declare global {
  interface ImportMeta { glob(pattern: string): Record<string, () => Promise<unknown>> }
}

const routeMocks = vi.hoisted(() => {
  const state = { userId: "", database: undefined as unknown, requireAuth: vi.fn() }
  const databaseProxy = new Proxy({}, { get: (_target, property) => state.database
    ? Reflect.get(state.database as object, property) : undefined })
  return { ...state, databaseProxy }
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
async function seedPlanningInputSource(fixture: Fixture, text: string) {
  const inputId = randomUUID(), itemId = `persona-read-input-item-${randomUUID()}`, clientMessageId = randomUUID()
  const content = [{ type: "text", text }], disposition = "steered"
  await prisma.agentInput.create({ data: { id: inputId, sessionId: fixture.sessionId, targetTurnId: fixture.turnId,
    userId: fixture.userId, clientMessageId, delivery: "steer", status: "accepted", content: content as never, acceptedSequence: BigInt(1) } })
  await prisma.agentItem.create({ data: { id: itemId, sessionId: fixture.sessionId, turnId: fixture.turnId, type: "user_message",
    status: "completed", phase: "commentary", revision: 0, content: { clientMessageId, source: "user", disposition, parts: content } as never } })
  await prisma.agentEvent.create({ data: { id: randomUUID(), sessionId: fixture.sessionId, turnId: fixture.turnId, itemId, taskId: null,
    sequence: BigInt(1), type: "input.accepted", actor: "user", correlationId: fixture.turnId, causationId: null,
    idempotencyKey: commandEventKey(clientMessageId), payload: { clientMessageId: redactSensitiveText(clientMessageId), delivery: "steer",
      disposition, inputId: redactSensitiveText(inputId), source: "user" } } })
  await pool!.query(`UPDATE "agent_sessions" SET "eventSequence"=1 WHERE "id"=$1`, [fixture.sessionId])
  return { inputId, clientMessageId, itemId, text }
}
async function seedPlanningMailboxSource(fixture: Fixture) {
  const taskId = `persona-read-child-${randomUUID()}`, now = new Date()
  await prisma.subAgentTask.create({ data: { id: taskId, sessionId: fixture.sessionId, turnId: fixture.turnId,
    rootTaskId: fixture.rootTaskId, parentTaskId: fixture.rootTaskId, path: `/${fixture.rootTaskId}/${taskId}`, depth: 1,
    role: "researcher", taskType: "research", status: "running", goal: "Review a plan detail", constraints: [],
    successCriteria: [], allowedActions: [], context: {}, expectedOutputSchema: {}, attemptCount: 2, maxAttempts: 3,
    leaseOwner: `persona-read-owner-${randomUUID()}`, leaseExpiresAt: new Date(now.getTime() + 60_000) } })
  const accepted = await new TaskMessageService(prisma).send({ sessionId: fixture.sessionId, taskId, userId: fixture.userId,
    clientMessageId: `persona-read-mailbox-${randomUUID()}`, text: "Check the plan detail", expectedAttemptCount: 2 })
  return { taskId, messageId: accepted.messageId, acceptedSequence: accepted.sequence, text: "Check the plan detail" }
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
async function snapshotPayload(sessionId: string): Promise<Record<string, unknown> | null> {
  const rows = await pool!.query<{ payload: Record<string, unknown> }>(`SELECT "payload" FROM "agent_events"
    WHERE "sessionId"=$1 AND "type"=$2 ORDER BY "sequence" LIMIT 2`, [sessionId, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT])
  return rows.rows.length === 1 ? rows.rows[0]!.payload : null
}
async function outboxCount(sessionId: string): Promise<number> {
  const rows = await pool!.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM "agent_outbox" WHERE "aggregateId"=$1
    AND "idempotencyKey" LIKE 'agent-event:agent-objective-planning-persona-%'`, [sessionId])
  return Number(rows.rows[0]?.count ?? 0)
}
async function routeGet(userId: string, sessionId: string): Promise<Response> {
  routeMocks.userId = userId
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
    routeMocks.database = prisma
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

  it("captures exact AgentInput and mailbox origins privately, then reports a deleted source as unavailable", async () => {
    const userId = await createOwner("instruction-origin"), sessionId = await createSession(userId), fixture = await createTurn(userId, sessionId)
    const input = await seedPlanningInputSource(fixture, "Please keep the plan practical")
    const mailbox = await seedPlanningMailboxSource(fixture)
    const inputInstruction = await saveObjectivePlanningInstruction(prisma, { userId, sessionId }, {
      sourceKind: "agent_input", sourceId: input.inputId, text: "Keep the plan practical.", requestId: randomUUID(),
    })
    const mailboxInstruction = await saveObjectivePlanningInstruction(prisma, { userId, sessionId }, {
      sourceKind: "task_mailbox", sourceId: mailbox.messageId, text: "Check the plan detail.", requestId: randomUUID(),
    })
    const written = await writeWorkerSnapshot(fixture)
    expect(written).toMatchObject({ kind: "accepted", projection: { facts: expect.arrayContaining([
      expect.objectContaining({ factId: inputInstruction.id, value: "Keep the plan practical." }),
      expect.objectContaining({ factId: mailboxInstruction.id, value: "Check the plan detail." }),
    ]) } })
    const payload = await snapshotPayload(sessionId)
    expect(payload).toMatchObject({ schemaVersion: "applymate.objective-planning-persona-snapshot.v2", instructionOrigins: {
      entries: expect.arrayContaining([
        expect.objectContaining({ factId: inputInstruction.id, selector: { sourceKind: "agent_input", sourceId: input.inputId } }),
        expect.objectContaining({ factId: mailboxInstruction.id, selector: { sourceKind: "task_mailbox", sourceId: mailbox.messageId },
          sourceTaskId: mailbox.taskId, sourceAttempt: 2 }),
      ]),
    } })
    expect(JSON.stringify(written)).not.toContain(input.inputId)
    expect(JSON.stringify(written)).not.toContain(mailbox.messageId)

    const first = await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })
    expect(first).toMatchObject({ kind: "captured", facts: [], instructions: [
      { text: "Keep the plan practical.", origin: { kind: "verified", sourceKind: "agent_input", sourceSession: "current",
        sourceText: input.text } },
      { text: "Check the plan detail.", origin: { kind: "verified", sourceKind: "task_mailbox", sourceSession: "current",
        sourceText: mailbox.text } },
    ] })
    expect(JSON.stringify(first)).not.toContain(input.inputId)
    expect(JSON.stringify(first)).not.toContain(mailbox.messageId)
    expect(JSON.stringify(first)).not.toContain(inputInstruction.id)
    expect(JSON.stringify(first)).not.toContain(mailboxInstruction.id)
    const response = await routeGet(userId, sessionId)
    expect(response.status).toBe(200)
    const body = await response.json() as { snapshot: unknown }
    expect(JSON.stringify(body)).not.toContain(input.inputId)
    expect(JSON.stringify(body)).not.toContain(mailbox.messageId)
    expect(JSON.stringify(body)).not.toContain(inputInstruction.id)

    const edited = await editObjectivePlanningInstruction(prisma, userId, { instructionId: inputInstruction.id,
      expectedVersion: inputInstruction.version, text: "Changed after this Session was captured" })
    await revokeObjectivePlanningInstruction(prisma, userId, { instructionId: edited.id, expectedVersion: edited.version })
    expect(await writeWorkerSnapshot(fixture)).toEqual(written)
    expect(await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })).toEqual(first)

    await prisma.agentInput.delete({ where: { id: input.inputId } })
    const afterSourceDeletion = await readObjectivePlanningPersonaSnapshot(prisma, { userId, sessionId })
    expect(afterSourceDeletion).toMatchObject({ kind: "captured", instructions: [
      { text: "Keep the plan practical.", origin: { kind: "unavailable" } },
      { text: "Check the plan detail.", origin: { kind: "verified", sourceText: mailbox.text } },
    ] })
    expect(JSON.stringify(afterSourceDeletion)).not.toContain(input.text)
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

import { createHash } from "node:crypto"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "@jobcopilot/shared"
import type pg from "pg"
import type { Queue } from "bullmq"
import { afterEach, describe, expect, it, vi } from "vitest"
import { publishRootTaskHistoryEligibleOwnerBuildIntent } from "./root-task-history-eligible-owner-build-relay.js"
import {
  acquireRootTaskHistoryChronologyLock, ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE,
  ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION,
} from "../runtime/context/root-task-history-chronology-witness.js"
import type { RootTaskHistoryEligibleOwnerBuildIntent } from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC as TOPIC,
  authorizeRootTaskHistoryEligibleOwnerBuildPublication as authorizePublication,
  persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent as persistV3,
  persistRootTaskHistoryEligibleOwnerBuildIntent as persist, readRootTaskHistoryEligibleOwnerBuildIntent as read,
  verifyLockedRootTaskHistoryEligibleOwnerBuildIntent as verifyLocked,
} from "./root-task-history-eligible-owner-build-intent.js"
import {
  bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob, bindRootTaskHistoryEligibleOwnerBuildJob,
  createRootTaskHistoryEligibleOwnerBuildJobProcessor,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2,
  type RootTaskHistoryEligibleOwnerBuildJobData,
} from "./root-task-history-eligible-owner-build-job.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "./root-task-history-eligible-owner-build-job-wire.js"
import { readRootTaskHistoryOwnerBuildStartAnchor } from "./root-task-history-owner-build-start-anchor.js"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "../runtime/context/root-task-history-origin.js"

const { runStep, makeQueue, makeWorker } = vi.hoisted(() => ({ runStep: vi.fn(), makeQueue: vi.fn(), makeWorker: vi.fn() }))
vi.mock("../runtime/context/root-task-history-eligible-owner-build-step.js", () => ({
  runRootTaskHistoryEligibleOwnerBuildStep: runStep,
}))
vi.mock("bullmq", async importOriginal => ({
  ...await importOriginal<typeof import("bullmq")>(), Queue: makeQueue, Worker: makeWorker,
}))
afterEach(() => {
  expect(runStep).not.toHaveBeenCalled()
  expect(makeQueue).not.toHaveBeenCalled()
  expect(makeWorker).not.toHaveBeenCalled()
})

const owner = { userId: "owner-a" }
const other = { userId: "owner-b" }
const anchor = "planning-session"
const second = "another-planning-session"
const advance = { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "9007199254740993" } as const
const bootstrap = { kind: "bootstrap", expectedConsentVersion: 4 } as const
const job = bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance)
const unavailable = { status: "unavailable" }
const persistenceFailure = { code: "persistence_conflict" }

type Row = Record<string, unknown>
type Session = { userId: string; status: string; source: string; mode: string; intent: unknown; nestedIntentOnly?: boolean; duplicateIntent?: boolean }
type Result = { command: string; rows: Row[]; rowCount: number }
const packet = (rows: Row[] = [], command = "SELECT"): Result => ({ command, rows, rowCount: rows.length })
const id = "agent-outbox-" + job.id
const anchorKey = (jobId: string, sessionId: string) =>
  TOPIC + ":" + createHash("sha256").update(JSON.stringify([jobId, sessionId])).digest("hex")

function openSession(changes: Partial<Session> = {}): Session {
  return { userId: owner.userId, status: "running", source: "user", mode: "canonical_task_graph",
    intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, ...changes }
}

function database(settings: { nestedIntentOnly?: boolean } = {}) {
  const nestedSession = openSession({ nestedIntentOnly: settings.nestedIntentOnly })
  const sessions = new Map([[anchor, nestedSession], [second, nestedSession]])
  const outbox = new Map<string, Row>(), events = new Map<string, Row>()
  const sourceFacts = new Map<string, { turnId: string; rootTaskId: string; eventId: string }>()
  const stages: string[] = []
  const state = {
    tenant: owner.userId as string | null, isolation: "read committed", consentVersion: 4, enabled: true,
    xid: ["17", "17"], alterResult: undefined as ((stage: string, result: Result) => Result) | undefined,
  }
  let snapshot: Map<string, Row> | undefined
  function matchingPlanning(id: string, ownerId: unknown, planningJson: unknown, explicitV3 = false) {
    const session = sessions.get(id)
    const topLevel = session?.nestedIntentOnly !== true && JSON.stringify(session?.intent) === planningJson
    const explicitShape = session?.duplicateIntent !== true && (topLevel || session?.nestedIntentOnly === true)
    return session && session.userId === ownerId && ownerId === state.tenant && !["aborted", "archived"].includes(session.status)
      && session.source === "user" && session.mode === "canonical_task_graph"
      && (explicitV3 ? explicitShape : topLevel)
        ? session : undefined
  }
  function finish(stage: string, result = packet()) {
    stages.push(stage)
    return state.alterResult?.(stage, result) ?? result
  }
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED") return finish("relay-begin", packet([], "BEGIN"))
    if (sql === "SELECT set_config($1, $2, true) AS owner") {
      expect(args).toEqual(["app.user_id", owner.userId])
      state.tenant = String(args[1])
      return finish("relay-tenant", packet([{ owner: state.tenant }]))
    }
    if (sql === "COMMIT" || sql === "ROLLBACK") return finish("relay-" + sql.toLowerCase(), packet([], sql))
    if (sql.includes('AS isolation')) {
      expect(sql).toContain("current_setting('app.user_id', true)")
      return finish("tenant", packet([{ userId: state.tenant, isolation: state.isolation }]))
    }
    if (sql.includes("pg_advisory_xact_lock")) {
      if (sql.includes("'applymate:agent-task-history-memory:'")) {
        expect(args).toEqual([owner.userId])
        return finish("consent-lock")
      }
      expect(args).toEqual([ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE, owner.userId])
      return finish("chronology-lock")
    }
    if (sql.includes("pg_current_xact_id()")) return finish("xid", packet([{ xid8: state.xid.shift() ?? "17" }]))
    if (sql.includes('FOR SHARE OF session,turn,root')) {
      if (sql.includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))) {
        expect(args).toEqual([expect.any(String), owner.userId, expect.any(String), expect.any(String),
          JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
      } else expect(args).toHaveLength(5)
      const [sessionId, userId, turnId, rootTaskId] = args
      const session = sessions.get(String(sessionId)), facts = sourceFacts.get(String(sessionId))
      const exact = session && facts && session.userId === userId && facts.turnId === turnId && facts.rootTaskId === rootTaskId
      return finish("anchor-source", packet(exact ? [{ sessionId, userId, sessionStatus: session.status,
        turnId, turnUserId: userId, turnSource: session.source, executionMode: session.mode, intent: session.intent,
        rootTaskId, rootSessionId: sessionId, rootTurnId: turnId, rootRootTaskId: rootTaskId,
        parentTaskId: null, role: "orchestrator", taskType: "root" }] : []))
    }
    if (sql.includes('FROM "User"')) {
      expect(sql).toContain('"id"=$1 AND "id"=NULLIF(current_setting')
      return finish("consent", packet(args[0] !== state.tenant ? [] : [{ id: state.tenant,
        agentTaskHistoryMemoryEnabled: state.enabled, agentTaskHistoryMemoryConsentVersion: state.consentVersion }]))
    }
    if (sql.includes('FROM "agent_sessions" AS session') || sql.includes('FROM "agent_outbox" AS intent')) {
      expect(sql).toContain('session."userId"=$2 AND session."userId"=NULLIF(current_setting')
      expect(sql).toContain('session."status" NOT IN (\'aborted\', \'archived\')')
      expect(sql).toContain('turn."sessionId"=session."id" AND turn."userId"=session."userId"')
      expect(args[2]).toBe(JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT))
      if (sql.includes('FROM "agent_sessions" AS session')) {
        expect(sql).toContain('session."id"=$1')
        expect(sql).toContain("FOR SHARE OF session")
        const explicitV3 = sql.includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$3", "$4"))
        if (explicitV3) expect(args).toEqual([anchor, owner.userId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
        else expect(sql).toContain('turn."input"->\'intent\'=$3::jsonb')
        return finish("session", packet(matchingPlanning(String(args[0]), args[1], args[2], explicitV3)
          ? [{ id: args[0], userId: args[1] }] : []))
      }
      expect(sql).toContain('session."id"=intent."aggregateId"')
      expect(sql).toContain('intent."id"=$1')
      expect(sql).toContain('intent."topic"=$4')
      expect(sql).toContain("current_setting('transaction_isolation')='read committed'")
      expect(sql).toContain(`intent."payload"->>'schemaVersion'=$6`)
      expect(sql).toContain(`intent."payload"->>'schemaVersion' IS DISTINCT FROM $6`)
      expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$3", "$7"))
      expect(args).toHaveLength(7)
      const locked = sql.includes("FOR SHARE OF session")
      if (locked) expect(sql).toContain('AND session."id"=$5 FOR SHARE OF session')
      else expect(sql).toContain("AND $5::text IS NULL")
      const row = outbox.get(String(args[0]))
      const payload = row?.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
        ? row.payload as Record<string, unknown> : null
      const explicitV3 = payload?.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
      return finish(locked ? "locked-read" : "read", packet(row?.topic === args[3] && state.isolation === "read committed"
        && (!locked || row?.aggregateId === args[4])
        && matchingPlanning(String(row?.aggregateId), args[1], args[2], explicitV3) ? [{ ...row, userId: args[1] }] : []))
    }
    if (sql.startsWith("SAVEPOINT")) {
      snapshot = new Map(outbox)
      return finish("save", packet([], "SAVEPOINT"))
    }
    if (sql.startsWith("INSERT")) {
      expect(sql).toContain('INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")')
      expect(sql).toContain('ON CONFLICT DO NOTHING RETURNING "id"')
      const [id, topic, aggregateId, idempotencyKey, serialized] = args
      const payload: unknown = JSON.parse(String(serialized))
      if (sessions.get(String(aggregateId))?.userId !== state.tenant) throw new Error("candidate RLS denied")
      if (outbox.has(String(id)) || [...outbox.values()].some(row => row.idempotencyKey === idempotencyKey)) {
        return finish("insert", packet([], "INSERT"))
      }
      outbox.set(String(id), { id, topic, aggregateId, idempotencyKey, payload, published: false })
      return finish("insert", packet([{ id }], "INSERT"))
    }
    if (sql.includes('UPDATE "agent_outbox" SET "publishedAt"')) {
      const [id, topic, aggregateId, key, serialized] = args
      const row = outbox.get(String(id)), payload = row?.payload
      if (row && row.topic === topic && row.aggregateId === aggregateId && row.idempotencyKey === key
        && JSON.stringify(payload) === serialized && row.published !== true) {
        row.published = true
        return finish("relay-ack", packet([{ id }], "UPDATE"))
      }
      return finish("relay-ack", packet([], "UPDATE"))
    }
    if (sql.includes('WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3 AND "idempotencyKey"=$4 FOR UPDATE')) {
      const row = outbox.get(String(args[0]))
      return finish("relay-outbox-lock", packet(row && row.topic === args[1] && row.aggregateId === args[2]
        && row.idempotencyKey === args[3] ? [{ ...row, published: row.published === true }] : []))
    }
    if (sql.startsWith("ROLLBACK TO SAVEPOINT")) {
      if (!snapshot) throw new Error("no savepoint")
      outbox.clear()
      for (const [key, row] of snapshot) outbox.set(key, row)
      return finish("rollback", packet([], "ROLLBACK"))
    }
    if (sql.startsWith("RELEASE SAVEPOINT")) {
      const result = finish("release", packet([], "RELEASE"))
      if (result.command === "RELEASE") snapshot = undefined
      return result
    }
    if (sql.includes('FROM "agent_events"')) {
      const event = [...events.values()].find(row => row.id === args[0] && row.sessionId === args[1]
        && row.turnId === args[2] && row.taskId === args[3]
        || row.idempotencyKey === args[0] || row.id === args[1] || row.idempotencyKey === args[1])
      return finish("event-read", packet(event ? [event] : []))
    }
    if (sql.includes('FROM "agent_outbox"')) {
      const row = [...outbox.values()].find(entry => entry.idempotencyKey === args[0] || entry.id === args[1])
      return finish("event-outbox-read", packet(row ? [row] : []))
    }
    throw new Error("unexpected query in isolated intent fixture")
  })
  const client = { query: query as unknown as pg.PoolClient["query"], release: vi.fn() }
  const seedStart = (sessionId: string, turnId: string, rootTaskId: string, eventId: string) => {
    const startKey = `turn:${turnId}:event:turn-started`, startPayload = { goal: "Plan", taskId: rootTaskId, rootTaskId }
    events.set(eventId, { id: eventId, sessionId, turnId, taskId: rootTaskId, sequence: "1", type: "turn.started",
      actor: "orchestrator", itemId: null, correlationId: turnId, causationId: null, idempotencyKey: startKey, payload: startPayload })
    outbox.set(`agent-outbox-${eventId}`, { id: `agent-outbox-${eventId}`, topic: "agent.events", aggregateId: sessionId,
      idempotencyKey: `agent-event:${eventId}`, payload: { eventId, sessionId, turnId, taskId: rootTaskId,
        itemId: null, sequence: "1", type: "turn.started", actor: "orchestrator", correlationId: turnId,
        causationId: null, idempotencyKey: startKey, payload: startPayload } })
    const witnessKey = `root-task-history-chronology-witness:turn_start:${eventId}:v1`
    const witnessId = `agent-root-task-history-chronology-${createHash("sha256").update(witnessKey).digest("hex")}`
    const witnessPayload = { schemaVersion: ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION,
      boundary: "turn_start", boundaryEventId: eventId, xid8: "17" }
    events.set(witnessId, { id: witnessId, sessionId, turnId, taskId: rootTaskId, sequence: "2",
      type: ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE, actor: "orchestrator", itemId: null,
      correlationId: rootTaskId, causationId: eventId, idempotencyKey: witnessKey, payload: witnessPayload })
    outbox.set(`agent-outbox-${witnessId}`, { id: `agent-outbox-${witnessId}`, topic: "agent.events", aggregateId: sessionId,
      idempotencyKey: `agent-event:${witnessId}`, payload: { eventId: witnessId, sessionId, turnId, taskId: rootTaskId,
        itemId: null, sequence: "2", type: ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE, actor: "orchestrator",
        correlationId: rootTaskId, causationId: eventId, idempotencyKey: witnessKey, payload: witnessPayload } })
    sourceFacts.set(sessionId, { turnId, rootTaskId, eventId })
    return { sessionId, turnId, rootTaskId, nativeStartEventId: eventId }
  }
  return { client, outbox, events, sourceFacts, sessions, stages, state, query, seedStart }
}

async function trustedStartAnchor(db: ReturnType<typeof database>, sessionId: string, turnId: string,
  rootTaskId: string, eventId: string, explicitObjectiveV3 = false) {
  const source = db.seedStart(sessionId, turnId, rootTaskId, eventId)
  const lock = await acquireRootTaskHistoryChronologyLock(db.client, owner.userId)
  const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(db.client, owner, source, lock,
    explicitObjectiveV3 ? "explicit-objective-v3" : undefined)
  if (!anchor) throw new Error("test_start_anchor_missing")
  return anchor
}

describe("private Session-anchored owner build intent", () => {
  it.each([advance, bootstrap])("persists one closed pending $kind request under the standard lock order", async intent => {
    const db = database()
    const exactJob = bindRootTaskHistoryEligibleOwnerBuildJob(owner, intent)
    await expect(persist(db.client, owner, anchor, intent)).resolves.toEqual({
      status: "exact", sessionId: anchor, jobId: exactJob.id, publication: "pending", replayed: false,
    })
    expect(db.stages).toEqual(["tenant", "chronology-lock", "xid", "xid", "consent-lock", "consent", "session",
      "save", "insert", "read", "release"])
    expect([...db.outbox.values()]).toEqual([{
      id: "agent-outbox-" + exactJob.id, topic: TOPIC, aggregateId: anchor, idempotencyKey: anchorKey(exactJob.id, anchor),
      payload: exactJob.data, published: false,
    }])
  })

  it("preserves the original Session anchor across same-job requests and exact replay", async () => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const original = db.outbox.get(id)!
    original.published = true
    await expect(persist(db.client, owner, second, advance)).resolves.toEqual({ status: "conflict" })
    await expect(persist(db.client, owner, anchor, advance)).resolves.toEqual({
      status: "exact", sessionId: anchor, jobId: job.id, publication: "published", replayed: true,
    })
    expect([...db.outbox.values()]).toEqual([original])
    await expect(read(db.client, owner, job.id)).resolves.toMatchObject({ status: "exact", sessionId: anchor })
    db.sessions.delete(anchor)
    await expect(persist(db.client, owner, second, advance)).resolves.toEqual({ status: "conflict" })
    expect([...db.outbox.values()]).toEqual([original])
  })

  it.each([
    { kind: "bootstrap", expectedConsentVersion: 4, expectedSourceGeneration: "1" },
    { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "01" },
    { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "9223372036854775808" },
    { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: 1 },
    { kind: "bootstrap", expectedConsentVersion: 4, userId: owner.userId },
  ])("rejects malformed or mixed intent %j before SQL", async intent => {
    const db = database()
    await expect(persist(db.client, owner, anchor, intent as RootTaskHistoryEligibleOwnerBuildIntent)).resolves.toEqual(unavailable)
    expect(db.query).not.toHaveBeenCalled()
  })

  it.each([{ tenant: null }, { tenant: other.userId }, { isolation: "repeatable read" }])(
    "requires the existing authenticated read-committed tenant transaction", async settings => {
      const db = database()
      Object.assign(db.state, settings)
      await expect(persist(db.client, owner, anchor, advance)).resolves.toEqual(unavailable)
      expect(db.stages).toEqual(["tenant"])
    },
  )

  it("rejects a client whose chronology lock and subsequent query are in different transactions", async () => {
    const db = database()
    db.state.xid = ["17", "18"]
    await expect(persist(db.client, owner, anchor, advance)).rejects.toMatchObject(persistenceFailure)
    expect(db.stages).toEqual(["tenant", "chronology-lock", "xid", "xid"])
  })

  it.each([{ enabled: false }, { consentVersion: 5 }])("rechecks the exact consent epoch after its lock", async settings => {
    const db = database()
    Object.assign(db.state, settings)
    await expect(persist(db.client, owner, anchor, advance)).resolves.toEqual(unavailable)
    expect(db.stages.at(-1)).toBe("consent")
    expect(db.outbox.size).toBe(0)
  })

  it.each([
    null, { userId: other.userId }, { status: "aborted" }, { status: "archived" }, { source: "agent" },
    { mode: "legacy" }, { intent: { kind: "selected_job_batch_preparation", version: 1 } },
  ])("requires the actual owned open canonical planning Session", async drift => {
    const db = database()
    if (drift) db.sessions.set(anchor, openSession(drift))
    else db.sessions.delete(anchor)
    await expect(persist(db.client, owner, anchor, advance)).resolves.toEqual(unavailable)
    expect(db.stages.at(-1)).toBe("session")
    expect(db.outbox.size).toBe(0)
  })


  it.each([false, true])("rebinds the persisted row on an independent client while published is %s", async published => {
    const writer = database(), db = database()
    await persist(writer.client, owner, anchor, advance)
    db.outbox.set(id, { ...structuredClone(writer.outbox.get(id)!), published })

    const result = await read(db.client, owner, job.id)
    expect(result).toMatchObject({ status: "exact", sessionId: anchor, publication: published ? "published" : "pending" })
    if (result.status !== "exact") throw new Error("expected an exact binding")
    expect(result.binding).toEqual(job)
    const pool = { connect: vi.fn() }
    expect(createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, result.binding)).toBeTypeOf("function")
    expect(pool.connect).not.toHaveBeenCalled()
    expect(db.stages).toEqual(["read"])
    expect(db.query.mock.lastCall?.[1]).toEqual([id, owner.userId,
      JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), TOPIC, null,
      ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
  })

  it("rebinds the distinct explicit bootstrap without inferring a generation", async () => {
    const db = database()
    const exactJob = bindRootTaskHistoryEligibleOwnerBuildJob(owner, bootstrap)
    await persist(db.client, owner, anchor, bootstrap)
    await expect(read(db.client, owner, exactJob.id)).resolves.toMatchObject({ status: "exact", binding: exactJob })
    await expect(read(db.client, owner, job.id)).resolves.toEqual(unavailable)
  })

  it("keeps v1 compatible and gives a fresh Session its own v2 anchor after the original exits", async () => {
    const db = database()
    await expect(persist(db.client, owner, anchor, advance)).resolves.toMatchObject({ status: "exact", jobId: job.id })
    const sourceA = await trustedStartAnchor(db, anchor, "turn-a", "root-a", "start-a")
    const storedA = await persist(db.client, owner, anchor, advance, sourceA)
    expect(storedA.status).toBe("exact")
    if (storedA.status !== "exact") throw new Error("test_v2_a_missing")
    expect(storedA.jobId).not.toBe(job.id)
    db.outbox.get(id)!.published = true
    db.outbox.get("agent-outbox-" + storedA.jobId)!.published = true
    const a = await read(db.client, owner, storedA.jobId)
    expect(a).toMatchObject({ status: "exact", sessionId: anchor, publication: "published",
      binding: { data: { schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2 } } })
    if (a.status !== "exact") throw new Error("test_v2_a_readback_missing")

    db.sessions.set(anchor, openSession({ status: "aborted" }))
    const freshSession = "fresh-planning-session"
    db.sessions.set(freshSession, openSession())
    const sourceB = await trustedStartAnchor(db, freshSession, "turn-b", "root-b", "start-b")
    const storedB = await persist(db.client, owner, freshSession, advance, sourceB)
    expect(storedB.status).toBe("exact")
    if (storedB.status !== "exact") throw new Error("test_v2_b_missing")
    expect(storedB.jobId).not.toBe(storedA.jobId)
    const b = await read(db.client, owner, storedB.jobId)
    expect(b).toMatchObject({ status: "exact", sessionId: freshSession,
      binding: { data: { schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2, sourceSessionId: freshSession } } })
    if (b.status !== "exact") throw new Error("test_v2_b_readback_missing")
    expect(Object.hasOwn(b.binding.data, "sourceAnchor")).toBe(false)
    const pool = { connect: vi.fn() }
    expect(() => createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, b.binding))
      .toThrow("root_task_history_owner_build_v2_anchor_required")
    expect(createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, b.binding, async () => true)).toBeTypeOf("function")
    await expect(verifyLocked(db.client, owner, b)).resolves.toBe(true)
    await expect(verifyLocked(db.client, owner, a)).resolves.toBe(false)
    await expect(verifyLocked(db.client, owner, { sessionId: freshSession, binding: a.binding })).resolves.toBe(false)
    expect(db.outbox.get(id)?.payload).toEqual(job.data)
    expect(db.outbox.get("agent-outbox-" + storedA.jobId)?.aggregateId).toBe(anchor)
    expect(db.outbox.get("agent-outbox-" + storedB.jobId)?.aggregateId).toBe(freshSession)

    db.sourceFacts.delete(freshSession)
    await expect(verifyLocked(db.client, owner, b)).resolves.toBe(false)
  })

  it.each([advance, bootstrap])("persists and restores the explicit v3 $kind snapshot on the authorized client", async intent => {
    const db = database()
    const native = await trustedStartAnchor(db, anchor, `v3-turn-${intent.kind}`, `v3-root-${intent.kind}`, `v3-start-${intent.kind}`, true)
    const expected = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, intent, native)
    const staged = await persistV3(db.client, owner, anchor, intent, native)
    expect(staged).toEqual({ status: "exact", sessionId: anchor, jobId: expected.id, publication: "pending", replayed: false })
    expect(db.outbox.get("agent-outbox-" + expected.id)).toEqual({
      id: "agent-outbox-" + expected.id, topic: TOPIC, aggregateId: anchor,
      idempotencyKey: anchorKey(expected.id, anchor), payload: expected.data, published: false,
    })

    const restored = await read(db.client, owner, expected.id)
    expect(restored).toMatchObject({ status: "exact", sessionId: anchor, publication: "pending",
      binding: { id: expected.id, data: {
        schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, sourceSessionId: anchor,
      } } })
    if (restored.status !== "exact") throw new Error("test_v3_snapshot_readback_missing")
    await expect(verifyLocked(db.client, owner, restored)).resolves.toBe(true)
    const anchorQueries = db.query.mock.calls.filter(([sql]) => String(sql).includes('FOR SHARE OF session,turn,root'))
    expect(anchorQueries.length).toBeGreaterThanOrEqual(2)
    expect(anchorQueries.every(([sql]) => String(sql).includes(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6")))).toBe(true)
    await expect(persistV3(db.client, owner, anchor, intent, native)).resolves.toEqual({
      status: "exact", sessionId: anchor, jobId: expected.id, publication: "pending", replayed: true,
    })
  })

  it("persists, reads, and revalidates nested-only v3 while v2 remains top-level-only", async () => {
    const db = database({ nestedIntentOnly: true })
    const native = await trustedStartAnchor(db, anchor, "nested-v3-turn", "nested-v3-root", "nested-v3-start", true)
    const expected = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, advance, native)
    await expect(persistV3(db.client, owner, anchor, advance, native)).resolves.toMatchObject({ status: "exact", jobId: expected.id })
    const restored = await read(db.client, owner, expected.id)
    if (restored.status !== "exact") throw new Error("nested_v3_intent_readback_missing")
    await expect(verifyLocked(db.client, owner, restored)).resolves.toBe(true)
    await expect(authorizePublication(db.client, owner, restored)).resolves.toBe(true)
    db.sessions.get(anchor)!.duplicateIntent = true
    await expect(read(db.client, owner, expected.id)).resolves.toEqual(unavailable)

    const v2 = database()
    const v2Anchor = await trustedStartAnchor(v2, anchor, "nested-v2-turn", "nested-v2-root", "nested-v2-start")
    v2.sessions.get(anchor)!.nestedIntentOnly = true
    await expect(persist(v2.client, owner, anchor, advance, v2Anchor)).resolves.toEqual(unavailable)
    expect([...v2.outbox.values()].filter(row => row.topic === TOPIC)).toHaveLength(0)
  })

  it("rejects a v3 source that disagrees with an otherwise valid same-owner row aggregate", async () => {
    const db = database()
    const native = await trustedStartAnchor(db, anchor, "v3-aggregate-turn", "v3-aggregate-root", "v3-aggregate-start", true)
    const expected = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, advance, native)
    await expect(persistV3(db.client, owner, anchor, advance, native)).resolves.toMatchObject({ status: "exact" })
    const stored = db.outbox.get("agent-outbox-" + expected.id)
    if (!stored) throw new Error("test_v3_aggregate_row_missing")
    expect(db.sessions.get(second)?.userId).toBe(owner.userId)
    db.outbox.set("agent-outbox-" + expected.id, {
      ...stored, aggregateId: second, idempotencyKey: anchorKey(expected.id, second),
    })

    await expect(read(db.client, owner, expected.id)).resolves.toEqual(unavailable)
    expect(db.stages.at(-1)).toBe("read")
  })

  it.each(["absent source", "ended source", "foreign owner"] as const)(
    "does not persist a v3 intent without %s authority", async failure => {
      const db = database()
      const native = await trustedStartAnchor(db, anchor, "v3-authority-turn", "v3-authority-root", "v3-authority-start", true)
      const scope = failure === "foreign owner" ? other : owner
      if (failure === "absent source") db.sessions.delete(anchor)
      if (failure === "ended source") db.sessions.set(anchor, openSession({ status: "archived" }))
      await expect(persistV3(db.client, scope, anchor, advance, native)).resolves.toEqual(unavailable)
      expect([...db.outbox.values()].filter(row => row.topic === TOPIC)).toHaveLength(0)
    })

  it("refuses to stage v3 from a compatibility-only native anchor", async () => {
    const db = database()
    const native = await trustedStartAnchor(db, anchor, "compat-only-v3-turn", "compat-only-v3-root", "compat-only-v3-start")
    await expect(persistV3(db.client, owner, anchor, advance, native)).resolves.toEqual(unavailable)
    expect([...db.outbox.values()].filter(row => row.topic === TOPIC)).toHaveLength(0)
    expect(db.stages).not.toContain("consent")
  })

  it("does not persist an anchor proven on another client transaction", async () => {
    const source = database(), target = database()
    const trusted = await trustedStartAnchor(source, anchor, "turn-a", "root-a", "start-a")
    await expect(persist(target.client, owner, anchor, advance, trusted)).resolves.toEqual(unavailable)
    expect(target.stages).toEqual(["tenant", "chronology-lock", "xid", "xid"])
    expect(target.outbox).toHaveProperty("size", 0)
  })

  it("publishes a v2 durable envelope through the existing relay after JSONB readback", async () => {
    const db = database(), freshSession = "relay-planning-session"
    db.sessions.set(freshSession, openSession())
    const source = await trustedStartAnchor(db, freshSession, "relay-turn", "relay-root", "relay-start")
    const staged = await persist(db.client, owner, freshSession, advance, source)
    if (staged.status !== "exact") throw new Error("test_relay_v2_intent_missing")
    const stored = db.outbox.get("agent-outbox-" + staged.jobId)!
    expect(stored.payload).toEqual(JSON.parse(JSON.stringify(stored.payload)))
    const jobs = new Map<string, { id: string; name: string; queueName: string; repeatJobKey?: string; data: RootTaskHistoryEligibleOwnerBuildJobData }>()
    const queue = {
      getJob: vi.fn(async (jobId: string) => jobs.get(jobId)),
      add: vi.fn(async (name: string, data: RootTaskHistoryEligibleOwnerBuildJobData, options: { jobId: string }) => {
        const job = { id: options.jobId, name, queueName: "root-task-history-eligible-owner-build",
          repeatJobKey: undefined, data: structuredClone(data) }
        jobs.set(job.id, job)
        return job
      }),
    } as unknown as Pick<Queue<RootTaskHistoryEligibleOwnerBuildJobData>, "add" | "getJob">
    const pool = { connect: vi.fn(async () => db.client) } as unknown as Pick<pg.Pool, "connect">

    await expect(publishRootTaskHistoryEligibleOwnerBuildIntent(pool, queue, owner, staged.jobId)).resolves.toEqual({
      status: "published", jobId: staged.jobId,
    })
    expect(queue.add).toHaveBeenCalledExactlyOnceWith(expect.any(String), stored.payload,
      expect.objectContaining({ jobId: staged.jobId }))
    expect(db.outbox.get("agent-outbox-" + staged.jobId)?.published).toBe(true)
    expect(db.client.release).toHaveBeenCalledTimes(2)
    expect(db.client.release).toHaveBeenNthCalledWith(1, false)
    expect(db.client.release).toHaveBeenNthCalledWith(2, false)
  })

  it("fails closed for missing rows, a wrong requester, or a stale original Session", async () => {
    const db = database()
    await expect(read(db.client, owner, job.id)).resolves.toEqual(unavailable)
    await persist(db.client, owner, anchor, advance)
    await expect(read(db.client, other, job.id)).resolves.toEqual(unavailable)
    db.state.tenant = other.userId
    await expect(read(db.client, owner, job.id)).resolves.toEqual(unavailable)
    await expect(read(db.client, other, job.id)).resolves.toEqual(unavailable)
    db.state.tenant = owner.userId
    db.state.isolation = "repeatable read"
    await expect(read(db.client, owner, job.id)).resolves.toEqual(unavailable)
    db.state.isolation = "read committed"
    db.sessions.set(anchor, openSession({ status: "archived" }))
    await expect(read(db.client, owner, job.id)).resolves.toEqual(unavailable)
    db.sessions.delete(anchor)
    await expect(read(db.client, owner, job.id)).resolves.toEqual(unavailable)
  })

  it.each(["wrong", job.id.toUpperCase(), job.id + "a"])("rejects malformed nominated IDs before querying", async jobId => {
    const db = database()
    await expect(read(db.client, owner, jobId)).resolves.toEqual(unavailable)
    expect(db.query).not.toHaveBeenCalled()
  })

  it.each([
    { id: "drifted-row" }, { idempotencyKey: "drifted-key" }, { topic: "agent.events" },
    { aggregateId: second }, { published: 1 }, { payload: JSON.stringify(job.data) },
    { payload: { ...job.data, userId: other.userId } }, { payload: { ...job.data, expectedConsentVersion: 5 } },
    { payload: { ...job.data, expectedSourceGeneration: "9007199254740994" } },
    { payload: { ...job.data, schemaVersion: "other-schema" } }, { payload: { ...job.data, semanticsVersion: -1 } },
    { payload: { ...job.data, modelText: "unexpected" } }, { payload: { ...job.data, kind: "bootstrap" } },
    { payload: Object.defineProperty({ ...job.data }, "userId", { get() { throw new Error("unexpected accessor") } }) },
  ])("rejects drifted durable row or envelope without modifying it", async changes => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const drifted = { ...db.outbox.get(id)!, ...changes }
    db.outbox.set(id, drifted)
    await expect(read(db.client, owner, job.id)).resolves.toEqual(unavailable)
    await expect(persist(db.client, owner, anchor, advance)).resolves.toEqual({ status: "conflict" })
    expect(db.outbox.get(id)).toBe(drifted)
  })

  it("rejects an idempotency collision without updating or disclosing the other row", async () => {
    const db = database()
    const collision = { id: "other-id", topic: "agent.events", aggregateId: anchor, idempotencyKey: anchorKey(job.id, anchor) }
    db.outbox.set(collision.id, collision)
    await expect(persist(db.client, owner, anchor, advance)).resolves.toEqual({ status: "conflict" })
    expect([...db.outbox.values()]).toEqual([collision])
  })

  it.each(["insert", "read", "release"])("rolls back a newly staged row when %s cannot be verified", async fault => {
    const db = database()
    let remainingFaults = 1
    db.state.alterResult = (stage, result) => stage === fault && remainingFaults-- > 0
      ? { ...result, command: "UNKNOWN", rows: [] } : result
    await expect(persist(db.client, owner, anchor, advance)).rejects.toMatchObject(persistenceFailure)
    expect(db.outbox.size).toBe(0)
    expect(db.stages.slice(-2)).toEqual(["rollback", "release"])
  })

  it("propagates operational SQL errors at write confirmation and at readback", async () => {
    const db = database()
    const offline = new Error("fixture operation failed")
    db.state.alterResult = (stage, result) => {
      if (stage === "read") throw offline
      return result
    }
    await expect(persist(db.client, owner, anchor, advance)).rejects.toBe(offline)
    expect(db.outbox.size).toBe(0)
    await expect(read(db.client, owner, job.id)).rejects.toBe(offline)
  })
})

describe("locked revalidation of the original intent", () => {
  it.each([false, true])("locks the exact planning Session when published is %s", async published => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const observed = await read(db.client, owner, job.id)
    if (observed.status !== "exact") throw new Error("expected the original intent")
    db.outbox.get(id)!.published = published

    await expect(verifyLocked(db.client, owner, observed)).resolves.toBe(true)
    expect(db.stages.slice(-2)).toEqual(["read", "locked-read"])
    expect(db.query.mock.lastCall?.[1]).toEqual([id, owner.userId,
      JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), TOPIC, anchor,
      ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
  })

  it("denies a different same-owner planning anchor even if the row is otherwise valid", async () => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const original = await read(db.client, owner, job.id)
    if (original.status !== "exact") throw new Error("expected the original intent")
    const row = db.outbox.get(id)!
    db.outbox.set(id, { ...row, aggregateId: second, idempotencyKey: anchorKey(job.id, second) })

    await expect(read(db.client, owner, job.id)).resolves.toMatchObject({ status: "exact", sessionId: second })
    await expect(verifyLocked(db.client, owner, original)).resolves.toBe(false)
    expect(db.stages.at(-1)).toBe("locked-read")
  })

  it.each(["removed", "exited", "foreign", "drifted-payload"])("fails closed when the original proof is %s", async state => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const original = await read(db.client, owner, job.id)
    if (original.status !== "exact") throw new Error("expected the original intent")
    if (state === "removed") db.outbox.delete(id)
    if (state === "exited") db.sessions.set(anchor, openSession({ status: "aborted" }))
    if (state === "foreign") db.sessions.set(anchor, openSession({ userId: other.userId }))
    if (state === "drifted-payload") db.outbox.get(id)!.payload = { ...job.data, expectedConsentVersion: 5 }
    await expect(verifyLocked(db.client, owner, original)).resolves.toBe(false)
  })

  it("checks the original bound envelope as well as the nominated job ID", async () => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const wrong = { ...job, data: { ...job.data, expectedConsentVersion: 5 } }
    await expect(verifyLocked(db.client, owner, { sessionId: anchor, binding: wrong })).resolves.toBe(false)
  })

  it("lets a lock query error propagate", async () => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const failed = new Error("intent lock failed")
    db.state.alterResult = (stage, result) => {
      if (stage === "locked-read") throw failed
      return result
    }
    await expect(verifyLocked(db.client, owner, { sessionId: anchor, binding: job })).rejects.toBe(failed)
  })
})

describe("owner build publication authorization fence", () => {
  it("locks chronology, consent, then the exact planning Session for a committed binding", async () => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const observed = await read(db.client, owner, job.id)
    if (observed.status !== "exact") throw new Error("expected the committed intent")
    db.stages.length = 0

    await expect(authorizePublication(db.client, owner, { sessionId: observed.sessionId, binding: observed.binding })).resolves.toBe(true)
    expect(db.stages.indexOf("chronology-lock")).toBeLessThan(db.stages.indexOf("consent-lock"))
    expect(db.stages.indexOf("consent-lock")).toBeLessThan(db.stages.indexOf("consent"))
    expect(db.stages.indexOf("consent")).toBeLessThan(db.stages.indexOf("session"))
  })

  it.each([{ enabled: false }, { consentVersion: 5 }])("refuses publication after consent changes: %j", async change => {
    const db = database()
    await persist(db.client, owner, anchor, advance)
    const observed = await read(db.client, owner, job.id)
    if (observed.status !== "exact") throw new Error("expected the committed intent")
    Object.assign(db.state, change)
    db.stages.length = 0

    await expect(authorizePublication(db.client, owner, { sessionId: observed.sessionId, binding: observed.binding })).resolves.toBe(false)
    expect(db.stages.at(-1)).toBe("consent")
    expect(db.stages).not.toContain("session")
  })

  it("refuses a crossed tenant before any database read", async () => {
    const db = database()
    await expect(authorizePublication(db.client, other, { sessionId: anchor, binding: job })).resolves.toBe(false)
    expect(db.query).not.toHaveBeenCalled()
  })
})

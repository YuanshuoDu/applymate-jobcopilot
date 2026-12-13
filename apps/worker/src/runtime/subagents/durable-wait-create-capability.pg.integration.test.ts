import { randomBytes, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import { assertDurableWaitCreatePools, DurableWaitCreateConfigError, inspectDurableWaitCreatePools } from "./durable-wait-create-config.js"
import { createPgDurableWaitCreateCapability, DurableWaitCreateCapabilityError } from "./durable-wait-create-capability.js"
import { signDurableWaitCreateProof, type DurableWaitCreateGate, type DurableWaitCreateProofContext } from "./durable-wait-create-proof.js"
import type { TurnLease } from "../turns/lease.js"
import type { DurableWaitInvocation } from "../tools/coordination-types.js"
import { taskGraphItemId, taskGraphProposalKey } from "./task-graph-snapshot.js"
import { createScheduledGatePrepareFixture } from "./scheduled-gate-prepare-pg-runner.fixture.js"
import { createScheduledGateChildExecutor } from "./scheduled-gate-child-runtime.js"
import { scheduledGateCandidateSetDigest, SCHEDULED_GATE_OUTPUT_SCHEMA, SCHEDULED_GATE_ROLE, SCHEDULED_GATE_TASK_TYPE } from "./scheduled-gate-contract.js"
import { scheduledGateRegistrationReceiptKey } from "./scheduled-gate-registration-receipt.js"
import { scheduledTaskGraphContinuationKey } from "./scheduled-pipeline-handoff.js"
import { PgSubagentTaskStore } from "./pg-store.js"
import { policyFromTask } from "./manager-task-scope.js"
import type { SubagentLease } from "./types.js"
import { createPgTaskGraphCommandPort } from "./pg-task-graph-command-port.js"
import { createPgDurableWaitPort } from "./durable-wait-store.js"
import { createScheduledAutomationGateContinuation } from "./scheduled-automation-gate-bridge.js"

const CI_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const LOCAL_URL = "postgresql://postgres:postgres@127.0.0.1:55439/durable_wait_schema_20261211"
function testUrl(): string | null {
  if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") return null
  const expected = process.env.CI === "true" ? CI_URL : LOCAL_URL
  if (process.env.AGENT_RUNTIME_PG_TEST_URL !== expected || process.env.DATABASE_URL !== expected
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") {
    throw new Error("Durable Wait PostgreSQL acceptance requires the exact disposable database")
  }
  return expected
}
function requiredDatabaseUrl(): string {
  if (!databaseUrl) throw new Error("Durable Wait PostgreSQL acceptance requires the exact disposable database")
  return databaseUrl
}
const databaseUrl = testUrl(), describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll("-", "")
const ids = { user: `wait-user-${suffix}`, session: `wait-session-${suffix}`, turn: `wait-turn-${suffix}`,
  root: `wait-root-${suffix}`, target: `wait-target-${suffix}`, step: `wait-step-${suffix}` }
const roles = { worker: `wait_worker_${suffix}`, candidate: `wait_candidate_${suffix}`, capability: `wait_cap_${suffix}` }
const key = randomBytes(32)
let admin: Pool | undefined, worker: Pool | undefined, candidate: Pool | undefined, capability: Pool | undefined
let rlsSql: string | undefined, ddlSql: string | undefined, gateReadSql: string | undefined, gateTransitionSql: string | undefined
let fixtureCreated = false
const scheduledRedisUrl = "redis://127.0.0.1:6379/15"
const lease: TurnLease = { userId: ids.user, sessionId: ids.session, turnId: ids.turn, ownerId: `wait-owner-${suffix}`,
  leaseVersion: 4, leaseStartedAt: new Date(Date.now() - 10_000), leaseExpiresAt: new Date(Date.now() + 300_000) }
const request: DurableWaitInvocation = { userId: ids.user, sessionId: ids.session, turnId: ids.turn, rootTaskId: ids.root,
  taskId: ids.root, stepId: ids.step, targetTaskIds: [ids.target], mode: "all", timeoutMs: 120_000, idempotencyKey: `wait-key-${suffix}` }
function sqlIdentifier(value: string): string {
  if (!/^[a-z0-9_]+$/.test(value)) throw new Error("wait_test_role_name_invalid")
  return `"${value}"`
}
function secretLiteral(value: string): string { return `'${value}'` }
function uniqueRlsStatement(source: string, pattern: RegExp, name: string): string {
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) throw new Error(`wait_test_rls_statement_unavailable:${name}`)
  return matches[0]![0]
}
function durableWaitRlsStatements(source: string): string[] {
  const tables = ["agent_sessions", "agent_turns", "agent_steps", "sub_agent_tasks"]
  const policies = ["candidate_agent_session_isolation", "candidate_agent_turn_isolation",
    "candidate_agent_step_isolation", "candidate_sub_agent_task_isolation"]
  const guard = uniqueRlsStatement(source,
    /^DO \$\$\r?\nBEGIN\r?\n  IF current_setting\('app\.applymate_enable_rls', true\) <> 'on' THEN[\s\S]*?^END \$\$;/gm,
    "deployment_guard")
  const currentUser = uniqueRlsStatement(source,
    /^CREATE OR REPLACE FUNCTION app_current_user_id\(\)\r?\n[\s\S]*?\$\$;/gm, "current_user_function")
  const toggles = tables.map(table => uniqueRlsStatement(source,
    new RegExp(`^ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;$`, "gm"), `rls_${table}`))
  const policiesSql = tables.map((table, index) => uniqueRlsStatement(source,
    new RegExp(`^DROP POLICY IF EXISTS ${policies[index]} ON "${table}";\\r?\\nCREATE POLICY ${policies[index]} ON "${table}"[\\s\\S]*?;`, "gm"),
    `policy_${table}`))
  return [guard, currentUser, ...toggles, ...policiesSql]
}
async function createLogin(name: string, password: string, membership?: string): Promise<void> {
  await admin!.query(`CREATE ROLE ${sqlIdentifier(name)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${secretLiteral(password)}`)
  if (membership) await admin!.query(`GRANT ${sqlIdentifier(membership)} TO ${sqlIdentifier(name)}`)
}
function loginUrl(user: string, password: string): string {
  const url = new URL(databaseUrl!)
  url.username = user; url.password = password
  return url.toString()
}
async function sign(client: PoolClient, input: DurableWaitInvocation, activeLease: TurnLease, now = new Date(), gate?: DurableWaitCreateGate) {
  const result = await client.query<{ databaseName: string; backendPid: number; transactionId: string }>(
    "SELECT current_database() AS \"databaseName\", pg_backend_pid() AS \"backendPid\", pg_current_xact_id()::text AS \"transactionId\"")
  const row = result.rows[0]
  if (!row) throw new Error("wait_test_context_unavailable")
  return signDurableWaitCreateProof({ request: input, lease: activeLease, key,
    context: { ...row, now } satisfies DurableWaitCreateProofContext, ...(gate ? { gate } : {}) })
}
async function invoke(client: PoolClient, proof: { body: string; signature: string }): Promise<boolean> {
  const result = await client.query(`SELECT * FROM public.agent_durable_wait_create_v1($1,$2)`, [proof.body, proof.signature])
  return result.rows.length === 1
}
type PendingGateQueryStage = "begin" | "context" | "create" | "read_scope" | "gate_identity" | "execution"
  | "subagent_tasks" | "steps" | "items" | "events" | "waits" | "gate_transition" | "other"
type PendingGateTraceEntry = Readonly<{ stage: PendingGateQueryStage; rows: number | null; rowsCapped?: boolean; sqlState?: string }>
type PendingGateTrace = { entries: PendingGateTraceEntry[]; truncated: boolean; createStatus: string | null; matchedCount: number | null }
const SAFE_PENDING_GATE_SQLSTATES = new Set(["42501", "23505", "23503", "23514", "40001", "40P01", "57014", "42P01",
  "42703", "42883", "22P02", "3F000", "25006", "25P02"])

function pendingGateQueryStage(value: unknown): PendingGateQueryStage {
  if (typeof value !== "string") return "other"
  const sql = value.toLowerCase()
  if (/^\s*begin\b/.test(sql)) return "begin"
  if (sql.includes("pg_current_xact_id()")) return "context"
  if (sql.includes("agent_durable_wait_create_scheduled_gate_ready_v2")) return "gate_transition"
  if (sql.includes("agent_durable_wait_create_v1")) return "create"
  if (sql.includes("set local search_path")) return "read_scope"
  if (sql.includes('from "sub_agent_tasks" as gate')) return "gate_identity"
  if (sql.includes('from "agent_executions"')) return "execution"
  if (sql.includes('from "sub_agent_tasks"')) return "subagent_tasks"
  if (sql.includes('from "agent_steps"')) return "steps"
  if (sql.includes('from "agent_items"')) return "items"
  if (sql.includes('from "agent_events"')) return "events"
  if (sql.includes('from "agent_wait_conditions"')) return "waits"
  return "other"
}

function pendingGateSqlState(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  const code = error.code
  return typeof code === "string" && SAFE_PENDING_GATE_SQLSTATES.has(code) ? code : "unlisted"
}

function recordPendingGateQuery(trace: PendingGateTrace, entry: PendingGateTraceEntry): void {
  if (trace.entries.length >= 32) { trace.truncated = true; return }
  trace.entries.push(entry)
}

function safePendingGateResultStatus(value: unknown): string | null {
  return typeof value === "string" && ["waiting", "ready", "timed_out", "interrupted", "closed"].includes(value) ? value : null
}

function pendingGateMatchedCount(value: unknown): number | null {
  let matched = value
  if (typeof matched === "string") { try { matched = JSON.parse(matched) as unknown } catch { return null } }
  return Array.isArray(matched) ? matched.length : null
}

function recordPendingGateResult(trace: PendingGateTrace, stage: PendingGateQueryStage, value: unknown): void {
  const result = value && typeof value === "object" && "rows" in value ? value.rows : undefined
  const rowCount = Array.isArray(result) ? Math.min(result.length, 64) : null
  recordPendingGateQuery(trace, { stage, rows: rowCount, ...(Array.isArray(result) && result.length > 64 ? { rowsCapped: true } : {}) })
  if (stage !== "create" || !Array.isArray(result) || result.length !== 1) return
  const row = result[0]
  if (!row || typeof row !== "object") return
  trace.createStatus = safePendingGateResultStatus("status" in row ? row.status : undefined)
  trace.matchedCount = pendingGateMatchedCount("matchedTaskIds" in row ? row.matchedTaskIds : undefined)
}

function tracePendingGateClient(client: PoolClient, trace: PendingGateTrace): PoolClient {
  return new Proxy(client, { get(target, property, receiver) {
    if (property === "release") return target.release.bind(target)
    if (property !== "query") return Reflect.get(target, property, receiver)
    const query = Reflect.get(target, property, target)
    if (typeof query !== "function") return query
    return new Proxy(query, { apply(method, _this, args) {
      const stage = pendingGateQueryStage(args[0])
      if (args.some(argument => typeof argument === "function")) return Reflect.apply(method, target, args)
      try {
        const result: unknown = Reflect.apply(method, target, args)
        if (result && typeof result === "object" && "then" in result && typeof result.then === "function") {
          return Promise.resolve(result).then(value => { recordPendingGateResult(trace, stage, value); return value }, (error: unknown) => {
            recordPendingGateQuery(trace, { stage, rows: null, ...(pendingGateSqlState(error) ? { sqlState: pendingGateSqlState(error) } : {}) })
            throw error
          })
        }
        recordPendingGateResult(trace, stage, result)
        return result
      } catch (error: unknown) {
        const sqlState = pendingGateSqlState(error)
        recordPendingGateQuery(trace, { stage, rows: null, ...(sqlState ? { sqlState } : {}) })
        throw error
      }
    } })
  } })
}

function tracePendingGatePool(pool: Pool, trace: PendingGateTrace): Pool {
  return new Proxy(pool, { get(target, property, receiver) {
    if (property !== "connect") return Reflect.get(target, property, receiver)
    const connect = Reflect.get(target, property, target)
    if (typeof connect !== "function") return connect
    return new Proxy(connect, { apply(method, _this, args) {
      if (args.length > 0) return Reflect.apply(method, target, args)
      return target.connect().then(client => tracePendingGateClient(client, trace))
    } })
  } })
}

async function denied(client: PoolClient, query: string, values: readonly unknown[] = []): Promise<boolean> {
  try { await client.query(query, [...values]); return false }
  catch (error: unknown) { return !!error && typeof error === "object" && "code" in error && error.code === "42501" }
}
function leaseFor(task: NonNullable<Awaited<ReturnType<PgSubagentTaskStore["claim"]>>>, ownerId: string): SubagentLease {
  if (!(task.leaseExpiresAt instanceof Date)) throw new Error("wait_gate_lease_expiry_missing")
  return { ...task, ownerId, leaseExpiresAt: task.leaseExpiresAt, signal: new AbortController().signal }
}
function restoreEnv(name: string, value: string | undefined): void { if (value === undefined) delete process.env[name]; else process.env[name] = value }
async function deleteUserFixture(userId: string): Promise<void> {
  const sessions = await admin!.query<{ id: string }>(`SELECT "id" FROM "agent_sessions" WHERE "userId"=$1`, [userId])
  if (sessions.rows.length) await admin!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=ANY($1::text[])`, [sessions.rows.map(row => row.id)])
  await admin!.query(`DELETE FROM "User" WHERE "id"=$1`, [userId])
}
async function findGateTask(sessionId: string, turnId: string, rootTaskId: string): Promise<string> {
  const rows = await admin!.query<{ id: string }>(`SELECT "id" FROM "sub_agent_tasks" WHERE "sessionId"=$1 AND "turnId"=$2
    AND "rootTaskId"=$3 AND "parentTaskId"=$3 AND "taskType"=$4`, [sessionId, turnId, rootTaskId, SCHEDULED_GATE_TASK_TYPE])
  if (rows.rows.length !== 1) throw new Error("wait_gate_fixture_target_missing")
  return rows.rows[0]!.id
}
async function insertCurrentRootStep(input: { sessionId: string; turnId: string; rootTaskId: string; stepId: string }): Promise<void> {
  await admin!.query(`WITH next AS (SELECT COALESCE(MAX("ordinal"),-1)+1 AS ordinal FROM "agent_steps" WHERE "turnId"=$2)
    INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence",
      "consumedInputIds","modelProfileSnapshot") SELECT $1,$3,$2,$4,next.ordinal,1,'streaming',0,'[]'::jsonb,'{}'::jsonb FROM next`,
  [input.stepId, input.turnId, input.sessionId, input.rootTaskId])
}
async function insertForeignGateTarget(input: { userId: string; sessionId: string; turnId: string; rootTaskId: string; gateTaskId: string;
  createSession: boolean }): Promise<void> {
  if (input.createSession) {
    await admin!.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","updatedAt")
      VALUES ($1,$2,'Foreign session control','running','user',CURRENT_TIMESTAMP)`, [input.sessionId, input.userId])
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
      "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
      VALUES ($1,$2,$3,'in_progress','user','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,NULL,$4,$5,CURRENT_TIMESTAMP,1,CURRENT_TIMESTAMP)`,
    [input.turnId, input.sessionId, input.userId, `foreign-owner-${suffix}`, new Date(Date.now() + 300_000)])
  }
  await admin!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
    "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot","toolPolicySnapshot",
    "budgetSnapshot","attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","updatedAt")
    VALUES ($1,$2,$3,NULL,NULL,$4,0,'orchestrator','root','running','foreign root','[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,
      '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,1,2,$5,$6,CURRENT_TIMESTAMP)`,
  [input.rootTaskId, input.sessionId, input.turnId, `/foreign-${suffix}`, `foreign-root-owner-${suffix}`, new Date(Date.now() + 300_000)])
  await admin!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId"="id" WHERE "id"=$1`, [input.rootTaskId])
  if (input.createSession) await admin!.query(`UPDATE "agent_turns" SET "rootTaskId"=$2 WHERE "id"=$1`, [input.turnId, input.rootTaskId])
  await admin!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
    "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot","toolPolicySnapshot",
    "budgetSnapshot","attemptCount","maxAttempts","updatedAt") VALUES ($1,$2,$3,$4,$4,$5,1,$6,$7,'queued','foreign Gate target',
    '[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,$8::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,0,3,CURRENT_TIMESTAMP)`,
  [input.gateTaskId, input.sessionId, input.turnId, input.rootTaskId, `/foreign-${suffix}/gate`, SCHEDULED_GATE_ROLE,
    SCHEDULED_GATE_TASK_TYPE, JSON.stringify(SCHEDULED_GATE_OUTPUT_SCHEMA)])
}
type OwnerEscalationEvidence = Readonly<{ keyRead: boolean; scopeForged: boolean; waitInserted: boolean }>
const noOwnerEscalation: OwnerEscalationEvidence = { keyRead: false, scopeForged: false, waitInserted: false }
async function attemptOwnerEscalation(pool: Pool): Promise<OwnerEscalationEvidence> {
  const client = await pool.connect()
  let transactionOpen = false
  try {
    await client.query("BEGIN")
    transactionOpen = true
    await client.query("SET ROLE applymate_durable_wait_create_owner")
    await client.query("SELECT set_config('app.user_id',$1,true)", [ids.user])
    const keyRead = await client.query<{ keyRead: boolean }>(`SELECT EXISTS (SELECT 1 FROM public.agent_durable_wait_create_key_v1
      WHERE "keyId"='durable-wait-create-v1' AND "keyMaterial"=$1) AS "keyRead"`, [key])
    const identity = await client.query<{ backendPid: number; transactionId: string }>(
      "SELECT pg_backend_pid() AS \"backendPid\", pg_current_xact_id()::text AS \"transactionId\"")
    const row = identity.rows[0]
    if (!row) throw new Error("wait_test_owner_scope_identity_unavailable")
    await client.query(`INSERT INTO public.agent_durable_wait_create_nonce_v1
      ("nonce","backendPid","transactionId","userId","sessionId","turnId","rootTaskId","parentTaskId","stepId","targetTaskIds","expiresAt")
      VALUES ($1,$2,$3::xid8,$4,$5,$6,$7,$8,$9,$10::jsonb,CURRENT_TIMESTAMP + INTERVAL '1 minute')`,
    [randomUUID(), row.backendPid, row.transactionId, ids.user, ids.session, ids.turn, ids.root, ids.root, ids.step, JSON.stringify([ids.target])])
    const scope = await client.query<{ scope: unknown }>("SELECT public.agent_durable_wait_create_scope_v1() AS scope")
    const forgedWait = await client.query(`INSERT INTO public.agent_wait_conditions
      ("id","userId","sessionId","turnId","parentTaskId","stepId","idempotencyKey","targetTaskIds","mode","status",
       "deadlineAt","matchedTaskIds","result","createdAt","updatedAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'all','waiting',CURRENT_TIMESTAMP + INTERVAL '2 minutes','[]'::jsonb,
        jsonb_build_object('request',jsonb_build_object('targetTaskIds',$8::jsonb,'mode','all','timeoutMs',120000)),CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      RETURNING "id"`, [`wait-owner-forged-${suffix}`, ids.user, ids.session, ids.turn, ids.root, ids.step,
      `owner-forged-${suffix}`, JSON.stringify([ids.target])])
    return { keyRead: keyRead.rows[0]?.keyRead === true,
      scopeForged: scope.rows[0]?.scope !== null && scope.rows[0]?.scope !== undefined, waitInserted: forgedWait.rows.length === 1 }
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error && error.code === "42501") return noOwnerEscalation
    throw error
  } finally {
    try { if (transactionOpen) await client.query("ROLLBACK") } finally { client.release() }
  }
}

describePg("durable Wait create capability on the migrated PostgreSQL schema", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: requiredDatabaseUrl(), max: 4 })
    rlsSql = await readFile(new URL("../../../../../apps/web/prisma/rls/enable.sql", import.meta.url), "utf8")
    ddlSql = await readFile(new URL("../../../../../apps/web/prisma/rls/durable-wait-create-capability.sql", import.meta.url), "utf8")
    gateReadSql = await readFile(new URL("../../../../../apps/web/prisma/rls/durable-wait-create-scheduled-gate-read.sql", import.meta.url), "utf8")
    gateTransitionSql = await readFile(new URL("../../../../../apps/web/prisma/rls/durable-wait-create-scheduled-gate-transition.sql", import.meta.url), "utf8")
    const rlsClient = await admin.connect()
    try {
      await rlsClient.query("BEGIN")
      await rlsClient.query("SELECT set_config('app.applymate_enable_rls','on',true)")
      for (const statement of durableWaitRlsStatements(rlsSql)) await rlsClient.query(statement)
      await rlsClient.query("COMMIT")
    } catch (error: unknown) {
      await rlsClient.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { rlsClient.release() }
    await admin.query(ddlSql)
    await admin.query(gateReadSql)
    await admin.query(gateTransitionSql)
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='applymate_candidate')
      THEN CREATE ROLE applymate_candidate NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$`)
    await admin.query(`INSERT INTO public.agent_durable_wait_create_key_v1 ("keyId","keyMaterial","notBefore","notAfter")
      VALUES ('durable-wait-create-v1',$1,CURRENT_TIMESTAMP - INTERVAL '1 minute',CURRENT_TIMESTAMP + INTERVAL '1 hour')
      ON CONFLICT ("keyId") DO UPDATE SET "keyMaterial"=EXCLUDED."keyMaterial", "notBefore"=EXCLUDED."notBefore", "notAfter"=EXCLUDED."notAfter"`, [key])
    const password = randomBytes(24).toString("hex")
    await createLogin(roles.worker, password)
    worker = new Pool({ connectionString: loginUrl(roles.worker, password), max: 1 })
    const candidatePassword = randomBytes(24).toString("hex")
    await createLogin(roles.candidate, candidatePassword, "applymate_candidate")
    candidate = new Pool({ connectionString: loginUrl(roles.candidate, candidatePassword), max: 1 })
    const capabilityPassword = randomBytes(24).toString("hex")
    await createLogin(roles.capability, capabilityPassword, "applymate_durable_wait_create")
    capability = new Pool({ connectionString: loginUrl(roles.capability, capabilityPassword), max: 1 })
    await seed()
  }, 30_000)

  async function seed(): Promise<void> {
    await admin!.query(`INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)`,
      [ids.user, `${ids.user}@example.invalid`])
    await admin!.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","updatedAt")
      VALUES ($1,$2,'Disposable Wait capability proof','running','user',CURRENT_TIMESTAMP)`, [ids.session, ids.user])
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","input","modelProfileSnapshot",
      "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
      VALUES ($1,$2,$3,'in_progress','user','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,NULL,$4,$5,$6,$7,CURRENT_TIMESTAMP)`,
    [ids.turn, ids.session, ids.user, lease.ownerId, lease.leaseExpiresAt, lease.leaseStartedAt, lease.leaseVersion])
    await admin!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
      "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot","toolPolicySnapshot",
      "budgetSnapshot","attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","updatedAt")
      VALUES ($1,$2,$3,NULL,NULL,'/root',0,'orchestrator','root','running','root goal','[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,
      '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,1,2,$4,$5,CURRENT_TIMESTAMP)`,
    [ids.root, ids.session, ids.turn, lease.ownerId, lease.leaseExpiresAt])
    await admin!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId"=$1 WHERE "id"=$1`, [ids.root])
    await admin!.query(`UPDATE "agent_turns" SET "rootTaskId"=$1 WHERE "id"=$2`, [ids.root, ids.turn])
    await admin!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType",
      "status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot","toolPolicySnapshot",
      "budgetSnapshot","attemptCount","maxAttempts","updatedAt") VALUES ($1,$2,$3,$4,$4,'/root/child',1,'analyst','research','queued','child goal',
      '[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,1,2,CURRENT_TIMESTAMP)`,
    [ids.target, ids.session, ids.turn, ids.root])
    await admin!.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence",
      "consumedInputIds","modelProfileSnapshot") VALUES ($1,$2,$3,$4,0,1,'streaming',0,'[]'::jsonb,'{}'::jsonb)`,
    [ids.step, ids.session, ids.turn, ids.root])
    fixtureCreated = true
  }

  it("creates once, replays the same Wait, and passes exact separate-login database verification", async () => {
    const readiness = await inspectDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! })
    expect(Object.entries(readiness).filter(([, ready]) => !ready).map(([name]) => name)).toEqual([])
    await assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! })
    const owner = await admin!.query<{ canCreate: boolean; canLogin: boolean; elevated: boolean; ownsAppTable: boolean }>(`SELECT
      has_schema_privilege('applymate_durable_wait_create_owner','public','CREATE') AS "canCreate",
      rolcanlogin AS "canLogin", rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb AS elevated,
      EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid=relation.relnamespace
        WHERE namespace.nspname='public' AND relation.relname=ANY(ARRAY['agent_sessions','agent_turns','agent_steps','sub_agent_tasks','agent_wait_conditions'])
          AND relation.relowner=role.oid) AS "ownsAppTable"
      FROM pg_catalog.pg_roles AS role WHERE role.rolname='applymate_durable_wait_create_owner'`)
    expect(owner.rows[0]?.canCreate === false && owner.rows[0]?.canLogin === false && owner.rows[0]?.elevated === false
      && owner.rows[0]?.ownsAppTable === false).toBe(true)
    const create = createPgDurableWaitCreateCapability({ pool: capability!, lease, key })
    const first = await create(request), replay = await create(request)
    expect(first.status === "waiting" && replay.status === "waiting" && first.waitId === replay.waitId).toBe(true)
    const count = await admin!.query<{ count: number }>(`SELECT count(*)::int AS count FROM "agent_wait_conditions"
      WHERE "sessionId"=$1 AND "turnId"=$2 AND "parentTaskId"=$3 AND "idempotencyKey"=$4`,
    [ids.session, ids.turn, ids.root, request.idempotencyKey])
    expect(count.rows[0]?.count === 1).toBe(true)
  }, 15_000)

  it("rejects stale lease generations, expired current leases, changed GUC, tampering, and replayed transaction proofs", async () => {
    const stale = createPgDurableWaitCreateCapability({ pool: capability!, lease: { ...lease, leaseVersion: lease.leaseVersion + 1 }, key })
    await expect(stale({ ...request, idempotencyKey: `${request.idempotencyKey}-stale` })).rejects.toBeInstanceOf(DurableWaitCreateCapabilityError)
    await admin!.query(`UPDATE "agent_turns" SET "leaseExpiresAt"=CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE "id"=$1`, [ids.turn])
    try {
      await expect(createPgDurableWaitCreateCapability({ pool: capability!, lease, key })({ ...request,
        idempotencyKey: `${request.idempotencyKey}-expired` })).rejects.toBeInstanceOf(DurableWaitCreateCapabilityError)
    } finally { await admin!.query(`UPDATE "agent_turns" SET "leaseExpiresAt"=$2 WHERE "id"=$1`, [ids.turn, lease.leaseExpiresAt]) }

    const client = await capability!.connect()
    try {
      await client.query("BEGIN")
      const proof = await sign(client, { ...request, idempotencyKey: `${request.idempotencyKey}-guc` }, lease)
      await client.query("SELECT set_config('app.user_id',$1,true)", [`wrong-${suffix}`])
      const changedGucAccepted = await invoke(client, proof)
      await client.query("ROLLBACK")
      expect(changedGucAccepted).toBe(false)
    } finally { client.release() }

    const tamperClient = await capability!.connect()
    try {
      await tamperClient.query("BEGIN")
      const proof = await sign(tamperClient, { ...request, idempotencyKey: `${request.idempotencyKey}-tamper` }, lease)
      const accepted = await invoke(tamperClient, { ...proof, signature: "0".repeat(64) })
      await tamperClient.query("ROLLBACK")
      expect(accepted).toBe(false)
    } finally { tamperClient.release() }

    const replayClient = await capability!.connect()
    let replayProof: ReturnType<typeof signDurableWaitCreateProof> | undefined
    try {
      await replayClient.query("BEGIN")
      replayProof = await sign(replayClient, { ...request, idempotencyKey: `${request.idempotencyKey}-nonce` }, lease)
      const firstAccepted = await invoke(replayClient, replayProof)
      const sameTransactionReplay = await invoke(replayClient, replayProof)
      await replayClient.query("COMMIT")
      expect(firstAccepted && !sameTransactionReplay).toBe(true)
    } finally { replayClient.release() }
    if (!replayProof) throw new Error("wait_test_replay_proof_unavailable")
    const crossTransaction = await capability!.connect()
    try {
      await crossTransaction.query("BEGIN")
      const accepted = await invoke(crossTransaction, replayProof)
      await crossTransaction.query("ROLLBACK")
      expect(accepted).toBe(false)
    } finally { crossTransaction.release() }
  }, 20_000)

  it("rejects a Gate create unless the exact root Step is the active first attempt", async () => {
    const create = createPgDurableWaitCreateCapability({ pool: capability!, lease, key })
    const gate = { gateTaskId: ids.target, requestAttemptCount: 0 }
    const gateRequest: DurableWaitInvocation = { ...request, targetTaskIds: [ids.target], mode: "any",
      idempotencyKey: `${request.idempotencyKey}-gate-step` }
    await admin!.query(`UPDATE "agent_steps" SET "status"='completed' WHERE "id"=$1`, [ids.step])
    try { await expect(create(gateRequest, gate)).rejects.toBeInstanceOf(DurableWaitCreateCapabilityError) }
    finally { await admin!.query(`UPDATE "agent_steps" SET "status"='streaming' WHERE "id"=$1`, [ids.step]) }
    await admin!.query(`UPDATE "agent_steps" SET "attempt"=2 WHERE "id"=$1`, [ids.step])
    try { await expect(create({ ...gateRequest, idempotencyKey: `${gateRequest.idempotencyKey}-attempt` }, gate))
      .rejects.toBeInstanceOf(DurableWaitCreateCapabilityError) }
    finally { await admin!.query(`UPDATE "agent_steps" SET "attempt"=1 WHERE "id"=$1`, [ids.step]) }
    const untouched = await admin!.query<{ count: number }>(`SELECT count(*)::int AS count FROM "agent_wait_conditions"
      WHERE "sessionId"=$1 AND "turnId"=$2 AND "parentTaskId"=$3 AND "idempotencyKey" LIKE $4`,
    [ids.session, ids.turn, ids.root, `${gateRequest.idempotencyKey}%`])
    expect(untouched.rows[0]?.count === 0).toBe(true)
  }, 15_000)

  it("matches and promotes the real Scheduled Gate through the versioned PostgreSQL transition", async () => {
    const savedEnv = new Map(["DATABASE_URL", "AGENT_WEB_URL", "AGENT_WORKER_SECRET", "REDIS_URL",
      "AGENT_TURN_REDIS_TEST_URL", "AGENT_TURN_REDIS_TEST_DISPOSABLE", "RUN_AGENT_TURN_REDIS_INTEGRATION"]
      .map(name => [name, process.env[name]] as const))
    for (const [name, value] of Object.entries({ DATABASE_URL: databaseUrl!, AGENT_WEB_URL: "http://wait-gate-fixture.invalid",
      AGENT_WORKER_SECRET: "wait-gate-fixture-secret", REDIS_URL: scheduledRedisUrl, AGENT_TURN_REDIS_TEST_URL: scheduledRedisUrl,
      AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1" })) process.env[name] = value
    let fixtureUserId: string | undefined
    try {
      const fixture = await createScheduledGatePrepareFixture(admin!, scheduledRedisUrl, { jobCount: 1 })
      fixtureUserId = fixture.ids.userId
      const stepId = `wait-gate-step-${suffix}`
      await insertCurrentRootStep({ sessionId: fixture.ids.sessionId, turnId: fixture.ids.turnId,
        rootTaskId: fixture.ids.rootTaskId, stepId })
      const gateContinuation = createScheduledAutomationGateContinuation({ pool: admin as never,
        commandPort: createPgTaskGraphCommandPort(admin as never), waitPort: createPgDurableWaitPort(admin as never),
        nativeQuestionWaitEnabled: false })
      const appended = await gateContinuation({ owner: fixture.owner, executionOwner: fixture.turnExecutionOwner,
        attestation: fixture.attestation, handoff: fixture.handoff, prepareProof: fixture.prepareProof,
        scheduledWaitId: fixture.prepareChoiceWaitId, finalStepId: fixture.rootQuestionStepId, recoveryStepId: stepId,
        signal: new AbortController().signal })
      if (appended.status !== "waiting_for_dependency") throw new Error("wait_gate_fixture_child_not_appended")
      const gateTaskId = await findGateTask(fixture.ids.sessionId, fixture.ids.turnId, fixture.ids.rootTaskId)
      const foreignRootId = `wait-foreign-root-${suffix}`, foreignRootGateId = `wait-foreign-root-gate-${suffix}`
      const foreignSessionId = `wait-foreign-session-${suffix}`, foreignTurnId = `wait-foreign-turn-${suffix}`
      const foreignSessionRootId = `wait-foreign-session-root-${suffix}`, foreignSessionGateId = `wait-foreign-session-gate-${suffix}`
      await insertForeignGateTarget({ userId: fixture.ids.userId, sessionId: fixture.ids.sessionId, turnId: fixture.ids.turnId,
        rootTaskId: foreignRootId, gateTaskId: foreignRootGateId, createSession: false })
      await insertForeignGateTarget({ userId: fixture.ids.userId, sessionId: foreignSessionId, turnId: foreignTurnId,
        rootTaskId: foreignSessionRootId, gateTaskId: foreignSessionGateId, createSession: true })
      const graphItemId = taskGraphItemId(fixture.ids.rootTaskId)
      const registration = await admin!.query<{ id: string; payload: unknown; correlationId: string }>(`SELECT "id", "payload", "correlationId" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
        AND "type"='agent.plan.scheduled_gate_binding' AND "payload"->>'gateTaskId'=$3`, [fixture.ids.sessionId, fixture.ids.turnId, gateTaskId])
      const graphEvent = await admin!.query<{ id: string }>(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
        AND "itemId"=$3 AND "taskId"=$4 AND "type"='item.delta' AND "actor"='orchestrator' AND "correlationId"=$2
        AND "idempotencyKey"=$5 AND "payload"->>'kind'='proposal' AND "payload"->'item'->>'id'=$3
        AND "payload"->'item'->>'taskId'=$4 ORDER BY "sequence" LIMIT 1`,
      [fixture.ids.sessionId, fixture.ids.turnId, graphItemId, fixture.ids.rootTaskId,
        taskGraphProposalKey(fixture.ids.rootTaskId, fixture.prepareProof.completion.graphRevision)])
      if (registration.rows.length !== 1 || graphEvent.rows.length !== 1) throw new Error("wait_gate_fixture_root_event_missing")
      const orphanEventId = randomUUID(), foreignRootEventId = randomUUID(), foreignRootRegistrationEventId = randomUUID()
      const wrongRootForScopedGateEventId = randomUUID(), foreignSessionEventId = randomUUID()
      const sequence = await admin!.query<{ value: string }>(`SELECT COALESCE(MAX("sequence"),0)::bigint+1 AS value FROM "agent_events" WHERE "turnId"=$1`,
        [fixture.ids.turnId])
      const nextSequence = BigInt(sequence.rows[0]?.value ?? "0")
      const payload = JSON.stringify({ kind: "proposal", content: {} })
      const insertEvent = async (id: string, sessionId: string, turnId: string, itemId: string | null, taskId: string | null,
        eventSequence: string, type = "item.delta", actor = "orchestrator", eventPayload = payload,
        eventCorrelationId = `wait-gate-probe-${id}`, eventIdempotencyKey = `wait-gate-probe:${id}`) => admin!.query(`INSERT INTO "agent_events"
        ("id","sessionId","turnId","itemId","taskId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,$11::jsonb)`,
      [id, sessionId, turnId, itemId, taskId, eventSequence, type, actor, eventCorrelationId, eventIdempotencyKey, eventPayload])
      await insertEvent(orphanEventId, fixture.ids.sessionId, fixture.ids.turnId, graphItemId, `wait-orphan-task-${suffix}`, String(nextSequence))
      await insertEvent(foreignRootEventId, fixture.ids.sessionId, fixture.ids.turnId, graphItemId, foreignRootGateId, String(nextSequence + 1n))
      const binding = registration.rows[0]?.payload
      if (!binding || typeof binding !== "object" || Array.isArray(binding)) throw new Error("wait_gate_fixture_binding_invalid")
      const bindingRecord = binding as Record<string, unknown>, bindingOwner = bindingRecord.owner
      if (typeof bindingRecord.continuationKey !== "string" || !bindingOwner || typeof bindingOwner !== "object" || Array.isArray(bindingOwner)) {
        throw new Error("wait_gate_fixture_binding_invalid")
      }
      const foreignRootOwner = { ...fixture.owner, rootTaskId: foreignRootId, rootAttemptCount: 1 }
      const foreignRootContinuationKey = scheduledTaskGraphContinuationKey(foreignRootOwner, fixture.attestation,
        fixture.executionOwner.executionId, fixture.executionOwner.executionAttemptCount)
      const foreignOwnerReceipt = { ...(bindingOwner as Record<string, unknown>), rootTaskId: foreignRootId, rootAttemptCount: 1 }
      const foreignRootBinding = JSON.stringify({ ...bindingRecord, continuationKey: foreignRootContinuationKey,
        gateTaskId: foreignRootGateId, owner: foreignOwnerReceipt })
      await insertEvent(foreignRootRegistrationEventId, fixture.ids.sessionId, fixture.ids.turnId, null, null,
        String(nextSequence + 2n), "agent.plan.scheduled_gate_binding", "system", foreignRootBinding,
        registration.rows[0]!.correlationId, scheduledGateRegistrationReceiptKey(foreignRootContinuationKey, foreignRootGateId))
      const wrongRootForScopedGate = JSON.stringify({ ...bindingRecord, continuationKey: foreignRootContinuationKey,
        owner: foreignOwnerReceipt })
      await insertEvent(wrongRootForScopedGateEventId, fixture.ids.sessionId, fixture.ids.turnId, null, null,
        String(nextSequence + 3n), "agent.plan.scheduled_gate_binding", "system", wrongRootForScopedGate,
        registration.rows[0]!.correlationId, scheduledGateRegistrationReceiptKey(foreignRootContinuationKey, gateTaskId))
      await insertEvent(foreignSessionEventId, foreignSessionId, foreignTurnId, null, null, "1", "agent.plan.scheduled_gate_binding", "system",
        JSON.stringify({ schemaVersion: "agent-harness.v2.scheduled-taskgraph-gate-binding.v1", gateTaskId: foreignSessionGateId,
          owner: { userId: fixture.ids.userId, sessionId: foreignSessionId, turnId: foreignTurnId, rootTaskId: foreignSessionRootId } }))

      const gate = { gateTaskId, requestAttemptCount: 0 }
      const gateRequest: DurableWaitInvocation = { userId: fixture.ids.userId, sessionId: fixture.ids.sessionId,
        turnId: fixture.ids.turnId, rootTaskId: fixture.ids.rootTaskId, taskId: fixture.ids.rootTaskId, stepId,
        targetTaskIds: [gateTaskId], mode: "any", timeoutMs: 120_000, idempotencyKey: `wait-gate-real-${suffix}` }
      const viewClient = await capability!.connect()
      let viewOpen = false
      let visible = new Set<string>()
      try {
        await viewClient.query("BEGIN")
        viewOpen = true
        const proof = await sign(viewClient, { ...gateRequest, idempotencyKey: `${gateRequest.idempotencyKey}-view` }, fixture.turnLease, new Date(), gate)
        if (!await invoke(viewClient, proof)) throw new Error("wait_gate_view_scope_not_created")
        await viewClient.query("SET LOCAL search_path TO applymate_durable_wait_create_read_v1, public, pg_temp")
        const rows = await viewClient.query<{ id: string }>(`SELECT "id" FROM applymate_durable_wait_create_read_v1.agent_events
          WHERE "id"=ANY($1::text[])`, [[registration.rows[0]!.id, graphEvent.rows[0]!.id, orphanEventId, foreignRootEventId,
          foreignRootRegistrationEventId, wrongRootForScopedGateEventId, foreignSessionEventId]])
        visible = new Set(rows.rows.map(row => row.id))
        await viewClient.query("ROLLBACK")
        viewOpen = false
      } finally { try { if (viewOpen) await viewClient.query("ROLLBACK") } finally { viewClient.release() } }
      const removedNegativeBindings = await admin!.query(`DELETE FROM "agent_events" WHERE "id"=ANY($1::text[])`,
        [[foreignRootRegistrationEventId, wrongRootForScopedGateEventId]])
      if (removedNegativeBindings.rowCount !== 2) throw new Error("wait_gate_fixture_negative_binding_cleanup_failed")
      expect(visible.has(registration.rows[0]!.id) && visible.has(graphEvent.rows[0]!.id)).toBe(true)
      expect(!visible.has(orphanEventId) && !visible.has(foreignRootEventId) && !visible.has(foreignRootRegistrationEventId)
        && !visible.has(wrongRootForScopedGateEventId) && !visible.has(foreignSessionEventId)).toBe(true)

      const create = createPgDurableWaitCreateCapability({ pool: capability!, lease: fixture.turnLease, key })
      const createTrace: PendingGateTrace = { entries: [], truncated: false, createStatus: null, matchedCount: null }
      const tracePendingCreate = createPgDurableWaitCreateCapability({
        pool: tracePendingGatePool(capability!, createTrace), lease: fixture.turnLease, key })
      let pending: Awaited<ReturnType<typeof create>>
      try { pending = await tracePendingCreate(gateRequest, gate) }
      catch (error: unknown) {
        const failureClass = error instanceof DurableWaitCreateCapabilityError ? "capability_rejected" : "other"
        throw new Error(`wait_gate_pending_create_diagnostic:${JSON.stringify({ failureClass,
          createStatus: createTrace.createStatus, matchedCount: createTrace.matchedCount,
          queries: createTrace.entries, truncated: createTrace.truncated })}`)
      }
      expect(pending.status === "waiting" && pending.matchedTaskIds.length === 0).toBe(true)
      const pendingRows = await admin!.query<{ status: string; matchedTaskIds: string[] }>(`SELECT "status", "matchedTaskIds"
        FROM "agent_wait_conditions" WHERE "idempotencyKey"=$1`, [gateRequest.idempotencyKey])
      expect(pendingRows.rows).toEqual([{ status: "waiting", matchedTaskIds: [] }])
      const pendingTransition = await capability!.connect()
      try {
        await pendingTransition.query("BEGIN")
        const proof = await sign(pendingTransition, gateRequest, fixture.turnLease, new Date(), gate)
        if (!await invoke(pendingTransition, proof)) throw new Error("wait_gate_pending_replay_unavailable")
        const premature = await pendingTransition.query<{ ready: boolean }>(
          "SELECT public.agent_durable_wait_create_scheduled_gate_ready_v2($1) AS ready", [pending.waitId])
        await pendingTransition.query("COMMIT")
        expect(premature.rows[0]?.ready).toBe(false)
      } catch (error: unknown) {
        await pendingTransition.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally { pendingTransition.release() }
      const stillWaiting = await admin!.query<{ status: string; matchedTaskIds: string[] }>(`SELECT "status", "matchedTaskIds"
        FROM "agent_wait_conditions" WHERE "id"=$1`, [pending.waitId])
      expect(stillWaiting.rows).toEqual([{ status: "waiting", matchedTaskIds: [] }])
      const taskStore = new PgSubagentTaskStore(admin as never), gateTask = await taskStore.get(gateTaskId, fixture.ids.sessionId)
      if (!gateTask) throw new Error("wait_gate_task_missing")
      const ownerId = `wait-gate-child-${suffix}`
      const claimed = await taskStore.claim({ taskId: gateTaskId, sessionId: fixture.ids.sessionId, ownerId,
        policy: policyFromTask(gateTask), now: new Date() })
      if (!claimed) throw new Error("wait_gate_child_claim_missing")
      const preparedJobId = fixture.preparedJobIds[0]
      if (!preparedJobId) throw new Error("wait_gate_prepared_job_missing")
      const question = { status: "question_required", kind: "weak_cover_letter", jobIds: [preparedJobId],
        candidateSetDigest: scheduledGateCandidateSetDigest("weak_cover_letter", [preparedJobId]),
        allowedChoiceIds: ["continue", "review", "skip"] }
      const executor = createScheduledGateChildExecutor({ pool: admin as never,
        fetcher: async () => new Response(JSON.stringify(question), { status: 200, headers: { "content-type": "application/json" } }) })
      const result = await executor({ lease: leaseFor(claimed, ownerId), continuation: undefined })
      expect(result.status === "waiting_for_user" && result.result !== undefined).toBe(true)
      const finished = await taskStore.finish({ taskId: claimed.id, sessionId: claimed.sessionId, ownerId,
        attemptCount: claimed.attemptCount, status: result.status, result: result.result, now: new Date() })
      expect(finished === "waiting_for_user").toBe(true)
      const promoted = await create(gateRequest, gate)
      expect(promoted.status === "ready" && promoted.matchedTaskIds.length === 1 && promoted.matchedTaskIds[0] === gateTaskId).toBe(true)
      const readyRows = await admin!.query<{ status: string; matchedTaskIds: string[] }>(`SELECT "status", "matchedTaskIds"
        FROM "agent_wait_conditions" WHERE "idempotencyKey"=$1`, [gateRequest.idempotencyKey])
      expect(readyRows.rows).toEqual([{ status: "ready", matchedTaskIds: [gateTaskId] }])

      const negatives = [
        { target: foreignRootGateId, idem: `${gateRequest.idempotencyKey}-foreign-root`, sessionId: fixture.ids.sessionId,
          turnId: fixture.ids.turnId, gate: { gateTaskId: foreignRootGateId, requestAttemptCount: 0 } },
        { target: foreignSessionGateId, idem: `${gateRequest.idempotencyKey}-foreign-session`, sessionId: fixture.ids.sessionId,
          turnId: fixture.ids.turnId, gate: { gateTaskId: foreignSessionGateId, requestAttemptCount: 0 } },
        { target: gateTaskId, idem: `${gateRequest.idempotencyKey}-stale-attempt`, sessionId: fixture.ids.sessionId,
          turnId: fixture.ids.turnId, gate: { gateTaskId, requestAttemptCount: 1 } },
      ] as const
      for (const negative of negatives) {
        const rejected = create({ ...gateRequest, sessionId: negative.sessionId, turnId: negative.turnId,
          targetTaskIds: [negative.target], idempotencyKey: negative.idem }, negative.gate)
        await expect(rejected).rejects.toBeInstanceOf(DurableWaitCreateCapabilityError)
      }
      const rejectedWaits = await admin!.query<{ count: number }>(`SELECT count(*)::int AS count FROM "agent_wait_conditions"
        WHERE "idempotencyKey"=ANY($1::text[])`, [negatives.map(value => value.idem)])
      expect(rejectedWaits.rows[0]?.count === 0).toBe(true)
    } finally {
      if (fixtureUserId) await deleteUserFixture(fixtureUserId)
      for (const [name, value] of savedEnv) restoreEnv(name, value)
    }
  }, 120_000)

  it("fails closed when a login can SET ROLE to the owner, including an indirect SET-only path", async () => {
    await admin!.query(`GRANT applymate_durable_wait_create_owner TO ${sqlIdentifier(roles.worker)} WITH INHERIT FALSE, SET TRUE`)
    try {
      expect(await attemptOwnerEscalation(worker!)).toEqual({ keyRead: true, scopeForged: false, waitInserted: true })
      await expect(assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! }))
        .rejects.toBeInstanceOf(DurableWaitCreateConfigError)
      const migrationProbe = new Pool({ connectionString: requiredDatabaseUrl(), max: 1 })
      try { await expect(migrationProbe.query(ddlSql!)).rejects.toThrow() } finally { await migrationProbe.end() }
    } finally { await admin!.query(`REVOKE applymate_durable_wait_create_owner FROM ${sqlIdentifier(roles.worker)}`) }
    expect(await attemptOwnerEscalation(worker!)).toEqual(noOwnerEscalation)
    await assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! })

    await admin!.query(`GRANT applymate_durable_wait_create_owner TO applymate_durable_wait_create WITH INHERIT FALSE, SET TRUE`)
    try {
      expect(await attemptOwnerEscalation(capability!)).toEqual({ keyRead: true, scopeForged: true, waitInserted: true })
      await expect(assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! }))
        .rejects.toBeInstanceOf(DurableWaitCreateConfigError)
    } finally { await admin!.query(`REVOKE applymate_durable_wait_create_owner FROM applymate_durable_wait_create`) }

    await admin!.query(`GRANT applymate_candidate TO applymate_durable_wait_create WITH INHERIT FALSE, SET TRUE`)
    await admin!.query(`GRANT applymate_durable_wait_create_owner TO applymate_candidate WITH INHERIT FALSE, SET TRUE`)
    try {
      expect(await attemptOwnerEscalation(candidate!)).toEqual({ keyRead: true, scopeForged: false, waitInserted: true })
      expect(await attemptOwnerEscalation(capability!)).toEqual({ keyRead: true, scopeForged: true, waitInserted: true })
      await expect(assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! }))
        .rejects.toBeInstanceOf(DurableWaitCreateConfigError)
    } finally {
      await admin!.query(`REVOKE applymate_durable_wait_create_owner FROM applymate_candidate`)
      await admin!.query(`REVOKE applymate_candidate FROM applymate_durable_wait_create`)
    }
    expect(await attemptOwnerEscalation(worker!)).toEqual(noOwnerEscalation)
    expect(await attemptOwnerEscalation(candidate!)).toEqual(noOwnerEscalation)
    expect(await attemptOwnerEscalation(capability!)).toEqual(noOwnerEscalation)
    await assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! })
  }, 15_000)

  it("keeps creation private from candidate and ordinary Worker logins and denies direct table access", async () => {
    const mainFunction = "SELECT * FROM public.agent_durable_wait_create_v1('{}','0000000000000000000000000000000000000000000000000000000000000000')"
    for (const pool of [worker!, candidate!]) {
      const client = await pool.connect()
      try {
        expect(await denied(client, mainFunction)).toBe(true)
        expect(await denied(client, `SELECT "keyMaterial" FROM public.agent_durable_wait_create_key_v1`)).toBe(true)
        expect(await denied(client, `INSERT INTO public.agent_wait_conditions ("id") VALUES ('blocked')`)).toBe(true)
      } finally { client.release() }
    }
    const sourceTables = ["agent_executions", "agent_items", "agent_events", "agent_outbox", "agent_tool_result_references",
      "agent_artifact_version", "agent_artifact"]
    const sourceClient = await capability!.connect()
    try {
      for (const table of sourceTables) expect(await denied(sourceClient, `SELECT * FROM public."${table}" LIMIT 1`)).toBe(true)
      expect(await denied(sourceClient, `CREATE TABLE applymate_durable_wait_create_read_v1.blocked_shadow (id integer)`)).toBe(true)
    }
    finally { sourceClient.release() }
    await admin!.query(`GRANT CREATE ON SCHEMA applymate_durable_wait_create_read_v1 TO ${sqlIdentifier(roles.worker)}`)
    try { await expect(assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! })).rejects.toBeInstanceOf(DurableWaitCreateConfigError) }
    finally { await admin!.query(`REVOKE CREATE ON SCHEMA applymate_durable_wait_create_read_v1 FROM ${sqlIdentifier(roles.worker)}`) }
    const candidateClient = await candidate!.connect()
    try {
      const scope = await candidateClient.query<{ scope: unknown }>(`SELECT public.agent_durable_wait_create_scope_v1() AS scope`)
      expect(scope.rows[0]?.scope === null).toBe(true)
    } finally { candidateClient.release() }
    const capabilityClient = await capability!.connect()
    try {
      const empty = await capabilityClient.query<{ count: number }>(`SELECT count(*)::int AS count
        FROM applymate_durable_wait_create_read_v1.agent_events`)
      expect(empty.rows[0]?.count === 0).toBe(true)
    } finally { capabilityClient.release() }
    for (const pool of [worker!, candidate!, capability!]) {
      expect(await attemptOwnerEscalation(pool)).toEqual(noOwnerEscalation)
    }
  }, 10_000)

  it("fails closed on the legacy transition and installs only the versioned Gate proof", async () => {
    await admin!.query("DROP FUNCTION IF EXISTS public.agent_durable_wait_create_scheduled_gate_ready_v2(text)")
    await admin!.query(`CREATE OR REPLACE FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(p_wait text) RETURNS boolean
      LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT true $$`)
    await admin!.query("ALTER FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(text) OWNER TO applymate_durable_wait_create_owner")
    await admin!.query("REVOKE ALL ON FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(text) FROM PUBLIC")
    await admin!.query("GRANT EXECUTE ON FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(text) TO applymate_durable_wait_create")
    await expect(assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! }))
      .rejects.toBeInstanceOf(DurableWaitCreateConfigError)

    await admin!.query(gateTransitionSql!)
    const versions = await admin!.query<{ legacyExecutable: boolean; currentExecutable: boolean; currentComment: string | null }>(`SELECT
      has_function_privilege('applymate_durable_wait_create', to_regprocedure('public.agent_durable_wait_create_scheduled_gate_ready_v1(text)'), 'EXECUTE') AS "legacyExecutable",
      has_function_privilege('applymate_durable_wait_create', to_regprocedure('public.agent_durable_wait_create_scheduled_gate_ready_v2(text)'), 'EXECUTE') AS "currentExecutable",
      pg_catalog.obj_description(to_regprocedure('public.agent_durable_wait_create_scheduled_gate_ready_v2(text)'), 'pg_proc') AS "currentComment"`)
    expect(versions.rows).toEqual([{ legacyExecutable: false, currentExecutable: true,
      currentComment: "applymate.durable-wait-create.scheduled-gate-terminal-transition.v2" }])
    const readiness = await inspectDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! })
    expect(Object.entries(readiness).filter(([, ready]) => !ready).map(([name]) => name)).toEqual([])
    await expect(assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! })).resolves.toBeUndefined()
  }, 15_000)

  afterAll(async () => {
    await Promise.all([worker?.end(), candidate?.end(), capability?.end()])
    if (admin) {
      if (fixtureCreated) {
        await admin.query(`DELETE FROM public.agent_durable_wait_create_nonce_v1 WHERE "sessionId"=$1`, [ids.session])
        await admin.query(`DELETE FROM "agent_sessions" WHERE "id"=$1`, [ids.session])
        await admin.query(`DELETE FROM "User" WHERE "id"=$1`, [ids.user])
      }
      await admin.query(`DELETE FROM public.agent_durable_wait_create_key_v1 WHERE "keyId"='durable-wait-create-v1'`)
      for (const role of Object.values(roles)) await admin.query(`DROP ROLE IF EXISTS ${sqlIdentifier(role)}`)
      await admin.end()
    }
  })
})

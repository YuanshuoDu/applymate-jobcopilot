import { randomBytes, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import { assertDurableWaitCreatePools, DurableWaitCreateConfigError } from "./durable-wait-create-config.js"
import { createPgDurableWaitCreateCapability, DurableWaitCreateCapabilityError } from "./durable-wait-create-capability.js"
import { signDurableWaitCreateProof, type DurableWaitCreateProofContext } from "./durable-wait-create-proof.js"
import type { TurnLease } from "../turns/lease.js"
import type { DurableWaitInvocation } from "../tools/coordination-types.js"

const CI_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const LOCAL_URL = "postgresql://postgres:postgres@127.0.0.1:55439/durable_wait_schema_20261211"
function testUrl(): string | null {
  if (process.env.CI !== "true" && process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") return null
  const expected = process.env.CI === "true" ? CI_URL : LOCAL_URL
  if (process.env.AGENT_RUNTIME_PG_TEST_URL !== expected || process.env.DATABASE_URL !== expected
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") {
    throw new Error("Durable Wait PostgreSQL acceptance requires the exact disposable database")
  }
  return expected
}
const databaseUrl = testUrl(), describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll("-", "")
const ids = { user: `wait-user-${suffix}`, session: `wait-session-${suffix}`, turn: `wait-turn-${suffix}`,
  root: `wait-root-${suffix}`, target: `wait-target-${suffix}`, step: `wait-step-${suffix}` }
const roles = { worker: `wait_worker_${suffix}`, candidate: `wait_candidate_${suffix}`, capability: `wait_cap_${suffix}` }
const key = randomBytes(32)
let admin: Pool | undefined, worker: Pool | undefined, candidate: Pool | undefined, capability: Pool | undefined
let ddlSql: string | undefined, gateReadSql: string | undefined
let fixtureCreated = false
const lease: TurnLease = { userId: ids.user, sessionId: ids.session, turnId: ids.turn, ownerId: `wait-owner-${suffix}`,
  leaseVersion: 4, leaseStartedAt: new Date(Date.now() - 10_000), leaseExpiresAt: new Date(Date.now() + 300_000) }
const request: DurableWaitInvocation = { userId: ids.user, sessionId: ids.session, turnId: ids.turn, rootTaskId: ids.root,
  taskId: ids.root, stepId: ids.step, targetTaskIds: [ids.target], mode: "all", timeoutMs: 120_000, idempotencyKey: `wait-key-${suffix}` }
function sqlIdentifier(value: string): string {
  if (!/^[a-z0-9_]+$/.test(value)) throw new Error("wait_test_role_name_invalid")
  return `"${value}"`
}
function secretLiteral(value: string): string { return `'${value}'` }
async function createLogin(name: string, password: string, membership?: string): Promise<void> {
  await admin!.query(`CREATE ROLE ${sqlIdentifier(name)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${secretLiteral(password)}`)
  if (membership) await admin!.query(`GRANT ${sqlIdentifier(membership)} TO ${sqlIdentifier(name)}`)
}
function loginUrl(user: string, password: string): string {
  const url = new URL(databaseUrl!)
  url.username = user; url.password = password
  return url.toString()
}
async function sign(client: PoolClient, input: DurableWaitInvocation, activeLease: TurnLease, now = new Date()) {
  const result = await client.query<{ databaseName: string; backendPid: number; transactionId: string }>(
    "SELECT current_database() AS \"databaseName\", pg_backend_pid() AS \"backendPid\", pg_current_xact_id()::text AS \"transactionId\"")
  const row = result.rows[0]
  if (!row) throw new Error("wait_test_context_unavailable")
  return signDurableWaitCreateProof({ request: input, lease: activeLease, key,
    context: { ...row, now } satisfies DurableWaitCreateProofContext })
}
async function invoke(client: PoolClient, proof: { body: string; signature: string }): Promise<boolean> {
  const result = await client.query(`SELECT * FROM public.agent_durable_wait_create_v1($1,$2)`, [proof.body, proof.signature])
  return result.rows.length === 1
}
async function denied(client: PoolClient, query: string, values: readonly unknown[] = []): Promise<boolean> {
  try { await client.query(query, [...values]); return false }
  catch (error: unknown) { return !!error && typeof error === "object" && "code" in error && error.code === "42501" }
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
    admin = new Pool({ connectionString: databaseUrl, max: 4 })
    ddlSql = await readFile(new URL("../../../../../apps/web/prisma/rls/durable-wait-create-capability.sql", import.meta.url), "utf8")
    gateReadSql = await readFile(new URL("../../../../../apps/web/prisma/rls/durable-wait-create-scheduled-gate-read.sql", import.meta.url), "utf8")
    await admin.query(ddlSql)
    await admin.query(gateReadSql)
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

  it("fails closed when a login can SET ROLE to the owner, including an indirect SET-only path", async () => {
    await admin!.query(`GRANT applymate_durable_wait_create_owner TO ${sqlIdentifier(roles.worker)} WITH INHERIT FALSE, SET TRUE`)
    try {
      expect(await attemptOwnerEscalation(worker!)).toEqual({ keyRead: true, scopeForged: false, waitInserted: true })
      await expect(assertDurableWaitCreatePools({ workerPool: worker!, capabilityPool: capability! }))
        .rejects.toBeInstanceOf(DurableWaitCreateConfigError)
      const migrationProbe = new Pool({ connectionString: databaseUrl, max: 1 })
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

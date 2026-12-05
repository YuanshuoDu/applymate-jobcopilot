import { randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"

const DATABASE_NAME = "applymate_agent_brain_ci"
const REDRIVE_FUNCTION_OWNER = "applymate_active_fill_redrive_function_owner"
const REDRIVE_CALLER_ROLE = "applymate_active_fill_redrive_caller"
const REDRIVE_ROUTINE = "public.nominate_active_reviewed_fill_redrive_candidates(text,integer)"
const REDRIVE_NOMINATION_SQL = `SELECT user_id,session_id,turn_id,dispatch_id FROM ${REDRIVE_ROUTINE}($1::text,$2::integer)`
const EXPIRED_ROUTINE = "public.nominate_active_reviewed_fill_expired_turn_candidates(text,timestamptz,integer)"
const EXPIRED_NOMINATION_SQL = `SELECT user_id,session_id,turn_id FROM ${EXPIRED_ROUTINE}($1::text,$2::timestamptz,$3::integer)`
const PENDING_ROUTINE = "public.nominate_active_reviewed_fill_pending_dispatch_candidates(text,timestamptz,integer)"
const PENDING_NOMINATION_SQL = `SELECT user_id,session_id,turn_id,dispatch_id FROM ${PENDING_ROUTINE}($1::text,$2::timestamptz,$3::integer)`
const NOMINATION_ROUTINES = [REDRIVE_ROUTINE, EXPIRED_ROUTINE, PENDING_ROUTINE] as const
const redriveNominationInstaller = readFileSync(new URL(
  "../../../../web/prisma/rls/active-reviewed-fill-redrive-nomination.sql", import.meta.url,
), "utf8")

function dedicatedDisposableUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (process.env.CI !== "true" && !required) return null
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Reviewed Fill role witness needs its dedicated disposable PostgreSQL URL")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}`
    || url.search || url.hash) {
    throw new Error("Reviewed Fill role witness accepts only its named loopback disposable PostgreSQL database")
  }
  return value
}

const databaseUrl = dedicatedDisposableUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll("-", "")
const roles = {
  worker: `lease_review_worker_${suffix}`,
  missing: `lease_review_missing_${suffix}`,
}
const owners = ["owner_a", "owner_b"].map(label => ({
  userId: `lease-review-${label}-${suffix}`,
  sessionId: `lease-review-session-${label}-${suffix}`,
  turnId: `lease-review-turn-${label}-${suffix}`,
  rootTaskId: `lease-review-root-${label}-${suffix}`,
  jobId: `lease-review-job-${label}-${suffix}`,
  applicationTaskId: `lease-review-application-${label}-${suffix}`,
  eventId: `lease-review-event-${label}-${suffix}`,
}))

type OwnerRows = (typeof owners)[number]
type ProjectionRow = Readonly<{
  id: string
  userId: string
  sessionId: string | null
  fillTurnId: string | null
  fillTurnSessionId: string | null
  fillTurnUserId: string | null
}>
type HintRow = Readonly<{ sessionId: string; turnId: string; userId: string; rootTaskId: string }>
type NominationRow = Readonly<{ user_id: string; session_id: string; turn_id: string; dispatch_id: string }>
type ExpiredNominationRow = Readonly<{ user_id: string; session_id: string; turn_id: string }>
type EventRow = Readonly<{ taskId: string; type: string }>

let admin: Pool | undefined
let worker: Pool | undefined
let missingGrant: Pool | undefined
const createdRoles = new Set<string>()
let redriveCandidates: NominationRow[] = []
let rejectedCrossAggregateDispatchId = ""
let expiredCandidates: ExpiredNominationRow[] = []
let pendingCandidates: NominationRow[] = []
let rejectedPendingDispatchIds: string[] = []
let redriveInstallerApplied = false

const OWNER_HINT_SQL = `SELECT session."id" AS "sessionId", turn."id" AS "turnId", session."userId", turn."rootTaskId"
  FROM "agent_sessions" AS session
  JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
  WHERE session."id"=$1 AND turn."id"=$2 LIMIT 2`
const APPLICATION_TASK_SQL = `SELECT "id","userId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId"
  FROM "application_tasks" WHERE "id"=$1 LIMIT 2`
const APPLICATION_EVENT_SQL = `SELECT "taskId","type" FROM "application_task_events" WHERE "taskId"=$1 LIMIT 2`

function sqlState(error: unknown): string | null {
  if (typeof error !== "object" || error === null || Array.isArray(error)) return null
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : null
}

async function seedOwnerRows(owner: OwnerRows): Promise<void> {
  await admin!.query(`INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)`,
    [owner.userId, `${owner.userId}@example.invalid`])
  await admin!.query(`INSERT INTO "Job" ("id","userId","company","role","url","updatedAt")
    VALUES ($1,$2,'Disposable role witness','Read projection','https://example.invalid/fixture',CURRENT_TIMESTAMP)`,
  [owner.jobId, owner.userId])
  await admin!.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","updatedAt")
    VALUES ($1,$2,'Restricted role projection witness','completed','test',CURRENT_TIMESTAMP)`, [owner.sessionId, owner.userId])
  await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","rootTaskId","status","source","input",
      "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","updatedAt")
    VALUES ($1,$2,$3,NULL,'completed','user','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,CURRENT_TIMESTAMP)`,
  [owner.turnId, owner.sessionId, owner.userId])
  await admin!.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth",
      "role","taskType","status","goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","updatedAt")
    VALUES ($1,$2,$3,NULL,NULL,'/root',0,'orchestrator','root','completed','Synthetic role witness',
      '[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,'{}'::jsonb,CURRENT_TIMESTAMP)`,
  [owner.rootTaskId, owner.sessionId, owner.turnId])
  await admin!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId"=$1 WHERE "id"=$1 AND "sessionId"=$2`,
    [owner.rootTaskId, owner.sessionId])
  await admin!.query(`UPDATE "agent_turns" SET "rootTaskId"=$1 WHERE "id"=$2 AND "sessionId"=$3 AND "userId"=$4`,
    [owner.rootTaskId, owner.turnId, owner.sessionId, owner.userId])
  await admin!.query(`INSERT INTO "application_tasks" ("id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId",
      "fillTurnUserId","status","updatedAt") VALUES ($1,$2,$3,$4,$5,$4,$2,'completed',CURRENT_TIMESTAMP)`,
  [owner.applicationTaskId, owner.userId, owner.jobId, owner.sessionId, owner.turnId])
  await admin!.query(`INSERT INTO "application_task_events" ("id","taskId","type","actor","body","data")
    VALUES ($1,$2,'fixture_role_witness','system','Synthetic restricted role projection witness',NULL)`,
  [owner.eventId, owner.applicationTaskId])
}

async function seedRedriveCandidates(): Promise<NominationRow[]> {
  const rows: NominationRow[] = []
  for (const owner of owners) {
    const reclaimId = `lease-review-reclaim-${owner.sessionId}`
    const dispatchId = `lease-review-dispatch-${owner.sessionId}`
    const dispatchKey = `turn-dispatch:${owner.turnId}`
    const dispatchOwnerId = `active-reviewed-fill-recovery:${reclaimId}`
    if (owner === owners[0]) {
      rejectedCrossAggregateDispatchId = `lease-review-a-cross-aggregate-${owner.sessionId}`
      const crossAggregateKey = `turn-dispatch:cross-aggregate:${owner.turnId}`
      const otherSessionId = owners[1]!.sessionId
      await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload","publishedAt")
        VALUES ($1,'agent.turn.dispatch',$2,$3,$4::jsonb,CURRENT_TIMESTAMP)`,
      [rejectedCrossAggregateDispatchId, otherSessionId, crossAggregateKey,
        JSON.stringify({ turnId: owner.turnId, sessionId: owner.sessionId, ownerId: dispatchOwnerId })])
      await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
        VALUES ($1,'agent.reviewed-fill.active-dispatch-link.v1',$2,$3,$4::jsonb)`,
      [`agent-active-reviewed-fill-cross-aggregate-link-${owner.sessionId}`, otherSessionId,
        `active-reviewed-fill-cross-aggregate-link:${owner.sessionId}`,
        JSON.stringify({ dispatchId: rejectedCrossAggregateDispatchId, dispatchKey: crossAggregateKey, dispatchOwnerId })])

      const malformedId = ` ${owner.sessionId}`
      const malformedKey = `turn-dispatch:malformed:${owner.turnId}`
      await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload","publishedAt")
        VALUES ($1,'agent.turn.dispatch',$2,$3,$4::jsonb,CURRENT_TIMESTAMP)`,
      [malformedId, owner.sessionId, malformedKey,
        JSON.stringify({ turnId: owner.turnId, sessionId: owner.sessionId, ownerId: dispatchOwnerId })])
      await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
        VALUES ($1,'agent.reviewed-fill.active-dispatch-link.v1',$2,$3,$4::jsonb)`,
      [`agent-active-reviewed-fill-malformed-link-${owner.sessionId}`, owner.sessionId,
        `active-reviewed-fill-malformed-link:${owner.sessionId}`,
        JSON.stringify({ dispatchId: malformedId, dispatchKey: malformedKey, dispatchOwnerId })])
    }
    await admin!.query(`UPDATE "agent_turns" SET "status"='queued',"source"='user',"executionMode"='canonical_task_graph',
      "leaseOwnerId"=NULL,"leaseStartedAt"=NULL,"leaseExpiresAt"=NULL WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`,
    [owner.turnId, owner.sessionId, owner.userId])
    await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount")
      VALUES ($1,'agent.turn.dispatch',$2,$3,$4::jsonb,CURRENT_TIMESTAMP,2)`,
    [dispatchId, owner.sessionId, dispatchKey, JSON.stringify({ turnId: owner.turnId, sessionId: owner.sessionId, ownerId: dispatchOwnerId })])
    await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,'agent.reviewed-fill.active-dispatch-link.v1',$2,$3,$4::jsonb)`,
    [`agent-active-reviewed-fill-dispatch-link:v1:${reclaimId}`, owner.sessionId,
      `active-reviewed-fill-dispatch-link:v1:${reclaimId}`, JSON.stringify({
        schemaVersion: "agent-harness.v2.active-reviewed-fill-dispatch-link.v1", state: "armed",
        dispatchId, dispatchKey, dispatchOwnerId,
      })])
    rows.push({ user_id: owner.userId, session_id: owner.sessionId, turn_id: owner.turnId, dispatch_id: dispatchId })
  }
  return rows
}

async function seedRecoveryStageCandidates(): Promise<{ expired: ExpiredNominationRow[]; pending: NominationRow[] }> {
  const expired: ExpiredNominationRow[] = [], pending: NominationRow[] = []
  rejectedPendingDispatchIds = []
  for (const owner of owners) {
    const expiredTurnId = `lease-review-expired-${owner.sessionId}`
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","rootTaskId","status","source","executionMode","input",
        "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","leaseOwnerId","leaseStartedAt","leaseExpiresAt","updatedAt")
      VALUES ($1,$2,$3,NULL,'in_progress','user','canonical_task_graph','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,
        'expired-owner',CURRENT_TIMESTAMP-INTERVAL '2 minutes',CURRENT_TIMESTAMP-INTERVAL '1 minute',CURRENT_TIMESTAMP-INTERVAL '2 minutes')`,
    [expiredTurnId, owner.sessionId, owner.userId])
    expired.push({ user_id: owner.userId, session_id: owner.sessionId, turn_id: expiredTurnId })

    const wrongModeTurnId = `lease-review-expired-wrong-mode-${owner.sessionId}`
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","executionMode","input",
        "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","leaseOwnerId","leaseStartedAt","leaseExpiresAt","updatedAt")
      VALUES ($1,$2,$3,'in_progress','automation','legacy_pipeline_adapter','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,
        'expired-owner',CURRENT_TIMESTAMP-INTERVAL '2 minutes',CURRENT_TIMESTAMP-INTERVAL '1 minute',CURRENT_TIMESTAMP-INTERVAL '2 minutes')`,
    [wrongModeTurnId, owner.sessionId, owner.userId])
    const reservedTurnId = `lease-review-expired-reserved-${owner.sessionId}`
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","executionMode","input",
        "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","leaseOwnerId","leaseStartedAt","leaseExpiresAt","updatedAt")
      VALUES ($1,$2,$3,'in_progress','user','canonical_task_graph','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,
        'expired-owner',CURRENT_TIMESTAMP-INTERVAL '2 minutes',CURRENT_TIMESTAMP-INTERVAL '1 minute',CURRENT_TIMESTAMP-INTERVAL '2 minutes')`,
    [reservedTurnId, owner.sessionId, owner.userId])
    await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,'unrelated-topic','unrelated-aggregate',$2,$3::jsonb)`,
    [`lease-review-expired-reserved-${owner.sessionId}`, `turn-dispatch:${reservedTurnId}`,
      JSON.stringify({ ownerId: `active-reviewed-fill-recovery:reserved-${owner.sessionId}` })])

    const pendingTurnId = `lease-review-pending-turn-${owner.sessionId}`
    const dispatchId = `lease-review-pending-dispatch-${owner.sessionId}`
    const dispatchKey = `turn-dispatch:${pendingTurnId}`
    const dispatchOwnerId = `active-reviewed-fill-recovery:pending-${owner.sessionId}`
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","executionMode","input",
        "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","updatedAt")
      VALUES ($1,$2,$3,'queued','user','canonical_task_graph','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,CURRENT_TIMESTAMP)`,
    [pendingTurnId, owner.sessionId, owner.userId])
    await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload","attemptCount")
      VALUES ($1,'agent.turn.dispatch',$2,$3,$4::jsonb,0)`,
    [dispatchId, owner.sessionId, dispatchKey, JSON.stringify({ turnId: pendingTurnId, sessionId: owner.sessionId, ownerId: dispatchOwnerId })])
    await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,'agent.reviewed-fill.active-dispatch-link.v1',$2,$3,$4::jsonb)`,
    [`lease-review-pending-link-${owner.sessionId}`, owner.sessionId, `active-reviewed-fill-dispatch-link:${dispatchId}`,
      JSON.stringify({ dispatchId, dispatchKey, dispatchOwnerId })])
    pending.push({ user_id: owner.userId, session_id: owner.sessionId, turn_id: pendingTurnId, dispatch_id: dispatchId })

    const wrongLinkTurnId = `lease-review-pending-no-link-turn-${owner.sessionId}`
    const wrongLinkId = `lease-review-pending-no-link-${owner.sessionId}`
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","executionMode","input",
        "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","updatedAt")
      VALUES ($1,$2,$3,'queued','user','canonical_task_graph','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,CURRENT_TIMESTAMP)`,
    [wrongLinkTurnId, owner.sessionId, owner.userId])
    await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload","attemptCount")
      VALUES ($1,'agent.turn.dispatch',$2,$3,$4::jsonb,0)`,
    [wrongLinkId, owner.sessionId, `turn-dispatch:${wrongLinkTurnId}`,
      JSON.stringify({ turnId: wrongLinkTurnId, sessionId: owner.sessionId, ownerId: `active-reviewed-fill-recovery:no-link-${owner.sessionId}` })])
    rejectedPendingDispatchIds.push(wrongLinkId)
    if (owner === owners[0]) {
      const crossTurnId = `lease-review-pending-cross-turn-${owner.sessionId}`
      const crossDispatchId = `lease-review-pending-cross-${owner.sessionId}`
      const otherSessionId = owners[1]!.sessionId
      const crossDispatchKey = `turn-dispatch:${crossTurnId}`
      const crossOwnerId = `active-reviewed-fill-recovery:cross-${owner.sessionId}`
      await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","executionMode","input",
          "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","updatedAt")
        VALUES ($1,$2,$3,'queued','user','canonical_task_graph','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,CURRENT_TIMESTAMP)`,
      [crossTurnId, owner.sessionId, owner.userId])
      await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload","attemptCount")
        VALUES ($1,'agent.turn.dispatch',$2,$3,$4::jsonb,0)`,
      [crossDispatchId, otherSessionId, crossDispatchKey,
        JSON.stringify({ turnId: crossTurnId, sessionId: owner.sessionId, ownerId: crossOwnerId })])
      await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
        VALUES ($1,'agent.reviewed-fill.active-dispatch-link.v1',$2,$3,$4::jsonb)`,
      [`lease-review-pending-cross-link-${owner.sessionId}`, otherSessionId, `active-reviewed-fill-dispatch-link:${crossDispatchId}`,
        JSON.stringify({ dispatchId: crossDispatchId, dispatchKey: crossDispatchKey, dispatchOwnerId: crossOwnerId })])
      rejectedPendingDispatchIds.push(crossDispatchId)
    }
  }
  return { expired, pending }
}

async function createLoginRole(roleName: string, password: string, omitFillTurnUserGrant: boolean, inherit = false): Promise<void> {
  await admin!.query(`CREATE ROLE "${roleName}" LOGIN ${inherit ? "INHERIT" : "NOINHERIT"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
    CONNECTION LIMIT 2 PASSWORD '${password}'`)
  createdRoles.add(roleName)
  await admin!.query(`GRANT USAGE ON SCHEMA public TO "${roleName}"`)
  await admin!.query(`GRANT EXECUTE ON FUNCTION public.app_current_user_id() TO "${roleName}"`)
  await admin!.query(`GRANT SELECT ("id","userId") ON public."agent_sessions" TO "${roleName}"`)
  await admin!.query(`GRANT SELECT ("id","sessionId","userId","rootTaskId") ON public."agent_turns" TO "${roleName}"`)
  const applicationTaskColumns = omitFillTurnUserGrant
    ? `"id","userId","sessionId","fillTurnId","fillTurnSessionId"`
    : `"id","userId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId"`
  await admin!.query(`GRANT SELECT (${applicationTaskColumns}) ON public."application_tasks" TO "${roleName}"`)
  await admin!.query(`GRANT SELECT ("taskId","type") ON public."application_task_events" TO "${roleName}"`)
}

function loginUrl(roleName: string, password: string): string {
  const url = new URL(databaseUrl!)
  url.username = roleName
  url.password = password
  return url.toString()
}

async function withClient<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try { return await action(client) } finally { client.release() }
}

async function withTenant<T>(pool: Pool, userId: string, action: (client: PoolClient) => Promise<T>): Promise<T> {
  return withClient(pool, async client => {
    await client.query("BEGIN")
    try {
      await client.query("SELECT set_config('app.user_id',$1,true)", [userId])
      const result = await action(client)
      await client.query("COMMIT")
      return result
    } catch (error: unknown) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    }
  })
}

async function expectedPermissionFailure(client: PoolClient, sql: string, values: readonly unknown[]): Promise<string | null> {
  await client.query("SAVEPOINT expected_permission_failure")
  try {
    await client.query(sql, [...values])
    await client.query("ROLLBACK TO SAVEPOINT expected_permission_failure")
    await client.query("RELEASE SAVEPOINT expected_permission_failure")
    return null
  } catch (error: unknown) {
    const code = sqlState(error)
    await client.query("ROLLBACK TO SAVEPOINT expected_permission_failure")
    await client.query("RELEASE SAVEPOINT expected_permission_failure")
    return code
  }
}

describeWithPostgres("reviewed Fill private read projection on a restricted disposable Worker login", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl!, max: 3, connectionTimeoutMillis: 2_000, query_timeout: 10_000 })
    const identity = await admin.query<{ database: string; currentUser: string }>(
      "SELECT current_database() AS database, current_user AS \"currentUser\"")
    if (identity.rows[0]?.database !== DATABASE_NAME || identity.rows[0]?.currentUser !== "postgres") {
      throw new Error("Reviewed Fill role fixture reached an unexpected disposable database identity")
    }
    const rls = await admin.query<{ relation: string; enabled: boolean }>(`SELECT relation.relname AS relation, relation.relrowsecurity AS enabled
      FROM pg_class AS relation JOIN pg_namespace AS namespace ON namespace.oid=relation.relnamespace
      WHERE namespace.nspname='public' AND relation.relname=ANY($1::text[])
      ORDER BY relation.relname`, [["agent_outbox", "agent_sessions", "agent_turns", "application_tasks", "application_task_events"]])
    expect(rls.rows).toEqual(["agent_outbox", "agent_sessions", "agent_turns", "application_task_events", "application_tasks"].map(relation => ({
      relation, enabled: true,
    })))
    await Promise.all(owners.map(seedOwnerRows))
    redriveCandidates = await seedRedriveCandidates()
    const recoveryCandidates = await seedRecoveryStageCandidates()
    expiredCandidates = recoveryCandidates.expired
    pendingCandidates = recoveryCandidates.pending

    const workerPassword = randomBytes(32).toString("hex")
    const missingPassword = randomBytes(32).toString("hex")
    await createLoginRole(roles.worker, workerPassword, false, true)
    await createLoginRole(roles.missing, missingPassword, true)
    await admin.query(redriveNominationInstaller)
    redriveInstallerApplied = true
    const unassigned = await admin.query<{ memberCount: string }>(`SELECT count(*)::text AS "memberCount"
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS capability ON capability.oid=membership.roleid
      WHERE capability.rolname=$1`, [REDRIVE_CALLER_ROLE])
    expect(unassigned.rows).toEqual([{ memberCount: "0" }])
    await admin.query(`GRANT "${REDRIVE_CALLER_ROLE}" TO "${roles.worker}"`)
    const workerRole = await admin.query<{ canLogin: boolean; superuser: boolean; bypassRls: boolean }>(
      `SELECT rolcanlogin AS "canLogin", rolsuper AS superuser, rolbypassrls AS "bypassRls" FROM pg_roles WHERE rolname=$1`,
    [roles.worker])
    const missingRole = await admin.query<{ canLogin: boolean; superuser: boolean; bypassRls: boolean }>(
      `SELECT rolcanlogin AS "canLogin", rolsuper AS superuser, rolbypassrls AS "bypassRls" FROM pg_roles WHERE rolname=$1`,
    [roles.missing])
    expect(workerRole.rows).toEqual([{ canLogin: true, superuser: false, bypassRls: false }])
    expect(missingRole.rows).toEqual([{ canLogin: true, superuser: false, bypassRls: false }])
    worker = new Pool({ connectionString: loginUrl(roles.worker, workerPassword), max: 1, connectionTimeoutMillis: 2_000, query_timeout: 8_000 })
    missingGrant = new Pool({ connectionString: loginUrl(roles.missing, missingPassword), max: 1, connectionTimeoutMillis: 2_000, query_timeout: 8_000 })
  }, 20_000)

  afterAll(async () => {
    let cleanupFailed = false
    try { await worker?.end() } catch { cleanupFailed = true }
    try { await missingGrant?.end() } catch { cleanupFailed = true }
    if (!admin) {
      if (cleanupFailed) throw new Error("reviewed_fill_role_fixture_cleanup_failed")
      return
    }
    if (redriveInstallerApplied && createdRoles.has(roles.worker)) {
      try { await admin.query(`REVOKE "${REDRIVE_CALLER_ROLE}" FROM "${roles.worker}"`) } catch { cleanupFailed = true }
    }
    for (const roleName of createdRoles) {
      try { await admin.query(`DROP OWNED BY "${roleName}"`) } catch { cleanupFailed = true }
      try { await admin.query(`DROP ROLE IF EXISTS "${roleName}"`) } catch { cleanupFailed = true }
    }
    try { await admin.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=ANY($1::text[])`, [owners.map(owner => owner.sessionId)]) }
    catch { cleanupFailed = true }
    if (redriveInstallerApplied) {
      try { await admin.query(`DROP FUNCTION IF EXISTS ${REDRIVE_ROUTINE}`) } catch { cleanupFailed = true }
      try { await admin.query(`DROP FUNCTION IF EXISTS ${EXPIRED_ROUTINE}`) } catch { cleanupFailed = true }
      try { await admin.query(`DROP FUNCTION IF EXISTS ${PENDING_ROUTINE}`) } catch { cleanupFailed = true }
      for (const roleName of [REDRIVE_CALLER_ROLE, REDRIVE_FUNCTION_OWNER]) {
        try { await admin.query(`DROP OWNED BY "${roleName}"`) } catch { cleanupFailed = true }
        try { await admin.query(`DROP ROLE IF EXISTS "${roleName}"`) } catch { cleanupFailed = true }
      }
    }
    try { await admin.query(`DELETE FROM "User" WHERE "id"=ANY($1::text[])`, [owners.map(owner => owner.userId)]) }
    catch { cleanupFailed = true }
    try { await admin.end() } catch { cleanupFailed = true }
    if (cleanupFailed) throw new Error("reviewed_fill_role_fixture_cleanup_failed")
  })

  it("requires a tenant GUC for the owner hint and exposes exact task/event projections only to that owner", async () => {
    const [owner, foreign] = owners as [OwnerRows, OwnerRows]
    const noTenantHint = await withClient(worker!, client => client.query<HintRow>(OWNER_HINT_SQL, [owner.sessionId, owner.turnId]))
    expect(noTenantHint.rows).toEqual([])

    const ownerHint = await withTenant(worker!, owner.userId, async client => {
      const posture = await client.query<{ currentUser: string; sessionUser: string; rlsActive: boolean }>(`SELECT
        current_user AS "currentUser", session_user AS "sessionUser", row_security_active('public."agent_turns"'::regclass) AS "rlsActive"`)
      expect(posture.rows).toEqual([{ currentUser: roles.worker, sessionUser: roles.worker, rlsActive: true }])
      const hint = await client.query<HintRow>(OWNER_HINT_SQL, [owner.sessionId, owner.turnId])
      const foreignHint = await client.query<HintRow>(OWNER_HINT_SQL, [foreign.sessionId, foreign.turnId])
      expect(foreignHint.rows).toEqual([])

      const task = await client.query<ProjectionRow>(APPLICATION_TASK_SQL, [owner.applicationTaskId])
      const foreignTask = await client.query<ProjectionRow>(APPLICATION_TASK_SQL, [foreign.applicationTaskId])
      expect(foreignTask.rows).toEqual([])
      const events = await client.query<EventRow>(APPLICATION_EVENT_SQL, [owner.applicationTaskId])
      const foreignEvents = await client.query<EventRow>(APPLICATION_EVENT_SQL, [foreign.applicationTaskId])
      expect(foreignEvents.rows).toEqual([])
      expect(task.rows).toEqual([{
        id: owner.applicationTaskId, userId: owner.userId, sessionId: owner.sessionId,
        fillTurnId: owner.turnId, fillTurnSessionId: owner.sessionId, fillTurnUserId: owner.userId,
      }])
      expect(events.rows).toEqual([{ taskId: owner.applicationTaskId, type: "fixture_role_witness" }])
      return hint
    })
    expect(ownerHint.rows).toEqual([{ sessionId: owner.sessionId, turnId: owner.turnId, userId: owner.userId, rootTaskId: owner.rootTaskId }])

    await expect(withTenant(worker!, foreign.userId, async client => {
      const task = await client.query<ProjectionRow>(APPLICATION_TASK_SQL, [foreign.applicationTaskId])
      const events = await client.query<EventRow>(APPLICATION_EVENT_SQL, [foreign.applicationTaskId])
      return { tasks: task.rows, events: events.rows }
    })).resolves.toEqual({
      tasks: [{ id: foreign.applicationTaskId, userId: foreign.userId, sessionId: foreign.sessionId,
        fillTurnId: foreign.turnId, fillTurnSessionId: foreign.sessionId, fillTurnUserId: foreign.userId }],
      events: [{ taskId: foreign.applicationTaskId, type: "fixture_role_witness" }],
    })
  }, 15_000)

  it("fails closed when the restricted login lacks one required projected column", async () => {
    const [owner] = owners as [OwnerRows, OwnerRows]
    const error = await withTenant(missingGrant!, owner.userId,
      client => expectedPermissionFailure(client, APPLICATION_TASK_SQL, [owner.applicationTaskId]))
    expect(error).toBe("42501")
  })

  it("cannot read event body or payload outside the narrow task/type projection", async () => {
    const [owner] = owners as [OwnerRows, OwnerRows]
    const error = await withTenant(worker!, owner.userId, client => expectedPermissionFailure(client,
      `SELECT "body","data" FROM "application_task_events" WHERE "taskId"=$1`, [owner.applicationTaskId]))
    expect(error).toBe("42501")
  })

  it("nominates only bounded cross-owner IDs through a closed definer and requires test-only caller membership", async () => {
    const posture = await withClient(worker!, client => client.query<{ currentUser: string; userId: string | null; rlsActive: boolean }>(`SELECT
      current_user AS "currentUser", current_setting('app.user_id',true) AS "userId",
      row_security_active('public.agent_outbox'::regclass) AS "rlsActive"`))
    expect(posture.rows).toEqual([{ currentUser: roles.worker, userId: null, rlsActive: true }])

    const ordered = [...redriveCandidates].sort((left, right) => left.dispatch_id < right.dispatch_id ? -1 : 1)
    const first = await withClient(worker!, client => client.query<NominationRow>(REDRIVE_NOMINATION_SQL, [null, 1]))
    expect(first.rows).toEqual([ordered[0]])
    expect(Object.keys(first.rows[0]!).sort()).toEqual(["dispatch_id", "session_id", "turn_id", "user_id"])
    const second = await withClient(worker!, client => client.query<NominationRow>(REDRIVE_NOMINATION_SQL, [first.rows[0]!.dispatch_id, 1]))
    expect(second.rows).toEqual([ordered[1]])
    expect([first.rows[0]?.dispatch_id, second.rows[0]?.dispatch_id]).not.toContain(rejectedCrossAggregateDispatchId)
    await expect(withClient(worker!, client => client.query(REDRIVE_NOMINATION_SQL, [second.rows[0]!.dispatch_id, 1])))
      .resolves.toMatchObject({ rows: [] })
    for (const [cursor, size] of [[null, 0], [null, 51], [" ", 1], ["x".repeat(513), 1]] as const) {
      await expect(withClient(worker!, client => client.query(REDRIVE_NOMINATION_SQL, [cursor, size])))
        .rejects.toMatchObject({ code: "22023" })
    }

    const [owner, foreign] = owners as [OwnerRows, OwnerRows]
    await expect(withTenant(worker!, owner.userId, async client => {
      const row = await client.query(OWNER_HINT_SQL, [foreign.sessionId, foreign.turnId])
      return row.rows
    })).resolves.toEqual([])
    await expect(withClient(worker!, client => client.query(`SELECT "payload" FROM "agent_outbox" LIMIT 1`)))
      .rejects.toMatchObject({ code: "42501" })
    await expect(withClient(missingGrant!, client => client.query(REDRIVE_NOMINATION_SQL, [null, 1])))
      .rejects.toMatchObject({ code: "42501" })

    const routine = await admin!.query<{ owner: string; securityDefiner: boolean; config: string[] }>(`SELECT
      pg_catalog.pg_get_userbyid(proowner) AS owner, prosecdef AS "securityDefiner", proconfig AS config
      FROM pg_catalog.pg_proc WHERE oid=pg_catalog.to_regprocedure($1)`, [REDRIVE_ROUTINE])
    expect(routine.rows).toHaveLength(1)
    expect(routine.rows[0]?.owner).toBe(REDRIVE_FUNCTION_OWNER)
    expect(routine.rows[0]?.securityDefiner).toBe(true)
    expect(routine.rows[0]?.config).toEqual(expect.arrayContaining(["search_path=pg_catalog, pg_temp", "row_security=off"]))

    const roleState = await admin!.query<{ name: string; login: boolean; superuser: boolean; bypassRls: boolean; inherit: boolean }>(`SELECT
      rolname AS name, rolcanlogin AS login, rolsuper AS superuser, rolbypassrls AS "bypassRls", rolinherit AS inherit
      FROM pg_catalog.pg_roles WHERE rolname=ANY($1::text[]) ORDER BY rolname`, [[REDRIVE_CALLER_ROLE, REDRIVE_FUNCTION_OWNER]])
    expect(roleState.rows).toEqual([
      { name: REDRIVE_CALLER_ROLE, login: false, superuser: false, bypassRls: false, inherit: false },
      { name: REDRIVE_FUNCTION_OWNER, login: false, superuser: false, bypassRls: true, inherit: false },
    ])
    const membership = await admin!.query<{ member: string }>(`SELECT member.rolname AS member
      FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS capability ON capability.oid=membership.roleid
      JOIN pg_catalog.pg_roles AS member ON member.oid=membership.member
      WHERE capability.rolname=$1 ORDER BY member.rolname`, [REDRIVE_CALLER_ROLE])
    expect(membership.rows).toEqual([{ member: roles.worker }])
    const rights = await admin!.query<{ relation: string; tableSelect: boolean; tableWrite: boolean; schemaCreate: boolean }>(`SELECT
      relation.relname AS relation, pg_catalog.has_table_privilege($1,relation.oid,'SELECT') AS "tableSelect",
      pg_catalog.has_table_privilege($1,relation.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS "tableWrite",
      pg_catalog.has_schema_privilege($1,'public','CREATE') AS "schemaCreate"
      FROM pg_catalog.pg_class AS relation JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid=relation.relnamespace
      WHERE namespace.nspname='public' AND relation.relname=ANY($2::text[]) ORDER BY relation.relname`,
    [REDRIVE_FUNCTION_OWNER, ["agent_outbox", "agent_sessions", "agent_turns"]])
    expect(rights.rows).toEqual(["agent_outbox", "agent_sessions", "agent_turns"].map(relation => ({
      relation, tableSelect: false, tableWrite: false, schemaCreate: false,
    })))
    const columnRights = await admin!.query<{ relation: string; column: string; readable: boolean }>(`SELECT
      relation.relname AS relation, attribute.attname AS column,
      pg_catalog.has_column_privilege($1,relation.oid,attribute.attnum,'SELECT') AS readable
      FROM pg_catalog.pg_class AS relation JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid=relation.relnamespace
      JOIN pg_catalog.pg_attribute AS attribute ON attribute.attrelid=relation.oid
      WHERE namespace.nspname='public' AND relation.relname=ANY($2::text[])
        AND attribute.attnum>0 AND NOT attribute.attisdropped ORDER BY relation.relname,attribute.attname`,
    [REDRIVE_FUNCTION_OWNER, ["agent_outbox", "agent_sessions", "agent_turns"]])
    const grantedColumns = columnRights.rows.filter(row => row.readable).map(row => `${row.relation}.${row.column}`).sort()
    expect(grantedColumns).toEqual([
      "agent_outbox.aggregateId", "agent_outbox.id", "agent_outbox.idempotencyKey", "agent_outbox.publishedAt",
      "agent_outbox.payload", "agent_outbox.topic", "agent_sessions.id", "agent_sessions.status", "agent_sessions.userId",
      "agent_turns.executionMode", "agent_turns.id", "agent_turns.leaseExpiresAt", "agent_turns.leaseOwnerId",
      "agent_turns.leaseStartedAt", "agent_turns.sessionId", "agent_turns.source", "agent_turns.status", "agent_turns.userId",
    ].sort())
    const callerTableAccess = await admin!.query<{ table: string; selectable: boolean; writable: boolean }>(`SELECT
      relation.relname AS table, pg_catalog.has_table_privilege($1,relation.oid,'SELECT')
        OR pg_catalog.has_any_column_privilege($1,relation.oid,'SELECT') AS selectable,
      pg_catalog.has_table_privilege($1,relation.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR pg_catalog.has_any_column_privilege($1,relation.oid,'INSERT,UPDATE,REFERENCES') AS writable
      FROM pg_catalog.pg_class AS relation JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid=relation.relnamespace
      WHERE namespace.nspname='public' AND relation.relname=ANY($2::text[]) ORDER BY relation.relname`,
    [REDRIVE_CALLER_ROLE, ["agent_outbox", "agent_sessions", "agent_turns"]])
    expect(callerTableAccess.rows).toEqual(["agent_outbox", "agent_sessions", "agent_turns"].map(table => ({
      table, selectable: false, writable: false,
    })))
    const acl = await admin!.query<{ grantee: string | null; privilege: string }>(`SELECT role.rolname AS grantee, acl.privilege_type AS privilege
      FROM pg_catalog.pg_proc AS routine
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(routine.proacl,pg_catalog.acldefault('f',routine.proowner))) AS acl
      LEFT JOIN pg_catalog.pg_roles AS role ON role.oid=acl.grantee
      WHERE routine.oid=pg_catalog.to_regprocedure($1) ORDER BY grantee NULLS FIRST, privilege`, [REDRIVE_ROUTINE])
    expect(acl.rows.some(row => row.grantee === null)).toBe(false)
    expect(acl.rows.every(row => [REDRIVE_CALLER_ROLE, REDRIVE_FUNCTION_OWNER].includes(row.grantee ?? "")
      && row.privilege === "EXECUTE")).toBe(true)
    expect(acl.rows.some(row => row.grantee === REDRIVE_CALLER_ROLE)).toBe(true)
  }, 15_000)

  it("paginates expired and pending identity nominations across owners without exposing row content", async () => {
    const posture = await withClient(worker!, client => client.query<{ userId: string | null; rlsActive: boolean }>(`SELECT
      current_setting('app.user_id',true) AS "userId", row_security_active('public.agent_turns'::regclass) AS "rlsActive"`))
    expect(posture.rows).toEqual([{ userId: null, rlsActive: true }])

    const expiredOrder = [...expiredCandidates].sort((a, b) => a.turn_id < b.turn_id ? -1 : a.turn_id > b.turn_id ? 1 : 0)
    const cutoff = new Date("2099-01-01T00:00:00.000Z")
    const lateExpiredTurnId = `lease-review-expired-late-${suffix}`
    const lateExpiredCreatedAt = new Date("2100-01-01T00:00:00.000Z")
    const lateExpiredOwner = owners[0]!
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","executionMode","input",
        "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","leaseOwnerId","leaseStartedAt","leaseExpiresAt","updatedAt","createdAt")
      VALUES ($1,$2,$3,'in_progress','user','canonical_task_graph','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,
        'expired-owner',TIMESTAMPTZ '2000-01-01',TIMESTAMPTZ '2000-01-01',$4,$4)`,
    [lateExpiredTurnId, lateExpiredOwner.sessionId, lateExpiredOwner.userId, lateExpiredCreatedAt])
    const expiredFirst = await withClient(worker!, client => client.query<ExpiredNominationRow>(EXPIRED_NOMINATION_SQL, [null, cutoff, 1]))
    expect(expiredFirst.rows).toEqual([expiredOrder[0]])
    expect(Object.keys(expiredFirst.rows[0]!).sort()).toEqual(["session_id", "turn_id", "user_id"])
    const expiredSecond = await withClient(worker!, client => client.query<ExpiredNominationRow>(EXPIRED_NOMINATION_SQL,
      [expiredFirst.rows[0]!.turn_id, cutoff, 1]))
    expect(expiredSecond.rows).toEqual([expiredOrder[1]])
    await expect(withClient(worker!, client => client.query(EXPIRED_NOMINATION_SQL, [expiredSecond.rows[0]!.turn_id, cutoff, 1])))
      .resolves.toMatchObject({ rows: [] })
    const nextExpiredCycle = await withClient(worker!, client => client.query<ExpiredNominationRow>(EXPIRED_NOMINATION_SQL,
      [null, new Date("2101-01-01T00:00:00.000Z"), 50]))
    expect(nextExpiredCycle.rows).toEqual(expect.arrayContaining([expect.objectContaining({ turn_id: lateExpiredTurnId })]))

    const scanStartedAt = new Date("2099-01-01T00:00:00.000Z")
    const lateTurnId = `lease-review-pending-late-turn-${suffix}`
    const lateDispatchId = `lease-review-pending-late-dispatch-${suffix}`
    const lateOwner = `active-reviewed-fill-recovery:late-${suffix}`
    const lateCreatedAt = new Date("2100-01-01T00:00:00.000Z")
    const lateOwnerRow = owners[0]!
    const lateKey = `turn-dispatch:${lateTurnId}`
    await admin!.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","executionMode","input",
        "modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot","updatedAt","createdAt")
      VALUES ($1,$2,$3,'queued','user','canonical_task_graph','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,$4,$4)`,
    [lateTurnId, lateOwnerRow.sessionId, lateOwnerRow.userId, lateCreatedAt])
    await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload","attemptCount","createdAt")
      VALUES ($1,'agent.turn.dispatch',$2,$3,$4::jsonb,0,$5)`,
    [lateDispatchId, lateOwnerRow.sessionId, lateKey,
      JSON.stringify({ turnId: lateTurnId, sessionId: lateOwnerRow.sessionId, ownerId: lateOwner }), lateCreatedAt])
    await admin!.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,'agent.reviewed-fill.active-dispatch-link.v1',$2,$3,$4::jsonb)`,
    [`lease-review-pending-late-link-${suffix}`, lateOwnerRow.sessionId, `active-reviewed-fill-dispatch-link:${lateDispatchId}`,
      JSON.stringify({ dispatchId: lateDispatchId, dispatchKey: lateKey, dispatchOwnerId: lateOwner })])

    const pendingOrder = [...pendingCandidates].sort((a, b) => a.dispatch_id < b.dispatch_id ? -1 : a.dispatch_id > b.dispatch_id ? 1 : 0)
    const pendingFirst = await withClient(worker!, client => client.query<NominationRow>(PENDING_NOMINATION_SQL, [null, scanStartedAt, 1]))
    expect(pendingFirst.rows).toEqual([pendingOrder[0]])
    expect(Object.keys(pendingFirst.rows[0]!).sort()).toEqual(["dispatch_id", "session_id", "turn_id", "user_id"])
    const pendingSecond = await withClient(worker!, client => client.query<NominationRow>(PENDING_NOMINATION_SQL,
      [pendingFirst.rows[0]!.dispatch_id, scanStartedAt, 1]))
    expect(pendingSecond.rows).toEqual([pendingOrder[1]])
    await expect(withClient(worker!, client => client.query(PENDING_NOMINATION_SQL,
      [pendingSecond.rows[0]!.dispatch_id, scanStartedAt, 1])))
      .resolves.toMatchObject({ rows: [] })
    const nextCycle = await withClient(worker!, client => client.query<NominationRow>(PENDING_NOMINATION_SQL,
      [null, new Date("2101-01-01T00:00:00.000Z"), 50]))
    expect(nextCycle.rows).toEqual(expect.arrayContaining([expect.objectContaining({ dispatch_id: lateDispatchId })]))
    const nominatedExpiredIds = [...expiredFirst.rows, ...expiredSecond.rows].map(row => row.turn_id)
    const excludedExpiredIds = owners.flatMap(owner => [
      `lease-review-expired-wrong-mode-${owner.sessionId}`, `lease-review-expired-reserved-${owner.sessionId}`,
    ])
    expect(nominatedExpiredIds).not.toEqual(expect.arrayContaining(excludedExpiredIds))
    const nominatedPendingIds = [...pendingFirst.rows, ...pendingSecond.rows].map(row => row.dispatch_id)
    expect(nominatedPendingIds).not.toEqual(expect.arrayContaining(rejectedPendingDispatchIds))

    for (const [sql, args] of [
      [EXPIRED_NOMINATION_SQL, [null, cutoff, 0]], [EXPIRED_NOMINATION_SQL, [null, cutoff, 51]],
      [EXPIRED_NOMINATION_SQL, [" ", cutoff, 1]], [EXPIRED_NOMINATION_SQL, ["x".repeat(513), cutoff, 1]],
      [PENDING_NOMINATION_SQL, [null, null, 1]], [PENDING_NOMINATION_SQL, [null, scanStartedAt, 0]],
      [PENDING_NOMINATION_SQL, [null, scanStartedAt, 51]],
      [PENDING_NOMINATION_SQL, [" ", scanStartedAt, 1]], [PENDING_NOMINATION_SQL, ["x".repeat(513), scanStartedAt, 1]],
    ] as const) {
      await expect(withClient(worker!, client => client.query(sql, [...args]))).rejects.toMatchObject({ code: "22023" })
    }
    await expect(withClient(worker!, client => client.query(EXPIRED_NOMINATION_SQL, [null, cutoff, 1])))
      .resolves.toMatchObject({ rows: expect.arrayContaining([expiredOrder[0]]) })

    await expect(withClient(missingGrant!, client => client.query(EXPIRED_NOMINATION_SQL, [null, cutoff, 1])))
      .rejects.toMatchObject({ code: "42501" })
    await expect(withClient(missingGrant!, client => client.query(PENDING_NOMINATION_SQL, [null, scanStartedAt, 1])))
      .rejects.toMatchObject({ code: "42501" })
    await expect(withClient(worker!, client => client.query(`SELECT "payload" FROM "agent_outbox" LIMIT 1`)))
      .rejects.toMatchObject({ code: "42501" })
    await expect(withClient(worker!, client => client.query(`SELECT "createdAt" FROM "agent_outbox" LIMIT 1`)))
      .rejects.toMatchObject({ code: "42501" })

    const definitions = await admin!.query<{ name: string; owner: string; securityDefiner: boolean; config: string[] }>(`SELECT
      procedure.proname AS name, pg_catalog.pg_get_userbyid(procedure.proowner) AS owner,
      procedure.prosecdef AS "securityDefiner", procedure.proconfig AS config
      FROM pg_catalog.pg_proc AS procedure WHERE procedure.oid IN (
        pg_catalog.to_regprocedure($1),pg_catalog.to_regprocedure($2),pg_catalog.to_regprocedure($3)) ORDER BY name`,
    [REDRIVE_ROUTINE, EXPIRED_ROUTINE, PENDING_ROUTINE])
    expect(definitions.rows).toHaveLength(3)
    for (const definition of definitions.rows) {
      expect(definition.owner).toBe(REDRIVE_FUNCTION_OWNER)
      expect(definition.securityDefiner).toBe(true)
      expect(definition.config).toEqual(expect.arrayContaining(["search_path=pg_catalog, pg_temp", "row_security=off"]))
    }
    const acl = await admin!.query<{ name: string; grantee: string | null; privilege: string }>(`SELECT
      procedure.proname AS name, role.rolname AS grantee, privilege.privilege_type AS privilege
      FROM pg_catalog.pg_proc AS procedure
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(procedure.proacl,pg_catalog.acldefault('f',procedure.proowner))) AS privilege
      LEFT JOIN pg_catalog.pg_roles AS role ON role.oid=privilege.grantee
      WHERE procedure.oid IN (pg_catalog.to_regprocedure($1),pg_catalog.to_regprocedure($2),pg_catalog.to_regprocedure($3))
      ORDER BY name,grantee NULLS FIRST,privilege`, [REDRIVE_ROUTINE, EXPIRED_ROUTINE, PENDING_ROUTINE])
    expect(acl.rows).toHaveLength(6)
    expect(acl.rows.every(row => [REDRIVE_CALLER_ROLE, REDRIVE_FUNCTION_OWNER].includes(row.grantee ?? "")
      && row.privilege === "EXECUTE")).toBe(true)
    expect(acl.rows.some(row => row.grantee === null)).toBe(false)
    expect(acl.rows.filter(row => row.grantee === REDRIVE_CALLER_ROLE).map(row => row.name).sort()).toEqual([
      "nominate_active_reviewed_fill_expired_turn_candidates",
      "nominate_active_reviewed_fill_pending_dispatch_candidates",
      "nominate_active_reviewed_fill_redrive_candidates",
    ])
    expect(NOMINATION_ROUTINES).toHaveLength(3)
  }, 15_000)
})

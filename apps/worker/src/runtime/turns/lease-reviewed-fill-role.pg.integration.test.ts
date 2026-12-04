import { randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"

const DATABASE_NAME = "applymate_agent_brain_ci"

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
type EventRow = Readonly<{ taskId: string; type: string }>

let admin: Pool | undefined
let worker: Pool | undefined
let missingGrant: Pool | undefined
const createdRoles = new Set<string>()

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

async function createLoginRole(roleName: string, password: string, omitFillTurnUserGrant: boolean): Promise<void> {
  await admin!.query(`CREATE ROLE "${roleName}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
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
      ORDER BY relation.relname`, [["agent_sessions", "agent_turns", "application_tasks", "application_task_events"]])
    expect(rls.rows).toEqual(["agent_sessions", "agent_turns", "application_task_events", "application_tasks"].map(relation => ({
      relation, enabled: true,
    })))
    await Promise.all(owners.map(seedOwnerRows))

    const workerPassword = randomBytes(32).toString("hex")
    const missingPassword = randomBytes(32).toString("hex")
    await createLoginRole(roles.worker, workerPassword, false)
    await createLoginRole(roles.missing, missingPassword, true)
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
    for (const roleName of createdRoles) {
      try { await admin.query(`DROP OWNED BY "${roleName}"`) } catch { cleanupFailed = true }
      try { await admin.query(`DROP ROLE IF EXISTS "${roleName}"`) } catch { cleanupFailed = true }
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
})

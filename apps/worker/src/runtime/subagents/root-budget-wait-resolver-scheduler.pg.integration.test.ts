import { randomUUID } from "node:crypto"

import { Pool, type PoolClient } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { RootBudgetWaitPool } from "./root-budget-wait-db.js"
import { postgresRootBudgetWaitScanCapability, reconcileRootBudgetWaits } from "./root-budget-wait-resolver-scheduler.js"

const DATABASE = "applymate_agent_brain_ci"
function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL, required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root budget wait scanner needs the named disposable PostgreSQL service")
    return null
  }
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE}` || url.search || url.hash) {
    throw new Error("Root budget wait scanner accepts only its loopback disposable database")
  }
  return value
}

type Seed = { userId: string; sessionId: string; turnId: string; rootTaskId: string; waitStepId: string; waitId: string; status: "waiting" | "ready" }
const url = disposableUrl(), describePg = url ? describe : describe.skip
let pool: Pool | undefined
let seeds: Seed[] = []

async function seed(owner: "one" | "two", status: Seed["status"]): Promise<Seed> {
  const suffix = randomUUID(), prefix = `!root-budget-scan-${owner}-${suffix}`
  const value = { userId: `scan-user-${suffix}`, sessionId: `${prefix}-session`, turnId: `${prefix}-turn`,
    rootTaskId: `${prefix}-root`, waitStepId: `${prefix}-wait-step`, waitId: `${prefix}-wait` }
  await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, clock_timestamp())`,
    [value.userId, `${value.userId}@example.invalid`])
  await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'root budget wait scan witness', 'running', 'test', clock_timestamp())`, [value.sessionId, value.userId])
  await pool!.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot",
    "toolPolicySnapshot", "budgetSnapshot", "updatedAt") VALUES ($1, $2, $3, 'waiting_for_dependency', 'system', '{}'::jsonb,
    '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, clock_timestamp())`, [value.turnId, value.sessionId, value.userId])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth",
    "role", "taskType", "status", "goal", "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema",
    "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "updatedAt")
    VALUES ($1, $2, $3, NULL, NULL, '/root', 0, 'orchestrator', 'root', 'waiting', 'root budget wait scan witness',
      '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 2, clock_timestamp())`,
  [value.rootTaskId, value.sessionId, value.turnId])
  await pool!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = "id" WHERE "id" = $1`, [value.rootTaskId])
  await pool!.query(`UPDATE "agent_turns" SET "rootTaskId" = $2 WHERE "id" = $1 AND "sessionId" = $3`,
    [value.turnId, value.rootTaskId, value.sessionId])
  await pool!.query(`INSERT INTO "agent_steps" ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status",
    "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot") VALUES ($1, $2, $3, $4, 0, 1, 'completed', 0, '[]'::jsonb, '{}'::jsonb),
    ($5, $2, $3, $4, 1, 1, 'waiting_for_dependency', 0, '[]'::jsonb, '{}'::jsonb)`,
  [`${prefix}-anchor-step`, value.sessionId, value.turnId, value.rootTaskId, value.waitStepId])
  const targetId = `target-${owner}-${suffix}`
  await pool!.query(`INSERT INTO "agent_root_budget_waits" ("id", "userId", "sessionId", "turnId", "rootTaskId", "stepId",
    "idempotencyKey", "protocolVersion", "anchorKind", "anchorReceiptEventId", "anchorStepId", "anchorStepOrdinal", "anchorRevision",
    "targetTaskIds", "matchedTaskIds", "status", "deadlineAt", "result", "createdAt", "updatedAt", "resolvedAt")
    VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'native_command', $8, $9, 0, NULL, $10::jsonb, $11::jsonb, $12,
      clock_timestamp() + INTERVAL '5 minutes', $13::jsonb, clock_timestamp(), clock_timestamp(),
      CASE WHEN $12 = 'waiting' THEN NULL ELSE clock_timestamp() END)`,
  [value.waitId, value.userId, value.sessionId, value.turnId, value.rootTaskId, value.waitStepId, `${value.rootTaskId}:wait`, `${prefix}-receipt`,
    `${prefix}-anchor-step`, JSON.stringify([targetId]), JSON.stringify(status === "ready" ? [targetId] : []), status,
    status === "waiting" ? null : JSON.stringify({ status })])
  return { ...value, status }
}

const SCANNER_READ_TABLES = ["agent_sessions", "agent_turns", "sub_agent_tasks", "agent_steps", "agent_root_budget_waits",
  "agent_root_budget_wait_bindings", "agent_items", "agent_events", "agent_outbox"]
const SCANNER_LOCK_TABLES = SCANNER_READ_TABLES.filter(table => table !== "agent_root_budget_wait_bindings")
function ident(value: string): string { return `"${value.replaceAll('"', '""')}"` }
function rolePool(database: Pool, roleName: string): { pool: RootBudgetWaitPool; waitForRelease(): Promise<void> } {
  let releasePromise: Promise<void> = Promise.resolve()
  const scoped: RootBudgetWaitPool = { async connect(): Promise<PoolClient> {
    const client = await database.connect()
    await client.query(`SET ROLE ${ident(roleName)}`)
    const release = client.release.bind(client)
    client.release = error => {
      releasePromise = client.query("RESET ROLE").then(() => release(error), resetError => {
        release(resetError instanceof Error ? resetError : new Error("Temporary scanner role reset failed"))
        throw resetError
      })
    }
    return client
  } }
  return { pool: scoped, waitForRelease: () => releasePromise }
}
async function grantScannerRole(database: Pool, roleName: string, completeWaitUpdates: boolean): Promise<void> {
  const role = ident(roleName), tables = (values: readonly string[]) => values.map(ident).join(", ")
  await database.query(`GRANT ${role} TO CURRENT_USER`)
  await database.query(`GRANT applymate_candidate TO ${role}`)
  await database.query(`GRANT USAGE ON SCHEMA public TO ${role}`)
  await database.query(`GRANT SELECT ON TABLE ${tables(SCANNER_READ_TABLES)} TO ${role}`)
  await database.query(`GRANT UPDATE ON TABLE ${tables(SCANNER_LOCK_TABLES.filter(table => table !== "agent_root_budget_waits"))} TO ${role}`)
  if (completeWaitUpdates) {
    await database.query(`GRANT UPDATE ON TABLE "agent_root_budget_waits" TO ${role}`)
  } else {
    await database.query(`GRANT UPDATE ("status", "matchedTaskIds", "errorCode", "resolvedAt", "updatedAt", "suspendedAt") ON TABLE "agent_root_budget_waits" TO ${role}`)
  }
  await database.query(`GRANT INSERT ON TABLE "agent_events", "agent_outbox" TO ${role}`)
  await database.query(`GRANT EXECUTE ON FUNCTION public.agent_root_budget_wait_string_array_valid(JSONB, INTEGER, INTEGER) TO ${role}`)
  await database.query(`GRANT EXECUTE ON FUNCTION public.agent_root_budget_wait_matched_ids_valid(JSONB, JSONB) TO ${role}`)
  await database.query(`GRANT EXECUTE ON FUNCTION public.agent_root_budget_wait_consumed_input_ids_valid(JSONB) TO ${role}`)
}
async function withRole<T>(database: Pool, roleName: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await database.connect()
  try { await client.query(`SET ROLE ${ident(roleName)}`); return await work(client) }
  finally { await client.query("RESET ROLE"); client.release() }
}
async function cleanupRoles(database: Pool, roleNames: readonly string[]): Promise<void> {
  for (const roleName of [...roleNames].reverse()) {
    const role = ident(roleName)
    await database.query(`DROP OWNED BY ${role}`)
    await database.query(`DROP ROLE IF EXISTS ${role}`)
  }
}

describePg("root budget wait resolver scheduler on disposable PostgreSQL", () => {
  beforeAll(async () => { pool = new Pool({ connectionString: url!, max: 5 }) })
  afterAll(async () => {
    for (const fixture of seeds) await pool?.query(`DELETE FROM "User" WHERE "id" = $1`, [fixture.userId]).catch(() => undefined)
    await pool?.end()
  })

  it("discovers cross-session Wait scopes and replays ready-before-handoff rows after cursor wrap without claiming dispatch", async () => {
    const first = await seed("one", "ready")
    seeds.push(first)
    const second = await seed("two", "waiting")
    seeds.push(second)
    const seen: Array<{ userId: string; sessionId: string; waitId: string }> = []
    const run = () => reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool, { enabled: true, batchSize: 100,
      capability: postgresRootBudgetWaitScanCapability, resolve: async input => {
        seen.push({ userId: input.userId, sessionId: input.sessionId, waitId: input.waitId })
        return { waitId: input.waitId, status: input.waitId === first.waitId ? "ready" : "waiting", outcome: null, dispatched: false }
      } })
    const firstReport = await run()
    expect(firstReport.status).toBe("scanned")
    expect(seen).toEqual(expect.arrayContaining([
      { userId: first.userId, sessionId: first.sessionId, waitId: first.waitId },
      { userId: second.userId, sessionId: second.sessionId, waitId: second.waitId },
    ]))
    const firstCounts = new Map([first, second].map(value => [value.waitId, seen.filter(row => row.waitId === value.waitId).length]))
    expect(firstCounts.get(first.waitId)).toBeGreaterThan(0)
    expect(firstCounts.get(second.waitId)).toBeGreaterThan(0)
    expect(firstReport.dispatched).toBe(0)

    const candidateCount = await pool!.query<{ count: string }>(`SELECT COUNT(*)::text AS "count" FROM "agent_turns" AS turn
      JOIN LATERAL (SELECT "id", "taskId", "attempt", "status" FROM "agent_steps" WHERE "turnId" = turn."id"
        AND "sessionId" = turn."sessionId" AND "taskId" = turn."rootTaskId" ORDER BY "ordinal" DESC LIMIT 1) AS step ON true
      WHERE turn."rootTaskId" IS NOT NULL AND step."attempt" = 1 AND step."status" = 'waiting_for_dependency'`)
    const pages = Math.ceil(Number(candidateCount.rows[0]?.count ?? 0) / 100) + 2
    for (let index = 0; index < pages && [first, second].some(value => seen.filter(row => row.waitId === value.waitId).length < 2); index += 1) await run()
    for (const fixture of [first, second]) expect(seen.filter(row => row.waitId === fixture.waitId).length).toBeGreaterThanOrEqual(2)
    const cursors = await pool!.query<{ payload: Record<string, unknown> }>(`SELECT "payload" FROM "agent_outbox"
      WHERE "topic" = 'agent.root-budget-wait.scan-cursor' AND "idempotencyKey" = 'root-budget-wait-scan-cursor:v1'`)
    expect(cursors.rows).toHaveLength(1)
    expect(Object.keys(cursors.rows[0]!.payload).sort()).toEqual(["afterTurnId", "leaseExpiresAt", "leaseOwnerId", "leaseToken", "protocolVersion"])
    expect(JSON.stringify(cursors.rows[0]!.payload)).not.toContain(first.userId)
    expect(JSON.stringify(cursors.rows[0]!.payload)).not.toContain(second.userId)
  })

  it("rejects the NOLOGIN NOBYPASSRLS candidate role before attempting global discovery", async () => {
    const first = await seed("one", "ready")
    seeds.push(first)
    const second = await seed("two", "waiting")
    seeds.push(second)
    const role = await pool!.query<{ superuser: boolean; bypassRls: boolean }>(`SELECT "rolsuper" AS "superuser", "rolbypassrls" AS "bypassRls"
      FROM pg_roles WHERE "rolname" = 'applymate_candidate'`)
    expect(role.rows).toEqual([{ superuser: false, bypassRls: false }])
    const candidatePool = new Pool({ connectionString: url!, max: 1 })
    const scopedPool = { async connect() {
      const client = await candidatePool.connect()
      await client.query("SET ROLE applymate_candidate")
      return { query: client.query.bind(client), release: () => { void client.query("RESET ROLE").finally(() => client.release()) } }
    } } as unknown as RootBudgetWaitPool
    try {
      const probe = await candidatePool.connect()
      let transactionOpen = false
      try {
        await probe.query("SET ROLE applymate_candidate")
        const identity = await probe.query<{ currentUser: string; bypassRls: boolean; sessionsRls: boolean; outboxRls: boolean; waitsRls: boolean }>(`SELECT current_user AS "currentUser",
          role."rolbypassrls" AS "bypassRls", row_security_active('public.agent_sessions'::regclass) AS "sessionsRls",
          row_security_active('public.agent_outbox'::regclass) AS "outboxRls",
          row_security_active('public.agent_root_budget_waits'::regclass) AS "waitsRls" FROM pg_roles AS role WHERE role."rolname" = current_user`)
        expect(identity.rows).toHaveLength(1)
        // The migrations enable RLS for Root Wait rows, not Session or outbox rows.
        expect(identity.rows[0]).toEqual({ currentUser: "applymate_candidate", bypassRls: false, sessionsRls: false, outboxRls: false, waitsRls: true })
        await probe.query("BEGIN")
        transactionOpen = true
        await probe.query("SELECT set_config('app.user_id', $1, true)", [first.userId])
        const visibleWaits = await probe.query<{ id: string; userId: string }>(`SELECT "id", "userId" FROM "agent_root_budget_waits"
          WHERE "id" = ANY($1::text[]) ORDER BY "id"`, [[first.waitId, second.waitId]])
        expect(visibleWaits.rows).toEqual([{ id: first.waitId, userId: first.userId }])
        await probe.query("ROLLBACK")
        transactionOpen = false
        expect(await postgresRootBudgetWaitScanCapability.verify(probe)).toBe(false)
      } finally {
        if (transactionOpen) await probe.query("ROLLBACK").catch(() => undefined)
        await probe.query("RESET ROLE")
        probe.release()
      }
      const result = await reconcileRootBudgetWaits(scopedPool, { enabled: true, capability: postgresRootBudgetWaitScanCapability })
      expect(result).toMatchObject({ status: "unavailable", scanned: 0 })
    } finally { await candidatePool.end() }
  })

  it("rejects a globally trusted scanner missing a resolver write column and accepts complete grants", async () => {
    const suffix = randomUUID().replaceAll("-", "")
    const partialRole = `rbw_scan_${suffix}_partial`, completeRole = `rbw_scan_${suffix}_complete`
    const roles: string[] = []
    try {
      const scanFixture = await seed("one", "waiting")
      seeds.push(scanFixture)
      await pool!.query(`CREATE ROLE ${ident(partialRole)} NOLOGIN BYPASSRLS`)
      roles.push(partialRole)
      await grantScannerRole(pool!, partialRole, false)
      const assertPartialRolePositive = async (client: PoolClient) => {
        await client.query(`SET LOCAL ROLE ${ident(partialRole)}`)
        try {
          const identity = await client.query(`SELECT
            has_table_privilege(current_user, 'public.agent_turns', 'SELECT') AS "globalSelect",
            has_column_privilege(current_user, 'public.agent_root_budget_waits', 'result', 'UPDATE') AS "waitResultUpdate",
            has_schema_privilege(current_user, 'agent_internal', 'USAGE') AS "bindingSchemaUsage",
            has_function_privilege(current_user,
              'agent_internal.lock_agent_root_budget_wait_binding(text,text,text,text,text,text)'::regprocedure, 'EXECUTE') AS "bindingLockExecute",
            (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS "bypassRls",
            row_security_active('public.agent_turns'::regclass) AS "globalRlsActive"`)
          expect(identity.rows).toEqual([{ globalSelect: true, waitResultUpdate: true, bindingSchemaUsage: true,
            bindingLockExecute: true, bypassRls: true, globalRlsActive: false }])
          if (!await postgresRootBudgetWaitScanCapability.verify(client)) throw new Error("Partial scanner role lost its baseline capability")
        } finally { await client.query("RESET ROLE") }
      }
      let negativeControlFailure: unknown
      let completedNegativeControls = 0
      const missingResultCapability: typeof postgresRootBudgetWaitScanCapability = { verify: async client => {
        let savepointCreated = false
        try {
          await client.query("SAVEPOINT missing_result_update")
          savepointCreated = true
          await client.query(`REVOKE UPDATE ("result") ON TABLE public.agent_root_budget_waits FROM applymate_candidate`)
          await client.query(`SET LOCAL ROLE ${ident(partialRole)}`)
          const identity = await client.query<{ currentUser: string; resultUpdate: boolean }>(`SELECT current_user AS "currentUser",
            has_column_privilege(current_user, 'public.agent_root_budget_waits', 'result', 'UPDATE') AS "resultUpdate"`)
          if (identity.rows.length !== 1 || identity.rows[0]?.currentUser !== partialRole || identity.rows[0]?.resultUpdate !== false) {
            throw new Error("Scoped negative control did not remove only the result update privilege")
          }
          if (await postgresRootBudgetWaitScanCapability.verify(client)) throw new Error("Production scanner capability accepted the missing result update privilege")
        } catch (error: unknown) {
          negativeControlFailure = error
          throw error
        } finally {
          if (savepointCreated) {
            try {
              await client.query("ROLLBACK TO SAVEPOINT missing_result_update")
              await client.query("RELEASE SAVEPOINT missing_result_update")
            } catch (error: unknown) {
              negativeControlFailure = error
              throw error
            }
          }
        }
        completedNegativeControls += 1
        return false
      } }
      const control = await pool!.connect()
      let controlTransactionOpen = false
      try {
        await control.query("BEGIN")
        controlTransactionOpen = true
        await assertPartialRolePositive(control)
        expect(await missingResultCapability.verify(control)).toBe(false)
        expect(completedNegativeControls).toBe(1)
        if (negativeControlFailure) throw negativeControlFailure
        await assertPartialRolePositive(control)
        await control.query("COMMIT")
        controlTransactionOpen = false
      } finally {
        if (controlTransactionOpen) await control.query("ROLLBACK").catch(() => undefined)
        control.release()
      }
      negativeControlFailure = undefined
      const partialReport = await reconcileRootBudgetWaits(pool!, { enabled: true, capability: missingResultCapability })
      expect(partialReport).toMatchObject({ status: "unavailable", scanned: 0, resolved: 0, dispatched: 0 })
      if (negativeControlFailure) throw negativeControlFailure
      expect(completedNegativeControls).toBe(2)
      await withRole(pool!, partialRole, async client => {
        expect(await postgresRootBudgetWaitScanCapability.verify(client)).toBe(true)
        expect((await client.query(`SELECT has_column_privilege(current_user,
          'public.agent_root_budget_waits', 'result', 'UPDATE') AS "resultUpdate"`)).rows).toEqual([{ resultUpdate: true }])
      })

      await pool!.query(`CREATE ROLE ${ident(completeRole)} NOLOGIN BYPASSRLS`)
      roles.push(completeRole)
      await grantScannerRole(pool!, completeRole, true)
      await withRole(pool!, completeRole, async client => expect(await postgresRootBudgetWaitScanCapability.verify(client)).toBe(true))
      const completeScopedPool = rolePool(pool!, completeRole)
      let completeReport: Awaited<ReturnType<typeof reconcileRootBudgetWaits>> | undefined
      try {
        completeReport = await reconcileRootBudgetWaits(completeScopedPool.pool, { enabled: true, batchSize: 1,
          capability: postgresRootBudgetWaitScanCapability, resolve: async input => ({
            waitId: input.waitId, status: "waiting", outcome: null, dispatched: false,
          }) })
      } finally { await completeScopedPool.waitForRelease() }
      expect(completeReport).toMatchObject({ status: "scanned", scanned: 1, failed: 0, dispatched: 0 })
    } finally { await cleanupRoles(pool!, roles) }
  })
})

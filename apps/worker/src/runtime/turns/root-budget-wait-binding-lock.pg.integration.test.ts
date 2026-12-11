import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import { hasExactRootBudgetWaitBinding, lockRootBudgetWaitScope } from "../subagents/root-budget-wait-db.js"
import { postgresRootBudgetWaitScanCapability } from "../subagents/root-budget-wait-scan-capability.js"
import { rootBudgetWaitCandidateStepId, rootBudgetWaitOutcomeDigest, ROOT_BUDGET_WAIT_PROTOCOL_V1 } from "../subagents/root-budget-wait-protocol.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const LOCKER = "applymate_root_budget_wait_binding_locker"
const FUNCTION_NAME = "agent_internal.lock_agent_root_budget_wait_binding"
const FUNCTION_SIGNATURE = `${FUNCTION_NAME}(text,text,text,text,text,text)`
type Fixture = { userId: string; sessionId: string; turnId: string; rootTaskId: string; waitId: string; waitStepId: string;
  candidateStepId: string; result: Record<string, unknown>; outcomeDigest: string }

function disposableDatabaseUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true", value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root Wait binding lock acceptance requires its disposable PostgreSQL service")
    return null
  }
  const url = new URL(value)
  if (process.env.CI === "true" && !required || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1"
    || url.port !== "5432" || url.username !== "postgres" || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Root Wait binding lock acceptance accepts only the named loopback disposable PostgreSQL service")
  }
  return value
}

const databaseUrl = disposableDatabaseUrl(), describePg = databaseUrl ? describe : describe.skip
let pool: Pool | undefined
let restrictedPool: Pool | undefined
const restrictedLogin = `root_wait_probe_login_${randomUUID().replaceAll("-", "")}`
const restrictedPassword = randomUUID()
const fixtureUsers: string[] = []

describePg("Root Wait binding lock capability on disposable PostgreSQL", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl!, max: 8 })
    // The full deployment role-grants file is intentionally not run by this migration lane.
    // Mirror only the existing read/row-lock privileges needed by the Root Wait runtime path.
    await pool.query(`GRANT SELECT, UPDATE ON TABLE public.agent_sessions, public.agent_turns, public.sub_agent_tasks TO applymate_candidate`)
    await pool.query(`GRANT SELECT ON TABLE public.agent_steps, public.agent_items, public.agent_events TO applymate_candidate`)
    await pool.query(`CREATE ROLE ${ident(restrictedLogin)} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${restrictedPassword}'`)
    await pool.query(`GRANT applymate_candidate TO ${ident(restrictedLogin)}`)
    const loginUrl = new URL(databaseUrl!)
    loginUrl.username = restrictedLogin
    loginUrl.password = restrictedPassword
    restrictedPool = new Pool({ connectionString: loginUrl.toString(), max: 4 })
  })
  afterAll(async () => {
    await restrictedPool?.end()
    await pool?.query(`REVOKE applymate_candidate FROM ${ident(restrictedLogin)}`).catch(() => undefined)
    await pool?.query(`DROP ROLE IF EXISTS ${ident(restrictedLogin)}`).catch(() => undefined)
    await pool?.end()
  })
  afterEach(async () => {
    for (const userId of fixtureUsers.splice(0)) await pool!.query('DELETE FROM "User" WHERE "id" = $1', [userId])
  })

  it("serializes the Reader-first path before the unique binding INSERT", async () => {
    const fixture = await seedFixture(pool!)
    fixtureUsers.push(fixture.userId)
    const writerName = `rw-writer-${randomUUID().slice(0, 8)}`
    const reader = await candidateTransaction(restrictedPool!, fixture, `rw-reader-${randomUUID().slice(0, 8)}`)
    const readerPid = await pid(reader)
    let writer: PoolClient | undefined
    let writerPromise: Promise<number> | undefined
    try {
      const locked = await lockScope(reader, fixture)
      await expect(hasExactRootBudgetWaitBinding(reader as never, locked.wait)).resolves.toBe(false)
      writerPromise = (async () => {
        writer = await candidateTransaction(restrictedPool!, fixture, writerName)
        await lockScope(writer, fixture)
        const inserted = await insertBinding(writer, fixture)
        await consumeWait(writer, fixture)
        await writer.query("COMMIT")
        return inserted
      })()
      await waitForLockWait(pool!, writerName, readerPid)
      await reader.query("COMMIT")
      expect(await writerPromise).toBe(1)
      const verify = await candidateTransaction(restrictedPool!, fixture, `rw-check-${randomUUID().slice(0, 8)}`)
      try { await expect(hasExactRootBudgetWaitBinding(verify as never, (await lockScope(verify, fixture)).wait)).resolves.toBe(true) }
      finally { try { await verify.query("ROLLBACK") } finally { verify.release() } }
    } finally {
      if (reader) { await reader.query("ROLLBACK").catch(() => undefined); reader.release() }
      if (writer) { await writer.query("ROLLBACK").catch(() => undefined); writer.release() }
      await writerPromise?.catch(() => undefined)
    }
  })

  it("serializes the Writer-first insert and consumes only after the parent Wait lock", async () => {
    const fixture = await seedFixture(pool!)
    fixtureUsers.push(fixture.userId)
    const writer = await candidateTransaction(restrictedPool!, fixture, `rw-writer-${randomUUID().slice(0, 8)}`)
    const writerPid = await pid(writer)
    const readerName = `rw-reader-${randomUUID().slice(0, 8)}`
    let reader: PoolClient | undefined
    let readerPromise: Promise<boolean> | undefined
    try {
      await lockScope(writer, fixture)
      expect(await insertBinding(writer, fixture)).toBe(1)
      await consumeWait(writer, fixture)
      readerPromise = (async () => {
        reader = await candidateTransaction(restrictedPool!, fixture, readerName)
        const locked = await lockScope(reader, fixture)
        return hasExactRootBudgetWaitBinding(reader as never, locked.wait)
      })()
      await waitForLockWait(pool!, readerName, writerPid)
      await writer.query("COMMIT")
      await expect(readerPromise).resolves.toBe(true)
      await reader!.query("ROLLBACK")
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined)
      writer.release()
      if (reader) { await reader.query("ROLLBACK").catch(() => undefined); reader.release() }
      await readerPromise?.catch(() => undefined)
    }
  })

  it("holds the definer FOR SHARE lock through commit and rejects cross-tenant scope", async () => {
    const first = await seedFixture(pool!), second = await seedFixture(pool!)
    fixtureUsers.push(first.userId, second.userId)
    const seed = await pool!.connect()
    try { await seed.query("BEGIN"); await insertBinding(seed, first); await consumeWait(seed, first); await seed.query("COMMIT") }
    finally { await seed.query("ROLLBACK").catch(() => undefined); seed.release() }
    const secondSeed = await pool!.connect()
    try { await secondSeed.query("BEGIN"); await insertBinding(secondSeed, second); await consumeWait(secondSeed, second); await secondSeed.query("COMMIT") }
    finally { await secondSeed.query("ROLLBACK").catch(() => undefined); secondSeed.release() }

    const reader = await candidateTransaction(restrictedPool!, first, `rw-share-${randomUUID().slice(0, 8)}`)
    const readerPid = await pid(reader)
    let updater: PoolClient | undefined
    let updatePromise: Promise<number> | undefined
    try {
      const locked = await lockScope(reader, first)
      await expect(hasExactRootBudgetWaitBinding(reader as never, locked.wait)).resolves.toBe(true)
      const crossTenant = await reader.query(`SELECT * FROM ${FUNCTION_NAME}($1, $2, $3, $4, $5, $6)`,
        [second.waitId, second.userId, second.sessionId, second.turnId, second.rootTaskId, second.candidateStepId])
      expect(crossTenant.rows).toHaveLength(0)
      const mismatch = await reader.query(`SELECT * FROM ${FUNCTION_NAME}($1, $2, $3, $4, $5, $6)`,
        [first.waitId, first.userId, first.sessionId, first.turnId, second.rootTaskId, first.candidateStepId])
      expect(mismatch.rows).toHaveLength(0)

      const updaterName = `rw-updater-${randomUUID().slice(0, 8)}`
      updatePromise = (async () => {
        updater = await pool!.connect()
        await updater.query("BEGIN")
        await updater.query(`SET LOCAL ROLE ${LOCKER}`)
        await updater.query("SELECT set_config('app.user_id', $1, true)", [first.userId])
        await updater.query("SELECT set_config('application_name', $1, false)", [updaterName])
        const result = await updater.query(`UPDATE public.agent_root_budget_wait_bindings SET "contextDigest" = "contextDigest"
          WHERE "waitId" = $1`, [first.waitId])
        await updater.query("COMMIT")
        return result.rowCount ?? 0
      })()
      await waitForBindingLockWait(pool!, updaterName, readerPid)
      await reader.query("COMMIT")
      await expect(updatePromise).resolves.toBe(1)
    } finally {
      await reader.query("ROLLBACK").catch(() => undefined)
      reader.release()
      if (updater) { await updater.query("ROLLBACK").catch(() => undefined); updater.release() }
      await updatePromise?.catch(() => undefined)
    }
  })

  it("keeps binding writes out of candidate roles and detects inherited login grants", async () => {
    const fixture = await seedFixture(pool!)
    fixtureUsers.push(fixture.userId)
    const seed = await pool!.connect()
    try { await seed.query("BEGIN"); await insertBinding(seed, fixture); await consumeWait(seed, fixture); await seed.query("COMMIT") }
    finally { await seed.query("ROLLBACK").catch(() => undefined); seed.release() }

    const roleState = await pool!.query(`SELECT locker.rolcanlogin, locker.rolsuper, locker.rolcreatedb, locker.rolcreaterole,
        locker.rolinherit, locker.rolbypassrls, has_table_privilege('applymate_candidate', 'public.agent_root_budget_wait_bindings', 'UPDATE') AS candidate_update,
        has_any_column_privilege('applymate_candidate', 'public.agent_root_budget_wait_bindings', 'UPDATE') AS candidate_column_update,
        has_table_privilege('applymate_candidate', 'public.agent_root_budget_wait_bindings', 'DELETE') AS candidate_delete,
        has_table_privilege(locker.rolname, 'public.agent_root_budget_wait_bindings', 'UPDATE') AS locker_table_update,
        has_table_privilege(locker.rolname, 'public.agent_root_budget_wait_bindings', 'DELETE') AS locker_delete,
        has_column_privilege(locker.rolname, 'public.agent_root_budget_wait_bindings', 'contextDigest', 'UPDATE') AS locker_context_update,
        (SELECT COUNT(*)::int FROM pg_auth_members AS membership WHERE membership.roleid = locker.oid OR membership.member = locker.oid) AS locker_memberships,
        pg_has_role('applymate_candidate', locker.oid, 'MEMBER') AS candidate_can_set_locker,
        has_function_privilege('applymate_candidate', ${quoteFunction()}, 'EXECUTE') AS candidate_can_execute,
        (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.agent_root_budget_waits'::regclass) AS waits_rls_enabled,
        (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.agent_root_budget_wait_bindings'::regclass) AS bindings_rls_enabled,
        NOT EXISTS (SELECT 1 FROM pg_class WHERE relowner = locker.oid AND oid IN (
          'public.agent_root_budget_waits'::regclass, 'public.agent_root_budget_wait_bindings'::regclass,
          'public.agent_sessions'::regclass, 'public.agent_turns'::regclass, 'public.sub_agent_tasks'::regclass)) AS locker_not_rls_table_owner,
        EXISTS (SELECT 1 FROM pg_proc AS function JOIN pg_namespace AS schema ON schema.oid = function.pronamespace
          WHERE function.oid = ${quoteFunction()} AND function.proowner = locker.oid AND function.prosecdef
            AND function.proconfig @> ARRAY['search_path=pg_catalog'] AND schema.nspname = 'agent_internal') AS function_is_hardened,
        NOT EXISTS (SELECT 1 FROM pg_proc AS function CROSS JOIN LATERAL aclexplode(
          COALESCE(function.proacl, acldefault('f', function.proowner))) AS acl
          WHERE function.oid = ${quoteFunction()} AND acl.privilege_type = 'EXECUTE' AND acl.grantee = 0) AS no_public_execute
      FROM pg_roles AS locker WHERE locker.rolname = $1`, [LOCKER])
    expect(roleState.rows).toEqual([{ rolcanlogin: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false,
      rolinherit: false, rolbypassrls: false, candidate_update: false, candidate_column_update: false, candidate_delete: false,
      locker_table_update: false, locker_delete: false, locker_context_update: true, locker_memberships: 0,
      candidate_can_set_locker: false, candidate_can_execute: true, waits_rls_enabled: true, bindings_rls_enabled: true,
      locker_not_rls_table_owner: true, function_is_hardened: true, no_public_execute: true }])

    const candidate = await candidateTransaction(restrictedPool!, fixture, `rw-denied-${randomUUID().slice(0, 8)}`)
    try {
      const statements = [
        [`UPDATE public.agent_root_budget_wait_bindings SET "contextDigest" = $2 WHERE "waitId" = $1`, [fixture.waitId, "b".repeat(64)]],
        [`DELETE FROM public.agent_root_budget_wait_bindings WHERE "waitId" = $1`, [fixture.waitId]],
        [`SELECT "waitId" FROM public.agent_root_budget_wait_bindings WHERE "waitId" = $1 FOR SHARE`, [fixture.waitId]],
      ] as const
      for (let index = 0; index < statements.length; index += 1) {
        await candidate.query(`SAVEPOINT denied_${index}`)
        await expect(candidate.query(statements[index]![0], [...statements[index]![1]])).rejects.toMatchObject({ code: "42501" })
        await candidate.query(`ROLLBACK TO SAVEPOINT denied_${index}`)
      }
    } finally { try { await candidate.query("ROLLBACK").catch(() => undefined) } finally { candidate.release() } }

    const suffix = randomUUID().replaceAll("-", "")
    const inheritedWriter = `root_wait_probe_writer_${suffix}`
    const untrusted = `root_wait_probe_untrusted_${suffix}`
    const untrustedPassword = randomUUID()
    try {
      await pool!.query(`CREATE ROLE ${ident(inheritedWriter)} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`)
      await pool!.query(`GRANT UPDATE ("contextDigest") ON TABLE public.agent_root_budget_wait_bindings TO ${ident(inheritedWriter)}`)
      await pool!.query(`CREATE ROLE ${ident(untrusted)} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${untrustedPassword}'`)
      await pool!.query(`GRANT USAGE ON SCHEMA agent_internal TO ${ident(untrusted)}`)
      expect((await pool!.query(`SELECT has_schema_privilege($1, 'agent_internal', 'USAGE') AS schema_usage,
        has_function_privilege($1, ${quoteFunction()}, 'EXECUTE') AS function_execute,
        pg_has_role($1, 'applymate_candidate', 'MEMBER') AS candidate_member`, [untrusted])).rows[0])
        .toEqual({ schema_usage: true, function_execute: false, candidate_member: false })
      const scanner = await pool!.connect()
      try {
        await expect(postgresRootBudgetWaitScanCapability.verify(scanner as never)).resolves.toBe(true)
        await pool!.query(`GRANT ${ident(inheritedWriter)} TO ${ident(restrictedLogin)}`)
        await expect(postgresRootBudgetWaitScanCapability.verify(scanner as never)).resolves.toBe(false)
        await pool!.query(`REVOKE ${ident(inheritedWriter)} FROM ${ident(restrictedLogin)}`)
        await expect(postgresRootBudgetWaitScanCapability.verify(scanner as never)).resolves.toBe(true)
        expect((await pool!.query(`SELECT has_table_privilege($1, 'public.agent_root_budget_wait_bindings', 'UPDATE') AS update,
          has_any_column_privilege($1, 'public.agent_root_budget_wait_bindings', 'UPDATE') AS column_update,
          has_table_privilege($1, 'public.agent_root_budget_wait_bindings', 'DELETE') AS delete,
          pg_has_role($1, $2, 'MEMBER') AS candidate_member,
          pg_has_role($1, $3, 'MEMBER') AS locker_member`, [restrictedLogin, "applymate_candidate", LOCKER])).rows[0])
          .toEqual({ update: false, column_update: false, delete: false, candidate_member: true, locker_member: false })
      } finally { scanner.release() }

      const reader = await restrictedPool!.connect()
      let transactionOpen = false
      try {
        await reader.query("BEGIN")
        transactionOpen = true
        await reader.query("SET LOCAL ROLE applymate_candidate")
        await reader.query("SELECT set_config('app.user_id', $1, true)", [fixture.userId])
        const identity = await reader.query<{ session_user: string; current_user: string }>(
          "SELECT session_user, current_user")
        expect(identity.rows).toEqual([{ session_user: restrictedLogin, current_user: "applymate_candidate" }])
        const positive = await reader.query(`SELECT * FROM ${FUNCTION_NAME}($1, $2, $3, $4, $5, $6)`,
          [fixture.waitId, fixture.userId, fixture.sessionId, fixture.turnId, fixture.rootTaskId, fixture.candidateStepId])
        expect(positive.rows).toHaveLength(1)
        const mismatch = await reader.query(`SELECT * FROM ${FUNCTION_NAME}($1, $2, $3, $4, $5, $6)`,
          [fixture.waitId, fixture.userId, fixture.sessionId, fixture.turnId, "foreign-root", fixture.candidateStepId])
        expect(mismatch.rows).toHaveLength(0)
      } finally {
        if (transactionOpen) await reader.query("ROLLBACK").catch(() => undefined)
        reader.release()
      }

      const untrustedUrl = new URL(databaseUrl!)
      untrustedUrl.username = untrusted
      untrustedUrl.password = untrustedPassword
      const untrustedPool = new Pool({ connectionString: untrustedUrl.toString(), max: 1 })
      let denied: PoolClient | undefined
      let deniedTransactionOpen = false
      try {
        denied = await untrustedPool.connect()
        const identity = await denied.query<{ session_user: string; current_user: string }>("SELECT session_user, current_user")
        expect(identity.rows).toEqual([{ session_user: untrusted, current_user: untrusted }])
        await denied.query("BEGIN")
        deniedTransactionOpen = true
        await expect(denied.query(`SELECT * FROM ${FUNCTION_NAME}($1, $2, $3, $4, $5, $6)`,
          [fixture.waitId, fixture.userId, fixture.sessionId, fixture.turnId, fixture.rootTaskId, fixture.candidateStepId]))
          .rejects.toMatchObject({ code: "42501" })
      } finally {
        if (denied && deniedTransactionOpen) await denied.query("ROLLBACK").catch(() => undefined)
        denied?.release()
        await untrustedPool.end()
      }
    } finally {
      await pool!.query(`REVOKE ${ident(inheritedWriter)} FROM ${ident(restrictedLogin)}`).catch(() => undefined)
      await pool!.query(`REVOKE USAGE ON SCHEMA agent_internal FROM ${ident(untrusted)}`).catch(() => undefined)
      await pool!.query(`REVOKE UPDATE ("contextDigest") ON TABLE public.agent_root_budget_wait_bindings FROM ${ident(inheritedWriter)}`).catch(() => undefined)
      await pool!.query(`DROP ROLE IF EXISTS ${ident(inheritedWriter)}, ${ident(untrusted)}`).catch(() => undefined)
    }
  })
})

function quoteFunction(): string { return `'${FUNCTION_SIGNATURE}'::regprocedure` }
function ident(value: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(value)) throw new Error("invalid test role name")
  return `"${value}"`
}

async function seedFixture(database: Pool): Promise<Fixture> {
  const suffix = randomUUID(), userId = `root-wait-lock-user-${suffix}`, sessionId = `root-wait-lock-session-${suffix}`
  const turnId = `root-wait-lock-turn-${suffix}`, rootTaskId = `root-${turnId}`, waitId = `wait-${suffix}`
  const anchorStepId = `turn:${turnId}:step:0`, waitStepId = `turn:${turnId}:step:1`, candidateStepId = rootBudgetWaitCandidateStepId(waitId)
  if (!candidateStepId) throw new Error("Root Wait candidate step id could not be derived")
  const deadlineAt = new Date(Date.now() + 60_000), createdAt = new Date()
  const result = { protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId, status: "ready", errorCode: null,
    deadlineAt: deadlineAt.toISOString(), targetTaskIds: ["child-1"], matchedTaskIds: ["child-1"],
    tasks: [{ taskId: "child-1", status: "completed", role: "scout", subtreeComplete: true, pendingDescendantCount: 0,
      resultSummary: null, failureReason: null }] }
  const outcomeDigest = rootBudgetWaitOutcomeDigest(result)
  if (!outcomeDigest) throw new Error("Root Wait result digest is invalid")
  const fixture = { userId, sessionId, turnId, rootTaskId, waitId, waitStepId, candidateStepId, result, outcomeDigest }
  await database.query(`INSERT INTO public."User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
    [userId, `${userId}@example.invalid`])
  await database.query(`INSERT INTO public.agent_sessions ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'Verify Root Wait binding locking', 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId])
  await database.query(`INSERT INTO public.agent_turns
    ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "updatedAt")
    VALUES ($1, $2, $3, 'in_progress', 'user', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, CURRENT_TIMESTAMP)`, [turnId, sessionId, userId])
  await database.query(`INSERT INTO public.sub_agent_tasks
    ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "role", "taskType", "status", "goal", "constraints",
      "successCriteria", "allowedActions", "context", "expectedOutputSchema", "attemptCount", "maxAttempts", "updatedAt")
    VALUES ($1, $2, $3, $1, NULL, 'orchestrator', 'root', 'waiting', 'Root lock fixture', '{}'::jsonb, '[]'::jsonb,
      '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 1, CURRENT_TIMESTAMP)`, [rootTaskId, sessionId, turnId])
  await database.query(`UPDATE public.agent_turns SET "rootTaskId" = $2 WHERE "id" = $1`, [turnId, rootTaskId])
  await database.query(`INSERT INTO public.agent_steps
    ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "completedAt")
    VALUES ($1, $2, $3, $4, 0, 1, 'completed', 0, '[]'::jsonb, '{}'::jsonb, CURRENT_TIMESTAMP),
      ($5, $2, $3, $4, 1, 1, 'completed', 0, '[]'::jsonb, '{}'::jsonb, CURRENT_TIMESTAMP),
      ($6, $2, $3, $4, 2, 1, 'streaming', 0, '[]'::jsonb, '{}'::jsonb, NULL)`,
  [anchorStepId, sessionId, turnId, rootTaskId, waitStepId, candidateStepId])
  await database.query(`INSERT INTO public.agent_root_budget_waits
    ("id", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "idempotencyKey", "protocolVersion", "anchorKind",
      "anchorReceiptEventId", "anchorStepId", "anchorStepOrdinal", "anchorRevision", "targetTaskIds", "matchedTaskIds", "status",
      "deadlineAt", "result", "createdAt", "updatedAt", "resolvedAt")
    VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'native_command', $8, $9, 0, NULL, '["child-1"]'::jsonb,
      '["child-1"]'::jsonb, 'ready', $10, $11::jsonb, $12, $12, $12)`,
  [waitId, userId, sessionId, turnId, rootTaskId, waitStepId, `root-budget-wait:${waitId}`, `receipt-${suffix}`,
    anchorStepId, deadlineAt, JSON.stringify(result), createdAt])
  return fixture
}

async function candidateTransaction(database: Pool, fixture: Fixture, name: string): Promise<PoolClient> {
  const client = await database.connect()
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
    await client.query("SET LOCAL ROLE applymate_candidate")
    await client.query("SELECT set_config('app.user_id', $1, true), set_config('application_name', $2, false)", [fixture.userId, name])
    const identity = await client.query<{ session_user: string; current_user: string }>("SELECT session_user, current_user")
    if (identity.rows[0]?.session_user !== restrictedLogin || identity.rows[0]?.current_user !== "applymate_candidate") {
      throw new Error("Root Wait lock fixture did not use the restricted Worker login")
    }
    return client
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    client.release()
    throw error
  }
}

async function lockScope(client: PoolClient, fixture: Fixture) {
  return lockRootBudgetWaitScope(client as never, { userId: fixture.userId, sessionId: fixture.sessionId, waitId: fixture.waitId })
}

async function insertBinding(client: Pick<PoolClient, "query">, fixture: Fixture): Promise<number> {
  // Mirrors the only runtime binding writer after lockRootBudgetWaitScope() in root-budget-wait-binding-store.ts.
  const result = await client.query(`INSERT INTO public.agent_root_budget_wait_bindings
    ("waitId", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "inputThroughSequence", "consumedInputIds", "outcomeDigest", "contextDigest")
    VALUES ($1, $2, $3, $4, $5, $6, 0, '[]'::jsonb, $7, $8) ON CONFLICT ("waitId") DO NOTHING`,
  [fixture.waitId, fixture.userId, fixture.sessionId, fixture.turnId, fixture.rootTaskId, fixture.candidateStepId,
    fixture.outcomeDigest, "a".repeat(64)])
  return result.rowCount ?? 0
}

async function consumeWait(client: Pick<PoolClient, "query">, fixture: Fixture): Promise<void> {
  const result = await client.query(`UPDATE public.agent_root_budget_waits SET "consumedAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "rootTaskId" = $5 AND "consumedAt" IS NULL`,
  [fixture.waitId, fixture.userId, fixture.sessionId, fixture.turnId, fixture.rootTaskId])
  if (result.rowCount !== 1) throw new Error("Root Wait fixture did not consume the exact Wait")
}

async function pid(client: PoolClient): Promise<number> {
  const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
  return result.rows[0]!.pid
}

async function waitForLockWait(database: Pool, name: string, blockerPid: number): Promise<void> {
  const deadline = Date.now() + 7_000
  while (Date.now() < deadline) {
    const result = await database.query<{ wait_event_type: string | null; blockers: number[] }>(`SELECT wait_event_type, pg_blocking_pids(pid) AS blockers
      FROM pg_stat_activity WHERE application_name = $1`, [name])
    const activity = result.rows[0]
    if (activity?.wait_event_type === "Lock" && activity.blockers.includes(blockerPid)) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error("Root Wait binding barrier did not observe the expected row-lock wait")
}

async function waitForBindingLockWait(database: Pool, name: string, blockerPid: number): Promise<void> {
  const deadline = Date.now() + 7_000
  while (Date.now() < deadline) {
    const result = await database.query<{ state: string; wait_event_type: string | null; blockers: number[]; query: string }>(`SELECT state,
      wait_event_type, pg_blocking_pids(pid) AS blockers, query FROM pg_stat_activity WHERE application_name = $1`, [name])
    const activity = result.rows[0]
    if (activity?.state === "active" && activity.wait_event_type === "Lock" && activity.blockers.includes(blockerPid)
      && /UPDATE\s+public\.agent_root_budget_wait_bindings/i.test(activity.query)
      && /WHERE\s+"waitId"\s*=\s*\$1/i.test(activity.query)) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error("Root Wait definer binding lock was not held against the exact binding update")
}

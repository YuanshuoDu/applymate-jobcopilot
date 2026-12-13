import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { Queue } from "bullmq"
import { Redis } from "ioredis"
import { Pool, type PoolClient } from "pg"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type { ModelAdapter, ModelCapabilityProfile } from "@jobcopilot/agent-model"
import { executionOwnerFence, type TurnExecutionOwnerFence } from "../execution-owner.js"
import { createPgContextOwnerFence, StepContextBuilder, type StepContext } from "../context/step-context-builder.js"
import { createPgInputClaimStore } from "../context/input-claim-store.js"
import { defaultSubagentPolicy, type PgSubagentPool, type SubagentPolicy } from "../subagents/types.js"
import { PgSubagentTaskStore } from "../subagents/pg-store.js"
import { createPgRootTaskStore } from "../subagents/root-task-store.js"
import { createRootBudgetWaitHandoff } from "../subagents/root-budget-wait-handoff.js"
import type { RootBudgetWaitPool } from "../subagents/root-budget-wait-db.js"
import { rootBudgetWaitContextBlock, rootBudgetWaitContextInputFromOutcome } from "../subagents/root-budget-wait-model-request.js"
import { rootBudgetWaitCandidateStepId, rootBudgetWaitOutcomeDigest, ROOT_BUDGET_WAIT_PROTOCOL_V1 } from "../subagents/root-budget-wait-protocol.js"
import { resolveRootBudgetWait } from "../subagents/root-budget-wait-resolver.js"
import { createPgTaskGraphCommandPort } from "../subagents/pg-task-graph-command-port.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { taskGraphProposalKey } from "../subagents/task-graph-receipt-keys.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification-contract.js"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "./turn-engine-root-step-reservations.js"
import { buildModelRequest } from "./turn-engine-messages.js"
import { toRepositoryJson } from "./turn-engine-types.js"
import { claimTurnLease, type TurnJobPayload, type TurnLease } from "./lease.js"
import { createPgTurnEngineStore } from "./turn-engine-store.js"
import { readRootContinuationLedger } from "./turn-engine-root-continuation-ledger.js"
import { postgresRootBudgetWaitScanCapability } from "../subagents/root-budget-wait-scan-capability.js"
import { dispatchPendingTurnOutbox, turnJobId } from "./recovery-scanner.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const RUN_REDIS_INTEGRATION = process.env.RUN_AGENT_TURN_REDIS_INTEGRATION === "1"
const LOCKER = "applymate_root_budget_wait_binding_locker"
const FUNCTION_NAME = "agent_internal.lock_agent_root_budget_wait_binding"
const FUNCTION_SIGNATURE = `${FUNCTION_NAME}(text,text,text,text,text,text)`
type Fixture = { userId: string; sessionId: string; turnId: string; rootTaskId: string; waitId: string; waitStepId: string;
  candidateStepId: string; result: Record<string, unknown>; outcomeDigest: string }
type WaitScope = Pick<Fixture, "userId" | "sessionId" | "turnId" | "rootTaskId" | "waitId" | "candidateStepId">
type DurableFixture = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; waitId: string; waitStepId: string
  candidateStepId: string
  anchor: Readonly<{ kind: "task_graph"; receiptEventId: string; stepId: string; stepOrdinal: number; revision: number }>
  bindingInput: { owner: TurnExecutionOwnerFence; waitId: string; context: StepContext; preparedRequest: ReturnType<typeof buildModelRequest> }
}>
const PROFILE: ModelCapabilityProfile = {
  provider: "fixture", model: "fixture-model", nativeTools: false, structuredOutput: false, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
  supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
  supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 512, costClass: "unknown",
}
const MODEL_SNAPSHOT: RepositoryJsonValue = { provider: PROFILE.provider, model: PROFILE.model }
const BUDGET_SNAPSHOT: RepositoryJsonValue = { limits: { maxSteps: 4 } }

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

function disposableRedisUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  if (!RUN_REDIS_INTEGRATION) {
    if (required) throw new Error("Root Wait binding lock acceptance requires its disposable Redis service")
    return null
  }
  if (process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true" || !process.env.AGENT_TURN_REDIS_TEST_URL) {
    throw new Error("Root Wait binding lock acceptance requires an explicitly disposable Redis URL")
  }
  const value = process.env.AGENT_TURN_REDIS_TEST_URL
  const url = new URL(value)
  if (url.protocol !== "redis:" || !["127.0.0.1", "localhost", "::1"].includes(url.hostname)
    || url.port !== "6379" || url.pathname !== "/15" || url.username !== "" || url.password !== ""
    || url.search !== "" || url.hash !== "") {
    throw new Error("Root Wait binding lock acceptance accepts only disposable loopback Redis DB 15")
  }
  return value
}

const databaseUrl = disposableDatabaseUrl(), redisUrl = disposableRedisUrl()
const describePg = databaseUrl && redisUrl ? describe : describe.skip
let pool: Pool | undefined
let restrictedPool: Pool | undefined
let dispatchRedis: Redis | undefined
let dispatchQueue: Queue<TurnJobPayload> | undefined
let turnQueueMocked = false
const restrictedLogin = `root_wait_probe_login_${randomUUID().replaceAll("-", "")}`
const restrictedPassword = randomUUID()
const fixtureUsers: string[] = []
const dispatchJobIds: string[] = []
const priorBudgetFlag = process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]

describePg("Root Wait binding lock capability on disposable PostgreSQL", () => {
  beforeAll(async () => {
    process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = "true"
    pool = new Pool({ connectionString: databaseUrl!, max: 8 })
    // The full deployment role-grants file is intentionally not run by this migration lane.
    // Mirror only the existing read/row-lock privileges needed by the Root Wait runtime path.
    await pool.query(`GRANT SELECT, UPDATE ON TABLE public.agent_sessions, public.agent_turns, public.sub_agent_tasks TO applymate_candidate`)
    // These are the narrow subset of the existing runtime role-grants needed by
    // the production binding writer: update the candidate/wait Steps and read
    // its durable input fence, graph receipt, and TaskGraph tree.
    await pool.query(`GRANT SELECT, UPDATE ON TABLE public.agent_steps TO applymate_candidate`)
    await pool.query(`GRANT SELECT ON TABLE public.agent_items, public.agent_events, public.agent_inputs TO applymate_candidate`)
    await pool.query(`CREATE ROLE ${ident(restrictedLogin)} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${restrictedPassword}'`)
    await pool.query(`GRANT applymate_candidate TO ${ident(restrictedLogin)}`)
    const loginUrl = new URL(databaseUrl!)
    loginUrl.username = restrictedLogin
    loginUrl.password = restrictedPassword
    restrictedPool = new Pool({ connectionString: loginUrl.toString(), max: 4 })
  })
  afterAll(async () => {
    await dispatchQueue?.close().catch(() => undefined)
    if (turnQueueMocked) vi.doUnmock("../../redis.js")
    if (dispatchRedis && dispatchRedis.status !== "end") await dispatchRedis.quit().catch(() => dispatchRedis?.disconnect())
    await restrictedPool?.end()
    await pool?.query(`REVOKE applymate_candidate FROM ${ident(restrictedLogin)}`).catch(() => undefined)
    await pool?.query(`DROP ROLE IF EXISTS ${ident(restrictedLogin)}`).catch(() => undefined)
    await pool?.end()
    if (priorBudgetFlag === undefined) delete process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV]
    else process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] = priorBudgetFlag
  })
  afterEach(async () => {
    for (const jobId of dispatchJobIds.splice(0)) {
      await dispatchQueue?.getJob(jobId).then(job => job?.remove()).catch(() => undefined)
    }
    for (const userId of fixtureUsers.splice(0)) await pool!.query('DELETE FROM "User" WHERE "id" = $1', [userId])
  })

  it("serializes the Reader-first path before the unique binding INSERT", async () => {
    const fixture = await seedDurableFixture(pool!)
    fixtureUsers.push(fixture.userId)
    const writerName = `rw-writer-${randomUUID().slice(0, 8)}`
    const reader = await candidateTransaction(restrictedPool!, fixture, `rw-reader-${randomUUID().slice(0, 8)}`)
    const readerPid = await pid(reader)
    const writerPool = restrictedNamedPool(writerName)
    let writerPromise: Promise<unknown> | undefined
    try {
      const owner = { userId: fixture.userId, sessionId: fixture.sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId }
      await expect(readRootContinuationLedger(reader as never, { owner, anchor: { ...fixture.anchor,
        receiptEventId: `wrong-${fixture.anchor.receiptEventId}` }, activeTaskRows: 0, totalTaskRows: 1 }))
        .rejects.toThrow("root_step_budget_history_invalid")
      await expect(readRootContinuationLedger(reader as never, { owner: { ...owner, userId: `foreign-${fixture.userId}` },
        anchor: fixture.anchor, activeTaskRows: 0, totalTaskRows: 1 }))
        .rejects.toThrow("root_step_budget_history_invalid")
      await expect(readRootContinuationLedger(reader as never, { owner, anchor: fixture.anchor, activeTaskRows: 0, totalTaskRows: 1 }))
        .resolves.toMatchObject({ remaining: 0, phase: "wake_candidate", waitId: fixture.waitId, stepId: fixture.candidateStepId })
      expect(await candidateBindingCount(pool!, fixture)).toBe(0)
      writerPromise = createPgTurnEngineStore(writerPool).bindRootBudgetWakeCandidate!(fixture.bindingInput)
      await waitForLockWait(pool!, writerName, readerPid)
      await reader.query("COMMIT")
      await expect(writerPromise).resolves.toMatchObject({ kind: "bound", waitId: fixture.waitId,
        step: { id: fixture.candidateStepId } })
      const verify = await candidateTransaction(restrictedPool!, fixture, `rw-check-${randomUUID().slice(0, 8)}`)
      try { await expect(readRootContinuationLedger(verify as never, { owner, anchor: fixture.anchor, activeTaskRows: 0, totalTaskRows: 1 }))
        .resolves.toMatchObject({ remaining: 0, phase: "wake_candidate", waitId: fixture.waitId, stepId: fixture.candidateStepId }) }
      finally { try { await verify.query("ROLLBACK") } finally { verify.release() } }
    } finally {
      if (reader) { await reader.query("ROLLBACK").catch(() => undefined); reader.release() }
      await writerPromise?.catch(() => undefined)
      await writerPool.end()
    }
  })

  it("serializes the Writer-first insert and consumes only after the parent Wait lock", async () => {
    const fixture = await seedDurableFixture(pool!)
    fixtureUsers.push(fixture.userId)
    const writerName = `rw-writer-${randomUUID().slice(0, 8)}`
    const readerName = `rw-reader-${randomUUID().slice(0, 8)}`
    const writerPool = restrictedNamedPool(writerName)
    const barrier = await holdSessionRow(pool!, fixture)
    const writerPromise = createPgTurnEngineStore(writerPool).bindRootBudgetWakeCandidate!(fixture.bindingInput)
    let reader: PoolClient | undefined
    let readerPromise: Promise<unknown> | undefined
    let barrierReleased = false
    try {
      const writerPid = await waitForLockWait(pool!, writerName, barrier.pid)
      readerPromise = (async () => {
        reader = await candidateTransaction(restrictedPool!, fixture, readerName)
        return readRootContinuationLedger(reader as never, {
          owner: { userId: fixture.userId, sessionId: fixture.sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId },
          anchor: fixture.anchor, activeTaskRows: 0, totalTaskRows: 1,
        })
      })()
      await waitForLockWait(pool!, readerName, [barrier.pid, writerPid])
      await releaseSessionRow(barrier)
      barrierReleased = true
      await expect(writerPromise).resolves.toMatchObject({ kind: "bound", waitId: fixture.waitId,
        step: { id: fixture.candidateStepId } })
      await expect(readerPromise).resolves.toMatchObject({ remaining: 0, phase: "wake_candidate", waitId: fixture.waitId,
        stepId: fixture.candidateStepId })
      await reader!.query("ROLLBACK")
    } finally {
      if (!barrierReleased) await releaseSessionRow(barrier)
      await writerPromise.catch(() => undefined)
      await readerPromise?.catch(() => undefined)
      if (reader) { await reader.query("ROLLBACK").catch(() => undefined); reader.release() }
      await writerPool.end()
    }
  })

  it("holds the definer FOR SHARE lock through commit and rejects cross-tenant scope", async () => {
    const first = await seedDurableFixture(pool!), second = await seedFixture(pool!)
    fixtureUsers.push(first.userId, second.userId)
    const writerPool = restrictedNamedPool(`rw-bind-${randomUUID().slice(0, 8)}`)
    try { await expect(createPgTurnEngineStore(writerPool).bindRootBudgetWakeCandidate!(first.bindingInput))
      .resolves.toMatchObject({ kind: "bound", waitId: first.waitId }) }
    finally { await writerPool.end() }
    const secondSeed = await pool!.connect()
    try { await secondSeed.query("BEGIN"); await insertBinding(secondSeed, second); await consumeWait(secondSeed, second); await secondSeed.query("COMMIT") }
    finally { await secondSeed.query("ROLLBACK").catch(() => undefined); secondSeed.release() }

    const reader = await candidateTransaction(restrictedPool!, first, `rw-share-${randomUUID().slice(0, 8)}`)
    const readerPid = await pid(reader)
    let updater: PoolClient | undefined
    let updatePromise: Promise<number> | undefined
    try {
      await expect(readRootContinuationLedger(reader as never, {
        owner: { userId: first.userId, sessionId: first.sessionId, turnId: first.turnId, rootTaskId: first.rootTaskId },
        anchor: first.anchor, activeTaskRows: 0, totalTaskRows: 1,
      })).resolves.toMatchObject({ remaining: 0, phase: "wake_candidate", waitId: first.waitId,
        stepId: first.candidateStepId })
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

function restrictedNamedPool(applicationName: string): Pool {
  const loginUrl = new URL(databaseUrl!)
  loginUrl.username = restrictedLogin
  loginUrl.password = restrictedPassword
  return new Pool({ connectionString: loginUrl.toString(), application_name: applicationName, max: 1 })
}

async function fixtureDispatchQueue(): Promise<Queue<TurnJobPayload>> {
  if (dispatchQueue) return dispatchQueue
  dispatchRedis = await connectDisposableRedis(redisUrl!)
  vi.doMock("../../redis.js", () => ({ redisConnection: dispatchRedis!, redisCommandConnection: dispatchRedis!,
    closeSharedRedisConnections: async () => undefined }))
  turnQueueMocked = true
  const { TURN_QUEUE_NAME } = await import("./turn-queue.js")
  dispatchQueue = new Queue<TurnJobPayload>(TURN_QUEUE_NAME, { connection: dispatchRedis, skipVersionCheck: true })
  await dispatchQueue.waitUntilReady()
  return dispatchQueue
}

async function connectDisposableRedis(url: string): Promise<Redis> {
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: null, enableReadyCheck: false,
    connectTimeout: 2_000, retryStrategy: attempt => attempt > 3 ? null : 100 })
  try {
    await redis.connect()
    await redis.ping()
    return redis
  } catch {
    redis.disconnect()
    throw new Error("Root Wait binding lock fixture could not connect to disposable Redis DB 15")
  }
}

function turnOwner(rootTaskId: string, lease: TurnLease): TurnExecutionOwnerFence {
  const owner = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease })
  if (owner.kind !== "turn") throw new Error("Root Wait fixture requires a Root Turn owner fence")
  return owner
}

async function seedDurableFixture(database: Pool): Promise<DurableFixture> {
  const suffix = randomUUID(), userId = `root-wait-ledger-user-${suffix}`, sessionId = `root-wait-ledger-session-${suffix}`
  const turnId = `root-wait-ledger-turn-${suffix}`, rootTaskId = `root-${turnId}`
  const rootStepId = `turn:${turnId}:step:0`, waitStepId = `turn:${turnId}:step:1`, childOwnerId = `root-wait-ledger-child-${suffix}`
  const policy = { ...defaultSubagentPolicy(), maxConcurrency: 8, maxFanOut: 8 }
  const taskStore = new PgSubagentTaskStore(database as unknown as PgSubagentPool)
  try {
    await database.query(`INSERT INTO public."User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
      [userId, `${userId}@example.invalid`])
    await database.query(`INSERT INTO public.agent_sessions ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, 'Root Wait binding ledger acceptance', 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId])
    await database.query(`INSERT INTO public.agent_turns
      ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "updatedAt")
      VALUES ($1, $2, $3, 'queued', 'user', $4::jsonb, $5::jsonb, '{}'::jsonb, $6::jsonb, CURRENT_TIMESTAMP)`,
    [turnId, sessionId, userId, JSON.stringify({ goal: "Exercise the Root Wait binding reader and writer" }), JSON.stringify(MODEL_SNAPSHOT), JSON.stringify(BUDGET_SNAPSHOT)])

    const initialLease = await claimTurnLease(database, { turnId, sessionId, ownerId: `root-wait-ledger-initial-${suffix}` })
    const roots = createPgRootTaskStore(database as unknown as PgSubagentPool)
    const root = await roots.ensure({ lease: initialLease, goal: "Exercise a production Root Wait binding",
      allowedActions: ["agent.plan", ...TASK_GRAPH_TEMPLATES.scout.allowedActions], modelProfileSnapshot: MODEL_SNAPSHOT,
      toolPolicySnapshot: {}, budgetSnapshot: BUDGET_SNAPSHOT })
    if (root.id !== rootTaskId) throw new Error("Root Wait fixture did not create its exact Root task")
    const owner = turnOwner(root.id, initialLease), store = createPgTurnEngineStore(database)
    const started = await store.startStep({ owner, stepId: rootStepId, ordinal: 0, attempt: 1,
      inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL_SNAPSHOT, now: new Date() })
    const stepStarted = await store.appendEvent({ owner, id: `turn:${turnId}:event:step-started:${rootStepId}`, itemId: null,
      type: "step.started", correlationId: rootStepId, causationId: null,
      idempotencyKey: `turn:${turnId}:event:step-started:${rootStepId}`,
      payload: { stepId: rootStepId, ordinal: started.ordinal, taskId: rootTaskId } })
    const planContext = await new StepContextBuilder(createPgInputClaimStore(database, { userId }), createPgContextOwnerFence(database)).build({
      scope: { userId }, sessionId, turnId, stepId: rootStepId, taskId: rootTaskId,
      snapshot: { system: [], profile: [], goal: { id: turnId, content: { goal: "Exercise a production Root Wait binding" } },
        steerHistory: [], businessRefs: [], toolObservations: [], taskGraphRevision: 0 },
      lease: { ownerId: initialLease.ownerId, leaseVersion: initialLease.leaseVersion, now: new Date() },
    })
    const agenda = buildCognitiveActionAgenda(planContext)
    const agendaReceipt = buildCognitiveAgendaStepReceipt({ scope: { sessionId, turnId, taskId: rootTaskId, stepId: rootStepId },
      rootTaskId, context: planContext, agenda, inputThroughSequence: planContext.inputThroughSequence, consumedInputIds: planContext.consumedInputIds })
    const agendaKey = cognitiveAgendaReceiptIdempotencyKey(rootStepId)
    if (!agendaReceipt || !agendaKey) throw new Error("Root Wait fixture could not build the canonical agenda receipt")
    const agendaEventKey = `turn:${turnId}:event:${agendaKey}`
    await store.appendEvent({ owner, id: agendaEventKey, itemId: null, type: COGNITIVE_AGENDA_EVENT_TYPE,
      correlationId: rootStepId, causationId: stepStarted.id,
      idempotencyKey: agendaEventKey, payload: toRepositoryJson(agendaReceipt) })
    const plan = await createPgTaskGraphCommandPort(database as unknown as PgSubagentPool).appendAndSchedule({
      scope: { userId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, stepId: rootStepId,
        turnLeaseOwner: initialLease.ownerId, turnLeaseVersion: initialLease.leaseVersion,
        parentLeaseOwner: initialLease.ownerId, parentAttemptCount: 1 },
      proposal: { expectedRevision: 0, nodes: [{ key: "wait-target", templateId: "scout",
        goal: "Create one exact durable wait target", successCriteria: ["Keep the TaskGraph receipt durable"], dependsOn: [],
        verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout" as const,
          criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte" as const, minimum: 1 } }] } }] },
      templates: TASK_GRAPH_TEMPLATES,
    })
    expect(plan.status).toBe("accepted")
    const children = await database.query<{ id: string }>(`SELECT "id" FROM public.sub_agent_tasks
      WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "parentTaskId" = $3`, [sessionId, turnId, rootTaskId])
    if (children.rows.length !== 1) throw new Error("Root Wait fixture did not persist one TaskGraph child")
    const childTaskId = children.rows[0]!.id
    const childLease = await taskStore.claim({ taskId: childTaskId, sessionId, ownerId: childOwnerId, policy, now: new Date() })
    if (!childLease || childLease.status !== "running" || !Number.isSafeInteger(childLease.attemptCount)) {
      throw new Error("Root Wait fixture could not claim the TaskGraph child")
    }

    const receipt = await database.query<{ id: string }>(`SELECT "id" FROM public.agent_events WHERE "sessionId" = $1
      AND "turnId" = $2 AND "taskId" = $3 AND "idempotencyKey" = $4`,
    [sessionId, turnId, rootTaskId, taskGraphProposalKey(rootTaskId, 0)])
    if (receipt.rows.length !== 1) throw new Error("Root Wait fixture could not read the committed TaskGraph receipt")
    await store.updateStep({ owner, stepId: rootStepId, status: "completed", finishReason: null, errorCode: null,
      inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
    const stepCompleted = await store.appendEvent({ owner, id: `turn:${turnId}:event:step-completed:${rootStepId}`, itemId: null,
      type: "step.completed", correlationId: rootStepId, causationId: receipt.rows[0]!.id,
      idempotencyKey: `turn:${turnId}:event:step-completed:${rootStepId}`,
      payload: { stepId: rootStepId, status: "completed", taskId: rootTaskId, toolCallCount: 1 } })
    const wait = await store.startRootStepOrWait!({ owner, stepId: waitStepId, ordinal: 1, attempt: 1,
      inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL_SNAPSHOT,
      now: new Date(), causationId: stepCompleted.id })
    if (wait.kind !== "waiting") throw new Error("Root Wait fixture did not persist its production Wait")
    const persistedAnchor = await database.query<{ anchorKind: string; receiptEventId: string; stepId: string; stepOrdinal: number; revision: number | null }>(
      `SELECT "anchorKind", "anchorReceiptEventId" AS "receiptEventId", "anchorStepId" AS "stepId",
          "anchorStepOrdinal" AS "stepOrdinal", "anchorRevision" AS "revision"
        FROM public.agent_root_budget_waits WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3`, [wait.waitId, userId, sessionId])
    const anchorRow = persistedAnchor.rows[0]
    if (persistedAnchor.rows.length !== 1 || !anchorRow || anchorRow.anchorKind !== "task_graph"
      || anchorRow.receiptEventId !== receipt.rows[0]!.id || anchorRow.stepId !== rootStepId
      || Number(anchorRow.stepOrdinal) !== 0 || Number(anchorRow.revision) !== 1) {
      throw new Error("Root Wait fixture did not persist the exact TaskGraph receipt anchor")
    }
    await roots.finish({ lease: initialLease, rootTaskId, result: { status: "waiting_for_dependency", stepCount: 2,
      toolCallCount: 1, waitId: wait.waitId, waitKind: "root_budget" }, now: new Date() })
    const handoff = await createRootBudgetWaitHandoff(database as unknown as RootBudgetWaitPool)({
      lease: initialLease, waitId: wait.waitId, now: new Date(),
    })
    if (handoff.status !== "suspended") throw new Error("Root Wait fixture handoff did not suspend the exact Turn")

    const activeChild = await taskStore.get(childTaskId, sessionId)
    const suspendedWait = await database.query<{ status: string; targetTaskIds: unknown; suspendedAt: Date | null }>(
      `SELECT "status", "targetTaskIds", "suspendedAt" FROM public.agent_root_budget_waits
        WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "rootTaskId" = $5`,
    [wait.waitId, userId, sessionId, turnId, rootTaskId])
    const targetIds = suspendedWait.rows[0]?.targetTaskIds
    if (!activeChild || activeChild.status !== "running" || activeChild.leaseOwner !== childOwnerId
      || suspendedWait.rows.length !== 1 || suspendedWait.rows[0]?.status !== "waiting"
      || !(suspendedWait.rows[0]?.suspendedAt instanceof Date) || !Array.isArray(targetIds)
      || targetIds.length !== 1 || targetIds[0] !== childTaskId) {
      throw new Error("Root Wait fixture did not suspend with its exact child still active")
    }
    expect(await taskStore.finish({ taskId: childTaskId, sessionId, ownerId: childOwnerId,
      attemptCount: childLease.attemptCount, status: "failed", failureReason: "task_graph_verification_unverified",
      retryDisposition: "terminal", now: new Date() })).toBe("failed")
    const terminalChild = await database.query<{ status: string; completedAt: Date | null; leaseOwner: string | null }>(
      `SELECT "status", "completedAt", "leaseOwner" FROM public.sub_agent_tasks
        WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4`,
    [childTaskId, sessionId, turnId, rootTaskId])
    if (terminalChild.rows.length !== 1 || terminalChild.rows[0]?.status !== "failed"
      || !(terminalChild.rows[0]?.completedAt instanceof Date) || terminalChild.rows[0]?.leaseOwner !== null) {
      throw new Error("Root Wait fixture did not terminalize the exact child after suspension")
    }

    const resolution = await resolveRootBudgetWait({ pool: database, userId, sessionId, waitId: wait.waitId, now: new Date() })
    expect(resolution).toMatchObject({ status: "ready", dispatched: true })

    const pendingDispatches = await database.query<{ id: string; aggregateId: string; idempotencyKey: string; payload: unknown; attemptCount: number }>(
      `SELECT "id", "aggregateId", "idempotencyKey", "payload", "attemptCount" FROM public.agent_outbox
        WHERE "topic" = 'agent.turn.dispatch' AND "publishedAt" IS NULL ORDER BY "createdAt", "id" LIMIT 2`)
    const pendingPayload = pendingDispatches.rows[0]?.payload
    if (pendingDispatches.rows.length !== 1 || pendingDispatches.rows[0]?.aggregateId !== sessionId
      || pendingDispatches.rows[0]?.idempotencyKey !== `turn-dispatch:${turnId}`
      || Number(pendingDispatches.rows[0]?.attemptCount) !== 0
      || pendingPayload === null || typeof pendingPayload !== "object" || Array.isArray(pendingPayload)
      || !("turnId" in pendingPayload) || pendingPayload.turnId !== turnId
      || !("sessionId" in pendingPayload) || pendingPayload.sessionId !== sessionId
      || !("ownerId" in pendingPayload) || pendingPayload.ownerId !== `root-budget-wait:${wait.waitId}`) {
      throw new Error("Root Wait fixture has no unique exact pending dispatch to publish")
    }
    const queue = await fixtureDispatchQueue(), jobId = turnJobId(turnId, 0)
    expect(await queue.getJob(jobId)).toBeUndefined()
    dispatchJobIds.push(jobId)
    const dispatchCount = await dispatchPendingTurnOutbox(database, queue, 1)
    expect(dispatchCount).toBe(1)
    const publishedJob = await queue.getJob(jobId)
    expect(publishedJob).toBeDefined()
    expect(publishedJob?.name).toBe("turn")
    expect(publishedJob?.data).toEqual({ turnId, sessionId, ownerId: `root-budget-wait:${wait.waitId}` })
    expect(publishedJob?.opts.attempts).toBe(5)
    await expect(publishedJob?.getState()).resolves.toBe("waiting")
    const publishedDispatch = await database.query<{ attemptCount: number; publishedAt: Date | null; lastError: string | null }>(
      `SELECT "attemptCount", "publishedAt", "lastError" FROM public.agent_outbox WHERE "id" = $1 AND "aggregateId" = $2`,
      [pendingDispatches.rows[0]!.id, sessionId])
    expect(publishedDispatch.rows).toEqual([{ attemptCount: 1, publishedAt: expect.any(Date), lastError: null }])

    const lease = await claimTurnLease(database, { turnId, sessionId, ownerId: `root-wait-ledger-resume-${suffix}` })
    const resumedRoot = await roots.ensure({ lease, goal: "Exercise a production Root Wait binding",
      allowedActions: ["agent.plan", "jobs.search"], modelProfileSnapshot: MODEL_SNAPSHOT,
      toolPolicySnapshot: {}, budgetSnapshot: BUDGET_SNAPSHOT })
    if (resumedRoot.id !== rootTaskId) throw new Error("Root Wait fixture resumed a different Root task")
    const resumedOwner = turnOwner(rootTaskId, lease)
    const candidate = await store.startRootBudgetWakeCandidate!({ owner: resumedOwner, waitId: wait.waitId,
      inputThroughSequence: 0n, modelProfileSnapshot: MODEL_SNAPSHOT })
    if (candidate.kind !== "candidate" || candidate.binding !== "unbound" || candidate.step.id !== rootBudgetWaitCandidateStepId(wait.waitId)) {
      throw new Error("Root Wait fixture did not create the exact unbound wake candidate")
    }
    const contextInput = rootBudgetWaitContextInputFromOutcome(candidate.projection.outcome)
    const block = contextInput && rootBudgetWaitContextBlock(contextInput)
    if (!contextInput || contextInput.waitId !== wait.waitId || !block) throw new Error("Root Wait fixture could not bind its strict outcome context")
    const context: StepContext = { schemaVersion: "agent-harness.v2", sessionId, turnId, stepId: candidate.step.id,
      inputThroughSequence: 0n, consumedInputIds: [], blocks: [block], canonicalJson: "{}" }
    const model = { profile: PROFILE } as unknown as ModelAdapter
    const preparedRequest = buildModelRequest({ context, model, tools: [], sessionId, turnId, stepId: candidate.step.id,
      userId, taskId: rootTaskId, rootTaskId, signal: new AbortController().signal })
    const anchor = { kind: "task_graph" as const, receiptEventId: anchorRow.receiptEventId,
      stepId: anchorRow.stepId, stepOrdinal: Number(anchorRow.stepOrdinal), revision: Number(anchorRow.revision) }
    return { userId, sessionId, turnId, rootTaskId, waitId: wait.waitId, waitStepId, candidateStepId: candidate.step.id,
      anchor,
      bindingInput: { owner: resumedOwner, waitId: wait.waitId, context, preparedRequest } }
  } catch (error: unknown) {
    await database.query(`DELETE FROM public.agent_outbox WHERE "aggregateId" = $1`, [sessionId]).catch(() => undefined)
    await database.query(`DELETE FROM public."User" WHERE "id" = $1`, [userId]).catch(() => undefined)
    throw error
  }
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

async function candidateTransaction(database: Pool, fixture: WaitScope, name: string): Promise<PoolClient> {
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

async function candidateBindingCount(database: Pool, value: WaitScope): Promise<number> {
  const result = await database.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM public.agent_root_budget_wait_bindings
    WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "waitId" = $5`,
  [value.userId, value.sessionId, value.turnId, value.rootTaskId, value.waitId])
  return result.rows[0]?.count ?? 0
}

async function pid(client: PoolClient): Promise<number> {
  const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
  return result.rows[0]!.pid
}

async function waitForLockWait(database: Pool, name: string, blockerPids: number | readonly number[]): Promise<number> {
  const expectedBlockers = typeof blockerPids === "number" ? [blockerPids] : blockerPids
  const deadline = Date.now() + 7_000
  while (Date.now() < deadline) {
    const result = await database.query<{ pid: number; usename: string; state: string; wait_event_type: string | null; blockers: number[]; query: string }>(`SELECT pid, usename, state,
      wait_event_type, pg_blocking_pids(pid) AS blockers, query FROM pg_stat_activity WHERE application_name = $1`, [name])
    const activity = result.rows[0]
    const blockers = Array.isArray(activity?.blockers) ? activity.blockers.map(Number) : []
    if (activity?.usename === restrictedLogin && activity.state === "active" && activity.wait_event_type === "Lock"
      && expectedBlockers.every(pid => blockers.includes(pid))
      && /agent_sessions/i.test(activity.query) && /FOR UPDATE/i.test(activity.query)) return Number(activity.pid)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error("Root Wait binding barrier did not observe the expected production Session lock queue")
}

async function holdSessionRow(database: Pool, fixture: WaitScope): Promise<{ client: PoolClient; pid: number; released: boolean }> {
  const client = await database.connect()
  try {
    await client.query("BEGIN")
    const locked = await client.query(`SELECT "id" FROM public.agent_sessions WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`,
      [fixture.sessionId, fixture.userId])
    const pid = Number((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid)
    if (locked.rowCount !== 1 || !Number.isSafeInteger(pid) || pid < 1) throw new Error("Root Wait Session barrier could not lock its exact owner row")
    return { client, pid, released: false }
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    client.release()
    throw error
  }
}

async function releaseSessionRow(barrier: { client: PoolClient; released: boolean }): Promise<void> {
  if (barrier.released) return
  barrier.released = true
  try { await barrier.client.query("COMMIT") }
  finally { barrier.client.release() }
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

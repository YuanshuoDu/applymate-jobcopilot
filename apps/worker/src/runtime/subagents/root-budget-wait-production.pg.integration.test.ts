import { randomUUID } from "node:crypto"

import { Pool, type PoolClient } from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { resolveRootBudgetWait } from "./root-budget-wait-resolver.js"
import { reconcileRootBudgetWaits } from "./root-budget-wait-resolver-scheduler.js"
import type { RootBudgetWaitPool } from "./root-budget-wait-db.js"
import { postgresRootBudgetWaitDiscovery } from "./root-budget-wait-discovery-capability.js"
import type { RootBudgetWaitDiscovery } from "./root-budget-wait-discovery-capability.js"
import type { RootBudgetWaitDiscoveredCandidate } from "./root-budget-wait-discovery-candidate.js"

const DATABASE = "applymate_agent_brain_ci"
const SCANNER_ROLE = "applymate_root_wait_discovery_login"
const DEFINER_ROLE = "applymate_root_wait_discovery_owner"
function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL, required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root Wait discovery needs its named disposable PostgreSQL service")
    return null
  }
  const url = new URL(value)
  if (value !== process.env.DATABASE_URL || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE}` || url.search || url.hash) {
    throw new Error("Root Wait discovery accepts only the exact loopback disposable database")
  }
  return value
}
type Seed = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string; waitId: string }>
const url = disposableUrl(), describePg = url ? describe : describe.skip
let pool: Pool | undefined, scannerPool: Pool | undefined, candidatePool: Pool | undefined
let discovery: RootBudgetWaitDiscovery
let scannerPassword: string | undefined
const seeds: Seed[] = []
const quoteIdent = (value: string) => `"${value.replaceAll('"', '""')}"`

async function seed(owner: "one" | "two" | "z", status: "waiting" | "ready" = "waiting"): Promise<Seed> {
  const suffix = randomUUID(), prefix = `!root-budget-discovery-${owner}-${suffix}`
  const value = { userId: `discovery-user-${suffix}`, sessionId: `${prefix}-session`, turnId: `${prefix}-turn`,
    rootTaskId: `${prefix}-root`, stepId: `${prefix}-wait-step`, waitId: `${prefix}-wait` }
  await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, clock_timestamp())`,
    [value.userId, `${value.userId}@example.invalid`])
  await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'restricted root wait discovery witness', 'running', 'test', clock_timestamp())`, [value.sessionId, value.userId])
  await pool!.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot",
    "toolPolicySnapshot", "budgetSnapshot", "updatedAt") VALUES ($1, $2, $3, 'waiting_for_dependency', 'system', '{}'::jsonb,
    '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, clock_timestamp())`, [value.turnId, value.sessionId, value.userId])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth",
    "role", "taskType", "status", "goal", "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema",
    "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "updatedAt")
    VALUES ($1, $2, $3, NULL, NULL, '/root', 0, 'orchestrator', 'root', 'waiting', 'restricted root wait discovery witness',
      '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 2, clock_timestamp())`,
  [value.rootTaskId, value.sessionId, value.turnId])
  await pool!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = "id" WHERE "id" = $1`, [value.rootTaskId])
  await pool!.query(`UPDATE "agent_turns" SET "rootTaskId" = $2 WHERE "id" = $1 AND "sessionId" = $3`,
    [value.turnId, value.rootTaskId, value.sessionId])
  const anchorStep = `${prefix}-anchor-step`, targetId = `${prefix}-target`
  await pool!.query(`INSERT INTO "agent_steps" ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status",
    "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot") VALUES ($1, $2, $3, $4, 0, 1, 'completed', 0, '[]'::jsonb, '{}'::jsonb),
    ($5, $2, $3, $4, 1, 1, 'waiting_for_dependency', 0, '[]'::jsonb, '{}'::jsonb)`,
  [anchorStep, value.sessionId, value.turnId, value.rootTaskId, value.stepId])
  await pool!.query(`INSERT INTO "agent_root_budget_waits" ("id", "userId", "sessionId", "turnId", "rootTaskId", "stepId",
    "idempotencyKey", "protocolVersion", "anchorKind", "anchorReceiptEventId", "anchorStepId", "anchorStepOrdinal", "anchorRevision",
    "targetTaskIds", "matchedTaskIds", "status", "deadlineAt", "result", "createdAt", "updatedAt", "resolvedAt")
    VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'native_command', $8, $9, 0, NULL, $10::jsonb, $11::jsonb, $12,
      clock_timestamp() + INTERVAL '5 minutes', $13::jsonb, clock_timestamp(), clock_timestamp(),
      CASE WHEN $12 = 'waiting' THEN NULL ELSE clock_timestamp() END)`,
  [value.waitId, value.userId, value.sessionId, value.turnId, value.rootTaskId, value.stepId, `${value.rootTaskId}:wait`, `${prefix}-receipt`,
    anchorStep, JSON.stringify([targetId]), JSON.stringify(status === "ready" ? [targetId] : []), status, JSON.stringify({ status })])
  seeds.push(value)
  return value
}

async function resetCursor(): Promise<void> {
  await pool!.query("DELETE FROM root_wait_discovery.pending_candidates")
  await pool!.query("DELETE FROM root_wait_discovery.retry_queue")
  await pool!.query(`UPDATE root_wait_discovery.scan_state SET after_turn_id = NULL, after_wait_id = NULL,
    cycle_max_turn_id = NULL, cycle_max_wait_id = NULL, pending_turn_id = NULL, pending_wait_id = NULL,
    pending_cycle_max_turn_id = NULL, pending_cycle_max_wait_id = NULL, pending_page_id = NULL,
    pending_capacity_limited = FALSE,
    lease_token = NULL, lease_expires_at = NULL WHERE id`)
}

async function clearFixtureRows(): Promise<void> {
  for (const fixture of seeds) await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [fixture.userId])
  seeds.length = 0
  await resetCursor()
}

async function candidateConnection(work: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await candidatePool!.connect()
  try { await client.query("SET ROLE applymate_candidate"); await work(client) }
  finally { await client.query("RESET ROLE"); client.release() }
}

describePg("restricted Root Wait discovery on disposable PostgreSQL", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: url!, max: 5 })
    scannerPassword = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "")
    await pool.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} PASSWORD '${scannerPassword}'`)
    const scannerUrl = new URL(url!)
    scannerUrl.username = SCANNER_ROLE
    scannerUrl.password = scannerPassword
    scannerPool = new Pool({ connectionString: scannerUrl.toString(), max: 1 })
    candidatePool = new Pool({ connectionString: url!, max: 2 })
    discovery = postgresRootBudgetWaitDiscovery(scannerPool, candidatePool)
    expect(await discovery.verify()).toBe(true)
  })

  beforeEach(async () => { await clearFixtureRows() })

  afterAll(async () => {
    await pool?.query("DELETE FROM root_wait_discovery.pending_candidates").catch(() => undefined)
    await pool?.query("DELETE FROM root_wait_discovery.retry_queue").catch(() => undefined)
    await pool?.query(`UPDATE root_wait_discovery.scan_state SET after_turn_id = NULL, after_wait_id = NULL,
      cycle_max_turn_id = NULL, cycle_max_wait_id = NULL, pending_turn_id = NULL, pending_wait_id = NULL,
      pending_cycle_max_turn_id = NULL, pending_cycle_max_wait_id = NULL, pending_page_id = NULL,
      pending_capacity_limited = FALSE,
      lease_token = NULL, lease_expires_at = NULL WHERE id`).catch(() => undefined)
    for (const fixture of seeds) await pool?.query(`DELETE FROM "User" WHERE "id" = $1`, [fixture.userId]).catch(() => undefined)
    await scannerPool?.end()
    await candidatePool?.end()
    await pool?.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD NULL`).catch(() => undefined)
    await pool?.end()
  })

  it("discovers two owners through the fixed function despite a forged scanner GUC and denies direct table reads", async () => {
    const first = await seed("one"), second = await seed("two")
    await resetCursor()
    const scanner = await scannerPool!.connect()
    try {
      await scanner.query("SELECT set_config('app.user_id', $1, false)", [first.userId])
      await expect(scanner.query(`SELECT "id", "userId" FROM public.agent_root_budget_waits WHERE "id" = $1`, [first.waitId]))
        .rejects.toMatchObject({ code: "42501" })
      await expect(scanner.query(`SELECT protocol_version FROM root_wait_discovery.scan_state`)).rejects.toMatchObject({ code: "42501" })
      await expect(scanner.query(`SELECT wait_id FROM root_wait_discovery.pending_candidates`)).rejects.toMatchObject({ code: "42501" })
      await expect(scanner.query(`SELECT wait_id FROM root_wait_discovery.retry_queue`)).rejects.toMatchObject({ code: "42501" })
    } finally { scanner.release() }

    const eligible = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.agent_root_budget_waits
      WHERE "consumedAt" IS NULL AND "suspendedAt" IS NULL AND "status" IN ('waiting','ready','timed_out','interrupted','closed','scope_conflict')`)
    const pageLimit = Math.ceil(Number(eligible.rows[0]?.count ?? 0) / 100) + 2
    const seen = new Map<string, RootBudgetWaitDiscoveredCandidate>()
    for (let index = 0; index < pageLimit && (seen.size < 2 || !seen.has(first.waitId) || !seen.has(second.waitId)); index += 1) {
      const page = await discovery.claimPage(100)
      expect(page).not.toBeNull()
      expect(page!.status).not.toBe("busy")
      expect(page!.leaseToken).toMatch(/^[0-9a-f-]{36}$/i)
      expect(page!.candidates.length).toBeLessThanOrEqual(100)
      for (const value of page!.candidates) {
        expect(Object.keys(value).sort()).toEqual(["delivery", "protocolVersion", "rootTaskId", "sessionId", "stepId", "turnId", "userId", "waitId"])
        seen.set(value.waitId, value)
        expect(await discovery.completeCandidate(page!.leaseToken!, value)).toBe(true)
      }
      expect(await discovery.acknowledgePage(page!.leaseToken!)).toBe(true)
    }
    expect(seen.get(first.waitId)).toEqual({ delivery: "fresh", protocolVersion: 1, waitId: first.waitId, userId: first.userId,
      sessionId: first.sessionId, turnId: first.turnId, rootTaskId: first.rootTaskId, stepId: first.stepId })
    expect(seen.get(second.waitId)).toEqual({ delivery: "fresh", protocolVersion: 1, waitId: second.waitId, userId: second.userId,
      sessionId: second.sessionId, turnId: second.turnId, rootTaskId: second.rootTaskId, stepId: second.stepId })
  })

  it("denies non-scanner function execution and rejects a GUC-only owner mismatch in tenant revalidation", async () => {
    const first = await seed("one"), second = await seed("two")
    await candidateConnection(async client => {
      await expect(client.query("SELECT * FROM root_wait_discovery.claim_page(1)")).rejects.toMatchObject({ code: "42501" })
      await expect(client.query("SELECT * FROM root_wait_discovery.complete_candidate(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)"))
        .rejects.toMatchObject({ code: "42501" })
      await expect(client.query("SELECT * FROM root_wait_discovery.defer_candidate(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)"))
        .rejects.toMatchObject({ code: "42501" })
      await client.query("BEGIN")
      try {
        await client.query("SELECT set_config('app.user_id', $1, true)", [first.userId])
        const rows = await client.query(`SELECT "id", "userId" FROM public.agent_root_budget_waits WHERE "id" = ANY($1::text[])`,
          [[first.waitId, second.waitId]])
        expect(rows.rows).toEqual([{ id: first.waitId, userId: first.userId }])
        await client.query("ROLLBACK")
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined)
        throw error
      }
    })

    const scopedPool: RootBudgetWaitPool = { async connect() {
      const client = await candidatePool!.connect()
      await client.query("SET ROLE applymate_candidate")
      await client.query("SELECT set_config('app.user_id', $1, false)", [second.userId])
      return client
    } }
    const mismatched = { delivery: "fresh" as const, protocolVersion: 1, waitId: first.waitId, userId: second.userId,
      sessionId: first.sessionId, turnId: first.turnId, rootTaskId: first.rootTaskId, stepId: first.stepId }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(resolveRootBudgetWait({ pool: scopedPool, userId: first.userId, sessionId: first.sessionId, waitId: first.waitId,
        expectedCandidate: mismatched, now: new Date() })).rejects.toMatchObject({ code: "wait_invalid" })
    }
    const state = await pool!.query<{ status: string }>(`SELECT "status" FROM public.agent_root_budget_waits WHERE "id" = $1`, [first.waitId])
    expect(state.rows).toEqual([{ status: "waiting" }])
  })

  it("rejects unsafe role attributes, membership paths, and direct table grants", async () => {
    const bridge = `root_wait_probe_${randomUUID().replaceAll("-", "")}`
    const leaf = `${bridge}_leaf`
    await pool!.query(`CREATE ROLE ${quoteIdent(bridge)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    await pool!.query(`CREATE ROLE ${quoteIdent(leaf)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    try {
      await pool!.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} BYPASSRLS`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} NOBYPASSRLS`)

      await pool!.query(`GRANT ${quoteIdent(bridge)} TO ${quoteIdent(SCANNER_ROLE)} WITH ADMIN OPTION`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`REVOKE ${quoteIdent(bridge)} FROM ${quoteIdent(SCANNER_ROLE)}`)

      await pool!.query(`GRANT ${quoteIdent(bridge)} TO ${quoteIdent(SCANNER_ROLE)}`)
      await pool!.query(`GRANT ${quoteIdent(leaf)} TO ${quoteIdent(bridge)}`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`REVOKE ${quoteIdent(leaf)} FROM ${quoteIdent(bridge)}`)
      await pool!.query(`REVOKE ${quoteIdent(bridge)} FROM ${quoteIdent(SCANNER_ROLE)}`)

      await pool!.query(`GRANT SELECT ON public.agent_root_budget_waits TO ${quoteIdent(SCANNER_ROLE)}`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`REVOKE SELECT ON public.agent_root_budget_waits FROM ${quoteIdent(SCANNER_ROLE)}`)
      expect(await discovery.verify()).toBe(true)
    } finally {
      await pool!.query(`REVOKE ${quoteIdent(bridge)} FROM ${quoteIdent(SCANNER_ROLE)}`).catch(() => undefined)
      await pool!.query(`REVOKE ${quoteIdent(leaf)} FROM ${quoteIdent(bridge)}`).catch(() => undefined)
      await pool!.query(`DROP ROLE IF EXISTS ${quoteIdent(leaf)}`).catch(() => undefined)
      await pool!.query(`DROP ROLE IF EXISTS ${quoteIdent(bridge)}`).catch(() => undefined)
      await pool!.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`).catch(() => undefined)
      await pool!.query(`REVOKE SELECT ON public.agent_root_budget_waits FROM ${quoteIdent(SCANNER_ROLE)}`).catch(() => undefined)
    }
  })

  it("fails closed on function, policy, and Wait-table ownership drift", async () => {
    const claim = "root_wait_discovery.claim_page(integer)"
    await pool!.query(`ALTER FUNCTION ${claim} SET search_path = public, pg_catalog`)
    expect(await discovery.verify()).toBe(false)
    await pool!.query(`ALTER FUNCTION ${claim} RESET search_path`)

    await pool!.query(`REVOKE EXECUTE ON FUNCTION ${claim} FROM ${quoteIdent(SCANNER_ROLE)}`)
    expect(await discovery.verify()).toBe(false)
    await pool!.query(`GRANT EXECUTE ON FUNCTION ${claim} TO ${quoteIdent(SCANNER_ROLE)}`)

    await pool!.query(`ALTER POLICY agent_root_budget_wait_discovery_select ON public.agent_root_budget_waits TO PUBLIC`)
    expect(await discovery.verify()).toBe(false)
    await pool!.query(`ALTER POLICY agent_root_budget_wait_discovery_select ON public.agent_root_budget_waits TO ${quoteIdent(DEFINER_ROLE)}`)

    const owner = await pool!.query<{ name: string }>(`SELECT pg_catalog.pg_get_userbyid(relowner) AS name
      FROM pg_catalog.pg_class WHERE oid = 'public.agent_root_budget_waits'::regclass`)
    await pool!.query(`GRANT CREATE ON SCHEMA public TO ${quoteIdent(DEFINER_ROLE)}`)
    try {
      await pool!.query(`ALTER TABLE public.agent_root_budget_waits OWNER TO ${quoteIdent(DEFINER_ROLE)}`)
      expect(await discovery.verify()).toBe(false)
    } finally {
      await pool!.query(`ALTER TABLE public.agent_root_budget_waits OWNER TO ${quoteIdent(owner.rows[0]!.name)}`)
      await pool!.query(`REVOKE CREATE ON SCHEMA public FROM ${quoteIdent(DEFINER_ROLE)}`)
    }
    expect(await discovery.verify()).toBe(true)
  })

  it("rotates fair pages, serializes scanner claims, reclaims expired leases, and rejects stale tokens", async () => {
    const first = await seed("one"), second = await seed("two")
    await resetCursor()
    const eligible = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.agent_root_budget_waits
      WHERE "consumedAt" IS NULL AND "suspendedAt" IS NULL AND "status" IN ('waiting','ready','timed_out','interrupted','closed','scope_conflict')`)
    const maximum = Number(eligible.rows[0]?.count ?? 0) + 3
    const seen = new Set<string>()
    let wrapped = false
    for (let index = 0; index < maximum; index += 1) {
      const page = await discovery.claimPage(2)
      expect(page).not.toBeNull()
      expect(page!.status).not.toBe("busy")
      expect(page!.leaseToken).toBeTruthy()
      const waitId = page!.candidates[0]?.waitId
      for (const candidate of page!.candidates) expect(await discovery.completeCandidate(page!.leaseToken!, candidate)).toBe(true)
      expect(await discovery.acknowledgePage(page!.leaseToken!)).toBe(true)
      if (!waitId) continue
      if (seen.has(waitId)) { wrapped = true; break }
      seen.add(waitId)
    }
    expect(seen.has(first.waitId)).toBe(true)
    expect(seen.has(second.waitId)).toBe(true)
    expect(wrapped).toBe(true)

    await resetCursor()
    const secondScanner = postgresRootBudgetWaitDiscovery(scannerPool!, candidatePool!)
    const simultaneous = await Promise.all([discovery.claimPage(2), secondScanner.claimPage(2)])
    expect(simultaneous.map(page => page?.status).sort()).toEqual(["busy", "claimed"])
    const winner = simultaneous.find(page => page?.status === "claimed")!
    for (const candidate of winner.candidates) expect(await discovery.completeCandidate(winner.leaseToken!, candidate)).toBe(true)
    expect(await discovery.acknowledgePage(winner.leaseToken!)).toBe(true)

    await resetCursor()
    const abandoned = await discovery.claimPage(2)
    expect(abandoned?.status).toBe("claimed")
    const abandonedToken = abandoned!.leaseToken!
    expect(await discovery.acknowledgePage(abandonedToken)).toBe(false)
    const firstCandidate = abandoned!.candidates[0]!
    expect(await discovery.completeCandidate(abandonedToken, { ...firstCandidate, userId: "forged-owner" })).toBe(false)
    expect(await discovery.acknowledgePage(abandonedToken)).toBe(false)
    const before = await pool!.query(`SELECT after_turn_id, after_wait_id FROM root_wait_discovery.scan_state WHERE id`)
    expect(await discovery.acknowledgePage("123e4567-e89b-42d3-a456-426614174000")).toBe(false)
    expect(await pool!.query(`SELECT after_turn_id, after_wait_id FROM root_wait_discovery.scan_state WHERE id`)).toEqual(before)
    await pool!.query(`UPDATE root_wait_discovery.scan_state SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id`)
    expect(await discovery.renewPage(abandonedToken)).toBe(false)
    const malformedConstraint = await pool!.query<{ definition: string }>(`SELECT pg_catalog.pg_get_constraintdef(oid) AS definition
      FROM pg_catalog.pg_constraint WHERE conrelid = 'root_wait_discovery.scan_state'::regclass
        AND conname = 'root_wait_discovery_cursor_pair_check'`)
    expect(malformedConstraint.rows).toHaveLength(1)
    await pool!.query(`ALTER TABLE root_wait_discovery.scan_state DROP CONSTRAINT root_wait_discovery_cursor_pair_check`)
    try {
      await pool!.query(`UPDATE root_wait_discovery.scan_state SET after_turn_id = 'forged-turn', after_wait_id = NULL,
        cycle_max_turn_id = 'forged-turn', cycle_max_wait_id = 'forged-wait' WHERE id`)
      const malformedBefore = await pool!.query(`SELECT after_turn_id, after_wait_id FROM root_wait_discovery.scan_state WHERE id`)
      expect(await discovery.claimPage(2)).toBeNull()
      expect(await pool!.query(`SELECT after_turn_id, after_wait_id FROM root_wait_discovery.scan_state WHERE id`)).toEqual(malformedBefore)
    } finally {
      await pool!.query(`UPDATE root_wait_discovery.scan_state SET after_turn_id = NULL, after_wait_id = NULL,
        cycle_max_turn_id = NULL, cycle_max_wait_id = NULL WHERE id`)
      await pool!.query(`ALTER TABLE root_wait_discovery.scan_state ADD CONSTRAINT root_wait_discovery_cursor_pair_check ${malformedConstraint.rows[0]!.definition}`)
    }

    const restarted = postgresRootBudgetWaitDiscovery(scannerPool!, candidatePool!)
    const reclaimed = await restarted.claimPage(2)
    expect(reclaimed?.status).toBe("claimed")
    expect(reclaimed?.candidates).toEqual(abandoned?.candidates)
    for (const candidate of reclaimed!.candidates) expect(await restarted.completeCandidate(reclaimed!.leaseToken!, candidate)).toBe(true)
    expect(await restarted.acknowledgePage(abandonedToken)).toBe(false)
    expect(await restarted.acknowledgePage(reclaimed!.leaseToken!)).toBe(true)
    expect(await restarted.acknowledgePage(reclaimed!.leaseToken!)).toBe(false)

    expect(await discovery.claimPage(101)).toBeNull()
    expect(await discovery.claimPage(1)).toBeNull()
    const scanner = await scannerPool!.connect()
    try { await expect(scanner.query(`SELECT * FROM root_wait_discovery.claim_page($1::integer)`, [0])).rejects.toMatchObject({ code: "22023" }) }
    finally { scanner.release() }
  })

  it("durably defers a poison candidate before cursor acknowledgement and removes only a later successful retry", async () => {
    const first = await seed("one"), second = await seed("two")
    const attempts: string[] = []
    const resolve = async (input: { waitId: string }) => {
      attempts.push(input.waitId)
      if (input.waitId === first.waitId && attempts.filter(id => id === first.waitId).length === 1) throw new Error("private resolver failure")
      return { waitId: input.waitId, status: "waiting" as const, outcome: null, dispatched: false }
    }
    const run = () => reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
    const firstRun = await run()
    expect(firstRun).toMatchObject({ status: "scanned", scanned: 2, failed: 1 })
    expect(attempts.slice(0, 2)).toEqual([first.waitId, second.waitId])
    const deferred = await pool!.query<{ wait_id: string; user_id: string; protocol_version: number; failure_category: string;
      attempt_count: number; last_deferred_page_id: string }>(`SELECT wait_id, user_id, protocol_version, failure_category,
      attempt_count, last_deferred_page_id FROM root_wait_discovery.retry_queue`)
    expect(deferred.rows).toEqual([{ wait_id: first.waitId, user_id: first.userId, protocol_version: 1,
      failure_category: "resolver_uncertain", attempt_count: 1, last_deferred_page_id: expect.any(String) }])
    const cursor = await pool!.query<{ after_turn_id: string; after_wait_id: string; pending_page_id: string | null }>(
      `SELECT after_turn_id, after_wait_id, pending_page_id FROM root_wait_discovery.scan_state WHERE id`)
    expect(cursor.rows).toEqual([{ after_turn_id: second.turnId, after_wait_id: second.waitId, pending_page_id: null }])

    await pool!.query(`DELETE FROM public.agent_root_budget_waits WHERE "id" = $1 AND "userId" = $2`, [first.waitId, first.userId])
    await pool!.query(`UPDATE root_wait_discovery.retry_queue SET next_attempt_at = clock_timestamp() - INTERVAL '1 second'`)
    const scopedResolverPool = new Pool({ connectionString: url!, max: 1,
      options: `-c role=applymate_candidate -c app.user_id=${first.userId}` })
    let secondRun
    try {
      secondRun = await reconcileRootBudgetWaits(scopedResolverPool as unknown as RootBudgetWaitPool,
        { enabled: true, batchSize: 2, discovery, resolve: resolveRootBudgetWait })
    } finally { await scopedResolverPool.end() }
    expect(secondRun).toMatchObject({ status: "scanned", scanned: 1, failed: 1 })
    const cleaned = await pool!.query(`SELECT wait_id FROM root_wait_discovery.retry_queue`)
    expect(cleaned.rows).toEqual([])
  })

  it("keeps new arrivals outside the frozen high-water cycle until the next bounded rotation", async () => {
    const first = await seed("one"), second = await seed("two")
    const page = await discovery.claimPage(100)
    expect(page?.candidates.map(candidate => candidate.waitId)).toEqual([first.waitId, second.waitId])
    const arriving = await seed("z")
    for (const candidate of page!.candidates) expect(await discovery.completeCandidate(page!.leaseToken!, candidate)).toBe(true)
    expect(await discovery.acknowledgePage(page!.leaseToken!)).toBe(true)

    const endOfCycle = await discovery.claimPage(100)
    expect(endOfCycle).toMatchObject({ status: "empty", candidates: [] })
    expect(await discovery.acknowledgePage(endOfCycle!.leaseToken!)).toBe(true)
    const nextCycle = await discovery.claimPage(100)
    expect(nextCycle?.candidates.map(candidate => candidate.waitId)).toContain(arriving.waitId)
    for (const candidate of nextCycle!.candidates) expect(await discovery.completeCandidate(nextCycle!.leaseToken!, candidate)).toBe(true)
    expect(await discovery.acknowledgePage(nextCycle!.leaseToken!)).toBe(true)
  })

  it("replays a durably deferred page after an uncertain handoff acknowledgement and cleans up on success", async () => {
    const fixture = await seed("one")
    const attempts: string[] = []
    const resolve = async (input: { waitId: string }) => {
      attempts.push(input.waitId)
      if (attempts.length === 1) throw new Error("private transient error")
      return { waitId: input.waitId, status: "waiting" as const, outcome: null, dispatched: false }
    }
    let originalToken: string | null = null
    const uncertainDiscovery: RootBudgetWaitDiscovery = { ...discovery,
      claimPage: async limit => {
        const page = await discovery.claimPage(limit)
        originalToken = page?.leaseToken ?? null
        return page
      },
      deferCandidate: async (token, candidate, category) => {
        await discovery.deferCandidate(token, candidate, category)
        return false
      },
    }
    const first = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery: uncertainDiscovery, resolve: resolve as never })
    expect(first).toMatchObject({ status: "unavailable", errorCode: "root_budget_wait_scan_retry_handoff_unavailable", failed: 1 })
    const beforeRestart = await pool!.query<{ disposition: string }>(`SELECT disposition FROM root_wait_discovery.pending_candidates
      WHERE wait_id = $1`, [fixture.waitId])
    expect(beforeRestart.rows).toEqual([{ disposition: "deferred" }])
    await pool!.query(`UPDATE root_wait_discovery.scan_state SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id`)

    const restarted = postgresRootBudgetWaitDiscovery(scannerPool!, candidatePool!)
    const replay = await restarted.claimPage(2)
    expect(replay).toMatchObject({ status: "claimed", candidates: [] })
    expect(await restarted.acknowledgePage(replay!.leaseToken!)).toBe(true)
    expect(await discovery.acknowledgePage(originalToken!)).toBe(false)
    await pool!.query(`UPDATE root_wait_discovery.retry_queue SET next_attempt_at = clock_timestamp() - INTERVAL '1 second' WHERE wait_id = $1`,
      [fixture.waitId])

    const completed = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery: restarted, resolve: resolve as never })
    expect(completed).toMatchObject({ status: "scanned", scanned: 1, failed: 0 })
    expect(attempts).toEqual([fixture.waitId, fixture.waitId])
    const retryRows = await pool!.query(`SELECT wait_id FROM root_wait_discovery.retry_queue`)
    expect(retryRows.rows).toEqual([])
  })

  it("retains an unknown protocol in the durable retry queue without calling the v1 resolver", async () => {
    const fixture = await seed("one")
    const constraint = await pool!.query<{ definition: string }>(`SELECT pg_catalog.pg_get_constraintdef(oid) AS definition
      FROM pg_catalog.pg_constraint WHERE conrelid = 'public.agent_root_budget_waits'::regclass
        AND conname = 'agent_root_budget_waits_protocol_check'`)
    expect(constraint.rows).toHaveLength(1)
    await pool!.query(`ALTER TABLE public.agent_root_budget_waits DROP CONSTRAINT "agent_root_budget_waits_protocol_check"`)
    try {
      await pool!.query(`UPDATE public.agent_root_budget_waits SET "protocolVersion" = 2 WHERE "id" = $1`, [fixture.waitId])
      const resolve = vi.fn(async () => ({ waitId: fixture.waitId, status: "ready" as const, outcome: null, dispatched: false }))
      const result = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
        { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
      expect(result).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_unsupported_protocol", scanned: 1, failed: 1 })
      expect(resolve).not.toHaveBeenCalled()
      const stored = await pool!.query<{ protocol_version: number; failure_category: string }>(
        `SELECT protocol_version, failure_category FROM root_wait_discovery.retry_queue WHERE wait_id = $1`, [fixture.waitId])
      expect(stored.rows).toEqual([{ protocol_version: 2, failure_category: "unsupported_protocol" }])
    } finally {
      await pool!.query(`UPDATE public.agent_root_budget_waits SET "protocolVersion" = 1 WHERE "id" = $1`, [fixture.waitId])
      await pool!.query(`ALTER TABLE public.agent_root_budget_waits ADD CONSTRAINT "agent_root_budget_waits_protocol_check" ${constraint.rows[0]!.definition}`)
    }
    const retained = await pool!.query(`SELECT protocol_version FROM root_wait_discovery.retry_queue WHERE wait_id = $1`, [fixture.waitId])
    expect(retained.rows).toEqual([{ protocol_version: 2 }])
  })

  it("reports retry-capacity pressure without leaving an unacknowledgeable fresh page", async () => {
    const fixture = await seed("one")
    await pool!.query(`INSERT INTO root_wait_discovery.retry_queue
      (wait_id, user_id, session_id, turn_id, root_task_id, step_id, protocol_version, failure_category, attempt_count,
        created_at, next_attempt_at, last_deferred_page_id)
      SELECT 'capacity-' || value, 'synthetic-user', 'synthetic-session', 'synthetic-turn-' || value, 'synthetic-root',
        'synthetic-step-' || value, 1, 'resolver_error', 1, clock_timestamp(), clock_timestamp(), pg_catalog.gen_random_uuid()
      FROM generate_series(1, 10000) AS value`)
    const resolve = async ({ waitId }: { waitId: string }) => {
      if (waitId.startsWith("capacity-")) throw new Error("synthetic retry failure")
      throw new Error("unexpected fresh candidate")
    }
    const result = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
    expect(result).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_retry_capacity_exhausted", scanned: 1, failed: 1 })
    const state = await pool!.query<{ after_turn_id: string | null; pending_page_id: string | null }>(
      `SELECT after_turn_id, pending_page_id FROM root_wait_discovery.scan_state WHERE id`)
    expect(state.rows).toEqual([{ after_turn_id: null, pending_page_id: null }])
    const pending = await pool!.query<{ wait_id: string }>(`SELECT wait_id FROM root_wait_discovery.pending_candidates
      WHERE wait_id = $1`, [fixture.waitId])
    expect(pending.rows).toEqual([])
    const freshStillEligible = await pool!.query<{ id: string }>(`SELECT "id" FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
    expect(freshStillEligible.rows).toEqual([{ id: fixture.waitId }])
    const count = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM root_wait_discovery.retry_queue`)
    expect(count.rows).toEqual([{ count: "10000" }])
    const second = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
    expect(second).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_retry_capacity_exhausted" })
    const stillEligible = await pool!.query<{ id: string }>(`SELECT "id" FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
    expect(stillEligible.rows).toEqual([{ id: fixture.waitId }])
  })

  it("reserves capacity for all fresh identities in a persisted lease across scanner reclaim", async () => {
    const fixtures = [await seed("one"), await seed("two"), await seed("z")]
    await pool!.query(`INSERT INTO root_wait_discovery.retry_queue
      (wait_id, user_id, session_id, turn_id, root_task_id, step_id, protocol_version, failure_category, attempt_count,
        created_at, next_attempt_at, last_deferred_page_id)
      SELECT 'reserved-capacity-' || value, 'synthetic-user', 'synthetic-session', 'synthetic-turn-' || value, 'synthetic-root',
        'synthetic-step-' || value, 1, 'resolver_error', 1, clock_timestamp() - INTERVAL '1 day', clock_timestamp(), pg_catalog.gen_random_uuid()
      FROM generate_series(1, 9999) AS value`)

    const first = await discovery.claimPage(4)
    expect(first?.status).toBe("claimed")
    expect(first?.capacityLimited).toBe(true)
    expect(first?.candidates).toHaveLength(2)
    const retry = first!.candidates.find(candidate => candidate.delivery === "retry")!
    const fresh = first!.candidates.find(candidate => candidate.delivery === "fresh")!
    expect(fresh.waitId).toBe(fixtures[0]!.waitId)
    expect(first!.candidates.filter(candidate => candidate.delivery === "fresh")).toHaveLength(1)
    expect(await discovery.deferCandidate(first!.leaseToken!, retry, "resolver_uncertain")).toBe(true)

    await pool!.query(`UPDATE root_wait_discovery.scan_state SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id`)
    const restarted = postgresRootBudgetWaitDiscovery(scannerPool!, candidatePool!)
    const reclaimed = await restarted.claimPage(4)
    expect(reclaimed).toMatchObject({ status: "claimed", capacityLimited: true, candidates: [fresh] })
    expect(await discovery.acknowledgePage(first!.leaseToken!)).toBe(false)
    expect(await restarted.deferCandidate(reclaimed!.leaseToken!, fresh, "resolver_uncertain")).toBe(true)
    expect(await restarted.acknowledgePage(reclaimed!.leaseToken!)).toBe(true)

    const count = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM root_wait_discovery.retry_queue`)
    expect(count.rows).toEqual([{ count: "10000" }])
    const pending = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM root_wait_discovery.pending_candidates`)
    expect(pending.rows).toEqual([{ count: "0" }])
    const laterFresh = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.agent_root_budget_waits AS wait
      WHERE wait."id" = ANY($1::text[]) AND wait."id" <> $2
        AND NOT EXISTS (SELECT 1 FROM root_wait_discovery.retry_queue AS retry WHERE retry.wait_id = wait."id")`,
    [fixtures.map(fixture => fixture.waitId), fresh.waitId])
    expect(laterFresh.rows).toEqual([{ count: "2" }])

    const next = await restarted.claimPage(4)
    expect(next?.capacityLimited).toBe(true)
    expect(next?.candidates.length).toBeGreaterThan(0)
    expect(next?.candidates.every(candidate => candidate.delivery === "retry")).toBe(true)
    for (const candidate of next!.candidates) expect(await restarted.deferCandidate(next!.leaseToken!, candidate, "resolver_uncertain")).toBe(true)
    expect(await restarted.acknowledgePage(next!.leaseToken!)).toBe(true)
  })
})

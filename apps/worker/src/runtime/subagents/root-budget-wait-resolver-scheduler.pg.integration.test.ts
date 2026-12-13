import { randomUUID } from "node:crypto"

import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { RootBudgetWaitPool } from "./root-budget-wait-db.js"
import { resolveRootBudgetWait } from "./root-budget-wait-resolver.js"
import { reconcileRootBudgetWaits } from "./root-budget-wait-resolver-scheduler.js"
import type { RootBudgetWaitDiscovery } from "./root-budget-wait-discovery-capability.js"
import type { RootBudgetWaitDiscoveredCandidate, RootBudgetWaitDiscoveryPage } from "./root-budget-wait-discovery-candidate.js"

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

const token = "123e4567-e89b-42d3-a456-426614174000"
function discovered(value: Seed): RootBudgetWaitDiscoveredCandidate {
  return { delivery: "fresh", protocolVersion: 1, waitId: value.waitId, discoverySequence: "1", userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
    rootTaskId: value.rootTaskId, stepId: value.waitStepId }
}
function discovery(candidates: readonly RootBudgetWaitDiscoveredCandidate[]): RootBudgetWaitDiscovery {
  const page: RootBudgetWaitDiscoveryPage = { status: "claimed", capacityLimited: false, leaseToken: token, candidates }
  return { verify: async () => true, claimPage: async () => page, renewPage: async () => true,
    completeCandidate: async () => true, deferCandidate: async () => true, acknowledgePage: async () => true }
}

describePg("root budget wait resolver scheduler on disposable PostgreSQL", () => {
  beforeAll(async () => { pool = new Pool({ connectionString: url!, max: 5 }) })
  afterAll(async () => {
    for (const fixture of seeds) await pool?.query(`DELETE FROM "User" WHERE "id" = $1`, [fixture.userId]).catch(() => undefined)
    await pool?.end()
  })

  it("passes one exact candidate per owner through the normal resolver seam without claiming dispatch", async () => {
    const first = await seed("one", "ready")
    seeds.push(first)
    const second = await seed("two", "waiting")
    seeds.push(second)
    const seen: Array<{ candidate: RootBudgetWaitDiscoveredCandidate; userId: string; sessionId: string; waitId: string }> = []
    const fakePage = discovery([discovered(first), discovered(second)])
    const run = () => reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool, { enabled: true, batchSize: 100,
      discovery: fakePage, resolve: async input => {
        seen.push({ candidate: input.expectedCandidate!, userId: input.userId, sessionId: input.sessionId, waitId: input.waitId })
        return { waitId: input.waitId, status: input.waitId === first.waitId ? "ready" : "waiting", outcome: null, dispatched: false }
      } })
    const firstReport = await run()
    expect(firstReport.status).toBe("scanned")
    expect(seen).toEqual([
      { candidate: discovered(first), userId: first.userId, sessionId: first.sessionId, waitId: first.waitId },
      { candidate: discovered(second), userId: second.userId, sessionId: second.sessionId, waitId: second.waitId },
    ])
    expect(firstReport.dispatched).toBe(0)
  })

  it("keeps RLS tenant visibility and rejects a mismatched database candidate despite a forged GUC", async () => {
    const first = await seed("one", "ready")
    seeds.push(first)
    const second = await seed("two", "waiting")
    seeds.push(second)
    const role = await pool!.query<{ superuser: boolean; bypassRls: boolean }>(`SELECT "rolsuper" AS "superuser", "rolbypassrls" AS "bypassRls"
      FROM pg_roles WHERE "rolname" = 'applymate_candidate'`)
    expect(role.rows).toEqual([{ superuser: false, bypassRls: false }])
    const candidatePool = new Pool({ connectionString: url!, max: 1 })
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
      } finally {
        if (transactionOpen) await probe.query("ROLLBACK").catch(() => undefined)
        await probe.query("RESET ROLE")
        probe.release()
      }
      const forgedPool = { async connect() {
        const client = await candidatePool.connect()
        await client.query("SET ROLE applymate_candidate")
        await client.query("SELECT set_config('app.user_id', $1, false)", [second.userId])
        return client
      } } as unknown as RootBudgetWaitPool
      await expect(resolveRootBudgetWait({ pool: forgedPool, userId: first.userId, sessionId: first.sessionId, waitId: first.waitId,
        expectedCandidate: { ...discovered(first), userId: second.userId }, now: new Date() })).rejects.toMatchObject({ code: "wait_invalid" })
      const state = await pool!.query<{ status: string }>(`SELECT "status" FROM "agent_root_budget_waits" WHERE "id" = $1`, [first.waitId])
      expect(state.rows).toEqual([{ status: "ready" }])
    } finally { await candidatePool.end() }
  })

  it("keeps the legacy global scan path closed when no private discovery capability is supplied", async () => {
    const resolve = async () => { throw new Error("must not resolve without trusted discovery") }
    const result = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool, { enabled: true, resolve: resolve as never })
    expect(result).toMatchObject({ status: "unavailable", scanned: 0, resolved: 0, dispatched: 0 })
  })
})

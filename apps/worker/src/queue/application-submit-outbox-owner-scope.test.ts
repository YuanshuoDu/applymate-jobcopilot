import { createHash, randomUUID } from "node:crypto"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  APPLICATION_SUBMIT_OUTBOX_TOPIC as TOPIC, prepareApplicationSubmitOutboxOwnerScope, requireApplicationSubmitOutboxOwnerScope,
  selectSubmitOutboxRows,
} from "./application-submit-outbox-owner-scope.js"
import { drainApplicationSubmitOutbox } from "./application-submit-outbox.js"
import type { SubmitOutboxQueue } from "./application-submit-outbox-terminal-recovery.js"
import type { ApplyTaskSubmitPayload } from "@jobcopilot/shared"

function scopeFixture(options: { rls?: boolean; writable?: boolean; commitTag?: string } = {}) {
  const sources: Record<string, { pending: string[]; published: string[] }> = {
    alpha: { pending: ["a1", "a2"], published: ["ap1", "ap2"] },
    beta: { pending: ["b1", "b2"], published: ["bp1", "bp2"] },
  }
  let tenant: unknown
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql === "BEGIN") { tenant = undefined; return { rows: [] } }
    if (sql === "COMMIT") return { rows: [], command: options.commitTag ?? "COMMIT" }
    if (sql === "ROLLBACK") return { rows: [], command: "ROLLBACK" }
    if (sql.includes("set_config")) { tenant = values[1]; return { rows: [] } }
    if (sql.includes("row_security_active")) return { rows: [{ scoped: options.rls ?? true }] }
    if (sql.includes("has_column_privilege")) return { rows: [{ writable: options.writable ?? true }] }
    if (sql.includes('AS "ownerId"')) {
      const [topic, limit, cursor, ownerId] = values
      expect(topic).toBe(TOPIC)
      expect(tenant).toBe(ownerId)
      expect(sql.split("FROM")[0]).not.toContain("payload")
      expect(sql).not.toContain("FOR UPDATE")
      const stage = sql.includes('"publishedAt" IS NOT NULL') ? "published" : "pending"
      const ids = sources[String(ownerId)]?.[stage] ?? []
      return { rows: ids.filter(id => cursor === null || id > String(cursor)).slice(0, Number(limit)).map(id => ({ id, ownerId })) }
    }
    expect(tenant).toBe(values[2])
    expect(sql).toContain("submit_session")
    expect(sql).toContain("FOR UPDATE")
    return { rows: [] }
  })
  const release = vi.fn()
  const connect = vi.fn(async () => ({ query, release }))
  return { pool: { connect } as unknown as Pool, connect, query, release }
}

describe("application submit owner scope", () => {
  it.each([
    [{ rls: false }, "application_submit_outbox_rls_unavailable"],
    [{ writable: false }, "application_submit_outbox_write_unavailable"],
    [{ commitTag: "ROLLBACK" }, "application_submit_outbox_commit_unconfirmed"],
  ] as const)("fails the actual connection probe before issuing a capability", async (options, error) => {
    const fixture = scopeFixture(options)
    await expect(prepareApplicationSubmitOutboxOwnerScope(fixture.pool, ["alpha"])).rejects.toThrow(error)
    expect(fixture.release).toHaveBeenCalledOnce()
  })

  it("fails closed for missing, padded or fabricated owner scopes", async () => {
    const fixture = scopeFixture()
    for (const owners of [[], [" "], [" padded"], ["a\nb"], ["x".repeat(257)]]) {
      await expect(prepareApplicationSubmitOutboxOwnerScope(fixture.pool, owners)).rejects.toThrow("application_submit_outbox_owner_invalid")
    }
    const capability = {} as Awaited<ReturnType<typeof prepareApplicationSubmitOutboxOwnerScope>>
    expect(() => requireApplicationSubmitOutboxOwnerScope(fixture.pool, capability)).toThrow("application_submit_outbox_owner_scope_invalid")
    expect(fixture.connect).not.toHaveBeenCalled()
  })

  it("rotates across trusted owners and stores a separate keyset for each delivery stage", async () => {
    const fixture = scopeFixture(), owners = ["alpha", "beta"]
    const capability = await prepareApplicationSubmitOutboxOwnerScope(fixture.pool, owners)
    owners[1] = "foreign"
    const takeOwner = requireApplicationSubmitOutboxOwnerScope(fixture.pool, capability)
    for (const [expected, pending, published] of [
      ["alpha", "a1", "ap1"], ["beta", "b1", "bp1"], ["alpha", "a2", "ap2"], ["beta", "b2", "bp2"], ["alpha", "a1", "ap1"],
    ]) {
      const state = takeOwner()
      expect(state.userId).toBe(expected)
      expect((await selectSubmitOutboxRows(fixture.pool, 1, false, state)).map(row => row.id)).toEqual([pending])
      expect((await selectSubmitOutboxRows(fixture.pool, 1, true, state)).map(row => row.id)).toEqual([published])
    }
    const bounds = fixture.query.mock.calls.filter(([sql]) => sql.includes('AS "ownerId"')).map(([, values]) => values)
    expect(bounds).toContainEqual([TOPIC, 1, "a1", "alpha"])
    expect(bounds).toContainEqual([TOPIC, 1, "ap1", "alpha"])
    expect(bounds).toContainEqual([TOPIC, 1, "b1", "beta"])
    expect(bounds).toContainEqual([TOPIC, 1, "bp1", "beta"])
  })
})

function disposablePostgresUrl() {
  const value = process.env.AGENT_PRIVATE_SUBMIT_OUTBOX_PG_TEST_URL
  if (!value) return null
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !url.port || url.username !== "postgres"
    || url.pathname !== "/applymate_settled_fill_1579_submit" || url.search || url.hash)
    throw new Error("The scoped submit outbox test needs a dedicated disposable loopback database")
  return value
}

const databaseUrl = disposablePostgresUrl()
function makeIntent(ownerId: string, selection: string, sessionId = `session-${ownerId}`) {
  const applicationTaskId = `application-${selection}`, fillTurnId = `turn-${selection}`, receiptId = `approval-${selection}`
  const digest = createHash("sha256").update(JSON.stringify([applicationTaskId, fillTurnId, receiptId])).digest("hex")
  const identity = { applicationTaskId, userId: ownerId, jobId: `job-${selection}`, sessionId, fillTurnId, receiptId, constraintHash: "a".repeat(64) }
  const workerTaskId = `apply-submit-${digest}`
  const submitPayload = { ...identity, operation: "submit", applyUrl: "https://jobs.example/apply", personaId: "server-side", resumePath: "" } satisfies ApplyTaskSubmitPayload
  return { id: `application-submit-outbox-${digest}`, idempotencyKey: `application-submit:${digest}`, identity, workerTaskId, submitPayload }
}

describe.skipIf(!databaseUrl)("scoped submit outbox on disposable PostgreSQL", () => {
  const suffix = randomUUID().replaceAll("-", "")
  const schema = `submit_owner_${suffix}`, role = `submit_tenant_${suffix}`
  const [conflicting, owned] = [makeIntent("alpha", "owned"), makeIntent("alpha", "competing")].sort((a, b) => a.id.localeCompare(b.id))
  const foreign = makeIntent("beta", "foreign"), poisoned = makeIntent("beta", "spoof", "session-alpha")
  let admin: Pool
  let tenant: Pool
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema}`, max: 1, statement_timeout: 8_000 })
    await admin.query(`
      CREATE SCHEMA "${schema}";
      CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS;
      CREATE TABLE "agent_sessions" ("id" text PRIMARY KEY, "userId" text NOT NULL);
      CREATE TABLE "agent_outbox" ("id" text PRIMARY KEY, "topic" text NOT NULL, "aggregateId" text NOT NULL,
        "idempotencyKey" text NOT NULL UNIQUE, "payload" jsonb NOT NULL, "publishedAt" timestamp(3),
        "attemptCount" int NOT NULL DEFAULT 0, "lastError" text);
      CREATE TABLE "agent_turns" ("id" text PRIMARY KEY, "userId" text, "sessionId" text);
      CREATE TABLE "sub_agent_tasks" ("id" text PRIMARY KEY, "sessionId" text, "turnId" text, "role" text,
        "taskType" text, "status" text, "leaseOwner" text, "leaseExpiresAt" timestamp, "interruptRequestedAt" timestamp);
      CREATE TABLE "application_tasks" ("id" text PRIMARY KEY, "userId" text, "jobId" text, "sessionId" text,
        "fillTurnId" text, "fillTurnSessionId" text, "fillTurnUserId" text, "status" text, "checkpoint" text, "workerTaskId" text);
      CREATE TABLE "Job" ("id" text PRIMARY KEY, "userId" text, "status" text, "workflowState" text);
      CREATE TABLE "User" ("id" text PRIMARY KEY, "accountStatus" text);
      CREATE TABLE "agent_approvals" ("id" text PRIMARY KEY, "userId" text, "jobId" text, "sessionId" text,
        "turnId" text, "taskId" text, "toolCallId" text, "type" text, "status" text, "scopeHash" text, "expiresAt" timestamp, payload jsonb);
      CREATE TABLE "application_task_events" ("id" text PRIMARY KEY, "taskId" text, "type" text, "actor" text, "data" jsonb);
      ALTER TABLE "agent_sessions" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "agent_outbox" ENABLE ROW LEVEL SECURITY;
      CREATE POLICY owner_session ON "agent_sessions" USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
      CREATE POLICY owner_outbox ON "agent_outbox" USING (EXISTS (SELECT 1 FROM "agent_sessions" s
        WHERE s."id" = "aggregateId" AND s."userId" = NULLIF(current_setting('app.user_id', true), '')));
      GRANT USAGE ON SCHEMA "${schema}" TO "${role}";
      GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO "${role}";
      GRANT UPDATE ON "agent_sessions", "agent_turns", "sub_agent_tasks", "application_tasks", "Job", "agent_approvals" TO "${role}";
      GRANT UPDATE ("publishedAt", "attemptCount", "lastError") ON "agent_outbox" TO "${role}";
      GRANT INSERT ("id","topic","aggregateId","idempotencyKey","payload") ON "agent_outbox" TO "${role}";
    `)
    await admin.query(`INSERT INTO "agent_sessions" VALUES ($1,$2), ('session-beta','beta')`, [owned.identity.sessionId, owned.identity.userId])
    await admin.query(`INSERT INTO "User" VALUES ($1,'active')`, [owned.identity.userId])
    for (const data of [owned, conflicting]) {
      const { userId, sessionId, fillTurnId, applicationTaskId, receiptId, jobId, constraintHash } = data.identity
      await admin.query(`INSERT INTO "agent_turns" VALUES ($1,$2,$3)`, [fillTurnId, userId, sessionId])
      await admin.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","role","taskType","status")
        VALUES ($3,$1,$2,'application_filler','application_fill_for_review','completed')`, [sessionId, fillTurnId, `filler-${fillTurnId}`])
      await admin.query(`INSERT INTO "application_tasks" VALUES ($1,$2,$3,$4,$5,$4,$2,'filling','submission_authorized',$6)`,
        [applicationTaskId, userId, jobId, sessionId, fillTurnId, data.workerTaskId])
      await admin.query(`INSERT INTO "Job" VALUES ($1,$2,'saved','queued')`, [jobId, userId])
      await admin.query(`INSERT INTO "agent_approvals" VALUES ($1,$2,$3,$4,$5,$6,'application-submit:' || $6,
        'submit_application','approved',$7,CURRENT_TIMESTAMP + interval '1 hour',$8::jsonb)`,
        [receiptId, userId, jobId, sessionId, fillTurnId, applicationTaskId, constraintHash, JSON.stringify({ applicationTaskId, jobId })])
      await admin.query(`INSERT INTO "application_task_events" VALUES ($3,$1,'submission_queued','user',$2::jsonb)`,
        [applicationTaskId, JSON.stringify({ ...data.identity, approvalId: receiptId, workerTaskId: data.workerTaskId }), `queued-${fillTurnId}`])
    }
    for (const data of [owned, conflicting, foreign, poisoned]) await admin.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,$2,$3,$4,$5::jsonb)`, [data.id, TOPIC, data.identity.sessionId, data.idempotencyKey,
        JSON.stringify({ ...data.identity, workerTaskId: data.workerTaskId, submitPayload: data.submitPayload })])
    tenant = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema} -c role=${role}`, max: 1 })
  })
  afterAll(async () => {
    await tenant?.end()
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; DROP ROLE IF EXISTS "${role}";`) }
      finally { await admin.end() }
    }
  })

  it("checks real RLS and ACKs a later owned intent despite an earlier queue mismatch", async () => {
    await expect(prepareApplicationSubmitOutboxOwnerScope(admin, ["alpha"])).rejects.toThrow("application_submit_outbox_rls_unavailable")
    const scope = await prepareApplicationSubmitOutboxOwnerScope(tenant, ["alpha"])
    expect((await tenant.query(`SELECT "id" FROM "agent_outbox"`)).rows).toEqual([])
    const owner = requireApplicationSubmitOutboxOwnerScope(tenant, scope)()
    const candidateIds = (await selectSubmitOutboxRows(tenant, 25, false, owner)).map(row => row.id)
    expect(new Set(candidateIds)).toEqual(new Set([owned.id, conflicting.id, poisoned.id]))
    expect(candidateIds.indexOf(conflicting.id)).toBeLessThan(candidateIds.indexOf(owned.id))

    const jobs = new Map<string, { id: string; data: ApplyTaskSubmitPayload; getState(): Promise<string> }>()
    const mismatchedState = vi.fn(async () => "active")
    jobs.set(conflicting.workerTaskId, { id: conflicting.workerTaskId, data: { ...conflicting.submitPayload, userId: "beta" }, getState: mismatchedState })
    const add = vi.fn(async (_name: string, data: ApplyTaskSubmitPayload, input: { jobId: string }) => {
      const job = { id: input.jobId, data, getState: async () => "waiting" }
      jobs.set(job.id, job)
      return job
    })
    const getJob = vi.fn(async (id: string) => jobs.get(id))
    const queue = { isPaused: async () => false, add, getJob } as unknown as SubmitOutboxQueue
    await expect(drainApplicationSubmitOutbox(tenant, queue, 25, scope)).resolves.toBe(1)
    expect(add).toHaveBeenCalledExactlyOnceWith("apply", owned.submitPayload, expect.objectContaining({ jobId: owned.workerTaskId }))
    expect(getJob.mock.calls.map(([id]) => id)).toEqual([conflicting.workerTaskId, owned.workerTaskId, owned.workerTaskId])
    expect(mismatchedState).not.toHaveBeenCalled()
    const result = await admin.query(`SELECT "id","publishedAt","attemptCount","lastError" FROM "agent_outbox"`)
    expect(result.rows).toEqual(expect.arrayContaining([
      { id: owned.id, publishedAt: expect.any(Date), attemptCount: 1, lastError: null },
      { id: conflicting.id, publishedAt: null, attemptCount: 0, lastError: null },
      { id: foreign.id, publishedAt: null, attemptCount: 0, lastError: null },
      { id: poisoned.id, publishedAt: null, attemptCount: 0, lastError: null },
    ]))
    expect((await tenant.query(`SELECT "id" FROM "agent_outbox"`)).rows).toEqual([])
  })
})

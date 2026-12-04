import { createHash, randomUUID } from "node:crypto"
import { Pool } from "pg"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createOwnerScopedSettledFillResumeNominationSource, startSettledApprovedFillResumePublisher,
} from "./settled-approved-fill-resume-publisher.js"
import { SETTLED_APPROVED_FILL_RESUME_TOPIC as TOPIC } from "./settled-approved-fill-resume-outbox.js"
import { registerSettledFillResumeObserver } from "./settled-approved-fill-resume-observation.js"

const consume = vi.hoisted(() => vi.fn<(pool: Pool, candidate: Receipt) => Promise<{ kind: string }>>())
vi.mock("./settled-approved-fill-resume-consumer.js", () => ({ consumeSettledApprovedFillResume: consume }))

function digest(fields: string[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex")
}

function makeReceipt(ownerId: string, suffix: string) {
  const sessionId = `session-${ownerId}`, applicationTaskId = `application-${suffix}`, fillTurnId = `fill-${suffix}`
  const approvalId = `application-fill:${applicationTaskId}:${fillTurnId}`
  const identity = digest([applicationTaskId, fillTurnId])
  return {
    id: `settled-fill-resume-outbox-${identity}`, topic: TOPIC, aggregateId: sessionId,
    idempotencyKey: `settled-fill-resume:${identity}`,
    payload: {
      schemaVersion: "agent-harness.v2.settled-approved-fill-resume.v1",
      userId: ownerId, sessionId, fillTurnId, rootTaskId: `root-${suffix}`, applicationTaskId, jobId: `job-${suffix}`,
      approvalId, constraintHash: "a".repeat(64), submissionAttemptId: `attempt-${suffix}`,
      workerTaskId: "apply-submit-" + digest([applicationTaskId, fillTurnId, approvalId]),
      executionId: `execution-${suffix}`, startedEventId: `evt_execution-${suffix}`, settledEventId: `settled-${suffix}`,
      terminalEventId: `observed-${suffix}`,
    },
  }
}

type Receipt = ReturnType<typeof makeReceipt>
type Selection = (sql: string, values: readonly unknown[]) => unknown[] | Promise<unknown[]>
const nominate = (receipt: Receipt) => ({ ownerId: receipt.payload.userId, receiptId: receipt.id, cursor: receipt.id })

function fakePool(select: Selection) {
  let owner: unknown
  const scoped = vi.fn(() => true)
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql === "BEGIN") return { rows: [] }
    if (sql === "COMMIT" || sql === "ROLLBACK") {
      owner = undefined
      return { rows: [] }
    }
    if (sql.includes("set_config")) {
      expect(values[0]).toBe("app.user_id")
      owner = values[1]
      return { rows: [] }
    }
    if (sql.includes("row_security_active")) return { rows: [{ scoped: scoped() }] }
    expect(owner).toBe(values[0])
    expect(values[1]).toBe(TOPIC)
    return { rows: await select(sql, values) }
  })
  const connect = vi.fn(async () => ({ query, release: vi.fn() }))
  return { pool: { connect } as unknown as Pool, connect, query, scoped }
}

function reader(receipts: readonly Receipt[]) {
  return fakePool((_, [owner, , id]) => receipts.filter(receipt => receipt.id === id && receipt.aggregateId === `session-${owner}`))
}

beforeEach(() => {
  consume.mockReset().mockResolvedValue({ kind: "unavailable" })
})

describe("private settled Fill pending scanner", () => {
  const publishers: Array<Awaited<ReturnType<typeof startSettledApprovedFillResumePublisher>>> = []

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(async () => {
    await Promise.all(publishers.splice(0).map(publisher => publisher.close()))
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function start(nominator: Pool, pool: Pool, owners: readonly string[], batchSize?: number) {
    const source = createOwnerScopedSettledFillResumeNominationSource(nominator, owners)
    const publisher = await startSettledApprovedFillResumePublisher(pool, source, { batchSize, pollMs: 250 })
    publishers.push(publisher)
    await vi.advanceTimersByTimeAsync(0)
    return publisher
  }

  it("accepts only a locally issued source with explicit authorized owners", async () => {
    const fixture = fakePool(() => [])
    type Nomination = Parameters<typeof startSettledApprovedFillResumePublisher>[1]
    await expect(startSettledApprovedFillResumePublisher(fixture.pool, {} as Nomination))
      .rejects.toThrow("settled_fill_resume_nomination_source_invalid")
    for (const owners of [[], [" "], ["owner\n"], ["x".repeat(257)]]) {
      expect(() => createOwnerScopedSettledFillResumeNominationSource(fixture.pool, owners))
        .toThrow("settled_fill_resume_nomination_scope_invalid")
    }
    expect(fixture.connect).not.toHaveBeenCalled()
  })

  it.each(["nomination", "readback"] as const)("fails startup with ineffective RLS on the %s connection", async phase => {
    const nominator = fakePool(() => []), loader = fakePool(() => [])
    const unscoped = phase === "nomination" ? nominator : loader
    unscoped.scoped.mockReturnValue(false)
    const source = createOwnerScopedSettledFillResumeNominationSource(nominator.pool, ["alpha"])
    await expect(startSettledApprovedFillResumePublisher(loader.pool, source)).rejects.toThrow("settled_fill_resume_rls_unavailable")
    await vi.advanceTimersByTimeAsync(1000)
    expect(consume).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("limits the projection, re-reads independently and rejects malformed or foreign receipts", async () => {
    const valid = makeReceipt("alpha", "valid"), forged = makeReceipt("alpha", "forged"), changed = makeReceipt("alpha", "changed")
    const otherOwner = makeReceipt("beta", "foreign")
    const nominator = fakePool((_, [, , , limit]) => limit === 0 ? [] : [
      nominate(valid), nominate(forged), nominate(changed), nominate(otherOwner),
    ])
    const loader = reader([
      valid, { ...forged, payload: { ...forged.payload, userId: "beta" } },
      { ...changed, idempotencyKey: valid.idempotencyKey },
    ])
    await start(nominator.pool, loader.pool, ["alpha"], 1000)

    const scans = nominator.query.mock.calls.filter(([sql]) => sql.includes('AS "cursor"'))
    expect(scans.map(([, values]) => values)).toEqual([["alpha", TOPIC, null, 0], ["alpha", TOPIC, null, 25]])
    expect(scans[1]?.[0].split("FROM")[0]).toContain('AS "ownerId", receipt."id" AS "receiptId", receipt."id" AS "cursor"')
    expect(scans[1]?.[0]).not.toMatch(/payload|FOR UPDATE/)
    expect(scans[1]?.[0]).toMatch(/"publishedAt" IS NULL/)
    expect(scans[1]?.[0]).toMatch(/ORDER BY receipt\."id" ASC LIMIT \$4/)
    const loads = loader.query.mock.calls.filter(([sql]) => sql.includes('receipt."payload"'))
    expect(loads.map(([, values]) => values)).toEqual([null, valid.id, forged.id, changed.id].map(id => ["alpha", TOPIC, id]))
    expect(loads[1]?.[0]).toMatch(/session\."userId" = \$1/)
    expect(loads[1]?.[0]).not.toMatch(/"publishedAt"|FOR UPDATE/)
    expect(consume).toHaveBeenCalledExactlyOnceWith(loader.pool, valid)
  })

  it("observes only real nominations and exact read dispositions without changing delivery", async () => {
    const valid = makeReceipt("alpha", "valid"), invalid = makeReceipt("alpha", "invalid")
    const nomination = fakePool((_, [, , , limit]) => limit === 0 ? [] : [nominate(valid), nominate(invalid)])
    const loader = reader([valid, { ...invalid, payload: { ...invalid.payload, userId: "foreign-private" } }])
    const observed = vi.fn()
    const unbind = registerSettledFillResumeObserver(loader.pool, observed)
    try {
      await start(nomination.pool, loader.pool, ["alpha"])
      expect(observed.mock.calls).toEqual([["nomination", "advanced"], ["receipt_read", "advanced"], ["receipt_read", "unavailable"]])
      expect(consume).toHaveBeenCalledExactlyOnceWith(loader.pool, valid, observed)
      expect(JSON.stringify(observed.mock.calls)).not.toContain("private")
    } finally { unbind() }
  })

  it("keeps processing semantics when observation throws and reports exact read exceptions", async () => {
    const receipt = makeReceipt("alpha", "read-error"), nomination = fakePool((_, [, , , limit]) => limit === 0 ? [] : [nominate(receipt)])
    const loader = fakePool((_, [, , id]) => { if (id !== null) throw new Error("private error"); return [] })
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const observed = vi.fn(() => { throw new Error("private observer failure") })
    const unbind = registerSettledFillResumeObserver(loader.pool, observed)
    try {
      await start(nomination.pool, loader.pool, ["alpha"])
      expect(observed.mock.calls).toEqual([["nomination", "advanced"], ["receipt_read", "exception"]])
      expect(consume).not.toHaveBeenCalled()
      expect(warnings.mock.calls).toEqual([["[settled-fill-resume] receipt processing will retry"]])
    } finally { unbind() }
  })

  it("advances past errors and unavailable receipts with independent owner cursors and a positive delay", async () => {
    const first = makeReceipt("alpha", "first"), unavailable = makeReceipt("alpha", "unavailable"), later = makeReceipt("alpha", "later")
    const other = makeReceipt("beta", "other")
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const nominator = fakePool((_, [owner, , cursor, limit]) => {
      if (limit === 0) return []
      if (owner === "beta") return [nominate(other)]
      return cursor === null ? [nominate(first), nominate(unavailable)] : [nominate(later)]
    })
    const loader = reader([first, unavailable, later, other])
    consume.mockRejectedValueOnce(new Error("unconfirmed commit with private fields"))
    await start(nominator.pool, loader.pool, ["alpha", "beta"], 2)
    expect(consume.mock.calls.map(([, receipt]) => receipt.id)).toEqual([first.id, unavailable.id])
    await vi.advanceTimersByTimeAsync(249)
    expect(consume).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(251)
    expect(consume.mock.calls.map(([, receipt]) => receipt.id)).toEqual([first.id, unavailable.id, other.id, later.id])
    expect(nominator.query.mock.calls.filter(([sql]) => sql.includes('AS "cursor"')).map(([, values]) => values)).toEqual([
      ["alpha", TOPIC, null, 0], ["alpha", TOPIC, null, 2],
      ["beta", TOPIC, null, 2], ["alpha", TOPIC, unavailable.id, 2],
    ])
    expect(warnings.mock.calls).toEqual([["[settled-fill-resume] receipt processing will retry"]])
  })

  it("continues to the next authorized owner after a discovery failure", async () => {
    const other = makeReceipt("beta", "approval")
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const nominator = fakePool((_, [owner, , , limit]) => {
      if (limit === 0) return []
      if (owner === "alpha") throw new Error("private scan failure details")
      return [nominate(other)]
    })
    const loader = reader([other])
    await start(nominator.pool, loader.pool, ["alpha", "beta"])
    expect(consume).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(250)
    expect(consume).toHaveBeenCalledExactlyOnceWith(loader.pool, other)
    expect(warnings.mock.calls).toEqual([["[settled-fill-resume] pending scan will retry"]])
  })

  it("finds the durable receipt on restart and leaves duplicate resolution with the exact consumer", async () => {
    const receipt = makeReceipt("alpha", "restart")
    const first = fakePool((_, [, , , limit]) => limit === 0 ? [] : [nominate(receipt)])
    const loader = reader([receipt])
    consume.mockResolvedValueOnce({ kind: "unavailable" }).mockResolvedValueOnce({ kind: "already_completed" })
    const stopped = await start(first.pool, loader.pool, ["alpha"], 1)
    await stopped.close()

    const restarted = fakePool((_, [, , , limit]) => limit === 0 ? [] : [nominate(receipt), nominate(receipt)])
    await start(restarted.pool, loader.pool, ["alpha"], 2)
    expect(restarted.query.mock.calls.filter(([sql]) => sql.includes('AS "cursor"')).map(([, values]) => values)).toEqual([
      ["alpha", TOPIC, null, 0], ["alpha", TOPIC, null, 2],
    ])
    expect(consume.mock.calls).toEqual([[loader.pool, receipt], [loader.pool, receipt]])
    expect(loader.query.mock.calls.every(([sql]) => !/UPDATE |INSERT |DELETE /.test(sql))).toBe(true)
  })

  it("stops intake and joins the active receipt on repeated close", async () => {
    const first = makeReceipt("alpha", "active"), next = makeReceipt("alpha", "next")
    const nominator = fakePool((_, [, , , limit]) => limit === 0 ? [] : [nominate(first), nominate(next)])
    let finish!: () => void
    consume.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve })
      return { kind: "completed" }
    })
    const publisher = await start(nominator.pool, reader([first, next]).pool, ["alpha"])
    const closed = vi.fn()
    const joined = Promise.all([publisher.close(), publisher.close()]).then(closed)
    try {
      expect(consume).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000)
      expect(closed).not.toHaveBeenCalled()
    } finally {
      finish()
      await joined
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(consume).toHaveBeenCalledTimes(1)
    expect(closed).toHaveBeenCalledOnce()
  })
})

function disposablePgUrl(): string | null {
  const value = process.env.AGENT_SETTLED_FILL_SCAN_PG_TEST_URL
  if (!value) return null
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !url.port || url.username !== "postgres"
    || url.pathname !== "/applymate_settled_fill_1579" || url.search || url.hash)
    throw new Error("The settled Fill scan test needs a dedicated disposable loopback database")
  return value
}

const databaseUrl = disposablePgUrl()
describe.skipIf(!databaseUrl)("pending scanner on PostgreSQL with restricted roles", () => {
  const suffix = randomUUID().replaceAll("-", "")
  const schema = `settled_scan_${suffix}`, nominationRole = `settled_nominate_${suffix}`, readRole = `settled_read_${suffix}`
  const first = makeReceipt("alpha", "pg-first"), second = makeReceipt("alpha", "pg-second")
  const foreign = makeReceipt("beta", "pg-foreign"), forged = makeReceipt("alpha", "pg-forged")
  let admin: Pool
  let nominations: Pool
  let readback: Pool

  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema}`, max: 1, statement_timeout: 8_000 })
    await admin.query(`
      CREATE SCHEMA "${schema}";
      CREATE ROLE "${nominationRole}" NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS;
      CREATE ROLE "${readRole}" NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS;
      CREATE TABLE "agent_sessions" ("id" text PRIMARY KEY, "userId" text NOT NULL);
      CREATE TABLE "agent_outbox" ("id" text PRIMARY KEY, "topic" text NOT NULL, "aggregateId" text NOT NULL,
        "idempotencyKey" text NOT NULL UNIQUE, "payload" jsonb NOT NULL, "publishedAt" timestamp(3));
      ALTER TABLE "agent_sessions" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "agent_outbox" ENABLE ROW LEVEL SECURITY;
      CREATE POLICY owner_session ON "agent_sessions" USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
      CREATE POLICY owner_outbox ON "agent_outbox" USING (EXISTS (SELECT 1 FROM "agent_sessions" AS session
        WHERE session."id" = "aggregateId" AND session."userId" = NULLIF(current_setting('app.user_id', true), '')));
      GRANT USAGE ON SCHEMA "${schema}" TO "${nominationRole}", "${readRole}";
      GRANT SELECT ("id", "userId") ON "agent_sessions" TO "${nominationRole}", "${readRole}";
      GRANT SELECT ("id", "topic", "aggregateId", "publishedAt") ON "agent_outbox" TO "${nominationRole}";
      GRANT SELECT ("id", "topic", "aggregateId", "idempotencyKey", "payload") ON "agent_outbox" TO "${readRole}";
      INSERT INTO "agent_sessions" VALUES ('session-alpha','alpha'), ('session-beta','beta');
    `)
    const alreadyPublished = makeReceipt("alpha", "pg-published"), unrelated = makeReceipt("alpha", "pg-other-topic")
    for (const row of [first, second, foreign, { ...forged, payload: { ...forged.payload, userId: "beta" } }, alreadyPublished, unrelated]) {
      await admin.query(`INSERT INTO "agent_outbox" VALUES ($1,$2,$3,$4,$5::jsonb,$6)`, [
        row.id, row.id === unrelated.id ? "agent.turn.wakeup" : row.topic,
        row.aggregateId, row.idempotencyKey, JSON.stringify(row.payload), row.id === alreadyPublished.id ? new Date() : null,
      ])
    }
    nominations = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema} -c role=${nominationRole}`, max: 1 })
    readback = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema} -c role=${readRole}`, max: 1 })
  })

  afterAll(async () => {
    await Promise.all([nominations?.end(), readback?.end()])
    if (admin) {
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; DROP ROLE IF EXISTS "${nominationRole}", "${readRole}";`)
      } finally { await admin.end() }
    }
  })

  it("discovers by exact owner and keyset without payload permission, then loads only closed receipts", async () => {
    await expect(nominations.query('SELECT "payload" FROM "agent_outbox" LIMIT 0')).rejects.toMatchObject({ code: "42501" })
    const source = createOwnerScopedSettledFillResumeNominationSource(nominations, ["alpha"])
    const publisher = await startSettledApprovedFillResumePublisher(readback, source, { batchSize: 1, pollMs: 250 })
    try {
      await vi.waitFor(() => {
        expect(new Set(consume.mock.calls.map(([, row]) => row.id))).toEqual(new Set([first.id, second.id]))
      }, { timeout: 3500 })
    } finally { await publisher.close() }

    expect((await readback.query('SELECT "id" FROM "agent_outbox"')).rows).toEqual([])
    expect((await admin.query(`SELECT count(*)::int AS count FROM "agent_outbox" WHERE "topic"=$1 AND "publishedAt" IS NULL`, [TOPIC]))
      .rows).toEqual([{ count: 4 }])
  })

  it("proves real readback authority and rejects both under-granted and RLS-bypassing connections", async () => {
    const source = createOwnerScopedSettledFillResumeNominationSource(nominations, ["alpha"])
    await expect(startSettledApprovedFillResumePublisher(nominations, source)).rejects.toMatchObject({ code: "42501" })
    await expect(startSettledApprovedFillResumePublisher(admin, source)).rejects.toThrow("settled_fill_resume_rls_unavailable")
    expect(consume).not.toHaveBeenCalled()
  })
})

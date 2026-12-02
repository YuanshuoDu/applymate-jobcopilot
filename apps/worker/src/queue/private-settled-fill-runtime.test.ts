import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Pool } from "pg"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import * as wakeup from "../runtime/wakeup/consumer.js"
import * as wakeScope from "../runtime/wakeup/settled-fill-hold.js"
import { requireApplicationSubmitOutboxOwnerScope } from "./application-submit-outbox-owner-scope.js"
import * as submitPublisher from "./application-submit-outbox.js"
import * as settledPublisher from "./settled-approved-fill-resume-publisher.js"
import {
  preparePrivateSettledFillRuntime, requirePrivateSettledFillRuntimePreparation, startPrivateSettledFillRuntime,
  type PrivateSettledFillRuntimePreparation,
} from "./private-settled-fill-runtime.js"

type PrepareInput = Parameters<typeof preparePrivateSettledFillRuntime>[0]
type Flags = { relations: boolean; rls: boolean; acl: boolean; functions: boolean }
type MissingColumn = Readonly<{ relation: string; column: string }>

function fakePool(options: { catalog?: Partial<Flags>; visible?: boolean; isolated?: boolean; nomineeId?: string; scoped?: boolean;
  missingColumn?: MissingColumn; missingRls?: string } = {}) {
  const anchors = vi.fn<(owner: string) => void>()
  let tenant = ""
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql === "BEGIN") { tenant = ""; return { rows: [] } }
    if (sql === "COMMIT" || sql === "ROLLBACK") { tenant = ""; return { rows: [], command: sql } }
    if (sql.includes("set_config")) { tenant = String(values[1]); return { rows: [] } }
    if (sql.includes("WITH required AS")) {
      expect(tenant).not.toBe("")
      const required = JSON.parse(String(values[0])) as Array<{ name: string; select: string; rls?: boolean }>
      const missingColumn = options.missingColumn && required.some(relation => relation.name === options.missingColumn?.relation
        && relation.select.split(" ").includes(options.missingColumn.column))
      const missingRls = options.missingRls && required.some(relation => relation.name === options.missingRls && relation.rls === true)
      return { rows: [{ relations: true, rls: !missingRls, acl: !missingColumn, functions: true, ...options.catalog }] }
    }
    if (sql.includes("row_security_active")) return { rows: [{ scoped: options.scoped ?? true }] }
    if (sql.includes("has_column_privilege")) return { rows: [{ writable: true }] }
    if (sql.includes('AS "outboxId"')) {
      expect(values[0]).toBe(tenant)
      anchors(tenant)
      return { rows: options.visible === false ? [] : [{ sessionId: `session-${tenant}`, outboxId: options.nomineeId ?? `outbox-${tenant}` }] }
    }
    if (sql.includes('AS "sessionVisible"'))
      return { rows: [{ sessionVisible: options.isolated === false, outboxVisible: options.isolated === false }] }
    return { rows: [] }
  })
  const release = vi.fn()
  const connect = vi.fn(async () => ({ query, release }))
  return { pool: { connect } as unknown as Pool, connect, query, release, anchors }
}

function queueFixture(options: { otherConnection?: boolean; lock?: unknown; paused?: unknown } = {}) {
  const connection = { get: vi.fn(async (_key: string) => options.lock ?? null) }
  const queue = {
    client: Promise.resolve(connection),
    waitUntilReady: vi.fn(async () => options.otherConnection ? { ...connection } : connection),
    isPaused: vi.fn(async () => options.paused ?? true),
    toKey: vi.fn((name: string) => `isolated:apply-tasks:${name}`),
    add: vi.fn(), getJob: vi.fn(),
  }
  return { ...queue, connection, queue: queue as unknown as PrepareInput["submitQueue"] }
}

describe("private settled Fill runtime preparation", () => {
  it("binds the verified pool, queue and both owner capabilities without starting intake", async () => {
    const worker = fakePool(), nominate = fakePool(), submit = queueFixture()
    const owners = ["alpha", "beta", "alpha"]
    const pending = preparePrivateSettledFillRuntime({ workerPool: worker.pool, submitQueue: submit.queue, nomination: { pool: nominate.pool, owners } })
    owners[1] = "foreign"
    const prepared = await pending
    const resources = requirePrivateSettledFillRuntimePreparation(prepared)
    expect(resources.workerPool).toBe(worker.pool)
    expect(resources.submitQueue).toBe(submit.queue)
    expect(resources.ownerUserIds).toEqual(["alpha", "beta"])
    expect(Object.isFrozen(resources.ownerUserIds)).toBe(true)
    expect(Object.isFrozen(resources)).toBe(true)
    expect(Reflect.ownKeys(prepared)).toEqual([])
    const takeOwner = requireApplicationSubmitOutboxOwnerScope(resources.workerPool, resources.ownerScope)
    expect([takeOwner().userId, takeOwner().userId]).toEqual(["alpha", "beta"])
    expect(() => requireApplicationSubmitOutboxOwnerScope(nominate.pool, resources.ownerScope)).toThrow()
    expect(() => requirePrivateSettledFillRuntimePreparation({ ...prepared } as PrivateSettledFillRuntimePreparation))
      .toThrow("private_settled_fill_preparation_invalid")
    expect(worker.anchors.mock.calls).toEqual([["alpha"], ["beta"]])
    expect(nominate.anchors.mock.calls).toEqual([["alpha"], ["beta"]])
    const sentinelReads = nominate.query.mock.calls.filter(([sql]) => sql.includes('AS "outboxId"'))
    expect(sentinelReads.map(([, values]) => values)).toEqual([
      ["alpha", "session-alpha", "outbox-alpha"], ["beta", "session-beta", "outbox-beta"],
    ])
    expect(sentinelReads.every(([sql]) => sql.includes('AND session."id" = $2 AND receipt."id" = $3'))).toBe(true)
    const requiredSql = worker.query.mock.calls.find(([sql]) => sql.includes("WITH required AS"))
    const required = JSON.parse(String(requiredSql?.[1]?.[0])) as Array<{ name: string; select: string; rls?: boolean; lock?: true }>
    expect(required.find(relation => relation.name === "agent_approvals")?.select.split(" ")).toContain("impact")
    expect(required.find(relation => relation.name === "agent_wait_conditions")).toEqual({
      name: "agent_wait_conditions", rls: true, select: "id userId sessionId consumedAt",
    })
    expect(worker.query.mock.calls.filter(([sql]) => sql.includes('FROM "submission_attempt" WHERE FALSE FOR UPDATE'))).toHaveLength(2)
    expect(nominate.query.mock.calls.every(([sql]) => !sql.includes('"payload"'))).toBe(true)
    expect(submit.connection.get).toHaveBeenCalledExactlyOnceWith("isolated:apply-tasks:private-settled-fill-readiness:lock")
    expect(submit.getJob).not.toHaveBeenCalled()
    expect(submit.add).not.toHaveBeenCalled()
  })

  it.each([
    [{ catalog: { relations: false } }, "private_settled_fill_worker_sql_schema_unavailable"],
    [{ catalog: { functions: false } }, "private_settled_fill_worker_sql_schema_unavailable"],
    [{ catalog: { rls: false } }, "private_settled_fill_worker_rls_unavailable"],
    [{ catalog: { acl: false } }, "private_settled_fill_worker_acl_unavailable"],
    [{ visible: false }, "private_settled_fill_owner_visibility_unavailable"],
    [{ isolated: false }, "private_settled_fill_owner_visibility_not_isolated"],
  ] as const)("fails independently when the worker probe reports %j", async (options, reason) => {
    const worker = fakePool(options), nominate = fakePool(), submit = queueFixture()
    await expect(preparePrivateSettledFillRuntime({
      workerPool: worker.pool, submitQueue: submit.queue, nomination: { pool: nominate.pool, owners: ["alpha"] },
    })).rejects.toThrow(reason)
    expect(submit.waitUntilReady).not.toHaveBeenCalled()
    expect(nominate.connect).not.toHaveBeenCalled()
    expect(worker.release).toHaveBeenCalledTimes(worker.connect.mock.calls.length)
  })

  it.each([
    [{ missingColumn: { relation: "agent_approvals", column: "impact" } }, "private_settled_fill_worker_acl_unavailable"],
    [{ missingColumn: { relation: "agent_wait_conditions", column: "consumedAt" } }, "private_settled_fill_worker_acl_unavailable"],
    [{ missingRls: "agent_wait_conditions" }, "private_settled_fill_worker_rls_unavailable"],
  ] as const)("fails preflight when a required wake read is unavailable: %j", async (options, reason) => {
    const worker = fakePool(options), nominate = fakePool(), submit = queueFixture()
    await expect(preparePrivateSettledFillRuntime({
      workerPool: worker.pool, submitQueue: submit.queue, nomination: { pool: nominate.pool, owners: ["alpha"] },
    })).rejects.toThrow(reason)
    expect(submit.waitUntilReady).not.toHaveBeenCalled()
    expect(submit.add).not.toHaveBeenCalled()
    expect(worker.query.mock.calls.some(([sql]) => sql.includes('FROM "submission_attempt" WHERE FALSE FOR UPDATE'))).toBe(false)
  })

  it.each([
    [{ scoped: false }, "private_settled_fill_nomination_rls_unavailable"],
    [{ nomineeId: "different-outbox" }, "private_settled_fill_nomination_visibility_mismatch"],
    [{ visible: false }, "private_settled_fill_nomination_visibility_mismatch"],
  ] as const)("fails before checking the queue when nomination reports %j", async (options, reason) => {
    const worker = fakePool(), nominate = fakePool(options), submit = queueFixture()
    await expect(preparePrivateSettledFillRuntime({
      workerPool: worker.pool, submitQueue: submit.queue, nomination: { pool: nominate.pool, owners: ["alpha"] },
    })).rejects.toThrow(reason)
    expect(submit.waitUntilReady).not.toHaveBeenCalled()
    expect(nominate.release).toHaveBeenCalledOnce()
  })

  it.each([{ otherConnection: true }, { paused: "unknown" }])("requires the same ready submit queue %j", async options => {
    const worker = fakePool(), nominate = fakePool(), submit = queueFixture(options)
    await expect(preparePrivateSettledFillRuntime({
      workerPool: worker.pool, submitQueue: submit.queue, nomination: { pool: nominate.pool, owners: ["alpha"] },
    })).rejects.toThrow("private_settled_fill_submit_queue_unavailable")
    expect(submit.connection.get).not.toHaveBeenCalled()
    expect(submit.add).not.toHaveBeenCalled()
  })

  it("requires a usable lock read on the exact queue connection", async () => {
    const worker = fakePool(), nominate = fakePool(), submit = queueFixture({ lock: false })
    await expect(preparePrivateSettledFillRuntime({
      workerPool: worker.pool, submitQueue: submit.queue, nomination: { pool: nominate.pool, owners: ["alpha"] },
    })).rejects.toThrow("private_settled_fill_submit_queue_unavailable")
    expect(submit.connection.get).toHaveBeenCalledOnce()
    expect(submit.add).not.toHaveBeenCalled()
  })
})

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

function startupFixture(owners = ["alpha", "beta"]) {
  const worker = fakePool(), nominate = fakePool(), submitQueue = queueFixture()
  const order: string[] = []
  const closeWake = vi.fn(async () => { order.push("close wake") })
  const closeSubmit = vi.fn(async () => { order.push("close submit") })
  const closeSettled = vi.fn(async () => { order.push("close settled") })
  const startSettled = vi.spyOn(settledPublisher, "startSettledApprovedFillResumePublisher").mockImplementation(async () => {
    order.push("start settled")
    return { close: closeSettled }
  })
  const startSubmit = vi.spyOn(submitPublisher, "startApplicationSubmitOutboxPublisher").mockImplementation(() => {
    order.push("start submit")
    return { close: closeSubmit }
  })
  const startWake = vi.spyOn(wakeup, "startAgentWakeupConsumer").mockImplementation(() => {
    order.push("start wake")
    return { close: closeWake }
  })
  const createWakeScope = vi.spyOn(wakeScope, "createSettledFillWakeupOptions")
  const prepared = preparePrivateSettledFillRuntime({
    workerPool: worker.pool, submitQueue: submitQueue.queue, nomination: { pool: nominate.pool, owners },
  })

  return { worker, nominate, submitQueue, prepared, createWakeScope, order, startSettled, startSubmit, startWake,
    closeWake, closeSubmit, closeSettled }
}

describe("private settled Fill runtime lifetime", () => {
  afterEach(() => vi.restoreAllMocks())

  it("uses both prepared publishers and the sealed same-pool wake option, with wake started last", async () => {
    const { worker, submitQueue, prepared, createWakeScope, order, startSettled, startSubmit, startWake } = startupFixture()
    const token = await prepared
    const resources = requirePrivateSettledFillRuntimePreparation(token)
    expect(order).toEqual([])

    const runtime = await startPrivateSettledFillRuntime(token)
    try {
      expect(order).toEqual(["start settled", "start submit", "start wake"])
      expect(startSettled).toHaveBeenCalledExactlyOnceWith(worker.pool, resources.nomination)
      expect(startSubmit).toHaveBeenCalledExactlyOnceWith(worker.pool, submitQueue.queue, { ownerScope: resources.ownerScope })
      expect(createWakeScope).toHaveBeenCalledExactlyOnceWith(worker.pool, resources.ownerUserIds)
      expect(startWake).toHaveBeenCalledExactlyOnceWith(worker.pool, createWakeScope.mock.results[0]?.value)
      expect(submitQueue.add).not.toHaveBeenCalled()
    } finally { await runtime.close() }
  })

  it("rejects forged, copied and repeated tokens before they can begin intake", async () => {
    const { prepared, startSettled, startSubmit, startWake, closeSettled } = startupFixture()
    const token = await prepared
    await expect(startPrivateSettledFillRuntime({} as PrivateSettledFillRuntimePreparation)).rejects.toThrow("preparation_invalid")
    await expect(startPrivateSettledFillRuntime({ ...token })).rejects.toThrow("preparation_invalid")
    expect(startSettled).not.toHaveBeenCalled()

    const readiness = gate()
    startSettled.mockImplementationOnce(async () => {
      await readiness.promise
      return { close: closeSettled }
    })
    const starting = startPrivateSettledFillRuntime(token)
    try {
      await expect(startPrivateSettledFillRuntime(token)).rejects.toThrow("preparation_invalid")
      expect(startSubmit).not.toHaveBeenCalled()
      expect(startWake).not.toHaveBeenCalled()
    } finally {
      readiness.release()
      await (await starting).close()
    }
    await expect(startPrivateSettledFillRuntime(token)).rejects.toThrow("preparation_invalid")
    expect(startSettled).toHaveBeenCalledOnce()
  })

  it("uses the real wake option validation before starting either publisher", async () => {
    const { prepared, order } = startupFixture(Array.from({ length: 65 }, (_, i) => "owner-" + i))
    await expect(startPrivateSettledFillRuntime(await prepared)).rejects.toThrow("settled_fill_wakeup_owner_scope_invalid")
    expect(order).toEqual([])
  })

  it("leaves wake and submit dormant when the settled scanner refuses startup", async () => {
    const { prepared, startSettled, startSubmit, startWake } = startupFixture()
    const failure = new Error("settled scanner startup failed")
    startSettled.mockRejectedValueOnce(failure)

    await expect(startPrivateSettledFillRuntime(await prepared)).rejects.toBe(failure)
    expect(startSubmit).not.toHaveBeenCalled()
    expect(startWake).not.toHaveBeenCalled()
  })

  it("joins the first publisher before returning the submit startup failure", async () => {
    const { prepared, startSubmit, startWake, closeSettled } = startupFixture()
    const failure = new Error("submit startup failed")
    startSubmit.mockImplementationOnce(() => { throw failure })
    const drain = gate()
    closeSettled.mockReturnValueOnce(drain.promise)
    const result = startPrivateSettledFillRuntime(await prepared).catch(error => error)
    const returned = vi.fn()
    void result.then(returned)
    try {
      await vi.waitFor(() => expect(closeSettled).toHaveBeenCalledOnce())
      expect(startWake).not.toHaveBeenCalled()
      expect(returned).not.toHaveBeenCalled()
    } finally { drain.release() }
    await expect(result).resolves.toBe(failure)
  })

  it("joins both publishers if wake startup fails, even when one close rejects", async () => {
    const { prepared, startWake, closeSubmit, closeSettled } = startupFixture()
    const failure = new Error("wake startup failed")
    startWake.mockImplementationOnce(() => { throw failure })
    closeSubmit.mockRejectedValueOnce(new Error("submit close failed"))
    const drain = gate()
    closeSettled.mockReturnValueOnce(drain.promise)
    const result = startPrivateSettledFillRuntime(await prepared).catch(error => error)
    const returned = vi.fn()
    void result.then(returned)
    try {
      await vi.waitFor(() => expect(closeSettled).toHaveBeenCalledOnce())
      expect(closeSubmit).toHaveBeenCalledOnce()
      expect(returned).not.toHaveBeenCalled()
    } finally { drain.release() }
    await expect(result).resolves.toBe(failure)
  })

  it.each([
    { wakeFails: false, submitFails: false },
    { wakeFails: true, submitFails: false },
    { wakeFails: false, submitFails: true },
    { wakeFails: true, submitFails: true },
  ])("joins wake before either publisher (wake fails: $wakeFails, submit fails: $submitFails)", async ({ wakeFails, submitFails }) => {
    const { prepared, order, closeWake, closeSettled, closeSubmit } = startupFixture()
    const wakeFailure = new Error("wake close failed")
    const submitFailure = new Error("submit close failed")
    const wake = gate(), submit = gate(), settled = gate()
    closeWake.mockImplementationOnce(async () => {
      order.push("close wake")
      await wake.promise
      if (wakeFails) throw wakeFailure
    })
    closeSubmit.mockImplementationOnce(async () => {
      order.push("close submit")
      await submit.promise
      if (submitFails) throw submitFailure
    })
    closeSettled.mockImplementationOnce(async () => { order.push("close settled"); await settled.promise })
    const runtime = await startPrivateSettledFillRuntime(await prepared)
    const closing = runtime.close()
    const returned = vi.fn()
    void closing.then(returned, returned)
    try {
      expect(runtime.close()).toBe(closing)
      expect(order.slice(3)).toEqual(["close wake"])
      expect(closeSubmit).not.toHaveBeenCalled()
      expect(closeSettled).not.toHaveBeenCalled()
      wake.release()
      await vi.waitFor(() => expect(order.slice(3)).toEqual(["close wake", "close submit", "close settled"]))
      submit.release()
      await Promise.resolve()
      expect(returned).not.toHaveBeenCalled()
    } finally {
      wake.release()
      submit.release()
      settled.release()
    }
    if (wakeFails) await expect(closing).rejects.toBe(wakeFailure)
    else if (submitFails) await expect(closing).rejects.toBe(submitFailure)
    else await expect(closing).resolves.toBeUndefined()
    expect(closeWake).toHaveBeenCalledOnce()
    expect(closeSubmit).toHaveBeenCalledOnce()
    expect(closeSettled).toHaveBeenCalledOnce()
  })
})

function disposablePostgresUrl() {
  const value = process.env.AGENT_PRIVATE_SETTLED_FILL_READINESS_PG_TEST_URL
  if (!value) return null
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !url.port || url.username !== "postgres"
    || url.pathname !== "/applymate_settled_fill_readiness" || url.search || url.hash)
    throw new Error("The settled Fill readiness test needs a dedicated disposable loopback database")
  return value
}

const databaseUrl = disposablePostgresUrl()
const fixtureColumns = {
  agent_sessions: "id userId status eventSequence completedAt updatedAt",
  agent_turns: "id sessionId userId rootTaskId source executionMode input status revision leaseOwnerId leaseVersion leaseStartedAt leaseExpiresAt error completedAt finalResponse startedAt durationMs updatedAt inputTokens outputTokens estimatedCostUsd terminalEventSequence terminalEventAt",
  sub_agent_tasks: "id rootTaskId sessionId turnId parentTaskId role taskType depth attemptCount status leaseOwner leaseExpiresAt interruptRequestedAt closedAt completedAt nextAttemptAt failureReason result allowedActions budgetSnapshot updatedAt",
  agent_steps: "id sessionId turnId taskId ordinal attempt status finishReason errorCode inputThroughSequence consumedInputIds modelProfileSnapshot inputTokens outputTokens estimatedCostUsd startedAt completedAt providerResponseId providerConversationId parentStepId inputSnapshotId",
  agent_items: "id sessionId turnId stepId taskId type status phase revision content createdAt completedAt startedAt updatedAt",
  agent_events: "id sessionId turnId itemId taskId sequence type actor correlationId causationId idempotencyKey payload createdAt",
  agent_inputs: "id sessionId targetTurnId userId clientMessageId content delivery status acceptedSequence consumedByStepId consumedAt cancelledAt",
  agent_outbox: "id topic aggregateId idempotencyKey payload createdAt publishedAt attemptCount lastError",
  agent_approvals: "id sessionId taskId userId turnId toolCallId jobId type status title body impact payload resourceHash materialHash answersHash scopeHash nonceHash revision expiresAt decidedAt consumedAt createdAt",
  agent_wait_conditions: "id userId sessionId consumedAt",
  application_tasks: "id userId jobId sessionId fillTurnId fillTurnSessionId fillTurnUserId workerTaskId status checkpoint completedAt error question resumeId coverLetterId confirmedAnswers updatedAt",
  application_task_events: "id taskId type actor body data createdAt",
  Job: "id userId status workflowState appliedAt url updatedAt",
  User: "id accountStatus",
  submission_attempt: "id userId jobId receiptId constraintHash artifactHash state responseRef errorCode createdAt updatedAt",
  agent_artifact: "id userId jobId artifactType lifecycle content hash baseId baseHash previousHash version constraintHash provenanceRefs evidenceRefs",
}
const fixtureUpdates = {
  agent_sessions: "eventSequence status completedAt updatedAt",
  agent_turns: "status revision leaseOwnerId leaseVersion leaseStartedAt leaseExpiresAt updatedAt finalResponse error inputTokens outputTokens estimatedCostUsd durationMs completedAt terminalEventSequence terminalEventAt",
  sub_agent_tasks: "status leaseOwner leaseExpiresAt updatedAt result failureReason completedAt",
  agent_steps: "status finishReason errorCode inputTokens outputTokens estimatedCostUsd completedAt",
  agent_items: "status",
  agent_events: "id",
  agent_outbox: "publishedAt attemptCount lastError",
  agent_approvals: "status",
  application_tasks: "status checkpoint error completedAt updatedAt",
  application_task_events: "id",
  Job: "workflowState updatedAt",
  submission_attempt: "state",
}
const fixtureAppends = {
  agent_steps: "id sessionId turnId taskId ordinal attempt status inputThroughSequence consumedInputIds modelProfileSnapshot startedAt",
  agent_items: "id sessionId turnId stepId taskId type status phase revision content startedAt completedAt updatedAt",
  agent_events: "id sessionId turnId itemId taskId sequence type actor correlationId causationId idempotencyKey payload",
  agent_outbox: "id topic aggregateId idempotencyKey payload",
  application_task_events: "id taskId type actor body data createdAt",
}
const sqlColumns = (fields: string) => fields.split(" ").map(field => `"${field}"`).join(", ")

describe.skipIf(!databaseUrl)("private settled Fill preparation under restricted PostgreSQL roles", () => {
  const suffix = randomUUID().replaceAll("-", "")
  const schema = `private_ready_${suffix}`
  const workerRole = `ready_worker_${suffix}`, nominateRole = `ready_nominate_${suffix}`
  let admin: Pool
  let worker: Pool
  let nomination: Pool

  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema}`, max: 1, statement_timeout: 8_000 })
    await admin.query(`
      CREATE SCHEMA "${schema}";
      CREATE ROLE "${workerRole}" NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS;
      CREATE ROLE "${nominateRole}" NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS;
      GRANT USAGE ON SCHEMA "${schema}" TO "${workerRole}", "${nominateRole}";
      CREATE FUNCTION app_current_user_id() RETURNS text LANGUAGE sql STABLE
        AS $$ SELECT NULLIF(current_setting('app.user_id', true), '') $$;
    `)
    for (const [table, columns] of Object.entries(fixtureColumns)) {
      const defs = columns.split(" ").map(column => `"${column}" text${column === "id" ? " PRIMARY KEY" : ""}`).join(", ")
      await admin.query(`CREATE TABLE "${table}" (${defs})`)
    }
    const policies = await readFile(new URL("../../../web/prisma/rls/enable.sql", import.meta.url), "utf8")
    const waitMigration = await readFile(new URL("../../../web/prisma/migrations/20260908030000_add_agent_tool_result_references/migration.sql", import.meta.url), "utf8")
    const scoped = Object.keys(fixtureColumns).filter(table => !["submission_attempt", "agent_artifact"].includes(table))
    for (const table of scoped) {
      const policySource = table === "agent_wait_conditions" ? waitMigration : policies
      const policy = policySource.match(new RegExp(`CREATE POLICY [^;]*? ON "${table}"[^;]*;`, "g"))
      if (policy?.length !== 1) throw new Error("Missing exact fixture RLS policy")
      await admin.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY; ${policy[0]}`)
    }
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO "${workerRole}";
      GRANT SELECT ("id","userId") ON "agent_sessions" TO "${nominateRole}";
      GRANT SELECT ("id","topic","aggregateId","publishedAt") ON "agent_outbox" TO "${nominateRole}";
      INSERT INTO "agent_sessions" ("id","userId") VALUES ('session-alpha','alpha'), ('session-beta','beta');
      INSERT INTO "agent_wait_conditions" ("id","userId","sessionId","consumedAt") VALUES
        ('wait-alpha','alpha','session-alpha',NULL), ('wait-beta','beta','session-beta',NULL);
      INSERT INTO "agent_outbox" ("id","aggregateId","topic","payload") VALUES
        ('outbox-alpha','session-alpha','agent.events','private-alpha'),
        ('outbox-beta','session-beta','agent.events','private-beta');`)
    for (const [table, columns] of Object.entries(fixtureUpdates))
      await admin.query(`GRANT UPDATE (${sqlColumns(columns)}) ON "${table}" TO "${workerRole}"`)
    for (const [table, columns] of Object.entries(fixtureAppends))
      await admin.query(`GRANT INSERT (${sqlColumns(columns)}) ON "${table}" TO "${workerRole}"`)

    const poolFor = (role: string) => new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema} -c role=${role}`, max: 1 })
    worker = poolFor(workerRole)
    nomination = poolFor(nominateRole)
  })

  afterAll(async () => {
    await Promise.all([worker?.end(), nomination?.end()])
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; DROP ROLE IF EXISTS "${workerRole}", "${nominateRole}";`) }
      finally { await admin.end() }
    }
  })

  function run(owners = ["alpha", "beta"]) {
    const submit = queueFixture()
    return preparePrivateSettledFillRuntime({ workerPool: worker, submitQueue: submit.queue, nomination: { pool: nomination, owners } })
  }

  async function withSelectColumns(table: "agent_approvals" | "agent_wait_conditions", columns: string[], check: () => Promise<void>) {
    const granted = sqlColumns(columns.join(" "))
    await admin.query(`REVOKE SELECT ON "${table}" FROM "${workerRole}"; GRANT SELECT (${granted}) ON "${table}" TO "${workerRole}"`)
    try { await check() }
    finally {
      await admin.query(`REVOKE SELECT (${granted}) ON "${table}" FROM "${workerRole}"; GRANT SELECT ON "${table}" TO "${workerRole}"`)
    }
  }

  it("uses the effective column grants and real tenant visibility on both connections", async () => {
    await expect(nomination.query(`SELECT "payload" FROM "agent_outbox" LIMIT 0`)).rejects.toMatchObject({ code: "42501" })
    const prepared = await run()
    expect(requirePrivateSettledFillRuntimePreparation(prepared).workerPool).toBe(worker)
    expect((await worker.query(`SELECT "id" FROM "agent_outbox"`)).rows).toEqual([])
    expect((await admin.query(`SELECT "id", "publishedAt" FROM "agent_outbox" ORDER BY "id"`)).rows).toEqual([
      { id: "outbox-alpha", publishedAt: null }, { id: "outbox-beta", publishedAt: null },
    ])
    const waitClient = await worker.connect()
    try {
      await waitClient.query("BEGIN")
      await waitClient.query("SELECT set_config($1,$2,true)", ["app.user_id", "alpha"])
      expect((await waitClient.query(`SELECT "id" FROM "agent_wait_conditions"
        WHERE "userId"=$1 AND "sessionId"=$2 AND "consumedAt" IS NULL LIMIT 1`, ["alpha", "session-alpha"])).rows)
        .toEqual([{ id: "wait-alpha" }])
      await waitClient.query("ROLLBACK")
    } finally { waitClient.release() }
    await expect(run(["missing-owner"])).rejects.toThrow("private_settled_fill_owner_visibility_unavailable")
  })

  it("fails preflight when the approval wake impact column is not granted", async () => {
    const columns = fixtureColumns.agent_approvals.split(" ").filter(column => column !== "impact")
    await withSelectColumns("agent_approvals", columns, async () => {
      const submit = queueFixture()
      await expect(preparePrivateSettledFillRuntime({
        workerPool: worker, submitQueue: submit.queue, nomination: { pool: nomination, owners: ["alpha"] },
      })).rejects.toThrow("private_settled_fill_worker_acl_unavailable")
      expect(submit.waitUntilReady).not.toHaveBeenCalled()
    })
  })

  it("fails preflight when an exact wake-condition predicate column is not granted", async () => {
    const columns = fixtureColumns.agent_wait_conditions.split(" ").filter(column => column !== "consumedAt")
    await withSelectColumns("agent_wait_conditions", columns, async () => {
      const submit = queueFixture()
      await expect(preparePrivateSettledFillRuntime({
        workerPool: worker, submitQueue: submit.queue, nomination: { pool: nomination, owners: ["alpha"] },
      })).rejects.toThrow("private_settled_fill_worker_acl_unavailable")
      expect(submit.waitUntilReady).not.toHaveBeenCalled()
    })
  })

  it("fails preflight when the wait-condition tenant policy is disabled", async () => {
    await admin.query(`ALTER TABLE "agent_wait_conditions" DISABLE ROW LEVEL SECURITY`)
    try { await expect(run()).rejects.toThrow("private_settled_fill_worker_rls_unavailable") }
    finally { await admin.query(`ALTER TABLE "agent_wait_conditions" ENABLE ROW LEVEL SECURITY`) }
  })

  it("rechecks the exact owned sentinel when an earlier outbox row appears between connections", async () => {
    const submit = queueFixture()
    const nominationAfterInsert = { async connect() {
      await admin.query(`INSERT INTO "agent_outbox" ("id","aggregateId","topic","payload")
        VALUES ('0-earlier-outbox','session-alpha','agent.events','test-only')`)
      return nomination.connect()
    } }
    try {
      const prepared = await preparePrivateSettledFillRuntime({
        workerPool: worker, submitQueue: submit.queue, nomination: { pool: nominationAfterInsert, owners: ["alpha"] },
      })
      expect(requirePrivateSettledFillRuntimePreparation(prepared).submitQueue).toBe(submit.queue)
      expect((await admin.query(`SELECT "id" FROM "agent_outbox" WHERE "aggregateId"='session-alpha' ORDER BY "id"`)).rows)
        .toEqual([{ id: "0-earlier-outbox" }, { id: "outbox-alpha" }])
      expect(submit.add).not.toHaveBeenCalled()
    } finally { await admin.query(`DELETE FROM "agent_outbox" WHERE "id"='0-earlier-outbox'`) }
  })

  it("refuses a role that can read submission attempts but cannot lock them", async () => {
    await admin.query(`REVOKE UPDATE ("state") ON "submission_attempt" FROM "${workerRole}"`)
    try {
      await expect(worker.query(`SELECT "receiptId" FROM "submission_attempt" WHERE FALSE`)).resolves.toMatchObject({ rows: [] })
      await expect(run()).rejects.toThrow("private_settled_fill_worker_acl_unavailable")
    } finally { await admin.query(`GRANT UPDATE ("state") ON "submission_attempt" TO "${workerRole}"`) }
  })

  it("refuses missing append columns and an outbox policy that exposes another owner", async () => {
    await admin.query(`REVOKE INSERT ("consumedInputIds") ON "agent_steps" FROM "${workerRole}"`)
    try { await expect(run()).rejects.toThrow("private_settled_fill_worker_acl_unavailable") }
    finally { await admin.query(`GRANT INSERT ("consumedInputIds") ON "agent_steps" TO "${workerRole}"`) }

    await admin.query(`CREATE POLICY leaked_outbox ON "agent_outbox" FOR SELECT TO "${workerRole}" USING (true)`)
    try { await expect(run()).rejects.toThrow("private_settled_fill_owner_visibility_not_isolated") }
    finally { await admin.query(`DROP POLICY leaked_outbox ON "agent_outbox"`) }
  })
})

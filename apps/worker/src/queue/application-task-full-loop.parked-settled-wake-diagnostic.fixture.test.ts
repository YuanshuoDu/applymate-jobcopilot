import { describe, expect, it, vi } from "vitest"

type WakeDiagnostic = {
  observeParkedSettledWakeFailures(pool: PoolLike, ownerId: string, report: (line: string) => void,
    validators?: { parseWakeup(value: unknown): unknown; exactApprovedFillWait(input: unknown): boolean; scopeMatches(approval: unknown, identity: unknown): Promise<boolean> }): { close(): void }
}
type QueryResult = { rows: unknown[]; rowCount: number; command?: string }
type PoolClient = {
  query: (...args: unknown[]) => Promise<QueryResult>
  release: (...args: unknown[]) => unknown
}
type PoolLike = { connect: (...args: unknown[]) => Promise<PoolClient> }

const OWNER = "full-loop-user-a"
const SESSION = "session-a"
const OUTBOX = "wake-a"
const HINT_SQL = `SELECT wake."id",wake."aggregateId",wake."payload",wake."createdAt"::text AS "createdAt",wake."publishedAt",
  session."userId" AS "nominatedOwnerUserId" FROM "agent_outbox" AS wake
  JOIN "agent_sessions" AS session ON session."id"=wake."aggregateId" AND session."userId"=$1
  WHERE wake."topic"=$2 AND wake."publishedAt" IS NULL`
const UPDATE_SQL = `UPDATE "agent_outbox" AS wake SET "attemptCount"=wake."attemptCount"+1,"lastError"=$4
  WHERE wake."id"=$1 AND wake."topic"=$2 AND wake."aggregateId"=$3 AND wake."publishedAt" IS NULL
  AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=wake."aggregateId" AND session."userId"=$5)`
const UPDATE_VALUES = [OUTBOX, "agent.turn.wakeup", SESSION, "processing_error", OWNER]
const EVENT_LINEAGE_SQL = `SELECT "id","sessionId","turnId","itemId","taskId","sequence"::text AS "sequence","type"
  FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2`
const SUBMISSION_ATTEMPT_SQL = `SELECT "id","userId","jobId","receiptId","constraintHash","artifactHash","state" FROM "submission_attempt"`
const SOURCE_SELECTOR_SQL = `SELECT "input" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`
const REVIEWED_MATERIAL_SQL = `SELECT "id", "userId", "jobId" FROM "agent_artifact"`
const GENERIC_FALLBACK_SQL = `SELECT wake."id",wake."aggregateId",wake."payload",wake."publishedAt" FROM "agent_outbox" AS wake
  WHERE wake."id"=$1 AND wake."topic"=$2 AND wake."aggregateId"=$3 FOR UPDATE OF wake`
const SET_CONFIG_SQL = "SELECT set_config($1,$2,true)"
const SESSION_PROOF_SQL = 'SELECT "id","userId","status" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 FOR UPDATE'

function hintRow(overrides: Record<string, unknown> = {}) {
  const waitId = "application-fill:application-a:turn-a"
  return {
    id: OUTBOX,
    aggregateId: SESSION,
    nominatedOwnerUserId: OWNER,
    payload: {
      actor: "user", causationId: "cause-a", correlationId: "turn-a", eventId: "event-a",
      idempotencyKey: "agent-wait-command:approval-a:wakeup", itemId: `agent-wait:approval:${waitId}`,
      payload: { answerAvailable: false, itemId: `agent-wait:approval:${waitId}`, nextTurnRevision: 4, status: "approved",
        toolCallId: "application-submit:application-a", turnId: "turn-a", waitId, waitKind: "approval" },
      sequence: "7", sessionId: SESSION, taskId: null, turnId: "turn-a", type: "turn.wakeup",
    },
    ...overrides,
  }
}

function createFixture() {
  const calls: Array<{ sql: string; values: unknown[]; receiver: unknown }> = []
  const releases: Array<(...args: unknown[]) => unknown> = []
  const releaseReceivers: unknown[] = []
  const connectReceivers: unknown[] = []
  const connectArgs: unknown[][] = []
  const queryFailures = new Map<string, Error>()
  let hintRows: unknown[] = [hintRow()]
  let updateRows = 1
  let commitCommand: string | undefined
  let lastConnectPromise: Promise<PoolClient> | undefined
  let lastQueryPromise: Promise<QueryResult> | undefined
  let lastQueryValue: QueryResult | undefined
  const client = {} as PoolClient
  const queryResult = (result: QueryResult) => { lastQueryValue = result; return result }
  const baseQuery = vi.fn(function (this: unknown, ...args: unknown[]) {
    const sql = typeof args[0] === "string" ? args[0] : ""
    const values = Array.isArray(args[1]) ? args[1] : []
    calls.push({ sql, values, receiver: this })
    const promise = Promise.resolve().then(() => {
      const failure = queryFailures.get(sql)
      if (failure) throw failure
      if (sql.replace(/\s+/g, " ").toLowerCase().startsWith('select wake."id",wake."aggregateid",wake."payload"')) {
        return queryResult({ rows: hintRows, rowCount: hintRows.length })
      }
      if (sql.replace(/\s+/g, " ").toLowerCase().startsWith('update "agent_outbox" as wake')) {
        return queryResult({ rows: [], rowCount: updateRows })
      }
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) {
        return queryResult({ rows: [], rowCount: 0, command: sql === "COMMIT" ? commitCommand ?? sql : sql })
      }
      return queryResult({ rows: [], rowCount: 0 })
    })
    lastQueryPromise = promise
    return promise
  })
  client.query = baseQuery as PoolClient["query"]
  const pool = { connect: undefined as unknown as PoolLike["connect"] }
  const baseConnect = vi.fn(function (this: unknown, ...args: unknown[]) {
    connectReceivers.push(this)
    connectArgs.push(args)
    const release = vi.fn(function (this: unknown, ...releaseArgs: unknown[]) {
      releaseReceivers.push(this)
      return releaseArgs.length
    })
    releases.push(release)
    client.release = release as PoolClient["release"]
    lastConnectPromise = Promise.resolve(client)
    return lastConnectPromise
  })
  pool.connect = baseConnect as PoolLike["connect"]
  return {
    pool, client, calls, releases, releaseReceivers, connectReceivers, connectArgs, baseQuery, baseConnect,
    queryFailures, setHintRows(rows: unknown[]) { hintRows = rows }, setUpdateRows(count: number) { updateRows = count },
    setCommitCommand(command: string) { commitCommand = command },
    get lastConnectPromise() { return lastConnectPromise }, get lastQueryPromise() { return lastQueryPromise },
    get lastQueryValue() { return lastQueryValue },
  }
}

const loadDiagnostic = () => vi.importActual<WakeDiagnostic>("./application-task-full-loop.parked-settled-wake-diagnostic.fixture.mjs")
const failure = (code: string) => Object.assign(new Error("private driver text"), { code })
async function observeHint(client: PoolClient) {
  await client.query("BEGIN")
  await client.query(HINT_SQL, [OWNER, "agent.turn.wakeup"])
  await client.query("COMMIT")
}

describe("parked settled wake diagnostic observer", () => {
  it("keeps the first swallowed SQL failure and emits it only after the exact committed failure update", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const fixture = createFixture(), output: string[] = []
    const observer = observeParkedSettledWakeFailures(fixture.pool, OWNER, line => output.push(line))
    const connect = fixture.pool.connect("worker-checkout")
    expect(connect).toBe(fixture.lastConnectPromise)
    const client = await connect
    expect(fixture.connectReceivers[0]).toBe(fixture.pool)
    expect(fixture.connectArgs[0]).toEqual(["worker-checkout"])
    await observeHint(client)
    await client.query("BEGIN")
    fixture.queryFailures.set('SELECT * FROM "agent_artifacts"', failure("42501"))
    fixture.queryFailures.set('SELECT * FROM "agent_events"', failure("25P02"))
    await expect(client.query('SELECT * FROM "agent_artifacts"')).rejects.toMatchObject({ code: "42501" })
    await expect(client.query('SELECT * FROM "agent_events"')).rejects.toMatchObject({ code: "25P02" })
    await client.query("ROLLBACK")
    await client.query("BEGIN")
    const queryPromise = client.query(UPDATE_SQL, UPDATE_VALUES)
    expect(queryPromise).toBe(fixture.lastQueryPromise)
    expect(await queryPromise).toBe(fixture.lastQueryValue)
    expect(fixture.calls.at(-1)?.values).toBe(UPDATE_VALUES)
    expect(output).toEqual([])
    await client.query("COMMIT")
    expect(output).toEqual(['PARKED_SETTLED_WAKE_DIAGNOSTIC {"category":"permission_denied","family":"artifact","handling":"processing_error_committed","phase":"reviewed_material"}'])
    expect(fixture.calls.every(call => call.receiver === client)).toBe(true)
    expect(fixture.baseQuery).toHaveBeenCalledTimes(fixture.calls.length)
    expect(client.release("done")).toBe(1)
    expect(fixture.releaseReceivers[0]).toBe(client)
    observer.close()
    expect(fixture.pool.connect).toBe(fixture.baseConnect)
    expect(client.query).toBe(fixture.baseQuery)
    expect(client.release).toBe(fixture.releases[0])
  })

  it("reports non-query only for the exact owner-scoped update after its commit", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const fixture = createFixture(), output: string[] = []
    const observer = observeParkedSettledWakeFailures(fixture.pool, OWNER, line => output.push(line))
    const client = await fixture.pool.connect()
    await observeHint(client)
    await client.query("BEGIN")
    await client.query(UPDATE_SQL, UPDATE_VALUES)
    expect(output).toEqual([])
    await client.query("COMMIT")
    expect(output).toEqual(['PARKED_SETTLED_WAKE_DIAGNOSTIC {"category":"non_query","family":"none","handling":"processing_error_committed","phase":"unclassified"}'])
    observer.close()
  })

  it("does not report an exact update rolled back before commit", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const fixture = createFixture(), output: string[] = []
    const observer = observeParkedSettledWakeFailures(fixture.pool, OWNER, line => output.push(line))
    const client = await fixture.pool.connect()
    await observeHint(client)
    await client.query("BEGIN")
    await client.query(UPDATE_SQL, UPDATE_VALUES)
    await client.query("ROLLBACK")
    expect(output).toEqual([])
    observer.close()
  })

  it("reports only a fixed last-query phase for the exact committed processing error", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const cases = [
      { queries: [EVENT_LINEAGE_SQL], phase: "approval_lineage" },
      { queries: [EVENT_LINEAGE_SQL, SUBMISSION_ATTEMPT_SQL], phase: "reservation_waits" },
      { queries: [SOURCE_SELECTOR_SQL, REVIEWED_MATERIAL_SQL], phase: "reviewed_material" },
      { queries: [GENERIC_FALLBACK_SQL], phase: "generic_fallback" },
    ] as const
    for (const sample of cases) {
      const fixture = createFixture(), output: string[] = []
      const observer = observeParkedSettledWakeFailures(fixture.pool, OWNER, line => output.push(line))
      const client = await fixture.pool.connect()
      await observeHint(client)
      await client.query("BEGIN")
      for (const sql of sample.queries) await client.query(sql)
      await client.query("ROLLBACK")
      await client.query("BEGIN")
      await client.query(UPDATE_SQL, UPDATE_VALUES)
      expect(output).toEqual([])
      await client.query("COMMIT")
      expect(output).toEqual([`PARKED_SETTLED_WAKE_DIAGNOSTIC ${JSON.stringify({ category: "non_query", family: "none",
        handling: "processing_error_committed", phase: sample.phase })}`])
      observer.close()
    }
  })

  it("emits the cached proof only after the exact fenced processing error commits", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const fixture = createFixture(), output: string[] = []
    const validators = {
      parseWakeup: (value: unknown) => {
        const row = value as { type?: unknown; payload?: unknown }
        return row.type === "turn.wakeup" ? { eventId: "wake-a", sessionId: SESSION, turnId: "turn-a",
          itemId: "agent-wait:approval:application-fill:application-a:turn-a",
          waitKind: "approval", waitId: "application-fill:application-a:turn-a", toolCallId: "application-submit:application-a",
          status: "approved", nextTurnRevision: 4 } : null
      },
      exactApprovedFillWait: vi.fn(() => true),
      scopeMatches: vi.fn(async () => true),
    }
    const observer = observeParkedSettledWakeFailures(fixture.pool, OWNER, line => output.push(line), validators)
    const client = await fixture.pool.connect()
    await observeHint(client)
    await client.query("BEGIN")
    await client.query(SET_CONFIG_SQL, ["app.user_id", OWNER])
    await client.query(SESSION_PROOF_SQL, [SESSION, OWNER])
    await client.query(EVENT_LINEAGE_SQL, [SESSION, "turn-a"])
    await client.query("ROLLBACK")
    await client.query("BEGIN")
    await client.query(SET_CONFIG_SQL, ["app.user_id", OWNER])
    await client.query(UPDATE_SQL, UPDATE_VALUES)
    expect(output).toEqual([])
    await client.query("COMMIT")
    await new Promise(resolve => setImmediate(resolve))
    expect(output).toHaveLength(1)
    const marker = output[0]!.slice("PARKED_SETTLED_WAKE_DIAGNOSTIC ".length)
    const diagnostic = JSON.parse(marker) as { proof?: Record<string, unknown> }
    expect(diagnostic.proof).toMatchObject({ capture: "incomplete", headers: "incomplete", wait: "incomplete", scope: "incomplete" })
    expect(JSON.stringify(diagnostic)).not.toContain(SESSION)
    expect(validators.exactApprovedFillWait).not.toHaveBeenCalled()
    expect(validators.scopeMatches).not.toHaveBeenCalled()
    observer.close()
  })

  it("suppresses a pending marker when COMMIT fails", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const fixture = createFixture(), output: string[] = []
    const observer = observeParkedSettledWakeFailures(fixture.pool, OWNER, line => output.push(line))
    const client = await fixture.pool.connect()
    await observeHint(client)
    await client.query("BEGIN")
    await client.query(UPDATE_SQL, UPDATE_VALUES)
    fixture.queryFailures.set("COMMIT", failure("08006"))
    await expect(client.query("COMMIT")).rejects.toMatchObject({ code: "08006" })
    await client.query("ROLLBACK")
    expect(output).toEqual([])
    observer.close()

    const rolledBack = createFixture(), noCommit: string[] = []
    const secondObserver = observeParkedSettledWakeFailures(rolledBack.pool, OWNER, line => noCommit.push(line))
    const secondClient = await rolledBack.pool.connect()
    await observeHint(secondClient)
    await secondClient.query("BEGIN")
    await secondClient.query(UPDATE_SQL, UPDATE_VALUES)
    rolledBack.setCommitCommand("ROLLBACK")
    await secondClient.query("COMMIT")
    expect(noCommit).toEqual([])
    secondObserver.close()
  })

  it("resets failure state and rewraps pg-pool's fresh release on a reused client", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const fixture = createFixture(), output: string[] = []
    const observer = observeParkedSettledWakeFailures(fixture.pool, OWNER, line => output.push(line))
    const first = await fixture.pool.connect()
    fixture.queryFailures.set('SELECT * FROM "agent_artifacts"', failure("42501"))
    await expect(first.query('SELECT * FROM "agent_artifacts"')).rejects.toMatchObject({ code: "42501" })
    first.release("first")
    expect(fixture.releaseReceivers[0]).toBe(first)
    const second = await fixture.pool.connect()
    expect(second).toBe(first)
    expect(fixture.releases).toHaveLength(2)
    expect(second.release).not.toBe(fixture.releases[1])
    await observeHint(second)
    await second.query("BEGIN")
    await second.query(UPDATE_SQL, UPDATE_VALUES)
    await second.query("COMMIT")
    expect(output).toEqual(['PARKED_SETTLED_WAKE_DIAGNOSTIC {"category":"non_query","family":"none","handling":"processing_error_committed","phase":"unclassified"}'])
    second.release("second")
    expect(fixture.releaseReceivers[1]).toBe(second)
    observer.close()
    expect(second.release).toBe(fixture.releases[1])
  })

  it("rejects foreign candidates and processing updates for another owner or Session", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const mismatches: Array<{ hint: unknown; values: unknown[]; rowCount?: number }> = [
      { hint: hintRow({ nominatedOwnerUserId: "foreign-owner" }), values: UPDATE_VALUES },
      { hint: hintRow(), values: [OUTBOX, "agent.turn.wakeup", "foreign-session", "processing_error", OWNER] },
      { hint: hintRow(), values: UPDATE_VALUES, rowCount: 0 },
    ]
    for (const mismatch of mismatches) {
      const fixture = createFixture(), output: string[] = []
      fixture.setHintRows([mismatch.hint])
      if (mismatch.rowCount !== undefined) fixture.setUpdateRows(mismatch.rowCount)
      const observer = observeParkedSettledWakeFailures(fixture.pool, OWNER, line => output.push(line))
      const client = await fixture.pool.connect()
      await observeHint(client)
      await client.query("BEGIN")
      await client.query(UPDATE_SQL, mismatch.values)
      await client.query("COMMIT")
      expect(output).toEqual([])
      observer.close()
    }
  })

  it("rejects ambiguous wake candidates and unrelated acknowledgement writes", async () => {
    const { observeParkedSettledWakeFailures } = await loadDiagnostic()
    const repeated = createFixture(), repeatedOutput: string[] = []
    const repeatedObserver = observeParkedSettledWakeFailures(repeated.pool, OWNER, line => repeatedOutput.push(line))
    const repeatedClient = await repeated.pool.connect()
    await observeHint(repeatedClient)
    await observeHint(repeatedClient)
    await repeatedClient.query("BEGIN")
    await repeatedClient.query(UPDATE_SQL, UPDATE_VALUES)
    await repeatedClient.query("COMMIT")
    expect(repeatedOutput).toHaveLength(1)
    repeatedObserver.close()

    const two = createFixture(), ambiguous: string[] = []
    two.setHintRows([hintRow(), hintRow({ id: "wake-b" })])
    const first = observeParkedSettledWakeFailures(two.pool, OWNER, line => ambiguous.push(line))
    const client = await two.pool.connect()
    await observeHint(client)
    await client.query("BEGIN")
    await client.query(UPDATE_SQL, UPDATE_VALUES)
    await client.query("COMMIT")
    expect(ambiguous).toEqual([])
    first.close()

    const conflicting = createFixture(), sameIdAmbiguous: string[] = []
    const changed = hintRow()
    const changedEvent = changed.payload as { eventId: string }
    changedEvent.eventId = "event-b"
    conflicting.setHintRows([hintRow(), changed])
    const conflictingObserver = observeParkedSettledWakeFailures(conflicting.pool, OWNER, line => sameIdAmbiguous.push(line))
    const conflictingClient = await conflicting.pool.connect()
    await observeHint(conflictingClient)
    await conflictingClient.query("BEGIN")
    await conflictingClient.query(UPDATE_SQL, UPDATE_VALUES)
    await conflictingClient.query("COMMIT")
    expect(sameIdAmbiguous).toEqual([])
    conflictingObserver.close()

    const other = createFixture(), unrelated: string[] = []
    const second = observeParkedSettledWakeFailures(other.pool, OWNER, line => unrelated.push(line))
    const otherClient = await other.pool.connect()
    await observeHint(otherClient)
    await otherClient.query("BEGIN")
    await otherClient.query(`UPDATE "agent_outbox" SET "attemptCount"="attemptCount"+1,"lastError"=$3 WHERE "id"=$1`,
      [OUTBOX, "agent.turn.wakeup", "processing_error"])
    await otherClient.query("COMMIT")
    expect(unrelated).toEqual([])
    second.close()
  })
})

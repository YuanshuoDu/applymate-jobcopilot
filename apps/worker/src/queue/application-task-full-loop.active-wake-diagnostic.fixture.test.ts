import { describe, expect, it, vi } from "vitest"

type QueryResult = { rows: unknown[]; rowCount: number; command?: string }
type Client = { query: (...args: unknown[]) => Promise<QueryResult>; release: (...args: unknown[]) => unknown }
type Pool = { connect: (...args: unknown[]) => Promise<Client> }
type Diagnostic = { observeActiveReviewedWakeFailures(pool: Pool, ownerId: string, turnId: string,
  report: (line: string) => void): { snapshot(): Readonly<{ stage: string; preCommitStage: string; scans: number; scansCapped: boolean }>;
  reportSnapshot(): void; close(): void } }

const OWNER = "full-loop-user-a", SESSION = "session-a", TURN = "turn-a", OUTBOX = "wake-a"
const HINT_SQL = `SELECT "id","aggregateId","payload","createdAt"::text AS "createdAt" FROM "agent_outbox"
  WHERE "topic"=$1 AND "publishedAt" IS NULL AND ($2::timestamp IS NULL OR ("createdAt","id")>($2::timestamp,$3::text))
    AND ("createdAt","id")<=($4::timestamp,$5::text) ORDER BY "createdAt","id" LIMIT $6 FOR UPDATE SKIP LOCKED`
const BOUNDS_SQL = `SELECT "id","createdAt"::text AS "createdAt" FROM "agent_outbox" WHERE "topic"=$1 AND "publishedAt" IS NULL
  ORDER BY "createdAt" DESC,"id" DESC LIMIT 1`
const CLAIM_SQL = `SELECT "id", "aggregateId", "payload", "publishedAt" FROM "agent_outbox" WHERE "id" = $1 AND "topic" = $2 FOR UPDATE`
const TARGET_SESSION_LOCK_SQL = 'SELECT "userId", "status" FROM "agent_sessions" WHERE "id" = $1 FOR UPDATE NOWAIT'
const TARGET_TURN_LOCK_SQL = `SELECT turn."userId", turn."status", turn."revision", turn."source", turn."executionMode",
  turn."input", turn."rootTaskId", turn."leaseOwnerId", turn."leaseVersion", TRUE AS "hasLiveLease"
  FROM "agent_turns" AS turn WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 FOR UPDATE`
const DOWNSTREAM_SQL = 'SELECT "id" FROM "agent_events" WHERE "turnId"=$1'
const FAILURE_SQL = `UPDATE "agent_outbox" SET "attemptCount"="attemptCount"+1,"lastError"=$3
  WHERE "id"=$1 AND "topic"=$2 AND "publishedAt" IS NULL`
const failure = (code: string) => Object.assign(new Error("private driver text"), { code })

function hintRow(turnId = TURN, id = OUTBOX) {
  const waitId = `application-fill:application-a:${turnId}`
  return { id, aggregateId: SESSION, createdAt: "2029-12-31T23:59:59.000Z", payload: {
    actor: "user", causationId: "cause-a", correlationId: turnId, eventId: "event-a",
    idempotencyKey: "agent-wait-command:approval-a:wakeup", itemId: `agent-wait:approval:${waitId}`,
    payload: { answerAvailable: false, itemId: `agent-wait:approval:${waitId}`, nextTurnRevision: 4, status: "approved",
      toolCallId: "application-submit:application-a", turnId, waitId, waitKind: "approval" },
    sequence: "7", sessionId: SESSION, taskId: null, turnId, type: "turn.wakeup",
  } }
}

function fixture(rows: unknown[] = [hintRow()]) {
  const calls: string[] = [], failures = new Map<string, Error>(), client = {} as Client
  const originalQuery = vi.fn(async (sql: string) => {
    calls.push(sql)
    if (failures.has(sql)) throw failures.get(sql)
    if (sql === HINT_SQL) return { rows, rowCount: rows.length }
    if (sql === BOUNDS_SQL) return { rows: rows.length ? [{ id: OUTBOX, createdAt: "2029-12-31T23:59:59.000Z" }] : [], rowCount: rows.length ? 1 : 0 }
    if (sql === CLAIM_SQL) return { rows: [{ id: OUTBOX, aggregateId: SESSION, payload: hintRow().payload, publishedAt: null }], rowCount: 1 }
    if (sql === TARGET_SESSION_LOCK_SQL) return { rows: [{ userId: OWNER, status: "running" }], rowCount: 1 }
    if (sql === TARGET_TURN_LOCK_SQL) return { rows: [{ userId: OWNER, rootTaskId: "root-a", status: "waiting_for_approval" }], rowCount: 1 }
    if (sql === FAILURE_SQL) return { rows: [], rowCount: 1 }
    return { rows: [], rowCount: 0, command: sql }
  })
  client.query = originalQuery as Client["query"]
  const originalRelease = vi.fn()
  client.release = originalRelease
  const pool = { connect: vi.fn(async () => client) } as Pool
  const originalConnect = pool.connect
  return { pool, client, calls, failures, originalConnect, originalQuery, originalRelease }
}

const loadDiagnostic = () => vi.importActual<Diagnostic>("./application-task-full-loop.active-wake-diagnostic.fixture.mjs")

describe("active reviewed wake diagnostic observer", () => {
  it("reports a fixed first lock stage only after the exact generic processing-error write", async () => {
    const { observeActiveReviewedWakeFailures } = await loadDiagnostic()
    const f = fixture(), output: string[] = []
    const observer = observeActiveReviewedWakeFailures(f.pool, OWNER, TURN, line => output.push(line))
    const client = await f.pool.connect()
    await client.query("BEGIN")
    await client.query(HINT_SQL, ["agent.turn.wakeup", null, null, "2030-01-01", "wake-z", 10])
    await client.query("COMMIT")
    await client.query("BEGIN")
    await client.query(CLAIM_SQL, [OUTBOX, "agent.turn.wakeup"])
    f.failures.set(TARGET_SESSION_LOCK_SQL, failure("55P03"))
    f.failures.set(DOWNSTREAM_SQL, failure("25P02"))
    await expect(client.query(TARGET_SESSION_LOCK_SQL, [SESSION])).rejects.toMatchObject({ code: "55P03" })
    await expect(client.query(DOWNSTREAM_SQL, [TURN])).rejects.toMatchObject({ code: "25P02" })
    await client.query("ROLLBACK")
    expect(output).toEqual([])
    expect(observer.snapshot().stage).toBe("query_failed")
    await client.query(FAILURE_SQL, [OUTBOX, "agent.turn.wakeup", "processing_error"])
    expect(output).toEqual(['PARKED_SETTLED_WAKE_DIAGNOSTIC {"category":"lock_unavailable","family":"session","handling":"processing_error_committed","phase":"current_scope"}'])
    const serialized = output.join(" ")
    for (const value of [OWNER, SESSION, TURN, OUTBOX, "event-a", "private driver text"]) expect(serialized).not.toContain(value)
    observer.close()
    expect(f.pool.connect).toBe(f.originalConnect)
    expect(client.query).toBe(f.originalQuery)
    expect(client.release).toBe(f.originalRelease)
  })

  it("ignores rows and failure writes outside the exact synthetic Turn", async () => {
    const { observeActiveReviewedWakeFailures } = await loadDiagnostic()
    const f = fixture([hintRow("turn-other")]), output: string[] = []
    const observer = observeActiveReviewedWakeFailures(f.pool, OWNER, TURN, line => output.push(line))
    const client = await f.pool.connect()
    await client.query("BEGIN")
    await client.query(HINT_SQL, ["agent.turn.wakeup", null, null, "2030-01-01", "wake-z", 10])
    await client.query("COMMIT")
    await client.query(FAILURE_SQL, [OUTBOX, "agent.turn.wakeup", "processing_error"])
    await client.query(FAILURE_SQL, ["wake-other", "agent.turn.wakeup", "processing_error"])
    expect(output).toEqual([])
    observer.close()
  })

  it("reports only a bounded stage after the exact target row is selected and locked", async () => {
    const { observeActiveReviewedWakeFailures } = await loadDiagnostic()
    const f = fixture(), output: string[] = []
    const observer = observeActiveReviewedWakeFailures(f.pool, OWNER, TURN, line => output.push(line))
    const client = await f.pool.connect()
    await client.query("BEGIN")
    await client.query(HINT_SQL, ["agent.turn.wakeup", null, null, "2030-01-01", "wake-z", 10])
    await client.query("COMMIT")
    await client.query("BEGIN")
    await client.query(CLAIM_SQL, [OUTBOX, "agent.turn.wakeup"])
    await client.query(TARGET_SESSION_LOCK_SQL, [SESSION])
    await client.query(TARGET_TURN_LOCK_SQL, [TURN, SESSION, OWNER])

    expect(observer.snapshot()).toEqual({ stage: "turn_locked", preCommitStage: "none", scans: 1, scansCapped: false })
    observer.reportSnapshot()
    expect(output).toEqual(['ACTIVE_REVIEWED_WAKE_OBSERVATION {"stage":"turn_locked","preCommitStage":"none","scans":1,"scansCapped":false}'])
    for (const value of [OWNER, SESSION, TURN, OUTBOX, "root-a", "event-a", "agent.turn.wakeup"]) expect(output.join(" ")).not.toContain(value)
    observer.close()
    expect(f.pool.connect).toBe(f.originalConnect)
    expect(client.query).toBe(f.originalQuery)
    expect(client.release).toBe(f.originalRelease)
  })

  it("distinguishes no matching target row without exposing payload or identifiers", async () => {
    const { observeActiveReviewedWakeFailures } = await loadDiagnostic()
    const f = fixture([]), output: string[] = []
    const observer = observeActiveReviewedWakeFailures(f.pool, OWNER, TURN, line => output.push(line))
    const client = await f.pool.connect()
    await client.query("BEGIN")
    await client.query(HINT_SQL, ["agent.turn.wakeup", null, null, "2030-01-01", "wake-z", 10])
    await client.query("COMMIT")

    expect(observer.snapshot()).toEqual({ stage: "scan_empty", preCommitStage: "none", scans: 1, scansCapped: false })
    observer.close()
  })

  it("caps the reported scan count without changing the observation stage", async () => {
    const { observeActiveReviewedWakeFailures } = await loadDiagnostic()
    const f = fixture([]), output: string[] = []
    const observer = observeActiveReviewedWakeFailures(f.pool, OWNER, TURN, line => output.push(line))
    const client = await f.pool.connect()
    await client.query("BEGIN")
    for (let index = 0; index < 19; index += 1) {
      await client.query(HINT_SQL, ["agent.turn.wakeup", null, null, "2030-01-01", "wake-z", 10])
    }
    await client.query("COMMIT")

    expect(observer.snapshot()).toEqual({ stage: "scan_empty", preCommitStage: "none", scans: 16, scansCapped: true })
    observer.close()
  })

  it("distinguishes an empty generic wake bound before paging", async () => {
    const { observeActiveReviewedWakeFailures } = await loadDiagnostic()
    const f = fixture([]), output: string[] = []
    const observer = observeActiveReviewedWakeFailures(f.pool, OWNER, TURN, line => output.push(line))
    const client = await f.pool.connect()
    await client.query("BEGIN")
    await client.query(BOUNDS_SQL, ["agent.turn.wakeup"])
    await client.query("COMMIT")

    expect(observer.snapshot()).toEqual({ stage: "bounds_empty", preCommitStage: "none", scans: 0, scansCapped: false })
    expect(output).toEqual([])
    observer.close()
  })

  it("retains the last exact target stage before an unacknowledged commit", async () => {
    const { observeActiveReviewedWakeFailures } = await loadDiagnostic()
    const f = fixture(), output: string[] = []
    const observer = observeActiveReviewedWakeFailures(f.pool, OWNER, TURN, line => output.push(line))
    const client = await f.pool.connect()
    await client.query("BEGIN")
    await client.query(HINT_SQL, ["agent.turn.wakeup", null, null, "2030-01-01", "wake-z", 10])
    await client.query("COMMIT")
    await client.query("BEGIN")
    await client.query(CLAIM_SQL, [OUTBOX, "agent.turn.wakeup"])
    await client.query(TARGET_SESSION_LOCK_SQL, [SESSION])
    await client.query(TARGET_TURN_LOCK_SQL, [TURN, SESSION, OWNER])
    await client.query("COMMIT")

    expect(observer.snapshot()).toEqual({ stage: "committed_without_ack", preCommitStage: "turn_locked", scans: 1, scansCapped: false })
    observer.reportSnapshot()
    expect(output).toEqual(['ACTIVE_REVIEWED_WAKE_OBSERVATION {"stage":"committed_without_ack","preCommitStage":"turn_locked","scans":1,"scansCapped":false}'])
    for (const value of [OWNER, SESSION, TURN, OUTBOX, "root-a", "event-a"]) expect(output.join(" ")).not.toContain(value)
    observer.close()
  })
})

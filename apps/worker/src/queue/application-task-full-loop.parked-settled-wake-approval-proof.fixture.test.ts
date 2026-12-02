import { describe, expect, it, vi } from "vitest"

type Capture = {
  capture(sql: string, values: unknown[], result: { rows: unknown[] }): void
  failed(sql: string): void
  summarize(now: Date): Promise<unknown>
}
type Module = { createWakeApprovalProofCapture(ownerId: string, hint: unknown, validators: unknown): Capture }

const OWNER = "full-loop-user-a"
const SESSION = "session-a"
const OUTBOX = "wake-a"
const TURN = "turn-a"
const ROOT = "root-a"
const APP = "application-a"
const JOB = "job-a"
const WAIT = "application-fill:" + APP + ":" + TURN
const ITEM = "agent-wait:approval:" + WAIT
const TOOL = "application-submit:" + APP
const HASH = "a".repeat(64)
const envelope = { type: "turn.wakeup", eventId: "wake-event-a", sessionId: SESSION, turnId: TURN, itemId: ITEM,
  payload: { waitKind: "approval", waitId: WAIT, toolCallId: TOOL, status: "approved", nextTurnRevision: 7, itemId: ITEM } }
const parseWakeup = (value: unknown) => {
  if (!value || typeof value !== "object") return null
  const row = value as typeof envelope
  return row.type === "turn.wakeup" ? { ...row.payload, eventId: row.eventId, sessionId: row.sessionId, turnId: row.turnId } : null
}

const queries: Array<readonly [string, unknown[], unknown[]]> = [
  ['SELECT "id","userId","status" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 FOR UPDATE', [SESSION, OWNER], [{ id: SESSION, userId: OWNER }]],
  ['SELECT turn."id",turn."source",turn."executionMode",turn."input",turn."status",turn."revision" FROM "agent_turns" AS turn WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 FOR UPDATE',
    [TURN, SESSION, OWNER], [{ id: TURN, sessionId: SESSION, userId: OWNER, rootTaskId: ROOT }]],
  ['SELECT root."id",root."status" FROM "sub_agent_tasks" AS root WHERE root."id"=$1 AND root."sessionId"=$2 AND root."turnId"=$3 AND turn."userId"=$4 FOR UPDATE OF root', [ROOT, SESSION, TURN, OWNER],
    [{ id: ROOT, sessionId: SESSION, turnId: TURN }]],
  ['SELECT filler."id",filler."attemptCount" FROM "sub_agent_tasks" AS filler WHERE filler."sessionId"=$1 AND filler."turnId"=$2 AND turn."userId"=$4 LIMIT 2 FOR UPDATE OF filler', [SESSION, TURN, ROOT, OWNER],
    [{ id: "filler-private", sessionId: SESSION, turnId: TURN, rootTaskId: ROOT }]],
  ['SELECT "id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId" FROM "application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "fillTurnId"=$4 AND "fillTurnSessionId"=$3 AND "fillTurnUserId"=$2 FOR UPDATE',
    [APP, OWNER, SESSION, TURN], [{ id: APP, userId: OWNER, jobId: JOB, sessionId: SESSION, fillTurnId: TURN,
      fillTurnSessionId: SESSION, fillTurnUserId: OWNER }]],
  ['SELECT "id","userId","url","status","workflowState","appliedAt" FROM "Job" WHERE "id"=$1 AND "userId"=$2 FOR UPDATE', [JOB, OWNER], [{ id: JOB, userId: OWNER }]],
  ['SELECT "id","sessionId","turnId","taskId","stepId","type","status","revision","content" FROM "agent_items" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 FOR UPDATE',
    [ITEM, SESSION, TURN], [{ id: ITEM, sessionId: SESSION, turnId: TURN, taskId: null, stepId: null, type: "approval_request",
      status: "completed", revision: 1, content: { private: "must never appear in the report" } }]],
  ['SELECT "id","userId","sessionId","turnId","taskId","jobId","type","status","title","body","impact","payload","resourceHash" FROM "agent_approvals" WHERE "id"=$1 FOR UPDATE',
    [WAIT], [{ id: WAIT, userId: OWNER, sessionId: SESSION, turnId: TURN, taskId: APP, jobId: JOB,
      type: "submit_application", status: "approved", scopeHash: HASH, resourceHash: HASH }]],
  ['SELECT "id","sessionId","turnId","itemId","taskId","sequence"::text AS "sequence","type","actor" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 LIMIT 5 FOR SHARE',
    [SESSION, TURN, WAIT], ["approval.requested", "approval.resolved", "turn.wakeup"].map((type, i) => ({ id: "event-" + i, type }))],
  ['SELECT "id","userId","jobId","receiptId","constraintHash","artifactHash","state" FROM "submission_attempt" WHERE "receiptId"=$1 LIMIT 2 FOR SHARE',
    [WAIT], []],
]

function makeCapture() {
  const exactApprovedFillWait = vi.fn(() => true)
  const scopeMatches = vi.fn(async () => true)
  return { exactApprovedFillWait, scopeMatches, validators: { parseWakeup, exactApprovedFillWait, scopeMatches } }
}

const load = () => vi.importActual<Module>("./application-task-full-loop.parked-settled-wake-approval-proof.fixture.mjs")
const nominee = { id: OUTBOX, sessionId: SESSION, envelope }

describe("parked settled approval proof snapshot", () => {
  it("uses only exact owner-scoped returned rows for the canonical pure wait and scope proofs", async () => {
    const { createWakeApprovalProofCapture } = await load()
    const fixture = makeCapture()
    const snapshot = createWakeApprovalProofCapture(OWNER, nominee, fixture.validators)
    for (const [sql, values, rows] of queries) snapshot.capture(sql, [...values], { rows: [...rows] })
    const proof = await snapshot.summarize(new Date("2026-12-02T00:00:00.000Z")) as Record<string, unknown>
    expect(proof).toEqual({ capture: "complete", headers: "match", approval: "approved", item: "exact",
      events: "none", eventCount: 0, attempt: "none", wait: "match", scope: "match" })
    expect(fixture.exactApprovedFillWait).toHaveBeenCalledOnce()
    expect(fixture.scopeMatches).toHaveBeenCalledOnce()
    expect(JSON.stringify(proof)).not.toContain("must never appear")
    expect(JSON.stringify(proof)).not.toContain(HASH)
    const legacyShape = createWakeApprovalProofCapture(OWNER, { aggregateId: SESSION, payload: envelope }, fixture.validators)
    expect(await legacyShape.summarize(new Date())).toMatchObject({ capture: "incomplete", headers: "incomplete" })
  })

  it("marks missing, repeated, misbound and oversized observations incomplete or ambiguous", async () => {
    const { createWakeApprovalProofCapture } = await load()
    const missingFixture = makeCapture()
    const missing = createWakeApprovalProofCapture(OWNER, nominee, missingFixture.validators)
    missing.capture(queries[0][0], ["foreign-session", OWNER], { rows: [...queries[0][2]] })
    expect(await missing.summarize(new Date())).toMatchObject({ capture: "incomplete", headers: "incomplete", wait: "incomplete", scope: "incomplete" })
    expect(missingFixture.exactApprovedFillWait).not.toHaveBeenCalled()

    const duplicateFixture = makeCapture()
    const duplicate = createWakeApprovalProofCapture(OWNER, nominee, duplicateFixture.validators)
    duplicate.capture(queries[7][0], [...queries[7][1]], { rows: [...queries[7][2]] })
    duplicate.capture(queries[7][0], [...queries[7][1]], { rows: [...queries[7][2]] })
    expect(await duplicate.summarize(new Date())).toMatchObject({ capture: "incomplete", approval: "ambiguous", wait: "incomplete" })

    const oversizedFixture = makeCapture()
    const oversized = createWakeApprovalProofCapture(OWNER, nominee, oversizedFixture.validators)
    oversized.capture(queries[8][0], [...queries[8][1]], { rows: Array.from({ length: 6 }, (_, index) => ({ id: "e-" + index })) })
    expect(await oversized.summarize(new Date())).toMatchObject({ capture: "incomplete", events: "ambiguous" })
  })

  it("classifies a resumed event and exact consumed reservation without returning identity", async () => {
    const { createWakeApprovalProofCapture } = await load()
    const fixture = makeCapture()
    fixture.exactApprovedFillWait.mockReturnValue(false)
    const snapshot = createWakeApprovalProofCapture(OWNER, nominee, fixture.validators)
    for (const [sql, values, rows] of queries) {
      let captured = [...rows]
      if (sql === queries[7][0]) captured = [{ ...(rows[0] as Record<string, unknown>), status: "consumed" }]
      if (sql === queries[9][0]) captured = [...rows, { id: "private-attempt", userId: OWNER, jobId: JOB,
        receiptId: WAIT, constraintHash: HASH, artifactHash: HASH, state: "submitted" }]
      if (sql === queries[8][0]) captured = [...rows, { id: "private-event", type: "turn.resumed" }]
      snapshot.capture(sql, [...values], { rows: captured })
    }
    const proof = await snapshot.summarize(new Date())
    expect(proof).toMatchObject({ approval: "consumed", events: "turn_resumed", eventCount: 1, attempt: "exact", wait: "mismatch" })
    expect(JSON.stringify(proof)).not.toContain("private-attempt")
    expect(JSON.stringify(proof)).not.toContain(WAIT)
  })
})

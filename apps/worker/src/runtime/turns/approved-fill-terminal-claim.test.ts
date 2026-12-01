import { beforeEach, describe, expect, it, vi } from "vitest"
import { buildAgentSourceMaterialFenceKey } from "@jobcopilot/shared"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"
import { claimApprovedFillTerminalLease, getApprovedFillTerminalClaim } from "./approved-fill-terminal-claim.js"
import type { LeasePool, TurnJobPayload, TurnLease } from "./lease.js"

const { readProof } = vi.hoisted(() => ({ readProof: vi.fn() }))
vi.mock("../canonical-approved-application-submit-resume-proof.js", () => ({ readCanonicalApprovedApplicationSubmitResumeProof: readProof }))

const now = new Date("2026-11-22T10:00:00Z")
const leaseMs = 60_000
const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "wakeup:event-wake" }
const proof: CanonicalApprovedApplicationSubmitResumeProof = {
  userId: "user-1", sessionId: payload.sessionId, turnId: payload.turnId, rootTaskId: "root-1",
  turnOwnerId: payload.ownerId, turnLeaseVersion: 4, turnRevision: 7, applicationTaskId: "app-1", jobId: "job-1",
  fillerTaskId: "filler-1", fillerAttemptCount: 1, graphRevision: 2, graphFingerprint: "a".repeat(64),
  approvalId: "application-fill:app-1:turn-1", waitItemId: "agent-wait:approval:application-fill:app-1:turn-1",
  approvalRevision: 3, resourceHash: "b".repeat(64), materialHash: "c".repeat(64), answersHash: "d".repeat(64),
  approvalScopeHash: "e".repeat(64), state: "form_filled", workerTaskId: null, outboxId: null,
}
const wait = { waitKind: "approval", waitId: proof.approvalId, itemId: proof.waitItemId,
  turnId: payload.turnId, toolCallId: "application-submit:app-1", status: "approved" }
const approved = { ...wait, nextTurnRevision: 5, answerAvailable: false }
const route = { sessionId: payload.sessionId, turnId: payload.turnId, itemId: proof.waitItemId }
const resolved = { ...route, id: "event-resolved", taskId: proof.applicationTaskId, sequence: "10", type: "approval.resolved",
  actor: "user", correlationId: proof.approvalId, causationId: proof.waitItemId, idempotencyKey: "agent-wait-command:command-1", payload: approved }
const wake = { ...route, id: "event-wake", taskId: null, sequence: "11", type: "turn.wakeup", actor: "user",
  correlationId: payload.turnId, causationId: resolved.id, idempotencyKey: `${resolved.idempotencyKey}:wakeup`, payload: approved }
const resumed = { ...route, id: "event-resumed", taskId: null, sequence: "12", type: "turn.resumed", actor: "system",
  correlationId: payload.turnId, causationId: wake.id, idempotencyKey: `agent-wakeup:${wake.id}:resumed`, payload: { ...wait, resumedFromEventId: wake.id } }

type Row = Record<string, unknown>
const dispatch = { topic: "agent.turn.dispatch", aggregateId: payload.sessionId, idempotencyKey: `turn-dispatch:${payload.turnId}`,
  payload, publishedAt: null, attemptCount: 6 }

function fixture(options: {
  scopeDenied?: "owner" | "session" | "turn" | "root" | "dispatch"
  request?: TurnJobPayload
  events?: readonly Row[]
  dispatch?: Row
  verificationXid?: string
  commitError?: Error
} = {}) {
  const request = options.request ?? payload
  const query = vi.fn(async (sql: string, _args?: readonly unknown[]) => {
    if (sql === "COMMIT" && options.commitError) throw options.commitError
    if (["BEGIN", "COMMIT", "ROLLBACK", "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"].includes(sql)
      || sql.includes("set_config")) return { rows: [] }
    if (sql.includes("AS lock_acquired")) return { rows: [{ transaction_id: "77" }] }
    if (sql.includes("AS transaction_id")) return { rows: [{ transaction_id: options.verificationXid ?? "77" }] }
    if (sql.includes('SELECT session."userId", turn."rootTaskId"')) return {
      rows: options.scopeDenied === "owner" ? [] : [{ userId: proof.userId, rootTaskId: proof.rootTaskId }],
    }
    if (sql.includes('SELECT "id" FROM "agent_sessions"')) return { rows: options.scopeDenied === "session" ? [] : [{ id: request.sessionId }] }
    if (sql.includes('UPDATE "agent_turns"')) return { rows: options.scopeDenied === "turn" ? [] : [{
      id: request.turnId, sessionId: request.sessionId, userId: proof.userId, rootTaskId: proof.rootTaskId,
      leaseOwnerId: request.ownerId, leaseVersion: proof.turnLeaseVersion, leaseStartedAt: now,
      leaseExpiresAt: new Date(now.getTime() + leaseMs), revision: proof.turnRevision,
    }] }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: options.scopeDenied === "root" ? [] : [{ id: proof.rootTaskId }] }
    if (sql.includes('FROM "agent_events"')) return { rows: options.events ?? [resolved, wake, resumed] }
    if (sql.includes('FROM "agent_outbox" AS dispatch')) return { rows: options.scopeDenied === "dispatch" ? [] : [options.dispatch ?? dispatch] }
    throw new Error("Unexpected approved Fill claim SQL")
  })
  const client = { query, release: vi.fn() }
  const connect = vi.fn(async () => client)
  const input = { pool: { connect } as unknown as LeasePool, payload: request, now, leaseMs, dispatchGeneration: 6 }
  return { client, connect, input, query }
}

function expectRollback(test: ReturnType<typeof fixture>): void {
  expect(test.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
  expect(test.client.release).toHaveBeenCalledOnce()
}

describe("approved Fill terminal claim", () => {
  beforeEach(() => readProof.mockReset().mockResolvedValue(proof))

  it.each([{ label: "unacknowledged", row: dispatch }, { label: "acknowledged", row: { ...dispatch, publishedAt: now, attemptCount: 7 } }])
    ("claims the exact $label durable generation and rechecks proof on the locked client", async ({ row }) => {
      const test = fixture({ dispatch: row })
      readProof.mockImplementationOnce(async (client, identity) => {
        expect(client).toBe(test.client)
        expect(identity).toMatchObject({ rootTaskId: proof.rootTaskId, now, lease: { ...payload, userId: proof.userId, leaseVersion: 4 } })
        const [begin, isolation, lookup, tenant, source, xid, session, turn, root] = test.query.mock.calls
        expect(begin).toEqual(["BEGIN"])
        expect(isolation).toEqual(["SET TRANSACTION ISOLATION LEVEL READ COMMITTED"])
        expect(lookup).toEqual([expect.stringContaining('turn."userId"=session."userId"'), [payload.sessionId, payload.turnId]])
        expect(lookup?.[0]).not.toMatch(/FOR (UPDATE|SHARE)/)
        expect(tenant).toEqual(["SELECT set_config($1, $2, true)", ["app.user_id", proof.userId]])
        expect(source).toEqual([expect.stringContaining("pg_advisory_xact_lock"), [buildAgentSourceMaterialFenceKey(proof.userId)]])
        expect(xid).toEqual(["SELECT pg_current_xact_id()::text AS transaction_id"])
        expect(session).toEqual([expect.stringContaining(`"status"='waiting_for_user' FOR UPDATE`), [payload.sessionId, proof.userId]])
        expect(turn).toEqual([expect.stringContaining('UPDATE "agent_turns"'), [payload.turnId, payload.sessionId, proof.userId,
          payload.ownerId, now, leaseMs, proof.rootTaskId, `agent-task-graph-stop:${payload.sessionId}:${payload.turnId}`]])
        expect(root).toEqual([expect.stringContaining("FOR UPDATE"), [proof.rootTaskId, payload.sessionId, payload.turnId]])
        expect(getApprovedFillTerminalClaim(identity.lease)).toBeUndefined()
        return proof
      })

      const lease = await claimApprovedFillTerminalLease(test.input)
      expect(lease).toMatchObject({ ...payload, userId: proof.userId, leaseVersion: 4 })
      expect(getApprovedFillTerminalClaim(lease!)).toEqual(proof)
      expect(test.query.mock.calls.at(-1)).toEqual(["COMMIT"])
      expect(test.client.release).toHaveBeenCalledOnce()
      expect(Object.isFrozen(lease)).toBe(true)
      expect(getApprovedFillTerminalClaim({ ...lease! })).toBeUndefined()
      expect(getApprovedFillTerminalClaim(JSON.parse(JSON.stringify(lease)) as TurnLease)).toBeUndefined()
    })

  it("keeps exact wake lineage when the server re-arms delivery with a new owner", async () => {
    const request = { ...payload, ownerId: "recovery-worker" }
    const test = fixture({ request, dispatch: { ...dispatch, payload: request, attemptCount: 8 },
      events: [resolved, { ...wake, payload: { ...approved, answerAvailable: "[REDACTED]" } }, resumed] })
    readProof.mockResolvedValueOnce({ ...proof, turnOwnerId: request.ownerId })
    const lease = await claimApprovedFillTerminalLease({ ...test.input, dispatchGeneration: 8 })
    expect(lease?.ownerId).toBe(request.ownerId)
    expect(getApprovedFillTerminalClaim(lease!)?.approvalId).toBe(proof.approvalId)
  })

  it("rechecks pause, stop, and the absence of an active Turn or Root lease after tenant discovery", async () => {
    const test = fixture({ scopeDenied: "root" })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    const turnSql = test.query.mock.calls.find(([sql]) => sql.includes('UPDATE "agent_turns"'))?.[0]
    expect(turnSql).toContain(`pause_request."type"='session.pause_requested'`)
    expect(turnSql).toContain(`resumed."type"='session.resume_requested'`)
    expect(turnSql).toContain('resumed."sequence" > pause_request."sequence"')
    expect(turnSql).toContain(`stopped."type"='turn.interrupted'`)
    expect(turnSql).toContain(`FROM "agent_outbox" WHERE "idempotencyKey"=$8`)
    expect(turnSql).toContain('turn."leaseExpiresAt" <= clock_timestamp()')
    const rootSql = test.query.mock.calls.find(([sql]) => sql.includes('FROM "sub_agent_tasks"'))?.[0]
    expect(rootSql).toContain('"interruptRequestedAt" IS NULL')
    expect(rootSql).toContain(`"status"='running' AND "leaseOwner" IS NOT NULL AND "leaseExpiresAt" <= clock_timestamp()`)
    expect(rootSql).not.toContain('"leaseOwner"=')
    expect(readProof).not.toHaveBeenCalled()
    expectRollback(test)
  })

  it.each(["owner", "session", "turn"] as const)("rolls back if exact %s scope is no longer claimable", async scopeDenied => {
    const test = fixture({ scopeDenied })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(readProof).not.toHaveBeenCalled()
    expectRollback(test)
  })

  it("leaves malformed jobs and missing generations outside the transaction", async () => {
    const test = fixture()
    const injected = { ...payload, userId: proof.userId, terminalOnly: true }
    await expect(claimApprovedFillTerminalLease({ ...test.input, payload: injected })).resolves.toBeNull()
    await expect(claimApprovedFillTerminalLease({ ...test.input, dispatchGeneration: undefined })).resolves.toBeNull()
    await expect(claimApprovedFillTerminalLease({ ...test.input, dispatchGeneration: -1 })).resolves.toBeNull()
    expect(test.connect).not.toHaveBeenCalled()
  })

  it("rolls back before any owner row lock if the source fence verification fails", async () => {
    const test = fixture({ verificationXid: "78" })
    await expect(claimApprovedFillTerminalLease(test.input)).rejects.toThrow("source material fence transaction verification failed")
    expect(test.query.mock.calls.every(([sql]) => !/FOR UPDATE|UPDATE "agent_turns"/.test(sql))).toBe(true)
    expect(readProof).not.toHaveBeenCalled()
    expectRollback(test)
  })

  it.each([
    { label: "missing approval or current material", value: null },
    { label: "foreign owner", value: { ...proof, userId: "another-user" } },
    { label: "different Root", value: { ...proof, rootTaskId: "another-root" } },
    { label: "stale lease generation", value: { ...proof, turnLeaseVersion: 3 } },
    { label: "stale Turn revision", value: { ...proof, turnRevision: 6 } },
    { label: "a durable submit intent while the Session still waits", value: { ...proof, state: "submission_authorized", workerTaskId: "worker-task", outboxId: "submit-outbox" } },
  ])("rolls back the tentative lease for $label", async ({ value }) => {
    const test = fixture()
    readProof.mockResolvedValueOnce(value)
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(true)
    expect(getApprovedFillTerminalClaim(readProof.mock.calls[0]![1].lease)).toBeUndefined()
    expectRollback(test)
  })

  it.each([
    { label: "duplicate wake", events: [resolved, wake, wake, resumed] },
    { label: "missing resume", events: [resolved, wake] },
    { label: "foreign Wait", events: [resolved, { ...wake, itemId: "another-wait" }, resumed] },
    { label: "unrelated resolver", events: [resolved, { ...wake, causationId: "another-event" }, resumed] },
    { label: "stale wake revision", events: [resolved, { ...wake, payload: { ...approved, nextTurnRevision: 4 } }, resumed] },
    { label: "user answer bit", events: [resolved, { ...wake, payload: { ...approved, answerAvailable: true } }, resumed] },
    { label: "extra redacted fields", events: [resolved, { ...wake, payload: { ...approved, answerAvailable: "[REDACTED]", unexpected: true } }, resumed] },
    { label: "noncanonical resolver payload", events: [{ ...resolved, payload: { ...approved, answerAvailable: "[REDACTED]" } }, wake, resumed] },
    { label: "reversed resume sequence", events: [resolved, wake, { ...resumed, sequence: "9" }] },
  ])("rolls back with $label", async ({ events }) => {
    const test = fixture({ events })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expectRollback(test)
  })

  it.each([
    { ...dispatch, attemptCount: 8 },
    { ...dispatch, publishedAt: now, attemptCount: 6 },
    { ...dispatch, payload: { ...payload, ownerId: "stale-owner" } },
  ])("rolls back when dispatch identity or delivery generation drifts", async row => {
    const test = fixture({ dispatch: row })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expectRollback(test)
  })

  it("rechecks the new lease and exact approval deadlines before committing the claim", async () => {
    const test = fixture({ scopeDenied: "dispatch" })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    const [sql, args] = test.query.mock.calls.find(([statement]) => statement.includes('FROM "agent_outbox" AS dispatch'))!
    expect(sql).toContain('turn."leaseExpiresAt" > clock_timestamp()')
    expect(sql).toContain('approval."expiresAt" > clock_timestamp()')
    expect(args?.slice(7)).toEqual([proof.approvalId, proof.applicationTaskId, proof.approvalRevision, proof.approvalScopeHash])
    expectRollback(test)
  })

  it("registers no capability on a commit error and propagates the DB failure", async () => {
    const commitError = new Error("offline commit failed")
    const test = fixture({ commitError })
    await expect(claimApprovedFillTerminalLease(test.input)).rejects.toBe(commitError)
    const lease = readProof.mock.calls[0]![1].lease as TurnLease
    expect(getApprovedFillTerminalClaim(lease)).toBeUndefined()
    expectRollback(test)
  })
})

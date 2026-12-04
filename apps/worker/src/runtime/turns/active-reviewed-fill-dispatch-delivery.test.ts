import type { PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { classifyActiveReviewedFillDispatch, hasActiveReviewedFillOrigin, type ActiveDeliveryRow, type ActiveDeliveryTurn } from "./active-reviewed-fill-dispatch-delivery.js"

const readers = vi.hoisted(() => ({ reclaim: vi.fn(), link: vi.fn() }))
vi.mock("./active-reviewed-fill-reclaim-receipt.js", () => ({ readActiveReviewedFillReclaimReceipt: readers.reclaim }))
vi.mock("./active-reviewed-fill-dispatch-link.js", () => ({
  readActiveReviewedFillDispatchLinkForClaim: readers.link,
  activeReviewedFillRecoveryOwner: (id: string) => `active-reviewed-fill-recovery:${id}`,
  isActiveReviewedFillRecoveryOwner: (id: string) => id.startsWith("active-reviewed-fill-recovery:"),
}))

const basis = { outboxId: "reclaim", idempotencyKey: "active-reviewed-fill-reclaim:v1:turn:1:execution", receipt: { userId: "user", sessionId: "session", turnId: "turn", priorDispatchAttemptCount: 6 } }
const payload = { turnId: "turn", sessionId: "session", ownerId: "active-reviewed-fill-recovery:reclaim" }
const turn: ActiveDeliveryTurn = { id: "turn", sessionId: "session", userId: "user", rootTaskId: "root", status: "queued",
  source: "user", executionMode: "canonical_task_graph", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null,
  leaseVersion: 3, revision: 5, completedAt: null, error: null }
const row: ActiveDeliveryRow = { id: "dispatch", aggregateId: "session", idempotencyKey: "turn-dispatch:turn", payload,
  attemptCount: 7, lastError: null, publishedAt: null }
const link = { rootTaskId: "root", queuedLeaseVersion: 3, queuedRevision: 5, dispatchId: "dispatch",
  dispatchKey: "turn-dispatch:turn", dispatchGeneration: 7, dispatchOwnerId: payload.ownerId }

function client(markers: unknown = { reclaim: true, captured: true, linked: true }, receipt: Record<string, unknown> | null = {
  id: basis.outboxId, idempotencyKey: basis.idempotencyKey, topic: "agent.reviewed-fill.active-reclaim.v1",
  aggregateId: "session", payload: basis.receipt, publishedAt: null, attemptCount: 0, lastError: null,
}): PoolClient {
  return { query: vi.fn(async (sql: string) => {
    if (sql.startsWith("SELECT set_config")) return { rows: [{}] }
    if (sql.startsWith('SELECT "userId" FROM "agent_sessions"')) return { rows: [{ userId: "user" }] }
    if (sql.includes("AS reclaim")) return { rows: markers === null ? [] : [markers] }
    if (sql.includes("AS active")) return { rows: markers === null ? [] : [markers] }
    if (sql.includes('"publishedAt","attemptCount","lastError"')) return { rows: receipt ? [receipt] : [] }
    throw new Error("unexpected query")
  }) } as unknown as PoolClient
}

describe("active reviewed Fill delivery routing", () => {
  beforeEach(() => { readers.reclaim.mockReset().mockResolvedValue(basis); readers.link.mockReset().mockResolvedValue(link) })
  it("routes only a fully linked exact pending generation", async () => {
    expect(await classifyActiveReviewedFillDispatch(client(), { row, payload, turn, enabled: true })).toBe("private")
  })
  it("leaves truly unrelated work ordinary", async () => {
    const ordinary = { ...payload, ownerId: "ordinary" }
    expect(await classifyActiveReviewedFillDispatch(client({ reclaim: false, captured: false, linked: false }),
      { row: { ...row, payload: ordinary }, payload: ordinary, turn, enabled: false })).toBe("ordinary")
  })
  it("scopes link discovery to the locked Session for both delivery and malformed-row checks", async () => {
    const fake = client({ reclaim: false, captured: false, linked: false })
    const ordinary = { ...payload, ownerId: "ordinary" }
    expect(await classifyActiveReviewedFillDispatch(fake, { row: { ...row, payload: ordinary }, payload: ordinary, turn, enabled: true })).toBe("ordinary")
    const check = vi.mocked(fake.query).mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("AS linked"))
    expect(check?.[0]).toContain('link."aggregateId"=$3')
    const malformed = client({ active: false })
    expect(await hasActiveReviewedFillOrigin(malformed, "session", "turn", row)).toBe(false)
    const origin = vi.mocked(malformed.query).mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("AS active"))
    expect(origin?.[0]).toContain('link."aggregateId"=$1')
  })
  it.each([
    [{ reclaim: true, captured: false, linked: false }, "ordinary"],
    [{ reclaim: false, captured: true, linked: false }, "ordinary"],
    [{ reclaim: false, captured: false, linked: true }, "ordinary"],
    [{ reclaim: false, captured: false, linked: false }, payload.ownerId],
  ])("blocks any private evidence or reserved owner without the complete chain", async (markers, ownerId) => {
    const p = { ...payload, ownerId }
    expect(await classifyActiveReviewedFillDispatch(client(markers), { row: { ...row, payload: p }, payload: p, turn, enabled: true })).toBe("blocked")
  })
  it("defaults off and rejects malformed or missing readers", async () => {
    expect(await classifyActiveReviewedFillDispatch(client(), { row, payload, turn, enabled: false })).toBe("blocked")
    readers.reclaim.mockResolvedValueOnce(null)
    expect(await classifyActiveReviewedFillDispatch(client(), { row, payload, turn, enabled: true })).toBe("blocked")
    readers.link.mockResolvedValueOnce(null)
    expect(await classifyActiveReviewedFillDispatch(client(), { row, payload, turn, enabled: true })).toBe("blocked")
    expect(await classifyActiveReviewedFillDispatch(client(null), { row, payload, turn, enabled: true })).toBe("blocked")
  })
  it.each([
    { attemptCount: 8 }, { lastError: "failure" }, { publishedAt: new Date() }, { id: "foreign" }, { idempotencyKey: "wrong" },
  ])("rejects pending row drift %#", async override => {
    expect(await classifyActiveReviewedFillDispatch(client(), { row: { ...row, ...override }, payload, turn, enabled: true })).toBe("blocked")
  })
  it.each([{ userId: "foreign" }, { rootTaskId: "foreign" }, { revision: 6 }, { leaseVersion: 4 }, { status: "in_progress" }, { error: "failed" }])
    ("rejects Turn drift %#", async override => {
      expect(await classifyActiveReviewedFillDispatch(client(), { row, payload, turn: { ...turn, ...override }, enabled: true })).toBe("blocked")
    })
  it("rejects mutated reclaim envelope", async () => {
    expect(await classifyActiveReviewedFillDispatch(client(undefined, { id: basis.outboxId, attemptCount: 1 }),
      { row, payload, turn, enabled: true })).toBe("blocked")
  })
  it("rejects a jointly changed link and dispatch generation", async () => {
    readers.link.mockResolvedValueOnce({ ...link, dispatchGeneration: 8 })
    expect(await classifyActiveReviewedFillDispatch(client(), { row: { ...row, attemptCount: 8 }, payload, turn, enabled: true })).toBe("blocked")
  })
  it("returns the owner-scoped origin result and rejects unavailable identity", async () => {
    expect(await hasActiveReviewedFillOrigin(client({ active: true }), "session", "turn")).toBe(true)
    expect(await hasActiveReviewedFillOrigin(client({ active: false }), "session", "turn")).toBe(false)
    await expect(hasActiveReviewedFillOrigin(client(null), "session", "turn")).rejects.toThrow("active_reviewed_fill_origin_unavailable")
  })
  it("checks the entire Session and tenant reclaim prefix when a malformed dispatch has no Turn", async () => {
    const fake = client({ active: false })
    expect(await hasActiveReviewedFillOrigin(fake, "session", "", { id: "dispatch", idempotencyKey: "malformed" })).toBe(false)
    const call = vi.mocked(fake.query).mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("AS active"))
    expect(call?.[0]).toContain(`($2='' OR app."fillTurnId"=$2)`)
    expect(call?.[0]).toContain(`($2<>'' OR "aggregateId"=$1)`)
    expect(call?.[1]).toEqual(["session", "", "active-reviewed-fill-reclaim:v1:", "user", "dispatch", "malformed"])
  })
  it("can reject a deleted Turn without requiring that Turn to exist", async () => {
    const connection = client({ active: false })
    expect(await hasActiveReviewedFillOrigin(connection, "session", "deleted-turn")).toBe(false)
    const [sql, params] = vi.mocked(connection.query).mock.calls.find(([query]) => String(query).includes("AS active"))!
    expect(String(sql)).not.toContain('FROM "agent_turns"')
    expect(params).toEqual(["session", "deleted-turn", "active-reviewed-fill-reclaim:v1:deleted-turn:", "user", null, null])
  })
  it("blocks an exact linked dispatch even when a Turn is unavailable", async () => {
    const connection = client({ active: true })
    expect(await hasActiveReviewedFillOrigin(connection, "session", "deleted-turn", { id: "dispatch", idempotencyKey: "turn-dispatch:deleted-turn" })).toBe(true)
    const [sql, params] = vi.mocked(connection.query).mock.calls.find(([query]) => String(query).includes("AS active"))!
    expect(String(sql)).toContain('link."payload"->>\'dispatchId\'=$5')
    expect(params).toEqual(["session", "deleted-turn", "active-reviewed-fill-reclaim:v1:deleted-turn:", "user", "dispatch", "turn-dispatch:deleted-turn"])
  })
})

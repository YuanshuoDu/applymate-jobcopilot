import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  isTrustedExplicitObjectiveV3RootTaskHistoryOwnerBuildStartAnchorFor,
  isTrustedRootTaskHistoryOwnerBuildStartAnchor, isTrustedRootTaskHistoryOwnerBuildStartAnchorFor,
  parseRootTaskHistoryOwnerBuildStartAnchorIdentity,
  readRootTaskHistoryOwnerBuildStartAnchor,
} from "./root-task-history-owner-build-start-anchor.js"
import {
  EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate,
} from "../runtime/context/root-task-history-origin.js"
import type { RootTaskHistoryChronologyLock } from "../runtime/context/root-task-history-chronology-witness.js"

const { assertChronology, readWitness } = vi.hoisted(() => ({
  assertChronology: vi.fn(), readWitness: vi.fn(),
}))
vi.mock("../runtime/context/root-task-history-chronology-witness.js", () => ({
  assertRootTaskHistoryChronologyTransaction: assertChronology,
  parseRootTaskHistoryChronologyXid8: (value: unknown) =>
    typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= (1n << 64n) - 1n ? BigInt(value) : undefined,
  readRootTaskHistoryChronologyWitness: readWitness,
}))

const scope = { userId: "owner-start" }
const source = { sessionId: "session-start", turnId: "turn-start", rootTaskId: "root-start", nativeStartEventId: "start-event" }
const lock = { userId: scope.userId, xid8: "41" } as unknown as RootTaskHistoryChronologyLock
const witness = { eventId: "start-witness", xid8: "41" }
const row = {
  sessionId: source.sessionId, userId: scope.userId, sessionStatus: "running",
  turnId: source.turnId, turnUserId: scope.userId, turnSource: "user", executionMode: "canonical_task_graph",
  intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, rootTaskId: source.rootTaskId,
  rootSessionId: source.sessionId, rootTurnId: source.turnId, rootRootTaskId: source.rootTaskId,
  parentTaskId: null, role: "orchestrator", taskType: "root",
}
function fixture(current: Record<string, unknown> | null = row) {
  const query = vi.fn(async (..._args: unknown[]) => ({ command: "SELECT", rowCount: current ? 1 : 0, rows: current ? [current] : [] }))
  return { client: { query } as unknown as Pick<pg.PoolClient, "query">, query }
}

beforeEach(() => {
  assertChronology.mockReset().mockResolvedValue(undefined)
  readWitness.mockReset().mockResolvedValue(witness)
})

describe("owner build v2 native-start anchor", () => {
  it("returns a private bounded identity only after owner lineage and broker witness proof", async () => {
    const db = fixture()
    const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(db.client, scope, source, lock)
    expect(Object.fromEntries(Object.entries(anchor!))).toEqual({ userId: scope.userId, sessionId: source.sessionId, turnId: source.turnId,
      rootTaskId: source.rootTaskId, nativeStartEventId: source.nativeStartEventId,
      nativeStartEventIdempotencyKey: `turn:${source.turnId}:event:turn-started`,
      nativeStartOutboxId: `agent-outbox-${source.nativeStartEventId}`, nativeStartOutboxTopic: "agent.events",
      nativeStartOutboxIdempotencyKey: `agent-event:${source.nativeStartEventId}`,
      startWitnessEventId: witness.eventId, startWitnessXid8: witness.xid8 })
    expect(isTrustedRootTaskHistoryOwnerBuildStartAnchor(anchor)).toBe(true)
    expect(isTrustedRootTaskHistoryOwnerBuildStartAnchorFor(db.client, scope.userId, anchor, lock)).toBe(true)
    expect(isTrustedExplicitObjectiveV3RootTaskHistoryOwnerBuildStartAnchorFor(db.client, scope.userId, anchor, lock)).toBe(false)
    expect(isTrustedRootTaskHistoryOwnerBuildStartAnchorFor(fixture().client, scope.userId, anchor, lock)).toBe(false)
    expect(isTrustedRootTaskHistoryOwnerBuildStartAnchorFor(db.client, scope.userId, anchor,
      { ...lock, xid8: "42" } as RootTaskHistoryChronologyLock)).toBe(false)
    expect(Object.isFrozen(anchor)).toBe(true)
    expect(db.query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('FOR SHARE OF session,turn,root'), [
      source.sessionId, scope.userId, source.turnId, source.rootTaskId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT),
    ])
    expect(String(db.query.mock.calls[0]?.[0])).not.toContain('"goal"')
    expect(readWitness).toHaveBeenCalledExactlyOnceWith(db.client, { userId: scope.userId, sessionId: source.sessionId,
      turnId: source.turnId, rootTaskId: source.rootTaskId, boundary: "turn_start", boundaryEventId: source.nativeStartEventId })
    expect(assertChronology).toHaveBeenNthCalledWith(1, db.client, scope.userId, lock)
    expect(assertChronology).toHaveBeenNthCalledWith(2, db.client, scope.userId, lock)
    expect(assertChronology.mock.invocationCallOrder[0]).toBeLessThan(db.query.mock.invocationCallOrder[0]!)
    expect(db.query.mock.invocationCallOrder[0]).toBeLessThan(readWitness.mock.invocationCallOrder[0]!)
    expect(readWitness.mock.invocationCallOrder[0]).toBeLessThan(assertChronology.mock.invocationCallOrder[1]!)
  })

  it("uses the closed explicit Objective eligibility predicate only for a v3 anchor", async () => {
    const legacy = fixture()
    const legacyAnchor = await readRootTaskHistoryOwnerBuildStartAnchor(legacy.client, scope, source, lock)
    expect(legacyAnchor).toBeDefined()
    expect(String(legacy.query.mock.calls[0]?.[0])).not.toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))
    expect(legacy.query.mock.calls[0]?.[1]).toEqual([
      source.sessionId, scope.userId, source.turnId, source.rootTaskId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT),
    ])

    const explicit = fixture()
    const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(explicit.client, scope, source, lock, "explicit-objective-v3")
    const [sql, values] = explicit.query.mock.calls[0] ?? []
    expect(anchor).toBeDefined()
    expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))
    expect(sql).not.toContain(`turn."input"->'intent'=$5::jsonb`)
    expect(sql).toContain(`((turn."input" ? 'intent') <> COALESCE((turn."input"->'input') ? 'intent', FALSE))`)
    expect(values).toEqual([source.sessionId, scope.userId, source.turnId, source.rootTaskId,
      JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
    expect(isTrustedExplicitObjectiveV3RootTaskHistoryOwnerBuildStartAnchorFor(explicit.client, scope.userId, anchor, lock)).toBe(true)
    expect(isTrustedExplicitObjectiveV3RootTaskHistoryOwnerBuildStartAnchorFor(legacy.client, scope.userId, legacyAnchor, lock)).toBe(false)
  })

  it("admits nested-only Objective input for v3 and keeps the compatibility anchor top-level-only", async () => {
    const nestedV3 = fixture({ ...row, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT })
    const v3Anchor = await readRootTaskHistoryOwnerBuildStartAnchor(nestedV3.client, scope, source, lock, "explicit-objective-v3")
    const [v3Sql] = nestedV3.query.mock.calls[0] ?? []
    expect(v3Anchor).toBeDefined()
    expect(v3Sql).toContain(`CASE WHEN turn."input" ? 'intent' THEN turn."input"->'intent' ELSE turn."input"->'input'->'intent' END`)
    expect(v3Sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))
    expect(v3Sql).not.toContain(`turn."input"->'intent'=$5::jsonb`)

    readWitness.mockClear()
    const nestedLegacy = fixture({ ...row, intent: undefined })
    const legacyAnchor = await readRootTaskHistoryOwnerBuildStartAnchor(nestedLegacy.client, scope, source, lock)
    const [legacySql] = nestedLegacy.query.mock.calls[0] ?? []
    expect(legacyAnchor).toBeUndefined()
    expect(legacySql).toContain(`turn."input"->'intent'=$5::jsonb`)
    expect(legacySql).not.toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))
    expect(readWitness).not.toHaveBeenCalled()
  })

  it.each([
    { ...row, sessionStatus: "aborted" }, { ...row, sessionStatus: "archived" }, { ...row, userId: "owner-other" },
    { ...row, turnSource: "automation" }, { ...row, executionMode: "legacy_pipeline_adapter" },
    { ...row, intent: { kind: "selected_job_batch_preparation", version: 1 } }, { ...row, rootTaskId: "root-other" },
    { ...row, rootSessionId: "session-other" }, { ...row, rootTurnId: "turn-other" },
    { ...row, rootRootTaskId: "root-other" }, { ...row, parentTaskId: "parent" },
    { ...row, role: "child" }, { ...row, taskType: "child" },
  ])("fails closed when current native start lineage differs", async drift => {
    const db = fixture(drift)
    await expect(readRootTaskHistoryOwnerBuildStartAnchor(db.client, scope, source, lock)).resolves.toBeUndefined()
    expect(readWitness).not.toHaveBeenCalled()
  })

  it("rejects malformed or cross-owner selectors before querying", async () => {
    const db = fixture()
    await expect(readRootTaskHistoryOwnerBuildStartAnchor(db.client, { userId: "owner\0other" }, source, lock)).resolves.toBeUndefined()
    await expect(readRootTaskHistoryOwnerBuildStartAnchor(db.client, scope, { ...source, extra: true }, lock)).resolves.toBeUndefined()
    await expect(readRootTaskHistoryOwnerBuildStartAnchor(db.client, scope,
      { ...source, nativeStartEventId: "event\0bad" }, lock)).resolves.toBeUndefined()
    await expect(readRootTaskHistoryOwnerBuildStartAnchor(db.client, scope, source, lock,
      "explicit-v4" as unknown as "explicit-objective-v3")).resolves.toBeUndefined()
    expect(db.query).not.toHaveBeenCalled()
    expect(assertChronology).not.toHaveBeenCalled()
  })

  it("requires the exact chronology witness and propagates proof uncertainty", async () => {
    const db = fixture()
    readWitness.mockResolvedValueOnce(undefined)
    await expect(readRootTaskHistoryOwnerBuildStartAnchor(db.client, scope, source, lock)).resolves.toBeUndefined()
    const failure = new Error("witness read failed")
    readWitness.mockRejectedValueOnce(failure)
    await expect(readRootTaskHistoryOwnerBuildStartAnchor(db.client, scope, source, lock)).rejects.toBe(failure)
  })

  it("parses only an exact identity with derived broker keys", () => {
    const anchor = {
      sessionId: source.sessionId, turnId: source.turnId, rootTaskId: source.rootTaskId,
      nativeStartEventId: source.nativeStartEventId,
      nativeStartEventIdempotencyKey: `turn:${source.turnId}:event:turn-started`,
      nativeStartOutboxId: `agent-outbox-${source.nativeStartEventId}`, nativeStartOutboxTopic: "agent.events",
      nativeStartOutboxIdempotencyKey: `agent-event:${source.nativeStartEventId}`,
      startWitnessEventId: witness.eventId, startWitnessXid8: witness.xid8,
    }
    expect(parseRootTaskHistoryOwnerBuildStartAnchorIdentity(anchor)).toEqual(anchor)
    expect(parseRootTaskHistoryOwnerBuildStartAnchorIdentity({ ...anchor, nativeStartOutboxTopic: "other" })).toBeUndefined()
    expect(parseRootTaskHistoryOwnerBuildStartAnchorIdentity({ ...anchor, startWitnessXid8: "01" })).toBeUndefined()
    expect(parseRootTaskHistoryOwnerBuildStartAnchorIdentity({ ...anchor, unknown: true })).toBeUndefined()
  })
})

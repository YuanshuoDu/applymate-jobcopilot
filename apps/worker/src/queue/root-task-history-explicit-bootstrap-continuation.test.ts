import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { acquireRootTaskHistoryChronologyLock } from "../runtime/context/root-task-history-chronology-witness.js"
import { bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob } from "./root-task-history-eligible-owner-build-job.js"
import { continueRootTaskHistoryExplicitBootstrap } from "./root-task-history-explicit-bootstrap-continuation.js"
import { readRootTaskHistoryOwnerBuildStartAnchor } from "./root-task-history-owner-build-start-anchor.js"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "../runtime/context/root-task-history-origin.js"

const stores = vi.hoisted(() => ({ stage: vi.fn(), readIntent: vi.fn(), readWitness: vi.fn() }))
vi.mock("./root-task-history-eligible-owner-build-intent.js", () => ({
  persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent: stores.stage,
  readRootTaskHistoryEligibleOwnerBuildIntent: stores.readIntent,
}))
vi.mock("../runtime/context/root-task-history-chronology-witness.js", async original => ({
  ...await original<typeof import("../runtime/context/root-task-history-chronology-witness.js")>(),
  readRootTaskHistoryChronologyWitness: stores.readWitness,
}))

const scope = { userId: "continuation-owner" }
const source = { sessionId: "continuation-session", turnId: "continuation-turn", rootTaskId: "continuation-root", nativeStartEventId: "continuation-start" }
const { sessionId, turnId, rootTaskId } = source
const expectedConsentVersion = 12
const sourceGeneration = "9223372036854775807"

async function fixture() {
  const nativeRow = { ...source, ...scope, sessionStatus: "running", turnUserId: scope.userId, turnSource: "user",
    executionMode: "canonical_task_graph", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, rootSessionId: sessionId,
    rootTurnId: turnId, rootRootTaskId: rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root" }
  const response = (command: string, rows: ReadonlyArray<Record<string, unknown>> = []) => ({ command, rowCount: rows.length, rows })
  const link = { savedId: undefined as string | undefined, replyCommand: "SELECT" }
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql.startsWith("SELECT pg_advisory_xact_lock")) return response("SELECT")
    if (sql.startsWith("SELECT pg_current_xact_id()")) return response("SELECT", [{ xid8: "55" }])
    if (sql.includes('JOIN "sub_agent_tasks" AS root')) {
      expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))
      expect(values.slice(4)).toEqual([JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
      return response("SELECT", [nativeRow])
    }
    if (sql.includes('FROM "agent_outbox" AS receipt')) return response(link.replyCommand, link.savedId ? [{ id: link.savedId }] : [])
    throw new Error("Unexpected continuation query")
  })
  const client = { query } as unknown as Pick<pg.PoolClient, "query">
  const lock = await acquireRootTaskHistoryChronologyLock(client, scope.userId)
  const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(client, scope, source, lock, "explicit-objective-v3")
  if (!anchor) throw new Error("Missing native fixture anchor")
  const bootstrap = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(scope, { kind: "bootstrap", expectedConsentVersion }, anchor)
  const advance = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(scope,
    { kind: "advance", expectedConsentVersion, expectedSourceGeneration: sourceGeneration }, anchor)
  const replay = () => continueRootTaskHistoryExplicitBootstrap(client, scope, lock, bootstrap, { sourceGeneration, replayed: true })
  return { client, query, link, bootstrap, advance, replay, linkId: "agent-outbox-" + bootstrap.id + "-continuation" }
}

beforeEach(() => {
  stores.stage.mockReset()
  stores.readIntent.mockReset()
  stores.readWitness.mockReset().mockResolvedValue({ eventId: "continuation-witness", xid8: "54" })
})

describe("explicit history bootstrap link readback", () => {
  it("does not adopt an exact standalone advance when the bootstrap has no receipt", async () => {
    const db = await fixture()
    stores.readIntent.mockResolvedValue({ status: "exact", sessionId, binding: db.advance })
    await expect(db.replay()).resolves.toBeUndefined()
    expect(stores.readIntent).not.toHaveBeenCalled()
    expect(stores.stage).not.toHaveBeenCalled()
  })

  it.each(["wrong scope", "wrong envelope", "missing"] as const)("requires the exact successor row on replay (%s)", async mismatch => {
    const db = await fixture()
    db.link.savedId = db.linkId
    const binding = mismatch === "wrong envelope" ? db.bootstrap : db.advance
    stores.readIntent.mockResolvedValue(mismatch === "missing" ? { status: "unavailable" }
      : { status: "exact", sessionId: mismatch === "wrong scope" ? "another-session" : sessionId, binding })
    await expect(db.replay()).resolves.toBeUndefined()
    expect(stores.readIntent).toHaveBeenCalledExactlyOnceWith(db.client, scope, db.advance.id)
    expect(stores.stage).not.toHaveBeenCalled()
  })

  it("returns only the exact original successor with the original native anchor and consent", async () => {
    const db = await fixture()
    db.link.savedId = db.linkId
    stores.readIntent.mockResolvedValue({ status: "exact", sessionId, binding: db.advance })
    await expect(db.replay()).resolves.toBe(db.advance.id)
    const receipt = db.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_outbox" AS receipt'))
    expect(receipt?.[1]?.slice(0, 3)).toEqual([db.linkId, "agent.root-task-history.owner-build.bootstrap-continuation.v1", sessionId])
    expect(JSON.parse(String(receipt?.[1]?.[4]))).toEqual({ bootstrapJobId: db.bootstrap.id,
      successorJobId: db.advance.id, sourceGeneration, expectedConsentVersion })
    expect(stores.stage).not.toHaveBeenCalled()
  })

  it("fails closed on an unconfirmed receipt query instead of returning a successful replay", async () => {
    const db = await fixture()
    db.link.savedId = db.linkId
    db.link.replyCommand = "UNKNOWN"
    await expect(db.replay()).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(stores.readIntent).not.toHaveBeenCalled()
    expect(stores.stage).not.toHaveBeenCalled()
  })
})

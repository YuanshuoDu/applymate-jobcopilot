import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { StepContextSnapshot, StepContext } from "./context/step-context-builder.js"
import type { DirectRootTaskHistoryLoadInput } from "./context/root-task-history-direct-store.js"
import {
  appendCanonicalRootTaskHistory, appendCanonicalRootTaskHistoryOutcomes, buildCanonicalRootTaskHistoryContext, type DirectRootTaskHistoryReader,
} from "./canonical-turn-root-task-history.js"
import type { ValidatedRootTaskHistoryOutcome } from "./context/root-task-history.js"
import { revalidateRootTaskHistoryCertifiedReplay } from "./context/root-task-history-certified-replay.js"
import type { RootTaskHistoryFence } from "./context/root-task-history-fence.js"
import { readRootTaskHistoryFence } from "./context/root-task-history-fence.js"
import { rootTaskHistoryFootprintOrigin } from "./context/root-task-history-footprint-origin.js"
import { EXPLICIT_OBJECTIVE_HISTORY_ORIGIN } from "./context/root-task-history-origin.js"
import { ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION } from "./context/root-task-history-certified-candidates.js"
import type { AuthorizedRootTaskHistoryWork } from "./context/root-task-history-session-memory.js"
import { rootBudgetWaitContextInputFromOutcome, type RootBudgetWaitContextInput } from "./subagents/root-budget-wait-model-request.js"

vi.mock("./context/root-task-history-fence.js", async importOriginal => ({
  ...await importOriginal<typeof import("./context/root-task-history-fence.js")>(),
  readRootTaskHistoryFence: vi.fn(),
}))
vi.mock("./context/root-task-history-certified-replay.js", () => ({ revalidateRootTaskHistoryCertifiedReplay: vi.fn() }))
vi.mock("./context/root-task-history-steer-evidence.js", async importOriginal => ({
  ...await importOriginal<typeof import("./context/root-task-history-steer-evidence.js")>(),
  readRootTaskHistorySteerEvidence: async () => ({ kind: "no_accepted_steer" }),
}))
vi.mock("./context/root-task-history-location-answer-evidence.js", () => ({
  readRootTaskHistoryLocationAnswerEvidence: async () => "no_location_answer",
}))
vi.mock("./context/root-task-history-session-memory.js", async importOriginal => ({
  ...await importOriginal<typeof import("./context/root-task-history-session-memory.js")>(),
  async withRootTaskHistorySessionAuthorization(client: pg.PoolClient, input: { environmentGateEnabled: boolean },
    work: AuthorizedRootTaskHistoryWork<StepContext>) {
    const authorization = { userId: request.lease.userId, sessionId: request.lease.sessionId,
      eventId: "session-authorization", consentEnabled: true, consentVersion: 7, gateEnabledAtCapture: true }
    return { authorization, workResult: await work(client, authorization, input.environmentGateEnabled, true),
      historyReadAllowed: input.environmentGateEnabled, searchFootprintReadAllowed: true }
  },
}))

afterEach(() => vi.resetAllMocks())

const snapshot: StepContextSnapshot = {
  system: [], profile: [], steerHistory: [], businessRefs: [],
  toolObservations: [
    { id: "keep", content: { safe: true } },
    { id: "root-task-history", content: { kind: "forged", proof: "must be replaced" } },
  ],
}
const request = {
  lease: {
    userId: "user-a", sessionId: "session-a", turnId: "turn-current", ownerId: "worker-a", leaseVersion: 2,
    leaseStartedAt: new Date("2026-10-08T00:00:00Z"), leaseExpiresAt: new Date("2026-10-08T00:01:00Z"),
  },
  rootTaskId: "root-current", rootAttemptCount: 3, stepId: "step-current", now: new Date("2026-10-08T00:00:10Z"),
} as DirectRootTaskHistoryLoadInput
const outcomes: readonly ValidatedRootTaskHistoryOutcome[] = [{
  sourceTurnId: "private-source-turn", sourceRootTaskId: "private-source-root", terminalSequence: 9n,
  taskGraph: { revision: 1, nodes: [{
    key: "private-node", templateId: "scout", goal: "private goal", successCriteria: [], dependsOn: [],
    taskId: "private-child", status: "failed", readiness: "terminal", resultSummary: "private result", failureReason: "private failure",
  }] },
}]

describe("canonical Root task history context", () => {
  it("uses the server-owned request fence and replaces any reserved caller block", async () => {
    const load = vi.fn(async (_input: DirectRootTaskHistoryLoadInput) => outcomes)
    const reader: DirectRootTaskHistoryReader = { load }
    const built = await appendCanonicalRootTaskHistory({ snapshot, reader, request })

    expect(load).toHaveBeenCalledWith(request)
    expect(built.toolObservations).toHaveLength(2)
    expect(built.toolObservations[0]).toEqual({ id: "keep", content: { safe: true } })
    expect(built.toolObservations[1]).toMatchObject({
      id: "root-task-history", content: { kind: "root_task_history", informationalOnly: true, advisoryOnly: true, notCurrentEvidence: true },
    })
    expect(JSON.stringify(built.toolObservations)).not.toContain("forged")
    expect(JSON.stringify(built.toolObservations)).not.toContain("private-source-root")
  })

  it("removes a stale reserved block when no validated history exists", async () => {
    const reader: DirectRootTaskHistoryReader = { load: async () => [] }
    const built = await appendCanonicalRootTaskHistory({ snapshot, reader, request })
    expect(built.toolObservations).toEqual([{ id: "keep", content: { safe: true } }])
  })

  it("passes the opt-in projection mode so equal-time outcomes use descending Turn ID order", async () => {
    const base = outcomes[0]!
    const before = { ...base, sourceTurnId: "turn-a", terminalXid8: "50", terminalWitnessEventId: "witness-a", sourceSessionDiffers: true,
      taskGraph: { revision: 1, nodes: [{ ...base.taskGraph.nodes[0]!, status: "queued" as const }] } }
    const after = { ...base, sourceTurnId: "turn-z", terminalXid8: "50", terminalWitnessEventId: "witness-z", sourceSessionDiffers: true,
      taskGraph: { revision: 1, nodes: [{ ...base.taskGraph.nodes[0]!, status: "running" as const }] } }
    const reader: DirectRootTaskHistoryReader = { load: async () => [before, after] }
    const built = await appendCanonicalRootTaskHistory({ snapshot, reader,
      request: { ...request, crossSessionRootTaskHistoryEnabled: true } })
    const history = built.toolObservations.find(item => item.id === "root-task-history")?.content as {
      turns: Array<{ nodes: Array<{ status: string }> }>
    }

    expect(history.turns.map(turn => turn.nodes[0]?.status)).toEqual(["running", "queued"])
  })

  it("composes same and cross-session outcomes by numeric xid8 under one projection", () => {
    const node = outcomes[0]!.taskGraph.nodes[0]!
    const same = [{ ...outcomes[0]!, sourceTurnId: "same", sourceSessionDiffers: false, terminalXid8: "20", terminalWitnessEventId: "witness-same",
      taskGraph: { revision: 1, nodes: [{ ...node, status: "queued" as const }] } }]
    const olderCross = [{ ...outcomes[0]!, sourceTurnId: "cross-old", sourceSessionDiffers: true, terminalXid8: "10", terminalWitnessEventId: "witness-old",
      taskGraph: { revision: 1, nodes: [{ ...node, status: "failed" as const }] } }]
    const newerCross = [{ ...outcomes[0]!, sourceTurnId: "cross-new", sourceSessionDiffers: true, terminalXid8: "30", terminalWitnessEventId: "witness-new",
      taskGraph: { revision: 1, nodes: [{ ...node, status: "completed" as const }] } }]
    const built = appendCanonicalRootTaskHistoryOutcomes({ snapshot,
      sameSessionOutcomes: same, crossSessionOutcomes: [...olderCross, ...newerCross], crossSessionRootTaskHistoryEnabled: true })
    const history = built.toolObservations.find(item => item.id === "root-task-history")?.content as {
      historical: boolean; turns: Array<{ nodes: Array<{ status: string }> }>
    }
    expect(history.historical).toBe(true)
    expect(history.turns).toHaveLength(2)
    expect(history.turns.map(turn => turn.nodes[0]?.status)).toEqual(["completed", "queued"])
  })

  it("omits cross-session outcomes when same-session chronology is not verified", () => {
    const same = [{ ...outcomes[0]!, sourceSessionDiffers: false }]
    const cross = [{ ...outcomes[0]!, sourceSessionDiffers: true, terminalXid8: "5", terminalWitnessEventId: "witness-cross" }]
    const built = appendCanonicalRootTaskHistoryOutcomes({ snapshot, sameSessionOutcomes: same,
      crossSessionOutcomes: cross, crossSessionRootTaskHistoryEnabled: true })
    const history = built.toolObservations.find(item => item.id === "root-task-history")?.content as {
      historical?: boolean; turns: Array<{ nodes: Array<{ status: string }> }>
    }
    expect(history.historical).toBeUndefined()
    expect(history.turns).toHaveLength(1)
    expect(JSON.stringify(history)).not.toContain("cross")
  })

  it("does not compose cross-session outcomes when a merged source lacks its terminal witness id", () => {
    const same = [{ ...outcomes[0]!, sourceSessionDiffers: false, terminalXid8: "6" }]
    const cross = [{ ...outcomes[0]!, sourceSessionDiffers: true, terminalXid8: "5", terminalWitnessEventId: "witness-cross" }]
    const built = appendCanonicalRootTaskHistoryOutcomes({ snapshot, sameSessionOutcomes: same,
      crossSessionOutcomes: cross, crossSessionRootTaskHistoryEnabled: true })
    const history = built.toolObservations.find(item => item.id === "root-task-history")?.content as { historical?: boolean; turns: unknown[] }
    expect(history.historical).toBeUndefined()
    expect(history.turns).toHaveLength(1)
  })

  it("propagates owner/database read failures instead of turning them into accepted history", async () => {
    const reader: DirectRootTaskHistoryReader = { load: async () => { throw new Error("root_task_history_scope_invalid") } }
    await expect(appendCanonicalRootTaskHistory({ snapshot, reader, request })).rejects.toThrow("root_task_history_scope_invalid")
  })
})

type Row = Record<string, unknown>

function certifiedReplayFixture(explicit = true) {
  const turnInput = { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
  const witness = { eventId: "start-witness", xid8: "100" }
  const fence: RootTaskHistoryFence = { currentStartSequence: 6n, currentStartWitness: witness, objectiveDigest: "a".repeat(64),
    currentOrigin: explicit ? EXPLICIT_OBJECTIVE_HISTORY_ORIGIN : JSON.stringify(["user", "none"]),
    searchFootprintOrigin: rootTaskHistoryFootprintOrigin("user", turnInput), searchFootprintStartWitness: witness }
  vi.mocked(readRootTaskHistoryFence).mockResolvedValue(fence)
  const { rootTaskId, lease, stepId } = request
  const { sessionId, turnId, userId } = lease
  const events: Row[] = [], outboxes: Row[] = []
  const state = { liveConsent: true, sequence: 70, last: undefined as pg.PoolClient | undefined }
  const old = outcomes[0]!, node = old.taskGraph.nodes[0]!
  const same = { ...old, sourceTurnId: "same-turn", sourceSessionDiffers: false, terminalXid8: "90", terminalWitnessEventId: "same-witness",
    taskGraph: { revision: 1, nodes: [{ ...node, status: "queued" as const }] } }
  const cross = [{ ...old, sourceSessionDiffers: true, terminalXid8: "80", terminalWitnessEventId: "first-witness" },
    { ...old, sourceTurnId: "independent-turn", sourceRootTaskId: "independent-root", sourceSessionDiffers: true, terminalXid8: "70",
      terminalWitnessEventId: "second-witness", taskGraph: { revision: 1, nodes: [{ ...node, status: "completed" as const }] } }]
  const load = vi.fn(async () => cross)
  const footprints = vi.fn(async () => ({ roles: ["Platform engineer"], locations: ["Dublin"], atsSources: ["lever"] }))
  const reader: DirectRootTaskHistoryReader = { load: async () => [same], loadSearchFootprintsWithClient: footprints,
    certifiedObjective: { version: ROOT_TASK_HISTORY_CERTIFIED_READER_VERSION, explicitObjective: true,
      prepare: async () => ({ outcomes: [same], ordered: async () => [same], load }) } }
  const pool = { async connect() {
    const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
      const reply = (rows: Row[], command = "SELECT") => ({ rows, rowCount: rows.length, command })
      if (sql.startsWith("BEGIN ")) return reply([], "BEGIN")
      if (sql === "COMMIT") return reply([], "COMMIT")
      if (sql.startsWith("SELECT pg_advisory_xact_lock")) return reply([])
      if (sql.startsWith("SELECT pg_current_xact_id()")) return reply([{ xid8: "110" }])
      if (sql.startsWith('SELECT "id" FROM "User"')) {
        expect(args).toEqual([userId, 7])
        return reply(state.liveConsent ? [{ id: userId }] : [])
      }
      if (sql.startsWith('SELECT turn."id", root."id" AS "rootId"')) return reply([{ id: turnId, rootId: rootTaskId }])
      if (sql.includes('FROM "agent_events"')) return reply(events.filter(row => row.idempotencyKey === args[0] || row.id === args[1]))
      if (sql.includes('FROM "agent_outbox"')) return reply(outboxes.filter(row => row.idempotencyKey === args[0] || row.id === args[1]))
      if (sql.startsWith('UPDATE "agent_sessions"')) return reply([{ eventSequence: String(++state.sequence) }], "UPDATE")
      if (sql.startsWith('INSERT INTO "agent_events"')) {
        const [id, sessionId, turnId, taskId, sequence, type, idempotencyKey, payload] = args
        events.push({ id, sessionId, turnId, taskId, sequence, type, actor: "orchestrator", itemId: null,
          correlationId: taskId, causationId: null, idempotencyKey, payload: JSON.parse(String(payload)) })
        return reply([], "INSERT")
      }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) {
        const [id, topic, aggregateId, idempotencyKey, payload] = args
        outboxes.push({ id, topic, aggregateId, idempotencyKey, payload: JSON.parse(String(payload)) })
        return reply([], "INSERT")
      }
      throw new Error("Unexpected certified replay Builder query")
    })
    state.last = { query, release: vi.fn() } as unknown as pg.PoolClient
    return state.last
  } }
  const base: Parameters<typeof buildCanonicalRootTaskHistoryContext>[0]["base"] = {
    async buildInTransaction(_transaction, step) {
      return { schemaVersion: "agent-harness.v2", sessionId, turnId, stepId, inputThroughSequence: 12n, consumedInputIds: [], canonicalJson: "",
        blocks: step.snapshot.toolObservations.map(({ id, content }) => ({
          id: `observation:${id}`, layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent",
          content: content as StepContext["blocks"][number]["content"],
        })) }
    },
  }
  return { events, outboxes, state, load, footprints, build: (rootBudgetWait?: RootBudgetWaitContextInput) => buildCanonicalRootTaskHistoryContext({
    ...request, pool, scope: { userId }, reader, base, snapshot, turnInput, crossSessionRootTaskHistoryEnabled: true,
    request: { scope: { userId }, sessionId, turnId, stepId, snapshot, mode: "rebuild", ...(rootBudgetWait ? { rootBudgetWait } : {}) },
  }) }
}

function projectedHistory(context: StepContext) {
  return context.blocks.find(block => block.id === "observation:root-task-history")?.content as {
    historical?: true; turns: { nodes: { status: string }[] }[]
  }
}

describe("canonical certified Objective replay projection", () => {
  it("forwards the exact Root Wait proof to the locked Root history fence", async () => {
    const f = certifiedReplayFixture()
    const rootBudgetWait = rootBudgetWaitContextInputFromOutcome({ protocol: "agent.root-budget-wait.v1", waitId: "wait-a",
      status: "timed_out", errorCode: null, deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"],
      matchedTaskIds: [], tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
        pendingDescendantCount: 0, resultSummary: null, failureReason: null }] })!

    await f.build(rootBudgetWait)

    expect(readRootTaskHistoryFence).toHaveBeenCalledWith(f.state.last, expect.objectContaining({
      rootBudgetWait, stepId: request.stepId, rootTaskId: request.rootTaskId,
    }))
  })

  it("uses only the individually revalidated outcome on a fresh checkout while preserving both stored snapshots", async () => {
    const f = certifiedReplayFixture()
    const captured = await f.build(), captureClient = f.state.last
    expect(projectedHistory(captured).turns.map(item => item.nodes[0]?.status)).toEqual(["queued", "failed"])
    expect(revalidateRootTaskHistoryCertifiedReplay).not.toHaveBeenCalled()
    const archived = structuredClone({ events: f.events, outboxes: f.outboxes })
    expect(archived.events).toHaveLength(2)
    expect(archived.outboxes).toHaveLength(2)

    vi.mocked(revalidateRootTaskHistoryCertifiedReplay).mockImplementation(async (_client, _input, _fence, _lock, saved) => saved.slice(1))
    const replay = await f.build()
    expect(f.state.last).not.toBe(captureClient)
    expect(revalidateRootTaskHistoryCertifiedReplay).toHaveBeenCalledExactlyOnceWith(f.state.last,
      expect.objectContaining({ lease: request.lease, explicitObjectiveHistoryEnabled: true }),
      expect.objectContaining({ currentOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN }), expect.anything(),
      expect.arrayContaining([expect.objectContaining({ sourceTurnId: "independent-turn" })]))
    expect(projectedHistory(replay).turns.map(item => item.nodes[0]?.status)).toEqual(["queued", "completed"])
    const footprint = (value: StepContext) => value.blocks.find(block => block.id === "observation:root-task-history-search-footprint")
    expect(footprint(captured)).toMatchObject({ content: { roles: ["Platform engineer"] } })
    expect(footprint(replay)).toEqual(footprint(captured))
    expect(f.load).toHaveBeenCalledOnce()
    expect(f.footprints).toHaveBeenCalledOnce()
    expect({ events: f.events, outboxes: f.outboxes }).toEqual(archived)
  })

  it("keeps local history and the independently consented footprint when live history consent is lost", async () => {
    const f = certifiedReplayFixture()
    await f.build()
    f.state.liveConsent = false
    const replay = await f.build()
    expect(revalidateRootTaskHistoryCertifiedReplay).not.toHaveBeenCalled()
    expect(projectedHistory(replay)).not.toHaveProperty("historical")
    expect(projectedHistory(replay).turns.map(item => item.nodes[0]?.status)).toEqual(["queued"])
    expect(replay.blocks.some(block => block.id === "observation:root-task-history-search-footprint")).toBe(true)
    expect(f.load).toHaveBeenCalledOnce()
  })

  it("continues ordinary certified v2 replay without making the new source read", async () => {
    const f = certifiedReplayFixture(false)
    const captured = await f.build()
    f.state.liveConsent = false
    const replay = await f.build()
    expect(replay.canonicalJson).toBe(captured.canonicalJson)
    expect(revalidateRootTaskHistoryCertifiedReplay).not.toHaveBeenCalled()
    expect(f.load).toHaveBeenCalledOnce()
  })
})

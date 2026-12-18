import { describe, expect, it, vi } from "vitest"

import type { TaskGraphCommandPort, TaskGraphCurrentState } from "./subagents/task-graph-command-port.js"
import type { TurnLease } from "./turns/lease.js"
import { createCanonicalTurnCoordination } from "./canonical-turn-coordination.js"
import { taskGraphSourceIntentRefreshBinding } from "./context/task-graph-source-intent-context.js"
import { SessionPauseRequestedError } from "./session-gate.js"
import { NATIVE_COORDINATION_RECEIPT_SCHEMA } from "./tools/task-graph-coordination-bridge.js"

const lease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1", leaseVersion: 4 } as TurnLease
const digest = "b".repeat(64)
const receipt = {
  schemaVersion: NATIVE_COORDINATION_RECEIPT_SCHEMA, operationKind: "spawn", status: "accepted", replay: false,
  operationId: "operation-1", requestFingerprint: digest, graphRevision: 2, nodeKey: "node-1",
  dispatchDisposition: "pending", rootTaskId: "root-1",
  child: { taskId: "child-1", rootTaskId: "root-1", parentTaskId: "root-1", path: "/root-1/child-1", depth: 1, role: "scout", taskType: "research", status: "queued" },
}
const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [
  { id: "tool-result:call-1", content: { toolCallId: "call-1", toolName: "agent.spawn", status: "completed", output: { nativeCoordination: receipt } } },
] }

function graph(nodes: TaskGraphCurrentState["nodes"] = [{
  key: "node-1", templateId: "native:scout", goal: "Inspect", successCriteria: [], dependsOn: [], taskId: "child-1",
  status: "completed", readiness: "terminal", resultSummary: null, failureReason: null,
  native: { operationKind: "spawn", operationId: "operation-1", requestFingerprint: digest, callerTaskId: "root-1", role: "scout", taskType: "research", contextDigest: digest },
}]): TaskGraphCurrentState { return { revision: 3, nodes } }

function makeCoordination(
  readCurrent = vi.fn(async () => graph()),
  readCurrentForPlanning?: ReturnType<typeof vi.fn>,
  readCurrentForPlanningWithClient?: ReturnType<typeof vi.fn>,
) {
  const commandPort = {
    appendAndSchedule: vi.fn(), appendNativeCoordination: vi.fn(), readCurrent,
    ...(readCurrentForPlanning ? { readCurrentForPlanning } : {}),
    ...(readCurrentForPlanningWithClient ? { readCurrentForPlanningWithClient } : {}),
  } as unknown as TaskGraphCommandPort
  const coordination = createCanonicalTurnCoordination({ enabled: true, commandPort, lease })
  coordination.bindRoot({ id: "root-1", attemptCount: 2 } as never)
  return { coordination, readCurrent, readCurrentForPlanning }
}

describe("canonical Turn native coordination", () => {
  it("immediately refreshes the graph and uses the canonical root lease fence", async () => {
    const current = makeCoordination()
    const refreshed = await current.coordination.refresh(snapshot as never)

    expect(current.readCurrent).toHaveBeenCalledWith({
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
      turnLeaseOwner: "worker-1", turnLeaseVersion: 4, parentLeaseOwner: "worker-1", parentAttemptCount: 2,
    })
    expect(refreshed.toolObservations.find(item => item.id === "task-graph-current")?.content).toMatchObject({ kind: "task_graph_current", revision: 3 })
    await expect(current.coordination.checkNativeGraphCompletion()).resolves.toBeNull()
    expect(current.coordination.executionScope("step-3")).toEqual({
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step-3",
      turnLeaseOwner: "worker-1", turnLeaseVersion: 4, parentLeaseOwner: "worker-1", parentAttemptCount: 2,
    })
    await expect(current.coordination.hasNativeTasks()).resolves.toBe(true)
    expect(current.readCurrent).toHaveBeenCalledTimes(2)
  })

  it("uses the provenance-aware planning read only for Root refresh", async () => {
    const genericRead = vi.fn(async () => graph())
    const planningRead = vi.fn(async () => ({ current: {
      ...graph(), sourceIntent: [{ nodeKey: "node-1", goal: "Find roles", successCriteria: ["Direct URLs"], inputRelation: "unknown" }],
    }, currentInputCheckpoint: { inputThroughSequence: 99n } }))
    const current = makeCoordination(genericRead, planningRead)

    const refreshed = await current.coordination.refresh(snapshot as never)
    const observation = refreshed.toolObservations.find(item => item.id === "task-graph-current")?.content as Record<string, unknown>

    expect(planningRead).toHaveBeenCalledWith(expect.objectContaining({ rootTaskId: "root-1", turnId: "turn-1" }))
    expect(genericRead).not.toHaveBeenCalled()
    expect(observation.sourceIntent).toEqual([{
      nodeKey: "node-1", goal: "Find roles", successCriteria: ["Direct URLs"], inputRelation: "unknown",
    }])
    expect(JSON.stringify(observation)).not.toMatch(/currentInputCheckpoint|inputThroughSequence|stepId|cursor/)

    await expect(current.coordination.checkNativeGraphCompletion()).resolves.toBeNull()
    expect(genericRead).toHaveBeenCalledTimes(1)
    expect(planningRead).toHaveBeenCalledTimes(1)
  })

  it("binds only a complete pending-input projection and rereads it on the caller transaction client", async () => {
    const currentGraph = graph()
    const planning = { current: { ...currentGraph, sourceIntent: [{ nodeKey: "node-1", goal: "Inspect", successCriteria: [], inputRelation: "unknown" }] },
      graphItemId: "graph-item-1", currentInputCheckpoint: null }
    const planningRead = vi.fn(async () => planning)
    const planningReadWithClient = vi.fn(async () => ({ ...planning, currentInputCheckpoint: { inputThroughSequence: 9n } }))
    const current = makeCoordination(vi.fn(async () => currentGraph), planningRead, planningReadWithClient)
    const refreshed = await current.coordination.refresh(snapshot as never)
    expect(taskGraphSourceIntentRefreshBinding(refreshed)).toMatchObject({ graphItemId: "graph-item-1", graphRevision: 3,
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentAttemptCount: 2 } })
    const client = { query: vi.fn() }
    const currentStep = { stepId: "step-1", attempt: 1 }
    await current.coordination.readCurrentForPlanningWithClient(client as never, currentStep)
    expect(planningReadWithClient).toHaveBeenCalledWith(client, expect.objectContaining({ rootTaskId: "root-1", turnLeaseVersion: 4 }), currentStep)
  })

  it("keeps a recovered native receipt as a completion requirement when the graph is absent", async () => {
    const current = makeCoordination(vi.fn(async () => graph([])))
    await expect(current.coordination.refresh(snapshot as never)).rejects.toThrow("task_graph_native_coordination_missing")
    await expect(current.coordination.checkNativeGraphCompletion()).resolves.toMatchObject({
      ok: false, blocker: "task_graph_verification_unverified", feedback: expect.stringContaining("Native coordination"),
    })
  })

  it("rethrows typed session pauses instead of converting them into native feedback", async () => {
    const pause = new SessionPauseRequestedError()
    const current = makeCoordination(vi.fn(async () => { throw pause }))
    await expect(current.coordination.refresh(snapshot as never)).rejects.toBe(pause)
    await expect(current.coordination.checkNativeGraphCompletion()).rejects.toBe(pause)
  })

  it("rethrows PostgreSQL TaskGraph ownership fences instead of ordinary completion feedback", async () => {
    const fence = new Error("task_graph_turn_fenced")
    const current = makeCoordination(vi.fn(async () => { throw fence }))
    await expect(current.coordination.refresh(snapshot as never)).rejects.toBe(fence)
    await expect(current.coordination.checkNativeGraphCompletion()).rejects.toBe(fence)
  })

  it("fails immediate refresh closed when the native receipt has no graph witness", async () => {
    const current = makeCoordination(vi.fn(async () => graph([])))
    await expect(current.coordination.refresh(snapshot as never)).rejects.toThrow("task_graph_native_coordination_missing")
  })

  it("does not add a native completion gate to no-delegation roots", async () => {
    const current = makeCoordination()
    await expect(current.coordination.checkNativeGraphCompletion()).resolves.toBeNull()
    expect(current.readCurrent).not.toHaveBeenCalled()
  })
})

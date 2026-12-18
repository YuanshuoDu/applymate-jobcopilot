import type { PoolClient } from "pg"
import type { StepContextSnapshot } from "./context/step-context-builder.js"
import type { TaskGraphCommandPort, TaskGraphCurrentState, TaskGraphExecutionScope, TaskGraphPlanningCurrentState, TaskGraphReadScope } from "./subagents/task-graph-command-port.js"
import type { TurnLease } from "./turns/lease.js"
import type { SubagentTaskRecord } from "./subagents/types.js"
import type { NativeCoordinationRuntimeOptions } from "./tools/coordination-types.js"
import { nativeCoordinationReceipts, nativeReceiptsMatchGraph } from "./canonical-turn-native-graph-context.js"
import { mergeTaskGraphCurrentObservation } from "./canonical-turn-task-graph-context.js"
import { bindTaskGraphSourceIntentRefresh, taskGraphSourceIntentRefreshCandidate } from "./context/task-graph-source-intent-context.js"
import { isSessionPauseRequestedError } from "./session-gate.js"

export type NativeGraphCompletionDecision = Readonly<{ ok: false; blocker: string; feedback: string }>
const graphFences = new Set(["task_graph_session_fenced", "task_graph_turn_fenced", "task_graph_parent_fenced", "task_graph_step_fenced"])
type PlanningReadPort = TaskGraphCommandPort & Readonly<{
  readCurrentForPlanning?: (scope: TaskGraphReadScope) => Promise<TaskGraphPlanningCurrentState>
  readCurrentForPlanningWithClient?: (client: Pick<PoolClient, "query">, scope: TaskGraphReadScope,
    currentStep: Readonly<{ stepId: string; attempt: number }>) => Promise<TaskGraphPlanningCurrentState>
}>

/** Shares root fencing, refresh and durable native-receipt requirements across one Turn. */
export function createCanonicalTurnCoordination(input: Readonly<{
  enabled: boolean
  commandPort?: TaskGraphCommandPort
  lease: TurnLease
}>): Readonly<{
  nativeOptions: NativeCoordinationRuntimeOptions
  bindRoot(root: Pick<SubagentTaskRecord, "id" | "attemptCount">): void
  refresh(snapshot: StepContextSnapshot): Promise<StepContextSnapshot>
  readScope(): TaskGraphReadScope
  readCurrentForPlanningWithClient(client: Pick<PoolClient, "query">, currentStep: Readonly<{ stepId: string; attempt: number }>): Promise<TaskGraphPlanningCurrentState>
  executionScope(stepId: string): TaskGraphExecutionScope
  hasNativeTasks(): Promise<boolean>
  checkNativeGraphCompletion(): Promise<NativeGraphCompletionDecision | null>
}> {
  let root: Pick<SubagentTaskRecord, "id" | "attemptCount"> | undefined
  let currentState: TaskGraphCurrentState | undefined
  const receipts = new Map<string, ReturnType<typeof nativeCoordinationReceipts>[number]>()
  const nativeOptions: NativeCoordinationRuntimeOptions = {
    enabled: input.enabled,
    commandPort: input.commandPort,
    turnLeaseOwner: input.lease.ownerId,
    turnLeaseVersion: input.lease.leaseVersion,
    parentLeaseOwner: input.lease.ownerId,
    parentAttemptCount: () => root?.attemptCount,
  }
  function remember(snapshot: StepContextSnapshot): void {
    for (const receipt of nativeCoordinationReceipts(snapshot)) {
      const previous = receipts.get(receipt.operationId)
      if (previous && (previous.requestFingerprint !== receipt.requestFingerprint || previous.nodeKey !== receipt.nodeKey
        || previous.rootTaskId !== receipt.rootTaskId || previous.child.taskId !== receipt.child.taskId)) {
        throw new Error("native_coordination_receipt_conflict")
      }
      receipts.set(receipt.operationId, receipt)
    }
  }
  function readScope(): TaskGraphReadScope {
    if (!root || !input.commandPort) throw new Error("task_graph_runtime_dependencies_unavailable")
    return {
      userId: input.lease.userId, sessionId: input.lease.sessionId, turnId: input.lease.turnId,
      rootTaskId: root.id, parentTaskId: root.id, turnLeaseOwner: input.lease.ownerId,
      turnLeaseVersion: input.lease.leaseVersion, parentLeaseOwner: input.lease.ownerId, parentAttemptCount: root.attemptCount,
    }
  }
  async function currentGraph() {
    if (!input.commandPort) throw new Error("task_graph_runtime_dependencies_unavailable")
    currentState = await input.commandPort.readCurrent(readScope())
    return currentState
  }
  return {
    nativeOptions,
    bindRoot(value) { root = value },
    readScope,
    readCurrentForPlanningWithClient(client, currentStep) {
      const port = input.commandPort as PlanningReadPort | undefined
      if (!input.enabled || !port?.readCurrentForPlanningWithClient) throw new Error("task_graph_planning_reader_unavailable")
      if (!currentStep.stepId.trim() || currentStep.stepId.trim() !== currentStep.stepId
        || !Number.isSafeInteger(currentStep.attempt) || currentStep.attempt !== 1) throw new Error("task_graph_current_step_invalid")
      return port.readCurrentForPlanningWithClient(client, readScope(), currentStep)
    },
    executionScope(stepId) {
      if (!stepId.trim()) throw new TypeError("task_graph_step_id_required")
      return { ...readScope(), stepId }
    },
    async hasNativeTasks() {
      const state = currentState ?? await currentGraph()
      return state.nodes.some(node => node.native !== undefined)
    },
    async refresh(snapshot) {
      remember(snapshot)
      let planning: TaskGraphPlanningCurrentState | undefined
      const port = input.commandPort as PlanningReadPort | undefined
      if (port?.readCurrentForPlanning) {
        planning = await port.readCurrentForPlanning(readScope())
        currentState = planning.current
      }
      const state = planning?.current ?? await currentGraph()
      const required = [...receipts.values()]
      if (!root || !nativeReceiptsMatchGraph(required, state, root.id)) throw new Error("task_graph_native_coordination_missing")
      const refreshed = mergeTaskGraphCurrentObservation(snapshot, state)
      return planning && typeof planning.graphItemId === "string" && taskGraphSourceIntentRefreshCandidate(refreshed, planning)
        ? bindTaskGraphSourceIntentRefresh(refreshed, { scope: readScope(), graphItemId: planning.graphItemId, graphRevision: planning.current.revision })
        : refreshed
    },
    async checkNativeGraphCompletion() {
      if (receipts.size === 0) return null
      try {
        const state = await currentGraph()
        if (root && nativeReceiptsMatchGraph([...receipts.values()], state, root.id)) return null
      } catch (error: unknown) {
        if (isSessionPauseRequestedError(error) || error instanceof Error && graphFences.has(error.message)) throw error
        /* The durable receipt keeps ordinary graph read failures fail-closed. */
      }
      return {
        ok: false,
        blocker: "task_graph_verification_unverified",
        feedback: "Native coordination has no matching current TaskGraph operation; inspect TaskGraph before completing.",
      }
    },
  }
}

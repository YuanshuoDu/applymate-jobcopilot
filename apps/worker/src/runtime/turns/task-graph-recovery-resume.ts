import type { ModelMessage } from "@jobcopilot/agent-model"
import type { ContextBlock, StepContext } from "../context/step-context-builder.js"

import { applyCompletionRecovery, currentTaskGraphRepairRecovery, tagTaskGraphRepairRecovery } from "./completion-recovery-context.js"
import { taskGraphDenialProgressFor } from "./task-graph-denial-progress.js"
import { hasGroupedMissingRepairDetails } from "./task-graph-last-slot-repair-guidance.js"
import { buildTaskGraphRecoveryInstruction } from "./task-graph-recovery-guidance.js"
import type { TaskGraphDenialCheckpoint } from "./task-graph-terminal-assessment.js"
import type { TaskGraphDenialProgress, TurnExecutionIdentity } from "./turn-execution-types.js"

type Scope = Readonly<Pick<TurnExecutionIdentity, "userId" | "sessionId" | "turnId" | "rootTaskId">>

type RecoveryRequest = Readonly<{
  identity: TurnExecutionIdentity
  context: StepContext
  stepId: string
  ordinal: number
  signal: AbortSignal
  tools: readonly unknown[]
  readCurrent: () => Promise<TaskGraphDenialCheckpoint | null>
}>

/** Carries a closed denial privately until the next Root model request. */
export type TaskGraphRecoveryResume = (request: RecoveryRequest) => Promise<ModelMessage | null>

export function createTaskGraphRecoveryResume(input: Readonly<{
  scope: Scope
  deniedOrdinal: number
  progress: TaskGraphDenialProgress
  feedback: string
}>): TaskGraphRecoveryResume | undefined {
  const { scope, progress } = input
  if (progress.count !== 1 || progress.taskId !== scope.rootTaskId) return undefined

  const revision = progress.graphRevision
  const tagged = tagTaskGraphRepairRecovery(input.feedback, revision)
  const { system } = applyCompletionRecovery({
    system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [],
  }, "resume", tagged)
  const summary = currentTaskGraphRepairRecovery(system, revision)
  const seed = system[0]
  if (typeof seed?.content !== "string" || !summary?.details.length) return undefined
  const [detail] = summary.details
  // Older markers can list resolved criteria. The current graph must reprove either missing-receipt shape.
  const missingReceipt = summary.issue === "repair_receipt" && !summary.omitted && summary.details.length === 1
    && detail?.status === "failed" && detail.criterionOrdinal !== undefined && detail.repairState === "missing"
  const mode = missingReceipt ? "single_missing" : hasGroupedMissingRepairDetails(summary) ? "grouped_missing" : undefined
  if (summary.issue !== "verification_report" && !mode) return undefined

  const marker: ContextBlock = {
    id: "system:" + seed.id, layer: "system", role: "instruction", trust: "system", source: "harness", content: seed.content,
  }
  const expected = { ...progress, consumedInputIds: [...progress.consumedInputIds] }
  let available = true
  return async ({ identity, context, ordinal, stepId, signal, tools, readCurrent }) => {
    if (!available || ordinal !== input.deniedOrdinal + 1
      || identity.kind !== "turn" || identity.taskId !== scope.rootTaskId || identity.rootTaskId !== scope.rootTaskId
      || identity.userId !== scope.userId || identity.sessionId !== scope.sessionId || identity.turnId !== scope.turnId
      || context.sessionId !== scope.sessionId || context.turnId !== scope.turnId || context.stepId !== stepId) return null
    available = false
    if (signal.aborted || context.hasUnresolvedConsumedSteer || context.taskGraphRevision !== revision
      || context.inputThroughSequence !== expected.inputThroughSequence) return null

    // Only the rendered advice enters the request. The stored denial and its marker stay private.
    const guidance = buildTaskGraphRecoveryInstruction({ ...context, blocks: [...context.blocks, marker] }, tools, scope.rootTaskId, undefined, mode)
    if (!guidance) return null

    let current: TaskGraphDenialCheckpoint | null
    try { current = await readCurrent() } catch { return null }
    // Reuse the exact input and verification match from the denial streak without updating that streak.
    return !signal.aborted && current && taskGraphDenialProgressFor(current, context, expected)?.count === 2 ? guidance : null
  }
}

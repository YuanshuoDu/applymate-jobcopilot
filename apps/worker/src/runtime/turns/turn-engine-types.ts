import type { HarnessModelRequest, ModelAdapter, ModelCapabilityProfile } from "@jobcopilot/agent-model"
import type { PolicyRole, RepositoryJsonValue, TenantScope } from "@jobcopilot/agent-protocol"
import type { StepContext, StepContextSnapshot } from "../context/step-context-builder.js"
import type { TurnBudgetLimits, TurnUsage } from "../budget.js"
import type { BusinessCheck } from "../verifier.js"
import type { ExecutionOwnerFence, TaskExecutionOwnerFence, TurnExecutionOwnerFence } from "../execution-owner.js"
import type { TurnLease } from "./lease.js"
import type { TaskGraphDenialProgress, TurnEngineCompletionGate, TurnExecutionOptions } from "./turn-execution-types.js"
import type { SteeringMarkerContext } from "../context/steering-marker-store.js"
import type { SteeringMarkerPayload } from "../context/steering-marker.js"
import type { ToolCallRecovery } from "./turn-engine-tool-types.js"
import type { TurnQuestionStore } from "./turn-question-contract.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "../subagents/task-graph-final-summary-binding.js"
import type { TaskGraphDenialCheckpoint } from "./task-graph-terminal-assessment.js"
import type { TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import type { CognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import type { RootBudgetWaitContextInput } from "../subagents/root-budget-wait-model-request.js"
import type { RootTerminalResultsContextInput } from "./root-budget-terminal-result-model-request.js"
import type { TurnEngineToolExecutor } from "./turn-engine-tool-executor.js"
import type { RootBudgetWaitStoreApi } from "./root-budget-wait-execution-store.js"
import type { RootTerminalEvaluationBindingResult, RootTerminalEvaluationModelStartedInput,
  RootTerminalEvaluationStartInput, RootTerminalEvaluationStartResult } from "./root-budget-terminal-result-store.js"
import type { ProviderResultUnknownCommit } from "./turn-provider-result-unknown-terminal.js"
export type { TurnEngineToolExecutor } from "./turn-engine-tool-executor.js"
export type TurnEngineItemType = "agent_message" | "reasoning_summary" | "tool_call" | "tool_result" | "question" | "error"
export type TurnEngineItemPhase = "commentary" | "final_answer" | null
export type TurnEngineItemStatus = "started" | "streaming" | "completed" | "failed" | "interrupted"
export type TurnEngineStep = { readonly id: string; /** Stored order allocated while holding the Turn row lock. */ readonly ordinal: number }
export type TurnEngineItem = { readonly id: string; readonly revision: number }
/** Private Scout jobs.get proof carried only to the result-item database write. */
export type JobSourceProofCompletion = Readonly<{
  readonly schemaVersion: "agent-harness.v2.scout-job-source-proof.v1" | "agent-harness.v2.analyst-job-source-proof.v1"
  readonly jobId: string
  readonly materialDigest: string
  readonly callItemId: string
  readonly callItemRevision: number
}>
export type TurnEngineEvent = {
  readonly id: string; readonly type: string; readonly itemId: string | null
  readonly correlationId: string; readonly causationId: string | null; readonly payload: RepositoryJsonValue
}
export type TurnEngineEventInput = {
  readonly owner: ExecutionOwnerFence; readonly id: string; readonly itemId: string | null; readonly type: string
  readonly correlationId: string; readonly causationId: string | null; readonly idempotencyKey: string
  readonly payload: RepositoryJsonValue
  /** Server-owned marker events may opt into the canonical system actor. */
  readonly actor?: "system"
}

export type AtomicTurnCompletionInput = {
  readonly stepId: string
  readonly finalItemId: string
  readonly finalContent: RepositoryJsonValue
  readonly stepCount: number
  readonly toolCallCount: number
  readonly usage: TurnUsage
  /** Validated discovery output persisted in the root task's terminal receipt. */
  readonly interactiveDiscoveryShortlist?: RepositoryJsonValue
  readonly [TASK_GRAPH_FINAL_SUMMARY_BINDING]?: TaskGraphFinalSummaryBinding
}

export type AtomicTurnCompletionResult = { readonly status: "completed"; readonly finalItemId: string; readonly events: readonly TurnEngineEvent[] }
export type AtomicTurnNoProgressInput = Readonly<{
  stepId: string; finalItemId: string; finalContent: RepositoryJsonValue; stepCount: number; toolCallCount: number; usage: TurnUsage
  inputThroughSequence: bigint; consumedInputIds: readonly string[]; reasonCode: string; signature: string; stateFingerprint: string
  taskGraphDenialCheckpoint?: TaskGraphDenialCheckpoint
  readTaskGraphDenialCheckpoint?: (client?: TurnEngineQueryClient) => Promise<TaskGraphDenialCheckpoint | null>
}>
export type AtomicTurnNoProgressResult = { readonly status: "input_changed" } | { readonly status: "no_progress"; readonly finalItemId: string; readonly events: readonly TurnEngineEvent[] }

export type RootTerminalEvaluationStoreApi = Partial<{
  startRootTerminalEvaluation(input: RootTerminalEvaluationStartInput): Promise<RootTerminalEvaluationStartResult>
  bindRootTerminalEvaluation(input: { owner: TurnExecutionOwnerFence; stepId: string; context: StepContext; preparedRequest: HarnessModelRequest }): Promise<RootTerminalEvaluationBindingResult>
  appendRootTerminalEvaluationModelStarted(input: RootTerminalEvaluationModelStartedInput): Promise<{ id: string } | null>
}>

export type { PersistedToolCallRecovery, ToolCallRecovery, TurnEngineToolCall, TurnEngineToolResult } from "./turn-engine-tool-types.js"
export type TurnEngineStore = {
  retirePreAgendaStep?(input: { owner: ExecutionOwnerFence; proof: NonNullable<TurnResumeState["preAgendaStep"]> }): Promise<Error | undefined>
  startStep(input: {
    owner: ExecutionOwnerFence
    stepId: string
    ordinal: number
    attempt: number
    inputThroughSequence: bigint
    consumedInputIds: readonly string[]
    modelProfileSnapshot: RepositoryJsonValue
    now: Date
    preAgendaStep?: TurnResumeState["preAgendaStep"]
    retiredAgendaStep?: TurnResumeState["retiredAgendaStep"]
  }): Promise<TurnEngineStep>
  updateStep(input: {
    owner: ExecutionOwnerFence
    stepId: string
    status: "streaming" | "completed" | "failed" | "interrupted" | "waiting_for_tool" | "waiting_for_approval" | "waiting_for_user"
    finishReason: string | null
    errorCode: string | null
    inputTokens: number
    outputTokens: number
    estimatedCostUsd: number
    now: Date
  }): Promise<void>
  /** Cancellation-only finalizer; the store requires a current task lease with an accepted interrupt marker. */
  finalizeScheduledPrepareCancellationStep?(input: {
    owner: TaskExecutionOwnerFence
    stepId: string
    inputTokens: number
    outputTokens: number
    estimatedCostUsd: number
    now: Date
  }): Promise<void>
  waitForUser?(input: { owner: ExecutionOwnerFence; now: Date }): Promise<void>
  createItem(input: {
    owner: ExecutionOwnerFence
    itemId: string
    stepId: string | null
    type: TurnEngineItemType
    status: TurnEngineItemStatus
    phase: TurnEngineItemPhase
    content: RepositoryJsonValue
    now: Date
  }): Promise<TurnEngineItem>
  updateItem(input: {
    owner: ExecutionOwnerFence
    itemId: string
    expectedRevision: number
    status: TurnEngineItemStatus
    phase: TurnEngineItemPhase
    content: RepositoryJsonValue
    startedAt: Date | null
    completedAt: Date | null
    now: Date
    /** Private metadata, persisted only with the exact successful result-item CAS. */
    jobSourceProof?: JobSourceProofCompletion
  }): Promise<TurnEngineItem>
  appendEvent(input: TurnEngineEventInput, proof?: TurnResumeState["preAgendaStep"] | TurnResumeState["retiredAgendaStep"]): Promise<{ id: string }>
  appendEvents?(inputs: readonly TurnEngineEventInput[]): Promise<readonly { id: string }[]>
  recordProviderResultUnknown?(input: { owner: TurnExecutionOwnerFence; stepId: string; agendaEventId: string; contextDigest: string; now: Date }): Promise<ProviderResultUnknownCommit>
  recordFinalResponse(input: {
    owner: TurnExecutionOwnerFence
    response: string
    now: Date
    terminal?: AtomicTurnCompletionInput
    noProgress?: AtomicTurnNoProgressInput
  }): Promise<void | AtomicTurnCompletionResult | AtomicTurnNoProgressResult>
} & import("./native-semantic-rejection-ledger.js").NativeSemanticProgressStore & Partial<TurnQuestionStore> & RootBudgetWaitStoreApi & RootTerminalEvaluationStoreApi
export type TurnEngineEventSubscriber = (event: TurnEngineEvent) => void | Promise<void>

export type TurnEngineOptions = {
  readonly lease: TurnLease
  readonly scope: TenantScope
  readonly goal: string
  readonly snapshot: StepContextSnapshot
  readonly contextBuilder: {
    build(request: {
      scope: TenantScope
      sessionId: string
      turnId: string
      stepId: string
      snapshot: StepContextSnapshot
      rootInputId?: string
      rootContextInputId?: string
      taskId?: string
      mode?: "new" | "retry" | "rebuild"
      lease?: { ownerId: string; leaseVersion: number; now: Date }
      now?: Date
      steeringMarkerContext?: SteeringMarkerContext
      steeringMarkerState?: { readonly active: readonly SteeringMarkerPayload[] }
      rootBudgetWait?: RootBudgetWaitContextInput
      rootTerminalResults?: RootTerminalResultsContextInput
    }): Promise<StepContext>
    /** Validates durable discovery memory for recovered replay Steps without building model context. */
    preflightDiscoveryPersonaMemory?(stepIds: readonly string[]): Promise<void>
    /** Private canonical Turn objective digest source for the Root agenda receipt. */
    objectiveProgressGoalRevision?(): string | undefined
  }
  /** Preflight callback passed through the root compatibility wrapper before replay. */
  readonly preflightDiscoveryPersonaMemory?: (stepIds: readonly string[]) => Promise<void>
  readonly store: TurnEngineStore
  readonly model: ModelAdapter
  readonly tools: readonly unknown[]
  readonly executeTool: TurnEngineToolExecutor
  readonly completionGate?: TurnEngineCompletionGate
  readonly rootInputId?: string
  /** Runtime-owned current task identity. Root turns use rootTaskId. */
  readonly taskId?: string
  /** A real durable root task is required; the Turn id is never a substitute. */
  readonly rootTaskId: string
  /** Runtime-owned actor role; never supplied by model output. */
  readonly actorRole?: PolicyRole
  readonly capabilities?: readonly string[]
  readonly validateToolArguments?: (toolName: string, input: unknown) => boolean | string
  readonly signal?: AbortSignal
  readonly maxSteps?: number
  readonly now?: () => Date
  readonly idFactory?: (prefix: string) => string
  readonly subscribe?: TurnEngineEventSubscriber
  /** Provider reasoning is private by default; only explicitly safe summaries may be published. */
  readonly publishReasoningSummary?: boolean
  readonly budget?: TurnBudgetLimits
  readonly expectedEvidence?: readonly string[]
  readonly businessChecks?: readonly BusinessCheck[]
  readonly noProgressRepeatLimit?: number
  /** Durable state recovered before starting the next fenced execution attempt. */
  readonly resume?: TurnResumeState
  /** Server-classified restart repair for persisted tool calls, applied before another model request. */
  readonly toolCallRecovery?: readonly ToolCallRecovery[]
  readonly steeringMarkerState?: { readonly active: readonly SteeringMarkerPayload[] }
} & Pick<TurnExecutionOptions, "ordinaryObjectiveContextBinding" | "refreshTaskGraphBeforeStep" | "refreshTaskGraphAfterReadyWait" | "refreshTaskGraphAfterPlan" | "recoveredFinalCandidate" | "nativeSemanticProgressMode" | "durableWaitControlReader" | "recoveredWaitControl" | "toolVersionForCall">

export type TurnResumeState = {
  readonly nextOrdinal: number
  readonly stepCount: number
  readonly toolCallCount: number
  readonly finalEvidenceRecoveryUsed?: boolean
  readonly taskGraphDenialProgress?: TaskGraphDenialProgress
  readonly taskGraphRepairRecovery?: import("./task-graph-recovery-resume.js").TaskGraphRecoveryResume
  readonly inputThroughSequence: bigint
  readonly consumedInputIds: readonly string[]
  /** Latest validated same-Turn agenda receipt; private recovery input, never model context. */
  readonly cognitiveAgendaReceipt?: CognitiveAgendaReceipt
  readonly preAgendaStep?: import("./turn-committed-agenda-resume.js").PreAgendaStepResume
  readonly retiredAgendaStep?: import("./turn-retired-agenda-resume.js").RetiredAgendaResume
  /** Root-only server receipt; retryPending survives until the correction model attempt starts. */
  readonly planSchemaRepair?: Readonly<{ sourceStepId: string; sourceStepOrdinal: number; retryPending: boolean }>
  readonly usage: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly estimatedCostUsd: number
  }
}

export type TurnEngineResult = {
  readonly status: "completed" | "waiting_for_dependency" | "waiting_for_approval" | "waiting_for_user" | "interrupted" | "failed"
  readonly stepCount: number
  readonly toolCallCount: number
  readonly waitId?: string
  /** Distinguishes the server-owned budget wait from model-issued Wait tools. */
  readonly waitKind?: "root_budget"
  readonly finalItemId?: string
  /** Server-owned projection of the verified final response for completed turns. */
  readonly finalText?: string
  readonly errorCode?: string
}

export type ModelProfileSnapshot = Pick<ModelCapabilityProfile, "provider" | "model" | "nativeTools" | "structuredOutput" | "streaming" | "continuationCursor">

export { TurnEngineError, toRepositoryJson } from "./turn-engine-output.js"

import type { ModelAdapter } from "@jobcopilot/agent-model"
import type { PolicyRole, RepositoryJsonValue, TenantScope } from "@jobcopilot/agent-protocol"

import type { StepContext, StepContextSnapshot } from "../context/step-context-builder.js"
import type { SteeringMarkerPayload } from "../context/steering-marker.js"
import type { TurnBudgetLimits } from "../budget.js"
import type { BusinessCheck } from "../verifier.js"
import type { DurableWaitControlReader } from "../tools/coordination-types.js"
import type { RecoveredArchivedWaitControl } from "./turn-execution-wait.js"
import type { ToolCallRecovery, TurnEngineToolCall, TurnEngineToolExecutor, TurnEngineStep, TurnResumeState } from "./turn-engine-types.js"
import type { NativeSemanticProgressMode } from "./native-semantic-rejection-ledger.js"
import type { TurnExecutionIdentity, TurnExecutionContextBuilder, TurnExecutionStore, TurnExecutionLifecycle, TurnEngineCompletionGate } from "./turn-execution-types.js"
import type { ChildWaitClaimRecovery, ChildWaitOrphanRecovery } from "../subagents/child-durable-wait-replay.js"
import type { EmptyAnalystCandidateAuthorizer } from "../subagents/task-graph-empty-analyst-candidate.js"

export type ChildToolReplayReceipt = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; taskId: string; attempt: number; stepId: string
  toolCallId: string; toolName: string; input: unknown
  callItem: Readonly<{ id: string; revision: number }>; resultItem: Readonly<{ id: string; revision: number }>
  result: Readonly<{ status: "completed" | "failed"; output: unknown; errorCode: string | null }>
}>
export type ChildWaitReplayReceipt = ChildToolReplayReceipt & Readonly<{
  waitId: string
  source: Readonly<{
    attempt: number; stepId: string; ordinal: number; toolCallId: string; sourceItemId: string
    callItem: Readonly<{ id: string; revision: number }>; resultItem: Readonly<{ id: string; revision: number }>
    input: unknown; persistedResult: Readonly<{ status: "completed"; output: unknown; errorCode: null }>
    continuationStepId?: string; continuationOrdinal?: number
  }>
}>

export type PrepareFinalDependencyWaitInput = Readonly<{
  identity: TurnExecutionIdentity
  step: TurnEngineStep
  context: StepContext
  snapshot: StepContextSnapshot
  /** Engine-owned request-local aliases for model-visible child tool IDs. */
  toolCallAliases?: ReadonlyMap<string, string>
  signal: AbortSignal
}>
export type PrepareFinalDependencyWait = (input: PrepareFinalDependencyWaitInput) =>
  | null | Readonly<{ taskIds: readonly string[] }>
  | Promise<null | Readonly<{ taskIds: readonly string[] }>>

export type TurnExecutionOptions = {
  /** Server-derived persistence requirement, not an execution authorization. */
  readonly ordinaryObjectiveContextBinding?: true
  /** Private recovery marker for a Root batch rejected before any tool dispatch. */
  readonly dependencyWaitBatchRejected?: true
  readonly identity: TurnExecutionIdentity
  readonly scope: TenantScope
  readonly goal: string
  readonly snapshot: StepContextSnapshot
  readonly contextBuilder: TurnExecutionContextBuilder
  readonly preflightDiscoveryPersonaMemory?: (stepIds: readonly string[]) => Promise<void>
  readonly store: TurnExecutionStore
  readonly model: ModelAdapter
  readonly outputSchema?: unknown
  readonly tools: readonly unknown[]
  readonly executeTool: TurnEngineToolExecutor
  readonly rootInputId?: string
  /** Read-only durable root context; never participates in claim/checkpoint state. */
  readonly rootContextInputId?: string
  readonly actorRole?: PolicyRole
  readonly capabilities?: readonly string[]
  readonly validateToolArguments?: (toolName: string, input: unknown) => boolean | string
  /** Exact server-selected version for each fresh model call; legacy callers default to v1. */
  readonly toolVersionForCall?: (toolName: string) => string | undefined
  readonly signal?: AbortSignal
  readonly maxSteps?: number
  readonly now?: () => Date
  readonly idFactory?: (prefix: string) => string
  readonly subscribe?: (event: { id: string; type: string; itemId: string | null; correlationId: string; causationId: string | null; payload: RepositoryJsonValue }) => void | Promise<void>
  readonly publishReasoningSummary?: boolean
  readonly budget?: TurnBudgetLimits
  readonly expectedEvidence?: readonly string[]
  readonly businessChecks?: readonly BusinessCheck[]
  readonly noProgressRepeatLimit?: number
  readonly resume?: TurnResumeState
  readonly toolCallRecovery?: readonly ToolCallRecovery[]
  /** Private, item-backed replay evidence for a child Task; never model context. */
  readonly childToolReplayReceipts?: readonly ChildToolReplayReceipt[]
  /** Separate loader-validated durable-wait proof, never a generic tool receipt. */
  readonly childWaitReplayReceipts?: readonly ChildWaitReplayReceipt[]
  readonly childWaitCallStartKey?: (stepId: string, call: TurnEngineToolCall) => string | undefined
  readonly childWaitCallStarted?: (stepId: string, call: TurnEngineToolCall, eventId: string) => void
  readonly childWaitClaimRecovery?: ChildWaitClaimRecovery
  readonly childWaitOrphanRecovery?: ChildWaitOrphanRecovery
  readonly lifecycle?: TurnExecutionLifecycle
  readonly signalError?: () => Error
  /** Allows a root or child adapter to classify a lost owner without coupling the loop to a lease type. */
  readonly isOwnershipLost?: (error: unknown, signal: AbortSignal) => boolean
  readonly completionGate?: TurnEngineCompletionGate
  /** Owner-scoped handoff for a TaskGraph failure candidate; never marks the task complete. */
  readonly authorizeEmptyAnalystCandidate?: EmptyAnalystCandidateAuthorizer
  readonly nativeSemanticProgressMode?: NativeSemanticProgressMode
  /** Server-restored exact candidate; it is never added to a model request. */
  readonly recoveredFinalCandidate?: string
  /** Canonical replay state used only for server-side marker hydration. */
  readonly steeringMarkerState?: { readonly active: readonly SteeringMarkerPayload[] }
  /** Refresh the owner-scoped TaskGraph before building each planning-enabled Root Step. */
  readonly refreshTaskGraphBeforeStep?: (snapshot: StepContextSnapshot) => Promise<StepContextSnapshot>
  /** Re-read durable TaskGraph state before continuing after an inline-ready agent.wait. */
  readonly refreshTaskGraphAfterReadyWait?: (snapshot: StepContextSnapshot) => Promise<StepContextSnapshot>
  /** Re-read durable TaskGraph state after an accepted agent.plan receipt. */
  readonly refreshTaskGraphAfterPlan?: (snapshot: StepContextSnapshot) => Promise<StepContextSnapshot>
  /** Private, server-authorized child wait targets for a live final candidate. */
  readonly prepareFinalDependencyWait?: PrepareFinalDependencyWait
  readonly durableWaitControlReader?: DurableWaitControlReader
  readonly recoveredWaitControl?: RecoveredArchivedWaitControl
}

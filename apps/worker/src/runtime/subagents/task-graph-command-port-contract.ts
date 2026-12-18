import type { PoolClient } from "pg"
import type { TaskGraphExecutionScope, TaskGraphScheduleInput, TaskGraphScheduleReceipt, TaskGraphScheduledPrepareReceipt } from "./task-graph-schedule-input.js"
import type { TaskGraphDiscoveryRecoveryPage, TaskGraphDiscoveryRecoveryPageRequest } from "./task-graph-discovery-recovery-page-contract.js"
import type { TaskGraphHistoricalDiscoveryPage, TaskGraphHistoricalDiscoveryPageRequest } from "./task-graph-historical-discovery-page-contract.js"
import type { TaskGraphNativeCommandReceipt } from "./task-graph-native-command.js"
import type { TaskGraphNativeCommandInput } from "./task-graph-native-request.js"
import type { TaskGraphResultPage, TaskGraphResultPageRequest } from "./task-graph-result-page-contract.js"
import type { TaskGraphScoutRetirementInput, TaskGraphScoutRetirementResult } from "./task-graph-scout-retirement-contract.js"
import type { ObjectiveTailorCandidateCatalog } from "./objective-tailor-candidate.js"
import type { TaskGraphCurrentState, TaskGraphPlanningCurrentState, TaskGraphReadScope } from "./task-graph-command-port.js"
import type {
  ScheduledGateCompletionProof,
  TaskGraphScheduledGateCompletionInput, TaskGraphScheduledGateInput, TaskGraphScheduledGateResumeInput,
  TaskGraphScheduledGateResumeReceipt, TaskGraphScheduledPrepareInput,
} from "./scheduled-gate-contract.js"
import type {
  ScheduledAuditAppendReceipt, ScheduledAuditCompletionProof, ScheduledAuditInvocationProof, ScheduledAuditResumeContext,
  TaskGraphScheduledAuditCompletionInput, TaskGraphScheduledAuditInput, TaskGraphScheduledAuditInvocationInput, TaskGraphScheduledAuditResumeInput,
} from "./scheduled-audit-contract.js"
import type {
  ScheduledPostGateCompletionProof, ScheduledPostGatePlanningContext, ScheduledPostGateScheduleReceipt,
  TaskGraphScheduledPostGatePlanInput, TaskGraphScheduledPostGatePlanReadInput,
} from "./scheduled-post-gate-contract.js"

export type TaskGraphKeepReconciliationReceipt = Readonly<{ decision: "keep"; revision: number; reconciledInputCount: number }>
export type TaskGraphCommandPort = Readonly<{
  appendAndSchedule(input: TaskGraphScheduleInput): Promise<TaskGraphScheduleReceipt>
  readObjectiveTailorCatalog?(scope: TaskGraphReadScope): Promise<ObjectiveTailorCandidateCatalog | undefined>
  appendObjectiveTailor?(input: Readonly<{ scope: TaskGraphExecutionScope; expectedRevision: number; candidateRef: string }>): Promise<TaskGraphScheduleReceipt>
  /** Scheduled-only same-root append; production callers must fail closed if absent. */
  appendScheduledPrepare?(input: TaskGraphScheduledPrepareInput): Promise<TaskGraphScheduledPrepareReceipt>
  /** Server-only fixed Gate registration; never exposed to model planning. */
  appendScheduledGate?(input: TaskGraphScheduledGateInput): Promise<TaskGraphScheduleReceipt>
  /** Atomic private-answer acknowledgement, Gate requeue, lifecycle, and outbox write. */
  resumeScheduledGateChoice?(input: TaskGraphScheduledGateResumeInput): Promise<TaskGraphScheduledGateResumeReceipt>
  /** Re-loads strict Gate result/history and returns proof only after canonical completion validation. */
  verifyScheduledGateCompletion?(input: TaskGraphScheduledGateCompletionInput): Promise<ScheduledGateCompletionProof | null>
  /** Server-only fixed Audit registration and owner-fenced completion proof. */
  appendScheduledAudit?(input: TaskGraphScheduledAuditInput): Promise<ScheduledAuditAppendReceipt>
  verifyScheduledAuditCompletion?(input: TaskGraphScheduledAuditCompletionInput): Promise<ScheduledAuditCompletionProof | null>
  readScheduledAuditInvocationProof?(input: TaskGraphScheduledAuditInvocationInput): Promise<ScheduledAuditInvocationProof | null>
  readScheduledAuditResumeContext?(input: TaskGraphScheduledAuditResumeInput): Promise<ScheduledAuditResumeContext>
  /** Root-only proof-gated post-Gate plan admission and restart rehydration. */
  appendScheduledPostGatePlan?(input: TaskGraphScheduledPostGatePlanInput): Promise<ScheduledPostGateScheduleReceipt>
  readScheduledPostGatePlanningContext?(input: TaskGraphScheduledPostGatePlanReadInput): Promise<ScheduledPostGatePlanningContext>
  verifyScheduledPostGateCompletion?(input: TaskGraphScheduledPostGatePlanReadInput): Promise<ScheduledPostGateCompletionProof | null>
  appendAndScheduleWithReconciliation?(input: TaskGraphScheduleInput, operation: import("./steering-reconciliation-contract.js").SteeringReconciliationOperation): Promise<TaskGraphScheduleReceipt>
  reconcileSteering?(operation: import("./steering-reconciliation-contract.js").SteeringReconciliationOperation): Promise<TaskGraphKeepReconciliationReceipt>
  /** Native root coordination is optional for legacy ports; production callers must fail closed if absent. */
  appendNativeCoordination?(input: TaskGraphNativeCommandInput): Promise<TaskGraphNativeCommandReceipt>
  readCurrent(scope: TaskGraphReadScope): Promise<TaskGraphCurrentState>
  /** Reads current graph state using a caller-owned transaction and client. */
  readCurrentWithClient?(client: PoolClient, scope: TaskGraphReadScope): Promise<TaskGraphCurrentState>
  /** Root-only planning read with receipt-derived source intent and a private checkpoint for dependency promotion. */
  readCurrentForPlanning?(scope: TaskGraphReadScope): Promise<TaskGraphPlanningCurrentState>
  /** Reads planning provenance using a caller-owned transaction; checkpoint remains private to the context builder. */
  readCurrentForPlanningWithClient?(client: Pick<PoolClient, "query">, scope: TaskGraphReadScope, currentStep?: Readonly<{ stepId: string; attempt: number }>): Promise<TaskGraphPlanningCurrentState>
  /** Reads one bounded advisory page from the current owner-fenced graph. */
  readCurrentResultPage?(scope: TaskGraphReadScope, request: TaskGraphResultPageRequest): Promise<TaskGraphResultPage>
  /** Reads unverified Scout IDs only from a reselected same-session prior Root. */
  readHistoricalDiscoveryPage?(scope: TaskGraphExecutionScope, request: TaskGraphHistoricalDiscoveryPageRequest): Promise<TaskGraphHistoricalDiscoveryPage>
  /** Reads bounded unverified canonical IDs from a failed ordinary Scout under the same owner fence. */
  readCurrentDiscoveryRecoveryPage?(scope: TaskGraphReadScope, request: TaskGraphDiscoveryRecoveryPageRequest): Promise<TaskGraphDiscoveryRecoveryPage>
  /** Private exact-leaf request only; model registration waits for terminal proof integration. */
  requestSupersededScoutRetirement?(input: TaskGraphScoutRetirementInput): Promise<TaskGraphScoutRetirementResult>
}>

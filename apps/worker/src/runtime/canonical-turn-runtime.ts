import type pg from "pg"
import type { PolicyRole } from "@jobcopilot/agent-protocol"
import type { PolicyEngine } from "@jobcopilot/agent-policy"
import { loadWorkerAiConfig, type AiConfig } from "@jobcopilot/shared/llm"
import { createHarnessModelRuntime, type HarnessModelRuntime } from "./harness-model.js"
import { createPgInputClaimStore } from "./context/input-claim-store.js"
import { createCanonicalTurnContextBuilder } from "./canonical-turn-context-builder.js"
import { withObjectiveLastSlotRepairContext } from "./turns/task-graph-last-slot-repair-guidance.js"
import { shouldLoadObjectivePlanningPersonaMemory } from "./canonical-turn-objective-persona-memory.js"
import { type ToolLifecycleSink, type ToolRouter } from "./tools/index.js"
import type { ObjectiveTailorWaveCommandPort, TaskGraphTaskTemplate } from "./subagents/task-graph-command-port.js"
import type { RuntimeToolDefinition, ToolIdempotency } from "./tools/types.js"
import { createPgTurnEngineStore } from "./turns/turn-engine-store.js"
import { objectiveHistoryRuntimeOptions } from "./turns/objective-history-owner-build-intent.js"
import { createToolRouterExecutor } from "./turns/turn-engine-helpers.js"
import { TurnEngine } from "./turns/turn-engine.js"
import { limits } from "./canonical-turn-config.js"
import type { TurnExecutor, TurnExecutionResult } from "./turns/turn-queue.js"
import type { TurnLease } from "./turns/lease.js"
import type { TurnEngineOptions, TurnEngineStore } from "./turns/turn-engine-types.js"
import { loadCanonicalTurnState, type CanonicalTurnState, type CanonicalTurnStateLoadOptions } from "./canonical-turn-state.js"
import { recoverProviderResultUnknown } from "./turns/turn-provider-result-unknown-recovery.js"
import { loadSelectedJobPreparation } from "./selected-job-preparation.js"
import { taskGraphRuntimeForTurn } from "./subagents/task-graph-templates.js"
import { readSelectedJobSourceDigestWithClient } from "./subagents/selected-job-artifact-context.js"
import { AgentTreeManager } from "./subagents/manager.js"
import { PgSubagentTaskStore } from "./subagents/pg-store.js"
import { createPgRootTaskStore, readEnsuredRootTaskLease, type RootTaskStore } from "./subagents/root-task-store.js"
import type { ExecutionOwnerFence } from "./execution-owner.js"
import { finishCanonicalTurnProjections, noopCanonicalExecutionProjection, type CanonicalExecutionProjection } from "./canonical-execution-projection.js"
import { noopCanonicalSessionProjection, type CanonicalSessionProjection } from "./canonical-session-projection.js"
import type { ProductionAgentFlags } from "./production-agent-flags.js"
import { assertCanonicalCoordinationSurface, assertCanonicalQuestionStore, assertCanonicalQuestionSurface, classifyToolCallRecovery, durableLifecycleSink, durablePolicyDecisionRecorder, isNativeQuestionWaitEnabled, isResumableRootResult } from "./turns/canonical-runtime-tool-recovery.js"
import { defaultAuthorization, modelWithUsage, type UsageAuthorizer } from "./canonical-turn-runtime-model.js"
import { selectedJobArtifactCompletionGateWithWitness } from "./selected-job-completion-gate.js"
import { selectedJobArtifactFinalizationGuard } from "./selected-job-finalization-guard.js"
import { createAgentArtifactRepository, findCurrentDraftHeadWithClient, findReviewReceiptWithClient, type AgentArtifactDraftHead, type AgentArtifactDraftHeadScope } from "../db/agent-artifact-repo.js"
import { createTurnBoundaryMemoryPreflight, runTurnBoundaryContextCompaction } from "./context/turn-boundary-compaction-preflight.js"
import { createCanonicalRootToolGuards, interactiveDiscoveryCompletionGate } from "./interactive-discovery-runtime.js"
import { terminalInteractiveDiscoveryShortlist, type InteractiveDiscoveryShortlistProjection } from "./interactive-discovery-contract.js"
import type { SubagentTaskRecord } from "./subagents/types.js"
import { createCanonicalNativeVerificationRuntime, createCanonicalRootCompletionGate, createCanonicalSelectedJobCompletion, createCanonicalTurnTerminalGuard, loadNativeVerificationRootContext, prepareNativeVerificationRootContext, type NativeVerificationRuntime } from "./canonical-turn-native-verification-runtime.js"
import { configureNativeSemanticProgress } from "./canonical-turn-native-semantic-rejection.js"
import { createCanonicalScheduledDraftRuntime } from "./scheduled-draft-runtime.js"
import { type ScheduledAutomationPipelineBridgeResult, type ScheduledAutomationPipelineBridgeScope } from "./subagents/scheduled-automation-pipeline-bridge.js"
import { type ScheduledPipelineCandidateStore } from "./subagents/scheduled-pipeline-candidate-store.js"
import { createCanonicalTurnScheduledPipeline } from "./canonical-turn-scheduled-pipeline.js"
import { prepareCanonicalTurnSetup, record, taskGraphDenialCheckpointReader, turnStoreForInteractiveDiscovery } from "./canonical-turn-runtime-turn-setup.js"
import { canonicalTurnExecutionResult } from "./canonical-turn-runtime-result.js"
import { createCanonicalSelectedJobBatchRuntime, prepareCanonicalSelectedJobBatchRuntime, scopeSelectedJobBatchRootState } from "./canonical-selected-job-batch-runtime.js"
import { createCanonicalObjectiveTailorRuntime } from "./objective-tailor-runtime.js"
import type { TurnEngineQueryClient } from "./turns/turn-engine-owner-sql.js"
import type { TurnQuestionStore } from "./turns/turn-question-contract.js"
export { durableLifecycleSink } from "./turns/canonical-runtime-tool-recovery.js"; export type { UsageAuthorization } from "./canonical-turn-runtime-model.js"
export type CanonicalTurnRuntimeOptions = {
  readonly workerId: string
  /** One server-owned activation contract for production route capabilities. */ readonly productionFlags?: ProductionAgentFlags
  readonly consumeWaitOutcomes?: boolean
  /** Server-derived production gate; user policy cannot enable coordination. */ readonly coordinationEnabled?: boolean; /** Explicit trusted adapter seam for the native question wait contract. */ readonly nativeQuestionWaitEnabled?: boolean
  readonly stateLoader?: (pool: Pick<pg.Pool, "connect">, lease: TurnLease, now?: Date, options?: CanonicalTurnStateLoadOptions) => Promise<CanonicalTurnState>
  /** Server-owned prep-loader test seams; production uses lease-fenced database loaders. */ readonly selectedJobPreparationLoader?: typeof loadSelectedJobPreparation; readonly applicationFillPreparationLoader?: Parameters<typeof taskGraphRuntimeForTurn>[0]["applicationFillPreparationLoader"]
  /** Test seam for the persisted artifact-head read; production uses the artifact repository. */ readonly selectedJobArtifactHeadReader?: (scope: AgentArtifactDraftHeadScope) => Promise<AgentArtifactDraftHead | null>
  /** Test seam for reloading the server-selected source digest at Turn completion. */ readonly selectedJobSourceDigestLoader?: (userId: string, jobId: string) => Promise<string | null>
  /** Test seam for rebuilding the shortlist from persisted owner-scoped child results and observations. */
  readonly interactiveDiscoveryShortlistLoader?: (input: { readonly pool: Pick<pg.Pool, "connect">; readonly lease: TurnLease; readonly root: Pick<SubagentTaskRecord, "id" | "attemptCount"> }) => Promise<InteractiveDiscoveryShortlistProjection | undefined>
  readonly modelRuntimeFactory?: (input: { userId: string; config?: AiConfig; state: Omit<CanonicalTurnState, "turnInput"> }) => Promise<HarnessModelRuntime> | HarnessModelRuntime
  readonly authorizeUsage?: UsageAuthorizer
  /** Server-owned scheduler and trusted template registry; model input never supplies its task/tenant fence. */
  readonly taskGraphCommandPort?: ObjectiveTailorWaveCommandPort
  /** Focused caller seam; production defaults to the PostgreSQL-backed verifier runtime. */
  readonly nativeVerificationFactory?: (pool: pg.Pool) => NativeVerificationRuntime
  readonly taskGraphTemplates?: Readonly<Record<string, TaskGraphTaskTemplate>>
  readonly toolRuntimeFactory?: (input: { pool: pg.Pool; policy: PolicyEngine; manager: AgentTreeManager; state: CanonicalTurnState }) => { registry: { list(capabilities?: readonly string[]): readonly unknown[]; resolve(name: string, version: string): { readonly idempotency: ToolIdempotency }; validateArguments(name: string, input: unknown, version?: string): true | string; register?(definition: RuntimeToolDefinition): void }; router: ToolRouter }
  readonly manager?: AgentTreeManager
  readonly rootTaskStore?: RootTaskStore
  readonly turnEngineStoreFactory?: (pool: pg.Pool, terminalGuard?: Parameters<typeof createPgTurnEngineStore>[1]) => TurnEngineStore
  /** Process-local opt-in. Certified reads require the native context and terminal paths. */
  readonly privateTerminalHistoryMaintenance?: true | "certified" | "certified-explicit"
  readonly privateObjectiveHistoryBuildIntent?: true | "explicit-v3"
  readonly turnBoundaryCompactionRunner?: (input: Parameters<typeof runTurnBoundaryContextCompaction>[0]) => Promise<{ readonly status: string }>
  readonly contextBuilderFactory?: (input: { pool: pg.Pool; scope: { userId: string } }) => TurnEngineOptions["contextBuilder"]
  readonly lifecycleSinkFactory?: (input: { lease: TurnLease; store: TurnEngineStore; owner: ExecutionOwnerFence }) => ToolLifecycleSink
  /** Test seams for the scheduled-only, persisted-evidence handoff. */ readonly scheduledPipelineBridge?: (scope: ScheduledAutomationPipelineBridgeScope) => Promise<ScheduledAutomationPipelineBridgeResult>; readonly scheduledPipelineFetch?: typeof fetch
  readonly scheduledPipelineCandidateStoreFactory?: (input: { pool: Pick<pg.Pool, "connect">; eventStore: Pick<TurnEngineStore, "appendEvent"> }) => ScheduledPipelineCandidateStore
  /** Optional server-owned automation control projection; ordinary sessions are ignored by its SQL scope. */
  readonly executionProjection?: CanonicalExecutionProjection
  /** Optional server-owned automation session projection; ordinary sessions are ignored by its SQL scope. */
  readonly sessionProjection?: CanonicalSessionProjection
  readonly now?: () => Date
}
export async function createCanonicalTurnRuntime(pool: pg.Pool, options: CanonicalTurnRuntimeOptions) {
  if (!options.workerId.trim()) throw new TypeError("workerId must be non-empty")
  const { productionFlags, turnEngineStoreFactory, contextBuilderFactory } = options
  const { crossSessionRootTaskHistoryEnabled, terminalLocatorOptions, turnStoreOptions, certifiedObjectiveSnapshot } = objectiveHistoryRuntimeOptions(options)
  const now = options.now ?? (() => new Date())
  const manager = options.manager ?? new AgentTreeManager(new PgSubagentTaskStore(pool), { now })
  const rootTasks = options.rootTaskStore ?? createPgRootTaskStore(pool)
  const artifactRepository = createAgentArtifactRepository(pool)
  const executionProjection = options.executionProjection ?? noopCanonicalExecutionProjection
  const sessionProjection = options.sessionProjection ?? noopCanonicalSessionProjection
  const scheduledPipeline = createCanonicalTurnScheduledPipeline(pool, {
    ...(options.taskGraphCommandPort ? { commandPort: options.taskGraphCommandPort } : {}),
    ...(options.scheduledPipelineBridge ? { bridge: options.scheduledPipelineBridge } : {}),
    ...(options.scheduledPipelineFetch ? { fetcher: options.scheduledPipelineFetch } : {}),
    ...(options.scheduledPipelineCandidateStoreFactory ? { candidateStoreFactory: options.scheduledPipelineCandidateStoreFactory } : {}),
  })
  const reconcileTerminal = options.executionProjection || options.sessionProjection ? rootTasks.reconcileTerminal : undefined; const consumeWaitOutcomes = productionFlags?.consumeWaitOutcomes ?? options.consumeWaitOutcomes === true
  const coordinationEnabled = productionFlags?.coordinationEnabled ?? options.coordinationEnabled === true; const childExecutionEnabled = productionFlags?.childExecutionEnabled ?? coordinationEnabled
  if (coordinationEnabled && !childExecutionEnabled) throw new Error("coordination_requires_child_execution")
  let closed = false
  const execute: TurnExecutor = async ({ lease, signal }): Promise<TurnExecutionResult> => {
    if (closed) throw new Error("canonical_runtime_closed")
    const terminal = await reconcileTerminal?.({ lease, now: now() })
    // A woke Turn may carry a prior waiting result until ensure() rebinds it; only durable terminal results short-circuit.
    if (terminal && !isResumableRootResult(terminal.result)) {
      await finishCanonicalTurnProjections(executionProjection, sessionProjection, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId },
        { status: terminal.result.status, errorCode: terminal.result.summary })
      return terminal.result
    }
    const unknownProviderResult = await recoverProviderResultUnknown(pool, lease, now())
    if (unknownProviderResult) {
      await finishCanonicalTurnProjections(executionProjection, sessionProjection, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId },
        { status: "failed", errorCode: unknownProviderResult.errorCode })
      return { status: "failed", summary: unknownProviderResult.errorCode }
    }
    const setup = await prepareCanonicalTurnSetup({ pool, lease, signal, now, options, manager, rootTasks, executionProjection, sessionProjection, coordinationEnabled, childExecutionEnabled, consumeWaitOutcomes, batchCompletionGate: createCanonicalSelectedJobBatchRuntime })
    if ("earlyResult" in setup) return setup.earlyResult
    const refreshedLease = readEnsuredRootTaskLease(setup.root, lease)
    if (refreshedLease) lease = refreshedLease
    const { interactiveDiscoveryMode, objectiveTaskGraphMode, taskGraphPlanningEnabled, selectedJobMode, objectiveTailorToolVersion, selectedJobBatch, scheduledDraftMode, selectedJobPreparation,
      turnCoordination, nativeQuestionWaitEnabled, toolCapabilities, lifecycle, toolRuntime, rootTools, root, durableWaitPort } = setup
    let { state, runtime: batchRuntime } = prepareCanonicalSelectedJobBatchRuntime({ pool, lease, root, state: setup.state, selectedJobBatch, commandPort: options.taskGraphCommandPort, rootTasks, now })
    const selectedJobRootMode = selectedJobMode || Boolean(selectedJobBatch)
    let acceptedGraphWitness: Extract<Awaited<ReturnType<typeof selectedJobArtifactCompletionGateWithWitness>>, { ok: true }>['witness'] | undefined
    const nativeVerification = createCanonicalNativeVerificationRuntime({
      pool, factory: options.nativeVerificationFactory, coordination: turnCoordination, durableWaitPort,
      enabled: taskGraphPlanningEnabled,
    })
    const nativeRootContext = await loadNativeVerificationRootContext({ state, selectedJobMode: selectedJobRootMode, taskGraphPlanningEnabled, nativeVerification, refreshTaskGraph: turnCoordination.refresh })
    const selectedJobCompletion = selectedJobMode ? createCanonicalSelectedJobCompletion({
      pool, commandPort: options.taskGraphCommandPort, lease, root, selectedJobId: selectedJobPreparation?.jobId,
      artifactRepository, draftHeadReader: options.selectedJobArtifactHeadReader, sourceDigestLoader: options.selectedJobSourceDigestLoader,
      accept: witness => { acceptedGraphWitness = witness },
    }) : undefined
    const scheduledDraftRuntime = scheduledDraftMode && !selectedJobMode ? createCanonicalScheduledDraftRuntime({
      pool, commandPort: options.taskGraphCommandPort, lease, root, artifactRepository, draftHeadReader: options.selectedJobArtifactHeadReader, sourceDigestLoader: options.selectedJobSourceDigestLoader,
    }) : undefined
    const objectiveTailorRuntime = objectiveTaskGraphMode ? createCanonicalObjectiveTailorRuntime({ pool, commandPort: options.taskGraphCommandPort, lease, root }) : undefined
    const terminalGuard = createCanonicalTurnTerminalGuard({
      enabled: selectedJobMode || objectiveTaskGraphMode || !!rootTasks.checkCompletion || taskGraphPlanningEnabled, nativeVerification,
      checkRootGraph: rootTasks.checkCompletion || taskGraphPlanningEnabled ? async (client, nativeVerificationPassed, terminalAdmission) => batchRuntime
        ? batchRuntime.checkTerminal(client, nativeVerificationPassed)
        : rootTasks.checkCompletion?.({ lease, rootTaskId: root.id, now: now(), taskGraphVerification: true,
          nativeVerificationPassed, client, requireTaskGraph: objectiveTaskGraphMode, terminalAdmission }) : undefined,
      finalizeSelectedJob: selectedJobMode ? client => selectedJobArtifactFinalizationGuard({ client, commandPort: options.taskGraphCommandPort, lease, root, selectedJobId: selectedJobPreparation?.jobId, acceptedGraphWitness,
        readCurrentDraftHead: findCurrentDraftHeadWithClient, readCurrentSourceDigest: (queryClient, scope) => readSelectedJobSourceDigestWithClient(queryClient, scope.userId, scope.jobId), readCurrentReviewReceipt: findReviewReceiptWithClient,
      }) : scheduledDraftRuntime ? client => scheduledDraftRuntime.finalize(client) : objectiveTailorRuntime ? client => objectiveTailorRuntime.finalize(client) : undefined,
    })
    let atomicNoProgressCommitted = false
    const rawTurnStore = turnEngineStoreFactory?.call(options, pool, terminalGuard) ?? createPgTurnEngineStore(pool, terminalGuard,
      turnStoreOptions(objectiveTaskGraphMode && taskGraphPlanningEnabled && state.source === "user" && !selectedJobRootMode && !scheduledDraftMode))
    const baseTurnStore: TurnEngineStore = { ...rawTurnStore, recordFinalResponse: async input => {
      const result = await rawTurnStore.recordFinalResponse(input)
      if (input.noProgress && result?.status === "no_progress") atomicNoProgressCommitted = true
      return result
    } }
    assertCanonicalQuestionStore(baseTurnStore, nativeQuestionWaitEnabled)
    let acceptedDiscoveryShortlist: InteractiveDiscoveryShortlistProjection | undefined
    let discoveryFailureCode: "discovery_runtime_unavailable" | "discovery_runtime_failed" = "discovery_runtime_failed"
    const turnStore = turnStoreForInteractiveDiscovery(baseTurnStore, interactiveDiscoveryMode, () => acceptedDiscoveryShortlist)
    const { owner, mode: nativeSemanticProgressMode } = await configureNativeSemanticProgress({ taskId: root.id, lease, store: turnStore, nativeVerification, featureEnabled: productionFlags?.nativeSemanticProgressMemoryEnabled === true, taskGraphPlanningEnabled, now: now() })
    const scheduledCandidateStore = scheduledPipeline.createCandidateStore(turnStore)
    const scheduledPipelineOwner = scheduledPipeline.owner({ taskGraphPlanningEnabled, state, lease, root })
    const recoveredScheduledCandidate = await scheduledPipeline.readCandidate({ store: scheduledCandidateStore, owner: scheduledPipelineOwner, executionOwner: owner })
    lifecycle.owner = { kind: "turn", taskId: root.id, lease }
    lifecycle.sink = options.lifecycleSinkFactory?.({ lease, store: turnStore, owner }) ?? durableLifecycleSink(turnStore, owner)
    lifecycle.policyDecisionRecorder = durablePolicyDecisionRecorder(turnStore, owner, root.attemptCount)
    const config = options.modelRuntimeFactory ? undefined : await loadWorkerAiConfig(lease.userId)
    const { turnInput: internalTurnInput, ...modelState } = state; void internalTurnInput
    const modelRuntime = await (options.modelRuntimeFactory?.({ userId: lease.userId, config, state: modelState }) ?? createHarnessModelRuntime({ primary: config, fallbacks: [], allowEnvironmentFallbacks: false }))
    const authorize = options.authorizeUsage ?? defaultAuthorization
    const model = modelWithUsage(modelRuntime, lease, authorize)
    const discoveryPersonaMemoryEnabled = state.source === "user" && state.automationRunMode !== "scheduled" && interactiveDiscoveryMode && taskGraphPlanningEnabled && !selectedJobRootMode
    const objectivePlanningPersonaMemoryEnabled = shouldLoadObjectivePlanningPersonaMemory({ ordinaryObjectiveContextBinding: state.ordinaryObjectiveContextBinding === true, source: state.source, automationRunMode: state.automationRunMode, taskGraphPlanningEnabled, objectiveTaskGraphMode, interactiveDiscoveryMode, selectedJobMode: selectedJobRootMode, scheduledDraftMode })
    const preparedContext = await prepareNativeVerificationRootContext({
      state, selectedJobMode: selectedJobRootMode, taskGraphPlanningEnabled, ...nativeRootContext,
      ...(recoveredScheduledCandidate === undefined ? {} : { nativeRecovery: { ...nativeRootContext.nativeRecovery, candidateText: recoveredScheduledCandidate?.candidateText } }),
      refreshTaskGraph: turnCoordination.refresh,
      preflight: createTurnBoundaryMemoryPreflight({
        enabled: productionFlags?.turnBoundaryCompactionEnabled === true && !state.recoveredWaitControl, signal,
        pool, scope: state.scope, owner, lease, rootTaskId: root.id, rootAttemptCount: root.attemptCount,
        taskGraphCommandPort: options.taskGraphCommandPort, discoveryPersonaMemoryEnabled, objectivePlanningPersonaMemoryEnabled, model,
        runner: options.turnBoundaryCompactionRunner,
        reload: async () => { const loaded = await (options.stateLoader?.(pool, lease, now(), { consumeWaitOutcomes: false, durableWaitControlReader: durableWaitPort }) ?? loadCanonicalTurnState(pool, lease, now(), { consumeWaitOutcomes: false, durableWaitControlReader: durableWaitPort })); return selectedJobBatch ? scopeSelectedJobBatchRootState(loaded, selectedJobBatch.binding.selectedJobIds) : loaded },
      }),
    })
    state = preparedContext.state
    const nativeRecovery = preparedContext.nativeRecovery, recoveredFinalCandidate = recoveredScheduledCandidate === null ? undefined : recoveredScheduledCandidate?.candidateText ?? nativeRecovery.candidateText
    const modelSnapshot = preparedContext.modelSnapshot
    const routeTool = createToolRouterExecutor(toolRuntime.router)
    const rootToolGuards = createCanonicalRootToolGuards({ interactiveDiscoveryMode, selectedJobMode: selectedJobRootMode, objectiveTaskGraphMode: objectiveTaskGraphMode || Boolean(selectedJobBatch), objectiveRootTools: rootTools, routeTool, validateArguments: (name, args, version) => toolRuntime.registry.validateArguments(name, args, version) })
    const contextBuilder = withObjectiveLastSlotRepairContext(createCanonicalTurnContextBuilder({
      pool, store: createPgInputClaimStore(pool, state.scope), baseBuilder: contextBuilderFactory?.call(options, { pool, scope: state.scope }), scope: state.scope, lease,
      rootTaskId: root.id, rootAttemptCount: root.attemptCount, rootInputId: state.rootInputId,
      turnInput: state.turnInput, rootTaskObjective: { goal: root.goal, successCriteria: root.successCriteria },
      taskGraphTemplateRoles: setup.taskGraphTemplateRoles,
      planningEnabled: taskGraphPlanningEnabled, selectedJobMode: selectedJobRootMode, objectiveTaskGraphMode, discoveryPersonaMemoryEnabled, objectivePlanningPersonaMemoryEnabled,
      readObjectiveTailorCatalog: productionFlags?.objectiveTailorEnabled === true ? options.taskGraphCommandPort?.readObjectiveTailorCatalog?.bind(options.taskGraphCommandPort) : undefined,
      readObjectiveTailorWaveCatalog: productionFlags?.objectiveTailorWavesEnabled === true ? options.taskGraphCommandPort?.readObjectiveTailorWaveCatalog?.bind(options.taskGraphCommandPort) : undefined,
      objectiveTailorToolVersion,
      certifiedObjectiveSnapshot,
      crossSessionRootTaskHistoryEnabled: crossSessionRootTaskHistoryEnabled && taskGraphPlanningEnabled && !selectedJobRootMode,
      objectiveHistoryIndexEnabled: productionFlags?.objectiveHistoryIndexEnabled === true && taskGraphPlanningEnabled && !selectedJobRootMode,
      selectedJobMemories: state.selectedJobMemories, selectedJobId: selectedJobPreparation?.jobId,
    }), objectiveTaskGraphMode && taskGraphPlanningEnabled && state.source === "user" && state.automationRunMode === undefined && !selectedJobRootMode && !scheduledDraftMode ? root.id : undefined)
    const actorRole = (record(state.toolPolicySnapshot).role as PolicyRole | undefined) ?? "orchestrator"
    let webOwnsExecution = false
    const rootCompletionGate = scheduledPipeline.attachCompletion({ gate: createCanonicalRootCompletionGate({
      enabled: !!rootTasks.checkCompletion || selectedJobMode || interactiveDiscoveryMode || objectiveTaskGraphMode || taskGraphPlanningEnabled, nativeVerification,
      onCandidateStart: () => { acceptedGraphWitness = undefined; scheduledDraftRuntime?.clear(); objectiveTailorRuntime?.clear(); batchRuntime?.clear() },
      checkChildren: () => batchRuntime ? batchRuntime.checkCandidate(nativeVerification.accepted()) : rootTasks.checkCompletion?.({ lease, rootTaskId: root.id, now: now(), taskGraphVerification: true, nativeVerificationPassed: nativeVerification.accepted(), requireTaskGraph: objectiveTaskGraphMode }),
      readTaskGraphDenialCheckpoint: taskGraphDenialCheckpointReader({ enabled: taskGraphPlanningEnabled, rootTasks, lease, rootTaskId: root.id, now }),
      interactiveDiscovery: interactiveDiscoveryMode ? () => interactiveDiscoveryCompletionGate({ pool, lease, root, load: options.interactiveDiscoveryShortlistLoader, accept: shortlist => { acceptedDiscoveryShortlist = shortlist }, markUnavailable: () => { discoveryFailureCode = "discovery_runtime_unavailable" } }) : undefined,
      selectedJobMode, selectedJobCompletion: selectedJobCompletion ?? (scheduledDraftRuntime ? () => scheduledDraftRuntime.complete() : objectiveTailorRuntime ? () => objectiveTailorRuntime.complete() : undefined),
    }), owner: scheduledPipelineOwner, onWebAccepted: () => { webOwnsExecution = true },
      candidateStore: scheduledCandidateStore, rootAttemptCount: scheduledPipelineOwner?.rootAttemptCount ?? 1,
      waitPort: durableWaitPort,
      questionStore: turnStore as TurnEngineStore & Partial<TurnQuestionStore>, nativeQuestionWaitEnabled,
      ...(recoveredScheduledCandidate ? { recoveredCandidate: recoveredScheduledCandidate } : {}) })
    const engine = new TurnEngine({
      lease, scope: state.scope, goal: state.goal, snapshot: modelSnapshot, contextBuilder,
      ...(contextBuilder.preflightDiscoveryPersonaMemory ? { preflightDiscoveryPersonaMemory: contextBuilder.preflightDiscoveryPersonaMemory } : {}),
      store: turnStore, model, tools: rootTools, ...rootToolGuards,
      rootInputId: state.rootInputId, rootTaskId: root.id, taskId: root.id,
      actorRole, capabilities: toolCapabilities, signal, ...(state.ordinaryObjectiveContextBinding ? { ordinaryObjectiveContextBinding: true as const } : {}),
      nativeSemanticProgressMode,
      budget: limits(state.budgetSnapshot), resume: state.resume, now, publishReasoningSummary: false,
      steeringMarkerState: { active: state.steeringMarkers?.active ?? [] }, ...(taskGraphPlanningEnabled ? { refreshTaskGraphBeforeStep: turnCoordination.refresh, refreshTaskGraphAfterReadyWait: turnCoordination.refresh, refreshTaskGraphAfterPlan: turnCoordination.refresh } : {}),
      durableWaitControlReader: durableWaitPort, ...(state.recoveredWaitControl ? { recoveredWaitControl: state.recoveredWaitControl } : {}),
      ...(recoveredFinalCandidate !== undefined ? { recoveredFinalCandidate } : {}),
      ...(state.pendingToolCalls?.length ? { toolCallRecovery: classifyToolCallRecovery(state.pendingToolCalls, (name, version) => toolRuntime.registry.resolve(name, version)) } : {}),
      completionGate: rootCompletionGate,
    })
    await executionProjection.start({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId })
    await sessionProjection.start({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId })
    const result = await engine.run(); const discoveryShortlist = interactiveDiscoveryMode ? terminalInteractiveDiscoveryShortlist(result.status, acceptedDiscoveryShortlist, discoveryFailureCode) : undefined
    if (!atomicNoProgressCommitted && !(state.ordinaryObjectiveContextBinding && result.errorCode === "provider_result_unknown")) await rootTasks.finish({ lease, rootTaskId: root.id, result, ...(discoveryShortlist ? { metadata: { interactiveDiscoveryShortlist: discoveryShortlist } } : {}), now: now() }) // Root finalizes before projections so retry can reconcile projection failures.
    if (!webOwnsExecution) await executionProjection.finish({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, result }); await sessionProjection.finish({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, result })
    return canonicalTurnExecutionResult(result)
  }
  return { execute, manager, childExecutionEnabled, coordinationEnabled, ...(terminalLocatorOptions ? { terminalLocatorOptions } : {}), async close() { closed = true } }
}

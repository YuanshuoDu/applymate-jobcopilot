import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, TurnIntentSchema, validate, type TenantScope } from "@jobcopilot/agent-protocol"
import type { TurnEngineOptions } from "./turns/turn-engine-types.js"
import type { TurnLease } from "./turns/lease.js"
import { executionOwnerFence, type ExecutionOwnerFence } from "./execution-owner.js"
import { readCurrentRootBudget, type CurrentRootBudgetObservation } from "./turns/turn-engine-root-budget.js"
import type { InputClaimStore } from "./context/input-claim-store.js"
import { createPgContextOwnerFence, StepContextBuilder, type ContextBlock, type StepContextRequest } from "./context/step-context-builder.js"
import type { HydrationScope } from "./context/steering-reconciliation-context.js"
import { injectSelectedJobMemory, type SelectedJobMemoryRecord } from "./context/selected-job-memory.js"
import { createPgDirectSelectedJobHistoryStore } from "./context/selected-job-history-direct-store.js"
import { createPgDirectRootTaskHistoryStore } from "./context/root-task-history-direct-store.js"
import { appendObjectiveTailorCandidateCatalog, selectedJobSnapshot } from "./canonical-turn-task-graph-context.js"
import type { ObjectiveTailorCandidateCatalog } from "./subagents/objective-tailor-candidate.js"
import type { ObjectiveTailorToolVersion } from "./canonical-turn-objective-tailor-mode.js"
import { appendObjectiveTailorWaveCandidateCatalog } from "./canonical-turn-objective-tailor-wave-context.js"
import type { ObjectiveTailorWaveCandidateCatalog } from "./subagents/objective-tailor-candidate-v2.js"
import type { TaskGraphReadScope } from "./subagents/task-graph-command-port.js"
import type { StepContextSnapshot } from "./context/step-context-builder.js"
import {
  projectRootTaskGoalCriteria, rootTaskVerificationRequirementsObservation, rootTaskSponsorshipTargetCountryObservation,
  ROOT_TASK_VERIFICATION_REQUIREMENTS_OBSERVATION_ID, ROOT_TASK_SPONSORSHIP_TARGET_COUNTRY_OBSERVATION_ID, type RootTaskGoalObjective,
} from "./context/root-task-goal-criteria-context.js"
import { resolveRootTaskVerificationRequirements } from "./context/root-task-objective.js"
import { taskGraphObjectiveProgressObservation, TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID } from "./context/task-graph-objective-progress.js"
import {
  appendCanonicalSelectedJobHistory, appendCanonicalSelectedJobHistoryOutcomes,
  type DirectSelectedJobHistoryReader, type SelectedJobHistoryReader,
} from "./canonical-turn-selected-job-history.js"
import { appendCanonicalRootTaskHistory, buildCanonicalRootTaskHistoryContext, withoutCallerSearchFootprints,
  type DirectRootTaskHistoryReader } from "./canonical-turn-root-task-history.js"
import { rootTaskHistoryObjectiveDigest } from "./context/root-task-history-fence.js"
import { loadOrCreateDiscoveryPersonaSnapshot } from "./context/discovery-persona-facts-pg.js"
import { discoveryPersonaContextBlocks } from "./context/discovery-persona-context-blocks.js"
import { appendCanonicalPersonaContextBlocks, objectivePlanningPersonaBlocksForStep, preflightObjectivePlanningPersonaReplay } from "./canonical-turn-objective-persona-memory.js"
import { TurnEngineError } from "./turns/turn-engine-output.js"
import { TurnLeaseError } from "./turns/lease.js"
import { readPrivateSponsorshipContext } from "./subagents/sponsorship-private-context-reader.js"
import { canonicalizeStepContextWithPrivateFallback, hasSponsorshipWaitHint, withPrivateSponsorshipContext } from "./subagents/sponsorship-private-context-projection.js"
import { TurnStateRefreshRetryError } from "./turns/turn-execution-question.js"

type ContextBuilder = TurnEngineOptions["contextBuilder"]
type BaseBuilder = Pick<ContextBuilder, "build"> & {
  buildInTransaction?: (transaction: import("./context/input-claim-store.js").InputClaimTransaction, request: StepContextRequest) => Promise<import("./context/step-context-builder.js").StepContext>
}

type Input = Readonly<{
  pool: Pick<pg.Pool, "connect">
  store: InputClaimStore
  baseBuilder?: BaseBuilder
  scope: TenantScope
  lease: TurnLease
  rootTaskId: string
  rootAttemptCount: number
  rootInputId?: string
  turnInput?: unknown
  rootTaskObjective?: RootTaskGoalObjective
  taskGraphTemplateRoles?: Readonly<Record<string, string>>
  planningEnabled: boolean
  selectedJobMode: boolean
  objectiveTaskGraphMode?: boolean
  objectiveTailorToolVersion?: ObjectiveTailorToolVersion
  readObjectiveTailorCatalog?: (scope: TaskGraphReadScope) => Promise<ObjectiveTailorCandidateCatalog | undefined>
  readObjectiveTailorWaveCatalog?: (scope: TaskGraphReadScope) => Promise<ObjectiveTailorWaveCandidateCatalog | undefined>
  discoveryPersonaMemoryEnabled?: boolean
  objectivePlanningPersonaMemoryEnabled?: boolean
  selectedJobMemories?: readonly SelectedJobMemoryRecord[]
  selectedJobId?: string
  selectedJobDirectHistoryReader?: DirectSelectedJobHistoryReader
  /** Explicit adapter for callers that still supply compaction-captured records. Production uses the direct source reader. */
  selectedJobHistoryReader?: SelectedJobHistoryReader
  rootTaskHistoryDirectReader?: DirectRootTaskHistoryReader
  certifiedObjectiveSnapshot?: boolean | "certified-explicit"
  crossSessionRootTaskHistoryEnabled?: boolean
  objectiveHistoryIndexEnabled?: boolean
  currentRootBudgetReader?: (owner: ExecutionOwnerFence) => Promise<CurrentRootBudgetObservation>
}>

const CURRENT_BUDGET_OBSERVATION_ID = "turn-budget-current"
function isCurrentBudgetObservation(value: unknown): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && (value as { kind?: unknown }).kind === "turn_budget_current"
}

export function canonicalSteeringHydrationScope(input: Pick<Input, "planningEnabled" | "scope" | "lease" | "rootTaskId" | "rootAttemptCount" | "rootInputId">): HydrationScope | undefined {
  if (!input.planningEnabled) return undefined
  return {
    userId: input.scope.userId, sessionId: input.lease.sessionId, turnId: input.lease.turnId,
    rootTaskId: input.rootTaskId, parentTaskId: input.rootTaskId,
    turnLeaseOwner: input.lease.ownerId, turnLeaseVersion: input.lease.leaseVersion,
    parentLeaseOwner: input.lease.ownerId, parentAttemptCount: input.rootAttemptCount,
    rootInputId: input.rootInputId ?? null,
  }
}

export function createCanonicalTurnContextBuilder(input: Input): ContextBuilder {
  const objectiveTailorCatalogReader = input.objectiveTailorToolVersion === "1" && input.objectiveTaskGraphMode === true && input.planningEnabled && !input.selectedJobMode
    && hasObjectiveTaskGraphIntent(input.turnInput) ? input.readObjectiveTailorCatalog : undefined
  const objectiveTailorWaveCatalogReader = input.objectiveTailorToolVersion === "2" && input.objectiveTaskGraphMode === true && input.planningEnabled && !input.selectedJobMode
    && hasObjectiveTaskGraphIntent(input.turnInput) ? input.readObjectiveTailorWaveCatalog : undefined
  const reconciliationScope = canonicalSteeringHydrationScope(input)
  const discoveryMemoryEnabled = input.discoveryPersonaMemoryEnabled === true && input.planningEnabled && !input.selectedJobMode
  const objectiveMemoryEnabled = input.objectivePlanningPersonaMemoryEnabled === true && input.planningEnabled
    && input.objectiveTaskGraphMode === true && !input.selectedJobMode
  const loadDiscoveryPersonaMemory = async (stepId: string) => {
    let memory: Awaited<ReturnType<typeof loadOrCreateDiscoveryPersonaSnapshot>>
    try {
      memory = await loadOrCreateDiscoveryPersonaSnapshot(input.pool, { scope: input.scope, lease: input.lease,
        rootTaskId: input.rootTaskId, rootAttemptCount: input.rootAttemptCount, stepId })
    } catch (error: unknown) {
      if (error instanceof TurnLeaseError || error instanceof TurnEngineError) throw error
      throw new TurnEngineError("persistence_conflict", "Discovery memory could not be verified; start a new Turn.")
    }
    if (memory.kind === "overflow") throw new TurnEngineError("discovery_memory_overflow",
      "Confirmed Persona facts exceed the discovery memory limit. Narrow the facts shared for discovery in Persona settings, then start a new Turn.")
    return memory
  }
  const base = input.baseBuilder ?? new StepContextBuilder(
    input.store,
    createPgContextOwnerFence(input.pool),
    undefined,
    reconciliationScope,
  )
  const directHistoryReader = input.selectedJobMode
    ? input.selectedJobDirectHistoryReader ?? (input.selectedJobHistoryReader ? undefined : createPgDirectSelectedJobHistoryStore(input.pool))
    : undefined
  const mode = input.certifiedObjectiveSnapshot
  const explicit = mode === "certified-explicit"
  if (explicit && (input.baseBuilder || input.rootTaskHistoryDirectReader))
    throw new TypeError("certified_history_requires_native_runtime_and_cross_session_history")
  const certified = (mode === true || explicit) && input.crossSessionRootTaskHistoryEnabled === true && !input.baseBuilder
  const rootTaskHistoryReader = input.planningEnabled && !input.selectedJobMode
    ? input.rootTaskHistoryDirectReader ?? (certified
      ? createPgDirectRootTaskHistoryStore(input.pool, { certifiedObjectiveSnapshot: mode })
      : createPgDirectRootTaskHistoryStore(input.pool))
    : undefined
  return {
    objectiveProgressGoalRevision: () => input.rootTaskObjective
      ? rootTaskHistoryObjectiveDigest(input.turnInput, { goal: input.rootTaskObjective.goal, successCriteria: input.rootTaskObjective.successCriteria }) : undefined,
    build: async request => {
      let snapshot: StepContextSnapshot = appendObjectiveTailorWaveCandidateCatalog(
        appendObjectiveTailorCandidateCatalog(withoutCallerSearchFootprints(request.snapshot), undefined, undefined), undefined, undefined)
      if (input.selectedJobMode) {
        snapshot = injectSelectedJobMemory({ snapshot: selectedJobSnapshot(snapshot), records: input.selectedJobMemories ?? [], jobId: input.selectedJobId, turnId: input.lease.turnId, rootTaskId: input.rootTaskId })
        if (directHistoryReader) snapshot = await appendCanonicalSelectedJobHistoryOutcomes({
          snapshot, reader: directHistoryReader, lease: input.lease, rootTaskId: input.rootTaskId,
          rootAttemptCount: input.rootAttemptCount, stepId: request.stepId, jobId: input.selectedJobId,
          now: request.now ?? new Date(),
        })
        else if (input.selectedJobHistoryReader) snapshot = await appendCanonicalSelectedJobHistory({
          snapshot, reader: input.selectedJobHistoryReader, lease: input.lease, rootTaskId: input.rootTaskId,
          rootAttemptCount: input.rootAttemptCount, stepId: request.stepId, jobId: input.selectedJobId,
          records: input.selectedJobMemories ?? [], now: request.now ?? new Date(),
        })
      }
      if (input.planningEnabled) {
        const owner = executionOwnerFence({ kind: "turn", taskId: input.rootTaskId, lease: input.lease })
        const budget = input.currentRootBudgetReader
          ? await input.currentRootBudgetReader(owner)
          : await (async () => {
            const client = await input.pool.connect()
            if (!client || typeof client.query !== "function" || typeof client.release !== "function") return {
              kind: "turn_budget_current" as const, status: "unavailable" as const, advisoryOnly: true as const,
              pointInTime: true as const, notPermission: true as const, notReservation: true as const, notCompletionEvidence: true as const,
            }
            try { return await readCurrentRootBudget(client, owner) } finally { client.release() }
          })()
        snapshot = { ...snapshot, toolObservations: [
          ...snapshot.toolObservations.filter(observation => observation.id !== CURRENT_BUDGET_OBSERVATION_ID && !isCurrentBudgetObservation(observation.content)),
          { id: CURRENT_BUDGET_OBSERVATION_ID, content: budget },
        ] }
      }
      const rootTaskGoalCriteria = input.planningEnabled && !input.selectedJobMode && input.rootTaskObjective
        ? projectRootTaskGoalCriteria(input.turnInput, input.rootTaskObjective) : undefined
      const objectiveRequirements = resolveRootTaskVerificationRequirements(input.turnInput)
      const sponsorshipTargetCountry = input.planningEnabled && !input.selectedJobMode && input.rootTaskObjective
        ? rootTaskSponsorshipTargetCountryObservation(input.turnInput) : undefined
      let verificationRequirements = input.planningEnabled || input.selectedJobMode
        ? rootTaskVerificationRequirementsObservation(input.turnInput) : undefined
      if (!input.planningEnabled && !input.selectedJobMode && objectiveRequirements.status === "invalid") {
        verificationRequirements = rootTaskVerificationRequirementsObservation(input.turnInput)
      }
      const toolObservations = snapshot.toolObservations.filter(observation => observation.id !== ROOT_TASK_VERIFICATION_REQUIREMENTS_OBSERVATION_ID
        && observation.id !== ROOT_TASK_SPONSORSHIP_TARGET_COUNTRY_OBSERVATION_ID
        && observation.id !== TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID)
      if (verificationRequirements) toolObservations.push(verificationRequirements)
      if (sponsorshipTargetCountry) toolObservations.push(sponsorshipTargetCountry)
      const objectiveProgress = taskGraphObjectiveProgressObservation({
        resolution: objectiveRequirements, observations: toolObservations,
        taskGraphRevision: snapshot.taskGraphRevision, rootTaskId: input.rootTaskId,
        taskGraphTemplateRoles: input.taskGraphTemplateRoles,
      })
      if (objectiveProgress) toolObservations.push(objectiveProgress)
      snapshot = { ...snapshot, rootTaskGoalCriteria, toolObservations }
      if ((objectiveTailorCatalogReader || objectiveTailorWaveCatalogReader) && snapshot.taskGraphRevision !== undefined) {
        const readScope: TaskGraphReadScope = { userId: input.scope.userId, sessionId: input.lease.sessionId, turnId: input.lease.turnId,
          rootTaskId: input.rootTaskId, parentTaskId: input.rootTaskId, turnLeaseOwner: input.lease.ownerId,
          turnLeaseVersion: input.lease.leaseVersion, parentLeaseOwner: input.lease.ownerId, parentAttemptCount: input.rootAttemptCount }
        try {
          if (objectiveTailorCatalogReader) {
            const catalog = await objectiveTailorCatalogReader(readScope)
            snapshot = appendObjectiveTailorCandidateCatalog(snapshot, catalog, snapshot.taskGraphRevision)
          } else if (objectiveTailorWaveCatalogReader) {
            const catalog = await objectiveTailorWaveCatalogReader(readScope)
            snapshot = appendObjectiveTailorWaveCandidateCatalog(snapshot, catalog, snapshot.taskGraphRevision)
          }
        } catch (error: unknown) {
          if (error instanceof TurnLeaseError || error instanceof TurnEngineError) throw error
          throw new TurnStateRefreshRetryError()
        }
      }
      let built: import("./context/step-context-builder.js").StepContext
      if (rootTaskHistoryReader && base.buildInTransaction && rootTaskHistoryReader.loadWithClient) {
        built = await buildCanonicalRootTaskHistoryContext({ pool: input.pool, scope: input.scope, lease: input.lease,
          rootTaskId: input.rootTaskId, rootAttemptCount: input.rootAttemptCount, reader: rootTaskHistoryReader,
          base: { buildInTransaction: base.buildInTransaction.bind(base) }, request, snapshot,
          turnInput: input.turnInput,
          crossSessionRootTaskHistoryEnabled: input.crossSessionRootTaskHistoryEnabled,
          objectiveHistoryIndexEnabled: input.objectiveHistoryIndexEnabled })
      } else {
        if (rootTaskHistoryReader) snapshot = await appendCanonicalRootTaskHistory({ snapshot, reader: rootTaskHistoryReader,
          request: { lease: input.lease, rootTaskId: input.rootTaskId, rootAttemptCount: input.rootAttemptCount, stepId: request.stepId,
            now: request.now ?? new Date(), crossSessionRootTaskHistoryEnabled: false } })
        built = await base.build({ ...request, snapshot, taskId: input.rootTaskId })
      }
      let composed = built
      if (objectiveMemoryEnabled) composed = appendCanonicalPersonaContextBlocks(composed,
        await objectivePlanningPersonaBlocksForStep({ ...input, stepId: request.stepId }),
        "Objective-planning Persona memory could not be verified; start a new Turn.", "before_pending_input")
      const extraBlocks: ContextBlock[] = []
      if (discoveryMemoryEnabled) extraBlocks.push(...discoveryPersonaContextBlocks(
        (await loadDiscoveryPersonaMemory(request.stepId)).projection))
      if (input.planningEnabled && !input.selectedJobMode && hasSponsorshipWaitHint(snapshot)) {
        try {
          const entries = await readPrivateSponsorshipContext(input.pool, {
            userId: request.scope.userId, sessionId: request.sessionId, turnId: request.turnId,
            taskId: request.taskId ?? "", rootTaskId: input.rootTaskId, rootAttemptCount: input.rootAttemptCount,
            turnLeaseOwner: input.lease.ownerId, turnLeaseVersion: input.lease.leaseVersion, stepId: request.stepId,
          }, snapshot.toolObservations.filter(observation => observation.id.startsWith("wait-result:")))
          extraBlocks.push(...withPrivateSponsorshipContext([], entries))
        } catch { /* Optional source enrichment must never stop the Root's ordinary planning step. */ }
      }
      if (extraBlocks.length === 0) return composed
      const layerOrder = ["system", "profile", "goal", "steer_history", "business", "tool_observation", "pending_input"]
      const blocks = [...composed.blocks, ...extraBlocks].sort((left, right) => layerOrder.indexOf(left.layer) - layerOrder.indexOf(right.layer))
      return canonicalizeStepContextWithPrivateFallback(composed, blocks)
    },
    ...(discoveryMemoryEnabled || objectiveMemoryEnabled ? {
      preflightDiscoveryPersonaMemory: async (stepIds: readonly string[]) => {
        if (discoveryMemoryEnabled) for (const stepId of new Set(stepIds)) await loadDiscoveryPersonaMemory(stepId)
        if (objectiveMemoryEnabled) await preflightObjectivePlanningPersonaReplay(input, stepIds)
      },
    } : {}),
  }
}

function hasObjectiveTaskGraphIntent(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const root = value as Record<string, unknown>
  if (Object.hasOwn(root, "input")) return false
  const descriptor = Object.getOwnPropertyDescriptor(root, "intent")
  const intent = descriptor?.enumerable && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined
  return validate(TurnIntentSchema, intent) && intent.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
    && intent.version === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version
}

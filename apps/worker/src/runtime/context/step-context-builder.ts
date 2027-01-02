import type { InputContentPart, TenantScope } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import { createPgContextOwnerFence as createPgContextOwnerFenceImpl } from "./step-context-owner-fence.js"
import { InputClaimStoreError, type InputClaimStore, type InputClaimTransaction, type TurnExecutionFence } from "./input-claim-store.js"
import { appendNewObservedSteeringMarkers, type SteeringMarkerContext } from "./steering-marker-store.js"
import type { SteeringMarkerPayload } from "./steering-marker.js"
import { checkpointWithInputs, ensureTurnInputs as ensureTurnInputsImpl, loadStepSteeringContext, mergeDurableRootContextInput, pendingInputBlocks, requireNonEmptyId, rootInputTextMatchesGoal, safeTaskGraphRevision, stepSteeringMarkerControl } from "./step-context-support.js"
import type { HydrationScope } from "./steering-reconciliation-context.js"
import type { TurnQuestionPlanningSummary } from "../turns/turn-question-planning-contract.js"
import { rootBudgetWaitContextBlock, type RootBudgetWaitContextInput } from "../subagents/root-budget-wait-model-request.js"
import { rootTerminalResultsContextBlock, type RootTerminalResultsContextInput } from "../turns/root-budget-terminal-result-model-request.js"
import { planningClarificationContext, type PlanningClarificationHistoryPair } from "./planning-clarification-context.js"
import { rootTaskGoalCriteriaBlocks } from "./root-task-goal-criteria-context.js"
import { analystCoverageForClaim, withAnalystCoverageObservation } from "./task-graph-analyst-coverage-context.js"
import { projectClaimedTaskGraphRepairObservations } from "../subagents/task-graph-repair-applicability.js"
export type JsonValue = null | boolean | number | string | JsonValue[] | { readonly [key: string]: JsonValue }
export type ContextTrust = "system" | "user_confirmed" | "internal_record" | "external_untrusted"
export type ContextLayer = "system" | "profile" | "goal" | "steer_history" | "business" | "tool_observation" | "pending_input"
export type ContextRole = "instruction" | "data"
export type ContextSeedBlock = { readonly id: string; readonly content: unknown }
export type ContextHistoryEntry = { readonly id: string; readonly content: unknown }
export type BusinessReferenceKind = "job" | "jd" | "dom" | "email" | "artifact" | "attachment"
export type BusinessReferenceResource = "job" | "gmail_message" | "resume" | "resume_version" | "persona_fact" | "persona_evidence_chunk"
export type BusinessReference = {
  readonly id: string
  readonly kind: BusinessReferenceKind
  readonly ownerId: string
  readonly label?: string
  readonly hash?: string
  readonly summary?: string
  readonly resource?: BusinessReferenceResource
}
export type StepContextSnapshot = {
  readonly system: readonly ContextSeedBlock[]
  readonly profile: readonly ContextSeedBlock[]
  readonly goal?: ContextSeedBlock
  readonly rootTaskGoalCriteria?: readonly string[]
  readonly steerHistory: readonly ContextHistoryEntry[]
  readonly businessRefs: readonly BusinessReference[]
  readonly toolObservations: readonly ContextSeedBlock[]
  readonly taskGraphRevision?: number
  readonly planningClarifications?: readonly TurnQuestionPlanningSummary[]
  /** Ephemeral recovery association; canonical snapshot codecs intentionally omit it. */
  readonly planningClarificationHistoryPair?: PlanningClarificationHistoryPair
}
export type ContextBlock = {
  readonly id: string
  readonly layer: ContextLayer
  readonly role: ContextRole
  readonly trust: ContextTrust
  readonly source: string
  readonly content: JsonValue
}
export type StepContext = {
  readonly schemaVersion: "agent-harness.v2"
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly inputThroughSequence: bigint
  readonly consumedInputIds: readonly string[]
  readonly blocks: readonly ContextBlock[]
  readonly canonicalJson: string
  readonly taskGraphRevision?: number
  /** Private server signal; excluded from the canonical serialized context. */
  readonly hasUnresolvedConsumedSteer?: true
  readonly planningClarifications?: readonly TurnQuestionPlanningSummary[]
  readonly steeringMarkerControl?: StepSteeringMarkerControl
}
export type StepSteeringMarkerControl = {
  readonly activeInputIds: readonly string[]
  readonly newlyObservedInputIds: readonly string[]
  readonly newlyObservedMarkers: readonly SteeringMarkerPayload[]
}
export interface ContextOwnerFence {
  assertReferenceOwned(reference: BusinessReference, scope: TenantScope): Promise<void>
  assertAttachmentOwned(reference: Extract<InputContentPart, { type: "attachment_ref" }>, scope: TenantScope): Promise<{ attachmentId: string; filename?: string; mediaType?: string }>
}
export class ContextOwnershipError extends Error {
  constructor(readonly code: "reference_owner_mismatch" | "reference_owner_unknown" | "attachment_owner_unknown", message: string) {
    super(message)
    this.name = "ContextOwnershipError"
  }
}
const defaultOwnerFence: ContextOwnerFence = {
  async assertReferenceOwned(reference, scope) {
    if (reference.ownerId !== scope.userId) throw new ContextOwnershipError("reference_owner_mismatch", `Reference ${reference.id} is outside the tenant scope`)
    throw new ContextOwnershipError("reference_owner_unknown", `Reference ${reference.id} requires a server-side owner resolver`)
  },
  async assertAttachmentOwned(reference) {
    throw new ContextOwnershipError("attachment_owner_unknown", `Attachment ${reference.attachmentId} has no owner resolver`)
  },
}

export function createPgContextOwnerFence(pool: Pick<pg.Pool, "connect">): ContextOwnerFence {
  return createPgContextOwnerFenceImpl(pool, (code, message) => new ContextOwnershipError(code, message))
}
const layerOrder: readonly ContextLayer[] = ["system", "profile", "goal", "steer_history", "business", "tool_observation", "pending_input"]
function json(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Context content must contain finite numbers")
    return value
  }
  if (Array.isArray(value)) return value.map(json)
  if (typeof value === "object") {
    const result: { [key: string]: JsonValue } = {}
    for (const key of Object.keys(value).sort()) {
      const child = (value as Record<string, unknown>)[key]
      if (child !== undefined) result[key] = json(child)
    }
    return result
  }
  throw new TypeError("Context content must be JSON serializable")
}
function stableJson(value: unknown): string {
  return JSON.stringify(json(value))
}
function block(layer: ContextLayer, role: ContextRole, trust: ContextTrust, source: string, blockId: string, content: unknown): ContextBlock {
  return { id: requireNonEmptyId(blockId, "block id"), layer, role, trust, source, content: json(content) }
}
function isAttachmentBlock(item: ContextBlock): boolean { return item.content !== null && typeof item.content === "object" && !Array.isArray(item.content) && "attachmentId" in item.content }
function referenceContent(reference: BusinessReference): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = { referenceId: reference.id, kind: reference.kind }
  if (reference.label !== undefined) result.label = reference.label
  if (reference.hash !== undefined) result.hash = reference.hash
  // Job/artifact summaries remain data; raw JD, DOM and email content never does.
  if (reference.summary !== undefined && !["jd", "dom", "email"].includes(reference.kind)) result.summary = reference.summary
  return result
}
function referenceTrust(kind: BusinessReferenceKind): ContextTrust {
  return ["jd", "dom", "email"].includes(kind) ? "external_untrusted" : "internal_record"
}

export type StepContextRequest = {
  readonly scope: TenantScope
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly snapshot: StepContextSnapshot
  readonly rootInputId?: string
  readonly rootContextInputId?: string
  readonly mode?: "new" | "retry" | "rebuild"
  readonly rebuild?: boolean
  readonly lease?: TurnExecutionFence
  readonly now?: Date
  readonly taskId?: string
  readonly steeringMarkerContext?: SteeringMarkerContext
  readonly steeringMarkerState?: { readonly active: readonly SteeringMarkerPayload[] }
  /** Private, strict server-owned Root dependency projection; never an AgentInput. */
  readonly rootBudgetWait?: RootBudgetWaitContextInput
  /** Private, bounded all-terminal TaskGraph projection; never an AgentInput. */
  readonly rootTerminalResults?: RootTerminalResultsContextInput
}
export class StepContextBuilder {
  constructor(
    private readonly store: InputClaimStore,
    private readonly ownerFence: ContextOwnerFence = defaultOwnerFence,
    private readonly clock: () => Date = () => new Date(),
    private readonly reconciliationScope?: HydrationScope,
  ) {}

  async build(request: StepContextRequest): Promise<StepContext> {
    this.validateRequest(request)
    return this.store.withTransaction(async (transaction) => this.buildWithinTransaction(transaction, request))
  }

  async buildInTransaction(transaction: InputClaimTransaction, request: StepContextRequest): Promise<StepContext> {
    this.validateRequest(request)
    return this.buildWithinTransaction(transaction, request)
  }

  private validateRequest(request: StepContextRequest): void {
    requireNonEmptyId(request.sessionId, "sessionId"); requireNonEmptyId(request.turnId, "turnId"); requireNonEmptyId(request.stepId, "stepId")
    if (request.rootContextInputId !== undefined) requireNonEmptyId(request.rootContextInputId, "rootContextInputId")
    if (request.scope.userId !== this.store.scope.userId) throw new ContextOwnershipError("reference_owner_mismatch", "Builder scope does not match the claim store tenant")
  }
  private async buildWithinTransaction(transaction: InputClaimTransaction, request: StepContextRequest): Promise<StepContext> {
    const mode = request.mode ?? (request.rebuild ? "rebuild" : "new")
    const persisted = await transaction.getCheckpoint({ ...request, lease: request.lease })
    const claimed = await transaction.claimInputs({
      sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId, checkpoint: persisted,
      mode, lease: request.lease, now: request.now ?? this.clock(), rootInputId: request.rootInputId }, analystCoverageForClaim(request, persisted))
    ensureTurnInputsImpl(claimed.inputs, request, inputId => new ContextOwnershipError("reference_owner_mismatch", `AgentInput ${inputId} is outside the tenant Turn`))
    const sequences = new Map<bigint, string>()
    for (const input of claimed.inputs) {
      const previous = sequences.get(input.acceptedSequence)
      if (previous && previous !== input.id) throw new InputClaimStoreError("checkpoint_conflict", `Duplicate accepted sequence ${input.acceptedSequence}`)
      sequences.set(input.acceptedSequence, input.id)
    }
    const newlyClaimedSteerInputIds = claimed.newlyClaimedInputIds.filter(inputId => claimed.inputs.some(input => input.id === inputId && input.delivery === "steer"))
    const nextCheckpoint = checkpointWithInputs(persisted, claimed.inputs)
    if (request.steeringMarkerContext) await appendNewObservedSteeringMarkers({ transaction, sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId, context: request.steeringMarkerContext, inputs: claimed.inputs.filter(input => input.delivery === "steer"), newlyClaimedInputIds: newlyClaimedSteerInputIds, rootInputId: request.rootInputId, lease: request.lease })
    // Hydration validates each consumed steer against its consuming Step checkpoint.
    // This write stays inside the claim transaction, so any later failure rolls both back.
    await transaction.persistCheckpoint({ ...request, checkpoint: nextCheckpoint, lease: request.lease })
    const steering = await loadStepSteeringContext(transaction, request, claimed, this.reconciliationScope,
      message => new InputClaimStoreError("store_conflict", message))
    const contextInputs = steering.renderInputs
    ensureTurnInputsImpl(contextInputs, request, inputId => new ContextOwnershipError("reference_owner_mismatch", `AgentInput ${inputId} is outside the tenant Turn`))
    const renderInputs = await mergeDurableRootContextInput(contextInputs, transaction, request,
      input => ensureTurnInputsImpl([input], request, inputId => new ContextOwnershipError("reference_owner_mismatch", "AgentInput " + inputId + " is outside the tenant Turn")))
    for (const reference of [...request.snapshot.businessRefs].sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id))) {
      requireNonEmptyId(reference.id, "business reference id")
      if (reference.ownerId !== request.scope.userId) throw new ContextOwnershipError("reference_owner_mismatch", `Reference ${reference.id} is outside the tenant scope`)
      await this.ownerFence.assertReferenceOwned(reference, request.scope)
    }
    const clarification = planningClarificationContext(request.snapshot.planningClarifications, request.snapshot.steerHistory,
      request.snapshot.planningClarificationHistoryPair)
    const blocks: ContextBlock[] = []
    for (const seed of request.snapshot.system) blocks.push(block("system", "instruction", "system", "harness", `system:${seed.id}`, seed.content))
    for (const seed of request.snapshot.profile) blocks.push(block("profile", "data", "internal_record", "profile", `profile:${seed.id}`, seed.content))
    if (request.snapshot.goal) blocks.push(block("goal", "data", "external_untrusted", "turn_goal", `goal:${request.snapshot.goal.id}`, request.snapshot.goal.content))
    blocks.push(...rootTaskGoalCriteriaBlocks(request.snapshot.rootTaskGoalCriteria))
    for (const entry of request.snapshot.steerHistory) {
      blocks.push(block("steer_history", "data", "external_untrusted", "steer_history", `history:${entry.id}`, entry.content))
      if (entry.id === clarification.afterAnswerEntryId) blocks.push(...clarification.blocks)
    }
    for (const reference of [...request.snapshot.businessRefs].sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id))) blocks.push(block("business", "data", referenceTrust(reference.kind), "business_reference", `business:${reference.kind}:${reference.id}`, referenceContent(reference)))
    const observations = projectClaimedTaskGraphRepairObservations(
      withAnalystCoverageObservation(request, claimed, nextCheckpoint, steering.hasUnresolvedConsumedSteer), request, claimed.inputs)
    for (const observation of observations) blocks.push(block("tool_observation", "data", "external_untrusted", observation.id.startsWith("snapshot-working-state:") ? "context_snapshot_working_state" : "tool_or_subagent", `observation:${observation.id}`, observation.content))
    if (request.rootBudgetWait) {
      const waitBlock = rootBudgetWaitContextBlock(request.rootBudgetWait)
      if (!waitBlock) throw new InputClaimStoreError("store_conflict", "Root budget wait context could not be verified")
      blocks.push(waitBlock) }
    if (request.rootTerminalResults) {
      const terminalBlock = rootTerminalResultsContextBlock(request.rootTerminalResults)
      if (!terminalBlock) throw new InputClaimStoreError("store_conflict", "Root terminal result context could not be verified")
      blocks.push(terminalBlock) }
    for (const input of renderInputs) {
      const duplicateRootText = rootInputTextMatchesGoal(input, request.rootContextInputId ?? request.rootInputId, request.snapshot.goal?.content)
      const pending = await pendingInputBlocks(input, this.ownerFence, request.scope, block, message => new ContextOwnershipError("reference_owner_mismatch", message))
      blocks.push(...pending.filter(item => !duplicateRootText || isAttachmentBlock(item)))
    }
    const ordered = blocks.sort((left, right) => layerOrder.indexOf(left.layer) - layerOrder.indexOf(right.layer))
    const result = {
      schemaVersion: "agent-harness.v2" as const, sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
      inputThroughSequence: nextCheckpoint.inputThroughSequence, consumedInputIds: [...nextCheckpoint.consumedInputIds], blocks: ordered,
    }
    const taskGraphRevision = safeTaskGraphRevision(request.snapshot.taskGraphRevision)
    return {
      ...result,
      ...(taskGraphRevision === undefined ? {} : { taskGraphRevision }),
      ...(steering.hasUnresolvedConsumedSteer ? { hasUnresolvedConsumedSteer: true as const } : {}),
      ...(clarification.summaries.length ? { planningClarifications: clarification.summaries } : {}),
      canonicalJson: stableJson({ ...result, inputThroughSequence: result.inputThroughSequence.toString() }),
      steeringMarkerControl: stepSteeringMarkerControl(request, claimed, steering, newlyClaimedSteerInputIds),
    }
  }
}

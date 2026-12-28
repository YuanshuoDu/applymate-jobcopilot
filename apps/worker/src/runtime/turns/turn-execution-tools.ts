import { createHash } from "node:crypto"
import type { ModelStepResult } from "./turn-engine-model.js"
import { findToolResultObservation, stableJson } from "./turn-engine-replay.js"
import { toRepositoryJson, TurnEngineError, type TurnEngineResult, type TurnEngineStep, type ToolCallRecovery } from "./turn-engine-types.js"
import { executeToolWithItems, TurnExecutionEventWriter, type PersistedToolExecutionReceipt } from "./turn-execution-events.js"
import { persistRecoveredToolCall } from "./turn-execution-tool-recovery.js"
import { executionId, type TurnExecutionOptions } from "./turn-execution-types.js"
import type { ChildWaitReplayReceipt } from "./turn-execution-options.js"
import { assertExecutionAlive } from "./turn-engine-helpers.js"
import type { StepContext } from "../context/step-context-builder.js"
import type { SteeringMarkerPayload } from "../context/steering-marker.js"
import { dependencyWaitReceipt } from "./turn-execution-dependency-wait.js"
import { nativeReceiptFromToolCall } from "../tools/task-graph-coordination-bridge.js"
import { isSessionPauseRequestedError } from "../session-gate.js"
import { executeNativeQuestionTool, nativeQuestionResultCall, PreparedQuestionRetryError, questionWaitResult, recoverableNativeQuestionCalls, rejectQuestionReplay, scopeLocationRenewalReplay } from "./turn-execution-question.js"
import { hasResolvedWaitOutcome } from "./turn-execution-wait.js"
import { lookupArchivedWaitControl, parseArchivedWaitReference } from "./durable-wait-control.js"
import { recoverChildWaitClaim, recoverChildWaitOrphan } from "./turn-execution-child-wait-recovery.js"
type MarkerState = { readonly active: readonly SteeringMarkerPayload[] } | undefined
type ToolOutcome = { readonly wait: TurnEngineResult | null; readonly snapshot: TurnExecutionOptions["snapshot"]; readonly steeringMarkerState: MarkerState; readonly receipts: readonly PersistedToolExecutionReceipt[] }
export function withServerGeneratedFinalDependencyWait(options: TurnExecutionOptions, stepId: string, toolCallId: string): TurnExecutionOptions {
  const matches = (candidateStepId: string, call: { id: string; name: string }) => candidateStepId === stepId && call.name === "wait_subagents" && call.id === toolCallId
  return { ...options,
    childWaitCallStartKey: (candidateStepId, call) => matches(candidateStepId, call) ? undefined : options.childWaitCallStartKey?.(candidateStepId, call),
    childWaitCallStarted: (candidateStepId, call, eventId) => { if (!matches(candidateStepId, call)) options.childWaitCallStarted?.(candidateStepId, call, eventId) },
    executeTool: input => matches(input.stepId, { id: input.call.id, name: input.call.toolName })
      ? options.executeTool({ ...input, serverGeneratedFinalDependencyWait: { stepId, toolCallId } })
      : Promise.reject(new TurnEngineError("invalid_output", "Generated final wait call changed")),
  }
}
const CHILD_RESUME_ID_PREFIX = "child-resume:"
const REPLAY_TOOL_CALL_ID_PREFIX = "task-graph-replay-v1:"
function childResumeSourceId(id: string): string | null {
  if (!id.startsWith("child-resume")) return null
  if (!id.startsWith(CHILD_RESUME_ID_PREFIX)) throw new TurnEngineError("invalid_output", "Child resume receipt ID is invalid")
  const sourceId = id.slice(CHILD_RESUME_ID_PREFIX.length)
  if (!sourceId || sourceId.trim() !== sourceId) throw new TurnEngineError("invalid_output", "Child resume receipt ID is invalid")
  return sourceId
}
function replayCallId(stepId: string, modelCallId: string): string {
  return `${REPLAY_TOOL_CALL_ID_PREFIX}${createHash("sha256").update(JSON.stringify([stepId, modelCallId])).digest("hex")}`
}
function replayItemId(options: TurnExecutionOptions, step: TurnEngineStep, type: "call" | "result", toolCallId: string): string {
  const scoped = executionId(options.identity, `item:tool-${type}:${step.id}:${toolCallId}`)
  return options.idFactory?.(scoped) ?? scoped
}
function hasNativeCoordinationReceipt(toolName: string, status: unknown, output: unknown): boolean {
  const receipt = nativeReceiptFromToolCall(toolName, status, output)
  if (receipt === false) throw new TurnEngineError("invalid_output", "Native coordination receipt is invalid")
  return receipt !== null
}
async function persistChildResumeReplay(
  options: TurnExecutionOptions, writer: TurnExecutionEventWriter, step: TurnEngineStep, call: ModelStepResult["toolCalls"][number],
  source: Record<string, unknown>, sourceResultItemId: string, now: () => Date, onCallPersisted: () => void,
): Promise<void> {
  if (source.status !== "completed" && source.status !== "failed") throw new TurnEngineError("invalid_output", "Child resume result status is invalid")
  const errorCode = source.errorCode
  if ((source.status === "completed" && errorCode !== null) || (source.status === "failed" && (typeof errorCode !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(errorCode)))) throw new TurnEngineError("invalid_output", "Child resume result error is invalid")
  if (!Object.prototype.hasOwnProperty.call(source, "input") || !Object.prototype.hasOwnProperty.call(source, "output")) throw new TurnEngineError("invalid_output", "Child resume result content is incomplete")
  if (!hasChildResumeReplayReceipt(options, call, source, sourceResultItemId)) throw new TurnEngineError("invalid_output", "Child resume receipt is invalid")
  const toolCallId = replayCallId(step.id, call.id)
  const toolVersion = "1"
  const replaySource = { toolCallId: call.id, resultItemId: sourceResultItemId }
  const input = toRepositoryJson(source.input)
  const output = toRepositoryJson(source.output)
  const replayCall = { id: toolCallId, name: call.name, arguments: call.arguments }
  const startKey = options.childWaitCallStartKey?.(step.id, replayCall) ?? `tool-started:${toolCallId}`
  const callItem = await writer.startItem({
    id: replayItemId(options, step, "call", toolCallId), stepId: step.id, type: "tool_call", phase: null,
    content: { toolCallId, toolName: call.name, toolVersion, input }, now: now(),
  })
  onCallPersisted()
  await writer.append("tool_call.started", toolCallId, callItem.id, {
    toolCallId, toolName: call.name, toolVersion, taskId: options.identity.taskId, replaySource,
  }, startKey)
  await writer.completeItem(callItem, { toolCallId, toolName: call.name, toolVersion, status: source.status, errorCode, input }, now(), `tool-call-completed:${toolCallId}`)
  await writer.append(source.status === "completed" ? "tool_call.completed" : "tool_call.failed", toolCallId, callItem.id, {
    toolCallId, toolName: call.name, toolVersion, status: source.status, errorCode, taskId: options.identity.taskId, replaySource,
  }, `tool-finished:${toolCallId}`)
  const resultContent = { toolCallId, output, errorCode }
  const resultItem = await writer.startItem({
    id: replayItemId(options, step, "result", toolCallId), stepId: step.id, type: "tool_result", phase: null, content: resultContent, now: now(),
  })
  await writer.completeItem(resultItem, resultContent, now(), `tool-result-completed:${toolCallId}`)
}
function hasChildResumeReplayReceipt(options: TurnExecutionOptions, call: ModelStepResult["toolCalls"][number], source: Record<string, unknown>, sourceItemId: string): boolean {
  const owner = options.identity; if (owner.kind !== "task") return false
  return [...options.childToolReplayReceipts ?? [], ...options.childWaitReplayReceipts ?? []].some(receipt => {
    const wait = "source" in receipt ? (receipt as ChildWaitReplayReceipt).source : undefined, input = wait?.input ?? receipt.input
    const waitProof = call.name === "wait_subagents" ? !!wait && wait.sourceItemId === sourceItemId && wait.persistedResult.status === "completed" && wait.persistedResult.errorCode === null
      && wait.attempt === receipt.attempt && wait.stepId === receipt.stepId && wait.toolCallId === call.id && stableJson(wait.callItem) === stableJson(receipt.callItem) && stableJson(wait.resultItem) === stableJson(receipt.resultItem) : !wait
    return waitProof && receipt.userId === owner.userId && receipt.sessionId === owner.sessionId && receipt.turnId === owner.turnId && receipt.rootTaskId === owner.rootTaskId && receipt.taskId === owner.taskId && Number.isSafeInteger(receipt.attempt)
      && receipt.attempt > 0 && receipt.attempt <= owner.attemptCount && receipt.toolCallId === call.id && receipt.toolName === call.name
      && receipt.resultItem.id === sourceItemId && receipt.callItem.id !== sourceItemId && [receipt.callItem.revision, receipt.resultItem.revision].every(revision => Number.isSafeInteger(revision) && revision >= 0)
      && stableJson(source.input) === stableJson(call.arguments) && stableJson(source.input) === stableJson(input)
      && receipt.result.status === source.status && stableJson(receipt.result.output) === stableJson(source.output) && source.errorCode === (receipt.result.status === "failed" ? "tool_execution_failed" : null)
  })
}
export function hasFreshSteering(context: StepContext, consumedInputIds: readonly string[]): boolean {
  if (context.steeringMarkerControl && (context.steeringMarkerControl.activeInputIds.length > 0 || context.steeringMarkerControl.newlyObservedInputIds.length > 0)) return true
  const consumedBeforeBuild = new Set(consumedInputIds)
  const newlyConsumed = new Set(context.consumedInputIds.filter(inputId => !consumedBeforeBuild.has(inputId)))
  return context.blocks.some(block => {
    if (block.layer !== "pending_input" || block.role !== "data" || block.source !== "user_input" || block.trust !== "external_untrusted") return false
    const content = block.content
    if (!content || typeof content !== "object" || Array.isArray(content)) return false
    const inputId = content.inputId
    return typeof inputId === "string" && inputId.trim().length > 0 && newlyConsumed.has(inputId)
  })
}
export function rememberSteeringMarkers(current: MarkerState, additions: readonly SteeringMarkerPayload[]): MarkerState {
  const byKey = new Map<string, SteeringMarkerPayload>()
  for (const marker of [...current?.active ?? [], ...additions]) byKey.set(marker.idempotencyKey, marker)
  return { active: [...byKey.values()].sort((left, right) => left.idempotencyKey.localeCompare(right.idempotencyKey)) }
}
export async function executeTools(
  options: TurnExecutionOptions, writer: TurnExecutionEventWriter, step: TurnEngineStep, output: ModelStepResult,
  initial: TurnExecutionOptions["snapshot"], seen: Set<string>, signal: AbortSignal, now: () => Date, markerState: MarkerState,
  onToolCallPersisted: () => void, projectedReplayCallIds: ReadonlySet<string> = new Set(),
): Promise<ToolOutcome> {
  let snapshot = initial
  const receipts: PersistedToolExecutionReceipt[] = []
  for (const call of output.toolCalls) {
    assertExecutionAlive(options, signal)
    if (seen.has(call.id) && !projectedReplayCallIds.has(call.id)) throw new TurnEngineError("invalid_output", "Tool call was repeated in the Turn")
    seen.add(call.id)
    const replayEntries = snapshot.toolObservations.filter(observation => {
      if (!observation.content || typeof observation.content !== "object" || Array.isArray(observation.content)) return false
      return (observation.content as Record<string, unknown>).toolCallId === call.id
    })
    const replayEntry = replayEntries[0]
    const matchingResumeEntries = replayEntries.filter(observation => observation.id.startsWith("child-resume"))
    if (matchingResumeEntries.length > 0 && (matchingResumeEntries.length !== 1 || replayEntries.length !== 1)) throw new TurnEngineError("invalid_output", "Child resume receipt is ambiguous")
    const sourceResultItemId = replayEntry ? childResumeSourceId(replayEntry.id) : null
    const replayed = findToolResultObservation(snapshot, call.id)
    const claim = options.childWaitClaimRecovery
    const claimedWaitSurface = !!claim && claim.stepId === step.id && call.name === "wait_subagents"
    const sourceWaitReplay = !!claim && call.id === claim.sourceWaitCallId && stableJson(call.arguments) === stableJson(claim.sourceInput)
    const claimedCallReplay = !!claim && call.id === claim.call.id && stableJson(call.arguments) === stableJson(claim.call.arguments)
    if (claimedWaitSurface && (sourceWaitReplay || claimedCallReplay) && replayed) {
      if (replayed.toolName !== call.name || stableJson(replayed.input) !== stableJson(call.arguments)) throw new TurnEngineError("invalid_output", "Claimed child wait result does not match its input")
      continue
    }
    if (replayed && !claimedWaitSurface) {
      if (replayed.toolName !== call.name || stableJson(replayed.input) !== stableJson(call.arguments)) throw new TurnEngineError("invalid_output", "Tool call does not match its persisted replay record")
      rejectQuestionReplay(call.name)
      if (sourceResultItemId) {
        if (!replayEntry || !replayEntry.content || typeof replayEntry.content !== "object" || Array.isArray(replayEntry.content)) {
          throw new TurnEngineError("invalid_output", "Child resume receipt is invalid")
        }
        await persistChildResumeReplay(options, writer, step, call, replayEntry.content as Record<string, unknown>, sourceResultItemId, now, onToolCallPersisted)
      }
      if (replayed.status === "completed" && (call.name === "agent.wait" || call.name === "wait_subagents")
        && parseArchivedWaitReference(replayed.output)) {
        throw new TurnEngineError("persistence_conflict", "Archived wait replay is unavailable")
      }
      const wait = replayed.status === "completed" ? dependencyWaitReceipt(replayed.output, call.name, options.identity.kind) : null
      if (wait && !hasResolvedWaitOutcome(snapshot, wait.waitId, replayed.input)) return { wait: { status: "waiting_for_dependency", waitId: wait.waitId, stepCount: 0, toolCallCount: 0 }, snapshot, steeringMarkerState: markerState, receipts }
      if (hasAcceptedTaskGraphPlan(call.name, replayed.status, replayed.output) || hasNativeCoordinationReceipt(call.name, replayed.status, replayed.output)) snapshot = await options.refreshTaskGraphAfterPlan?.(snapshot) ?? snapshot
      continue
    }
    if (sourceResultItemId && !claimedWaitSurface) throw new TurnEngineError("invalid_output", "Child resume receipt is invalid")
    const result = call.name === "agent.ask_user"
      ? await executeNativeQuestionTool(options, writer, step, call, output, now, onToolCallPersisted)
      : await executeToolWithItems(options, writer, step, call, now, onToolCallPersisted, receipt => receipts.push(receipt))
    assertExecutionAlive(options, signal)
    const questionCall = nativeQuestionResultCall(options.identity, step.id, call, result)
    if (result.status === "failed" && result.errorCode === "policy_requires_approval") return { wait: { status: "waiting_for_approval", stepCount: 0, toolCallCount: 0, errorCode: result.errorCode }, snapshot, steeringMarkerState: markerState, receipts }
    if (result.status === "failed" && (result.errorCode === "policy_requires_user_input" || result.errorCode === "gmail_oauth_required")) return { wait: { status: "waiting_for_user", stepCount: 0, toolCallCount: 0, errorCode: result.errorCode }, snapshot, steeringMarkerState: markerState, receipts }
    const failedWaitCall = result.status === "failed" && (call.name === "agent.wait" || call.name === "wait_subagents")
    const invalidWaitOutput = failedWaitCall && (result.errorCode === "durable_wait_receipt_invalid"
      || (result.errorCode === "schema_error" && options.validateToolArguments?.(call.name, call.arguments) === true))
    if (invalidWaitOutput) {
      throw new TurnEngineError("invalid_output", "Durable wait receipt is invalid")
    }
    snapshot = { ...snapshot, toolObservations: [...snapshot.toolObservations, { id: `tool-result:${call.id}`, content: toRepositoryJson({ toolCallId: call.id, toolName: call.name, input: call.arguments, status: result.status, output: result.output ?? null, errorCode: result.errorCode }) }] }
    const archivedWait = await lookupArchivedWaitControl({
      toolName: call.name, input: call.arguments, stepId: step.id, output: result.status === "completed" ? result.output : null,
      identity: options.identity, now: now(), reader: options.durableWaitControlReader, stepAdmission: "fresh_streaming_root",
    })
    if (archivedWait) return { wait: { status: "waiting_for_dependency", waitId: archivedWait.waitId, stepCount: 0, toolCallCount: 0 }, snapshot, steeringMarkerState: markerState, receipts }
    if (questionCall) return { wait: await questionWaitResult(options, questionCall.stepId, questionCall.toolCallId, now, 0, 0), snapshot, steeringMarkerState: markerState, receipts }
    if (hasAcceptedTaskGraphPlan(call.name, result.status, result.output)) snapshot = await options.refreshTaskGraphAfterPlan?.(snapshot) ?? snapshot
    else if (hasNativeCoordinationReceipt(call.name, result.status, result.output)) snapshot = await options.refreshTaskGraphAfterPlan?.(snapshot) ?? snapshot
    else if ((call.name === "agent.wait" || call.name === "wait_subagents") && options.identity.kind === "turn"
      && result.status === "completed" && isInlineReadyWait(result.output)) snapshot = await options.refreshTaskGraphAfterReadyWait?.(snapshot) ?? snapshot
    const wait = result.status === "completed" ? dependencyWaitReceipt(result.output, call.name, options.identity.kind) : null
    if (wait) return { wait: { status: "waiting_for_dependency", waitId: wait.waitId, stepCount: 0, toolCallCount: 0 }, snapshot, steeringMarkerState: markerState, receipts }
  }
  return { wait: null, snapshot, steeringMarkerState: markerState, receipts }
}
export async function recoverPersistedToolCalls(options: TurnExecutionOptions, writer: TurnExecutionEventWriter, now: () => Date): Promise<readonly { id: string; content: ReturnType<typeof toRepositoryJson> }[]> {
  const recovery = scopeLocationRenewalReplay(options, await recoverableNativeQuestionCalls(options, options.toolCallRecovery ?? [], now))
  const childObservations: Array<{ id: string; content: ReturnType<typeof toRepositoryJson> }> = []
  if (options.childWaitClaimRecovery && options.childWaitOrphanRecovery) throw new Error("child_wait_claim_recovery_conflict")
  const childCall = options.childWaitClaimRecovery?.call ?? options.childWaitOrphanRecovery?.call
  if (childCall && recovery.some(item => item.call.id === childCall.id)) throw new Error("child_wait_claim_recovery_conflict")
  if (options.childWaitClaimRecovery) childObservations.push(await recoverChildWaitClaim(options, writer, options.childWaitClaimRecovery, now))
  else if (options.childWaitOrphanRecovery) childObservations.push(await recoverChildWaitOrphan(options, writer, options.childWaitOrphanRecovery, now))
  if (recovery.length === 0) return childObservations
  const mustFailTurn = recovery.some(item => item.action === "fail" || item.action === "terminal")
  const replayStepIds = !mustFailTurn
    ? [...new Set(recovery.filter(item => item.action === "replay").map(item => item.stepId))]
    : []
  if (replayStepIds.length > 0 && options.preflightDiscoveryPersonaMemory) {
    try {
      await options.preflightDiscoveryPersonaMemory(replayStepIds)
    } catch (error: unknown) {
      if (error instanceof TurnEngineError && error.code === "discovery_memory_overflow") {
        Object.assign(error, { discoveryReplayStepIds: replayStepIds })
      }
      throw error
    }
  }
  const observations: Array<{ id: string; content: ReturnType<typeof toRepositoryJson> }> = [...childObservations]
  for (const item of recovery) {
    let result = item.durableResult
    if (item.action === "replay" && !mustFailTurn) {
      assertExecutionAlive(options, options.signal ?? new AbortController().signal)
      try {
        result = await options.executeTool({
          scope: options.scope, sessionId: options.identity.sessionId, turnId: options.identity.turnId, stepId: item.stepId,
          taskId: options.identity.taskId, rootTaskId: options.identity.rootTaskId, actorRole: options.actorRole,
          signal: options.signal ?? new AbortController().signal, capabilities: options.capabilities,
          call: { id: item.call.id, toolName: item.call.name, toolVersion: item.toolVersion, input: item.call.arguments },
        })
      } catch (error: unknown) {
        if (options.signal?.aborted || item.call.name === "agent.ask_user" && isSessionPauseRequestedError(error)) throw error
        if (item.call.name === "agent.ask_user") throw new PreparedQuestionRetryError()
        result = { id: item.call.id, toolName: item.call.name, toolVersion: item.toolVersion, status: "failed", errorCode: "tool_execution_failed" }
      }
    }
    if (!result) result = { id: item.call.id, toolName: item.call.name, toolVersion: item.toolVersion, status: "failed", errorCode: item.action === "replay" ? "tool_recovery_aborted" : "tool_result_replay_uncertain" }
    result = await persistRecoveredToolCall(options, writer, item, result, now)
    observations.push({ id: `tool-result:${item.call.id}`, content: toRepositoryJson({
      toolCallId: item.call.id, toolName: item.call.name, input: item.call.arguments, status: result.status, output: result.output ?? null, errorCode: result.errorCode,
    }) })
  }
  if (mustFailTurn) {
    const error = new Error("A persisted tool call has an ambiguous external result and cannot be replayed")
    Object.assign(error, { code: "tool_result_replay_uncertain" })
    throw error
  }
  return observations
}
function hasAcceptedTaskGraphPlan(toolName: string, toolStatus: unknown, value: unknown): boolean {
  const receiptStatus = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).status : null
  return (toolName === "agent.plan" || toolName === "agent.tailor") && toolStatus === "completed" && (receiptStatus === "accepted" || receiptStatus === "duplicate")
}
function isInlineReadyWait(value: unknown): boolean { return Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as Record<string, unknown>).status === "ready") }

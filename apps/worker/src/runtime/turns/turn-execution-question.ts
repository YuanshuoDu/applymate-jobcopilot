import { randomUUID } from "node:crypto"
import type { HarnessModelRequest } from "@jobcopilot/agent-model"
import { objectiveLocationRenewalControl, quarantinedObjectiveLocationQuestion } from "./turn-question-runtime-support.js"
import { signalWasInterrupted } from "../interrupt/registry.js"
import { isSessionPauseRequestedError } from "../session-gate.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, TurnQuestionStoreError, TurnQuestionSteeringRefreshCommittedError, parseTurnQuestionArguments, parseTurnQuestionIntentEnvelope, type TurnQuestionRecovery } from "./turn-question-contract.js"
import { toRepositoryJson, TurnEngineError, type ToolCallRecovery, type TurnEngineResult, type TurnEngineStep, type TurnEngineToolCall, type TurnEngineToolResult } from "./turn-engine-types.js"
import type { ModelStepResult } from "./turn-engine-model.js"
import { executionId, type TurnExecutionIdentity, type TurnExecutionOptions } from "./turn-execution-types.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import { assertExecutionAlive } from "./turn-engine-helpers.js"
import { OrphanPauseUsageRecoveredError } from "./turn-question-store-events.js"
import { readTrustedNativeQuestionAttestation } from "./native-question-attestation.js"

export class PreparedQuestionRetryError extends Error {
  readonly code = "prepared_question_wait_retry_required"
  constructor() { super("Prepared user question requires a durable wait retry"); this.name = "PreparedQuestionRetryError" }
}

export function isPreparedQuestionRetryError(error: unknown): error is PreparedQuestionRetryError {
  return error instanceof PreparedQuestionRetryError
}

export class TurnStateRefreshRetryError extends Error {
  readonly code = "turn_state_refresh_retry_required"
  constructor() { super("Durable Turn state changed; reload it before replanning"); this.name = "TurnStateRefreshRetryError" }
}

export function isCommittedQuestionSteeringRefreshRetryError(error: unknown): error is TurnQuestionSteeringRefreshCommittedError {
  return error instanceof TurnQuestionSteeringRefreshCommittedError
}
export function isTurnStateRefreshRetryError(error: unknown): error is TurnStateRefreshRetryError | TurnQuestionSteeringRefreshCommittedError {
  return error instanceof TurnStateRefreshRetryError || isCommittedQuestionSteeringRefreshRetryError(error)
}
export const readTurnLocationRenewal = (options: TurnExecutionOptions) => objectiveLocationRenewalControl(options.scope, options.identity)
export function assertTurnLocationRenewalSteering(options: TurnExecutionOptions, freshSteering: boolean): void {
  if (freshSteering && quarantinedObjectiveLocationQuestion(options.scope, options.identity)) throw new TurnStateRefreshRetryError()
}
function isLocationRenewalCall(call: TurnEngineToolCall): boolean {
  return call.name === "agent.ask_user" && parseTurnQuestionArguments(call.arguments)?.purpose === OBJECTIVE_ANALYST_LOCATION_PURPOSE
}

export function scopeLocationRenewalReplay(options: TurnExecutionOptions, recovery: readonly ToolCallRecovery[]): readonly ToolCallRecovery[] {
  const renewal = readTurnLocationRenewal(options)
  if (renewal && (options.childWaitClaimRecovery || options.childWaitOrphanRecovery || recovery.length > 1
    || recovery.some(item => item.stepId !== renewal.stepId || item.call.id !== renewal.toolCallId || !isLocationRenewalCall(item.call)))) {
    throw new TurnEngineError("persistence_conflict", "Objective location renewal has unrelated tool recovery")
  }
  return recovery
}

export function locationRenewalModelRequest(required: boolean, request: HarnessModelRequest): HarnessModelRequest {
  if (!required) return request
  const tools = request.tools.filter(tool => tool !== null && typeof tool === "object" && "name" in tool && tool.name === "agent.ask_user")
  if (tools.length !== 1) throw new TurnEngineError("invalid_output", "Objective location confirmation tool is unavailable")
  return { ...request, continuation: undefined, outputSchema: undefined, tools, toolChoice: { name: "agent.ask_user" },
    messages: [...request.messages, { role: "system", content: [{ type: "text",
      text: 'Ask the user to confirm the location again with agent.ask_user and {"purpose":"objective_analyst_location"}. Wait for the new selection.' }] }] }
}

export function enforceLocationRenewalOutput(required: boolean, output: ModelStepResult, identity: TurnExecutionIdentity): ModelStepResult {
  if (!required) return output
  const [call] = output.toolCalls
  if (!call || !isLocationRenewalCall(call) || !nativeQuestionCallId(output, identity)) {
    throw new TurnEngineError("invalid_output", "Objective location renewal requires the structured question")
  }
  return { ...output, text: "", reasoningSummary: "" }
}

export function nativeQuestionCallId(output: ModelStepResult, identity: TurnExecutionIdentity): string | null {
  const asks = output.toolCalls.filter(call => call.name === "agent.ask_user")
  if (asks.length === 0) return null
  if (identity.kind !== "turn" || identity.taskId !== identity.rootTaskId || output.toolCalls.length !== 1
    || output.finishReason !== "tool_calls" || !output.usage || !parseTurnQuestionArguments(asks[0]?.arguments)) {
    throw new TurnEngineError("invalid_output", "Native user question call is not valid for this root model step")
  }
  return asks[0]!.id
}

export function nativeQuestionResultMatches(input: unknown, output: unknown): boolean {
  const expected = parseTurnQuestionArguments(input), receipt = parseTurnQuestionIntentEnvelope(output)
  return expected !== null && receipt !== null && JSON.stringify(expected) === JSON.stringify(receipt)
}

function isSafeIncompleteQuestionOutput(input: unknown, output: unknown): boolean {
  if (output === undefined || output === null) return true
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const projection = output as Record<string, unknown>
    if (Object.keys(projection).sort().join(",") === "choices,question" && projection.question === "[REDACTED]"
      && Array.isArray(projection.choices) && projection.choices.length === 0) return true
  }
  return nativeQuestionResultMatches(input, output)
}

export function rejectQuestionReplay(toolName: string): void {
  if (toolName === "agent.ask_user") throw new TurnEngineError("invalid_output", "A persisted question call cannot be replayed as a new question")
}

export function nativeQuestionResultCall(identity: TurnExecutionIdentity, stepId: string, call: TurnEngineToolCall, result: TurnEngineToolResult): { readonly stepId: string; readonly toolCallId: string } | null {
  if (call.name !== "agent.ask_user") return null
  const receipt = readTrustedNativeQuestionAttestation(result.nativeQuestionReceipt,
    { userId: identity.userId, sessionId: identity.sessionId, turnId: identity.turnId, stepId, taskId: identity.taskId }, call.id, call.arguments)
  if (result.id !== call.id || result.toolName !== "agent.ask_user" || result.toolVersion !== "1"
    || result.status !== "completed" || result.errorCode !== null || !receipt) {
    throw new TurnEngineError("invalid_output", "Native user question result is invalid")
  }
  return { stepId, toolCallId: call.id }
}

export async function executeNativeQuestionTool(
  options: TurnExecutionOptions, writer: TurnExecutionEventWriter, step: TurnEngineStep,
  call: TurnEngineToolCall, output: ModelStepResult, now: () => Date, onCallPersisted: () => void,
): Promise<TurnEngineToolResult> {
  if (call.id !== nativeQuestionCallId(output, options.identity) || !options.store.stageQuestionUsage) {
    throw new TurnEngineError("invalid_output", "Native question usage store is unavailable")
  }
  const callItemId = options.idFactory?.(executionId(options.identity, `item:tool-call:${call.id}`))
    ?? `${executionId(options.identity, `item:tool-call:${call.id}`)}:${randomUUID()}`
  const callItem = await writer.startItem({ id: callItemId, stepId: step.id, type: "tool_call", phase: null,
    content: { toolCallId: call.id, toolName: call.name, toolVersion: "1", input: toRepositoryJson(call.arguments) }, now: now() })
  onCallPersisted()
  await writer.append("tool_call.started", call.id, callItem.id, { toolCallId: call.id, toolName: call.name, taskId: options.identity.taskId }, `tool-started:${call.id}`)
  await options.store.stageQuestionUsage({ identity: options.identity, stepId: step.id, toolCallId: call.id,
    finishReason: output.finishReason, usage: output.usage!, now: now() })
  assertExecutionAlive(options, options.signal ?? new AbortController().signal)
  let result: TurnEngineToolResult
  try {
    result = await options.executeTool({ scope: options.scope, sessionId: options.identity.sessionId, turnId: options.identity.turnId,
      stepId: step.id, taskId: options.identity.taskId, rootTaskId: options.identity.rootTaskId, actorRole: options.actorRole,
      signal: options.signal ?? new AbortController().signal, capabilities: options.capabilities,
      call: { id: call.id, toolName: call.name, toolVersion: "1", input: call.arguments } })
  } catch (error: unknown) {
    if (signalWasInterrupted(options.signal ?? new AbortController().signal) || isSessionPauseRequestedError(error)) throw error
    result = { id: call.id, toolName: call.name, toolVersion: "1", status: "failed", errorCode: "tool_execution_failed" }
  }
  const receipt = result.status === "completed"
    ? readTrustedNativeQuestionAttestation(result.nativeQuestionReceipt, {
      userId: options.identity.userId, sessionId: options.identity.sessionId, turnId: options.identity.turnId,
      stepId: step.id, taskId: options.identity.taskId,
    }, call.id, call.arguments)
    : null
  if (result.status === "completed" && (!receipt || result.id !== call.id || result.toolName !== "agent.ask_user" || result.toolVersion !== "1")) {
    result = { id: call.id, toolName: call.name, toolVersion: "1", status: "failed", errorCode: "native_question_receipt_invalid" }
  }
  const attestation = result.status === "completed" ? receipt : null
  await writer.completeItem(callItem, { toolCallId: call.id, toolName: call.name, toolVersion: result.toolVersion,
    status: result.status, errorCode: result.errorCode, input: toRepositoryJson(call.arguments) }, now(), `tool-call-completed:${call.id}`,
  { toolCallId: call.id, toolName: call.name, toolVersion: result.toolVersion, status: result.status, errorCode: result.errorCode })
  await writer.append(result.status === "completed" ? "tool_call.completed" : "tool_call.failed", call.id, callItem.id,
    { toolCallId: call.id, toolName: call.name, status: result.status, errorCode: result.errorCode, taskId: options.identity.taskId }, `tool-finished:${call.id}`)
  const safeOutput = attestation ? { question: "[REDACTED]", choices: [] } : null
  const safeResult = { ...result, output: safeOutput }
  const resultContent = { toolCallId: call.id, output: toRepositoryJson(safeOutput), errorCode: result.errorCode,
    ...(attestation ? { nativeQuestionAttestation: toRepositoryJson(attestation) } : {}) }
  const resultItem = await writer.startItem({ id: options.idFactory?.(executionId(options.identity, `item:tool-result:${call.id}`))
      ?? `${executionId(options.identity, `item:tool-result:${call.id}`)}:${randomUUID()}`, stepId: step.id, type: "tool_result", phase: null,
    content: resultContent, now: now() })
  await writer.completeItem(resultItem, resultContent, now(), `tool-result-completed:${call.id}`,
    { toolCallId: call.id, output: toRepositoryJson(safeOutput), errorCode: result.errorCode })
  return safeResult
}

function retryableStoreFailure(options: TurnExecutionOptions, error: unknown): boolean {
  const signal = options.signal ?? new AbortController().signal
  return !isSessionPauseRequestedError(error) && !signalWasInterrupted(signal)
    && !signal.aborted && !options.isOwnershipLost?.(error, signal)
    && !(error instanceof TurnQuestionStoreError)
}

async function commitQuestion(
  options: TurnExecutionOptions, stepId: string, toolCallId: string, now: () => Date,
): Promise<TurnEngineResult> {
  if (!options.store.waitForQuestion) throw new TurnEngineError("invalid_output", "Native question wait store is unavailable")
  try {
    const receipt = await options.store.waitForQuestion({ identity: options.identity, stepId, toolCallId, now: now() })
    if (receipt.status === "answered") throw new PreparedQuestionRetryError()
    return { status: "waiting_for_user", waitId: receipt.waitId, stepCount: 0, toolCallCount: 0 }
  } catch (error: unknown) {
    if (error instanceof TurnQuestionSteeringRefreshCommittedError) throw error
    if (isPreparedQuestionRetryError(error) || error instanceof TurnStateRefreshRetryError || !retryableStoreFailure(options, error)) throw error
    throw new PreparedQuestionRetryError()
  }
}

export async function readPendingNativeQuestion(options: TurnExecutionOptions, now: () => Date): Promise<TurnQuestionRecovery | null> {
  if (options.identity.kind !== "turn" || !options.store.readPendingQuestion) return null
  try { return await options.store.readPendingQuestion({ identity: options.identity, now: now() }) }
  catch (error: unknown) {
    if (error instanceof OrphanPauseUsageRecoveredError) throw new TurnStateRefreshRetryError()
    if (!retryableStoreFailure(options, error)) throw error
    throw new PreparedQuestionRetryError()
  }
}

export async function recoverableNativeQuestionCalls(
  options: TurnExecutionOptions, calls: readonly ToolCallRecovery[], now: () => Date,
): Promise<readonly ToolCallRecovery[]> {
  if (!calls.some(item => item.call.name === "agent.ask_user")) return calls
  if (options.identity.kind !== "turn" || options.identity.taskId !== options.identity.rootTaskId) throw new TurnStateRefreshRetryError()
  const pending = await readPendingNativeQuestion(options, now)
  if (!pending) throw new TurnStateRefreshRetryError()
  if (pending?.status === "replayable") {
    const askCalls = calls.filter(item => item.call.name === "agent.ask_user")
    const matching = calls.filter(item => item.call.name === "agent.ask_user" && item.call.id === pending.toolCallId
      && item.stepId === pending.stepId && item.callItem.id === pending.callItemId && item.toolVersion === "1"
      && nativeQuestionResultMatches(item.call.arguments, pending.intent)
      && (item.action === "replay" && item.durableResult == null
        || item.action === "reconcile" && item.durableResult?.id === item.call.id && item.durableResult.toolName === "agent.ask_user"
          && item.durableResult.toolVersion === "1" && item.durableResult.status === "completed" && item.durableResult.errorCode === null
          && isSafeIncompleteQuestionOutput(item.call.arguments, item.durableResult.output)))
    if (askCalls.length !== 1 || matching.length !== 1) throw new TurnStateRefreshRetryError()
    const replay = matching[0]!
    return calls.map(item => item === replay && item.action === "reconcile" ? { ...item, action: "replay" } : item)
  }
  if (pending.status === "none") return calls.filter(item => item.call.name !== "agent.ask_user")
  if (calls.some(item => item.call.name === "agent.ask_user")) throw new TurnStateRefreshRetryError()
  return calls
}

export async function recoverPendingNativeQuestion(
  options: TurnExecutionOptions, now: () => Date, stepCount: number, toolCallCount: number,
  recovered?: TurnQuestionRecovery | null,
): Promise<TurnEngineResult | null> {
  const pending = recovered === undefined ? await readPendingNativeQuestion(options, now) : recovered
  const renewal = readTurnLocationRenewal(options)
  if (pending?.status === "renewal_required") {
    if (!renewal) throw new TurnEngineError("persistence_conflict", "Objective location renewal has no matching context")
    return null
  }
  if (renewal && (!pending || !("toolCallId" in pending) || pending.status === "answered"
    || pending.stepId !== renewal.stepId || pending.toolCallId !== renewal.toolCallId)) {
    throw new TurnEngineError("persistence_conflict", "Objective location renewal no longer matches the durable question")
  }
  if (!pending) return null
  if (pending.status === "replayable") throw new TurnStateRefreshRetryError()
  if (pending.status === "none" || pending.status === "answered") return null
  if (pending.status === "closed" || pending.status === "not_current") {
    throw new TurnQuestionStoreError("question_not_current", "Native question is no longer current")
  }
  if (pending.status === "waiting") return { status: "waiting_for_user", waitId: pending.waitId, stepCount, toolCallCount }
  const result = await commitQuestion(options, pending.stepId, pending.toolCallId, now)
  return { ...result, stepCount, toolCallCount }
}

export function questionWaitResult(
  options: TurnExecutionOptions, stepId: string, toolCallId: string, now: () => Date,
  stepCount: number, toolCallCount: number,
): Promise<TurnEngineResult> {
  return commitQuestion(options, stepId, toolCallId, now).then(result => ({ ...result, stepCount, toolCallCount }))
}

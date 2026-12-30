import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { randomUUID } from "node:crypto"
import { signalWasInterrupted } from "../interrupt/registry.js"
import type { FinalResponse } from "../finalizer.js"
import { consumeTaskJobSourceProof } from "../tools/analyst-job-source-proof.js"
import { toRepositoryJson, type JobSourceProofCompletion, type TurnEngineEventInput, type TurnEngineItemPhase, type TurnEngineItemStatus, type TurnEngineItemType } from "./turn-engine-types.js"
import { executionId, executionKey, type ExecutionItemHandle, type TurnExecutionOptions } from "./turn-execution-types.js"
import type { TurnEngineStep, TurnEngineToolCall, TurnEngineToolResult } from "./turn-engine-types.js"
import type { ChildWaitClaimRecovery } from "../subagents/child-durable-wait-replay.js"
import { STEERING_MARKER_EVENT_TYPE } from "../context/steering-marker.js"
import { isSessionPauseRequestedError } from "../session-gate.js"
import { projectWaitCallCompletionPayload } from "./turn-execution-wait-event-projection.js"
import { DEPENDENCY_WAIT_BATCH_REJECTION_ITEM_KEY, DEPENDENCY_WAIT_BATCH_REJECTION_MARKER } from "./dependency-wait-batch-rejection.js"
import { carryAgendaContextBinding, createAgendaContextEventBinder } from "./turn-agenda-context-binding.js"

type BatchAppendEntryBase = { correlationId: string; itemId: string | null; payload: unknown; key: string }
export type BatchAppendEntry = (BatchAppendEntryBase & { type: typeof STEERING_MARKER_EVENT_TYPE; actor?: "system" }) | (BatchAppendEntryBase & { type: string; actor?: never })
export type PersistedToolExecutionReceipt = Readonly<{ toolCallId: string; toolName: string; input: RepositoryJsonValue
  callItem: Readonly<{ id: string; revision: number }>; resultItem: Readonly<{ id: string; revision: number }>
  result: Readonly<{ status: TurnEngineToolResult["status"]; output: RepositoryJsonValue; errorCode: string | null }> }>

export class TurnExecutionEventWriter {
  private causationId: string | null = null
  private readonly key: string
  private readonly contextBinder: ReturnType<typeof createAgendaContextEventBinder>

  constructor(private readonly options: TurnExecutionOptions) { this.key = executionKey(options.identity); this.contextBinder = createAgendaContextEventBinder(options.identity) }

  seedCausationId(id: string): void { if (!id.trim()) throw new Error("event_causation_id_invalid"); this.causationId = id }
  currentCausationId(): string | null { return this.causationId }
  bindAgendaStepContext(context: Parameters<ReturnType<typeof createAgendaContextEventBinder>["bind"]>[0], enabled: boolean): void { this.contextBinder.bind(context, enabled) }

  async append(type: string, correlationId: string, itemId: string | null, payload: unknown, key: string, persist?: (event: Omit<TurnEngineEventInput, "owner">) => Promise<{ id: string }>): Promise<string> {
    const id = this.id(`event:${key}`)
    const causationId = this.causationId
    const mappedType = this.options.lifecycle?.mapEventType?.(type) ?? ownerEventType(this.options.identity.kind, type)
    const safePayload = type === "item.completed" ? projectWaitCallCompletionPayload(payload, itemId) : toRepositoryJson(payload)
    const eventInput = { identity: this.options.identity, id, itemId, type: mappedType, correlationId, causationId, idempotencyKey: this.key + ":event:" + key, payload: safePayload }
    this.contextBinder.attach(eventInput, mappedType)
    const event = await (persist ? persist(carryAgendaContextBinding(eventInput, { ...eventInput })) : this.options.store.appendEvent(eventInput))
    this.causationId = event.id
    await this.notify({ id: event.id, type: mappedType, itemId, correlationId, causationId, payload: safePayload })
    return event.id
  }

  async appendBatch(entries: readonly BatchAppendEntry[]): Promise<readonly string[]> {
    if (entries.length === 0) return []
    const appendEvents = this.options.store.appendEvents
    if (!appendEvents) throw new Error("plan_observation_batch_unavailable")
    let causationId = this.causationId
    const pending = entries.map(entry => {
      if (entry.actor !== undefined && (entry.actor !== "system" || entry.type !== STEERING_MARKER_EVENT_TYPE)) throw new Error("system_actor_requires_steering_marker")
      const id = this.id(`event:${entry.key}`)
      const mappedType = entry.type === STEERING_MARKER_EVENT_TYPE ? STEERING_MARKER_EVENT_TYPE : this.options.lifecycle?.mapEventType?.(entry.type) ?? ownerEventType(this.options.identity.kind, entry.type)
      const payload = entry.type === "item.completed" ? projectWaitCallCompletionPayload(entry.payload, entry.itemId) : toRepositoryJson(entry.payload)
      const event = { identity: this.options.identity, id, itemId: entry.itemId, type: mappedType, correlationId: entry.correlationId, causationId, idempotencyKey: `${this.key}:event:${entry.key}`, payload, ...(entry.actor ? { actor: entry.actor } : {}) }
      causationId = id
      return { ...entry, id, mappedType, payload, event, causationId: event.causationId }
    })
    const saved = await appendEvents(pending.map(entry => entry.event))
    if (saved.length !== pending.length || saved.some(event => typeof event.id !== "string" || !event.id.trim())) throw new Error("plan_observation_batch_result_mismatch")
    const ids = saved.map(event => event.id)
    this.causationId = ids[ids.length - 1] ?? this.causationId
    for (let index = 0; index < pending.length; index += 1) {
      const entry = pending[index]!
      await this.notify({ id: ids[index]!, type: entry.mappedType, itemId: entry.itemId, correlationId: entry.correlationId, causationId: index === 0 ? entry.causationId : ids[index - 1]!, payload: entry.payload })
    }
    return ids
  }
  async startItem(input: { id: string; stepId: string | null; type: TurnEngineItemType; phase: TurnEngineItemPhase; content: unknown; now: Date }): Promise<ExecutionItemHandle> {
    const item = await this.options.store.createItem({ identity: this.options.identity, itemId: input.id, stepId: input.stepId, type: input.type, status: "started", phase: input.phase, content: toRepositoryJson(input.content), now: input.now })
    await this.append("item.started", input.stepId ?? this.options.identity.turnId, item.id, { itemId: item.id, type: input.type, phase: input.phase }, `item-started:${item.id}`)
    return { id: item.id, type: input.type, phase: input.phase, revision: item.revision }
  }

  async updateItem(handle: ExecutionItemHandle, status: TurnEngineItemStatus, content: unknown, now: Date, key: string, eventContent: unknown = content, sourceProof?: JobSourceProofCompletion): Promise<void> {
    if (sourceProof && (status !== "completed" || handle.type !== "tool_result")) throw new Error("job_source_proof_result_item_required")
    const update = {
      identity: this.options.identity, itemId: handle.id, expectedRevision: handle.revision, status, phase: handle.phase,
      content: toRepositoryJson(content), startedAt: now, completedAt: status === "completed" || status === "failed" || status === "interrupted" ? now : null, now,
      ...(sourceProof ? { jobSourceProof: sourceProof } : {}),
    }
    const item = await this.options.store.updateItem(update)
    handle.revision = item.revision
    await this.append(status === "completed" ? "item.completed" : "item.delta", handle.id, handle.id, { itemId: handle.id, status, content: toRepositoryJson(eventContent) }, `${key}:${handle.id}:${handle.revision}`)
  }

  async completeItem(handle: ExecutionItemHandle, content: unknown, now: Date, key: string, eventContent: unknown = content, sourceProof?: JobSourceProofCompletion): Promise<void> {
    await this.updateItem(handle, "completed", content, now, key, eventContent, sourceProof)
  }

  async failItem(handle: ExecutionItemHandle, errorCode: string, now: Date, key: string): Promise<void> {
    const item = await this.options.store.updateItem({
      identity: this.options.identity, itemId: handle.id, expectedRevision: handle.revision, status: "failed", phase: handle.phase,
      content: { errorCode }, startedAt: now, completedAt: now, now,
    })
    handle.revision = item.revision
    await this.append("item.failed", handle.id, handle.id, { itemId: handle.id, errorCode }, `${key}:${handle.id}:${handle.revision}`)
  }

  private id(prefix: string): string { return this.options.idFactory?.(executionId(this.options.identity, prefix)) ?? `${executionId(this.options.identity, prefix)}:${randomUUID()}` }
  private async notify(event: { id: string; type: string; itemId: string | null; correlationId: string; causationId: string | null; payload: RepositoryJsonValue }): Promise<void> {
    if (this.options.subscribe) await Promise.resolve(this.options.subscribe(event)).catch(() => undefined)
  }
}

export function itemContent(text: string): RepositoryJsonValue { return { text } }

export async function executeToolWithItems(
  options: TurnExecutionOptions,
  writer: TurnExecutionEventWriter,
  step: TurnEngineStep,
  call: TurnEngineToolCall,
  now: () => Date,
  onCallItemPersisted?: () => void,
  onResultItemPersisted?: (receipt: PersistedToolExecutionReceipt) => void,
): Promise<TurnEngineToolResult> {
  const input = toRepositoryJson(call.arguments)
  const toolVersion = options.toolVersionForCall?.(call.name) ?? "1"
  const rejectionMarker = options.dependencyWaitBatchRejected === true
    ? { [DEPENDENCY_WAIT_BATCH_REJECTION_ITEM_KEY]: DEPENDENCY_WAIT_BATCH_REJECTION_MARKER }
    : {}
  const callItem = await writer.startItem({
    id: itemId(options, `item:tool-call:${call.id}`), stepId: step.id, type: "tool_call", phase: null,
    content: { toolCallId: call.id, toolName: call.name, toolVersion, input, ...rejectionMarker }, now: now(),
  })
  onCallItemPersisted?.()
  const startKey = options.childWaitCallStartKey?.(step.id, call) ?? `tool-started:${call.id}`
  let startedEventId: string
  try { startedEventId = await writer.append("tool_call.started", call.id, callItem.id, { toolCallId: call.id, toolName: call.name, taskId: options.identity.taskId }, startKey) }
  catch (error: unknown) {
    if (!isSessionPauseRequestedError(error)) throw error
    const interruptedCall = { toolCallId: call.id, toolName: call.name, status: "interrupted", errorCode: "session_pause_requested" }
    const interruptedPrivateCall = options.dependencyWaitBatchRejected === true
      ? { ...interruptedCall, toolVersion, input, ...rejectionMarker }
      : interruptedCall
    await writer.updateItem(callItem, "interrupted", interruptedPrivateCall, now(), "tool-start-denied", interruptedCall)
    throw error
  }
  if (startKey !== `tool-started:${call.id}`) options.childWaitCallStarted?.(step.id, call, startedEventId)
  let result: TurnEngineToolResult
  let pauseError: unknown
  try {
    result = await options.executeTool({
      scope: options.scope, sessionId: options.identity.sessionId, turnId: options.identity.turnId, stepId: step.id,
      taskId: options.identity.taskId, rootTaskId: options.identity.rootTaskId, actorRole: options.actorRole,
      signal: options.signal ?? new AbortController().signal, capabilities: options.capabilities,
      call: { id: call.id, toolName: call.name, toolVersion, input: call.arguments },
    })
  } catch (error: unknown) {
    if (signalWasInterrupted(options.signal ?? new AbortController().signal)) throw error
    if (isSessionPauseRequestedError(error)) {
      pauseError = error
      result = { id: call.id, toolName: call.name, toolVersion, status: "failed", errorCode: "session_pause_requested" }
    } else result = { id: call.id, toolName: call.name, toolVersion, status: "failed", errorCode: "tool_execution_failed" }
  }
  if (toolVersion === "2" && (result.id !== call.id || result.toolName !== call.name || result.toolVersion !== toolVersion)) {
    result = { id: call.id, toolName: call.name, toolVersion, status: "failed", errorCode: "tool_result_identity_mismatch" }
  }
  const sourceDraft = result.status === "completed" && result.errorCode === null && options.identity.kind === "task"
    && options.actorRole === "subagent" && !options.signal?.aborted && result.id === call.id && result.toolName === call.name && result.toolVersion === "1"
    ? consumeTaskJobSourceProof(result.output, { id: call.id, toolName: call.name, toolVersion: "1", scope: options.scope,
      sessionId: options.identity.sessionId, turnId: options.identity.turnId, stepId: step.id,
      taskId: options.identity.taskId, rootTaskId: options.identity.rootTaskId, actorRole: options.actorRole,
      ownerId: options.identity.ownerId, attemptCount: options.identity.attemptCount }) : null
  const completedCall = {
    toolCallId: call.id, toolName: call.name, toolVersion: result.toolVersion,
    status: result.status, errorCode: result.errorCode, input,
  }
  await writer.completeItem(callItem, { ...completedCall, ...rejectionMarker }, now(), `tool-call-completed:${call.id}`, completedCall)
  const sourceProof = sourceDraft ? { ...sourceDraft, callItemId: callItem.id, callItemRevision: callItem.revision } : undefined
  await writer.append(
    result.status === "completed" ? "tool_call.completed" : "tool_call.failed", call.id, callItem.id,
    { toolCallId: call.id, toolName: call.name, status: result.status, errorCode: result.errorCode, taskId: options.identity.taskId },
    `tool-finished:${call.id}`,
  )
  const resultItem = await writer.startItem({
    id: itemId(options, `item:tool-result:${call.id}`), stepId: step.id, type: "tool_result", phase: null,
    content: { toolCallId: call.id, output: toRepositoryJson(result.output ?? null), errorCode: result.errorCode }, now: now(),
  })
  const output = toRepositoryJson(result.output ?? null)
  await writer.completeItem(resultItem, { toolCallId: call.id, output, errorCode: result.errorCode }, now(), `tool-result-completed:${call.id}`, undefined, sourceProof)
  onResultItemPersisted?.({ toolCallId: call.id, toolName: call.name, input,
    callItem: { id: callItem.id, revision: callItem.revision }, resultItem: { id: resultItem.id, revision: resultItem.revision },
    result: { status: result.status, output, errorCode: result.errorCode } })
  if (pauseError) throw pauseError
  return result
}

/** Reconciles a claimed child wait using its validated stored receipt, never the wait dispatcher. */
export async function persistChildWaitClaimRecovery(
  options: TurnExecutionOptions, writer: TurnExecutionEventWriter, recovery: ChildWaitClaimRecovery, now: () => Date,
): Promise<TurnEngineToolResult> {
  const owner = options.identity
  if (owner.kind !== "task" || owner.userId !== recovery.owner.userId || owner.sessionId !== recovery.owner.sessionId
    || owner.turnId !== recovery.owner.turnId || owner.taskId !== recovery.owner.id || owner.rootTaskId !== recovery.owner.rootTaskId
    || owner.ownerId !== recovery.owner.ownerId || owner.attemptCount !== recovery.owner.attemptCount) throw new Error("child_wait_claim_recovery_owner_mismatch")
  if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error("child_wait_claim_recovery_interrupted")
  const call = recovery.call, callItem = { id: recovery.callItem.id, type: "tool_call" as const, phase: null, revision: recovery.callItem.revision }
  const callContent = { toolCallId: call.id, toolName: call.name, toolVersion: "1", status: "completed", errorCode: null, input: toRepositoryJson(call.arguments) }
  writer.seedCausationId(recovery.claimEventId)
  if (recovery.callItem.status === "started") await writer.completeItem(callItem, callContent, now(), `tool-call-completed:${call.id}`)
  else await writer.append("item.completed", callItem.id, callItem.id, { itemId: callItem.id, status: "completed", content: callContent },
    `tool-call-completed:${call.id}:${callItem.id}:${callItem.revision}`)
  await writer.append("tool_call.completed", call.id, callItem.id,
    { toolCallId: call.id, toolName: call.name, status: "completed", errorCode: null, taskId: owner.taskId }, `tool-finished:${call.id}`)
  const resultContent = { toolCallId: call.id, output: toRepositoryJson(recovery.output), errorCode: null }
  const resultItemId = recovery.resultItem?.id ?? itemId(options, `item:tool-result:${call.id}`)
  const resultItem = recovery.resultItem
    ? { id: resultItemId, type: "tool_result" as const, phase: null, revision: recovery.resultItem.revision }
    : await writer.startItem({ id: resultItemId, stepId: recovery.stepId, type: "tool_result", phase: null, content: resultContent, now: now() })
  if (recovery.resultItem?.status === "completed") {
    await writer.append("item.started", recovery.stepId, resultItemId, { itemId: resultItemId, type: "tool_result", phase: null }, `item-started:${resultItemId}`)
    await writer.append("item.completed", resultItemId, resultItemId, { itemId: resultItemId, status: "completed", content: resultContent },
      `tool-result-completed:${call.id}:${resultItemId}:${resultItem.revision}`)
  } else {
    if (recovery.resultItem) await writer.append("item.started", recovery.stepId, resultItemId,
      { itemId: resultItemId, type: "tool_result", phase: null }, `item-started:${resultItemId}`)
    await writer.completeItem(resultItem, resultContent, now(), `tool-result-completed:${call.id}`)
  }
  return { id: call.id, toolName: call.name, toolVersion: "1", status: "completed", output: recovery.output, errorCode: null }
}

export async function publishReasoningSummary(
  writer: TurnExecutionEventWriter, options: TurnExecutionOptions, step: TurnEngineStep, text: string, now: () => Date,
): Promise<void> {
  if (!text || options.publishReasoningSummary !== true) return
  const item = await writer.startItem({ id: itemId(options, `item:reasoning:${step.id}`), stepId: step.id, type: "reasoning_summary", phase: "commentary", content: { body: "" }, now: now() })
  await writer.updateItem(item, "streaming", { body: text }, now(), "reasoning-delta")
  await writer.completeItem(item, { body: text }, now(), "reasoning-completed")
}

export async function publishCommentary(
  writer: TurnExecutionEventWriter, options: TurnExecutionOptions, step: TurnEngineStep, text: string, now: () => Date,
): Promise<void> {
  const item = await writer.startItem({ id: itemId(options, `item:commentary:${step.id}`), stepId: step.id, type: "agent_message", phase: "commentary", content: itemContent(""), now: now() })
  await writer.updateItem(item, "streaming", itemContent(text), now(), "commentary-delta")
  await writer.completeItem(item, itemContent(text), now(), "commentary-completed")
}

export async function publishFinalResponse(
  writer: TurnExecutionEventWriter, options: TurnExecutionOptions, step: TurnEngineStep | null, response: FinalResponse, now: () => Date,
): Promise<ExecutionItemHandle> {
  const item = await writer.startItem({ id: itemId(options, `item:final:${step?.id ?? "turn"}`), stepId: step?.id ?? null, type: "agent_message", phase: "final_answer", content: itemContent(""), now: now() })
  await writer.completeItem(item, { text: response.response, final: toRepositoryJson(response) }, now(), "final-completed")
  return item
}

function itemId(options: TurnExecutionOptions, prefix: string): string { const scoped = executionId(options.identity, prefix); return options.idFactory?.(scoped) ?? `${scoped}:${randomUUID()}` }
function ownerEventType(kind: TurnExecutionOptions["identity"]["kind"], type: string): string { if (kind === "turn" || !type.startsWith("turn.")) return type; return `task.${type.slice("turn.".length)}` }

import {
  schemaVersion,
  type PolicyRole,
  type TenantScope,
  type ToolCallItem,
  type ToolResultItem,
} from "@jobcopilot/agent-protocol"

import type { ExecutionOwner } from "../execution-owner.js"
import { MAX_TOOL_RESULT_BYTES, type ToolResultReferenceRepository } from "./tool-result-reference-types.js"
import { prepareLifecycleValue, prepareSafeValue, prepareScheduledPrepareLifecycleOutput, prepareSponsorshipReviewReceipt, prepareSubagentSpawnReceipt, prepareTaskGraphPlanReceipt, sanitizeLifecyclePreview, type PreparedLifecycleValue, type ToolResultReferenceStore } from "./redaction.js"
import { redactJobReadOutput } from "./job-read-output-redaction.js"
import { isVerifiedToolResultChunk } from "./tool-result-reference-repo.js"
import { hasNativeCoordinationEnvelope, prepareResolvedOwnerWaitLifecycleOutput, prepareVerifiedToolResultChunk } from "./lifecycle-receipt-output.js"
import { prepareScoutDelegateLifecycleOutput } from "./scout-delegate-output-redaction.js"
import { prepareScoutResultsOutput } from "./scout-results-output-redaction.js"
import { prepareTaskGraphRetirementLifecycleOutput } from "./task-graph-retirement-output-redaction.js"
import { bindScoutJobSourceProof, captureScoutJobSourceProof, rememberScoutJobSourceRequest } from "./job-source-proof.js"
import { ToolExecutionError, type ToolLifecycleFailure, type ToolLifecyclePayload } from "./types.js"
import { isTaskGraphResultPageLike, prepareAgentListLifecycleInput, prepareTaskGraphResultPageOutput } from "./task-graph-result-page-redaction.js"
import { prepareAgentListLifecycleOutput } from "./agent-list-output-redaction.js"

export type ToolLifecyclePhase = "started" | "progress" | "completed" | "failed" | "cancelled"
export type DiscoveryAttemptLifecycleEvent = Readonly<{ call: LifecycleCall; phase: "started" }>
  | Readonly<{ call: LifecycleCall; phase: "completed" | "failed" | "cancelled"; output: unknown }>
export interface ToolLifecycleEvent {
  readonly phase: ToolLifecyclePhase
  readonly eventType: string
  readonly item: ToolCallItem | ToolResultItem
  readonly payload: ToolLifecyclePayload
}
export interface ToolLifecycleSink {
  append(event: ToolLifecycleEvent): Promise<void>
}
export type ToolLifecycleOwnerContext = {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly taskId?: string
  readonly rootTaskId?: string
  readonly toolCallId?: string
}
export type ToolLifecycleOwnerResolver = (context: ToolLifecycleOwnerContext) => ExecutionOwner
export class InMemoryToolLifecycleSink implements ToolLifecycleSink {
  readonly events: ToolLifecycleEvent[] = []
  async append(event: ToolLifecycleEvent): Promise<void> {
    this.events.push(event)
  }

  replay(): ToolLifecycleEvent[] {
    return this.events.map((event) => ({ ...event, item: { ...event.item }, payload: { ...event.payload } }))
  }
}
export interface ToolLifecycleOptions {
  readonly sink: ToolLifecycleSink
  /** Legacy test seam; oversized values never fall back to this store. */
  readonly references?: ToolResultReferenceStore
  readonly durableResults?: ToolResultReferenceRepository
  readonly resolveOwner?: ToolLifecycleOwnerResolver
  /** Server-only observer for the active generic Scout attempt; never awaited or allowed to alter a tool result. */
  readonly onDiscoveryAttemptLifecycleEvent?: (event: DiscoveryAttemptLifecycleEvent) => void
  readonly maxEventBytes?: number
  readonly now?: () => string
}
export class ToolLifecycle {
  private readonly now: () => string
  private readonly maxEventBytes: number
  private readonly inputs = new Map<string, unknown>()
  private readonly pageCalls = new Set<string>()
  constructor(private readonly options: ToolLifecycleOptions) {
    this.now = options.now ?? (() => new Date().toISOString())
    this.maxEventBytes = options.maxEventBytes ?? 8 * 1024
  }
  async started(call: LifecycleCall, input: unknown): Promise<void> {
    const timestamp = this.now()
    rememberScoutJobSourceRequest(call, input, this.options.resolveOwner)
    const listInput = call.toolName === "agent.list" ? prepareAgentListLifecycleInput(input, this.maxEventBytes) : null
    if (listInput?.pageRequest) this.pageCalls.add(call.id)
    else this.pageCalls.delete(call.id)
    const safeInput = listInput?.safeInput ?? sanitizeLifecyclePreview(input, this.maxEventBytes)
    this.inputs.set(call.id, safeInput)
    const item: ToolCallItem = {
      schemaVersion,
      id: `tool-item:${call.id}`,
      sessionId: call.sessionId,
      turnId: call.turnId,
      stepId: call.stepId,
      status: "started",
      createdAt: timestamp,
      updatedAt: timestamp,
      type: "tool_call",
      toolCallId: call.id,
      toolName: call.toolName,
      input: safeInput,
    }
    await this.options.sink.append({ phase: "started", eventType: "tool_call.started", item, payload: this.payload(call, "started", { input: safeInput }) })
    this.observeDiscoveryAttempt({ call, phase: "started" })
  }

  async progress(call: LifecycleCall, progress: unknown): Promise<void> {
    const timestamp = this.now()
    const safeProgress = sanitizeLifecyclePreview(progress, this.maxEventBytes)
    const item: ToolCallItem = {
      schemaVersion,
      id: `tool-item:${call.id}`,
      sessionId: call.sessionId,
      turnId: call.turnId,
      stepId: call.stepId,
      status: "streaming",
      createdAt: timestamp,
      updatedAt: timestamp,
      type: "tool_call",
      toolCallId: call.id,
      toolName: call.toolName,
      input: this.inputs.get(call.id) ?? null,
    }
    await this.options.sink.append({ phase: "progress", eventType: "tool_call.progress", item, payload: this.payload(call, "streaming", { progress: safeProgress }) })
  }
  async completed(call: LifecycleCall, output: unknown, signal?: AbortSignal): Promise<unknown> { return this.result(call, "completed", null, output, signal) }
  async failed(call: LifecycleCall, phase: "failed" | "cancelled", errorCode: string, failure: ToolLifecycleFailure): Promise<unknown> {
    return this.result(call, phase, errorCode, failure.kind === "diagnostic" ? null : failure.output, undefined, failure.kind === "diagnostic" ? { detail: failure.detail } : undefined)
  }
  private async result(call: LifecycleCall, phase: "completed" | "failed" | "cancelled", errorCode: string | null, output: unknown, signal?: AbortSignal, diagnostic?: { detail: unknown }): Promise<unknown> {
    const timestamp = this.now()
    const sourceProof = captureScoutJobSourceProof(call, phase === "completed" ? output ?? null : null, this.options.resolveOwner)
    const pageCall = this.pageCalls.delete(call.id)
    const discoveryObservation = { output: output ?? null }
    const safeOutput = phase === "completed"
      ? await this.persistCompletedOutput(call, output ?? null, pageCall, discoveryObservation)
      : diagnostic ? null : sanitizeLifecyclePreview(output ?? null, this.maxEventBytes)
    const safeFailureDetail = diagnostic ? sanitizeLifecyclePreview(diagnostic.detail, this.maxEventBytes) : undefined
    if (phase === "completed" && signal?.aborted) throw new ToolExecutionError("cancelled", "Tool execution was interrupted")
    const item: ToolResultItem = {
      schemaVersion,
      id: `tool-result-item:${call.id}`,
      sessionId: call.sessionId,
      turnId: call.turnId,
      stepId: call.stepId,
      status: phase === "completed" ? "completed" : phase === "cancelled" ? "interrupted" : "failed",
      createdAt: timestamp,
      updatedAt: timestamp,
      type: "tool_result",
      toolCallId: call.id,
      output: safeOutput,
      errorCode,
    }
    if (phase === "completed" && signal?.aborted) throw new ToolExecutionError("cancelled", "Tool execution was interrupted")
    await this.options.sink.append({ phase, eventType: phase === "completed" ? "tool_call.completed" : "tool_call.failed", item, payload: this.payload(call, phase, { ...(phase === "completed" ? {} : { failureKind: diagnostic ? "diagnostic" : "safe_output" }), ...(diagnostic ? { failureDetail: safeFailureDetail } : {}), output: safeOutput, errorCode }) })
    if (phase === "completed" && sourceProof) bindScoutJobSourceProof(safeOutput, call, sourceProof)
    this.inputs.delete(call.id)
    this.observeDiscoveryAttempt({ call, phase, output: phase === "completed" ? discoveryObservation.output : diagnostic?.detail ?? output ?? null })
    return safeOutput
  }
  private async persistCompletedOutput(call: LifecycleCall, output: unknown, pageCall: boolean, discoveryObservation: { output: unknown }): Promise<unknown> {
    let prepared: ReturnType<typeof prepareLifecycleValue>
    const taskGraphPlanReceipt = call.toolName === "agent.plan" || call.toolName === "agent.tailor"
    const nativeFollowup = call.toolName === "agent.followup" && hasNativeCoordinationEnvelope(output)
    if (call.toolName === "agent.list" && (pageCall || isTaskGraphResultPageLike(output))) {
      try { prepared = prepareTaskGraphResultPageOutput(output) }
      catch { throw new ToolExecutionError("task_graph_result_page_invalid", "TaskGraph result page is invalid") }
    } else if (call.toolName === "agent.list") {
      try { prepared = prepareAgentListLifecycleOutput(output, call) }
      catch { throw new ToolExecutionError("agent_list_output_invalid", "Agent list output is invalid") }
    } else if (taskGraphPlanReceipt) {
      try {
        prepared = prepareTaskGraphPlanReceipt(output)
      } catch {
        throw new ToolExecutionError("task_graph_receipt_invalid", "TaskGraph receipt is invalid")
      }
    } else if (call.toolName === "agent.spawn" || call.toolName === "spawn_subagent") {
      try {
        prepared = prepareSubagentSpawnReceipt(output, call)
      } catch {
        throw new ToolExecutionError("subagent_spawn_receipt_invalid", "Subagent spawn receipt is invalid")
      }
    } else if (nativeFollowup) {
      try {
        prepared = prepareSubagentSpawnReceipt(output, call)
      } catch {
        throw new ToolExecutionError("native_coordination_receipt_invalid", "Native coordination receipt is invalid")
      }
    } else if (call.toolName === "agent.wait" || call.toolName === "wait_subagents") {
      prepared = prepareResolvedOwnerWaitLifecycleOutput(output, call.toolName,
        () => this.options.resolveOwner?.({ ...call, toolCallId: call.id }))
    } else if (call.toolName === "agent.review_sponsorship") {
      try { prepared = prepareSponsorshipReviewReceipt(output, call) } catch { throw new ToolExecutionError("sponsorship_review_receipt_invalid", "Sponsorship review receipt is invalid") }
    } else if (call.toolName === "scheduled.application.prepare") {
      try {
        if (!call.taskId) throw new Error("scheduled_prepare_task_id_missing")
        prepared = prepareScheduledPrepareLifecycleOutput(output, call.taskId)
      } catch {
        throw new ToolExecutionError("scheduled_prepare_lifecycle_output_invalid", "Scheduled Prepare output is invalid")
      }
    } else if (call.toolName === "scout.delegate") {
      prepared = prepareScoutDelegateLifecycleOutput(output, call) ?? prepareLifecycleValue(output)
    } else if (call.toolName === "agent.retire_superseded_scout") {
      prepared = prepareTaskGraphRetirementLifecycleOutput(output, call) ?? prepareLifecycleValue(output)
    } else if (call.toolName === "jobs.search" || call.toolName === "jobs.get" || call.toolName === "jobs.discover") {
      prepared = prepareSafeValue(redactJobReadOutput(call.toolName, output))
    } else if (call.toolName === "tool_results.read") {
      let owner: ExecutionOwner | undefined
      try { owner = this.options.resolveOwner?.({ ...call, toolCallId: call.id }) } catch { owner = undefined }
      const verified = owner && isVerifiedToolResultChunk(output, owner, call.id)
        ? prepareVerifiedToolResultChunk(output)
        : null
      prepared = verified ?? prepareLifecycleValue(output)
    } else {
      const scoutResults = call.toolName === "scout.results" ? prepareScoutResultsOutput(output) : null
      prepared = scoutResults === null ? prepareLifecycleValue(output) : prepareSafeValue(scoutResults)
    }
    if (call.toolName === "jobs.discover") discoveryObservation.output = output
    if (prepared.sizeBytes > MAX_TOOL_RESULT_BYTES) {
      throw new ToolExecutionError("tool_result_too_large", "Tool result exceeds the 1 MiB limit")
    }
    const inlineLimit = call.toolName === "jobs.discover" ? Math.min(this.maxEventBytes, 6 * 1024) : this.maxEventBytes
    if (prepared.sizeBytes <= inlineLimit) return prepared.safe
    if (taskGraphPlanReceipt || call.toolName === "agent.spawn" || call.toolName === "spawn_subagent" || nativeFollowup) {
      throw new ToolExecutionError("tool_result_too_large", "Agent receipt exceeds the lifecycle event limit")
    }
    if (!this.options.durableResults || !this.options.resolveOwner) {
      throw new ToolExecutionError("tool_result_storage_unavailable", "Durable tool result storage is unavailable")
    }
    try {
      const owner = this.options.resolveOwner({ ...call, toolCallId: call.id })
      const record = await this.options.durableResults.put(owner, {
        stepId: call.stepId,
        toolCallId: call.id,
        value: prepared.safe,
      })
      const reference = { $ref: record.id, sizeBytes: record.byteCount, sha256: record.sha256 }
      return reference
    } catch (error: unknown) {
      if (error instanceof ToolExecutionError) throw error
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : "tool_result_storage_failed"
      throw new ToolExecutionError(code, "Durable tool result storage failed")
    }
  }
  private observeDiscoveryAttempt(event: DiscoveryAttemptLifecycleEvent): void {
    if (event.call.toolName !== "jobs.discover") return
    try { this.options.onDiscoveryAttemptLifecycleEvent?.(event) } catch { /* Observation cannot change a committed tool outcome. */ }
  }
  private payload(call: LifecycleCall, status: string, extra: Record<string, unknown>): ToolLifecyclePayload {
    return { toolCallId: call.id, toolName: call.toolName, toolVersion: call.toolVersion, status, ...extra } as ToolLifecyclePayload
  }
}

export type LifecycleCall = Readonly<{ id: string; toolName: string; toolVersion: string; scope?: Pick<TenantScope, "userId">
  sessionId: string; turnId: string; stepId: string; taskId?: string; rootTaskId?: string; actorRole?: PolicyRole }>

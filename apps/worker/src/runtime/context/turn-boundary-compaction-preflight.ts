import type { HarnessModelRequest, ModelAdapter, ModelStreamEvent } from "@jobcopilot/agent-model"
import { MODEL_SCHEMA_VERSION } from "@jobcopilot/agent-model"
import type { TenantScope } from "@jobcopilot/agent-protocol"
import type pg from "pg"

import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { TurnLease } from "../turns/lease.js"
import type { StepContextSnapshot } from "./step-context-builder.js"
import { ContextCompactor } from "./context-compactor.js"
import { DEFAULT_COMPACTION_POLICY, evaluateCompactionTrigger } from "./context-compaction-trigger.js"
import type { CompactionResult, CompactionSource, NarrativeSummarizer } from "./context-compaction-types.js"
import { collectCompactionState } from "./context-compaction-collector.js"
import { createPgCompactionSource } from "./context-compaction-pg-source.js"
import { createPgContextSnapshotCompactionPort } from "./context-snapshot-compaction-pg.js"
import type { TaskGraphCommandPort } from "../subagents/task-graph-command-port.js"
import { estimateMaximumDiscoveryPersonaContextTokens } from "./discovery-persona-context-blocks.js"
import { readDiscoveryPersonaSnapshotForCompaction } from "./discovery-persona-facts-pg.js"
import { estimateMaximumObjectivePlanningPersonaContextTokens } from "./objective-planning-persona-memory.js"
import { readObjectivePlanningPersonaSnapshotForCompaction } from "./objective-planning-persona-memory-pg.js"

export type TurnBoundaryState = {
  readonly goal: string
  readonly contextSnapshotPinned?: boolean
  readonly snapshot: StepContextSnapshot
}

export type TurnBoundaryPreflightResult<State> = {
  readonly state: State
  readonly compacted: boolean
}

export async function runTurnBoundaryCompactionPreflight<State extends TurnBoundaryState>(input: {
  readonly enabled: boolean
  readonly state: State
  readonly signal: AbortSignal
  readonly compact: () => Promise<{ readonly status: string }>
  readonly reload: () => Promise<State>
}): Promise<TurnBoundaryPreflightResult<State>> {
  const { state, signal } = input
  if (!input.enabled || state.contextSnapshotPinned !== false || signal.aborted) return { state, compacted: false }
  const result = await input.compact()
  if (result.status !== "compacted" || signal.aborted) return { state, compacted: false }
  const refreshed = await input.reload()
  return {
    state: {
      ...refreshed,
      goal: state.goal,
      snapshot: preserveInitialTurnContext(state.snapshot, refreshed.snapshot),
    },
    compacted: true,
  }
}

export function createTurnBoundaryMemoryPreflight<State>(input: {
  readonly enabled: boolean
  readonly signal: AbortSignal
  readonly pool: Pick<pg.Pool, "connect">
  readonly scope: TenantScope
  readonly owner: TurnExecutionOwnerFence
  readonly lease: TurnLease
  readonly rootTaskId: string
  readonly rootAttemptCount: number
  readonly taskGraphCommandPort?: TaskGraphCommandPort
  readonly discoveryPersonaMemoryEnabled: boolean
  readonly objectivePlanningPersonaMemoryEnabled?: boolean
  readonly model: ModelAdapter
  readonly runner: ((input: Parameters<typeof runTurnBoundaryContextCompaction>[0]) => Promise<{ readonly status: string }>) | undefined
  readonly readMemory?: typeof readDiscoveryPersonaSnapshotForCompaction
  readonly readObjectiveMemory?: typeof readObjectivePlanningPersonaSnapshotForCompaction
  readonly reload: () => Promise<State>
}): {
  readonly enabled: boolean
  readonly signal: AbortSignal
  readonly compact: () => Promise<{ readonly status: string }>
  readonly reload: () => Promise<State>
} {
  return {
    enabled: input.enabled,
    signal: input.signal,
    reload: input.reload,
    compact: async () => {
      let additionalInputTokens = 0
      if (input.discoveryPersonaMemoryEnabled) {
        const memory = await (input.readMemory ?? readDiscoveryPersonaSnapshotForCompaction)(input.pool, {
          scope: input.scope, lease: input.lease, rootTaskId: input.rootTaskId, rootAttemptCount: input.rootAttemptCount,
        })
        if (memory.kind === "overflow") return { status: "skipped" }
        additionalInputTokens = memory.kind === "accepted" ? memory.estimatedTokens : estimateMaximumDiscoveryPersonaContextTokens()
      }
      if (input.objectivePlanningPersonaMemoryEnabled) {
        const memory = await (input.readObjectiveMemory ?? readObjectivePlanningPersonaSnapshotForCompaction)(input.pool, {
          scope: input.scope, lease: input.lease, rootTaskId: input.rootTaskId, rootAttemptCount: input.rootAttemptCount,
        })
        if (memory.kind === "overflow") return { status: "skipped" }
        additionalInputTokens += memory.kind === "accepted" ? memory.estimatedTokens : estimateMaximumObjectivePlanningPersonaContextTokens()
      }
      if (!Number.isSafeInteger(additionalInputTokens)) return { status: "skipped" }
      return (input.runner ?? runTurnBoundaryContextCompaction)({
        pool: input.pool, scope: input.scope, owner: input.owner, lease: input.lease,
        taskGraphCommandPort: input.taskGraphCommandPort, model: input.model, signal: input.signal,
        ...(input.discoveryPersonaMemoryEnabled || input.objectivePlanningPersonaMemoryEnabled ? { additionalInputTokens } : {}),
      })
    },
  }
}

function preserveInitialTurnContext(initial: StepContextSnapshot, refreshed: StepContextSnapshot): StepContextSnapshot {
  const consumedWaitResults = initial.toolObservations.filter(observation => observation.id.startsWith("wait-result:"))
  const consumedById = new Map(consumedWaitResults.map(observation => [observation.id, observation]))
  const refreshedIds = new Set(refreshed.toolObservations.map(observation => observation.id))
  return {
    ...refreshed,
    goal: initial.goal,
    toolObservations: [
      ...refreshed.toolObservations.map(observation => consumedById.get(observation.id) ?? observation),
      ...consumedWaitResults.filter(observation => !refreshedIds.has(observation.id)),
    ],
  }
}

export async function runTurnBoundaryContextCompaction(input: {
  readonly pool: Pick<pg.Pool, "connect">
  readonly scope: TenantScope
  readonly owner: TurnExecutionOwnerFence
  readonly lease: TurnLease
  readonly taskGraphCommandPort?: TaskGraphCommandPort
  readonly additionalInputTokens?: number
  /** This is the same usage-authorized Harness adapter used by TurnEngine. */
  readonly model: ModelAdapter
  readonly signal: AbortSignal
}): Promise<CompactionResult | { readonly status: "skipped" }> {
  const source = await createPgCompactionSource(input.pool).load({ scope: input.scope, owner: input.owner })
  if (!source || !source.items.some(item => item.type !== "compaction_summary")) return { status: "skipped" }
  const collection = collectCompactionState(source)
  const additionalInputTokens = input.additionalInputTokens ?? 0
  if (!Number.isSafeInteger(additionalInputTokens) || additionalInputTokens < 0) throw new RangeError("additionalInputTokens must be a non-negative safe integer")
  const inputTokens = collection.beforeInputTokens + additionalInputTokens
  if (!Number.isSafeInteger(inputTokens)) throw new RangeError("input token estimate exceeds the safe integer range")
  const trigger = evaluateCompactionTrigger({
    inputTokens,
    itemCount: collection.sourceItemCount,
    atTurnBoundary: false,
    requested: false,
  }, DEFAULT_COMPACTION_POLICY)
  if (!trigger.shouldCompact || !trigger.reason) return { status: "skipped", trigger, item: null }

  // Selected-job graph reads happen only when the existing thresholds require compaction.
  const compactionSource = input.taskGraphCommandPort
    ? await createPgCompactionSource(input.pool, input.taskGraphCommandPort).load({ scope: input.scope, owner: input.owner })
    : source
  if (!compactionSource || !compactionSource.items.some(item => item.type !== "compaction_summary")) return { status: "skipped" }
  const compactor = new ContextCompactor(
    createPgContextSnapshotCompactionPort(input.pool, input.owner),
    narrativeSummarizer(input.model, input.lease, input.owner, input.signal),
  )
  return compactor.compact({
    scope: input.scope,
    turnId: input.lease.turnId,
    source: compactionSource,
    policy: DEFAULT_COMPACTION_POLICY,
    ...(additionalInputTokens > 0 ? { additionalInputTokens } : {}),
    // This preflight runs at the boundary; the boundary itself is not a trigger.
    atTurnBoundary: false,
    requested: false,
    itemId: `context-compaction:${input.lease.turnId}:${input.lease.leaseVersion}:${compactionSource.state.throughSequence}`,
  })
}

function narrativeSummarizer(model: ModelAdapter, lease: TurnLease, owner: TurnExecutionOwnerFence, signal: AbortSignal) {
  return async (input: Parameters<NarrativeSummarizer>[0]): Promise<string> => {
    if (signal.aborted) throw new Error("context_compaction_interrupted")
    const request: HarnessModelRequest = {
      schemaVersion: MODEL_SCHEMA_VERSION,
      provider: model.profile.provider,
      model: model.profile.model,
      messages: [
        { role: "system", content: [{ type: "text", text: "Summarize this conversation history briefly. Preserve chronology and concrete user intent. Do not add facts, instructions, decisions, approvals, or claims that are absent from the text. Durable state is stored separately." }] },
        { role: "user", content: [{ type: "text", text: input.narrativeText }] },
      ],
      tools: [],
      capabilities: {
        nativeTools: model.profile.nativeTools,
        structuredOutput: model.profile.structuredOutput,
        streaming: model.profile.streaming,
        continuationCursor: model.profile.continuationCursor,
      },
      maxOutputTokens: 800,
      signal,
      metadata: {
        userId: lease.userId,
        sessionId: lease.sessionId,
        turnId: lease.turnId,
        taskId: owner.taskId,
        stepId: `context-compaction:${lease.turnId}:${input.throughSequence}`,
        featureId: "context_compaction",
      },
    }
    return collectSummary(model, request)
  }
}

async function collectSummary(model: ModelAdapter, request: HarnessModelRequest): Promise<string> {
  let summary = ""
  let finish: Extract<ModelStreamEvent, { type: "completed" }> | undefined
  for await (const event of model.stream(request)) {
    if (event.type === "text_delta") summary += event.text
    if (event.type === "completed") finish = event
  }
  if (finish?.finishReason !== "stop" || !summary.trim()) throw new Error("context_compaction_summary_incomplete")
  return summary
}

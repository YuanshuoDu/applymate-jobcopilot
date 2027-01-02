import { randomUUID } from "node:crypto"
import type { ToolCallRequest, ToolExecutionResult, ToolRouterContext } from "../tools/types.js"
import type { ModelAdapter } from "@jobcopilot/agent-model"

import { signalWasInterrupted } from "../interrupt/registry.js"
import { BudgetExceededError, createTurnBudgetLedger } from "../budget.js"
import { TurnLeaseError, type TurnLease } from "./lease.js"
import type { ModelStepResult } from "./turn-engine-model.js"
import type { TurnEngineToolExecutor, TurnResumeState } from "./turn-engine-types.js"
import { executionId, type TurnExecutionOptions, type TurnExecutionStore } from "./turn-execution-types.js"
import type { TurnBudgetLimits, TurnUsage } from "../budget.js"
import { rootChildSharedStepBudgetEnabled } from "./turn-engine-root-step-reservations.js"
import type { StepContext } from "../context/step-context-builder.js"
import type { PreAgendaStepResume } from "./turn-committed-agenda-resume.js"
import { toRepositoryJson, TurnEngineError } from "./turn-engine-output.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import { parseCognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { committedAgendaReceipt, type CommittedAgendaResume } from "./turn-committed-agenda-resume.js"
import { readCommittedAgendaRetirement } from "./turn-committed-agenda-supersession.js"
import type { TaskExecutionOwnerFence } from "../execution-owner.js"
import { conflict } from "./turn-engine-terminal-commit.js"
import { lockTurnEngineOpenSession, turnEngineTenantTransaction, type TurnEnginePool, type TurnEngineRow } from "./turn-engine-owner-sql.js"

export type ObjectiveProgressContextBuilder = TurnExecutionOptions["contextBuilder"] & { readonly objectiveProgressGoalRevision?: () => string | undefined }
export function turnErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code
  return "turn_execution_failed"
}
export function makeStepUpdate(lease: TurnLease, stepId: string, output: ModelStepResult | null, status: "completed" | "failed" | "interrupted" | "waiting_for_tool" | "waiting_for_approval" | "waiting_for_user", now: Date, errorCode: string | null = null) {
  return {
    lease, stepId, status, finishReason: output?.finishReason ?? null, errorCode,
    inputTokens: output?.usage?.inputTokens ?? 0, outputTokens: output?.usage?.outputTokens ?? 0,
    estimatedCostUsd: output?.usage?.estimatedCostUsd ?? 0, now,
  }
}
export function createToolRouterExecutor(router: {
  execute(context: ToolRouterContext, request: ToolCallRequest): Promise<ToolExecutionResult>
}): TurnEngineToolExecutor {
  return (input) => router.execute({
    scope: input.scope, sessionId: input.sessionId, turnId: input.turnId, stepId: input.stepId,
    taskId: input.taskId, rootTaskId: input.rootTaskId,
    signal: input.signal, capabilities: input.capabilities, actorRole: input.actorRole ?? "orchestrator",
    remainingTurnSteps: input.remainingTurnSteps,
  }, input.call)
}
export function withRemainingTurnStepBudget(options: TurnExecutionOptions, budget: ReturnType<typeof createTurnBudgetLedger>,
  sharedRemaining: () => number | undefined = () => undefined): TurnExecutionOptions {
  return {
    ...options,
    executeTool: input => {
      const shared = options.identity.kind === "turn" ? sharedRemaining() : undefined
      if (rootChildSharedStepBudgetEnabled() && options.identity.kind === "turn" && shared === undefined) {
        throw new TurnEngineError("persistence_conflict", "Shared Root and child Step budget is unavailable")
      }
      return options.executeTool({ ...input,
        remainingTurnSteps: options.identity.kind === "turn" ? boundedRemaining(remainingTurnSteps(budget), shared) : undefined })
    },
  }
}
function boundedRemaining(local: number | undefined, shared: number | undefined): number | undefined {
  if (local === undefined) return shared
  if (shared === undefined) return local
  return Math.min(local, shared)
}
function remainingTurnSteps(budget: ReturnType<typeof createTurnBudgetLedger>): number | undefined {
  const snapshot = budget.snapshot()
  const limit = snapshot.limits.maxSteps
  if (limit === undefined) return undefined
  const remaining = limit - snapshot.used.steps - snapshot.reserved.steps
  return Number.isFinite(remaining) ? Math.max(0, Math.floor(remaining)) : 0
}

/** Keep durable usage and step ceilings in force after a lease recovery. */
export function resumedBudgetLimits(limits: TurnBudgetLimits | undefined, resume: TurnResumeState | undefined): TurnBudgetLimits | undefined {
  if (!limits || !resume) return limits
  return {
    ...(limits.maxSteps === undefined ? {} : { maxSteps: Math.max(0, limits.maxSteps - resume.stepCount) }),
    ...(limits.maxToolCalls === undefined ? {} : { maxToolCalls: Math.max(0, limits.maxToolCalls - resume.toolCallCount) }),
    ...(limits.maxInputTokens === undefined ? {} : { maxInputTokens: Math.max(0, limits.maxInputTokens - resume.usage.inputTokens) }),
    ...(limits.maxOutputTokens === undefined ? {} : { maxOutputTokens: Math.max(0, limits.maxOutputTokens - resume.usage.outputTokens) }),
    ...(limits.maxCostUsd === undefined ? {} : { maxCostUsd: Math.max(0, limits.maxCostUsd - resume.usage.estimatedCostUsd) }),
  }
}

export function totalTurnUsage(previous: TurnUsage | undefined, current: TurnUsage): TurnUsage {
  return {
    inputTokens: (previous?.inputTokens ?? 0) + current.inputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + current.outputTokens,
    estimatedCostUsd: (previous?.estimatedCostUsd ?? 0) + current.estimatedCostUsd,
  }
}
export function isTurnLeaseLoss(error: unknown, signal: AbortSignal): boolean {
  return error instanceof TurnLeaseError || signal.aborted
}
export function makeExecutionId(options: TurnExecutionOptions, prefix: string): string {
  const scoped = executionId(options.identity, prefix)
  return options.idFactory?.(scoped) ?? `${scoped}:${randomUUID()}`
}
export function assertExecutionAlive(options: TurnExecutionOptions, signal: AbortSignal): void {
  if (signalWasInterrupted(signal)) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Execution was interrupted")
  }
  if (signal.aborted) throw options.signalError?.() ?? new Error("execution_lost")
}
export function canPersistFinalResponse(options: TurnExecutionOptions): boolean {
  return options.identity.kind === "turn" && options.lifecycle?.persistFinalResponse !== false
}

export function canEmitTurnCompleted(options: TurnExecutionOptions): boolean {
  return options.identity.kind === "turn" && options.lifecycle?.emitTurnCompleted !== false
}

type BudgetSnapshot = ReturnType<ReturnType<typeof createTurnBudgetLedger>["snapshot"]>

export function assertModelAllowance(snapshot: BudgetSnapshot): void {
  const checks = [
    ["input_tokens", snapshot.limits.maxInputTokens, snapshot.used.inputTokens + snapshot.reserved.inputTokens],
    ["output_tokens", snapshot.limits.maxOutputTokens, snapshot.used.outputTokens + snapshot.reserved.outputTokens],
    ["cost_usd", snapshot.limits.maxCostUsd, snapshot.used.estimatedCostUsd + snapshot.reserved.estimatedCostUsd],
  ] as const
  for (const [metric, limit, used] of checks) {
    if (limit !== undefined && used >= limit) throw new BudgetExceededError(metric, limit, used + 1, used)
  }
}

export function updateExecutionStep(options: TurnExecutionOptions, input: Omit<Parameters<TurnExecutionStore["updateStep"]>[0], "identity">): Promise<void> {
  return options.store.updateStep({ identity: options.identity, ...input })
}

function sameInputIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/** Only an exact committed Store receipt authorizes advancing beyond the old Step. */
export async function retirePreAgendaStep(options: TurnExecutionOptions) {
  const proof = options.resume?.preAgendaStep
  const store = options.store as TurnExecutionStore & {
    retirePreAgendaStep?: (input: { identity: TurnExecutionOptions["identity"]; proof: PreAgendaStepResume }) => Promise<Error | undefined>
  }
  if (!proof || !store.retirePreAgendaStep) return undefined
  const result = await store.retirePreAgendaStep({ identity: options.identity, proof })
  if (!result) return undefined
  const receipt = readCommittedAgendaRetirement(result)
  if (!receipt || receipt.stepId !== proof.stepId || receipt.agendaEventId !== proof.committedAgenda.eventId) {
    throw new TurnEngineError("persistence_conflict", "Pre-agenda retirement is inconsistent")
  }
  return receipt
}

export function hasAcceptedAgentPlan(output: ModelStepResult, snapshot: TurnExecutionOptions["snapshot"]): boolean {
  return output.toolCalls.some(call => {
    const value = snapshot.toolObservations.find(item => item.id === `tool-result:${call.id}`)?.content
    if (call.name !== "agent.plan" || !value || typeof value !== "object" || Array.isArray(value)) return false
    const result = value as Record<string, unknown>, plan = result.output
    if (result.toolCallId !== call.id || result.toolName !== call.name || result.status !== "completed" || result.errorCode !== null || !plan || typeof plan !== "object" || Array.isArray(plan)) return false
    const status = (plan as Record<string, unknown>).status; return status === "accepted" || status === "duplicate"
  })
}

export function discoveryReplayOverflowStepIds(error: unknown): readonly string[] {
  if (!error || typeof error !== "object" || Array.isArray(error)) return []
  const stepIds = (error as { discoveryReplayStepIds?: unknown }).discoveryReplayStepIds
  return Array.isArray(stepIds) && stepIds.every(stepId => typeof stepId === "string" && stepId.length > 0) ? stepIds : []
}

/** Forward the original Step to the Store; only its transactional proof check authorizes reuse. */
export async function reopenPreAgendaStep(options: TurnExecutionOptions, signal: AbortSignal, now: () => Date, onStoreAttempt?: () => void) {
  const { identity, resume } = options, proof = resume?.preAgendaStep
  if (!proof) return undefined
  if (!resume || !proof.committedAgenda || identity.kind !== "turn" || identity.taskId !== identity.rootTaskId || options.scope.userId !== identity.userId
    || options.toolCallRecovery?.length || options.recoveredWaitControl || options.childWaitClaimRecovery || options.childWaitOrphanRecovery
    || options.recoveredFinalCandidate !== undefined
    || resume.inputThroughSequence !== proof.inputThroughSequence || !sameInputIds(resume.consumedInputIds, proof.consumedInputIds)
    || resume.nextOrdinal <= proof.ordinal) throw new TurnEngineError("persistence_conflict", "Pre-agenda Step recovery is inconsistent")
  assertExecutionAlive(options, signal)
  onStoreAttempt?.()
  const step = await options.store.startStep({ identity, preAgendaStep: proof, stepId: proof.stepId, ordinal: proof.ordinal,
    attempt: proof.attempt, inputThroughSequence: proof.inputThroughSequence, consumedInputIds: proof.consumedInputIds,
    modelProfileSnapshot: toRepositoryJson(options.model.profile), now: now() })
  if (step.id !== proof.stepId || step.ordinal !== proof.ordinal) throw new TurnEngineError("persistence_conflict", "Pre-agenda Step was replaced")
  return { proof, step }
}

export async function reopenOrRetirePreAgendaStep(options: TurnExecutionOptions, signal: AbortSignal, now: () => Date) {
  let tried = false
  try { return { step: await reopenPreAgendaStep(options, signal, now, () => { tried = true }), retired: undefined } }
  catch (error: unknown) {
    if (!tried || signal.aborted || options.isOwnershipLost?.(error, signal) || error instanceof Error && error.message === "pre_agenda_commit_unconfirmed") throw error
    const retired = await retirePreAgendaStep(options)
    if (!retired) throw error
    return { step: undefined, retired }
  }
}

export function resolveCommittedAgendaReceipt(committed: CommittedAgendaResume | undefined,
  input: Parameters<typeof buildCognitiveAgendaStepReceipt>[0]) {
  const receipt = committed ? committedAgendaReceipt(committed, input) : buildCognitiveAgendaStepReceipt(input)
  if (committed && !receipt) throw new TurnEngineError("persistence_conflict", "Committed agenda no longer matches the current goal or plan")
  return receipt
}

export function assertPreAgendaContext(context: StepContext, proof: Pick<PreAgendaStepResume, "stepId" | "inputThroughSequence" | "consumedInputIds">, identity: TurnExecutionOptions["identity"]): void {
  if (identity.kind !== "turn" || identity.taskId !== identity.rootTaskId || context.stepId !== proof.stepId
    || context.sessionId !== identity.sessionId || context.turnId !== identity.turnId
    || context.inputThroughSequence !== proof.inputThroughSequence || !sameInputIds(context.consumedInputIds, proof.consumedInputIds)) {
    throw new TurnEngineError("persistence_conflict", "Pre-agenda Step context changed")
  }
}

export function retiredPriorAgendaReceipt(json: string, stepId: string, identity: TurnExecutionOptions["identity"]) {
  try {
    const receipt = parseCognitiveAgendaReceipt(JSON.parse(json) as unknown, { sessionId: identity.sessionId, turnId: identity.turnId, taskId: identity.rootTaskId, stepId })
    if (receipt) return receipt
  } catch { /* Invalid persisted receipts fail closed. */ }
  throw new TurnEngineError("persistence_conflict", "Retired agenda receipt is invalid")
}

export async function finalizeScheduledPrepareCancellationStep(pool: TurnEnginePool, input: Readonly<{
  owner: TaskExecutionOwnerFence; stepId: string; inputTokens: number; outputTokens: number; estimatedCostUsd: number; now: Date
}>): Promise<void> {
  if (!Number.isSafeInteger(input.inputTokens) || input.inputTokens < 0 || input.inputTokens > 2_147_483_647
    || !Number.isSafeInteger(input.outputTokens) || input.outputTokens < 0 || input.outputTokens > 2_147_483_647
    || !Number.isFinite(input.estimatedCostUsd) || input.estimatedCostUsd < 0 || input.estimatedCostUsd >= 10_000) throw conflict(`step ${input.stepId} usage`)
  const owner = input.owner
  if (owner.kind !== "task" || !input.stepId.startsWith("scheduled-prepare-model:")) throw conflict(`interrupted step ${input.stepId} owner`)
  return turnEngineTenantTransaction(pool, owner.userId, async client => {
    if (!await lockTurnEngineOpenSession(client, owner)) throw conflict(`interrupted step ${input.stepId} session`)
    const authorized = await client.query<TurnEngineRow>(`SELECT turn."id" FROM "agent_turns" AS turn
      JOIN "sub_agent_tasks" AS owner_task ON owner_task."id" = $4 AND owner_task."sessionId" = turn."sessionId"
        AND owner_task."turnId" = turn."id" AND owner_task."rootTaskId" = $5
      JOIN "sub_agent_tasks" AS root_task ON root_task."id" = $5 AND root_task."sessionId" = turn."sessionId"
        AND root_task."turnId" = turn."id" AND root_task."rootTaskId" = root_task."id"
      WHERE turn."userId" = $1 AND turn."sessionId" = $2 AND turn."id" = $3 AND turn."rootTaskId" = $5
        AND owner_task."attemptCount" = $7 AND owner_task."interruptRequestedAt" IS NOT NULL
        AND ((owner_task."status" = 'running' AND owner_task."leaseOwner" = $6
            AND date_trunc('milliseconds', owner_task."leaseExpiresAt") = date_trunc('milliseconds', $8::timestamptz)
            AND owner_task."leaseExpiresAt" > clock_timestamp())
          OR (owner_task."status" = 'interrupted' AND owner_task."leaseOwner" IS NULL AND owner_task."leaseExpiresAt" IS NULL))
      FOR UPDATE OF turn, owner_task`, [owner.userId, owner.sessionId, owner.turnId, owner.taskId, owner.rootTaskId,
      owner.ownerId, owner.attemptCount, owner.leaseExpiresAt])
    if (!authorized.rows[0]) throw conflict(`interrupted step ${input.stepId} owner`)
    const updated = await client.query(`UPDATE "agent_steps" AS step SET "status" = 'interrupted',
      "finishReason" = 'cancelled', "errorCode" = 'scheduled_prepare_cancelled', "inputTokens" = $1,
      "outputTokens" = $2, "estimatedCostUsd" = $3, "completedAt" = $4::timestamp(3)
      WHERE step."id" = $5 AND step."sessionId" = $6 AND step."turnId" = $7 AND step."taskId" = $8
        AND step."attempt" = $9 AND step."status" = 'streaming' AND step."id" LIKE 'scheduled-prepare-model:%'`, [input.inputTokens, input.outputTokens,
      input.estimatedCostUsd, input.now, input.stepId, owner.sessionId, owner.turnId, owner.taskId, owner.attemptCount])
    if (updated.rowCount !== 1) throw conflict(`interrupted step ${input.stepId} lineage`)
  })
}

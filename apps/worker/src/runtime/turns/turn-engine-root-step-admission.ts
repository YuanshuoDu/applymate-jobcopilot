import type pg from "pg"
import { BudgetExceededError } from "../budget.js"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { readRootStepReservations, rootChildSharedStepBudgetEnabled } from "./turn-engine-root-step-reservations.js"
import { MAX_DIRECT_TARGETS } from "../subagents/root-budget-wait-protocol.js"
import type { PendingRootTaskGraphPlanBudgetAuthority } from "./root-task-graph-pending-plan-budget.js"

type QueryClient = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type RootStepBudgetOwner = Pick<ExecutionOwnerFence, "kind" | "userId" | "sessionId" | "turnId" | "taskId" | "rootTaskId">
export type RootReservedStepPurpose = Readonly<{ kind: "wait" }>
  | Readonly<{ kind: "wake"; waitId: string }>
  | Readonly<{ kind: "all_terminal_evaluation"; stepId: string }>

export type RootStepAdmissionDependencies = Readonly<{
  rootTaskId(owner: RootStepBudgetOwner): string
  rootSnapshot(client: QueryClient, owner: RootStepBudgetOwner): Promise<Row>
  rootLimits(snapshot: Row): Row
  rootLimit(limits: Row, metric: "maxSteps"): number | undefined
  usageCount(client: QueryClient, owner: RootStepBudgetOwner, metric: "steps", strict?: boolean): Promise<number>
  enforceUsage(client: QueryClient, owner: ExecutionOwnerFence, snapshot: Row): Promise<void>
}>

export async function enforceRootStepBudgetWithDependencies(
  client: QueryClient, owner: RootStepBudgetOwner, requiredSteps: 1 | 2, pendingPlanAuthority: PendingRootTaskGraphPlanBudgetAuthority | undefined,
  deps: RootStepAdmissionDependencies,
): Promise<void> {
  if (requiredSteps !== 1 && requiredSteps !== 2) throw new Error("root_step_budget_required_steps_invalid")
  const strict = rootChildSharedStepBudgetEnabled()
  if (pendingPlanAuthority && !strict) throw new Error("root_step_budget_pending_plan_feature_disabled")
  const projection = strict ? await readRootStepReservations(client, owner, pendingPlanAuthority) : undefined
  const snapshot = strict ? undefined : await deps.rootSnapshot(client, owner)
  const limit = projection?.stepLimit ?? (snapshot ? deps.rootLimit(deps.rootLimits(snapshot), "maxSteps") : undefined)
  if (limit === undefined) return
  const used = projection?.usedSteps ?? await deps.usageCount(client, owner, "steps"), childFirstSteps = projection?.childFirstSteps ?? 0
  if (used + childFirstSteps + requiredSteps > limit) throw new BudgetExceededError("steps", limit, used + childFirstSteps + requiredSteps, used)
}

export async function enforceRootStepAndUsageBudgetsWithPurpose(
  client: QueryClient, owner: ExecutionOwnerFence, purpose: RootReservedStepPurpose | undefined, deps: RootStepAdmissionDependencies,
): Promise<number | undefined> {
  const snapshot = await deps.rootSnapshot(client, owner)
  const strict = rootChildSharedStepBudgetEnabled(), reservations = strict ? await readRootStepReservations(client, owner) : undefined
  if (purpose && !strict) throw new Error("root_step_budget_feature_disabled")
  const stepLimit = reservations?.stepLimit ?? deps.rootLimit(deps.rootLimits(snapshot), "maxSteps")
  let remainingForRoot: number | undefined
  if (stepLimit !== undefined) {
    const used = reservations?.usedSteps ?? await deps.usageCount(client, owner, "steps")
    if (reservations) {
      const isRootStep = owner.taskId === deps.rootTaskId(owner), childCredit = reservations.currentChildFirstStep ? 1 : 0
      const rootCredit = purpose && isRootStep ? 1 : 0
      if (purpose && !isRootStep) throw new Error("root_step_budget_reserved_owner_invalid")
      if (purpose?.kind === "wait" && (reservations.rootContinuationPhase !== "wait_and_wake" || reservations.rootContinuations !== 2)
        || purpose?.kind === "wake" && (reservations.rootContinuationPhase !== "wake_pending" || reservations.rootContinuationWaitId !== purpose.waitId || reservations.rootContinuations !== 1)
        || purpose?.kind === "all_terminal_evaluation" && (reservations.rootContinuationPhase !== "all_terminal_evaluation"
          || reservations.rootContinuationStepId !== purpose.stepId || reservations.rootContinuations !== 1 || !reservations.rootTerminalResults)) {
        throw new Error("root_step_budget_reserved_continuation_invalid")
      }
      const childReservationsAfter = Math.max(0, reservations.childFirstSteps - childCredit)
      const rootContinuationsAfter = Math.max(0, reservations.rootContinuations - rootCredit)
      const attempted = used + 1 + childReservationsAfter + rootContinuationsAfter
      if (attempted > stepLimit) throw new BudgetExceededError("steps", stepLimit, attempted, used)
      // RootRemaining includes Root-owned reservation slots; child admission separately excludes them from slack.
      if (isRootStep) remainingForRoot = Math.max(0, stepLimit - used - 1 - childReservationsAfter)
    } else if (used + 1 > stepLimit) throw new BudgetExceededError("steps", stepLimit, used + 1, used)
  }
  await deps.enforceUsage(client, owner, snapshot)
  return remainingForRoot
}

export async function enforceRootReservedStepAndUsageBudgetsWithDependencies(
  client: QueryClient, owner: ExecutionOwnerFence, purpose: RootReservedStepPurpose, deps: RootStepAdmissionDependencies,
): Promise<number | undefined> {
  if (!purpose || !["wait", "wake", "all_terminal_evaluation"].includes(purpose.kind)
    || purpose.kind === "wake" && (!purpose.waitId || purpose.waitId.trim() !== purpose.waitId)
    || purpose.kind === "all_terminal_evaluation" && (!purpose.stepId || purpose.stepId.trim() !== purpose.stepId)) {
    throw new Error("root_step_budget_reserved_purpose_invalid")
  }
  return enforceRootStepAndUsageBudgetsWithPurpose(client, owner, purpose, deps)
}

export async function enforceRootChildStepCreationBudget(
  client: QueryClient, owner: RootStepBudgetOwner, reserveRootContinuations: 0 | 2 = 0, additionalWaitableTargets: 0 | 1 = 0,
  pendingPlanAuthority?: PendingRootTaskGraphPlanBudgetAuthority, additionalChildSteps: 1 | 2 = 1,
): Promise<void> {
  if (reserveRootContinuations !== 0 && reserveRootContinuations !== 2) throw new Error("root_step_budget_continuation_reserve_invalid")
  if (additionalWaitableTargets !== 0 && additionalWaitableTargets !== 1) throw new Error("root_budget_wait_target_delta_invalid")
  if (additionalChildSteps !== 1 && additionalChildSteps !== 2) throw new Error("root_child_step_reservation_invalid")
  if (!rootChildSharedStepBudgetEnabled()) return
  const reservations = await readRootStepReservations(client, owner, pendingPlanAuthority), limit = reservations.stepLimit, used = reservations.usedSteps
  if (reservations.rootWaitableTargetRoots + (pendingPlanAuthority ? 0 : additionalWaitableTargets) > MAX_DIRECT_TARGETS) {
    throw new Error("root_budget_wait_target_limit")
  }
  const rootContinuations = Math.max(reservations.rootContinuations, reserveRootContinuations)
  const unreservedSlack = limit - used - reservations.childFirstSteps - rootContinuations
  const attempted = limit - unreservedSlack + additionalChildSteps
  if (attempted > limit) throw new BudgetExceededError("steps", limit, attempted, used)
}

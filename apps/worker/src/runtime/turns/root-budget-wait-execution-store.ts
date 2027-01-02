import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { RootBudgetWaitBindingInput, RootBudgetWaitBindingResult } from "./root-budget-wait-binding-store.js"
import type { RootBudgetWakeCandidate, RootBudgetWakeCandidateInput } from "./root-budget-wait-wake-store.js"
import type { RootStepOrWaitResult } from "./root-budget-wait-step-store.js"

type RootStartInput = Parameters<typeof import("./root-budget-wait-step-store.js").startRootStepOrWait>[1]
type WakeInput = RootBudgetWakeCandidateInput
type BindInput = RootBudgetWaitBindingInput
type IdentityInput<T> = Omit<T, "owner"> & Readonly<{ identity: TurnExecutionOwnerFence }>

export type RootBudgetWaitStoreApi = Partial<{
  startRootStepOrWait(input: RootStartInput): Promise<RootStepOrWaitResult>
  startRootBudgetWakeCandidate(input: WakeInput): Promise<RootBudgetWakeCandidate>
  bindRootBudgetWakeCandidate(input: BindInput): Promise<RootBudgetWaitBindingResult>
}>

export type RootBudgetWaitExecutionStoreApi = Partial<{
  startRootStepOrWait(input: IdentityInput<RootStartInput>): Promise<RootStepOrWaitResult>
  startRootBudgetWakeCandidate(input: IdentityInput<WakeInput>): Promise<RootBudgetWakeCandidate>
  bindRootBudgetWakeCandidate(input: IdentityInput<BindInput>): Promise<RootBudgetWaitBindingResult>
}>

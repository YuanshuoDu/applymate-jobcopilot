import { TurnLeaseError, type TurnLease } from "./lease.js"
import { executionOwnerFence } from "../execution-owner.js"
import { runTurnExecutionLoop } from "./turn-execution-loop.js"
import type { TurnExecutionIdentity, TurnExecutionOptions, TurnExecutionStore } from "./turn-execution-types.js"
import type { TurnEngineOptions, TurnEngineResult } from "./turn-engine-types.js"
import { readCommittedAgendaRetirement } from "./turn-committed-agenda-supersession.js"
import { carryAgendaContextBinding } from "./turn-agenda-context-binding.js"

/** Root compatibility wrapper. The shared loop is deliberately lease-free. */
export class TurnEngine {
  constructor(private readonly options: TurnEngineOptions) {}

  run(): Promise<TurnEngineResult> {
    if (!this.options.rootTaskId.trim()) throw new TypeError("rootTaskId is required")
    const taskId = this.options.taskId ?? this.options.rootTaskId
    if (taskId !== this.options.rootTaskId) throw new TypeError("Turn taskId must equal rootTaskId")
    const identity = executionOwnerFence({ kind: "turn", taskId, lease: this.options.lease })
    return runTurnExecutionLoop({
      ...this.options,
      rootContextInputId: this.options.rootInputId,
      identity,
      store: bindStore(this.options.store, this.options.resume?.preAgendaStep, this.options.resume?.retiredAgendaStep),
      contextBuilder: bindContextBuilder(this.options, identity),
      preflightDiscoveryPersonaMemory: this.options.preflightDiscoveryPersonaMemory ?? this.options.contextBuilder.preflightDiscoveryPersonaMemory,
      signalError: () => new TurnLeaseError("lease_lost", "Turn execution stopped after lease loss"),
      isOwnershipLost: (error, signal) => error instanceof TurnLeaseError || signal.aborted,
    })
  }
}

function bindStore(store: TurnEngineOptions["store"], proof: NonNullable<TurnEngineOptions["resume"]>["preAgendaStep"],
  retiredProof: NonNullable<TurnEngineOptions["resume"]>["retiredAgendaStep"]): TurnExecutionStore {
  let admissionState: "pending" | "in_flight" | "admitted" | "rejected" = proof ? "pending" : "admitted"
  let retiredAdmissionState: "pending" | "in_flight" | "admitted" | "consumed" | "rejected" = retiredProof ? "pending" : "admitted"
  let retiredStepId: string | undefined
  const bound: TurnExecutionStore & { retirePreAgendaStep?: (input: { identity: TurnExecutionIdentity; proof: NonNullable<typeof proof> }) => Promise<Error | undefined> } = {
    ...(store.retirePreAgendaStep ? { retirePreAgendaStep: async (input: { identity: TurnExecutionIdentity; proof: NonNullable<typeof proof> }) => {
      const result = await store.retirePreAgendaStep!({ owner: input.identity, proof: input.proof })
      const receipt = readCommittedAgendaRetirement(result)
      if (proof && input.proof === proof && receipt?.stepId === proof.stepId && receipt.agendaEventId === proof.committedAgenda.eventId) admissionState = "admitted"
      return result
    } } : {}),
    startStep: async input => {
      const step = await store.startStep({ ...withoutIdentity(input), owner: input.identity })
      if (retiredProof && input.retiredAgendaStep === retiredProof) { retiredStepId = step.id; retiredAdmissionState = "admitted" }
      return step
    },
    ...(store.startRootStepOrWait ? { startRootStepOrWait: input => store.startRootStepOrWait!({ ...withoutIdentity(input), owner: rootTurnOwner(input.identity) }) } : {}),
    ...(store.startRootBudgetWakeCandidate ? { startRootBudgetWakeCandidate: input => store.startRootBudgetWakeCandidate!({ ...withoutIdentity(input), owner: rootTurnOwner(input.identity) }) } : {}),
    ...(store.bindRootBudgetWakeCandidate ? { bindRootBudgetWakeCandidate: input => store.bindRootBudgetWakeCandidate!({ ...withoutIdentity(input), owner: rootTurnOwner(input.identity) }) } : {}),
    ...(store.startRootTerminalEvaluation ? { startRootTerminalEvaluation: input => store.startRootTerminalEvaluation!({ ...withoutIdentity(input), owner: rootTurnOwner(input.identity) }) } : {}),
    ...(store.bindRootTerminalEvaluation ? { bindRootTerminalEvaluation: input => store.bindRootTerminalEvaluation!({ ...withoutIdentity(input), owner: rootTurnOwner(input.identity) }) } : {}),
    ...(store.appendRootTerminalEvaluationModelStarted ? { appendRootTerminalEvaluationModelStarted: input => store.appendRootTerminalEvaluationModelStarted!({ ...withoutIdentity(input), owner: rootTurnOwner(input.identity) }) } : {}),
    updateStep: (input) => store.updateStep({ ...withoutIdentity(input), owner: input.identity }),
    completeNativeSemanticRejectionStep: store.completeNativeSemanticRejectionStep ? input => {
      const { executionIdentity, ...receipt } = input
      if (executionIdentity.kind !== "turn" || executionIdentity.taskId !== executionIdentity.rootTaskId) throw new TurnLeaseError("lease_lost", "Semantic rejection receipts are root-only")
      return store.completeNativeSemanticRejectionStep!({ ...receipt, owner: executionIdentity })
    } : undefined,
    waitForUser: store.waitForUser ? (input) => store.waitForUser!({ ...withoutIdentity(input), owner: input.identity }) : undefined,
    stageQuestionUsage: store.stageQuestionUsage ? (input) => {
      if (input.identity.kind !== "turn") throw new TurnLeaseError("lease_lost", "Child execution cannot stage a user question")
      return store.stageQuestionUsage!({ ...withoutIdentity(input), owner: input.identity })
    } : undefined,
    cancelPausedQuestion: store.cancelPausedQuestion ? (input) => {
      if (input.identity.kind !== "turn") throw new TurnLeaseError("lease_lost", "Child execution cannot cancel a user question")
      return store.cancelPausedQuestion!({ ...withoutIdentity(input), owner: input.identity })
    } : undefined,
    waitForQuestion: store.waitForQuestion ? (input) => {
      if (input.identity.kind !== "turn") throw new TurnLeaseError("lease_lost", "Child execution cannot wait for user input")
      return store.waitForQuestion!({ ...withoutIdentity(input), owner: input.identity })
    } : undefined,
    readPendingQuestion: store.readPendingQuestion ? (input) => {
      if (input.identity.kind !== "turn") throw new TurnLeaseError("lease_lost", "Child execution cannot recover a user question")
      return store.readPendingQuestion!({ ...withoutIdentity(input), owner: input.identity })
    } : undefined,
    createItem: (input) => store.createItem({ ...withoutIdentity(input), owner: input.identity }),
    updateItem: (input) => store.updateItem({ ...withoutIdentity(input), owner: input.identity }),
    appendEvent: async (input) => {
      const event = { ...withoutIdentity(input), owner: input.identity }
      carryAgendaContextBinding(input, event)
      if (input.type === "model.started" && retiredProof && (retiredAdmissionState === "pending" || input.correlationId === retiredStepId
        || input.idempotencyKey === `turn:${input.identity.turnId}:event:model-started:${retiredStepId}`)) {
        if (retiredAdmissionState !== "admitted") throw new Error("retired_agenda_model_admission_unavailable")
        retiredAdmissionState = "in_flight"
        try {
          const result = await store.appendEvent(event, retiredProof)
          retiredAdmissionState = "consumed"
          return result
        } catch (error: unknown) {
          retiredAdmissionState = error instanceof Error && error.message === "retired_agenda_model_start_rolled_back" ? "admitted" : "rejected"
          throw error
        }
      }
      if (input.type === "model.started" && proof && admissionState === "admitted"
        && (input.correlationId === proof.stepId || input.idempotencyKey === `turn:${input.identity.turnId}:event:model-started:${proof.stepId}`)) {
        throw new Error("pre_agenda_model_admission_unavailable")
      }
      if (input.type === "model.started" && admissionState !== "admitted") {
        if (admissionState !== "pending" || !proof) throw new Error("pre_agenda_model_admission_unavailable")
        admissionState = "in_flight"
        try {
          const result = await store.appendEvent(event, proof)
          admissionState = "admitted"
          return result
        } catch (error: unknown) {
          admissionState = "rejected"
          throw error
        }
      }
      return store.appendEvent(event)
    },
    appendEvents: store.appendEvents ? (inputs) => store.appendEvents!(inputs.map(input => {
      const event = { ...withoutIdentity(input), owner: input.identity }
      carryAgendaContextBinding(input, event)
      return event
    })) : undefined,
    recordProviderResultUnknown: store.recordProviderResultUnknown ? input => {
      if (input.identity.kind !== "turn" || input.identity.taskId !== input.identity.rootTaskId) throw new TurnLeaseError("lease_lost", "Provider result recovery is root-only")
      return store.recordProviderResultUnknown!({ ...withoutIdentity(input), owner: input.identity })
    } : undefined,
    recordFinalResponse: store.recordFinalResponse ? (input) => {
      if (input.identity.kind !== "turn") throw new TurnLeaseError("lease_lost", "Child execution cannot persist a Turn final response")
      return store.recordFinalResponse!({ ...withoutIdentity(input), owner: input.identity })
    } : undefined,
  }
  return bound
}

function rootTurnOwner(identity: TurnExecutionIdentity): Extract<TurnExecutionIdentity, { kind: "turn" }> {
  if (identity.kind !== "turn" || identity.taskId !== identity.rootTaskId) throw new TurnLeaseError("lease_lost", "Root budget waits are Root-only")
  return identity
}

type BoundContextBuilder = TurnExecutionOptions["contextBuilder"] & {
  readonly objectiveProgressGoalRevision?: () => string | undefined
}

function bindContextBuilder(options: TurnEngineOptions, identity: TurnExecutionIdentity): BoundContextBuilder {
  const objectiveProgressGoalRevision = options.contextBuilder.objectiveProgressGoalRevision
  return {
    build: ({ scope, stepId, snapshot, rootInputId, rootContextInputId, taskId, now, steeringMarkerContext, steeringMarkerState, rootBudgetWait, rootTerminalResults }) => options.contextBuilder.build({
      scope,
      sessionId: identity.sessionId,
      turnId: identity.turnId,
      stepId,
      snapshot,
      rootInputId,
      rootContextInputId,
      taskId,
      ...(stepId === options.resume?.preAgendaStep?.stepId || stepId === options.resume?.retiredAgendaStep?.successor?.stepId ? { mode: "retry" as const } : {}),
      lease: { ownerId: options.lease.ownerId, leaseVersion: options.lease.leaseVersion, now },
      now,
      steeringMarkerContext,
      steeringMarkerState,
      rootBudgetWait,
      rootTerminalResults,
    }),
    ...(objectiveProgressGoalRevision ? {
      objectiveProgressGoalRevision: () => objectiveProgressGoalRevision.call(options.contextBuilder),
    } : {}),
  }
}

function withoutIdentity<T extends { identity: TurnExecutionIdentity }>(input: T): Omit<T, "identity"> {
  const { identity: _identity, ...rest } = input
  return rest
}

export function createTurnEngineExecutor(base: Omit<TurnEngineOptions, "lease" | "signal">) {
  return (input: { lease: TurnLease; signal: AbortSignal }): Promise<TurnEngineResult> => new TurnEngine({ ...base, ...input }).run()
}

export { createToolRouterExecutor } from "./turn-engine-helpers.js"

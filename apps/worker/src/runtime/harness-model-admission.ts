import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import {
  ContextEstimateExceededError,
  estimateModelRequestAdmission,
} from "./turns/model-request-admission.js"
import type { TurnLease } from "./turns/lease.js"

type RefreshedRoot = Readonly<Pick<TurnLease, "userId" | "sessionId" | "turnId"> & { taskId: string; rejectedStepId: string }>
const refreshedRoots = new WeakMap<ModelAdapter, RefreshedRoot>()
const firstRefreshedRequests = new WeakSet<HarnessModelRequest>()

export function armRefreshedRootOutputFit(model: ModelAdapter, scope: RefreshedRoot): void {
  refreshedRoots.set(model, scope)
}

/** Move the refresh permission to the exact first routed request before any async work. */
export function bindRefreshedRootOutputFit(model: ModelAdapter, request: HarnessModelRequest): void {
  const scope = refreshedRoots.get(model)
  if (!scope) return
  refreshedRoots.delete(model)
  const { userId, sessionId, turnId, taskId, stepId } = request.metadata
  if (userId === scope.userId && sessionId === scope.sessionId && turnId === scope.turnId
    && taskId === scope.taskId && typeof stepId === "string" && stepId.trim() && stepId !== scope.rejectedStepId) firstRefreshedRequests.add(request)
}

export function takeRefreshedRootOutputFit(request: HarnessModelRequest): boolean {
  return firstRefreshedRequests.delete(request)
}

export type HarnessRequestAdmissionDiagnostic = Readonly<{
  provider: string
  model: string
  status: "known" | "unknown"
  method: string
  estimateVersion: number
  estimatedInputTokens?: number
  outputReserveTokens?: number
  contextWindowTokens?: number
  withinWindow?: boolean
}>

export function preflightHarnessModelRequest(
  request: HarnessModelRequest,
  profile: ModelAdapter["profile"],
  options: {
    guaranteedNoProviderAttempt: boolean
    fitDefaultOutput?: boolean
    onRequestAdmission?:
      | ((diagnostic: HarnessRequestAdmissionDiagnostic) => void)
      | ((diagnostic: HarnessRequestAdmissionDiagnostic) => PromiseLike<void>)
  },
) {
  let estimate = estimateModelRequestAdmission(request, profile)
  if (options.fitDefaultOutput && request.maxOutputTokens === undefined && estimate.status === "known" && !estimate.withinWindow) {
    const headroom = estimate.contextWindowTokens - estimate.estimatedInputTokens
    if (headroom > 0) {
      request.maxOutputTokens = headroom
      estimate = estimateModelRequestAdmission(request, profile)
    }
  }
  const diagnostic: HarnessRequestAdmissionDiagnostic = estimate.status === "known"
    ? { provider: profile.provider, model: profile.model, status: "known", method: estimate.method,
      estimateVersion: estimate.estimateVersion, estimatedInputTokens: estimate.estimatedInputTokens,
      outputReserveTokens: estimate.outputReserveTokens, contextWindowTokens: estimate.contextWindowTokens,
      withinWindow: estimate.withinWindow }
    : { provider: profile.provider, model: profile.model, status: "unknown", method: "unknown",
      estimateVersion: estimate.estimateVersion }
  try {
    const result = options.onRequestAdmission?.(diagnostic)
    void Promise.resolve(result).catch(() => undefined)
  } catch { /* Diagnostics cannot change routing. */ }
  if (estimate.status === "known" && !estimate.withinWindow) {
    throw new ContextEstimateExceededError({
      provider: profile.provider, model: profile.model,
      guaranteedNoProviderAttempt: options.guaranteedNoProviderAttempt,
    })
  }
  return estimate
}

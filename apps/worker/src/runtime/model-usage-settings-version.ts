import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { matchesRejectedRootSettingsAuthorize, UsageBridgeError } from "../queue/ai-usage-bridge-http.js"
import type { TurnLease } from "./turns/lease.js"
import { parseWorkerRouteSettingsVersion, type WorkerAgentAiRoute } from "@jobcopilot/shared/llm"

const adapterVersions = new WeakMap<ModelAdapter, string>()

export function bindModelUsageSettingsVersion(adapter: ModelAdapter, route: Pick<WorkerAgentAiRoute, "settingsVersion">): ModelAdapter {
  const version = parseWorkerRouteSettingsVersion(route.settingsVersion)
  const previous = adapterVersions.get(adapter)
  if (previous !== undefined && previous !== version) throw new Error("model_settings_version_rebind")
  if (version === undefined) throw new Error("model_settings_version_unavailable")
  adapterVersions.set(adapter, version)
  return adapter
}

export function inheritModelUsageSettingsVersion(source: ModelAdapter, wrapped: ModelAdapter): ModelAdapter {
  const version = adapterVersions.get(source)
  if (version !== undefined) adapterVersions.set(wrapped, version)
  return wrapped
}

export function modelUsageSettingsVersionInput(adapter: ModelAdapter): { modelSettingsVersion?: string } {
  const modelSettingsVersion = adapterVersions.get(adapter)
  return modelSettingsVersion === undefined ? {} : { modelSettingsVersion }
}

type RootUsageAttempt = Readonly<{
  route: Readonly<{ provider: string; model: string }>
  authorization?: unknown
  startClaimed: boolean
  providerStarted: boolean
  settlementUnknown: boolean
}>
const rootSettingsDenials = new WeakMap<UsageBridgeError, Readonly<{ model: ModelAdapter; request: HarnessModelRequest }>>()

export function recordUnstartedRootSettingsDenial(
  error: unknown, model: ModelAdapter, adapter: ModelAdapter, lease: TurnLease,
  request: HarnessModelRequest, attempt: RootUsageAttempt | undefined,
): unknown {
  const settingsVersion = adapterVersions.get(adapter), metadata = request.metadata
  if (!(error instanceof UsageBridgeError) || !attempt || attempt.authorization !== undefined
    || attempt.startClaimed || attempt.providerStarted || attempt.settlementUnknown || request.signal.aborted
    || settingsVersion === undefined || !metadata.stepId || metadata.userId !== lease.userId
    || metadata.sessionId !== lease.sessionId || metadata.turnId !== lease.turnId
    || attempt.route.provider !== adapter.profile.provider || attempt.route.model !== adapter.profile.model) return error
  if (matchesRejectedRootSettingsAuthorize(error, {
    userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, stepId: metadata.stepId,
    leaseOwnerId: lease.ownerId, leaseVersion: lease.leaseVersion,
    provider: attempt.route.provider, model: attempt.route.model, modelSettingsVersion: settingsVersion,
  })) rootSettingsDenials.set(error, { model, request })
  return error
}

export function isUnstartedRootSettingsDenial(error: unknown, model: ModelAdapter, request: HarnessModelRequest): error is UsageBridgeError {
  const proof = error instanceof UsageBridgeError ? rootSettingsDenials.get(error) : undefined
  return proof?.model === model && proof?.request === request
}

/** The Harness normalizes transport failures. Preserve just the typed version denial from admission. */
export async function recoverModelSettingsVersionDenial(error: unknown, admission?: Promise<unknown>): Promise<unknown> {
  const cause: unknown = await admission?.catch((reason: unknown) => reason)
  if (cause instanceof UsageBridgeError &&
      (cause.code === "model_settings_version_conflict" || cause.code === "usage_model_settings_unconfirmed")) return cause
  return error
}

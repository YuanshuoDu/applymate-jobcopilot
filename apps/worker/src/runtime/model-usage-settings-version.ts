import type { ModelAdapter } from "@jobcopilot/agent-model"
import { UsageBridgeError } from "../queue/ai-usage-bridge.js"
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

/** The Harness normalizes transport failures. Preserve just the typed version denial from admission. */
export async function recoverModelSettingsVersionDenial(error: unknown, admission?: Promise<unknown>): Promise<unknown> {
  const cause: unknown = await admission?.catch((reason: unknown) => reason)
  if (cause instanceof UsageBridgeError &&
      (cause.code === "model_settings_version_conflict" || cause.code === "usage_model_settings_unconfirmed")) return cause
  return error
}

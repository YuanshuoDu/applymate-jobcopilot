import type { AiConfig, WorkerAgentAiRoute } from "./llm-worker-config.js"

/** Bind a persisted model choice to the loaded route without carrying credentials across providers. */
export function bindModelProfileSnapshot(config: AiConfig, snapshot: unknown): AiConfig {
  if (snapshot === undefined || snapshot === null) return config
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("worker_model_profile_snapshot_invalid")
  }
  const value = snapshot as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(value, "apiKey") || Object.prototype.hasOwnProperty.call(value, "apiBase")) {
    throw new Error("worker_model_profile_snapshot_invalid")
  }
  const hasProvider = Object.prototype.hasOwnProperty.call(value, "provider")
  const hasModel = Object.prototype.hasOwnProperty.call(value, "model")
  if (!hasProvider && !hasModel) return config
  if (hasProvider && typeof value.provider !== "string") {
    throw new Error("worker_model_profile_snapshot_invalid")
  }
  if (hasModel && (typeof value.model !== "string" || !value.model.trim())) {
    throw new Error("worker_model_profile_snapshot_invalid")
  }
  if (hasProvider && value.provider !== config.provider) throw new Error("worker_model_profile_provider_mismatch")
  return hasModel ? { ...config, model: value.model as string } : config
}

export function bindRootModelProfileSnapshot(route: WorkerAgentAiRoute, snapshot: unknown): AiConfig {
  return route.source === "agent" ? bindModelProfileSnapshot(route.config, snapshot) : route.config
}

export function usesScheduledPrepareModel(role: unknown, taskType: unknown): boolean {
  return role === "prepare" && taskType === "scheduled_application_prepare"
}

import {
  bindModelProfileSnapshot, bindRootModelProfileSnapshot, loadWorkerAgentAiRoute, loadWorkerAiConfig,
  usesScheduledPrepareModel, type AiConfig,
} from "@jobcopilot/shared/llm"

export type UsageModelRoute =
  | { kind: "turn"; snapshot: unknown }
  | { kind: "task"; role: unknown; taskType: unknown; snapshot: unknown }

/** Resolve the same owner configuration and persisted model choice as the production Worker. */
export async function resolveWorkerUsageCredentialSource(
  scope: { userId: string; modelRoute: UsageModelRoute },
  requested: { provider: string; model: string },
): Promise<"user" | "platform" | null> {
  const { userId, modelRoute } = scope
  if (modelRoute.kind === "task" && (
    typeof modelRoute.role !== "string" || !modelRoute.role.trim() ||
    typeof modelRoute.taskType !== "string" || !modelRoute.taskType.trim()
  )) return null

  const route = modelRoute.kind === "task" && usesScheduledPrepareModel(modelRoute.role, modelRoute.taskType)
    ? { source: "legacy" as const, config: await loadWorkerAiConfig(userId) }
    : await loadWorkerAgentAiRoute(userId)
  let config: AiConfig
  try {
    config = modelRoute.kind === "turn"
      ? bindRootModelProfileSnapshot(route, modelRoute.snapshot)
      : bindModelProfileSnapshot(route.config, modelRoute.snapshot)
  } catch {
    return null
  }
  if (config.provider !== requested.provider || config.model !== requested.model) return null
  return config.credentialSource ?? (config.apiKey ? "user" : "platform")
}

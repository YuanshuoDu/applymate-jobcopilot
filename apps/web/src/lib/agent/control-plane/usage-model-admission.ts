import { Prisma } from "@prisma/client"
import {
  bindModelProfileSnapshot, bindRootModelProfileSnapshot, loadWorkerAgentAiRoute, loadWorkerAiConfig,
  requireMatchingWorkerRouteSettingsVersion, usesScheduledPrepareModel, WorkerRouteSettingsVersionConflict,
  type AiConfig, type WorkerAgentAiRoute,
} from "@jobcopilot/shared/llm"

import type { RootUsageQuery, RootUsageScope } from "./agent-root-usage-reservations"

type UsageModelRoute =
  | { kind: "turn"; snapshot: unknown }
  | { kind: "task"; role: unknown; taskType: unknown; snapshot: unknown }

/** The usage admission transaction already holds the execution locks for this scope. */
async function readLockedUsageModelRoute(tx: RootUsageQuery, scope: RootUsageScope): Promise<UsageModelRoute | null> {
  if (scope.executionOwnerKind === "turn") {
    const [turn] = await tx.$queryRaw<Array<{ modelProfileSnapshot: unknown }>>(Prisma.sql`
      SELECT "modelProfileSnapshot" FROM "agent_turns"
      WHERE "id" = ${scope.turnId} AND "sessionId" = ${scope.sessionId} AND "userId" = ${scope.userId}
        AND "rootTaskId" = ${scope.rootTaskId} AND "leaseOwnerId" = ${scope.executionOwnerId}
        AND "leaseVersion" = ${scope.executionOwnerVersion}`)
    return turn ? { kind: "turn", snapshot: turn.modelProfileSnapshot } : null
  }
  const [task] = await tx.$queryRaw<Array<{ role: unknown; taskType: unknown; modelProfileSnapshot: unknown }>>(Prisma.sql`
    SELECT "role", "taskType", "modelProfileSnapshot" FROM "sub_agent_tasks"
    WHERE "id" = ${scope.taskId} AND "sessionId" = ${scope.sessionId} AND "turnId" = ${scope.turnId}
      AND "rootTaskId" = ${scope.rootTaskId} AND "leaseOwner" = ${scope.executionOwnerId}
      AND "attemptCount" = ${scope.executionOwnerVersion}`)
  return task ? { kind: "task", role: task.role, taskType: task.taskType, snapshot: task.modelProfileSnapshot } : null
}

/** Resolve the same owner configuration and persisted model choice as the production Worker. */
export async function resolveWorkerUsageCredentialSource(
  tx: RootUsageQuery, scope: RootUsageScope,
  requested: { provider: string; model: string; modelSettingsVersion?: string },
): Promise<{ credentialSource: "user" | "platform"; modelSettingsVersion?: string } | { settingsVersionConflict: true } | null> {
  const modelRoute = await readLockedUsageModelRoute(tx, scope)
  if (!modelRoute) return null
  const { userId } = scope
  if (modelRoute.kind === "task" && (
    typeof modelRoute.role !== "string" || !modelRoute.role.trim() ||
    typeof modelRoute.taskType !== "string" || !modelRoute.taskType.trim()
  )) return null

  let route: WorkerAgentAiRoute, modelSettingsVersion: string | undefined
  try {
    if (modelRoute.kind === "task" && usesScheduledPrepareModel(modelRoute.role, modelRoute.taskType)) {
      if (requested.modelSettingsVersion !== undefined) throw new WorkerRouteSettingsVersionConflict()
      route = { source: "legacy", config: await loadWorkerAiConfig(userId) }
    } else {
      route = await loadWorkerAgentAiRoute(userId, { expectedVersion: requested.modelSettingsVersion })
      modelSettingsVersion = requireMatchingWorkerRouteSettingsVersion(route.settingsVersion, requested.modelSettingsVersion)
    }
  } catch (error) {
    if (error instanceof WorkerRouteSettingsVersionConflict) return { settingsVersionConflict: true }
    throw error
  }
  let config: AiConfig
  try {
    config = modelRoute.kind === "turn"
      ? bindRootModelProfileSnapshot(route, modelRoute.snapshot)
      : bindModelProfileSnapshot(route.config, modelRoute.snapshot)
  } catch {
    return null
  }
  if (config.provider !== requested.provider || config.model !== requested.model) return null
  return {
    credentialSource: config.credentialSource ?? (config.apiKey ? "user" : "platform"),
    ...(modelSettingsVersion === undefined ? {} : { modelSettingsVersion }),
  }
}

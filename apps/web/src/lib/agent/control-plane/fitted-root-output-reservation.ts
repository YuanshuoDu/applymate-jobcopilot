import { createHash } from "node:crypto"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { Prisma } from "@prisma/client"
import type { RootOutputBudgetDisposition } from "./root-output-budget-classification"
import type { RootUsageQuery, RootUsageScope } from "./agent-root-usage-reservations"
import type { UsageAdmissionInput } from "./usage-broker"
import type { UsageExecutionOwner } from "./usage-owner-fence"

export const FITTED_OUTPUT_START_PROTOCOL_VERSION = 2 as const
const FITTED_KEY_PREFIX = "fitted-output:"
const SETTINGS_CONFLICT = "model_settings_version_conflict"

export class RootUsageReservationError extends Error {
  constructor(readonly code: string, readonly status = 409, readonly outputBudgetDisposition?: RootOutputBudgetDisposition) { super(code); this.name = "RootUsageReservationError" }
}

export function validOutputCeiling(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647
}

export function usageOperationId(input: UsageAdmissionInput, owner: UsageExecutionOwner): string {
  const ownerIdentity = owner.kind === "task" ? [owner.kind, owner.taskId, owner.rootTaskId, owner.ownerId, owner.attemptCount] : [owner.kind, owner.leaseOwnerId, owner.leaseVersion]
  const identity = [input.userId, input.sessionId, input.turnId, input.stepId, ...ownerIdentity, input.attemptId ?? "1",
    input.featureKey, input.provider, input.model, input.startProtocolVersion ?? 0].join("\u001f")
  return `agent-usage-${createHash("sha256").update(identity).digest("hex")}`
}

export function requireFittedOutputCeiling(input: {
  featureKey: string; attemptId?: string; requestedOutputTokens?: number; executionOwner?: unknown
}): number {
  if (input.featureKey !== "autoApply" || input.attemptId !== "route-1" || input.executionOwner !== undefined) {
    throw new RootUsageReservationError("usage_fence_rejected")
  }
  if (!validOutputCeiling(input.requestedOutputTokens)) throw new RootUsageReservationError("output_reservation_unknown", 403)
  return input.requestedOutputTokens
}

export function fittedOutputReservationKey(operationId: string, requested: number): string {
  return `${FITTED_KEY_PREFIX}${FITTED_OUTPUT_START_PROTOCOL_VERSION}:${operationId}:${requested}`
}

export function fittedOutputStartPredicate(operationId: string, requested?: number): Prisma.Sql {
  if (requested === undefined) return Prisma.sql`AND NOT starts_with("idempotencyKey", ${FITTED_KEY_PREFIX})`
  return Prisma.sql`AND "idempotencyKey" = ${fittedOutputReservationKey(operationId, requested)}
    AND "outputReservationRequired" AND "reservedOutputTokens" BETWEEN 1 AND ${requested}`
}

function rowObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") { try { value = JSON.parse(value) as unknown } catch { throw new RootUsageReservationError("root_usage_limit_invalid") } }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RootUsageReservationError("root_usage_limit_invalid")
  return value as Record<string, unknown>
}

export function readRootOutputLimit(snapshot: unknown): number | null {
  const root = rowObject(snapshot)
  const limits = Object.hasOwn(root, "limits") && root.limits !== null ? rowObject(root.limits) : root
  for (const key of ["maxInputTokens", "maxCostUsd"] as const) {
    if (Object.hasOwn(limits, key) && limits[key] !== null) throw new RootUsageReservationError("root_usage_budget_unsupported", 403)
  }
  if (!Object.hasOwn(limits, "maxOutputTokens")) return null
  const cap = limits.maxOutputTokens
  if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) throw new RootUsageReservationError("root_usage_limit_invalid", 409)
  return cap
}

/** Recheck the fitted invocation after acquiring the ordinary Session, Turn, Root and Step locks. */
export async function requireFittedRootOutputScope(
  tx: RootUsageQuery, scope: RootUsageScope, input: { provider: string; model: string; attemptId?: string },
): Promise<void> {
  if (scope.executionOwnerKind !== "turn" || scope.taskId !== scope.rootTaskId || scope.attempt !== 1
      || scope.outputTokenReservationVersion !== 1 || input.attemptId !== "route-1") {
    throw new RootUsageReservationError("usage_fence_rejected")
  }
  const eventKeyPrefix = `turn:${scope.turnId}:event:`
  const [proof] = await tx.$queryRaw<Array<{ eligible: boolean }>>(Prisma.sql`
    WITH recent AS (
      SELECT "id", "taskId", "ordinal", "attempt", "status", "startedAt", "completedAt", "errorCode", "modelProfileSnapshot",
        "inputTokens", "outputTokens", "estimatedCostUsd", "providerResponseId", "providerConversationId"
      FROM "agent_steps"
      WHERE "sessionId" = ${scope.sessionId} AND "turnId" = ${scope.turnId} AND ("taskId" = ${scope.rootTaskId} OR "taskId" IS NULL)
      ORDER BY "ordinal" DESC, "attempt" DESC LIMIT 3
    )
    SELECT EXISTS (
      SELECT 1 FROM "agent_turns" turn
      CROSS JOIN (SELECT * FROM recent ORDER BY "ordinal" DESC, "attempt" DESC LIMIT 1) step
      CROSS JOIN (SELECT * FROM recent ORDER BY "ordinal" DESC, "attempt" DESC LIMIT 1 OFFSET 1) previous
      JOIN "agent_events" failed ON failed."sessionId" = ${scope.sessionId} AND failed."turnId" = ${scope.turnId}
        AND failed."idempotencyKey" = ${eventKeyPrefix + "model-failed:"} || previous."id"
      JOIN "agent_events" closed ON closed."sessionId" = failed."sessionId" AND closed."turnId" = failed."turnId"
        AND closed."idempotencyKey" = ${eventKeyPrefix + "step-failed:"} || previous."id" AND closed."causationId" = failed."id"
      JOIN "agent_events" started ON started."sessionId" = closed."sessionId" AND started."turnId" = closed."turnId"
        AND started."idempotencyKey" = ${eventKeyPrefix + "model-started:" + scope.stepId}
      WHERE turn."id" = ${scope.turnId} AND turn."sessionId" = ${scope.sessionId} AND turn."userId" = ${scope.userId}
        AND turn."rootTaskId" = ${scope.rootTaskId} AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
        AND turn."leaseOwnerId" = ${scope.executionOwnerId} AND turn."leaseVersion" = ${scope.executionOwnerVersion}
        AND jsonb_typeof(turn."input") = 'object'
        AND turn."input"->'intent' = ${JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)}::jsonb
        AND turn."input" - ARRAY['goal', 'content', 'clientMessageId', 'intent', 'verificationRequirements', 'retryLineage'] = '{}'::jsonb
        AND step."id" = ${scope.stepId} AND step."taskId" = ${scope.rootTaskId} AND step."attempt" = ${scope.attempt} AND step."status" = 'streaming'
        AND step."modelProfileSnapshot"->>'provider' = ${input.provider} AND step."modelProfileSnapshot"->>'model' = ${input.model}
        AND previous."taskId" = step."taskId" AND previous."attempt" = step."attempt" AND previous."ordinal" < step."ordinal"
        AND NOT EXISTS (SELECT 1 FROM recent r WHERE r."id" NOT IN (step."id", previous."id") AND r."ordinal" >= previous."ordinal")
        AND previous."completedAt" >= turn."leaseStartedAt" AND previous."completedAt" BETWEEN previous."startedAt" AND step."startedAt"
        AND previous."status" = 'failed' AND previous."errorCode" = ${SETTINGS_CONFLICT}
        AND jsonb_typeof(previous."modelProfileSnapshot"->'provider') = 'string'
        AND jsonb_typeof(previous."modelProfileSnapshot"->'model') = 'string'
        AND previous."inputTokens" = 0 AND previous."outputTokens" = 0 AND previous."estimatedCostUsd" = 0
        AND previous."providerResponseId" IS NULL AND previous."providerConversationId" IS NULL
        AND failed."type" = 'model.failed' AND failed."actor" = 'orchestrator'
        AND failed."taskId" = step."taskId" AND failed."correlationId" = previous."id" AND failed."itemId" IS NULL
        AND failed."payload" = jsonb_build_object('taskId', step."taskId", 'errorCode', ${SETTINGS_CONFLICT}::text,
          'provider', previous."modelProfileSnapshot"->>'provider', 'model', previous."modelProfileSnapshot"->>'model')
        AND closed."type" = 'step.completed' AND closed."actor" = 'orchestrator'
        AND closed."taskId" = step."taskId" AND closed."correlationId" = previous."id" AND closed."itemId" IS NULL
        AND closed."payload" = jsonb_build_object('stepId', previous."id", 'status', 'failed',
          'errorCode', ${SETTINGS_CONFLICT}::text, 'taskId', step."taskId")
        AND started."type" = 'model.started' AND started."actor" = 'orchestrator'
        AND started."taskId" = step."taskId" AND started."correlationId" = step."id" AND started."itemId" IS NULL
        AND started."payload" = jsonb_build_object('taskId', step."taskId", 'provider', ${input.provider}::text, 'model', ${input.model}::text)
        AND failed."sequence" < closed."sequence" AND closed."sequence" < started."sequence"
        AND NOT EXISTS (
          SELECT 1 FROM "agent_root_usage_reservations" r
          WHERE r."userId" = turn."userId" AND r."sessionId" = turn."sessionId" AND r."turnId" = turn."id"
            AND r."rootTaskId" = turn."rootTaskId" AND r."stepId" = previous."id"
        )
    ) AS eligible`)
  if (proof?.eligible !== true) throw new RootUsageReservationError("usage_fence_rejected")
}

import { Prisma } from "@prisma/client"

import { db } from "@/lib/db"
import { isScheduledTaskGraphSourceChangeTerminal } from "@/lib/agent/scheduled-taskgraph-source-change-terminal"

const RECOVERY_REASON = "scheduled_pipeline_source_changed" as const
const EXECUTION_MODE = "canonical_task_graph"
const ACTIVE_STATUSES = ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user"] as const
const OWNER_KEYS = ["userId", "sessionId", "turnId", "rootTaskId", "rootAttemptCount", "executionId", "executionAttemptCount"] as const

type StableOwner = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; rootAttemptCount: number;
  executionId: string; executionAttemptCount: number;
}>

function objectRow(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}

function markerOwner(value: unknown): StableOwner | null {
  const row = objectRow(value)
  if (!row || Object.keys(row).sort().join(",") !== [...OWNER_KEYS].sort().join(",")
    || ![row.userId, row.sessionId, row.turnId, row.rootTaskId, row.executionId].every(validId)
    || !Number.isSafeInteger(row.rootAttemptCount) || Number(row.rootAttemptCount) <= 0
    || !Number.isSafeInteger(row.executionAttemptCount) || Number(row.executionAttemptCount) < 0) return null
  return row as unknown as StableOwner
}

export async function readScheduledSourceRecoveryReason(input: {
  userId: string; sessionId: string; activeTurnId: string | null;
}): Promise<typeof RECOVERY_REASON | null> {
  try {
    return await db.$transaction(async tx => {
      const execution = await tx.agentExecution.findFirst({
        where: { userId: input.userId, sessionId: input.sessionId },
        select: { id: true, status: true, error: true, state: true, attemptCount: true },
      })
      if (!execution || execution.status !== "failed" || execution.error !== RECOVERY_REASON
        || !Number.isSafeInteger(execution.attemptCount) || execution.attemptCount < 0) return null

      const state = objectRow(execution.state)
      const terminal = objectRow(state?.scheduledTaskGraphSourceChangeTerminal)
      const owner = markerOwner(terminal?.owner)
      if (!owner || owner.userId !== input.userId || owner.sessionId !== input.sessionId
        || owner.executionId !== execution.id || owner.executionAttemptCount !== execution.attemptCount) return null

      const turn = await tx.agentTurn.findFirst({
        where: { id: owner.turnId, userId: input.userId, sessionId: input.sessionId },
        select: { id: true, source: true, status: true, executionMode: true, rootTaskId: true, input: true },
      })
      if (!turn || turn.id !== owner.turnId || turn.rootTaskId !== owner.rootTaskId
        || turn.source !== "automation" || turn.executionMode !== EXECUTION_MODE
        || (turn.status !== "waiting_for_dependency" && turn.status !== "interrupted")
        || objectRow(turn.input)?.automationRunMode !== "scheduled") return null

      const [root, newestTurn, activeTurn] = await Promise.all([
        tx.subAgentTask.findFirst({
          where: { id: owner.rootTaskId, sessionId: input.sessionId, turnId: turn.id, rootTaskId: owner.rootTaskId,
            parentTaskId: null, role: "orchestrator", taskType: "root" },
          select: { id: true, attemptCount: true },
        }),
        tx.agentTurn.findFirst({
          where: { userId: input.userId, sessionId: input.sessionId },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true },
        }),
        tx.agentTurn.findFirst({
          where: { userId: input.userId, sessionId: input.sessionId, status: { in: [...ACTIVE_STATUSES] } },
          orderBy: { createdAt: "asc" }, select: { id: true },
        }),
      ])
      const currentActivity = turn.status === "waiting_for_dependency"
        ? activeTurn?.id === turn.id && input.activeTurnId === turn.id
        : activeTurn === null && input.activeTurnId === null
      if (!root || root.id !== owner.rootTaskId || root.attemptCount !== owner.rootAttemptCount
        || newestTurn?.id !== turn.id || !currentActivity) return null

      return isScheduledTaskGraphSourceChangeTerminal({
        owner: { userId: input.userId, sessionId: input.sessionId, turnId: turn.id, rootTaskId: root.id,
          rootAttemptCount: root.attemptCount, executionId: execution.id, executionAttemptCount: execution.attemptCount },
        status: execution.status, error: execution.error, state: execution.state,
      }) ? RECOVERY_REASON : null
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
  } catch {
    return null
  }
}

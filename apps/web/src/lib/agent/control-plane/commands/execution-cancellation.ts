import { Prisma } from "@prisma/client"

import { cancelPendingWaitsInTransaction } from "../../broker/interrupt"
import { activeTurnChanged, executionChanged, sessionNotFound } from "./errors"
import { advanceRootTaskHistorySessionExitGeneration, lockRootTaskHistorySessionExit } from "./root-task-history-session-invalidation"
import { enqueueTaskGraphStopIntent } from "./task-graph-stop-intent"
import {
  acceptInputFacts,
  findActiveTurn,
  findExistingCommand,
  type ActiveTurn,
  type CommandTransaction,
} from "./transaction"
import type { InterruptCommand, InterruptResult } from "./types"

export type CancelExecutionCommand = { executionId: string; userId: string; sessionId?: string | null }
type InterruptOptions = { executionOwner?: { id: string }; taskGraphFillCancellation?: "cancel" | "preserve" }

const CANCELLABLE_EXECUTION_STATUSES = ["queued", "running", "waiting_for_user", "paused"] as const

function executionInterruptMessageId(executionId: string, turnId: string): string {
  return `agent-execution-cancel:${executionId}:${turnId}`
}

async function interruptActiveSubagentTree(
  tx: CommandTransaction,
  scope: { userId: string; sessionId: string; turnId: string; requestedAt: Date },
): Promise<number> {
  return tx.$executeRaw(Prisma.sql`
    UPDATE "sub_agent_tasks" AS task
    SET "interruptRequestedAt" = COALESCE(task."interruptRequestedAt", ${scope.requestedAt}),
        "status" = CASE
          WHEN task."status" IN ('queued', 'retrying', 'waiting', 'waiting_for_user') THEN 'interrupted'
          ELSE task."status"
        END,
        "nextAttemptAt" = CASE
          WHEN task."status" IN ('queued', 'retrying', 'waiting', 'waiting_for_user') THEN NULL
          ELSE task."nextAttemptAt"
        END,
        "completedAt" = CASE
          WHEN task."status" IN ('queued', 'retrying', 'waiting', 'waiting_for_user') THEN ${scope.requestedAt}
          ELSE task."completedAt"
        END,
        "updatedAt" = ${scope.requestedAt}
    WHERE task."sessionId" = ${scope.sessionId}
      AND task."turnId" = ${scope.turnId}
      AND task."status" IN ('queued', 'running', 'retrying', 'waiting', 'waiting_for_user')
      AND EXISTS (
        SELECT 1 FROM "agent_sessions" AS session
        WHERE session."id" = task."sessionId" AND session."userId" = ${scope.userId}
      )
      AND EXISTS (
        SELECT 1 FROM "agent_turns" AS turn
        WHERE turn."id" = task."turnId"
          AND turn."sessionId" = task."sessionId"
          AND turn."userId" = ${scope.userId}
      )
  `)
}

async function cancelAuthorizedApplicationsBeforeSubmit(tx: CommandTransaction, scope: { userId: string; sessionId: string; turnId: string; requestedAt: Date }, cancelBoundTaskGraphFill = true): Promise<number> {
  return tx.$executeRaw(Prisma.sql`
    WITH stop AS (SELECT ${scope.requestedAt}::timestamptz AS "requestedAt")
    UPDATE "application_tasks" AS application
    SET "status" = 'cancelled', "checkpoint" = 'turn_stopped_before_submit',
        "completedAt" = stop."requestedAt", "updatedAt" = stop."requestedAt"
    FROM stop
    WHERE application."userId" = ${scope.userId}
      AND application."sessionId" = ${scope.sessionId}
      AND (
        (
          (application."status" = 'filling' AND application."checkpoint" IS DISTINCT FROM 'submission_request_started' AND application."checkpoint" IS DISTINCT FROM 'submission_uncertain')
          OR (application."status" = 'waiting_for_authorization' AND application."checkpoint" IN ('form_filled', 'queue_retry'))
          OR (application."status" = 'waiting_for_user' AND application."checkpoint" = 'user_takeover')
        )
        AND EXISTS (
          SELECT 1 FROM "agent_approvals" AS approval
          WHERE approval."userId" = ${scope.userId} AND approval."sessionId" = ${scope.sessionId}
            AND approval."turnId" = ${scope.turnId} AND approval."type" = 'submit_application'
            AND approval."status" IN ('approved', 'consumed')
            AND approval."payload"->>'applicationTaskId' = application."id"
        )
        OR (
          (
            (application."status" = 'filling' AND application."checkpoint" IN ('taskgraph_fill_queued', 'browser_active'))
            OR (application."status" = 'waiting_for_user' AND application."checkpoint" IN ('form_answer_required', 'fill_outcome_uncertain'))
          )
          AND application."fillTurnId" = ${scope.turnId}
          AND application."fillTurnSessionId" = ${scope.sessionId}
          AND application."fillTurnUserId" = ${scope.userId}
          AND ${cancelBoundTaskGraphFill}
        )
      )
      AND EXISTS (
        SELECT 1 FROM "agent_sessions" AS session
        WHERE session."id" = application."sessionId"
          AND session."userId" = ${scope.userId}
      )
      AND EXISTS (
        SELECT 1 FROM "agent_turns" AS turn
        WHERE turn."id" = ${scope.turnId}
          AND turn."sessionId" = application."sessionId"
          AND turn."userId" = ${scope.userId}
      )
  `)
}

async function cancelActiveTurnFollowUps(tx: CommandTransaction, scope: { userId: string; sessionId: string; turnId: string; requestedAt: Date }): Promise<number> {
  const cancelled = await tx.agentInput.updateMany({
    where: {
      userId: scope.userId,
      sessionId: scope.sessionId,
      targetTurnId: scope.turnId,
      delivery: "follow_up",
      status: { in: ["accepted", "queued", "consumed"] },
    },
    data: { status: "cancelled", cancelledAt: scope.requestedAt },
  })
  return cancelled.count
}

export async function interruptActiveTurn(tx: CommandTransaction, command: InterruptCommand, active: ActiveTurn, options: InterruptOptions = {}): Promise<InterruptResult> {
  const requestedAt = new Date()
  const interrupted = await tx.agentTurn.updateMany({ where: { id: active.id, sessionId: command.sessionId, userId: command.userId, status: { in: ["queued", "in_progress", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user"] }, revision: active.revision }, data: { status: "interrupted", revision: { increment: 1 }, completedAt: requestedAt } })
  if (interrupted.count !== 1) throw activeTurnChanged(command.expectedTurnId, active.id)

  // Fence the execution before touching ApplicationTask rows.
  const executionFence = await tx.agentExecution.updateMany({
    where: {
      ...(options.executionOwner ? { id: options.executionOwner.id } : {}),
      userId: command.userId,
      sessionId: command.sessionId,
      status: { in: [...CANCELLABLE_EXECUTION_STATUSES] },
    },
    data: {
      status: "cancelled",
      checkpoint: "cancelled",
      cancelledAt: requestedAt,
      completedAt: requestedAt,
    },
  })
  if (options.executionOwner && executionFence.count !== 1) {
    const current = await tx.agentExecution.findFirst({
      where: { id: options.executionOwner.id, userId: command.userId, sessionId: command.sessionId },
      select: { status: true },
    })
    if (current?.status !== "cancelled") throw executionChanged(options.executionOwner.id)
  }

  await interruptActiveSubagentTree(tx, {
    userId: command.userId,
    sessionId: command.sessionId,
    turnId: active.id,
    requestedAt,
  })

  await cancelAuthorizedApplicationsBeforeSubmit(tx, { userId: command.userId, sessionId: command.sessionId, turnId: active.id, requestedAt }, options.taskGraphFillCancellation !== "preserve")

  await cancelActiveTurnFollowUps(tx, {
    userId: command.userId,
    sessionId: command.sessionId,
    turnId: active.id,
    requestedAt,
  })

  await enqueueTaskGraphStopIntent(tx, { sessionId: command.sessionId, turnId: active.id })

  await cancelPendingWaitsInTransaction(tx, {
    sessionId: command.sessionId,
    userId: command.userId,
    turnId: active.id,
    clientMessageId: command.clientMessageId,
  })

  const facts = await acceptInputFacts(tx, command, [{ type: "text", text: "Interrupt requested" }], active, "steer", "interrupted", false)
  return { ...facts, disposition: "interrupted" }
}

export async function cancelExecutionInTransaction(
  tx: CommandTransaction,
  command: CancelExecutionCommand,
): Promise<boolean> {
  const execution = await tx.agentExecution.findFirst({ where: { id: command.executionId, userId: command.userId, ...(command.sessionId ? { sessionId: command.sessionId } : {}) }, select: { id: true, sessionId: true, status: true, attemptCount: true } })
  if (!execution) return false
  const sessionFence = await lockRootTaskHistorySessionExit(tx, { userId: command.userId, sessionId: execution.sessionId })
  if (!sessionFence) throw sessionNotFound(execution.sessionId)

  const lockedExecution = await tx.agentExecution.findFirst({ where: { id: execution.id, userId: command.userId, sessionId: execution.sessionId }, select: { id: true, sessionId: true, status: true, attemptCount: true } })
  if (!lockedExecution) return false
  if (lockedExecution.status !== "cancelled" && !CANCELLABLE_EXECUTION_STATUSES.includes(lockedExecution.status as (typeof CANCELLABLE_EXECUTION_STATUSES)[number])) return false

  const active = await findActiveTurn(tx, execution.sessionId, command.userId)
  const shouldInterrupt = sessionFence.source === "automation" && active?.source === "automation"
  const interruptCommand: InterruptCommand | null = shouldInterrupt && active
    ? {
        sessionId: execution.sessionId,
        userId: command.userId,
        clientMessageId: executionInterruptMessageId(execution.id, active.id),
        source: "automation",
        expectedTurnId: active.id,
        expectedRevision: active.revision,
      }
    : null
  const existing = interruptCommand
    ? await findExistingCommand(tx, execution.sessionId, interruptCommand.clientMessageId)
    : null

  const willInterruptActiveTurn = Boolean(interruptCommand && !existing && active)
  if (willInterruptActiveTurn && interruptCommand && active) {
    await interruptActiveTurn(tx, interruptCommand, active, { executionOwner: { id: execution.id } })
  } else if (lockedExecution.status !== "cancelled") {
    const updated = await tx.agentExecution.updateMany({
      where: {
        id: execution.id,
        userId: command.userId,
        sessionId: execution.sessionId,
        status: { in: [...CANCELLABLE_EXECUTION_STATUSES] },
      },
      data: {
        status: "cancelled",
        checkpoint: "cancelled",
        cancelledAt: new Date(),
        completedAt: new Date(),
      },
    })
    if (updated.count !== 1) {
      const current = await tx.agentExecution.findFirst({
        where: { id: execution.id, userId: command.userId, sessionId: execution.sessionId },
        select: { status: true },
      })
      if (current?.status !== "cancelled") throw executionChanged(execution.id)
    }
  }

  const sessionUpdated = await tx.agentSession.updateMany({
    where: { id: execution.sessionId, userId: command.userId, status: sessionFence.status, source: sessionFence.source },
    data: { status: "aborted", completedAt: new Date(), memorySummary: "Agent execution cancelled by user." },
  })
  if (sessionUpdated.count !== 1) throw sessionNotFound(execution.sessionId)
  await advanceRootTaskHistorySessionExitGeneration(tx, sessionFence, sessionUpdated.count)
  return true
}

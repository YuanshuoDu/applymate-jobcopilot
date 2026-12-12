import type { Prisma } from "@prisma/client"
import { TurnIntentSchema, validate } from "@jobcopilot/agent-protocol"

import { turnDto, type TurnQueryRow } from "../../query-dto"

type PausedObjectiveRootTurnRow = TurnQueryRow & Readonly<{
  executionMode: string | null
  rootTaskId: string | null
}>

export type PausedObjectiveRootProof = Readonly<{
  sessionId: string
  turnId: string
  rootTaskId: string
  turnRevision: number
  createdAt: string
  updatedAt: string
  rootUpdatedAt: string
}>

const CONTROL_EVENTS = ["session.pause_requested", "session.pause_blocked", "session.paused",
  "session.resume_requested", "session.resumed"]

export async function readPausedObjectiveRootProof(
  tx: Prisma.TransactionClient, userId: string, sessionId: string, row: PausedObjectiveRootTurnRow | null,
): Promise<PausedObjectiveRootProof | undefined> {
  const target = pausedTarget(row)
  if (!target || target.turn.sessionId !== sessionId || !safeId(sessionId) || !safeId(target.turn.id)
    || !Number.isSafeInteger(target.turn.revision) || target.turn.revision < 0
    || !target.turn.goal.trim() || target.turn.goal !== target.turn.goal.trim() || target.turn.goal.length > 4096) return undefined

  const session = await tx.agentSession.findFirst({
    where: { id: sessionId, userId, status: "paused" },
    select: {
      events: {
        where: { type: { in: CONTROL_EVENTS } }, orderBy: { sequence: "desc" }, take: 1,
        select: { type: true, turnId: true, taskId: true, actor: true, itemId: true, correlationId: true, causationId: true, payload: true },
      },
      tasks: {
        where: { id: target.rootTaskId, rootTaskId: target.rootTaskId, sessionId, turnId: target.turn.id,
          parentTaskId: null, role: "orchestrator", taskType: "root", status: "queued", completedAt: null, interruptRequestedAt: null },
        take: 1, select: { id: true, updatedAt: true },
      },
    },
  })
  // The coordinator commits the exact settled event together with the Session's paused status.
  if (session?.events.length !== 1 || session.tasks.length !== 1) return undefined
  const pause = session.events[0], root = session.tasks[0]
  if (!root || root.id !== target.rootTaskId || pause?.type !== "session.paused"
    || pause.turnId !== target.turn.id || pause.taskId !== target.rootTaskId || pause.actor !== "orchestrator"
    || pause.itemId !== null || pause.correlationId !== target.turn.id || !safeId(pause.causationId)) return undefined
  if (!record(pause.payload) || Object.keys(pause.payload).length !== 2
    || pause.payload.pauseRequestEventId !== pause.causationId || pause.payload.turnId !== target.turn.id) return undefined

  return {
    sessionId, turnId: target.turn.id, rootTaskId: target.rootTaskId, turnRevision: target.turn.revision,
    createdAt: target.turn.createdAt, updatedAt: target.turn.updatedAt, rootUpdatedAt: root.updatedAt.toISOString(),
  }
}

function pausedTarget(row: PausedObjectiveRootTurnRow | null) {
  const rootTaskId = row?.rootTaskId
  const input = row?.input && typeof row.input === "object" && !Array.isArray(row.input)
    ? row.input as Record<string, unknown> : null
  if (!row || row.status !== "queued" || row.source !== "user" || row.executionMode !== "canonical_task_graph"
    || !safeId(rootTaskId, 128) || row.completedAt !== null || !hasObjectiveIntent(input?.intent)
    || typeof input?.goal !== "string" || !input.goal.trim()) return undefined
  return { turn: turnDto(row), rootTaskId }
}

function hasObjectiveIntent(value: unknown): boolean {
  return validate(TurnIntentSchema, value) && record(value) && value.kind === "objective_task_graph_execution"
}

function safeId(value: unknown, max = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

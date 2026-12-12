import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE, type RepositoryJsonValue } from "@jobcopilot/agent-protocol"

import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { toRepositoryJson, type AtomicTurnCompletionInput, type TurnEngineEventInput } from "./turn-engine-types.js"

type TerminalEventsInput = AtomicTurnCompletionInput & Readonly<{ owner: TurnExecutionOwnerFence }>

export function terminalEvents(input: TerminalEventsInput, startedBy: string): TurnEngineEventInput[] {
  const prefix = `turn:${input.owner.turnId}:event:`
  const finalCompletedKey = `final-completed:${input.finalItemId}:1`
  const completedPayload: RepositoryJsonValue = { itemId: input.finalItemId, status: "completed", content: input.finalContent }
  const entries = [
    { suffix: `item-started:${input.finalItemId}`, type: "item.started", itemId: input.finalItemId, correlationId: input.stepId, causationId: startedBy, payload: { itemId: input.finalItemId, type: "agent_message", phase: "final_answer" } },
    { suffix: finalCompletedKey, type: "item.completed", itemId: input.finalItemId, correlationId: input.finalItemId, causationId: null, payload: completedPayload },
    { suffix: "turn-completed", type: "turn.completed", itemId: input.finalItemId, correlationId: input.stepId, causationId: null, payload: { turnId: input.owner.turnId, taskId: input.owner.taskId, finalItemId: input.finalItemId, usage: input.usage } },
  ]
  return entries.map((entry, index) => ({
    owner: input.owner, id: `${prefix}${entry.suffix}`, itemId: entry.itemId, type: entry.type,
    correlationId: entry.correlationId, causationId: index === 0 ? entry.causationId : null,
    idempotencyKey: `${prefix}${entry.suffix}`, payload: toRepositoryJson(entry.payload),
  }))
}

export async function terminalObjectiveShortlistEvent(client: Pick<pg.PoolClient, "query">, input: TerminalEventsInput,
  turn: Readonly<Record<string, unknown>>, terminalEventId: string): Promise<TurnEngineEventInput | null> {
  if (turn.source !== "user" || turn.executionMode !== "canonical_task_graph") return null
  const turnInput = record(turn.input), intent = record(turnInput?.intent)
  if (!turnInput || !intent || Object.keys(intent).length !== 2 || intent.kind !== OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
    || intent.version !== OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version || Object.hasOwn(turnInput, "automationRunMode")
    || Object.hasOwn(turnInput, "selectedJobPreparation") || Object.hasOwn(turnInput, "verifiedShortlistSelection")) return null

  const owner = input.owner
  const { buildCompletedObjectiveShortlist } = await import("../subagents/objective-verified-shortlist-proof.js")
  const receipt = await buildCompletedObjectiveShortlist(client, {
    userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, parentTaskId: owner.rootTaskId,
  }, input, terminalEventId)
  if (!receipt) return null
  const id = "turn:" + owner.turnId + ":event:objective-verified-shortlist"
  return { owner, id, type: OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE, itemId: input.finalItemId,
    correlationId: receipt.authority.source.graphItemId, causationId: terminalEventId, idempotencyKey: id, payload: toRepositoryJson(receipt) }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { redactSensitiveText } from "@jobcopilot/shared"
import type { Queryable } from "./pg-store-persistence.js"
import type { GraphIdentityScope } from "./task-graph-pg-state.js"

type ProvenStep = Readonly<{ stepId: string; ordinal: unknown; consumedInputIds: readonly string[] }>
type RootInputBinding = Readonly<{ rootInputId: string; acceptedEventId: string; acceptedSequence: string; originStepId: string }>

/** Reconciles only the Web ObjectiveStart follow-up between individually verified Root checkpoints. */
export async function proveInheritedCoverageRepairRootInput(
  client: Queryable, scope: GraphIdentityScope, cursor: bigint, steps: readonly ProvenStep[],
): Promise<RootInputBinding | undefined> {
  if (scope.parentTaskId !== scope.rootTaskId || cursor < 1n
    || steps.some(step => typeof step.ordinal !== "number" || !Number.isSafeInteger(step.ordinal) || step.ordinal < 0)) return undefined

  const counts = new Map<string, number>()
  for (const step of steps) for (const id of step.consumedInputIds) counts.set(id, (counts.get(id) ?? 0) + 1)
  const differing = [...counts].filter(([, count]) => count !== steps.length)
  const rootInputId = differing[0]?.[0]
  if (differing.length !== 1 || !rootInputId) return undefined

  const { rows } = await client.query<Record<string, unknown>>(`SELECT input."id" AS "rootInputId",
      accepted."id" AS "acceptedEventId", input."acceptedSequence"::text AS "acceptedSequence", origin."id" AS "originStepId",
      input."clientMessageId", accepted."payload"->'clientMessageId' AS "acceptedClientMessageId"
    FROM "agent_inputs" AS input
    JOIN "agent_sessions" AS session ON session."id" = input."sessionId" AND session."userId" = input."userId"
    JOIN "agent_turns" AS turn ON turn."id" = input."targetTurnId"
      AND turn."sessionId" = input."sessionId" AND turn."userId" = input."userId"
    JOIN "agent_steps" AS origin ON origin."id" = input."consumedByStepId"
      AND origin."sessionId" = input."sessionId" AND origin."turnId" = input."targetTurnId" AND origin."taskId" = turn."rootTaskId"
    JOIN "agent_events" AS accepted ON accepted."sessionId" = input."sessionId" AND accepted."sequence" = input."acceptedSequence"
      AND accepted."turnId" = input."targetTurnId" AND accepted."correlationId" = input."targetTurnId"
      AND accepted."type" = 'input.accepted' AND accepted."actor" = 'user'
      AND accepted."taskId" IS NULL AND accepted."causationId" IS NULL AND accepted."itemId" IS NOT NULL
      AND accepted."idempotencyKey" = ('agent-command:' || input."clientMessageId")
      AND (accepted."payload" - 'clientMessageId') = jsonb_build_object('inputId', $8::text,
        'delivery', 'follow_up', 'source', 'user', 'disposition', 'started')
    WHERE input."id" = $1 AND input."userId" = $2 AND input."sessionId" = $3 AND input."targetTurnId" = $4
      AND turn."rootTaskId" = $5 AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
      AND NOT (turn."input" ? 'input') AND turn."input"->'intent' = $7::jsonb
      AND input."clientMessageId" = turn."input"->>'clientMessageId' AND input."content" = turn."input"->'content'
      AND input."delivery" = 'follow_up' AND input."status" = 'consumed' AND input."consumedAt" IS NOT NULL AND input."cancelledAt" IS NULL
      AND input."acceptedSequence" BETWEEN 1 AND $6::bigint
      AND origin."ordinal" = 0 AND origin."attempt" = 1 AND origin."consumedInputIds" @> jsonb_build_array(input."id")
      AND origin."inputThroughSequence" BETWEEN input."acceptedSequence" AND $6::bigint
      AND $6::bigint <= session."eventSequence" LIMIT 2`,
  [rootInputId, scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, cursor.toString(),
    JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), redactSensitiveText(rootInputId)])

  const anchor = rows[0]
  if (rows.length !== 1 || anchor?.rootInputId !== rootInputId || typeof anchor.acceptedEventId !== "string" || !anchor.acceptedEventId
    || typeof anchor.clientMessageId !== "string" || !anchor.clientMessageId
    || anchor.acceptedClientMessageId !== redactSensitiveText(anchor.clientMessageId)
    || typeof anchor.originStepId !== "string" || !anchor.originStepId || typeof anchor.acceptedSequence !== "string"
    || !/^[1-9][0-9]{0,18}$/.test(anchor.acceptedSequence) || BigInt(anchor.acceptedSequence) > cursor
    || steps.some(step => (step.ordinal === 0 || step.stepId === anchor.originStepId)
      && (step.ordinal !== 0 || step.stepId !== anchor.originStepId || !step.consumedInputIds.includes(rootInputId)))) return undefined
  return { rootInputId, acceptedEventId: anchor.acceptedEventId, acceptedSequence: anchor.acceptedSequence, originStepId: anchor.originStepId }
}

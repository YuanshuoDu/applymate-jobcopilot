import type { TaskGraphScheduleInput } from "./task-graph-command-port.js"
import type { TaskGraphSourceCheckpoint } from "./task-graph-pg-source-provenance.js"
import type { Queryable } from "./pg-store-persistence.js"

/** Proves newer steer/follow-up input was consumed by the exact owned Root step. */
export async function hasConsumedTaskGraphRepairInput(
  client: Queryable, input: TaskGraphScheduleInput, current: TaskGraphSourceCheckpoint,
  previous: readonly TaskGraphSourceCheckpoint[],
): Promise<boolean | null> {
  const maxPrevious = previous.reduce((max, checkpoint) => checkpoint.inputThroughSequence > max ? checkpoint.inputThroughSequence : max, 0n)
  if (current.inputThroughSequence <= maxPrevious) return false
  const result = await client.query(`WITH current_step AS MATERIALIZED (
      SELECT step."id", step."ordinal", step."inputThroughSequence"
      FROM "agent_steps" AS step
      JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
      JOIN "agent_sessions" AS session ON session."id" = step."sessionId" AND session."userId" = turn."userId"
      JOIN "sub_agent_tasks" AS root ON root."id" = step."taskId" AND root."sessionId" = step."sessionId" AND root."turnId" = step."turnId"
      WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4
        AND step."status" = 'streaming' AND step."inputThroughSequence" = $8::bigint
        AND turn."rootTaskId" = $4 AND turn."userId" = $5 AND turn."status" = 'in_progress'
        AND turn."leaseOwnerId" = $6 AND turn."leaseVersion" = $7 AND turn."leaseExpiresAt" > clock_timestamp()
        AND root."rootTaskId" = $4 AND root."parentTaskId" IS NULL AND root."status" = 'running'
        AND root."leaseOwner" = $10 AND root."attemptCount" = $11 AND root."interruptRequestedAt" IS NULL
        AND root."leaseExpiresAt" > clock_timestamp()
        AND session."status" NOT IN ('aborted', 'archived') AND session."userId" = $5
      FOR SHARE OF step
    )
    SELECT EXISTS (
      SELECT 1 FROM current_step AS current
      JOIN "agent_inputs" AS input ON input."sessionId" = $2 AND input."targetTurnId" = $3 AND input."userId" = $5
      JOIN "agent_steps" AS consumed ON consumed."id" = input."consumedByStepId"
      WHERE input."delivery" IN ('steer', 'follow_up') AND input."status" = 'consumed'
        AND input."consumedAt" IS NOT NULL AND input."cancelledAt" IS NULL
        AND input."acceptedSequence" > $9::bigint AND input."acceptedSequence" <= $8::bigint
        AND consumed."sessionId" = $2 AND consumed."turnId" = $3 AND consumed."taskId" = $4
        AND consumed."attempt" = 1 AND consumed."ordinal" <= current."ordinal"
        AND consumed."inputThroughSequence" >= input."acceptedSequence" AND consumed."inputThroughSequence" <= $8::bigint
        AND jsonb_typeof(consumed."consumedInputIds") = 'array'
        AND consumed."consumedInputIds" @> jsonb_build_array(input."id")
        AND ((consumed."id" = current."id" AND consumed."status" = 'streaming')
          OR (consumed."ordinal" < current."ordinal" AND consumed."status" = 'completed'))
    ) AS "hasProgress"`,
  [input.scope.stepId, input.scope.sessionId, input.scope.turnId, input.scope.rootTaskId, input.scope.userId,
    input.scope.turnLeaseOwner, input.scope.turnLeaseVersion, current.inputThroughSequence.toString(), maxPrevious.toString(),
    input.scope.parentLeaseOwner, input.scope.parentAttemptCount])
  if (result.rows.length !== 1) return null
  const progress = (result.rows[0] as Record<string, unknown> | undefined)?.hasProgress
  return typeof progress === "boolean" ? progress : null
}

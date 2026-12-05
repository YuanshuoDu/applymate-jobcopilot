import type { PoolClient } from "pg"
import { ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT } from "../../db/active-reviewed-fill-submit-generation.js"

export type ActiveReviewedFillCapturedTurn = Readonly<{ userId: string; sessionId: string; turnId: string }>

/** Existence-only routing evidence; this is not a submit or recovery authorization. */
export async function hasActiveReviewedFillSubmitGenerationCapture(
  client: Pick<PoolClient, "query">,
  owner: ActiveReviewedFillCapturedTurn,
): Promise<boolean> {
  if (![owner.userId, owner.sessionId, owner.turnId].every(validId)) return false
  const prior = await client.query<{ value: string | null }>("SELECT current_setting('app.user_id', true) AS value")
  const priorUserId = prior.rows[0]?.value ?? ""
  await client.query("SELECT set_config('app.user_id',$1,true)", [owner.userId])
  try {
    const result = await client.query<{ found: boolean }>([
      'SELECT EXISTS (SELECT 1 FROM "application_tasks" AS app',
      'JOIN "application_task_events" AS event ON event."taskId"=app."id"',
      'WHERE app."fillTurnId"=$1 AND app."sessionId"=$2 AND app."userId"=$3',
      'AND app."fillTurnSessionId"=$2 AND app."fillTurnUserId"=$3 AND event."type"=$4) AS "found"',
    ].join("\n"), [owner.turnId, owner.sessionId, owner.userId, ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT])
    return result.rows.length === 1 && result.rows[0]?.found === true
  } finally {
    await client.query("SELECT set_config('app.user_id',$1,true)", [priorUserId])
  }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

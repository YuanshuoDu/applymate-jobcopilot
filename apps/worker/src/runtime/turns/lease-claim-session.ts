import type pg from "pg"

import { RUNNABLE_SESSION } from "../session-gate.js"
import type { TurnJobPayload } from "./lease.js"

const CLAIM_CONTEXT_FUNCTION = "public.agent_turn_dispatch_set_claim_context_v1(text,text,text)"

/** Use only the installed, private capability; it derives app.user_id from the exact durable dispatch row. */
export async function establishPrivateDispatchClaimContext(
  client: Pick<pg.PoolClient, "query">,
  payload: TurnJobPayload,
): Promise<boolean> {
  const capability = await client.query<{ installed: boolean; enabled: boolean }>(
    `SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS "installed",
      COALESCE(pg_catalog.has_function_privilege(current_user, pg_catalog.to_regprocedure($1)::oid, 'EXECUTE'), false) AS "enabled"`,
    [CLAIM_CONTEXT_FUNCTION],
  )
  if (capability.rows.length !== 1) throw new ClaimSessionUnavailable()
  const installed = capability.rows[0]?.installed
  const enabled = capability.rows[0]?.enabled
  if (installed === false && enabled === false) return false
  if (installed !== true || enabled !== true) throw new ClaimSessionUnavailable()
  const context = await client.query<{ authorized: boolean }>(
    `SELECT public.agent_turn_dispatch_set_claim_context_v1($1, $2, $3) AS "authorized"`,
    [payload.turnId, payload.sessionId, payload.ownerId],
  )
  if (context.rows.length !== 1 || context.rows[0]?.authorized !== true) throw new ClaimSessionUnavailable()
  return true
}

export async function lockClaimSession(client: Pick<pg.PoolClient, "query">, payload: TurnJobPayload): Promise<string | null> {
  const result = await client.query<{ userId: string }>(
    `SELECT session."userId" FROM "agent_sessions" AS session
     WHERE session."id" = $1 AND ${RUNNABLE_SESSION}
       AND EXISTS (SELECT 1 FROM "agent_turns" AS turn
         WHERE turn."id" = $2 AND turn."sessionId" = session."id" AND turn."userId" = session."userId") FOR UPDATE`,
    [payload.sessionId, payload.turnId],
  )
  if ((!result.rows[0] && result.rowCount !== 1) || (result.rows[0] && result.rowCount !== undefined && result.rowCount !== 1)) {
    throw new ClaimSessionUnavailable()
  }
  return result.rows[0]?.userId ?? null
}

export class ClaimSessionUnavailable extends Error {
  constructor() { super("Turn session is no longer open"); this.name = "ClaimSessionUnavailable" }
}

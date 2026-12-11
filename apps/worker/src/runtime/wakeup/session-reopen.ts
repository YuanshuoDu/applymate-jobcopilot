import type pg from "pg"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { TerminalWakeupError } from "../wait-settlement.js"

type Client = Pick<pg.PoolClient, "query">
type LockedSession = Readonly<{ userId: string; status: string }>

export async function prepareSessionForWakeup(
  client: Client,
  input: { readonly sessionId: string; readonly turnId: string; readonly session: LockedSession },
): Promise<void> {
  await client.query(
    `UPDATE "agent_executions" SET "status" = 'queued', "error" = NULL, "completedAt" = NULL
     WHERE "userId" = $1 AND "sessionId" = $2 AND "status" = 'waiting_for_user'`,
    [input.session.userId, input.sessionId],
  )
  if (input.session.status !== "waiting_for_user") return
  const updated = await client.query(
    `UPDATE "agent_sessions" SET "status" = 'running', "completedAt" = NULL, "updatedAt" = CURRENT_TIMESTAMP
     WHERE "id" = $1 AND "userId" = $2 AND "status" = 'waiting_for_user'`,
    [input.sessionId, input.session.userId],
  )
  if (updated.rowCount !== 1) throw new TerminalWakeupError("wait_scope_mismatch", "Waiting Session changed before its exact wake")
  await assertSessionWorkAdmission(client, { sessionId: input.sessionId, userId: input.session.userId, turnId: input.turnId })
}

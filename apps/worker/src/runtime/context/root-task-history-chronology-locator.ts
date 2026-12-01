import type pg from "pg"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import type { VerifiedRootTerminalChronologyReceipt } from "./root-task-history-chronology-witness.js"

type LocatorRow = Readonly<{
  terminalEventId: string | null
  terminalWitnessEventId: string | null
  terminalWitnessXid8: string | null
}>

/** Seals the verified receipt on its owned Turn inside the witness transaction. */
export async function sealRootTerminalChronologyLocator(
  client: Pick<pg.PoolClient, "query">,
  receipt: VerifiedRootTerminalChronologyReceipt,
): Promise<boolean> {
  const { terminalEventId, witness } = receipt
  const scope = [receipt.turnId, receipt.sessionId, receipt.userId, receipt.rootTaskId, receipt.status]
  const result = await client.query<LocatorRow>(`SELECT turn."terminalEventId", turn."terminalWitnessEventId",
      turn."terminalWitnessXid8"::text AS "terminalWitnessXid8"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id" AND root."rootTaskId" = root."id"
    JOIN "agent_items" AS graph ON graph."id" = $6 AND graph."sessionId" = turn."sessionId"
      AND graph."turnId" = turn."id" AND graph."taskId" = root."id" AND graph."type" = 'task_graph'
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
      AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator' AND root."taskType" = 'root'
      AND turn."status" = $5 AND root."status" = $5 AND session."status" NOT IN ('aborted', 'archived')
    FOR UPDATE OF turn FOR SHARE OF session, root, graph`, [...scope, taskGraphItemId(receipt.rootTaskId)])
  const row = result.rows[0]
  if (result.rows.length !== 1 || !row) return false
  if (row.terminalEventId === terminalEventId && row.terminalWitnessEventId === witness.eventId
    && row.terminalWitnessXid8 === witness.xid8) return true
  if (!receipt.newWitness || row.terminalEventId !== null || row.terminalWitnessEventId !== null
    || row.terminalWitnessXid8 !== null) return false

  const updated = await client.query(`UPDATE "agent_turns" SET "terminalEventId" = $6, "terminalWitnessEventId" = $7,
      "terminalWitnessXid8" = $8::xid8
    WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "rootTaskId" = $4 AND "status" = $5
      AND "terminalEventId" IS NULL AND "terminalWitnessEventId" IS NULL AND "terminalWitnessXid8" IS NULL`,
  [...scope, terminalEventId, witness.eventId, witness.xid8])
  return updated.rowCount === 1
}

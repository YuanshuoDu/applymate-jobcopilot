import type pg from "pg"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import type { RootTerminalChronologyScope, VerifiedRootTerminalChronologyReceipt } from "./root-task-history-chronology-witness.js"

type Queryable = Pick<pg.PoolClient, "query">
type LocatorRow = Readonly<{
  terminalEventId: string | null
  terminalWitnessEventId: string | null
  terminalWitnessXid8: string | null
}>

function scopeValues(scope: RootTerminalChronologyScope): readonly string[] {
  return [scope.turnId, scope.sessionId, scope.userId, scope.rootTaskId, scope.status]
}

const LOCKED_TERMINAL_GRAPH_SCOPE = `FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id" AND root."rootTaskId" = root."id"
    JOIN "agent_items" AS graph ON graph."id" = $6 AND graph."sessionId" = turn."sessionId"
      AND graph."turnId" = turn."id" AND graph."taskId" = root."id" AND graph."type" = 'task_graph'
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
      AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator' AND root."taskType" = 'root'
      AND turn."status" = $5 AND root."status" = $5 AND session."status" NOT IN ('aborted', 'archived')
    FOR UPDATE OF turn FOR SHARE OF session, root, graph`

/** Callers hold the owned Session fence before locking the exact terminal Turn and Root. */
export async function lockRootTerminalChronologyLocator(client: Queryable, scope: RootTerminalChronologyScope): Promise<LocatorRow | undefined> {
  const result = await client.query<LocatorRow>(`SELECT turn."terminalEventId", turn."terminalWitnessEventId",
      turn."terminalWitnessXid8"::text AS "terminalWitnessXid8"
    ${LOCKED_TERMINAL_GRAPH_SCOPE}`, [...scopeValues(scope), taskGraphItemId(scope.rootTaskId)])
  return result.rows.length === 1 ? result.rows[0] : undefined
}

/** Checks the linked graph while the caller holds its Session, Turn and Root fences. */
export async function lockLinkedRootTerminalGraph(client: Queryable, scope: RootTerminalChronologyScope): Promise<boolean> {
  const graphId = taskGraphItemId(scope.rootTaskId)
  const result = await client.query<{ id: string }>(`SELECT graph."id" ${LOCKED_TERMINAL_GRAPH_SCOPE}`, [...scopeValues(scope), graphId])
  return result.rows.length === 1 && result.rows[0]?.id === graphId
}

/** Seals the verified receipt on its owned Turn inside the witness transaction. */
export async function sealRootTerminalChronologyLocator(client: Queryable, receipt: VerifiedRootTerminalChronologyReceipt,
  allowInitialize: boolean): Promise<"written" | "exact" | "conflict"> {
  const { terminalEventId, witness } = receipt
  const row = await lockRootTerminalChronologyLocator(client, receipt)
  if (!row) return "conflict"
  if (row.terminalEventId === terminalEventId && row.terminalWitnessEventId === witness.eventId
    && row.terminalWitnessXid8 === witness.xid8) return "exact"
  if (!allowInitialize || row.terminalEventId !== null || row.terminalWitnessEventId !== null
    || row.terminalWitnessXid8 !== null) return "conflict"

  const updated = await client.query(`UPDATE "agent_turns" SET "terminalEventId" = $6, "terminalWitnessEventId" = $7,
      "terminalWitnessXid8" = $8::xid8
    WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "rootTaskId" = $4 AND "status" = $5
      AND "terminalEventId" IS NULL AND "terminalWitnessEventId" IS NULL AND "terminalWitnessXid8" IS NULL`,
  [...scopeValues(receipt), terminalEventId, witness.eventId, witness.xid8])
  return updated.rowCount === 1 ? "written" : "conflict"
}

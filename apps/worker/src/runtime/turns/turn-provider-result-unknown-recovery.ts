import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, TurnIntentSchema, validate } from "@jobcopilot/agent-protocol"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { executionOwnerFence } from "../execution-owner.js"
import { acquireRootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { readAgendaContextBindingDigest } from "./turn-agenda-context-binding.js"
import { readStoredInputBoundStepAgenda } from "./turn-committed-agenda-resume.js"
import { appendTurnEngineEventBatch } from "./turn-engine-event-batch.js"
import { lockTurnEngineOwnedTurn, type TurnEnginePool } from "./turn-engine-owner-sql.js"
import { readPreAgendaModelFailureEvidence } from "./turn-pre-agenda-model-failure.js"
import { parsePreAgendaStep } from "./turn-pre-agenda-resume.js"
import type { TurnLease } from "./lease.js"
import { commitProviderResultUnknownWithClient, type ProviderResultUnknownCommit } from "./turn-provider-result-unknown-terminal.js"

type Row = Record<string, unknown>
const ordinaryKeys = new Set(["goal", "content", "clientMessageId", "intent", "verificationRequirements"])

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function ordinaryObjective(input: unknown, source: unknown, mode: unknown, rootTaskId: unknown): boolean {
  const body = record(input), intent = body.intent
  return source === "user" && mode === "canonical_task_graph" && typeof rootTaskId === "string" && !!rootTaskId.trim()
    && Object.keys(body).every(key => ordinaryKeys.has(key)) && typeof body.goal === "string" && !!body.goal.trim()
    && typeof body.clientMessageId === "string" && !!body.clientMessageId.trim() && Array.isArray(body.content) && body.content.length > 0
    && validate(TurnIntentSchema, intent) && record(intent).kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
}

/** Close an exact started-but-unresolved ordinary Objective before the canonical loader can consider replay. */
export async function recoverProviderResultUnknown(pool: TurnEnginePool, lease: TurnLease, now: Date): Promise<ProviderResultUnknownCommit | null> {
  const client = await pool.connect()
  let committed = false, commitAttempted = false, discard: Error | undefined
  const finish = async (value: ProviderResultUnknownCommit | null) => {
    commitAttempted = true
    const result = await client.query("COMMIT")
    if (result.command !== "COMMIT") throw new Error("provider_result_unknown_recovery_commit_unconfirmed")
    committed = true
    return value
  }
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", lease.userId])
    const chronology = await acquireRootTaskHistoryChronologyLock(client, lease.userId)
    const session = await client.query(`SELECT "id" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 AND "status" NOT IN ('aborted','archived') FOR UPDATE`,
      [lease.sessionId, lease.userId])
    if (session.rows.length !== 1) return await finish(null)
    const turns = await client.query<Row>(`SELECT "rootTaskId","source","executionMode","input" FROM "agent_turns"
      WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "leaseOwnerId"=$4 AND "leaseVersion"=$5
        AND "leaseExpiresAt">$6 AND "status"='in_progress' AND "completedAt" IS NULL AND "finalResponse" IS NULL FOR UPDATE`,
    [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, now])
    const turn = turns.rows[0], rootTaskId = turn?.rootTaskId
    if (turns.rows.length !== 1 || typeof rootTaskId !== "string" || !ordinaryObjective(turn.input, turn.source, turn.executionMode, rootTaskId)) return await finish(null)
    const owner: ExecutionOwnerFence = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease })
    if (!await lockTurnEngineOwnedTurn(client, owner)) return await finish(null)
    await assertSessionWorkAdmission(client, owner)
    const candidates = await client.query<Row>(`SELECT "id","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot"
      FROM "agent_steps" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "status"='streaming'
      ORDER BY "ordinal" DESC,"attempt" DESC LIMIT 2`, [lease.sessionId, lease.turnId, rootTaskId])
    if (candidates.rows.length !== 1) return await finish(null)
    const step = parsePreAgendaStep(candidates.rows[0]!, rootTaskId)
    if (!step) return await finish(null)
    const scope = { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId }
    const agenda = await readStoredInputBoundStepAgenda(client, scope, step)
    if (!agenda) return await finish(null)
    const evidence = await readPreAgendaModelFailureEvidence(client, owner, step.id, agenda.eventId)
    if (!evidence) return await finish(null)
    const contextDigest = await readAgendaContextBindingDigest(client, { ...scope, stepId: step.id }, step.id, agenda.eventId)
    if (!contextDigest) return await finish(null)
    const result = await commitProviderResultUnknownWithClient(client, owner, step.id, agenda.eventId, null, now, chronology,
      (inputs, usedClient) => appendTurnEngineEventBatch(pool, inputs, usedClient))
    return await finish(result)
  } catch (error: unknown) {
    if (!committed) {
      try {
        const rollback = await client.query("ROLLBACK")
        if (rollback.command !== "ROLLBACK") discard = new Error("provider_result_unknown_recovery_rollback_unconfirmed")
      } catch { discard = new Error("provider_result_unknown_recovery_rollback_unconfirmed") }
    }
    if (commitAttempted && !committed) discard = new Error("provider_result_unknown_recovery_commit_unconfirmed")
    throw error
  } finally { client.release(discard) }
}

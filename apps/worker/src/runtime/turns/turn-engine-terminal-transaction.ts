import type pg from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { matchesAgentOutboxIdentity, type AgentOutboxIdentity } from "../outbox-identity.js"
import { revokeSessionTerminalAdmissionsForClient } from "../session-gate.js"
import { toRepositoryJson, type TurnEngineEvent, type TurnEngineEventInput } from "./turn-engine-types.js"

type Row = Record<string, unknown>
const json = (value: unknown) => JSON.stringify(value)
export const sameTerminalJson = (left: unknown, right: unknown) => json(toRepositoryJson(left)) === json(toRepositoryJson(right))
export function conflict(resource: string): Error { return Object.assign(new Error(`TurnEngine persistence conflict: ${resource}`), { name: "TurnEnginePersistenceConflict" }) }

export async function withTurnTerminalTransaction<T>(
  pool: Pick<pg.Pool, "connect">,
  userId: string,
  options: Readonly<{ guarded: boolean; reviewedFillSourceFence: boolean; requireCommitAcknowledgement?: true }>,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  let disposition: "rollback" | "release" | "discard" = "rollback"
  try {
    await client.query(options.guarded ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    // Material writers take the source fence before entering Session scope.
    if (options.reviewedFillSourceFence) await acquireSourceMaterialFence(client, [userId])
    const value = await work(client)
    if (options.requireCommitAcknowledgement) disposition = "discard"
    const commit = await client.query("COMMIT")
    if (options.requireCommitAcknowledgement) {
      const command = commit?.command
      if (command === "COMMIT" || command === "ROLLBACK") disposition = "release"
      if (command !== "COMMIT") throw new Error("turn_terminal_commit_unconfirmed")
    }
    return value
  } catch (error: unknown) {
    if (disposition === "rollback") {
      if (options.requireCommitAcknowledgement) disposition = "discard"
      const rollback = await client.query("ROLLBACK").catch(() => undefined)
      if (options.requireCommitAcknowledgement && rollback?.command === "ROLLBACK") disposition = "release"
    }
    throw error
  } finally {
    revokeSessionTerminalAdmissionsForClient(client)
    if (disposition === "discard") client.release(true)
    else client.release()
  }
}

/** Appends the canonical event and outbox on the terminal writer's existing client. */
export async function appendTerminalEvent(client: pg.PoolClient, input: TurnEngineEventInput, requireExisting = false): Promise<TurnEngineEvent> {
  const owner = input.owner
  const found = await client.query<Row>(`SELECT "id", "taskId", "turnId", "itemId", "type", "correlationId", "causationId", "sequence", "actor", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "idempotencyKey" = $2 FOR UPDATE`, [owner.sessionId, input.idempotencyKey])
  const existing = found.rows[0]
  let event: TurnEngineEvent
  if (existing) {
    if (requireExisting && (found.rows.length !== 1 || existing.id !== input.id)) throw conflict(`event ${input.idempotencyKey} replay`)
    if (existing.taskId !== owner.taskId || existing.turnId !== owner.turnId || existing.itemId !== input.itemId || existing.type !== input.type
      || existing.correlationId !== input.correlationId || existing.causationId !== input.causationId || existing.actor !== "orchestrator"
      || !sameTerminalJson(existing.payload, input.payload)) throw conflict(`event ${input.idempotencyKey} identity`)
    event = { id: String(existing.id), type: input.type, itemId: input.itemId, correlationId: input.correlationId, causationId: input.causationId, payload: input.payload }
  } else {
    if (requireExisting) throw conflict(`event ${input.idempotencyKey} replay`)
    const sequence = await client.query<{ eventSequence: bigint | string }>(`UPDATE "agent_sessions" SET "eventSequence" = "eventSequence" + 1
      WHERE "id" = $1 AND "userId" = $2 RETURNING "eventSequence"`, [owner.sessionId, owner.userId])
    const next = sequence.rows[0]?.eventSequence
    if (next === undefined) throw conflict(`session ${owner.sessionId}`)
    await client.query(`INSERT INTO "agent_events" ("id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload")
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'orchestrator', $8, $9, $10, $11::jsonb)`,
    [input.id, owner.sessionId, owner.turnId, input.itemId, owner.taskId, BigInt(next).toString(), input.type, input.correlationId, input.causationId, input.idempotencyKey, json(input.payload)])
    event = { id: input.id, type: input.type, itemId: input.itemId, correlationId: input.correlationId, causationId: input.causationId, payload: input.payload }
  }
  const identity: AgentOutboxIdentity = {
    id: `agent-outbox-${event.id}`, topic: "agent.events", aggregateId: owner.sessionId, idempotencyKey: `agent-event:${event.id}`,
    payload: { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId, itemId: input.itemId,
      sequence: String(existing?.sequence ?? (await client.query<{ eventSequence: bigint | string }>(`SELECT "eventSequence" FROM "agent_sessions" WHERE "id" = $1`, [owner.sessionId])).rows[0]?.eventSequence),
      type: input.type, actor: "orchestrator", correlationId: input.correlationId, causationId: input.causationId,
      idempotencyKey: input.idempotencyKey, payload: input.payload },
  }
  if (!requireExisting) {
    const outbox = await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
      VALUES ($1, 'agent.events', $2, $3, $4::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING`, [identity.id, identity.aggregateId, identity.idempotencyKey, json(identity.payload)])
    if ((outbox.rowCount ?? 0) === 1) return event
  }
  const saved = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR UPDATE`, [identity.idempotencyKey])
  if ((requireExisting && saved.rows.length !== 1) || !matchesAgentOutboxIdentity(saved.rows[0], identity)) throw conflict(`event outbox ${identity.idempotencyKey} identity`)
  return event
}

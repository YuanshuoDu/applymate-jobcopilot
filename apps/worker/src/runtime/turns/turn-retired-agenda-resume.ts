import type pg from "pg"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { noCommittedAgendaModelStart, readStoredAgendaPredecessor, type AgendaPredecessor } from "./turn-committed-agenda-supersession.js"
import { exactPreAgendaOwner, hasExactConsumedStepInputs, parsePreAgendaStep, readBoundAgendaSteer, readPreAgendaSuccessor,
  type PreAgendaScope, type PreAgendaStep } from "./turn-pre-agenda-resume.js"
import { committedAgendaHasNoActiveWork } from "./turn-committed-agenda-resume.js"
import { hasUnconsumedPreAgendaWait } from "./turn-pre-agenda-resume.js"
import { cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"

type Client = Pick<pg.PoolClient, "query">
type Scope = PreAgendaScope & Readonly<{ ownerId: string; leaseVersion: number }>
type Evidence = Readonly<{ scope: Scope; step: PreAgendaStep; closure: AgendaPredecessor; nextOrdinal: number }>
export type RetiredAgendaResume = Readonly<{ stepId: string; closeId: string; nextOrdinal: number }>
const pending = new WeakMap<RetiredAgendaResume, Evidence>()
const active = new WeakMap<RetiredAgendaResume, Evidence>()

/** An untrusted hint only decides whether the closed proof must be rechecked. */
export async function hasRetiredAgendaNomination(client: Client, scope: PreAgendaScope, stepId: string): Promise<boolean> {
  const rows = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'step.completed'
    AND ("idempotencyKey" = $4 OR (("payload"->>'errorCode' = 'agenda_superseded_by_steer'
      OR "payload"->'payload'->>'errorCode' = 'agenda_superseded_by_steer')
      AND ("correlationId" = $3 OR "payload"->>'stepId' = $3 OR "payload"->'payload'->>'stepId' = $3))) LIMIT 2`,
  [scope.sessionId, scope.turnId, stepId, `turn:${scope.turnId}:event:step-agenda-superseded:${stepId}`])
  return rows.rows.length > 0
}

async function readEvidence(client: Client, scope: Scope, stepId: string, nextOrdinal: number): Promise<Evidence | null> {
  if (!Number.isSafeInteger(nextOrdinal) || nextOrdinal < 1) return null
  const rows = await client.query<{ ordinal: number; inputThroughSequence: string }>(`SELECT step."ordinal", step."inputThroughSequence"
    FROM "agent_steps" AS step JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4
      AND turn."userId" = $5 AND turn."rootTaskId" = $4 AND turn."status" = 'in_progress'
      AND turn."leaseOwnerId" = $6 AND turn."leaseVersion" = $7 AND turn."leaseExpiresAt" > clock_timestamp()
      AND step."status" = 'interrupted' AND step."errorCode" = 'agenda_superseded_by_steer'
      AND NOT EXISTS (SELECT 1 FROM "agent_steps" AS other WHERE other."sessionId" = $2 AND other."turnId" = $3
        AND (other."taskId" IS NULL OR other."taskId" = $4) AND other."id" <> $1
        AND (other."status" = 'streaming' OR other."ordinal" >= step."ordinal"))
    FOR UPDATE OF step`, [stepId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, scope.ownerId, scope.leaseVersion])
  if (rows.rows.length !== 1 || rows.rows[0]!.ordinal >= nextOrdinal) return null
  const stored = await readStoredAgendaPredecessor(client, scope, stepId)
  if (!stored?.closure.steer || stored.step.ordinal !== rows.rows[0]!.ordinal
    || stored.step.cursor.toString() !== String(rows.rows[0]!.inputThroughSequence)
    || !await noCommittedAgendaModelStart(client, scope, stepId) || !await committedAgendaHasNoActiveWork(client, scope)
    || await hasUnconsumedPreAgendaWait(client, scope)) return null
  return { scope: Object.freeze({ ...scope }), step: Object.freeze({ ...stored.step, inputIds: Object.freeze([...stored.step.inputIds]) }),
    closure: Object.freeze({ ...stored.closure, steer: Object.freeze({ ...stored.closure.steer }) }), nextOrdinal }
}

/** Prepare under the owned Turn transaction; activation must follow confirmed COMMIT. */
export async function prepareRetiredAgendaResume(client: Client, scope: Scope, stepId: string, nextOrdinal: number) {
  const evidence = await readEvidence(client, scope, stepId, nextOrdinal)
  if (!evidence) return null
  const proof = Object.freeze({ stepId, closeId: evidence.closure.closeId, nextOrdinal })
  pending.set(proof, evidence)
  return { proof, afterCommit: () => { const saved = pending.get(proof); pending.delete(proof); if (saved) active.set(proof, saved) } }
}

/** Recheck after Root rebind, in the same transaction that creates the successor Step. */
export async function admitRetiredAgendaSuccessor(client: Client, proof: RetiredAgendaResume, owner: ExecutionOwnerFence,
  input: { stepId: string; ordinal: number; inputThroughSequence: bigint; consumedInputIds: readonly string[] }): Promise<boolean> {
  const saved = active.get(proof); active.delete(proof)
  if (!saved || !exactPreAgendaOwner(saved.scope, owner) || input.stepId === saved.step.id || input.ordinal !== saved.nextOrdinal
    || input.inputThroughSequence !== saved.step.cursor || input.consumedInputIds.length !== 0) return false
  const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
  await lockTaskGraphScope(client, { ...saved.scope, parentTaskId: saved.scope.rootTaskId, parentAttemptCount: 1,
    turnLeaseOwner: saved.scope.ownerId, turnLeaseVersion: saved.scope.leaseVersion, parentLeaseOwner: saved.scope.ownerId }, true)
  const current = await readEvidence(client, saved.scope, saved.step.id, saved.nextOrdinal)
  return !!current && current.step.id === saved.step.id && current.step.ordinal === saved.step.ordinal && current.step.cursor === saved.step.cursor
    && current.step.inputIds.length === saved.step.inputIds.length && current.step.inputIds.every((id, index) => id === saved.step.inputIds[index])
    && current.closure.closeId === saved.closure.closeId && current.closure.agendaId === saved.closure.agendaId
    && current.closure.agendaSequence === saved.closure.agendaSequence && current.closure.closedSequence === saved.closure.closedSequence
    && current.closure.receipt === saved.closure.receipt && current.closure.steer?.eventId === saved.closure.steer?.eventId
    && current.closure.steer?.id === saved.closure.steer?.id && current.closure.steer?.itemId === saved.closure.steer?.itemId
    && current.closure.steer?.sequence === saved.closure.steer?.sequence
}

/** Read the consumed-Steer successor only under the current Root lease; this alone grants no execution authority. */
export async function inspectRetiredStartedSuccessor(client: Client, owner: ExecutionOwnerFence, priorId: string, successorId: string) {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !priorId || !successorId || priorId === successorId) return null
  const scope = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }
  const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
  await lockTaskGraphScope(client, { ...scope, parentTaskId: scope.rootTaskId, stepId: successorId, parentAttemptCount: 1,
    turnLeaseOwner: owner.ownerId, turnLeaseVersion: owner.leaseVersion, parentLeaseOwner: owner.ownerId }, true)
  const rows = await client.query<Record<string, unknown>>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "errorCode",
      "inputThroughSequence", "consumedInputIds" FROM "agent_steps"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = ANY($4::text[]) FOR UPDATE`,
  [scope.sessionId, scope.turnId, scope.rootTaskId, [priorId, successorId]])
  const previous = rows.rows.find(row => row.id === priorId), current = rows.rows.find(row => row.id === successorId)
  const prior = previous && parsePreAgendaStep(previous, scope.rootTaskId), successor = current && parsePreAgendaStep(current, scope.rootTaskId)
  if (rows.rows.length !== 2 || !prior || !successor || previous?.status !== "interrupted"
    || previous.errorCode !== "agenda_superseded_by_steer" || current?.status !== "streaming" || successor.ordinal <= prior.ordinal) return null
  const stored = await readStoredAgendaPredecessor(client, scope, prior.id, successor)
  if (!stored?.closure.steer || !successor.inputIds.includes(stored.closure.steer.id)
    || !await noCommittedAgendaModelStart(client, scope, prior.id) || !await noCommittedAgendaModelStart(client, scope, successor.id)
    || await readBoundAgendaSteer(client, scope, successor.cursor) !== "none"
    || !await committedAgendaHasNoActiveWork(client, scope) || await hasUnconsumedPreAgendaWait(client, scope)) return null
  const turn = await client.query<{ clientMessageId: string }>(`SELECT "input"->>'clientMessageId' AS "clientMessageId" FROM "agent_turns"
    WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "rootTaskId" = $4`,
  [scope.turnId, scope.sessionId, scope.userId, scope.rootTaskId])
  const clientMessageId = turn.rows[0]?.clientMessageId, key = cognitiveAgendaReceiptIdempotencyKey(successor.id)
  if (turn.rows.length !== 1 || typeof clientMessageId !== "string" || !clientMessageId.trim() || !key) return null
  if (!await hasExactConsumedStepInputs(client, scope, prior, successor, clientMessageId)) return null
  const started = await readPreAgendaSuccessor(client, scope, prior, successor, stored.closure.closedSequence, undefined, undefined, stored.closure.closeId)
  if (!started) return null
  const effects = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND
    ("causationId" = $5 OR ("type" = 'cognitive.agenda' AND ("correlationId" = $3 OR "payload"->>'stepId' = $3
      OR "payload"->'payload'->>'stepId' = $3 OR "idempotencyKey" = $4))) LIMIT 1`,
  [scope.sessionId, scope.turnId, successor.id, `turn:${scope.turnId}:event:${key}`, started.eventId])
  return effects.rows.length === 0 ? { step: successor, startEventId: started.eventId, closeEventId: stored.closure.closeId } : null
}

import type pg from "pg"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { noCommittedAgendaModelStart, readStoredAgendaPredecessor, type AgendaPredecessor } from "./turn-committed-agenda-supersession.js"
import { exactPreAgendaOwner, hasExactConsumedStepInputs, parsePreAgendaStep, preAgendaProfileKey, readBoundAgendaSteer, readPreAgendaSuccessor,
  type PreAgendaScope, type PreAgendaStep } from "./turn-pre-agenda-resume.js"
import { committedAgendaHasNoActiveWork, readStoredInputBoundStepAgenda, type CommittedAgendaResume } from "./turn-committed-agenda-resume.js"
import { hasUnconsumedPreAgendaWait } from "./turn-pre-agenda-resume.js"
import { cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"

type Client = Pick<pg.PoolClient, "query">
type Scope = PreAgendaScope & Readonly<{ ownerId: string; leaseVersion: number }>
type Evidence = Readonly<{ scope: Scope; step: PreAgendaStep; closure: AgendaPredecessor; nextOrdinal: number }>
type StartedStep = Readonly<{ id: string; ordinal: number; cursor: bigint; inputIds: readonly string[]; startEventId: string; profileKey: string; agenda?: CommittedAgendaResume }>
type ResumeEvidence = Readonly<{ kind: "new"; evidence: Evidence }> | Readonly<{ kind: "existing"; scope: Scope; prior: PreAgendaStep; closure: AgendaPredecessor; successor: StartedStep }>
type ModelEvidence = Readonly<{ scope: Scope; prior: PreAgendaStep; closure: AgendaPredecessor; successor: StartedStep; strictInput: boolean }>
export type RetiredAgendaResume = Readonly<{ stepId: string; closeId: string; nextOrdinal: number; successor?: Readonly<{ stepId: string; ordinal: number; inputThroughSequence: bigint; consumedInputIds: readonly string[]; startEventId: string; priorConsumedInputIds: readonly string[]; previousReceiptJson: string; committedAgenda?: CommittedAgendaResume }> }>
const pending = new WeakMap<RetiredAgendaResume, ResumeEvidence>()
const active = new WeakMap<RetiredAgendaResume, ResumeEvidence>()
const modelStart = new WeakMap<RetiredAgendaResume, ModelEvidence>()
const inFlight = new WeakSet<RetiredAgendaResume>()
export function settleRetiredAgendaProof(proof: RetiredAgendaResume, uncertain: boolean): void {
  inFlight.delete(proof)
  if (uncertain) { active.delete(proof); modelStart.delete(proof) }
}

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
  const starts = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
    AND "type" = 'step.started' AND "causationId" = $3 LIMIT 2`, [scope.sessionId, scope.turnId, stored.closure.closeId])
  if (starts.rows.length !== 0) return null
  return { scope: Object.freeze({ ...scope }), step: Object.freeze({ ...stored.step, inputIds: Object.freeze([...stored.step.inputIds]) }),
    closure: Object.freeze({ ...stored.closure, steer: Object.freeze({ ...stored.closure.steer }) }), nextOrdinal }
}

/** Prepare under the owned Turn transaction; activation must follow confirmed COMMIT. */
export async function prepareRetiredAgendaResume(client: Client, scope: Scope, stepId: string, nextOrdinal: number) {
  const evidence = await readEvidence(client, scope, stepId, nextOrdinal)
  if (!evidence) return null
  const proof = Object.freeze({ stepId, closeId: evidence.closure.closeId, nextOrdinal })
  pending.set(proof, { kind: "new", evidence })
  return { proof, afterCommit: () => { const saved = pending.get(proof); pending.delete(proof); if (saved) active.set(proof, saved) } }
}

/** Recheck after Root rebind, in the same transaction that creates the successor Step. */
export async function admitRetiredAgendaSuccessor(client: Client, proof: RetiredAgendaResume, owner: ExecutionOwnerFence,
  input: { stepId: string; ordinal: number; inputThroughSequence: bigint; consumedInputIds: readonly string[]; modelProfileSnapshot: unknown }): Promise<false | { afterCommit: (startEventId: string) => void; afterRollback: () => void; uncertain: () => void }> {
  const saved = active.get(proof)
  if (!saved || inFlight.has(proof)) return false
  inFlight.add(proof)
  const release = () => inFlight.delete(proof)
  const uncertain = () => { active.delete(proof); modelStart.delete(proof); release() }
  try {
  let valid = false, model: ModelEvidence | undefined
  if (saved.kind === "new") {
    const data = saved.evidence
    if (exactPreAgendaOwner(data.scope, owner) && input.stepId !== data.step.id && input.ordinal === data.nextOrdinal
      && input.inputThroughSequence === data.step.cursor && input.consumedInputIds.length === 0) {
      const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
      await lockTaskGraphScope(client, { ...data.scope, parentTaskId: data.scope.rootTaskId, parentAttemptCount: 1,
        turnLeaseOwner: data.scope.ownerId, turnLeaseVersion: data.scope.leaseVersion, parentLeaseOwner: data.scope.ownerId }, true)
      const current = await readEvidence(client, data.scope, data.step.id, data.nextOrdinal)
      valid = sameEvidence(current, data)
      const profileKey = preAgendaProfileKey(input.modelProfileSnapshot)
      if (valid && profileKey) model = { scope: data.scope, prior: data.step, closure: data.closure, strictInput: false,
        successor: { id: input.stepId, ordinal: input.ordinal, cursor: input.inputThroughSequence, inputIds: Object.freeze([]), startEventId: "", profileKey } }
      else valid = false
    }
  } else {
    const data = saved
    const target = proof.successor
    if (target && exactPreAgendaOwner(data.scope, owner) && input.stepId === target.stepId && input.ordinal === target.ordinal
      && input.inputThroughSequence === target.inputThroughSequence && sameIds(input.consumedInputIds, target.consumedInputIds)) {
      const current = await inspectRetiredStartedSuccessor(client, owner, proof.stepId, target.stepId, true, target.committedAgenda?.eventId)
      valid = !!current && sameStartedEvidence(current, data)
      if (valid) model = { scope: data.scope, prior: data.prior, closure: data.closure, successor: data.successor, strictInput: true }
    }
  }
  if (!valid || !model) { uncertain(); return false }
  return {
    afterCommit: startEventId => { active.delete(proof); release(); modelStart.set(proof, { ...model!, successor: { ...model!.successor, startEventId } }) },
    afterRollback: release,
    uncertain,
  }
  } catch (error: unknown) { throw error }
}

/** Read the consumed-Steer successor only under the current Root lease; this alone grants no execution authority. */
export async function inspectRetiredStartedSuccessor(client: Client, owner: ExecutionOwnerFence, priorId: string, successorId: string,
  lockRoot = true, agendaEventId?: string) {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !priorId || !successorId || priorId === successorId) return null
  const scope = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }
  if (lockRoot) {
    const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
    await lockTaskGraphScope(client, { ...scope, parentTaskId: scope.rootTaskId, stepId: successorId, parentAttemptCount: 1,
      turnLeaseOwner: owner.ownerId, turnLeaseVersion: owner.leaseVersion, parentLeaseOwner: owner.ownerId }, true)
  }
  const owned = await client.query(`SELECT "id" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
    AND "rootTaskId" = $4 AND "status" = 'in_progress' AND "leaseOwnerId" = $5 AND "leaseVersion" = $6 AND "leaseExpiresAt" > clock_timestamp()` ,
  [scope.turnId, scope.sessionId, scope.userId, scope.rootTaskId, owner.ownerId, owner.leaseVersion])
  if (owned.rows.length !== 1) return null
  const rows = await client.query<Record<string, unknown>>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "errorCode",
      "inputThroughSequence", "consumedInputIds" FROM "agent_steps"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = ANY($4::text[])${lockRoot ? " FOR UPDATE" : ""}`,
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
  const started = await readPreAgendaSuccessor(client, scope, prior, successor, stored.closure.closedSequence, agendaEventId,
    undefined, stored.closure.closeId)
  if (!started) return null
  if (!await hasExactEventOutbox(client, scope, started.eventId)) return null
  const agenda = agendaEventId ? await readStoredInputBoundStepAgenda(client, scope, successor) : null
  if (agendaEventId && (!agenda || agenda.eventId !== agendaEventId || agenda.startEventId !== started.eventId
    || agenda.sequence <= started.sequence || !await hasExactEventOutbox(client, scope, agendaEventId))) return null
  const effects = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
    AND ($6::text IS NULL OR "id" <> $6) AND
    ("causationId" = $5 OR ("type" = 'cognitive.agenda' AND ("correlationId" = $3 OR "payload"->>'stepId' = $3
      OR "payload"->'payload'->>'stepId' = $3 OR "idempotencyKey" = $4))) LIMIT 1`,
  [scope.sessionId, scope.turnId, successor.id, `turn:${scope.turnId}:event:${key}`, started.eventId, agendaEventId ?? null])
  return effects.rows.length === 0 ? { prior, step: successor, closure: stored.closure, startEventId: started.eventId, closeEventId: stored.closure.closeId,
    profileKey: started.profileKey, ...(agenda ? { agenda } : {}) } : null
}

export async function prepareRetiredStartedSuccessorResume(client: Client, owner: ExecutionOwnerFence, priorId: string, successorId: string,
  nextOrdinal: number, agendaEventId?: string) {
  if (owner.kind !== "turn") return null
  const current = await inspectRetiredStartedSuccessor(client, owner, priorId, successorId, false, agendaEventId)
  if (!current || current.step.ordinal + 1 !== nextOrdinal) return null
  const scope = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion }
  const successor = Object.freeze({ stepId: current.step.id, ordinal: current.step.ordinal, inputThroughSequence: current.step.cursor,
    consumedInputIds: Object.freeze([...current.step.inputIds]), startEventId: current.startEventId,
    priorConsumedInputIds: Object.freeze([...current.prior.inputIds]), previousReceiptJson: current.closure.receipt,
    ...(current.agenda ? { committedAgenda: Object.freeze({ ...current.agenda }) } : {}) })
  const proof = Object.freeze({ stepId: priorId, closeId: current.closeEventId, nextOrdinal, successor })
  const evidence: ResumeEvidence = { kind: "existing", scope: Object.freeze(scope), prior: current.prior, closure: current.closure,
      successor: { id: successor.stepId, ordinal: successor.ordinal, cursor: successor.inputThroughSequence, inputIds: successor.consumedInputIds,
        startEventId: successor.startEventId, profileKey: current.profileKey, ...(current.agenda ? { agenda: Object.freeze({ ...current.agenda }) } : {}) } }
  pending.set(proof, evidence)
  return { proof, afterCommit: () => { const saved = pending.get(proof); pending.delete(proof); if (saved) active.set(proof, saved) } }
}

export async function admitRetiredAgendaModelStart(client: Client, proof: RetiredAgendaResume, event: import("./turn-engine-types.js").TurnEngineEventInput) {
  const data = modelStart.get(proof)
  if (!data || inFlight.has(proof)) throw new Error("retired_agenda_model_start_unavailable")
  inFlight.add(proof)
  const release = () => inFlight.delete(proof), uncertain = () => { modelStart.delete(proof); release() }
  try {
  const body = record(event.payload), profile = parseProfile(data.successor.profileKey)
  if (!exactPreAgendaOwner(data.scope, event.owner) || event.type !== "model.started" || event.itemId !== null || event.actor !== undefined
    || event.correlationId !== data.successor.id || !event.causationId
    || event.idempotencyKey !== `turn:${data.scope.turnId}:event:model-started:${data.successor.id}`
    || Object.keys(body).sort().join(",") !== "model,provider,taskId" || body.taskId !== data.scope.rootTaskId
    || body.provider !== profile.provider || body.model !== profile.model) { uncertain(); throw new Error("retired_agenda_model_start_invalid") }
  const started = await inspectRetiredStartedSuccessor(client, event.owner, proof.stepId, data.successor.id, true, event.causationId)
  if (!started || !sameStartedModelInput(started, data)) { uncertain(); throw new Error("retired_agenda_model_start_invalid") }
  return { afterCommit: () => { modelStart.delete(proof); release() }, afterRollback: release, uncertain }
  } catch (error: unknown) { throw error }
}

function sameIds(left: readonly string[], right: readonly string[]): boolean { return left.length === right.length && left.every((id, index) => id === right[index]) }
function sameAgenda(left: CommittedAgendaResume | undefined, right: CommittedAgendaResume | undefined): boolean {
  return !left && !right || !!left && !!right && left.eventId === right.eventId && left.startEventId === right.startEventId
    && left.sequence === right.sequence && left.receiptJson === right.receiptJson
}
function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {} }
function parseProfile(value: string): Record<string, unknown> { try { return record(JSON.parse(value) as unknown) } catch { return {} } }
function sameEvidence(current: Evidence | null, saved: Evidence): boolean {
  return !!current && current.step.id === saved.step.id && current.step.ordinal === saved.step.ordinal && current.step.cursor === saved.step.cursor
    && sameIds(current.step.inputIds, saved.step.inputIds) && current.closure.closeId === saved.closure.closeId
    && current.closure.agendaId === saved.closure.agendaId && current.closure.closedSequence === saved.closure.closedSequence
    && current.closure.agendaSequence === saved.closure.agendaSequence && current.closure.receipt === saved.closure.receipt
    && current.closure.steer?.id === saved.closure.steer?.id && current.closure.steer?.eventId === saved.closure.steer?.eventId
    && current.closure.steer?.itemId === saved.closure.steer?.itemId && current.closure.steer?.sequence === saved.closure.steer?.sequence
}
function sameStartedEvidence(current: Awaited<ReturnType<typeof inspectRetiredStartedSuccessor>>, saved: Extract<ResumeEvidence, {kind:"existing"}>): boolean {
  return !!current && current.startEventId === saved.successor.startEventId && current.closeEventId === saved.closure.closeId
    && current.step.id === saved.successor.id && current.step.ordinal === saved.successor.ordinal && current.step.cursor === saved.successor.cursor
    && current.profileKey === saved.successor.profileKey && sameAgenda(current.agenda, saved.successor.agenda) && sameIds(current.step.inputIds, saved.successor.inputIds) && sameEvidence({ scope: saved.scope, step: current.prior, closure: current.closure, nextOrdinal: current.step.ordinal },
      { scope: saved.scope, step: saved.prior, closure: saved.closure, nextOrdinal: current.step.ordinal })
}
function sameStartedModelInput(current: NonNullable<Awaited<ReturnType<typeof inspectRetiredStartedSuccessor>>>, saved: ModelEvidence): boolean {
  return current.startEventId === saved.successor.startEventId && current.closeEventId === saved.closure.closeId
    && current.step.id === saved.successor.id && current.step.ordinal === saved.successor.ordinal && current.profileKey === saved.successor.profileKey
    && (!saved.strictInput || current.step.cursor === saved.successor.cursor && sameIds(current.step.inputIds, saved.successor.inputIds)
      && (!saved.successor.agenda || sameAgenda(current.agenda, saved.successor.agenda)))
    && sameEvidence({ scope: saved.scope, step: current.prior, closure: current.closure, nextOrdinal: current.step.ordinal },
      { scope: saved.scope, step: saved.prior, closure: saved.closure, nextOrdinal: current.step.ordinal })
}

async function hasExactEventOutbox(client: Client, scope: PreAgendaScope, id: string): Promise<boolean> {
  const rows = await client.query(`SELECT event."id" FROM "agent_events" AS event JOIN "agent_outbox" AS outbox
    ON outbox."id" = 'agent-outbox-' || event."id" AND outbox."topic" = 'agent.events' AND outbox."aggregateId" = event."sessionId"
      AND outbox."idempotencyKey" = 'agent-event:' || event."id"
      AND outbox."payload" = jsonb_build_object('eventId', event."id", 'sessionId', event."sessionId", 'turnId', event."turnId",
        'taskId', event."taskId", 'itemId', event."itemId", 'sequence', event."sequence"::text, 'type', event."type", 'actor', event."actor",
        'correlationId', event."correlationId", 'causationId', event."causationId", 'idempotencyKey', event."idempotencyKey", 'payload', event."payload")
    WHERE event."id" = $1 AND event."sessionId" = $2 AND event."turnId" = $3`, [id, scope.sessionId, scope.turnId])
  return rows.rows.length === 1
}

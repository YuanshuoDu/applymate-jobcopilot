import { randomUUID } from "node:crypto"
import type pg from "pg"
import type { ExecutionOwnerFence, TurnExecutionOwnerFence } from "../execution-owner.js"
import { lockTaskGraphScope } from "../subagents/task-graph-pg-state.js"
import { committedAgendaHasNoActiveWork, readStoredInputBoundStepAgenda } from "./turn-committed-agenda-resume.js"
import { committedAgendaRetirement, readStoredAgendaPredecessor, retireCommittedAgendaStep,
  type AgendaStepRetirement, type AgendaSupersession } from "./turn-committed-agenda-supersession.js"
import { appendTurnEngineEventBatch } from "./turn-engine-event-batch.js"
import { turnEngineTenantTransaction, TurnEngineCommitUnconfirmedError, type TurnEnginePool } from "./turn-engine-owner-sql.js"
import { TurnStateRefreshRetryError } from "./turn-execution-question.js"
import { hasExactConsumedStepInputs, parsePreAgendaStep, readBoundAgendaSteer, readPreAgendaSuccessor, SUPERSEDED_AGENDA_STEP_REASON,
  type PreAgendaStep } from "./turn-pre-agenda-resume.js"
import { TurnEngineError, type TurnEngineEventInput } from "./turn-engine-types.js"
import { prepareOrphanModelStartWitness } from "./turn-orphan-model-start-binding.js"
import { assertOrphanModelStartAuthority, beginOrphanModelStartAuthority, confirmOrphanModelStartCommitted, registerOrphanModelStartAuthority,
  revokeOrphanModelStartAuthority, type OrphanModelStartAuthority } from "./turn-orphan-model-start-authority.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type AppendEvent = (input: TurnEngineEventInput) => Promise<{ id: string }>
export type AgendaSuccessorBinding = Readonly<{ stepId: string; startEventId: string; retirement: AgendaStepRetirement }>

function conflict(): never { throw new TurnEngineError("persistence_conflict", "Superseded agenda successor no longer matches") }

export async function lockRootAgendaAdmission(client: Client, owner: ExecutionOwnerFence, stepId?: string): Promise<TurnExecutionOwnerFence> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId) return conflict()
  await lockTaskGraphScope(client, { ...owner, parentTaskId: owner.taskId, parentAttemptCount: 1, stepId,
    turnLeaseOwner: owner.ownerId, turnLeaseVersion: owner.leaseVersion, parentLeaseOwner: owner.ownerId }, true)
  return owner
}

export async function readRootAgendaTail(client: Client, owner: TurnExecutionOwnerFence): Promise<readonly Row[]> {
  return (await client.query<Row>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "errorCode", "inputThroughSequence", "consumedInputIds"
    FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND ("taskId" IS NULL OR "taskId" = $3)
    ORDER BY "ordinal" DESC, "attempt" DESC LIMIT 2`, [owner.sessionId, owner.turnId, owner.rootTaskId])).rows
}

async function exactRetirement(client: Client, owner: TurnExecutionOwnerFence, receipt: AgendaStepRetirement, step?: PreAgendaStep) {
  const retired = await readStoredAgendaPredecessor(client, owner, receipt.stepId, step)
  if (!retired?.closure.steer || retired.closure.closeId !== receipt.eventId || retired.closure.agendaId !== receipt.agendaEventId) return conflict()
  return { ...retired, steer: retired.closure.steer }
}

/** Before ordinary allocation, fence the prior retirement and the still-live input in the same transaction. */
export async function lockNextAgendaSuccessor(client: Client, owner: ExecutionOwnerFence, receipt: AgendaStepRetirement, cursor: bigint): Promise<void> {
  const root = await lockRootAgendaAdmission(client, owner), [last, older] = await readRootAgendaTail(client, root)
  if (last?.id !== receipt.stepId || last.errorCode !== SUPERSEDED_AGENDA_STEP_REASON || older?.ordinal === last.ordinal || older?.status === "streaming"
    || !await committedAgendaHasNoActiveWork(client, root)) return conflict()
  const retired = await exactRetirement(client, root, receipt)
  if (retired.step.cursor !== cursor) return conflict()
}

/** Eliminate the row-without-start-event crash window only for this naturally allocated successor. */
export async function appendAgendaSuccessorStart(input: {
  owner: ExecutionOwnerFence; stepId: string; ordinal: number; retirement: AgendaStepRetirement; append: AppendEvent
}): Promise<AgendaSuccessorBinding> {
  const { owner, stepId, ordinal, retirement } = input, id = randomUUID()
  const stored = await input.append({ owner, id, type: "step.started", itemId: null, correlationId: stepId, causationId: retirement.eventId,
    idempotencyKey: `turn:${owner.turnId}:event:step-started:${stepId}`, payload: { stepId, ordinal, taskId: owner.taskId } })
  if (stored.id !== id) return conflict()
  return { stepId, startEventId: id, retirement }
}

/** A successor can itself be superseded, including when its first process stopped before the agenda. */
export async function admitAgendaSuccessorModelStart(client: Client, binding: AgendaSuccessorBinding, event: TurnEngineEventInput):
  Promise<AgendaSupersession | null> {
  const { stepId, retirement } = binding
  if (event.type !== "model.started" || event.actor !== undefined || event.itemId !== null || event.correlationId !== stepId
    || event.idempotencyKey !== `turn:${event.owner.turnId}:event:model-started:${stepId}`) return conflict()
  const owner = await lockRootAgendaAdmission(client, event.owner, stepId), [last, older] = await readRootAgendaTail(client, owner)
  const step = last && parsePreAgendaStep(last, owner.taskId)
  if (!step || step.id !== stepId || last?.status !== "streaming" || older?.id !== retirement.stepId
    || !await committedAgendaHasNoActiveWork(client, owner)) return conflict()
  const retired = await exactRetirement(client, owner, retirement, step)
  if (retired.step.ordinal >= step.ordinal || !step.inputIds.includes(retired.steer.id)) return conflict()
  const agenda = await readStoredInputBoundStepAgenda(client, owner, step)
  const start = agenda && await readPreAgendaSuccessor(client, owner, retired.step, step,
    retired.closure.closedSequence, agenda.eventId, undefined, retirement.eventId)
  if (!agenda || !start || start.eventId !== binding.startEventId || start.eventId !== agenda.startEventId
    || start.sequence >= agenda.sequence || event.causationId !== agenda.eventId
    || !await hasExactConsumedStepInputs(client, owner, retired.step, step)) return conflict()
  const steer = await readBoundAgendaSteer(client, owner, step.cursor)
  if (steer === "conflict") return conflict()
  return steer === "none" ? null : { step, agenda, steer }
}

/** Serialize model admission and exact supersession through the same tenant transaction. */
export async function appendAfterAgendaAdmission(pool: TurnEnginePool, input: TurnEngineEventInput,
  admit: (client: Client) => Promise<AgendaSupersession | null>, recordOrdinaryStart = false,
  authority?: OrphanModelStartAuthority): Promise<{ id: string }> {
  if (authority !== undefined) assertOrphanModelStartAuthority(pool, authority)
  let closingAgenda = false
  const result = await turnEngineTenantTransaction(pool, input.owner.userId, async client => {
    let startScope: object | undefined
    const append = async (event: TurnEngineEventInput) => (await appendTurnEngineEventBatch(pool, [event], client,
      authority && event.type === "model.started" ? { requireNewModelStart: true } : undefined))[0]!
    const supersede = await admit(client)
    closingAgenda = supersede !== null
    if (supersede) return { retired: await retireCommittedAgendaStep(client, { ...supersede, owner: input.owner, append }) }
    const recordStart = recordOrdinaryStart ? await prepareOrphanModelStartWitness(client, input) : undefined
    if (authority && !recordStart) throw new Error("orphan_model_start_authority_unavailable")
    if (authority) startScope = await beginOrphanModelStartAuthority(pool, authority, client, input)
    try {
      const admitted = await append(input)
      if (recordStart) await recordStart(admitted.id)
      const pending = startScope ? await registerOrphanModelStartAuthority(startScope, client, input, admitted) : undefined
      return { admitted, pending }
    } finally { if (startScope) revokeOrphanModelStartAuthority(startScope) }
  }, authority ? { requireCommitAcknowledgement: true } : undefined).catch((error: unknown) => {
    throw closingAgenda && !(error instanceof TurnEngineCommitUnconfirmedError) ? new TurnStateRefreshRetryError() : error
  })
  if (result.retired) throw committedAgendaRetirement(result.retired)
  if (result.pending) confirmOrphanModelStartCommitted(result.pending, result.admitted)
  return result.admitted
}

import type pg from "pg"
import { canonicalJson } from "@jobcopilot/shared"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { lockTurnEngineOpenSession, lockTurnEngineOwnedTurn, type TurnEnginePool, type TurnEngineQueryClient,
  type TurnEngineRow } from "./turn-engine-owner-sql.js"
import { committedAgendaHasNoActiveWork, type PreAgendaStepResume } from "./turn-committed-agenda-resume.js"
import type { AgendaStepRetirement, AgendaSupersession } from "./turn-committed-agenda-supersession.js"
import { SUPERSEDED_AGENDA_STEP_REASON } from "./turn-pre-agenda-resume.js"

type QueryClient = Pick<pg.PoolClient, "query">

/** Read a lost retirement acknowledgement only after the original client has been discarded. */
export async function readCommittedAgendaRetirementAfterLostAck(
  pool: TurnEnginePool,
  owner: ExecutionOwnerFence,
  proof: PreAgendaStepResume,
  candidate: AgendaSupersession,
  retirement: AgendaStepRetirement,
): Promise<AgendaStepRetirement | undefined> {
  if (!matchesRetirementProof(owner, proof, candidate, retirement)) return undefined
  const client = await pool.connect()
  let transactionOpen = false, discard: Error | undefined
  let confirmed: AgendaStepRetirement | undefined
  try {
    transactionOpen = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw new Error("agenda_retirement_readback_begin_unconfirmed")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", owner.userId])
    if (!await lockTurnEngineOpenSession(client, owner)) return undefined
    await assertSessionWorkAdmission(client, owner)
    if (!await lockTurnEngineOwnedTurn(client, owner)) return undefined
    if (!await lockRetirementRoot(client, owner)) return undefined
    const step = await lockRetiredStep(client, owner, proof)
    if (!step || !await liveRetirementLeases(client, owner)) return undefined

    const scope = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }
    const { readStoredAgendaPredecessor, noCommittedAgendaModelStart } = await import("./turn-committed-agenda-supersession.js")
    const stored = await readStoredAgendaPredecessor(client, scope, proof.stepId)
    if (!stored || !sameStep(stored.step, candidate.step)
      || stored.closure.agendaId !== candidate.agenda.eventId || stored.closure.agendaSequence !== candidate.agenda.sequence
      || stored.closure.receipt !== candidate.agenda.receiptJson || stored.closure.closeId !== retirement.eventId
      || !sameSteer(stored.closure.steer, candidate.steer)
      || !await noCommittedAgendaModelStart(client, scope, proof.stepId)
      || !await committedAgendaHasNoActiveWork(client, scope)) return undefined
    confirmed = retirement
  } catch (error: unknown) {
    discard = error instanceof Error ? error : new Error("agenda_retirement_readback_failed")
  } finally {
    if (transactionOpen) {
      try {
        const rollback = await client.query("ROLLBACK")
        if (rollback.command !== "ROLLBACK") {
          discard = new Error("agenda_retirement_readback_rollback_unconfirmed")
          confirmed = undefined
        }
      } catch {
        discard = new Error("agenda_retirement_readback_rollback_unconfirmed")
        confirmed = undefined
      }
    }
    client.release(discard)
  }
  return confirmed
}

async function lockRetirementRoot(client: QueryClient, owner: ExecutionOwnerFence): Promise<boolean> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId) return false
  const result = await client.query<TurnEngineRow>(`SELECT root."id" FROM "sub_agent_tasks" AS root
    JOIN "agent_sessions" AS session ON session."id" = root."sessionId" AND session."userId" = $1
    WHERE root."id" = $4 AND root."sessionId" = $2 AND root."turnId" = $3 AND root."rootTaskId" = $4
      AND root."status" = 'running' AND root."leaseOwner" = $5 AND root."attemptCount" = 1
      AND root."interruptRequestedAt" IS NULL FOR UPDATE OF root`,
  [owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, owner.ownerId])
  return result.rows.length === 1 && result.rows[0]?.id === owner.rootTaskId
}

async function lockRetiredStep(client: QueryClient, owner: ExecutionOwnerFence, proof: PreAgendaStepResume): Promise<boolean> {
  const result = await client.query<TurnEngineRow>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "errorCode",
      "inputThroughSequence", "consumedInputIds", "finishReason", "completedAt", "inputTokens", "outputTokens",
      "estimatedCostUsd", "providerResponseId", "providerConversationId"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 FOR UPDATE`,
  [proof.stepId, owner.sessionId, owner.turnId, owner.rootTaskId])
  const row = result.rows[0]
  return result.rows.length === 1 && row?.id === proof.stepId && row.taskId === owner.rootTaskId
    && Number(row.ordinal) === proof.ordinal && Number(row.attempt) === proof.attempt && row.status === "interrupted"
    && row.errorCode === SUPERSEDED_AGENDA_STEP_REASON && String(row.inputThroughSequence) === proof.inputThroughSequence.toString()
    && sameIds(row.consumedInputIds, proof.consumedInputIds) && row.finishReason === null
    && row.completedAt instanceof Date && Number(row.inputTokens) === 0 && Number(row.outputTokens) === 0
    && Number(row.estimatedCostUsd) === 0 && row.providerResponseId === null && row.providerConversationId === null
}

async function liveRetirementLeases(client: QueryClient, owner: ExecutionOwnerFence): Promise<boolean> {
  if (owner.kind !== "turn") return false
  const result = await client.query<TurnEngineRow>(`WITH wall_clock AS MATERIALIZED (SELECT clock_timestamp() AS "at")
    SELECT turn."leaseExpiresAt" > wall_clock."at" AS "turnLeaseValid",
      root."leaseExpiresAt" > wall_clock."at" AS "rootLeaseValid"
    FROM wall_clock JOIN "agent_turns" AS turn ON turn."id" = $1 AND turn."sessionId" = $2
      AND turn."userId" = $3 AND turn."rootTaskId" = $4
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id" AND root."rootTaskId" = root."id"
    WHERE turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6 AND turn."status" = 'in_progress'
      AND root."leaseOwner" = $5 AND root."attemptCount" = 1 AND root."status" = 'running'
      AND root."interruptRequestedAt" IS NULL`,
  [owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion])
  return result.rows.length === 1 && result.rows[0]?.turnLeaseValid === true && result.rows[0]?.rootLeaseValid === true
}

function matchesRetirementProof(owner: ExecutionOwnerFence, proof: PreAgendaStepResume, candidate: AgendaSupersession,
  retirement: AgendaStepRetirement): boolean {
  return owner.kind === "turn" && owner.taskId === owner.rootTaskId && proof.stepId === candidate.step.id
    && proof.ordinal === candidate.step.ordinal && proof.inputThroughSequence === candidate.step.cursor
    && sameIds(proof.consumedInputIds, candidate.step.inputIds)
    && sameCommittedAgenda(proof.committedAgenda, candidate.agenda)
    && candidate.steer.sequence > candidate.step.cursor && retirement.stepId === proof.stepId
    && retirement.agendaEventId === proof.committedAgenda.eventId
}

function sameCommittedAgenda(left: PreAgendaStepResume["committedAgenda"], right: AgendaSupersession["agenda"]): boolean {
  const leftHasPrevious = Object.hasOwn(left, "previousGoalRevision"), rightHasPrevious = Object.hasOwn(right, "previousGoalRevision")
  const expectedKeys = ["eventId", "receiptJson", "sequence", "startEventId", ...(leftHasPrevious ? ["previousGoalRevision"] : [])].sort()
  return leftHasPrevious === rightHasPrevious && sameIds(Object.keys(left).sort(), expectedKeys)
    && sameIds(Object.keys(right).sort(), expectedKeys) && left.eventId === right.eventId
    && left.startEventId === right.startEventId && left.sequence === right.sequence && left.receiptJson === right.receiptJson
    && left.previousGoalRevision === right.previousGoalRevision
}

function sameStep(left: AgendaSupersession["step"], right: AgendaSupersession["step"]): boolean {
  return left.id === right.id && left.ordinal === right.ordinal && left.cursor === right.cursor && sameIds(left.inputIds, right.inputIds)
}

function sameSteer(left: AgendaSupersession["steer"] | undefined, right: AgendaSupersession["steer"]): boolean {
  return !!left && left.id === right.id && left.eventId === right.eventId && left.itemId === right.itemId
    && left.sequence === right.sequence
}

function sameIds(value: unknown, expected: readonly string[]): boolean {
  try { return Array.isArray(value) && canonicalJson(value) === canonicalJson(expected) } catch { return false }
}

import type pg from "pg"
import { canonicalJson } from "@jobcopilot/shared"

import {
  COGNITIVE_AGENDA_EVENT_TYPE, COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION, cognitiveAgendaReceiptIdempotencyKey,
  parseCognitiveAgendaReceipt, type CognitiveAgendaReceipt,
} from "./turns/cognitive-agenda-receipt.js"
import type { TurnLease } from "./turns/lease.js"
import type { ExecutionOwnerFence } from "./execution-owner.js"
import { lockTaskGraphScope } from "./subagents/task-graph-pg-state.js"
import { hasExactConsumedSteer, hasUnconsumedPreAgendaWait, ownedPreAgendaRootEvent, parsePreAgendaStep, preAgendaProfileKey, preAgendaSequence,
  readPreAgendaSuccessor,
  type PreAgendaScope, type PreAgendaStep } from "./turns/turn-pre-agenda-resume.js"

type Row = Record<string, unknown>
type Scope = PreAgendaScope & Readonly<Pick<TurnLease, "ownerId" | "leaseVersion">>
type QueryClient = Pick<pg.PoolClient, "query">

export type PreAgendaStepResume = Readonly<{
  stepId: string
  ordinal: number
  attempt: 1
  inputThroughSequence: bigint
  consumedInputIds: readonly string[]
  priorConsumedInputIds: readonly string[]
  startEventId: string
}>

const proofs = new WeakMap<PreAgendaStepResume, Readonly<{
  scope: Scope
  previous: PreAgendaStep
  latest: PreAgendaStep
  closure: NonNullable<ReturnType<typeof closedStepEvidence>>
  start: NonNullable<Awaited<ReturnType<typeof readPreAgendaSuccessor>>>
}>>()

function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}
}
function eventPayload(value: unknown): Row { const payload = object(value); return object(payload.payload ?? payload) }

export function readCanonicalAgendaReceipt(events: readonly Row[], lease: TurnLease, rootTaskId: unknown): CognitiveAgendaReceipt | undefined {
  const rows = events.filter(event => event.type === COGNITIVE_AGENDA_EVENT_TYPE)
  if (rows.length === 0) return undefined
  if (typeof rootTaskId !== "string" || !rootTaskId) throw new Error("cognitive_agenda_scope_invalid")
  let previousSequence: bigint | null = null
  let latest: CognitiveAgendaReceipt | undefined
  for (const event of rows) {
    if (event.userId !== lease.userId || event.sessionId !== lease.sessionId || event.turnId !== lease.turnId || (event.taskId !== null && event.taskId !== rootTaskId)) throw new Error("cognitive_agenda_scope_invalid")
    let sequence: bigint
    try { sequence = BigInt(String(event.sequence)) } catch { throw new Error("cognitive_agenda_sequence_invalid") }
    if (previousSequence !== null && sequence <= previousSequence) throw new Error("cognitive_agenda_sequence_invalid")
    previousSequence = sequence
    const payload = eventPayload(event.payload)
    const stepId = typeof payload.stepId === "string" ? payload.stepId : ""
    const parsed = parseCognitiveAgendaReceipt(payload, { sessionId: lease.sessionId, turnId: lease.turnId, taskId: rootTaskId, stepId })
    if (!parsed) throw new Error("cognitive_agenda_receipt_invalid")
    latest = parsed
  }
  return latest
}

function matchesFence(receipt: CognitiveAgendaReceipt, step: Row | undefined): boolean {
  const fence = receipt.resumeFence!
  return !!step && step.id === receipt.stepId && String(step.inputThroughSequence ?? "") === fence.inputThroughSequence
    && Array.isArray(step.consumedInputIds) && JSON.stringify(step.consumedInputIds) === JSON.stringify(fence.consumedInputIds)
}

function closedStepEvidence(events: readonly Row[], scope: PreAgendaScope, step: PreAgendaStep) {
  const forStep = (type: string, key: string) => events.filter(event => event.type === type
    && (event.correlationId === step.id || eventPayload(event.payload).stepId === step.id
      || event.idempotencyKey === "turn:" + scope.turnId + ":event:" + key))
  const agendaKey = cognitiveAgendaReceiptIdempotencyKey(step.id)
  if (!agendaKey) return null
  const closeKey = "step-completed:" + step.id
  const agendas = forStep(COGNITIVE_AGENDA_EVENT_TYPE, agendaKey)
  const closes = forStep("step.completed", closeKey)
  const agenda = agendas[0], close = closes[0]
  if (!agenda || agendas.length !== 1 || !close || closes.length !== 1
    || agenda.userId !== scope.userId || close.userId !== scope.userId
    || !ownedPreAgendaRootEvent(agenda, scope, step.id, agendaKey) || !ownedPreAgendaRootEvent(close, scope, step.id, closeKey)) return null
  const payload = object(close.payload), keys = Object.keys(payload).sort().join(",")
  if (payload.stepId !== step.id || payload.taskId !== scope.rootTaskId || payload.status !== "completed"
    || (keys !== "status,stepId,taskId" && !(keys === "status,stepId,taskId,toolCallCount"
      && Number.isSafeInteger(payload.toolCallCount) && Number(payload.toolCallCount) >= 0))) return null
  const agendaSequence = preAgendaSequence(agenda.sequence), closedSequence = preAgendaSequence(close.sequence)
  if (agendaSequence === null || closedSequence === null || closedSequence <= agendaSequence) return null
  return { agendaId: agenda.id, closeId: close.id, agendaSequence, closedSequence, receipt: canonicalJson(eventPayload(agenda.payload)) }
}

export async function validateCanonicalAgendaResumeFence(input: Readonly<{
  client: QueryClient
  receipt: CognitiveAgendaReceipt | undefined
  steps: readonly Row[]
  events: readonly Row[]
  ordinaryObjective: Scope | undefined
}>): Promise<"current" | PreAgendaStepResume> {
  const { receipt, steps, events, ordinaryObjective: scope } = input
  if (!receipt?.resumeFence || matchesFence(receipt, steps.at(-1))) return "current"

  // Child Steps share the Turn's physical ordinal sequence. Only the scoped Root rows establish adjacency.
  const previous = steps.at(-2), latest = steps.at(-1)
  if (scope && previous?.status === "completed" && previous.errorCode === null && latest?.status === "streaming"
    && receipt.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION && matchesFence(receipt, previous)) {
    const priorStep = parsePreAgendaStep(previous, scope.rootTaskId), successor = parsePreAgendaStep(latest, scope.rootTaskId)
    if (priorStep && successor && successor.id !== priorStep.id && successor.ordinal > priorStep.ordinal
      && successor.inputIds.length > 0 && successor.cursor > priorStep.cursor
      && steps.filter(step => step.ordinal === priorStep.ordinal || step.ordinal === successor.ordinal).length === 2) {
      const closure = closedStepEvidence(events, scope, priorStep)
      const start = closure && closure.receipt === canonicalJson(receipt)
        ? await readPreAgendaSuccessor(input.client, scope, priorStep, successor, closure.closedSequence) : null
      if (closure && start && await hasExactConsumedSteer(input.client, scope, priorStep, successor)) {
        const proof = Object.freeze({ stepId: successor.id, ordinal: successor.ordinal, attempt: 1 as const, startEventId: start.eventId,
          inputThroughSequence: successor.cursor, consumedInputIds: Object.freeze([...successor.inputIds]),
          priorConsumedInputIds: Object.freeze([...priorStep.inputIds]) })
        proofs.set(proof, { scope: { ...scope }, previous: { ...priorStep, inputIds: proof.priorConsumedInputIds },
          latest: { ...successor, inputIds: proof.consumedInputIds }, closure, start })
        return proof
      }
    }
  }
  throw new Error("cognitive_agenda_resume_fence_invalid")
}


async function recheckPredecessor(client: QueryClient, data: NonNullable<ReturnType<typeof proofs.get>>): Promise<boolean> {
  const { scope, previous, closure } = data
  const coordinates = [scope.sessionId, scope.turnId, scope.rootTaskId, previous.id]
  const step = await client.query<Row>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "errorCode", "inputThroughSequence", "consumedInputIds"
    FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = $4`, coordinates)
  const row = step.rows[0], found = row && parsePreAgendaStep(row, scope.rootTaskId)
  if (step.rows.length !== 1 || !found || row.status !== "completed" || row.errorCode !== null
    || found.ordinal !== previous.ordinal || found.cursor !== previous.cursor || canonicalJson(found.inputIds) !== canonicalJson(previous.inputIds)) return false
  const events = await client.query<Row>(`SELECT event."id", event."actor", event."sessionId", event."turnId", event."taskId", event."itemId",
    event."sequence", event."type", event."correlationId", event."idempotencyKey", event."payload", session."userId" FROM "agent_events" AS event
    JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $5
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND (event."taskId" IS NULL OR event."taskId" = $3)
      AND event."type" IN ('cognitive.agenda', 'step.completed') AND (event."correlationId" = $4
        OR COALESCE(event."payload"->'payload', event."payload")->>'stepId' = $4 OR event."idempotencyKey" = ANY($6::text[]))
    ORDER BY event."sequence" LIMIT 3`, [...coordinates, scope.userId, [
      "turn:" + scope.turnId + ":event:" + cognitiveAgendaReceiptIdempotencyKey(previous.id),
      "turn:" + scope.turnId + ":event:step-completed:" + previous.id,
    ]])
  const exact = closedStepEvidence(events.rows, scope, previous)
  return exact !== null && exact.agendaId === closure.agendaId && exact.closeId === closure.closeId
    && exact.agendaSequence === closure.agendaSequence && exact.closedSequence === closure.closedSequence && exact.receipt === closure.receipt
}

/** Checks a one-use proof inside the existing Step store's tenant transaction. */
export async function admitPreAgendaStep(
  client: QueryClient, proof: PreAgendaStepResume, owner: ExecutionOwnerFence, modelProfileSnapshot: unknown,
): Promise<boolean> {
  const data = proofs.get(proof)
  if (!data || owner.kind !== "turn") return false
  const { scope, previous, latest, closure, start } = data
  if (owner.userId !== scope.userId || owner.sessionId !== scope.sessionId || owner.turnId !== scope.turnId
    || owner.taskId !== scope.rootTaskId || owner.rootTaskId !== scope.rootTaskId
    || owner.ownerId !== scope.ownerId || owner.leaseVersion !== scope.leaseVersion
    || preAgendaProfileKey(modelProfileSnapshot) !== start.profileKey) return false
  proofs.delete(proof)
  await lockTaskGraphScope(client, { ...scope, parentTaskId: scope.rootTaskId, stepId: latest.id, parentAttemptCount: 1,
    turnLeaseOwner: scope.ownerId, turnLeaseVersion: scope.leaseVersion, parentLeaseOwner: scope.ownerId }, true)
  if (!await recheckPredecessor(client, data) || await hasUnconsumedPreAgendaWait(client, scope)) return false
  const current = await readPreAgendaSuccessor(client, scope, previous, latest, closure.closedSequence)
  return current?.eventId === start.eventId && current.sequence === start.sequence && current.profileKey === start.profileKey
    && await hasExactConsumedSteer(client, scope, previous, latest)
}

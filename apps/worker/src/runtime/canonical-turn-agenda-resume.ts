import type pg from "pg"
import { canonicalJson } from "@jobcopilot/shared"

import {
  COGNITIVE_AGENDA_EVENT_TYPE, COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION,
  parseCognitiveAgendaReceipt, type CognitiveAgendaReceipt,
} from "./turns/cognitive-agenda-receipt.js"
import type { TurnLease } from "./turns/lease.js"
import type { ExecutionOwnerFence } from "./execution-owner.js"
import { lockTaskGraphScope } from "./subagents/task-graph-pg-state.js"
import { hasExactConsumedStepInputs, hasUnconsumedPreAgendaWait, parsePreAgendaStep, preAgendaProfileKey, readBoundAgendaSteer,
  readPreAgendaSuccessor, type BoundAgendaSteer, type PreAgendaScope, type PreAgendaStep } from "./turns/turn-pre-agenda-resume.js"
import { committedAgendaHasNoActiveWork, committedModelStart, readCommittedAgenda, readInputBoundStepAgenda, recheckCommittedAgenda,
  type CommittedAgendaResume } from "./turns/turn-committed-agenda-resume.js"
import { readAgendaPredecessor, readStoredAgendaPredecessor, supersededAgendaStep,
  type AgendaPredecessor, type AgendaStepRetirement, type AgendaSupersession } from "./turns/turn-committed-agenda-supersession.js"
import { TurnEngineError, type TurnEngineEventInput } from "./turns/turn-engine-types.js"

type Row = Record<string, unknown>
type Scope = PreAgendaScope & Readonly<Pick<TurnLease, "ownerId" | "leaseVersion"> & { clientMessageId: string }>
type QueryClient = Pick<pg.PoolClient, "query">

export type PreAgendaStepResume = Readonly<{
  stepId: string
  ordinal: number
  attempt: 1
  inputThroughSequence: bigint
  consumedInputIds: readonly string[]
  priorConsumedInputIds: readonly string[]
  startEventId: string
  committedAgenda?: CommittedAgendaResume
  pendingSuccessorSteer?: BoundAgendaSteer
}>

type Proof = Readonly<{
  scope: Scope
  previous?: PreAgendaStep
  latest: PreAgendaStep
  closure?: AgendaPredecessor
  start: NonNullable<Awaited<ReturnType<typeof readPreAgendaSuccessor>>>
  committedAgenda?: CommittedAgendaResume
  pendingSteer?: BoundAgendaSteer
  pendingSuccessorSteer?: BoundAgendaSteer
}>
const proofs = new WeakMap<PreAgendaStepResume, Proof>()
const reopenedCommittedSteps = new WeakMap<PreAgendaStepResume, Proof>()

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

function rememberProof(data: Proof): PreAgendaStepResume {
  const { latest, previous, start, committedAgenda, pendingSuccessorSteer } = data
  const proof = Object.freeze({ stepId: latest.id, ordinal: latest.ordinal, attempt: 1 as const, startEventId: start.eventId,
    inputThroughSequence: latest.cursor, consumedInputIds: Object.freeze([...latest.inputIds]),
    priorConsumedInputIds: Object.freeze([...(previous?.inputIds ?? [])]), ...(committedAgenda ? { committedAgenda } : {}),
    ...(pendingSuccessorSteer ? { pendingSuccessorSteer } : {}) })
  proofs.set(proof, { ...data, scope: { ...data.scope }, latest: { ...latest, inputIds: proof.consumedInputIds },
    ...(previous ? { previous: { ...previous, inputIds: proof.priorConsumedInputIds } } : {}) })
  return proof
}

async function proveCommittedStep(
  client: QueryClient, scope: Scope, steps: readonly Row[], events: readonly Row[], receipt: CognitiveAgendaReceipt, report?: (phase: string) => void,
): Promise<"current" | PreAgendaStepResume> {
  const reject = (phase: string): never => { try { report?.(phase) } catch {} throw new Error("committed_agenda_resume_fence_invalid") }
  const last = steps.at(-1), older = steps.at(-2)
  if (last?.taskId !== scope.rootTaskId || last.status !== "streaming") return "current"
  const modelStart = committedModelStart(events, scope, receipt.stepId)
  if (modelStart === "started") return "current"
  // The canonical runner commits model.started before entering usage authorization or the provider.
  if (modelStart === "conflict") reject("model_conflict")
  const latest = parsePreAgendaStep(last, scope.rootTaskId)
  if (!latest) return reject("step_shape")
  if (steps.slice(0, -1).some(step => step.status === "streaming" || step.ordinal === latest.ordinal)) {
    reject("step_ambiguity")
  }
  const previous = older && parsePreAgendaStep(older, scope.rootTaskId)
  const closure = previous ? await readAgendaPredecessor(client, scope, older, previous, events, latest) : null
  if (older && (!previous || !closure || previous.ordinal >= latest.ordinal
    || (closure.steer && !latest.inputIds.includes(closure.steer.id)))) reject("predecessor")
  const priorReceipt = previous && closure
    ? parseCognitiveAgendaReceipt(JSON.parse(closure.receipt) as unknown, { ...scope, taskId: scope.rootTaskId, stepId: previous.id }) : undefined
  if (older && (!priorReceipt?.resumeFence || !matchesFence(priorReceipt, older))) reject("prior_receipt")
  // Only a matching current Step reaches this proof. The bounded v1 writer preserves its input fence.
  const committedAgenda = receipt.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION
    ? readCommittedAgenda(events, scope, latest) : readInputBoundStepAgenda(events, scope, latest)
  const start = committedAgenda && committedAgenda.receiptJson === canonicalJson(receipt)
    ? await readPreAgendaSuccessor(client, scope, previous ?? undefined, latest, closure?.closedSequence ?? 0n,
      committedAgenda.eventId, undefined, closure?.steer ? closure.closeId : undefined) : null
  if (!committedAgenda || committedAgenda.receiptJson !== canonicalJson(receipt)) return reject("committed_agenda")
  if (!start || start.eventId !== committedAgenda.startEventId || start.sequence >= committedAgenda.sequence) return reject("step_start")
  if (!await hasExactConsumedStepInputs(client, scope, previous ?? undefined, latest, scope.clientMessageId)) return reject("consumed_inputs")
  if (!await committedAgendaHasNoActiveWork(client, scope)) return reject("active_work")
  const steer = await readBoundAgendaSteer(client, scope, latest.cursor)
  if (steer === "conflict") return reject("steer_conflict")
  return rememberProof({ scope, previous: previous ?? undefined, latest, closure: closure ?? undefined, start,
    ...(steer === "none" ? {} : { pendingSteer: steer }),
    committedAgenda: Object.freeze({ ...committedAgenda, previousGoalRevision: priorReceipt?.goalRevision }) })
}

export async function validateCanonicalAgendaResumeFence(input: Readonly<{
  client: QueryClient
  receipt: CognitiveAgendaReceipt | undefined
  steps: readonly Row[]
  events: readonly Row[]
  ordinaryObjective: Scope | undefined
  onDiagnostic?: (phase: string) => void
}>): Promise<"current" | PreAgendaStepResume | { retiredAgenda: AgendaStepRetirement }> {
  const { receipt, steps, events, ordinaryObjective: scope } = input
  const previous = steps.at(-2), latest = steps.at(-1)
  if (scope && supersededAgendaStep(latest)) {
    const retired = parsePreAgendaStep(latest!, scope.rootTaskId)
    const closure = retired && await readAgendaPredecessor(input.client, scope, latest, retired, events)
    if (!receipt?.resumeFence || !matchesFence(receipt, latest) || !retired || !closure?.steer
      || closure.receipt !== canonicalJson(receipt) || steps.slice(0, -1).some(row => row.status === "streaming" || row.ordinal === retired.ordinal)
      || !await committedAgendaHasNoActiveWork(input.client, scope)) throw new Error("committed_agenda_supersession_invalid")
    return { retiredAgenda: { stepId: retired.id, eventId: closure.closeId, agendaEventId: closure.agendaId } }
  }
  if (scope && supersededAgendaStep(previous) && !receipt?.resumeFence) throw new Error("committed_agenda_supersession_invalid")
  if (!receipt?.resumeFence) return "current"
  if (matchesFence(receipt, latest)) return scope ? proveCommittedStep(input.client, scope, steps, events, receipt, input.onDiagnostic) : "current"

  // Child Steps share the Turn's physical ordinal sequence. Only the scoped Root rows establish adjacency.
  if (scope && previous && (previous.status === "completed" && previous.errorCode === null || supersededAgendaStep(previous)) && latest?.status === "streaming"
    && (receipt.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION || supersededAgendaStep(previous)) && matchesFence(receipt, previous)) {
    const priorStep = parsePreAgendaStep(previous, scope.rootTaskId), successor = parsePreAgendaStep(latest, scope.rootTaskId)
    if (priorStep && successor && successor.id !== priorStep.id && successor.ordinal > priorStep.ordinal
      && steps.filter(step => step.ordinal === priorStep.ordinal || step.ordinal === successor.ordinal).length === 2) {
      const closure = await readAgendaPredecessor(input.client, scope, previous, priorStep, events, successor)
      const pending = closure?.steer && successor.inputIds.length === 0 && successor.cursor === priorStep.cursor ? closure.steer : undefined
      const consumed = successor.inputIds.length > 0 && successor.cursor > priorStep.cursor
        && (!closure?.steer || successor.inputIds.includes(closure.steer.id))
      const start = closure && (pending || consumed) && closure.receipt === canonicalJson(receipt)
        ? await readPreAgendaSuccessor(input.client, scope, priorStep, successor, closure.closedSequence,
          undefined, undefined, closure.steer ? closure.closeId : undefined) : null
      if (closure && start && (!closure.steer || await committedAgendaHasNoActiveWork(input.client, scope))
        && await hasExactConsumedStepInputs(input.client, scope, priorStep, successor)) {
        return rememberProof({ scope, previous: priorStep, latest: successor, closure, start, pendingSuccessorSteer: pending })
      }
    }
  }
  try { input.onDiagnostic?.("fence_mismatch") } catch {} throw new Error("cognitive_agenda_resume_fence_invalid")
}


async function recheckPredecessor(client: QueryClient, data: Proof): Promise<boolean> {
  const { scope, previous, closure } = data
  if (!previous || !closure) return previous === undefined && closure === undefined && data.committedAgenda !== undefined
  const stored = await readStoredAgendaPredecessor(client, scope, previous.id, data.latest)
  const found = stored?.step, exact = stored?.closure
  return !!exact && !!found && found.ordinal === previous.ordinal && found.cursor === previous.cursor
    && canonicalJson(found.inputIds) === canonicalJson(previous.inputIds)
    && exact.agendaId === closure.agendaId && exact.closeId === closure.closeId && sameSteer(exact.steer, closure.steer)
    && exact.agendaSequence === closure.agendaSequence && exact.closedSequence === closure.closedSequence && exact.receipt === closure.receipt
}

function sameSteer(left?: BoundAgendaSteer, right?: BoundAgendaSteer): boolean {
  return left?.id === right?.id && left?.eventId === right?.eventId && left?.itemId === right?.itemId && left?.sequence === right?.sequence
}

function matchesOwner(scope: Scope, owner: ExecutionOwnerFence): boolean {
  return owner.kind === "turn" && owner.userId === scope.userId && owner.sessionId === scope.sessionId && owner.turnId === scope.turnId
    && owner.taskId === scope.rootTaskId && owner.rootTaskId === scope.rootTaskId
    && owner.ownerId === scope.ownerId && owner.leaseVersion === scope.leaseVersion
}

async function lockAndRecheckStep(client: QueryClient, data: Proof): Promise<boolean> {
  const { scope, previous, latest, closure, start, committedAgenda } = data
  await lockTaskGraphScope(client, { ...scope, parentTaskId: scope.rootTaskId, stepId: latest.id, parentAttemptCount: 1,
    turnLeaseOwner: scope.ownerId, turnLeaseVersion: scope.leaseVersion, parentLeaseOwner: scope.ownerId }, true)
  if (!await recheckPredecessor(client, data)) return false
  if (committedAgenda) {
    if (!await recheckCommittedAgenda(client, scope, latest, committedAgenda)
      || !await committedAgendaHasNoActiveWork(client, scope)) return false
  } else if (closure?.steer ? !await committedAgendaHasNoActiveWork(client, scope) : await hasUnconsumedPreAgendaWait(client, scope)) return false
  const current = await readPreAgendaSuccessor(client, scope, previous, latest, closure?.closedSequence ?? 0n,
    committedAgenda?.eventId, undefined, closure?.steer ? closure.closeId : undefined)
  return current?.eventId === start.eventId && current.sequence === start.sequence && current.profileKey === start.profileKey
    && await hasExactConsumedStepInputs(client, scope, previous, latest, scope.clientMessageId)
}

/** Checks a one-use proof. The model-start proof is issued only after the Step reopen commits. */
export async function admitPreAgendaStep(
  client: QueryClient, proof: PreAgendaStepResume, owner: ExecutionOwnerFence, modelProfileSnapshot: unknown,
): Promise<false | Readonly<{ afterCommit?: () => void; supersede?: AgendaSupersession; priorRetirement?: AgendaStepRetirement }>> {
  const data = proofs.get(proof)
  if (!data || !matchesOwner(data.scope, owner) || preAgendaProfileKey(modelProfileSnapshot) !== data.start.profileKey) return false
  proofs.delete(proof)
  if (!await lockAndRecheckStep(client, data)) return false
  if (data.committedAgenda) {
    const supersede = await wantedSupersession(client, data, data.committedAgenda)
    return supersede ? { supersede } : { afterCommit: () => { reopenedCommittedSteps.set(proof, data) } }
  }
  return data.closure?.steer && data.previous
    ? { priorRetirement: { stepId: data.previous.id, eventId: data.closure.closeId, agendaEventId: data.closure.agendaId } } : {}
}

async function wantedSupersession(client: QueryClient, data: Proof, agenda: CommittedAgendaResume): Promise<AgendaSupersession | null> {
  const steer = await readBoundAgendaSteer(client, data.scope, data.latest.cursor)
  if (steer === "conflict" || (data.pendingSteer && (steer === "none" || !sameSteer(steer, data.pendingSteer)))) {
    throw new TurnEngineError("persistence_conflict", "Committed agenda steer evidence changed")
  }
  return steer === "none" ? null : { step: data.latest, agenda, steer }
}

/** Caller appends model.started in this transaction while the Web input admission locks remain held. */
export async function admitCommittedAgendaModelStart(client: QueryClient, proof: PreAgendaStepResume, input: TurnEngineEventInput): Promise<AgendaSupersession | null> {
  const data = reopenedCommittedSteps.get(proof)
  if (!data?.committedAgenda || !matchesOwner(data.scope, input.owner) || input.type !== "model.started" || input.itemId !== null
    || input.actor !== undefined || input.correlationId !== data.latest.id || input.causationId !== data.committedAgenda.eventId
    || input.idempotencyKey !== `turn:${data.scope.turnId}:event:model-started:${data.latest.id}`) {
    throw new TurnEngineError("persistence_conflict", "Committed agenda model admission is inconsistent")
  }
  reopenedCommittedSteps.delete(proof)
  if (!await lockAndRecheckStep(client, data)) throw new TurnEngineError("persistence_conflict", "Committed agenda changed before model admission")
  return wantedSupersession(client, data, data.committedAgenda)
}

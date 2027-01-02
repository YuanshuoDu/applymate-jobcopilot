import type pg from "pg"
import { OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { reportCanonicalRootBudgetWaitResumeGateStage, reportCanonicalRootBudgetWaitResumeFailure,
  validatesCanonicalRootBudgetWaitAgendaResume } from "./canonical-root-budget-wait-agenda-resume.js"
import { rootBudgetWaitAgendaResumeFrame } from "./canonical-root-budget-wait-candidate-proof.js"
import { hasExactConsumedAgendaSteer } from "./canonical-turn-agenda-steer.js"
import {
  COGNITIVE_AGENDA_EVENT_TYPE, COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION, cognitiveAgendaReceiptIdempotencyKey,
  parseCognitiveAgendaReceipt, type CognitiveAgendaReceipt,
} from "./turns/cognitive-agenda-receipt.js"
import type { TurnLease } from "./turns/lease.js"
import type { ExecutionOwnerFence } from "./execution-owner.js"
import { prepareRetiredStartedSuccessorResume } from "./turns/turn-retired-agenda-resume.js"

type Row = Record<string, unknown>
type Scope = Readonly<Pick<TurnLease, "userId" | "sessionId" | "turnId"> & { rootTaskId: string }>
type Step = Readonly<{ id: string; ordinal: number; cursor: bigint; inputIds: readonly string[] }>
type QueryClient = Pick<pg.PoolClient, "query">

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
function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]/.test(value)
}
function sequence(value: unknown): bigint | null {
  if (typeof value !== "bigint" && (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value))) return null
  const parsed = BigInt(value)
  return parsed >= 0n && parsed <= 9_223_372_036_854_775_807n ? parsed : null
}
function parseStep(row: Row, rootTaskId: string): Step | null {
  const cursor = sequence(row.inputThroughSequence), inputIds: unknown = row.consumedInputIds
  if (row.taskId !== rootTaskId || !identifier(row.id) || row.attempt !== 1 || typeof row.ordinal !== "number"
    || !Number.isSafeInteger(row.ordinal) || row.ordinal < 0 || cursor === null
    || !Array.isArray(inputIds) || inputIds.length > 256 || !inputIds.every(identifier) || new Set(inputIds).size !== inputIds.length) return null
  return { id: row.id, ordinal: row.ordinal, cursor, inputIds }
}

function ownedRootEvent(event: Row, scope: Scope, stepId: string, key: string): boolean {
  return identifier(event.id) && event.sessionId === scope.sessionId && event.turnId === scope.turnId
    && event.taskId === scope.rootTaskId && event.actor === "orchestrator" && event.itemId === null
    && event.correlationId === stepId && event.idempotencyKey === "turn:" + scope.turnId + ":event:" + key
}

function closedStepSequence(events: readonly Row[], scope: Scope, step: Step): bigint | null {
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
    || !ownedRootEvent(agenda, scope, step.id, agendaKey) || !ownedRootEvent(close, scope, step.id, closeKey)) return null
  const payload = object(close.payload), keys = Object.keys(payload).sort().join(",")
  if (payload.stepId !== step.id || payload.taskId !== scope.rootTaskId || payload.status !== "completed"
    || (keys !== "status,stepId,taskId" && !(keys === "status,stepId,taskId,toolCallCount"
      && Number.isSafeInteger(payload.toolCallCount) && Number(payload.toolCallCount) >= 0))) return null
  const agendaSequence = sequence(agenda.sequence), closedSequence = sequence(close.sequence)
  return agendaSequence !== null && closedSequence !== null && closedSequence > agendaSequence ? closedSequence : null
}

export async function prepareRetiredStartedSuccessorCandidate(input: {
  client: QueryClient; owner: ExecutionOwnerFence; ordinaryObjective?: Scope; proofHint: boolean; steps: readonly Row[];
  events: readonly Row[]; receipt?: CognitiveAgendaReceipt; nextOrdinal?: number
}) {
  if (!input.ordinaryObjective) return null
  const previous = input.steps.at(-2), latest = input.steps.at(-1)
  if (previous?.taskId !== input.owner.rootTaskId || previous.status !== "interrupted" || previous.errorCode !== "agenda_superseded_by_steer"
    || latest?.taskId !== input.owner.rootTaskId || latest.status !== "streaming") return null
  if (!input.proofHint || !input.receipt || !Number.isSafeInteger(input.nextOrdinal) || typeof previous.id !== "string" || typeof latest.id !== "string") {
    throw new Error("retired_agenda_resume_fence_invalid")
  }
  const agenda = input.receipt.stepId === latest.id ? input.events.find(event => event.type === COGNITIVE_AGENDA_EVENT_TYPE
    && eventPayload(event.payload).stepId === latest.id) : undefined
  if (input.receipt.stepId === latest.id && typeof agenda?.id !== "string") throw new Error("retired_agenda_resume_fence_invalid")
  const proof = await prepareRetiredStartedSuccessorResume(input.client, input.owner, previous.id, latest.id, input.nextOrdinal as number,
    typeof agenda?.id === "string" ? agenda.id : undefined)
  if (!proof) throw new Error("retired_agenda_resume_fence_invalid")
  return proof
}

async function hasPreModelSuccessor(client: QueryClient, scope: Scope, previous: Step, latest: Step, closed: bigint): Promise<boolean> {
  const startKey = "step-started:" + latest.id
  // Check the whole successor window, including effects whose correlation is a call or wait rather than the Step.
  const result = await client.query<Row>(`
    SELECT started."id", started."actor", started."sessionId", started."turnId", started."taskId", started."itemId",
           started."sequence", started."correlationId", started."idempotencyKey", started."payload"
    FROM "agent_steps" AS step JOIN "agent_events" AS started
      ON started."sessionId" = step."sessionId" AND started."turnId" = step."turnId"
      AND started."type" = 'step.started' AND (started."correlationId" = step."id" OR started."idempotencyKey" = $9)
    WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" = $3 AND step."id" = $4
      AND step."ordinal" = $5 AND step."attempt" = 1 AND step."status" = 'streaming'
      AND step."inputThroughSequence" = $6 AND step."consumedInputIds" = $7::jsonb
      AND step."startedAt" IS NOT NULL AND step."completedAt" IS NULL AND step."errorCode" IS NULL AND step."finishReason" IS NULL
      AND step."providerResponseId" IS NULL AND step."providerConversationId" IS NULL
      AND step."inputTokens" = 0 AND step."outputTokens" = 0 AND step."estimatedCostUsd" = 0
      AND started."sequence" > $8
      AND NOT EXISTS (SELECT 1 FROM "agent_steps" AS other
        WHERE other."sessionId" = $1 AND other."turnId" = $2 AND (other."taskId" IS NULL OR other."taskId" = $3)
          AND (other."ordinal" >= $10 OR other."status" = 'streaming') AND other."id" NOT IN ($4, $11))
      AND NOT EXISTS (SELECT 1 FROM "agent_items" AS item
        WHERE item."sessionId" = $1 AND item."turnId" = $2 AND item."stepId" = $4)
      AND NOT EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait
        WHERE wait."sessionId" = $1 AND wait."turnId" = $2 AND wait."stepId" = $4)
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS later
        WHERE later."sessionId" = $1 AND later."turnId" = $2 AND later."id" <> started."id"
        AND (later."correlationId" = $4 OR later."payload"->>'stepId' = $4 OR later."payload"->'payload'->>'stepId' = $4 OR
          (later."type" = 'model.started' AND later."idempotencyKey" = 'turn:' || $2 || ':event:model-started:' || $4) OR
          (later."sequence" > $8 AND (later."taskId" IS NULL OR later."taskId" = $3) AND
            (later."actor" = 'user' AND later."correlationId" = $2 AND
              ((later."type" = 'input.accepted' AND later."taskId" IS NULL AND later."itemId" IS NOT NULL
                AND later."causationId" IS NULL AND starts_with(later."idempotencyKey", 'agent-command:')) OR
               (later."type" = $12 AND later."taskId" IS NOT DISTINCT FROM $3 AND later."itemId" IS NULL
                AND later."payload"->>'schemaVersion' = $13 AND jsonb_typeof(later."payload"->'locations') = 'array'
                AND jsonb_typeof(later."payload"->'acceptedInputSequence') = 'number'
                AND later."payload" - ARRAY['acceptedInputSequence', 'locations', 'schemaVersion'] = '{}'::jsonb AND EXISTS (
                 SELECT 1 FROM "agent_events" AS accepted JOIN "agent_inputs" AS steer
                   ON steer."sessionId" = accepted."sessionId" AND steer."targetTurnId" = accepted."turnId"
                   AND steer."acceptedSequence" = accepted."sequence"
                 WHERE accepted."sessionId" = $1 AND accepted."turnId" = $2 AND accepted."id" = later."causationId"
                   AND accepted."type" = 'input.accepted' AND accepted."actor" = 'user' AND accepted."taskId" IS NULL
                   AND accepted."correlationId" = $2 AND accepted."causationId" IS NULL AND accepted."itemId" IS NOT NULL
                   AND accepted."idempotencyKey" = 'agent-command:' || steer."clientMessageId"
                   AND steer."userId" = $14 AND steer."delivery" = 'steer'
                   AND later."payload"->>'acceptedInputSequence' = accepted."sequence"::text
                   AND later."sequence" > accepted."sequence"
                   AND starts_with(later."idempotencyKey", 'agent-objective-locations:' || steer."clientMessageId" || ':')
                   AND substring(later."idempotencyKey", char_length('agent-objective-locations:' || steer."clientMessageId" || ':') + 1)
                     ~ '^(0|[1-9][0-9]{0,9})$')))) IS NOT TRUE)))
    LIMIT 2`, [
    scope.sessionId, scope.turnId, scope.rootTaskId, latest.id, latest.ordinal, latest.cursor.toString(),
    JSON.stringify(latest.inputIds), closed.toString(), "turn:" + scope.turnId + ":event:" + startKey,
    previous.ordinal, previous.id, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, scope.userId,
  ])
  const start = result.rows[0]
  if (!start || result.rows.length !== 1 || !ownedRootEvent(start, scope, latest.id, startKey)) return false
  const startSequence = sequence(start.sequence), payload = object(start.payload)
  return startSequence !== null && startSequence > closed && Object.keys(payload).sort().join(",") === "ordinal,stepId,taskId"
    && payload.stepId === latest.id && payload.ordinal === latest.ordinal && payload.taskId === scope.rootTaskId
}

export async function validateCanonicalAgendaResumeFence(input: Readonly<{
  client: QueryClient
  receipt: CognitiveAgendaReceipt | undefined
  steps: readonly Row[]
  events: readonly Row[]
  ordinaryObjective: Scope | undefined
  rootBudgetWaitScope?: Scope
  rootBudgetWaitResume?: Readonly<{ lease: TurnLease; now: Date }>
  retiredStartedSuccessor?: boolean
}>): Promise<"current" | "historical"> {
  const { receipt, steps, events, ordinaryObjective: scope } = input
  if (!receipt?.resumeFence || matchesFence(receipt, steps.at(-1))) {
    reportCanonicalRootBudgetWaitResumeGateStage("current_fence")
    return "current"
  }
  reportCanonicalRootBudgetWaitResumeGateStage("fence_validation_entered")
  const previous = steps.at(-2), latest = steps.at(-1)
  if (input.retiredStartedSuccessor && scope && previous?.status === "interrupted"
    && previous.errorCode === "agenda_superseded_by_steer" && latest?.status === "streaming" && matchesFence(receipt, previous)) return "historical"

  // Child Steps share the Turn's physical ordinal sequence. Only the scoped Root rows establish adjacency.
  if (scope && previous?.status === "completed" && previous.errorCode === null && latest?.status === "streaming"
    && receipt.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION && matchesFence(receipt, previous)) {
    const priorStep = parseStep(previous, scope.rootTaskId), successor = parseStep(latest, scope.rootTaskId)
    if (priorStep && successor && successor.id !== priorStep.id && successor.ordinal > priorStep.ordinal
      && successor.inputIds.length > 0 && successor.cursor > priorStep.cursor
      && !steps.slice(0, -1).some(step => step.status === "streaming" && (step.taskId === null || step.taskId === scope.rootTaskId))
      && !events.some(event => event.type === "model.started" && event.sessionId === scope.sessionId && event.turnId === scope.turnId
        && (event.correlationId === successor.id || event.idempotencyKey === `turn:${scope.turnId}:event:model-started:${successor.id}`
          || eventPayload(event.payload).stepId === successor.id))
      && steps.filter(step => step.ordinal === priorStep.ordinal || step.ordinal === successor.ordinal).length === 2) {
      const closed = closedStepSequence(events, scope, priorStep)
      if (closed !== null && await hasPreModelSuccessor(input.client, scope, priorStep, successor, closed)
        && await hasExactConsumedAgendaSteer({ client: input.client, scope, previous: priorStep, latest: successor })) {
        reportCanonicalRootBudgetWaitResumeGateStage("steer_resume_accepted")
        return "historical"
      }
    }
  }
  if (input.rootBudgetWaitScope && input.rootBudgetWaitResume) {
    const rootSteps = steps.filter((step): step is Row & { id: string; taskId: string | null } =>
      step.taskId === input.rootBudgetWaitScope?.rootTaskId && typeof step.id === "string")
    const rootFrame = rootBudgetWaitAgendaResumeFrame(rootSteps), rootPrevious = parseStep(rootFrame.previous ?? {}, input.rootBudgetWaitScope.rootTaskId)
    if (rootFrame.candidatePhase) reportCanonicalRootBudgetWaitResumeGateStage("candidate_phase_detected")
    if (rootSteps.length < 2) reportCanonicalRootBudgetWaitResumeGateStage("root_step_pair_missing")
    else if (!rootPrevious) reportCanonicalRootBudgetWaitResumeGateStage("prior_root_step_invalid")
    const rootClose = rootPrevious && closedStepSequence(events, input.rootBudgetWaitScope, rootPrevious)
    if (rootPrevious && rootClose === null) reportCanonicalRootBudgetWaitResumeGateStage("prior_close_missing")
    if (rootClose !== null && rootClose !== undefined) reportCanonicalRootBudgetWaitResumeGateStage("proof_started")
    if (rootClose !== null && rootClose !== undefined && await validatesCanonicalRootBudgetWaitAgendaResume({
      client: input.client, lease: input.rootBudgetWaitResume.lease, now: input.rootBudgetWaitResume.now,
      scope: input.rootBudgetWaitScope, receipt, steps, previousCompletedSequence: rootClose.toString(), candidatePhase: rootFrame.candidatePhase,
      onFailure: reportCanonicalRootBudgetWaitResumeFailure,
    })) {
      reportCanonicalRootBudgetWaitResumeGateStage("proof_accepted")
      return "historical"
    }
  } else {
    reportCanonicalRootBudgetWaitResumeGateStage(scope || input.rootBudgetWaitScope ? "resume_capability_missing" : "ordinary_scope_missing")
  }
  throw new Error("cognitive_agenda_resume_fence_invalid")
}

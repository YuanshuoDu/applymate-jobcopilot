import { isDeepStrictEqual } from "node:util"
import type { HarnessModelRequest } from "@jobcopilot/agent-model"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import { canonicalJson } from "../context/context-compaction-canonical.js"
import type { StepContext } from "../context/step-context-builder.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { bindRootBudgetWaitConsumerLease, withRootBudgetWaitConsumerTransaction } from "../subagents/root-budget-wait-consumer.js"
import { assertRootBudgetWaitCause } from "./root-budget-wait-event-fence.js"
import { enforceRootReservedStepAndUsageBudgets } from "./turn-engine-root-budget.js"
import { rootChildSharedStepBudgetEnabled, type RootStepReservations } from "./turn-engine-root-step-reservations.js"
import { rootBudgetAllTerminalEvaluationStepId } from "./turn-engine-root-continuation-ledger.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import { appendTurnEngineEventBatch } from "./turn-engine-event-batch.js"
import type { RootBudgetWaitPool } from "../subagents/root-budget-wait-db.js"
import { TurnEngineError, type TurnEngineEventInput, type TurnEngineStep } from "./turn-engine-types.js"
import { rootTerminalModelRequestDigest, rootTerminalResultsProjectionDigest, rootTerminalResultsContextMatchesRequest,
  rootTerminalResultsRequestMatchesProjection, snapshotRootTerminalModelRequest, type RootTerminalResultsContextInput } from "./root-budget-terminal-result-model-request.js"
import { assertRootTerminalInputFence, readRootTerminalAgendaReceipt, readRootTerminalBindingReceipt,
  readRootTerminalLifecycleEvents, readRootTerminalModelEvents, readRootTerminalStep, readRootTerminalState, rootTerminalExpectedAnchor,
  rootTerminalStartedReceipt, rootTerminalStep, writeRootTerminalBindingReceipt, type RootTerminalAnchor } from "./root-budget-terminal-result-store-support.js"

const ROOT_STEP_PREFIX = "root-budget-evaluate:"
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
type Row = Record<string, unknown>
type QueryClient = Pick<pg.PoolClient, "query">
const proofs = new WeakMap<object, ProofState>()
const proofBrand: unique symbol = Symbol("RootTerminalEvaluationRequestProof")
export type RootTerminalEvaluationRequestProof = Readonly<{ readonly [proofBrand]: true }>
type ProofState = { owner: TurnExecutionOwnerFence; stepId: string; bindingEventId: string; contextDigest: string; projectionDigest: string;
  anchor: RootTerminalAnchor; graphRevision: number; inputThroughSequence: bigint; consumedInputIds: readonly string[]; request: HarnessModelRequest; used: boolean }

export type RootTerminalEvaluationStartInput = Readonly<{ owner: TurnExecutionOwnerFence; stepId?: string; inputThroughSequence: bigint;
  consumedInputIds: readonly string[]; modelProfileSnapshot: RepositoryJsonValue; now: Date; causationId: string | null }>
type RenewalAwareTerminalStartInput = RootTerminalEvaluationStartInput & Readonly<{ locationRenewal?: true }>
export type RootTerminalEvaluationExecutionStartInput = Omit<RootTerminalEvaluationStartInput, "owner"> & Readonly<{ identity: TurnExecutionOwnerFence }>
export type RootTerminalEvaluationStartResult = Readonly<{ kind: "not_applicable" }> | Readonly<{ kind: "started"; step: TurnEngineStep;
  projection: RootAllTerminalResultProjection; startedEventId: string; startedCausationId: string; remainingTurnSteps: number }>
export type RootTerminalEvaluationBindInput = Readonly<{ owner: TurnExecutionOwnerFence; stepId: string; context: StepContext; preparedRequest: HarnessModelRequest }>
export type RootTerminalEvaluationExecutionBindInput = Omit<RootTerminalEvaluationBindInput, "owner"> & Readonly<{ identity: TurnExecutionOwnerFence }>
export type RootTerminalEvaluationBindingResult = Readonly<{ kind: "bound"; step: TurnEngineStep; projection: RootAllTerminalResultProjection;
  preparedRequest: HarnessModelRequest; bindingEventId: string; projectionDigest: string; contextDigest: string; requestProof: RootTerminalEvaluationRequestProof }>
export type RootTerminalEvaluationStartedEvent = Omit<TurnEngineEventInput, "owner">
export type RootTerminalEvaluationModelStartedInput = Readonly<{ owner: TurnExecutionOwnerFence; event: RootTerminalEvaluationStartedEvent;
  requestProof: RootTerminalEvaluationRequestProof; request: HarnessModelRequest }>
export type RootTerminalEvaluationExecutionModelStartedInput = Omit<RootTerminalEvaluationModelStartedInput, "owner"> & Readonly<{ identity: TurnExecutionOwnerFence }>

function fail(code: string): never { throw new Error(`root_budget_terminal_${code}`) }
function record(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { const prototype = Object.getPrototypeOf(parsed); return prototype === Object.prototype || prototype === null ? parsed as Row : null } catch { return null }
}
function exact(value: Row | null, keys: readonly string[]): boolean { return !!value && Object.keys(value).sort().join(",") === [...keys].sort().join(",") }
function text(value: unknown): value is string { return typeof value === "string" && ID.test(value) }
function json(value: unknown): string { return JSON.stringify(value) }
function same(left: unknown, right: unknown): boolean { try { return canonicalJson(left) === canonicalJson(right) } catch { return false } }
function ownerValid(owner: TurnExecutionOwnerFence): boolean {
  return owner.kind === "turn" && owner.taskId === owner.rootTaskId && [owner.userId, owner.sessionId, owner.turnId, owner.taskId, owner.ownerId].every(text)
    && Number.isSafeInteger(owner.leaseVersion) && owner.leaseVersion >= 1 && owner.leaseExpiresAt instanceof Date && Number.isFinite(owner.leaseExpiresAt.getTime())
}
function sameOwner(left: TurnExecutionOwnerFence, right: TurnExecutionOwnerFence): boolean {
  return ownerValid(left) && ownerValid(right) && left.userId === right.userId && left.sessionId === right.sessionId && left.turnId === right.turnId
    && left.taskId === right.taskId && left.ownerId === right.ownerId && left.leaseVersion === right.leaseVersion
    && left.leaseExpiresAt.getTime() === right.leaseExpiresAt.getTime()
}
function failInputIds(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= 256 && value.every(text) && new Set(value).size === value.length
}
function cursor(value: unknown): bigint | null {
  try { const parsed = typeof value === "bigint" ? value : BigInt(String(value)); return parsed >= 0n && parsed <= 9_223_372_036_854_775_807n ? parsed : null } catch { return null }
}
function parseIds(value: unknown): string[] | null { const parsed = record({ ids: value })?.ids; return failInputIds(parsed) ? [...parsed] : null }
function stepInputMatches(row: Row, input: { inputThroughSequence: bigint; consumedInputIds: readonly string[]; modelProfileSnapshot: RepositoryJsonValue }): boolean {
  return cursor(row.inputThroughSequence) === input.inputThroughSequence && isDeepStrictEqual(record(row.modelProfileSnapshot) ?? row.modelProfileSnapshot, input.modelProfileSnapshot)
    && isDeepStrictEqual(parseIds(row.consumedInputIds), input.consumedInputIds)
}
function modelProfileMatches(value: unknown, request: HarnessModelRequest): boolean {
  const profile = record(value)
  return !!profile && profile.provider === request.provider && profile.model === request.model
}

export async function startRootTerminalEvaluation(pool: RootBudgetWaitPool, input: RenewalAwareTerminalStartInput): Promise<RootTerminalEvaluationStartResult> {
  const { owner } = input
  if (!ownerValid(owner) || typeof input.inputThroughSequence !== "bigint" || cursor(input.inputThroughSequence) === null
    || input.stepId !== undefined && !text(input.stepId) || !failInputIds(input.consumedInputIds) || !(input.now instanceof Date)
    || !Number.isFinite(input.now.getTime()) || input.causationId !== null && !text(input.causationId)
    || input.locationRenewal !== undefined && input.locationRenewal !== true
    || !rootTerminalModelProfileSnapshot(input.modelProfileSnapshot)) fail("start_input_invalid")
  if (!rootChildSharedStepBudgetEnabled()) return { kind: "not_applicable" }
  return withRootBudgetWaitConsumerTransaction({ pool, userId: owner.userId, work: async ({ transaction, client }) => {
    const locked = await bindRootBudgetWaitConsumerLease({ transaction, owner, rootTaskId: owner.rootTaskId, now: input.now })
    const state = await readRootTerminalState(client, owner)
    if (!state) return { kind: "not_applicable" }
    const { reservations, projection } = state
    if (reservations.rootContinuationPhase !== "all_terminal_evaluation" && reservations.rootContinuationPhase !== "all_terminal_consumed") return { kind: "not_applicable" }
    if (input.locationRenewal === true) throw new TurnEngineError("persistence_conflict", "Objective location renewal cannot use a Root terminal Step")
    const reservedStepId = reservations.rootContinuationStepId
    if (!text(reservedStepId) || input.stepId !== undefined && input.stepId !== reservedStepId) fail("reservation_mismatch")
    const stepId = reservedStepId
    if (!rootTerminalResultsProjectionDigest(projection)) fail("reservation_mismatch")
    const anchor = rootTerminalExpectedAnchor(reservations, stepId), existing = await readRootTerminalStep(client, owner, stepId)
    let step: TurnEngineStep, startedEventId: string, startedCausationId: string, remainingTurnSteps: number
    if (reservations.rootContinuationPhase === "all_terminal_evaluation") {
      if (reservations.rootContinuations !== 1 || !reservations.rootTerminalResults || !same(reservations.rootTerminalResults, projection) || existing) fail("reservation_replay_invalid")
      const eventRows = await readRootTerminalLifecycleEvents(client, owner, stepId)
      if (eventRows.length) fail("orphan_step_event")
      if (!text(input.causationId)) fail("step_cause_missing")
      await assertRootBudgetWaitCause(client, owner, input.causationId)
      const next = await client.query<Row>(`SELECT COALESCE(MAX("ordinal"), -1) + 1 AS "ordinal" FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2`,
        [owner.sessionId, owner.turnId])
      const ordinal = Number(next.rows[0]?.ordinal)
      if (!Number.isSafeInteger(ordinal) || ordinal < 0) fail("step_ordinal_invalid")
      remainingTurnSteps = (await enforceRootReservedStepAndUsageBudgets(client, owner, { kind: "all_terminal_evaluation", stepId })) ?? 0
      await assertRootTerminalInputFence(client, owner, stepId, input.inputThroughSequence, input.consumedInputIds)
      const inserted = await client.query<Row>(`INSERT INTO "agent_steps"
        ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "startedAt")
        VALUES ($1, $2, $3, $4, $5, 1, 'streaming', $6, $7::jsonb, $8::jsonb, $9) RETURNING "id", "sessionId", "turnId", "taskId", "attempt", "ordinal"`,
      [stepId, owner.sessionId, owner.turnId, owner.rootTaskId, ordinal, input.inputThroughSequence.toString(), json(input.consumedInputIds), json(input.modelProfileSnapshot), locked.now])
      if (inserted.rows.length !== 1) fail("step_insert_conflict")
      step = rootTerminalStep(inserted.rows[0]!, owner, stepId)
      const event = (await appendTurnEngineEventBatch(pool, [{ owner, id: `turn:${owner.turnId}:event:step-started:${stepId}`, itemId: null,
        type: "step.started", correlationId: stepId, causationId: input.causationId,
        idempotencyKey: `turn:${owner.turnId}:event:step-started:${stepId}`,
        payload: { stepId, ordinal, taskId: owner.rootTaskId } }], client))[0]
      if (!event || !text(event.id)) fail("step_start_write_failed")
      startedEventId = event.id; startedCausationId = input.causationId
    } else {
      if (!existing || reservations.rootContinuations !== 0 || existing.status !== "streaming" || !stepInputMatches(existing, input)) fail("step_replay_mismatch")
      step = rootTerminalStep(existing, owner, stepId)
      const events = await readRootTerminalLifecycleEvents(client, owner, stepId), started = rootTerminalStartedReceipt(events, owner, step)
      if ((await readRootTerminalModelEvents(client, owner, stepId)).length) fail("unknown_result")
      if (!await rootTerminalResultsContextMatchesStoredInput(client, owner, stepId, existing)) fail("input_fence_invalid")
      startedEventId = String(started.id); startedCausationId = String(started.causationId); remainingTurnSteps = reservations.rootRemaining
    }
    return { kind: "started", step, projection, startedEventId, startedCausationId, remainingTurnSteps }
  } })
}

function rootTerminalModelProfileSnapshot(value: RepositoryJsonValue): boolean {
  try { const parsed = record(JSON.parse(canonicalJson(value))); return !!parsed && typeof parsed.provider === "string" && !!parsed.provider.trim()
    && typeof parsed.model === "string" && !!parsed.model.trim() } catch { return false }
}
async function rootTerminalResultsContextMatchesStoredInput(client: QueryClient, owner: TurnExecutionOwnerFence, stepId: string, step: Row): Promise<boolean> {
  const through = cursor(step.inputThroughSequence), ids = parseIds(step.consumedInputIds)
  if (through === null || !ids) return false
  try { await assertRootTerminalInputFence(client, owner, stepId, through, ids); return true } catch { return false }
}

export async function bindRootTerminalEvaluation(pool: RootBudgetWaitPool, input: RootTerminalEvaluationBindInput): Promise<RootTerminalEvaluationBindingResult> {
  const { owner, stepId, context } = input
  const preparedRequest = snapshotRootTerminalModelRequest(input.preparedRequest)
  if (!ownerValid(owner) || !text(stepId) || !stepId.startsWith(ROOT_STEP_PREFIX) || context.schemaVersion !== "agent-harness.v2"
    || context.sessionId !== owner.sessionId || context.turnId !== owner.turnId || context.stepId !== stepId
    || typeof context.inputThroughSequence !== "bigint" || cursor(context.inputThroughSequence) === null
    || preparedRequest.metadata.sessionId !== owner.sessionId || preparedRequest.metadata.turnId !== owner.turnId
    || preparedRequest.metadata.stepId !== stepId || preparedRequest.metadata.taskId !== owner.rootTaskId) fail("binding_input_invalid")
  const consumedInputIds = parseIds(context.consumedInputIds), contextDigest = rootTerminalModelRequestDigest(preparedRequest)
  if (!consumedInputIds || !contextDigest) fail("context_invalid")
  return withRootBudgetWaitConsumerTransaction({ pool, userId: owner.userId, work: async ({ transaction, client }) => {
    await bindRootBudgetWaitConsumerLease({ transaction, owner, rootTaskId: owner.rootTaskId, now: new Date() })
    const state = await readRootTerminalState(client, owner)
    if (!state) fail("projection_unavailable")
    const { reservations, projection } = state
    if (reservations.rootContinuationPhase !== "all_terminal_consumed" || reservations.rootContinuations !== 0
      || reservations.rootContinuationStepId !== stepId || !reservations.rootTerminalResults || !same(reservations.rootTerminalResults, projection)) fail("reservation_mismatch")
    const anchor = rootTerminalExpectedAnchor(reservations, stepId), projectionDigest = rootTerminalResultsProjectionDigest(projection)
    if (!projectionDigest) fail("projection_unavailable")
    const expected: RootTerminalResultsContextInput = { stepId, projectionDigest, projection }
    const row = await readRootTerminalStep(client, owner, stepId)
    if (!row || row.status !== "streaming") fail("step_not_started")
    const step = rootTerminalStep(row, owner, stepId), through = cursor(row.inputThroughSequence), storedIds = parseIds(row.consumedInputIds)
    if (through !== context.inputThroughSequence || !storedIds || !isDeepStrictEqual(storedIds, consumedInputIds)
      || !modelProfileMatches(row.modelProfileSnapshot, preparedRequest) || !rootTerminalResultsContextMatchesRequest(context, preparedRequest, expected)) fail("context_mismatch")
    await assertRootTerminalInputFence(client, owner, stepId, through, storedIds)
    const events = await readRootTerminalLifecycleEvents(client, owner, stepId), started = rootTerminalStartedReceipt(events, owner, step)
    await readRootTerminalAgendaReceipt(client, owner, step, String(started.id), started.sequence, through, storedIds)
    if ((await readRootTerminalModelEvents(client, owner, stepId)).length) fail("unknown_result")
    const existing = await readRootTerminalBindingReceipt(client, owner, stepId, anchor, projection, projectionDigest, contextDigest)
    let bindingEventId = existing
    if (!bindingEventId) {
      bindingEventId = await writeRootTerminalBindingReceipt(client, owner, stepId, anchor, projection, projectionDigest, contextDigest)
    }
    if (!bindingEventId || !text(bindingEventId) || !text(started.id)) fail("binding_receipt_write_failed")
    const requestProof = Object.freeze({ [proofBrand]: true as const })
    proofs.set(requestProof, { owner, stepId, bindingEventId, contextDigest, projectionDigest, anchor, graphRevision: projection.graphRevision,
      inputThroughSequence: through, consumedInputIds: [...storedIds], request: preparedRequest, used: false })
    return { kind: "bound", step, projection, preparedRequest, bindingEventId, projectionDigest, contextDigest, requestProof }
  } })
}

function exactStartedShape(owner: TurnExecutionOwnerFence, event: RootTerminalEvaluationStartedEvent, stepId: string, request: HarnessModelRequest): boolean {
  const payload = record(event.payload)
  return text(event.id) && event.itemId === null && event.type === "model.started" && event.actor === undefined
    && event.correlationId === stepId && text(event.causationId)
    && event.idempotencyKey === `turn:${owner.turnId}:event:model-started:${stepId}`
    && !!payload && exact(payload, ["taskId", "provider", "model"]) && payload.taskId === owner.rootTaskId
    && payload.provider === request.provider && payload.model === request.model
}

/** Makes the deterministic evaluation Step provider-eligible only once, under the same pause/lease fence as the event write. */
export async function appendRootTerminalEvaluationModelStarted(
  pool: RootBudgetWaitPool, input: RootTerminalEvaluationModelStartedInput,
): Promise<{ id: string } | null> {
  const { owner, event, requestProof, request } = input, stepId = event.correlationId
  if (event.type !== "model.started" || !stepId.startsWith(ROOT_STEP_PREFIX)) return null
  const proof = requestProof && typeof requestProof === "object" ? proofs.get(requestProof) : undefined
  if (!proof || proof.used) fail("binding_proof_invalid")
  proof.used = true
  if (!sameOwner(owner, proof.owner) || request !== proof.request || !Object.isFrozen(request)
    || rootTerminalModelRequestDigest(request) !== proof.contextDigest || !text(stepId) || stepId !== proof.stepId
    || !exactStartedShape(owner, event, stepId, request)) fail("model_start_identity_invalid")
  return withRootBudgetWaitConsumerTransaction({ pool, userId: owner.userId, work: async ({ transaction, client }) => {
    await bindRootBudgetWaitConsumerLease({ transaction, owner, rootTaskId: owner.rootTaskId, now: new Date() })
    const state = await readRootTerminalState(client, owner)
    if (!state) fail("projection_unavailable")
    const { reservations, projection } = state, projectionDigest = rootTerminalResultsProjectionDigest(projection)
    if (reservations.rootContinuationPhase !== "all_terminal_consumed" || reservations.rootContinuationStepId !== stepId
      || !reservations.rootTerminalResults || !same(reservations.rootTerminalResults, projection) || !projectionDigest
      || projectionDigest !== proof.projectionDigest || projection.graphRevision !== proof.graphRevision) fail("projection_drift")
    const anchor = rootTerminalExpectedAnchor(reservations, stepId)
    if (!same(anchor, proof.anchor)) fail("anchor_drift")
    const row = await readRootTerminalStep(client, owner, stepId)
    if (!row || row.status !== "streaming") fail("step_not_started")
    const step = rootTerminalStep(row, owner, stepId)
    if (cursor(row.inputThroughSequence) !== proof.inputThroughSequence || !isDeepStrictEqual(parseIds(row.consumedInputIds), proof.consumedInputIds)
      || !modelProfileMatches(row.modelProfileSnapshot, request) || !rootTerminalResultsRequestMatchesProjection(request, { stepId, projectionDigest, projection })) fail("request_drift")
    await assertRootTerminalInputFence(client, owner, stepId, proof.inputThroughSequence, proof.consumedInputIds)
    const events = await readRootTerminalLifecycleEvents(client, owner, stepId), started = rootTerminalStartedReceipt(events, owner, step)
    const agenda = await readRootTerminalAgendaReceipt(client, owner, step, String(started.id), started.sequence,
      proof.inputThroughSequence, proof.consumedInputIds)
    if (!exactStartedShape(owner, event, stepId, request) || event.causationId !== agenda.id) fail("model_start_identity_invalid")
    const binding = await readRootTerminalBindingReceipt(client, owner, stepId, anchor, projection, projectionDigest, proof.contextDigest)
    if (binding !== proof.bindingEventId) fail("binding_receipt_missing")
    const priorModelEvents = await readRootTerminalModelEvents(client, owner, stepId)
    if (priorModelEvents.length) fail(priorModelEvents.some(candidate => candidate.type === "model.started") ? "unknown_result" : "model_history_invalid")
    const saved = await appendTurnEngineEventBatch(pool, [{ owner, ...event }], client)
    if (saved.length !== 1 || !text(saved[0]?.id)) fail("model_start_write_failed")
    return { id: saved[0]!.id }
  } })
}

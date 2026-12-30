import type pg from "pg"
import { canonicalJson } from "@jobcopilot/shared"
import { objectiveProgressSnapshotFromContext } from "../context/task-graph-objective-progress-delta.js"
import { TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID } from "../context/task-graph-objective-progress.js"
import { buildCognitiveAgendaStepReceipt, rebuildUnprojectedAgendaForResume } from "./cognitive-agenda-progress-delta.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION, cognitiveAgendaReceiptIdempotencyKey,
  parseCognitiveAgendaReceipt, type CognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { exactPreAgendaOwner, hasExactConsumedStepInputs, ownedPreAgendaRootEvent, parsePreAgendaStep, preAgendaProfileKey, preAgendaSequence,
  readBoundAgendaSteer, readPreAgendaSuccessor, type BoundAgendaSteer, type PreAgendaScope, type PreAgendaStep } from "./turn-pre-agenda-resume.js"
import type { AgendaPredecessor } from "./turn-committed-agenda-supersession.js"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
type Row = Record<string, unknown>
type QueryClient = Pick<pg.PoolClient, "query">
export type CommittedAgendaResume = Readonly<{
  eventId: string
  startEventId: string
  sequence: bigint
  receiptJson: string
  previousGoalRevision?: CognitiveAgendaReceipt["goalRevision"]
}>
function object(value: unknown): Row { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {} }
function payload(row: Row): Row { const value = object(row.payload); return object(value.payload ?? value) }
function parseBoundStepAgenda(events: readonly Row[], scope: PreAgendaScope, step: PreAgendaStep) {
  const key = cognitiveAgendaReceiptIdempotencyKey(step.id)
  if (!key) return null
  const matching = events.filter(event => event.type === COGNITIVE_AGENDA_EVENT_TYPE && (event.correlationId === step.id
    || object(event.payload).stepId === step.id || payload(event).stepId === step.id
    || event.idempotencyKey === "turn:" + scope.turnId + ":event:" + key))
  const event = matching[0]
  if (matching.length !== 1 || !event || event.userId !== scope.userId || !ownedPreAgendaRootEvent(event, scope, step.id, key)
    || typeof event.id !== "string" || typeof event.causationId !== "string" || !event.causationId.trim()) return null
  const sequence = preAgendaSequence(event.sequence)
  const receipt = parseCognitiveAgendaReceipt(payload(event), { ...scope, taskId: scope.rootTaskId, stepId: step.id })
  if (sequence === null || !receipt || receipt.resumeFence?.inputThroughSequence !== step.cursor.toString()
    || canonicalJson(receipt.resumeFence.consumedInputIds) !== canonicalJson(step.inputIds)) return null
  return { schemaVersion: receipt.schemaVersion,
    bound: Object.freeze({ eventId: event.id, startEventId: event.causationId, sequence, receiptJson: canonicalJson(receipt) }) }
}
export function readCommittedAgenda(events: readonly Row[], scope: PreAgendaScope, step: PreAgendaStep): CommittedAgendaResume | null {
  const parsed = parseBoundStepAgenda(events, scope, step)
  return parsed?.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION ? parsed.bound : null
}
/** Fresh admission and exact supersession also recognize the writer's bounded v1 receipt. */
export function readInputBoundStepAgenda(events: readonly Row[], scope: PreAgendaScope, step: PreAgendaStep): CommittedAgendaResume | null {
  return parseBoundStepAgenda(events, scope, step)?.bound ?? null
}
export function committedModelStart(events: readonly Row[], scope: PreAgendaScope, stepId: string): "absent" | "started" | "conflict" {
  const key = "model-started:" + stepId
  const matching = events.filter(event => event.type === "model.started" && (event.correlationId === stepId
    || event.idempotencyKey === "turn:" + scope.turnId + ":event:" + key
    || object(event.payload).stepId === stepId || payload(event).stepId === stepId))
  if (matching.length === 0) return "absent"
  const event = matching[0]!, body = payload(event)
  return matching.length === 1 && event.userId === scope.userId && ownedPreAgendaRootEvent(event, scope, stepId, key)
    && (preAgendaSequence(event.sequence) ?? 0n) > 0n
    && Object.keys(body).sort().join(",") === "model,provider,taskId" && body.taskId === scope.rootTaskId
    && typeof body.provider === "string" && body.provider.trim() && typeof body.model === "string" && body.model.trim()
    ? "started" : "conflict"
}
export async function readStoredInputBoundStepAgenda(client: QueryClient, scope: PreAgendaScope, step: PreAgendaStep): Promise<CommittedAgendaResume | null> {
  const result = await client.query<Row>(`SELECT event."id", event."actor", event."sessionId", event."turnId", event."taskId", event."itemId",
    event."sequence", event."type", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
    WHERE event."sessionId" = $1 AND event."turnId" = $2
      AND event."type" = 'cognitive.agenda' AND (event."correlationId" = $4
        OR event."payload"->>'stepId' = $4 OR event."payload"->'payload'->>'stepId' = $4 OR event."idempotencyKey" = $5)
    ORDER BY event."sequence" LIMIT 2`, [scope.sessionId, scope.turnId, scope.userId, step.id,
    "turn:" + scope.turnId + ":event:" + cognitiveAgendaReceiptIdempotencyKey(step.id)])
  return readInputBoundStepAgenda(result.rows, scope, step)
}
export async function recheckCommittedAgenda(client: QueryClient, scope: PreAgendaScope, step: PreAgendaStep, expected: CommittedAgendaResume): Promise<boolean> {
  const current = await readStoredInputBoundStepAgenda(client, scope, step)
  return current?.eventId === expected.eventId && current.startEventId === expected.startEventId
    && current.sequence === expected.sequence && current.receiptJson === expected.receiptJson
}
/** Preserve unresolved approval and Wait controls while reopening a pre-model Step. */
export async function committedAgendaHasNoActiveWork(client: QueryClient, scope: PreAgendaScope): Promise<boolean> {
  const result = await client.query<Row>(`SELECT
    EXISTS (SELECT 1 FROM "agent_approvals" AS approval
      WHERE approval."userId" = $1 AND approval."sessionId" = $2
        AND (approval."turnId" = $3 OR (approval."turnId" IS NULL AND approval."taskId" = $4))
        AND approval."status" IN ('pending', 'approved') AND approval."consumedAt" IS NULL) AS "pendingApproval",
    EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait
      WHERE wait."userId" = $1 AND wait."sessionId" = $2 AND wait."turnId" = $3 AND wait."parentTaskId" = $4
        AND wait."status" IN ('waiting', 'ready', 'timed_out', 'interrupted') AND wait."consumedAt" IS NULL) AS "pendingWait"`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId])
  const row = result.rows[0]
  return result.rows.length === 1 && row?.pendingApproval === false && row.pendingWait === false
}
export function committedAgendaReceipt(
  expected: CommittedAgendaResume, input: Parameters<typeof buildCognitiveAgendaStepReceipt>[0],
): CognitiveAgendaReceipt | null {
  const { scope, context } = input
  if (input.rootTaskId !== scope.taskId || context.sessionId !== scope.sessionId || context.turnId !== scope.turnId
    || context.stepId !== scope.stepId || context.inputThroughSequence !== input.inputThroughSequence
    || canonicalJson(context.consumedInputIds) !== canonicalJson(input.consumedInputIds)) return null
  let encoded: unknown
  try { encoded = JSON.parse(expected.receiptJson) as unknown } catch { return null }
  const stored = parseCognitiveAgendaReceipt(encoded, scope)
  if (!stored?.resumeFence || stored.resumeFence.inputThroughSequence !== input.inputThroughSequence.toString()
    || canonicalJson(stored.resumeFence.consumedInputIds) !== canonicalJson(input.consumedInputIds)) return null
  const current = buildCognitiveAgendaStepReceipt(input)
  if (!current) return null
  const progress = objectiveProgressSnapshotFromContext(context)
  if (stored.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION && stored.objectiveProgressSnapshot === null
    && progress === null && context.blocks.some(block => block.id === `observation:${TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID}`)) return null
  if (stored.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION && stored.objectiveProgressSnapshot === null
    && progress !== null) {
    // Only the previously committed unprojected shape can use the old projection.
    if (stored.goalRevision === null || (progress.revision === null && input.agenda.planRevision !== null)) return null
    const prior = rebuildUnprojectedAgendaForResume(input)
    return prior && canonicalJson(prior) === expected.receiptJson ? stored : null
  }
  return canonicalJson(current) === expected.receiptJson ? stored : null
}
type ResumeScope = PreAgendaScope & Readonly<{ ownerId: string; leaseVersion: number; clientMessageId: string }>
export type PreAgendaStepResume = Readonly<{ stepId: string; ordinal: number; attempt: 1; inputThroughSequence: bigint;
  consumedInputIds: readonly string[]; priorConsumedInputIds: readonly string[]; startEventId: string; committedAgenda: CommittedAgendaResume;
  previousReceipt?: CognitiveAgendaReceipt }>
type ResumeData = Readonly<{ scope: ResumeScope; latest: PreAgendaStep; previous?: PreAgendaStep; closure?: AgendaPredecessor;
  agenda: CommittedAgendaResume; profileKey: string; startEventId: string; startSequence: bigint; retirementSteer?: BoundAgendaSteer }>
const pendingProofs = new WeakMap<PreAgendaStepResume, ResumeData>()
const activeProofs = new WeakMap<PreAgendaStepResume, ResumeData>()
const modelProofs = new WeakMap<PreAgendaStepResume, ResumeData>()
const retirementProofs = new WeakMap<PreAgendaStepResume, ResumeData>()
function freezeReceipt<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freezeReceipt); Object.freeze(value) }
  return value
}
/** An unlocked hint changes only lock ordering; all authority is rechecked under lock. */
export async function lockCandidateAgendaSession(client: QueryClient, lease: ResumeScope | Omit<ResumeScope, "rootTaskId" | "clientMessageId">,
  consumeWaitOutcomes: boolean): Promise<boolean> {
  const result = await client.query<Row>(`SELECT turn."id" FROM "agent_turns" AS turn
    WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."source" = 'user'
      AND turn."executionMode" = 'canonical_task_graph' AND turn."input"->'intent'->>'kind' = $4
      AND EXISTS (SELECT 1 FROM "agent_steps" AS step WHERE step."sessionId" = turn."sessionId"
        AND step."turnId" = turn."id" AND step."taskId" = turn."rootTaskId" AND (step."status" = 'streaming'
          OR (step."status" = 'interrupted' AND step."errorCode" = 'agenda_superseded_by_steer')))
      AND EXISTS (SELECT 1 FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
        AND event."turnId" = turn."id" AND event."type" = 'cognitive.agenda') LIMIT 1`,
  [lease.turnId, lease.sessionId, lease.userId, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind])
  const hinted = result.rows.length === 1
  if (hinted || consumeWaitOutcomes) await client.query(`SELECT "id" FROM "agent_sessions"
    WHERE "id" = $1 AND "userId" = $2 FOR ${hinted ? "UPDATE" : "SHARE"}`, [lease.sessionId, lease.userId])
  return hinted
}
function sameStep(left: PreAgendaStep, right: PreAgendaStep): boolean { return left.id === right.id && left.ordinal === right.ordinal && left.cursor === right.cursor && canonicalJson(left.inputIds) === canonicalJson(right.inputIds) }
export type CommittedAgendaResumeRejection = "step_snapshot_invalid" | "previous_step_invalid" | "previous_closure_invalid" | "previous_receipt_invalid" | "agenda_missing" | "agenda_mismatch" | "steer_conflict" | "successor_start_missing" | "successor_start_ambiguous" | "successor_root_event_invalid" | "successor_start_payload_invalid" | "successor_start_event_changed" | "successor_start_order_invalid" | "predecessor_changed" | "closure_without_predecessor" | "agenda_changed" | "active_work_present" | "model_start_present" | "steer_changed" | "inputs_changed" | "successor_start_changed"
function sameClosure(left: AgendaPredecessor, right: AgendaPredecessor): boolean { return left.agendaId === right.agendaId && left.closeId === right.closeId && left.agendaSequence === right.agendaSequence && left.closedSequence === right.closedSequence && left.receipt === right.receipt
  && left.steer?.id === right.steer?.id && left.steer?.eventId === right.steer?.eventId && left.steer?.itemId === right.steer?.itemId && left.steer?.sequence === right.steer?.sequence && left.wait?.id === right.wait?.id && left.wait?.receipt === right.wait?.receipt }
async function recheckResume(client: QueryClient, data: ResumeData, expectedSteer?: BoundAgendaSteer, allowExpiredPriorRootLease = false): Promise<true | CommittedAgendaResumeRejection> {
  const { scope, latest, previous, closure, agenda } = data
  const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
  await lockTaskGraphScope(client, { ...scope, parentTaskId: scope.rootTaskId, stepId: latest.id, parentAttemptCount: 1,
    turnLeaseOwner: scope.ownerId, turnLeaseVersion: scope.leaseVersion, parentLeaseOwner: scope.ownerId }, true, allowExpiredPriorRootLease ? { allowExpiredPriorRootLease: true } : undefined)
  if (previous) {
    const { readStoredAgendaPredecessor } = await import("./turn-committed-agenda-supersession.js")
    const stored = await readStoredAgendaPredecessor(client, scope, previous.id, latest)
    if (!stored || !closure || !sameStep(stored.step, previous) || !sameClosure(stored.closure, closure)) return "predecessor_changed"
  } else if (closure) return "closure_without_predecessor"
  const steer = await readBoundAgendaSteer(client, scope, latest.cursor)
  const { noCommittedAgendaModelStart } = await import("./turn-committed-agenda-supersession.js")
  if (!await recheckCommittedAgenda(client, scope, latest, agenda)) return "agenda_changed"
  if (!await committedAgendaHasNoActiveWork(client, scope)) return "active_work_present"
  if (!await noCommittedAgendaModelStart(client, scope, latest.id)) return "model_start_present"
  if (expectedSteer ? typeof steer !== "object" || steer.id !== expectedSteer.id || steer.eventId !== expectedSteer.eventId
    || steer.itemId !== expectedSteer.itemId || steer.sequence !== expectedSteer.sequence : steer !== "none") return "steer_changed"
  if (!await hasExactConsumedStepInputs(client, scope, previous, latest, scope.clientMessageId)) return "inputs_changed"
  const start = await readPreAgendaSuccessor(client, scope, previous, latest, closure?.closedSequence ?? 0n,
    agenda.eventId, undefined, closure?.steer ? closure.closeId : undefined)
  return start?.eventId === data.startEventId && start.sequence === data.startSequence && start.profileKey === data.profileKey
    ? true : "successor_start_changed"
}
/** Prepare while owner rows are locked. The returned activation must run only after known COMMIT. */
export async function prepareCommittedAgendaStep(client: QueryClient, scope: ResumeScope, steps: readonly Row[], receipt: CognitiveAgendaReceipt, report?: (reason: CommittedAgendaResumeRejection) => void): Promise<{ proof: PreAgendaStepResume; afterCommit: () => void } | null> {
  const reject = (reason: CommittedAgendaResumeRejection) => { report?.(reason); return null }
  const last = steps.at(-1), older = steps.at(-2), latest = last && parsePreAgendaStep(last, scope.rootTaskId)
  if (!latest || last.status !== "streaming" || steps.slice(0, -1).some(row => row.status === "streaming" || row.ordinal === latest.ordinal)) return reject("step_snapshot_invalid")
  const previous = older && parsePreAgendaStep(older, scope.rootTaskId)
  if (older && !previous) return reject("previous_step_invalid")
  const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
  await lockTaskGraphScope(client, { ...scope, parentTaskId: scope.rootTaskId, stepId: latest.id, parentAttemptCount: 1,
    turnLeaseOwner: scope.ownerId, turnLeaseVersion: scope.leaseVersion, parentLeaseOwner: scope.ownerId }, true, { allowExpiredPriorRootLease: true })
  const stored = previous && await (await import("./turn-committed-agenda-supersession.js")).readStoredAgendaPredecessor(client, scope, previous.id, latest)
  if (previous && (!stored || !sameStep(stored.step, previous))) return reject("previous_closure_invalid")
  const closure = stored?.closure
  if (previous && (previous.ordinal >= latest.ordinal || (closure?.steer && !latest.inputIds.includes(closure.steer.id)))) return reject("previous_closure_invalid")
  let prior: CognitiveAgendaReceipt | undefined
  if (previous && closure) { try { prior = parseCognitiveAgendaReceipt(JSON.parse(closure.receipt) as unknown,
    { ...scope, taskId: scope.rootTaskId, stepId: previous.id }) ?? undefined } catch { return reject("previous_receipt_invalid") }
    if (!prior?.resumeFence || prior.resumeFence.inputThroughSequence !== previous.cursor.toString()
      || canonicalJson(prior.resumeFence.consumedInputIds) !== canonicalJson(previous.inputIds)) return reject("previous_receipt_invalid") }
  const found = await readStoredInputBoundStepAgenda(client, scope, latest)
  const agenda = found && Object.freeze({ ...found, ...(prior ? { previousGoalRevision: prior.goalRevision } : {}) })
  if (!agenda) return reject("agenda_missing"); if (agenda.receiptJson !== canonicalJson(receipt)) return reject("agenda_mismatch")
  const preparationSteer = await readBoundAgendaSteer(client, scope, latest.cursor)
  const start = preparationSteer === "conflict" ? null : await readPreAgendaSuccessor(client, scope, previous || undefined, latest,
    closure?.closedSequence ?? 0n, agenda.eventId, undefined, closure?.steer ? closure.closeId : undefined, reason => {
      report?.(reason === "missing" ? "successor_start_missing" : reason === "ambiguous" ? "successor_start_ambiguous"
        : reason === "root_event_invalid" ? "successor_root_event_invalid" : "successor_start_payload_invalid")
    })
  if (preparationSteer === "conflict") return reject("steer_conflict")
  if (!start) return reject("successor_start_missing")
  if (start.eventId !== agenda.startEventId) return reject("successor_start_event_changed")
  if (start.sequence >= agenda.sequence) return reject("successor_start_order_invalid")
  const data: ResumeData = { scope: Object.freeze({ ...scope }), latest: Object.freeze({ ...latest, inputIds: Object.freeze([...latest.inputIds]) }),
    ...(previous ? { previous: Object.freeze({ ...previous, inputIds: Object.freeze([...previous.inputIds]) }) } : {}), ...(closure ? { closure: freezeReceipt(closure) } : {}),
    ...(typeof preparationSteer === "object" ? { retirementSteer: preparationSteer } : {}),
    agenda, profileKey: start.profileKey, startEventId: start.eventId, startSequence: start.sequence }
  const resumeCheck = await recheckResume(client, data, typeof preparationSteer === "object" ? preparationSteer : undefined, true)
  if (resumeCheck !== true) return reject(resumeCheck)
  const proof = Object.freeze({ stepId: latest.id, ordinal: latest.ordinal, attempt: 1 as const, inputThroughSequence: latest.cursor,
    consumedInputIds: Object.freeze([...latest.inputIds]), priorConsumedInputIds: Object.freeze([...(previous?.inputIds ?? [])]), startEventId: start.eventId,
    committedAgenda: agenda, ...(prior ? { previousReceipt: freezeReceipt(prior) } : {}) })
  pendingProofs.set(proof, data)
  return { proof, afterCommit: () => { const bound = pendingProofs.get(proof); pendingProofs.delete(proof); if (bound) { retirementProofs.set(proof, bound); if (!bound.retirementSteer) activeProofs.set(proof, bound) } } }
}
/** A later steer is only a nomination until the exact committed proof is rechecked under the same locks. */
export async function resolveCommittedAgendaRetirement(client: QueryClient, proof: PreAgendaStepResume, owner: ExecutionOwnerFence) {
  const data = retirementProofs.get(proof)
  if (!data || !exactPreAgendaOwner(data.scope, owner)) return null
  const steer = data.retirementSteer ?? await readBoundAgendaSteer(client, data.scope, data.latest.cursor)
  if (typeof steer !== "object" || await recheckResume(client, data, steer) !== true) return null
  return { step: data.latest, agenda: data.agenda, steer }
}
export function revokeCommittedAgendaProof(proof: PreAgendaStepResume): void { retirementProofs.delete(proof); activeProofs.delete(proof); modelProofs.delete(proof) }
export async function admitPreAgendaStep(client: QueryClient, proof: PreAgendaStepResume, owner: ExecutionOwnerFence, profile: unknown): Promise<false | { afterCommit: () => void }> {
  const data = activeProofs.get(proof)
  activeProofs.delete(proof)
  if (!data || !exactPreAgendaOwner(data.scope, owner) || preAgendaProfileKey(profile) !== data.profileKey) return false
  if (await recheckResume(client, data) !== true) return false
  let activated = false
  return { afterCommit: () => { if (!activated) { activated = true; modelProofs.set(proof, data) } } }
}

export async function admitCommittedAgendaModelStart(client: QueryClient, proof: PreAgendaStepResume, event: TurnEngineEventInput): Promise<void> {
  const data = modelProofs.get(proof)
  modelProofs.delete(proof)
  const body = object(event.payload)
  let profile: Row
  try { profile = data ? object(JSON.parse(data.profileKey) as unknown) : {} } catch { throw new Error("committed_agenda_model_start_invalid") }
  if (!data || !exactPreAgendaOwner(data.scope, event.owner) || event.type !== "model.started" || event.itemId !== null
    || event.actor !== undefined || event.correlationId !== data.latest.id || event.causationId !== data.agenda.eventId
    || Object.keys(body).sort().join(",") !== "model,provider,taskId" || body.taskId !== data.scope.rootTaskId
    || body.provider !== profile.provider || body.model !== profile.model
    || event.idempotencyKey !== `turn:${data.scope.turnId}:event:model-started:${data.latest.id}`) throw new Error("committed_agenda_model_start_invalid")
  if (await recheckResume(client, data) !== true) throw new Error("committed_agenda_model_start_invalid")
}

import type pg from "pg"
import { canonicalJson } from "@jobcopilot/shared"
import { objectiveProgressSnapshotFromContext } from "../context/task-graph-objective-progress-delta.js"
import { TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID } from "../context/task-graph-objective-progress.js"
import { buildCognitiveAgendaStepReceipt, rebuildUnprojectedAgendaForResume } from "./cognitive-agenda-progress-delta.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION, cognitiveAgendaReceiptIdempotencyKey,
  parseCognitiveAgendaReceipt, type CognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { ownedPreAgendaRootEvent, preAgendaSequence, type PreAgendaScope, type PreAgendaStep } from "./turn-pre-agenda-resume.js"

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
    || payload(event).stepId === step.id || event.idempotencyKey === "turn:" + scope.turnId + ":event:" + key))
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
    || event.idempotencyKey === "turn:" + scope.turnId + ":event:" + key))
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
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $4
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND (event."taskId" IS NULL OR event."taskId" = $3)
      AND event."type" = 'cognitive.agenda' AND (event."correlationId" = $5
        OR COALESCE(event."payload"->'payload', event."payload")->>'stepId' = $5 OR event."idempotencyKey" = $6)
    ORDER BY event."sequence" LIMIT 2`, [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, step.id,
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
  const stored = parseCognitiveAgendaReceipt(JSON.parse(expected.receiptJson) as unknown, scope)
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
  if (stored.schemaVersion !== current.schemaVersion || stored.goalRevision !== current.goalRevision
    || stored.planRevision !== current.planRevision) return null
  if (stored.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION && current.schemaVersion === COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION
    && canonicalJson(stored.objectiveProgressSnapshot) !== canonicalJson(current.objectiveProgressSnapshot)) return null
  return stored
}

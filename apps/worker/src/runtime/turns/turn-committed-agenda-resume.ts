import type pg from "pg"
import { canonicalJson } from "@jobcopilot/shared"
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

export function readCommittedAgenda(events: readonly Row[], scope: PreAgendaScope, step: PreAgendaStep): CommittedAgendaResume | null {
  const key = cognitiveAgendaReceiptIdempotencyKey(step.id)
  if (!key) return null
  const matching = events.filter(event => event.type === COGNITIVE_AGENDA_EVENT_TYPE && (event.correlationId === step.id
    || payload(event).stepId === step.id || event.idempotencyKey === "turn:" + scope.turnId + ":event:" + key))
  const event = matching[0]
  if (matching.length !== 1 || !event || event.userId !== scope.userId || !ownedPreAgendaRootEvent(event, scope, step.id, key)
    || typeof event.id !== "string" || typeof event.causationId !== "string" || !event.causationId.trim()) return null
  const sequence = preAgendaSequence(event.sequence)
  const receipt = parseCognitiveAgendaReceipt(payload(event), { ...scope, taskId: scope.rootTaskId, stepId: step.id })
  if (sequence === null || !receipt || receipt.schemaVersion !== COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION
    || receipt.resumeFence?.inputThroughSequence !== step.cursor.toString()
    || canonicalJson(receipt.resumeFence.consumedInputIds) !== canonicalJson(step.inputIds)) return null
  return Object.freeze({ eventId: event.id, startEventId: event.causationId, sequence, receiptJson: canonicalJson(receipt) })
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

export async function recheckCommittedAgenda(client: QueryClient, scope: PreAgendaScope, step: PreAgendaStep, expected: CommittedAgendaResume): Promise<boolean> {
  const result = await client.query<Row>(`SELECT event."id", event."actor", event."sessionId", event."turnId", event."taskId", event."itemId",
    event."sequence", event."type", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $4
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND (event."taskId" IS NULL OR event."taskId" = $3)
      AND event."type" = 'cognitive.agenda' AND (event."correlationId" = $5
        OR COALESCE(event."payload"->'payload', event."payload")->>'stepId' = $5 OR event."idempotencyKey" = $6)
    ORDER BY event."sequence" LIMIT 2`, [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, step.id,
    "turn:" + scope.turnId + ":event:" + cognitiveAgendaReceiptIdempotencyKey(step.id)])
  const current = readCommittedAgenda(result.rows, scope, step)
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

/** A queued follow-up belongs to a later Turn. Only an unrepresented steer supersedes this request. */
export async function hasNewerCommittedAgendaSteer(client: QueryClient, scope: PreAgendaScope, cursor: bigint): Promise<boolean> {
  const result = await client.query<Row>(`SELECT "id" FROM "agent_inputs"
    WHERE "sessionId" = $1 AND "userId" = $2 AND "targetTurnId" = $3 AND "acceptedSequence" > $4
      AND "delivery" = 'steer' AND "status" IN ('accepted', 'queued')
      AND "consumedByStepId" IS NULL AND "consumedAt" IS NULL AND "cancelledAt" IS NULL LIMIT 1`,
  [scope.sessionId, scope.userId, scope.turnId, cursor.toString()])
  return result.rows.length !== 0
}

export function committedAgendaReceipt(
  expected: CommittedAgendaResume, computed: CognitiveAgendaReceipt, context: { sessionId: string; turnId: string; taskId: string; stepId: string },
): CognitiveAgendaReceipt | null {
  const stored = parseCognitiveAgendaReceipt(JSON.parse(expected.receiptJson) as unknown, context)
  return stored && stored.goalRevision === computed.goalRevision && stored.planRevision === computed.planRevision ? stored : null
}

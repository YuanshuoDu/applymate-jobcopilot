import type pg from "pg"
import { OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { canonicalJson, redactSensitiveText } from "@jobcopilot/shared"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { STEERING_MARKER_EVENT_TYPE, STEERING_MARKER_SCHEMA_VERSION } from "../context/steering-marker.js"

type Row = Record<string, unknown>
export type PreAgendaScope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
export type PreAgendaStep = Readonly<{ id: string; ordinal: number; cursor: bigint; inputIds: readonly string[] }>
export function exactPreAgendaOwner(scope: PreAgendaScope & { ownerId: string; leaseVersion: number }, owner: ExecutionOwnerFence): boolean {
  return owner.kind === "turn" && owner.userId === scope.userId && owner.sessionId === scope.sessionId && owner.turnId === scope.turnId
    && owner.rootTaskId === scope.rootTaskId && owner.taskId === scope.rootTaskId && owner.ownerId === scope.ownerId && owner.leaseVersion === scope.leaseVersion
}
export const SUPERSEDED_AGENDA_STEP_REASON = "agenda_superseded_by_steer"
type QueryClient = Pick<pg.PoolClient, "query">
const PRE_AGENDA_CONTEXT_EVENT = `later."actor" = 'orchestrator' AND later."taskId" = $3 AND later."itemId" IS NULL AND later."correlationId" = $3 AND later."causationId" IS NULL AND ((
  later."type" = 'agent.plan.root_task_history_session_authorization' AND later."idempotencyKey" = 'root-task-history-session-authorization:' || $1 || ':v1' AND later."id" = 'agent-root-task-history-' || encode(pg_catalog.sha256(pg_catalog.convert_to(later."idempotencyKey", 'UTF8')), 'hex')
  AND CASE WHEN jsonb_typeof(later."payload") = 'object' THEN (SELECT COUNT(*) = 6 FROM jsonb_object_keys(later."payload")) ELSE FALSE END AND later."payload" - ARRAY['schemaVersion','sessionId','userId','consentVersion','consentEnabled','gateEnabledAtCapture'] = '{}'::jsonb
  AND later."payload"->>'schemaVersion' = 'agent-harness.v2.root-task-history-session-authorization.v1' AND later."payload"->>'sessionId' = $1 AND later."payload"->>'userId' = $14 AND jsonb_typeof(later."payload"->'consentEnabled') = 'boolean' AND jsonb_typeof(later."payload"->'gateEnabledAtCapture') = 'boolean'
  AND jsonb_typeof(later."payload"->'consentVersion') = 'number')
  OR (later."type" = 'agent.plan.objective_planning_persona_snapshot' AND later."idempotencyKey" = 'objective-planning-persona-snapshot:' || $1 || ':v1' AND later."id" = 'agent-objective-planning-persona-' || encode(pg_catalog.sha256(pg_catalog.convert_to(later."idempotencyKey", 'UTF8')), 'hex')
  AND CASE WHEN jsonb_typeof(later."payload") = 'object' THEN (SELECT COUNT(*) = 7 FROM jsonb_object_keys(later."payload")) ELSE FALSE END AND later."payload" - ARRAY['schemaVersion','status','purpose','factCount','canonicalUtf8Bytes','digest','projection'] = '{}'::jsonb
  AND later."payload"->>'schemaVersion' = 'applymate.objective-planning-persona.v1' AND later."payload"->>'status' = 'accepted' AND later."payload"->>'purpose' = 'objective_planning'
  AND jsonb_typeof(later."payload"->'factCount') = 'number' AND jsonb_typeof(later."payload"->'canonicalUtf8Bytes') = 'number' AND later."payload"->>'digest' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(later."payload"->'projection') = 'object'))
  AND EXISTS (SELECT 1 FROM "agent_outbox" AS context_outbox WHERE context_outbox."id" = 'agent-outbox-' || later."id" AND context_outbox."topic" = 'agent.events' AND context_outbox."aggregateId" = later."sessionId" AND context_outbox."idempotencyKey" = 'agent-event:' || later."id" AND context_outbox."payload" = jsonb_build_object('eventId',later."id",'sessionId',later."sessionId",'turnId',later."turnId",'taskId',later."taskId",'itemId',NULL,'sequence',later."sequence"::text,'type',later."type",'actor',later."actor",'correlationId',later."correlationId",'causationId',later."causationId",'idempotencyKey',later."idempotencyKey",'payload',later."payload"'))`

function object(value: unknown): Row { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {} }
export function preAgendaProfileKey(value: unknown): string | null {
  const profile = object(value)
  if (!identifier(profile.provider) || !identifier(profile.model)) return null
  try { return canonicalJson(profile) } catch { return null }
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
}
export function preAgendaSequence(value: unknown): bigint | null {
  if (typeof value !== "bigint" && (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value))) return null
  const parsed = BigInt(value)
  return parsed >= 0n && parsed <= 9_223_372_036_854_775_807n ? parsed : null
}
export function parsePreAgendaStep(row: Row, rootTaskId: string): PreAgendaStep | null {
  const cursor = preAgendaSequence(row.inputThroughSequence), inputIds: unknown = row.consumedInputIds
  if (row.taskId !== rootTaskId || !identifier(row.id) || row.attempt !== 1 || typeof row.ordinal !== "number"
    || !Number.isSafeInteger(row.ordinal) || row.ordinal < 0 || cursor === null
    || !Array.isArray(inputIds) || inputIds.length > 256 || !inputIds.every(identifier) || new Set(inputIds).size !== inputIds.length) return null
  return { id: row.id, ordinal: row.ordinal, cursor, inputIds }
}
export function ownedPreAgendaRootEvent(event: Row, scope: PreAgendaScope, stepId: string, key: string): boolean {
  return identifier(event.id) && event.sessionId === scope.sessionId && event.turnId === scope.turnId && event.taskId === scope.rootTaskId
    && event.actor === "orchestrator" && event.itemId === null && event.correlationId === stepId
    && event.idempotencyKey === "turn:" + scope.turnId + ":event:" + key
}
export type PreAgendaSuccessorRejection = "missing" | "ambiguous" | "root_event_invalid" | "payload_invalid"
export async function readPreAgendaSuccessor(client: QueryClient, scope: PreAgendaScope, previous: PreAgendaStep | undefined,
  latest: PreAgendaStep, closed: bigint, committedAgendaId?: string, retirement?: { eventId: string; sequence: bigint },
  startCause?: string, report?: (reason: PreAgendaSuccessorRejection) => void) {
  const startKey = "step-started:" + latest.id
  // Check the whole successor window, including effects whose correlation is a call or wait rather than the Step.
  const result = await client.query<Row>(`
    SELECT started."id", started."actor", started."sessionId", started."turnId", started."taskId", started."itemId",
           started."sequence", started."correlationId", started."idempotencyKey", started."payload", step."modelProfileSnapshot"
    FROM "agent_steps" AS step JOIN "agent_events" AS started
      ON started."sessionId" = step."sessionId" AND started."turnId" = step."turnId"
      AND started."type" = 'step.started' AND (started."correlationId" = step."id" OR started."idempotencyKey" = $9)
    WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."taskId" = $3 AND step."id" = $4
      AND step."ordinal" = $5 AND step."attempt" = 1
      AND (($16::text IS NULL AND step."status" = 'streaming' AND step."completedAt" IS NULL AND step."errorCode" IS NULL)
        OR ($16::text IS NOT NULL AND step."status" = 'interrupted' AND step."completedAt" IS NOT NULL
          AND step."errorCode" = '${SUPERSEDED_AGENDA_STEP_REASON}'))
      AND step."inputThroughSequence" = $6 AND step."consumedInputIds" = $7::jsonb
      AND step."startedAt" IS NOT NULL AND step."finishReason" IS NULL
      AND step."providerResponseId" IS NULL AND step."providerConversationId" IS NULL
      AND step."inputTokens" = 0 AND step."outputTokens" = 0 AND step."estimatedCostUsd" = 0
      AND started."sequence" > $8
      AND ($18::text IS NULL OR started."causationId" = $18)
      AND ($16::text IS NOT NULL OR NOT EXISTS (SELECT 1 FROM "agent_steps" AS other
        WHERE other."sessionId" = $1 AND other."turnId" = $2 AND (other."taskId" IS NULL OR other."taskId" = $3)
          AND other."id" <> $4 AND other."id" IS DISTINCT FROM $11::text
          AND (other."ordinal" >= $10 OR ($15::text IS NOT NULL AND other."status" = 'streaming'))))
      AND NOT EXISTS (SELECT 1 FROM "agent_items" AS item
        WHERE item."sessionId" = $1 AND item."turnId" = $2 AND item."stepId" = $4)
      AND NOT EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait
        WHERE wait."sessionId" = $1 AND wait."turnId" = $2 AND wait."stepId" = $4)
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS later
        WHERE later."sessionId" = $1 AND later."turnId" = $2 AND later."id" <> started."id"
        AND later."id" IS DISTINCT FROM $15::text AND later."id" IS DISTINCT FROM $16::text
        AND (later."correlationId" = $4 OR later."payload"->>'stepId' = $4 OR later."payload"->'payload'->>'stepId' = $4 OR
          (later."type" = 'model.started' AND later."idempotencyKey" = 'turn:' || $2 || ':event:model-started:' || $4) OR
          ($15::text IS NOT NULL AND (later."causationId" = started."id" OR later."causationId" = $15)) OR
          (later."sequence" > CASE WHEN $15::text IS NULL THEN $8 ELSE started."sequence" END
            AND ($17::bigint IS NULL OR later."sequence" < $17)
            AND (later."taskId" IS NULL OR later."taskId" = $3) AND
            ((later."actor" = 'user' AND later."correlationId" = $2 AND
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
                      ~ '^(0|[1-9][0-9]{0,9})$')))) OR (later."type" = '${STEERING_MARKER_EVENT_TYPE}' AND later."actor" = 'system'
              AND later."taskId" = $3 AND later."itemId" IS NULL AND later."correlationId" = $2 AND later."causationId" IS NULL AND later."id" = 'steering-marker-event:' || later."idempotencyKey" AND later."idempotencyKey" = 'steering-marker:' || $1 || ':' || $2 || ':' || (later."payload"->>'inputId') AND later."payload"->>'idempotencyKey' = later."idempotencyKey" AND jsonb_typeof(later."payload"->'acceptedSequence') = 'string'
              AND CASE WHEN jsonb_typeof(later."payload") = 'object' THEN (SELECT COUNT(*) = 13 FROM jsonb_object_keys(later."payload")) ELSE FALSE END AND later."payload" - ARRAY['schemaVersion','kind','status','sessionId','turnId','taskId','stepId','inputId','idempotencyKey','obligationId','goalRevision','planRevision','acceptedSequence'] = '{}'::jsonb
              AND later."payload"->>'schemaVersion' = '${STEERING_MARKER_SCHEMA_VERSION}' AND later."payload"->>'kind' = 'observed' AND later."payload"->>'status' = 'observed' AND later."payload"->>'sessionId' = $1 AND later."payload"->>'turnId' = $2
              AND later."payload"->>'taskId' = $3 AND later."payload"->>'stepId' = $4 AND ($7::jsonb @> jsonb_build_array(later."payload"->>'inputId')) AND EXISTS (
                SELECT 1 FROM "agent_inputs" AS marker_input WHERE marker_input."id" = later."payload"->>'inputId' AND marker_input."sessionId" = $1
                  AND marker_input."targetTurnId" = $2 AND marker_input."userId" = $14
                  AND marker_input."delivery" = 'steer' AND marker_input."status" = 'consumed' AND marker_input."consumedByStepId" = $4
                  AND marker_input."consumedAt" IS NOT NULL AND marker_input."cancelledAt" IS NULL
                  AND marker_input."acceptedSequence"::text = later."payload"->>'acceptedSequence'
                   AND marker_input."acceptedSequence" <= $6::bigint AND later."sequence" > marker_input."acceptedSequence")) OR (${PRE_AGENDA_CONTEXT_EVENT})) IS NOT TRUE)))
    LIMIT 2`, [
    scope.sessionId, scope.turnId, scope.rootTaskId, latest.id, latest.ordinal, latest.cursor.toString(),
    JSON.stringify(latest.inputIds), closed.toString(), "turn:" + scope.turnId + ":event:" + startKey,
    previous?.ordinal ?? 0, previous?.id ?? null, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE,
    OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, scope.userId, committedAgendaId ?? null,
    retirement?.eventId ?? null, retirement?.sequence.toString() ?? null, startCause ?? null,
  ])
  const start = result.rows[0]
  if (!start) { report?.("missing"); return null }
  if (result.rows.length !== 1) { report?.("ambiguous"); return null }
  if (!ownedPreAgendaRootEvent(start, scope, latest.id, startKey)) { report?.("root_event_invalid"); return null }
  const startSequence = preAgendaSequence(start.sequence), payload = object(start.payload), profileKey = preAgendaProfileKey(start.modelProfileSnapshot)
  if (typeof start.id !== "string" || startSequence === null || startSequence <= closed || profileKey === null
    || Object.keys(payload).sort().join(",") !== "ordinal,stepId,taskId" || payload.stepId !== latest.id
    || payload.ordinal !== latest.ordinal || payload.taskId !== scope.rootTaskId) { report?.("payload_invalid"); return null }
  return { eventId: start.id, sequence: startSequence, profileKey }
}
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const INPUT_ACCEPTANCE = `
    SELECT input."id", input."userId", input."sessionId", input."targetTurnId", input."delivery", input."status",
           input."consumedByStepId", input."consumedAt", input."cancelledAt", input."acceptedSequence", input."clientMessageId",
           accepted."id" AS "acceptedEventId", message."id" AS "acceptedItemId", accepted."payload" AS "acceptedPayload",
           (input."consumedAt" IS NOT NULL AND input."cancelledAt" IS NULL) AS "liveConsumption",
           (SELECT source_step."ordinal" FROM "agent_steps" AS source_step
             JOIN "agent_turns" AS source_turn ON source_turn."id" = source_step."turnId" AND source_turn."sessionId" = source_step."sessionId"
               AND source_turn."userId" = input."userId" AND source_turn."rootTaskId" = source_step."taskId"
             JOIN "agent_sessions" AS source_session ON source_session."id" = source_turn."sessionId" AND source_session."userId" = input."userId"
             WHERE source_step."id" = input."consumedByStepId" AND source_step."sessionId" = input."sessionId"
               AND source_step."turnId" = input."targetTurnId" LIMIT 1) AS "consumingRootStepOrdinal",
           EXISTS (SELECT 1 FROM "agent_turns" AS origin WHERE origin."id" = input."targetTurnId"
             AND origin."sessionId" = input."sessionId" AND origin."userId" = input."userId"
             AND origin."input"->>'clientMessageId' = input."clientMessageId"
             AND origin."input"->'content' = input."content") AS "originalContentMatches",
           (accepted."type" = 'input.accepted' AND accepted."actor" = 'user' AND accepted."taskId" IS NULL
             AND accepted."correlationId" = $2 AND accepted."causationId" IS NULL
             AND accepted."idempotencyKey" = 'agent-command:' || input."clientMessageId"
             AND message."type" = 'user_message' AND message."status" = 'completed'
             AND message."stepId" IS NULL AND message."taskId" IS NULL
             AND message."content"->>'clientMessageId' = input."clientMessageId" AND message."content"->>'source' = 'user'
             AND message."content"->>'disposition' = accepted."payload"->>'disposition'
             AND jsonb_typeof(message."content"->'parts') = 'array'
             AND message."content" - ARRAY['clientMessageId', 'disposition', 'parts', 'source'] = '{}'::jsonb
             AND message."content"->'parts' = input."content") AS "acceptedUserMessage"
    FROM "agent_inputs" AS input LEFT JOIN "agent_events" AS accepted
      ON accepted."sessionId" = input."sessionId" AND accepted."turnId" = input."targetTurnId"
      AND accepted."sequence" = input."acceptedSequence"
    LEFT JOIN "agent_items" AS message ON message."id" = accepted."itemId"
      AND message."sessionId" = input."sessionId" AND message."turnId" = input."targetTurnId"
    WHERE input."sessionId" = $1 AND input."targetTurnId" = $2 AND input."userId" = $3`
function isOwnedAcceptedUserInput(input: Row, scope: PreAgendaScope): boolean {
  const body = object(input.acceptedPayload)
  return identifier(input.id) && identifier(input.clientMessageId) && input.sessionId === scope.sessionId
    && input.targetTurnId === scope.turnId && input.userId === scope.userId && input.acceptedUserMessage === true
    && Object.keys(body).sort().join(",") === "clientMessageId,delivery,disposition,inputId,source"
    && body.delivery === input.delivery && body.source === "user" && identifier(body.disposition)
    && body.clientMessageId === redactSensitiveText(input.clientMessageId)
    && (body.inputId === input.id || (UUID.test(input.id) && body.inputId === redactSensitiveText(input.id)))
}
export async function hasExactConsumedStepInputs(client: QueryClient, scope: PreAgendaScope, previous: PreAgendaStep | undefined,
  latest: PreAgendaStep, firstClientMessageId?: string): Promise<boolean> {
  const result = await client.query<Row>(`${INPUT_ACCEPTANCE}
      AND (input."consumedByStepId" = $4 OR input."id" = ANY($5::text[]))
    ORDER BY input."acceptedSequence", input."id" LIMIT $6`, [
    scope.sessionId, scope.turnId, scope.userId, latest.id, latest.inputIds, latest.inputIds.length + 1,
  ])
  if (result.rows.length !== latest.inputIds.length) return false
  let cursor = previous?.cursor ?? 0n, hasInitialInput = false
  for (const [index, input] of result.rows.entries()) {
    const accepted = preAgendaSequence(input.acceptedSequence), payload = object(input.acceptedPayload)
    const originalFollowUp = firstClientMessageId !== undefined && input.delivery === "follow_up"
      && input.clientMessageId === firstClientMessageId && payload.disposition === "started" && input.originalContentMatches === true
    const initial = !previous && index === 0 && originalFollowUp
    const consumingRootStepOrdinal = input.consumingRootStepOrdinal
    const inherited = !!previous && index === 0 && originalFollowUp && typeof input.id === "string"
      && previous.inputIds.includes(input.id) && accepted !== null && accepted <= previous.cursor
      && typeof consumingRootStepOrdinal === "number" && Number.isSafeInteger(consumingRootStepOrdinal)
      && consumingRootStepOrdinal >= 0 && consumingRootStepOrdinal <= previous.ordinal && consumingRootStepOrdinal < latest.ordinal
    if (input.id !== latest.inputIds[index] || !isOwnedAcceptedUserInput(input, scope)
      || (!initial && !inherited && input.delivery !== "steer") || input.status !== "consumed" || input.liveConsumption !== true
      || accepted === null || (!inherited && input.consumedByStepId !== latest.id) || (!inherited && accepted <= cursor)) return false
    if (inherited) continue
    cursor = accepted
    hasInitialInput ||= initial
  }
  return cursor === latest.cursor && (previous !== undefined || hasInitialInput)
}

export type BoundAgendaSteer = Readonly<{ id: string; eventId: string; itemId: string; sequence: bigint }>
type SteerScope = { eventId: string; closedBefore: bigint; successor?: PreAgendaStep }
/** Reuse the same authenticated input/event/message join as the consumed checkpoint proof. */
export async function readBoundAgendaSteer(client: QueryClient, scope: PreAgendaScope, cursor: bigint, replay?: SteerScope):
  Promise<BoundAgendaSteer | "none" | "conflict"> {
  // Web currently admits at most 128 unresolved steering inputs. Refuse an incomplete projection.
  const rows = (await client.query<Row>(`${INPUT_ACCEPTANCE}
    AND input."delivery" = 'steer' AND input."acceptedSequence" > $4
    AND (CASE WHEN $5::text IS NULL THEN input."status" IN ('accepted', 'queued', 'consumed') AND input."cancelledAt" IS NULL
      ELSE accepted."id" = $5 END)
    ORDER BY input."acceptedSequence", input."id" LIMIT 129`,
  [scope.sessionId, scope.turnId, scope.userId, cursor.toString(), replay?.eventId ?? null])).rows
  if (!rows.length) return replay ? "conflict" : "none"
  if (rows.length >= 129 || (replay && rows.length !== 1)) return "conflict"
  let through = cursor
  let earliest: BoundAgendaSteer | undefined
  for (const row of rows) {
    const sequence = preAgendaSequence(row.acceptedSequence)
    const pending = row.status === "accepted" && row.consumedByStepId === null && row.consumedAt === null
    const successor = replay?.successor
    const consumed = successor && row.status === "consumed" && row.liveConsumption === true
      && row.consumedByStepId === successor.id && typeof row.id === "string" && successor.inputIds.includes(row.id)
    if (!isOwnedAcceptedUserInput(row, scope) || row.delivery !== "steer" || object(row.acceptedPayload).disposition !== "steered"
      || !identifier(row.id) || !identifier(row.acceptedEventId) || !identifier(row.acceptedItemId) || row.cancelledAt !== null
      || sequence === null || sequence <= through || (replay && (row.acceptedEventId !== replay.eventId || sequence >= replay.closedBefore))
      || (!pending && (!consumed || sequence > successor.cursor))) return "conflict"
    through = sequence
    earliest ??= Object.freeze({ id: row.id, eventId: row.acceptedEventId, itemId: row.acceptedItemId, sequence })
  }
  return earliest ?? "conflict"
}

export async function hasUnconsumedPreAgendaWait(client: QueryClient, scope: PreAgendaScope): Promise<boolean> {
  const wait = await client.query<Row>(`SELECT wait."id" FROM "agent_wait_conditions" AS wait
    JOIN "agent_steps" AS step ON step."id" = wait."stepId" AND step."sessionId" = wait."sessionId" AND step."turnId" = wait."turnId"
    WHERE wait."userId" = $1 AND wait."sessionId" = $2 AND wait."turnId" = $3 AND wait."parentTaskId" = $4
      AND wait."status" IN ('ready', 'timed_out', 'interrupted') AND wait."suspendedAt" IS NOT NULL AND wait."consumedAt" IS NULL
      AND (step."taskId" IS NULL OR step."taskId" = $4) AND step."status" = 'waiting_for_tool' AND step."attempt" = 1 LIMIT 1`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId])
  return wait.rows.length > 0
}

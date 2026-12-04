import type pg from "pg"
import { OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { rootTaskHistorySessionAuthorizationEventId, type PreAgendaStep } from "./turn-pre-agenda-resume.js"

export const PRE_AGENDA_START_DIAGNOSTICS = [
  "step_start_diag_scope_unavailable", "step_start_diag_step_missing", "step_start_diag_step_state",
  "step_start_diag_step_item", "step_start_diag_step_wait", "step_start_diag_sibling_step",
  "step_start_diag_start_absent", "step_start_diag_start_wrong_type", "step_start_diag_start_ambiguous",
  "step_start_diag_start_identity", "step_start_diag_start_boundary", "step_start_diag_start_payload",
  "step_start_diag_start_profile", "step_start_diag_direct_effect", "step_start_diag_causal_effect",
  "step_start_diag_post_boundary_event", "step_start_diag_post_boundary_session_authorization_present",
  "step_start_diag_unclassified", "step_start_diag_unavailable",
  "step_start_diag_agenda_linkage", "step_start_diag_agenda_order",
  "step_start_diag_sibling_single", "step_start_diag_sibling_multiple", "step_start_diag_sibling_root", "step_start_diag_sibling_unscoped",
  "step_start_diag_sibling_before_prior", "step_start_diag_sibling_at_prior", "step_start_diag_sibling_after_prior",
  "step_start_diag_sibling_first_attempt", "step_start_diag_sibling_other_attempt", "step_start_diag_sibling_streaming", "step_start_diag_sibling_nonstreaming",
] as const
export type PreAgendaStartDiagnostic = typeof PRE_AGENDA_START_DIAGNOSTICS[number]
type QueryClient = Pick<pg.PoolClient, "query">
type DiagnosticInput = Readonly<{
  client: QueryClient; owner: TurnExecutionOwnerFence; previous?: PreAgendaStep; latest: PreAgendaStep
  closed: bigint; committedAgendaId?: string; retirement?: { eventId: string; sequence: bigint }; startCause?: string
}>
type DiagnosticRow = Record<string, unknown>

const SQL = `WITH current_step AS (
  SELECT step.* FROM "agent_steps" AS step
  WHERE step."sessionId"=$1 AND step."turnId"=$2 AND step."taskId"=$4 AND step."id"=$7
), linked_events AS (
  SELECT event.* FROM "agent_events" AS event
  WHERE event."sessionId"=$1 AND event."turnId"=$2
    AND (event."correlationId"=$7 OR event."idempotencyKey"=$12)
), starts AS (
  SELECT event.* FROM linked_events AS event WHERE event."type"='step.started'
), one_start AS (SELECT * FROM starts ORDER BY "sequence", "id" LIMIT 1), sibling_steps AS (
  SELECT other."taskId", other."ordinal", other."attempt", other."status" FROM "agent_steps" AS other
  WHERE other."sessionId"=$1 AND other."turnId"=$2 AND (other."taskId" IS NULL OR other."taskId"=$4)
    AND other."id"<>$7 AND other."id" IS DISTINCT FROM $14::text
    AND (other."ordinal">=$13 OR ($15::text IS NOT NULL AND other."status"='streaming'))
)
SELECT
  EXISTS (SELECT 1 FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
      AND root."turnId"=turn."id" AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL
    WHERE turn."sessionId"=$1 AND turn."id"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4
      AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."status"='in_progress'
      AND turn."leaseExpiresAt">clock_timestamp() AND session."status" NOT IN ('aborted','archived')
      AND root."role"='orchestrator' AND root."taskType"='root' AND root."status"='running'
      AND root."leaseOwner"=$5 AND root."attemptCount"=1
      AND root."interruptRequestedAt" IS NULL AND root."leaseExpiresAt">clock_timestamp()) AS "scope_valid",
  EXISTS (SELECT 1 FROM current_step) AS "step_present",
  EXISTS (SELECT 1 FROM current_step AS step WHERE step."ordinal"=$8 AND step."attempt"=1
    AND (($16::text IS NULL AND step."status"='streaming' AND step."completedAt" IS NULL AND step."errorCode" IS NULL)
      OR ($16::text IS NOT NULL AND step."status"='interrupted' AND step."completedAt" IS NOT NULL
        AND step."errorCode"='agenda_superseded_by_steer'))
    AND step."inputThroughSequence"=$9::bigint AND step."consumedInputIds"=$10::jsonb
    AND step."startedAt" IS NOT NULL AND step."finishReason" IS NULL
    AND step."providerResponseId" IS NULL AND step."providerConversationId" IS NULL
    AND step."inputTokens"=0 AND step."outputTokens"=0 AND step."estimatedCostUsd"=0) AS "step_valid",
  EXISTS (SELECT 1 FROM "agent_items" AS item WHERE item."sessionId"=$1 AND item."turnId"=$2 AND item."stepId"=$7) AS "step_item",
  EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait WHERE wait."sessionId"=$1 AND wait."turnId"=$2 AND wait."stepId"=$7) AS "step_wait",
  EXISTS (SELECT 1 FROM sibling_steps) AS "sibling_step",
  (SELECT count(*)>1 FROM sibling_steps) AS "sibling_multiple",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "taskId"=$4) AS "sibling_root",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "taskId" IS NULL) AS "sibling_unscoped",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "ordinal"<$13) AS "sibling_before_prior",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "ordinal"=$13) AS "sibling_at_prior",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "ordinal">$13) AS "sibling_after_prior",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "attempt"=1) AS "sibling_first_attempt",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "attempt"<>1) AS "sibling_other_attempt",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "status"='streaming') AS "sibling_streaming",
  EXISTS (SELECT 1 FROM sibling_steps WHERE "status"<>'streaming') AS "sibling_nonstreaming",
  EXISTS (SELECT 1 FROM starts) AS "start_present",
  EXISTS (SELECT 1 FROM linked_events) AND NOT EXISTS (SELECT 1 FROM starts) AS "start_wrong_type",
  (SELECT count(*)>1 FROM starts) AS "start_ambiguous",
  EXISTS (SELECT 1 FROM starts AS event WHERE event."taskId"=$4 AND event."actor"='orchestrator'
    AND event."itemId" IS NULL AND event."correlationId"=$7 AND event."idempotencyKey"=$12
    AND length(btrim(event."id")) BETWEEN 1 AND 256 AND event."id"=btrim(event."id")
    AND event."id" !~ '[[:cntrl:]]') AS "start_identity_valid",
  EXISTS (SELECT 1 FROM starts AS event WHERE event."sequence">$11::bigint
    AND ($18::text IS NULL OR event."causationId"=$18)) AS "start_boundary_valid",
  EXISTS (SELECT 1 FROM starts AS event WHERE CASE WHEN jsonb_typeof(event."payload")='object' THEN
      (SELECT count(*) FROM jsonb_object_keys(event."payload"))=3
      AND event."payload"-ARRAY['ordinal','stepId','taskId']='{}'::jsonb
      AND event."payload"->>'stepId'=$7 AND event."payload"->>'taskId'=$4
      AND CASE WHEN jsonb_typeof(event."payload"->'ordinal')='number'
        THEN (event."payload"->>'ordinal')::numeric=$8::numeric ELSE FALSE END
    ELSE FALSE END) AS "start_payload_valid",
  EXISTS (SELECT 1 FROM current_step AS step WHERE CASE WHEN jsonb_typeof(step."modelProfileSnapshot")='object' THEN
      jsonb_typeof(step."modelProfileSnapshot"->'provider')='string'
      AND jsonb_typeof(step."modelProfileSnapshot"->'model')='string'
      AND length(step."modelProfileSnapshot"->>'provider') BETWEEN 1 AND 256
      AND length(step."modelProfileSnapshot"->>'model') BETWEEN 1 AND 256
      AND btrim(step."modelProfileSnapshot"->>'provider')=step."modelProfileSnapshot"->>'provider'
      AND btrim(step."modelProfileSnapshot"->>'model')=step."modelProfileSnapshot"->>'model'
      AND (step."modelProfileSnapshot"->>'provider') !~ '[[:cntrl:]]'
      AND (step."modelProfileSnapshot"->>'model') !~ '[[:cntrl:]]'
    ELSE FALSE END) AS "start_profile_valid",
  EXISTS (SELECT 1 FROM one_start AS started JOIN "agent_events" AS later
    ON later."sessionId"=$1 AND later."turnId"=$2
    WHERE later."id"<>started."id" AND later."id" IS DISTINCT FROM $15::text AND later."id" IS DISTINCT FROM $16::text
      AND (later."correlationId"=$7 OR later."payload"->>'stepId'=$7)) AS "direct_effect",
  EXISTS (SELECT 1 FROM one_start AS started JOIN "agent_events" AS later
    ON later."sessionId"=$1 AND later."turnId"=$2
    WHERE $15::text IS NOT NULL AND later."id"<>started."id"
      AND later."id" IS DISTINCT FROM $15::text AND later."id" IS DISTINCT FROM $16::text
      AND (later."causationId"=started."id" OR later."causationId"=$15
        OR (later."type"='model.started' AND later."idempotencyKey"='turn:'||$2||':event:model-started:'||$7)
        OR later."payload"->'payload'->>'stepId'=$7)) AS "causal_effect",
  EXISTS (SELECT 1 FROM one_start AS started JOIN "agent_events" AS later
    ON later."sessionId"=$1 AND later."turnId"=$2
    WHERE later."id"<>started."id" AND later."id" IS DISTINCT FROM $15::text AND later."id" IS DISTINCT FROM $16::text
      AND later."sequence">CASE WHEN $15::text IS NULL THEN $11::bigint ELSE started."sequence" END
      AND ($17::bigint IS NULL OR later."sequence"<$17::bigint)
      AND (later."taskId" IS NULL OR later."taskId"=$4)
      AND (later."actor"='user' AND later."correlationId"=$2 AND
        ((later."type"='input.accepted' AND later."taskId" IS NULL AND later."itemId" IS NOT NULL
          AND later."causationId" IS NULL AND starts_with(later."idempotencyKey",'agent-command:'))
        OR (later."type"=$19 AND later."taskId" IS NOT DISTINCT FROM $4 AND later."itemId" IS NULL
          AND later."payload"->>'schemaVersion'=$20 AND jsonb_typeof(later."payload"->'locations')='array'
          AND jsonb_typeof(later."payload"->'acceptedInputSequence')='number'
          AND later."payload"-ARRAY['acceptedInputSequence','locations','schemaVersion']='{}'::jsonb
          AND EXISTS (SELECT 1 FROM "agent_events" AS accepted JOIN "agent_inputs" AS steer
            ON steer."sessionId"=accepted."sessionId" AND steer."targetTurnId"=accepted."turnId"
              AND steer."acceptedSequence"=accepted."sequence"
            WHERE accepted."sessionId"=$1 AND accepted."turnId"=$2 AND accepted."id"=later."causationId"
              AND accepted."type"='input.accepted' AND accepted."actor"='user' AND accepted."taskId" IS NULL
              AND accepted."correlationId"=$2 AND accepted."causationId" IS NULL AND accepted."itemId" IS NOT NULL
              AND accepted."idempotencyKey"='agent-command:'||steer."clientMessageId"
              AND steer."userId"=$3 AND steer."delivery"='steer'
              AND later."payload"->>'acceptedInputSequence'=accepted."sequence"::text
              AND later."sequence">accepted."sequence"
              AND starts_with(later."idempotencyKey",'agent-objective-locations:'||steer."clientMessageId"||':')
               AND substring(later."idempotencyKey",char_length('agent-objective-locations:'||steer."clientMessageId"||':')+1)
                 ~ '^(0|[1-9][0-9]{0,9})$')))) IS NOT TRUE
      AND (later."id"=$21 AND later."idempotencyKey"='root-task-history-session-authorization:'||$1||':v1'
        AND later."type"='agent.plan.root_task_history_session_authorization' AND later."actor"='orchestrator'
        AND later."taskId"=$4 AND later."itemId" IS NULL AND later."correlationId"=$4 AND later."causationId" IS NULL
        AND later."sequence">started."sequence" AND CASE WHEN jsonb_typeof(later."payload")='object' THEN
          later."payload"-ARRAY['consentEnabled','consentVersion','gateEnabledAtCapture','schemaVersion','sessionId','userId']='{}'::jsonb
          AND later."payload"->>'schemaVersion'='agent-harness.v2.root-task-history-session-authorization.v1'
          AND later."payload"->>'sessionId'=$1 AND later."payload"->>'userId'=$3
          AND jsonb_typeof(later."payload"->'consentEnabled')='boolean'
          AND jsonb_typeof(later."payload"->'gateEnabledAtCapture')='boolean'
          AND CASE WHEN jsonb_typeof(later."payload"->'consentVersion')='number' THEN
            (later."payload"->>'consentVersion')::numeric BETWEEN 0 AND 9007199254740991
            AND trunc((later."payload"->>'consentVersion')::numeric)=(later."payload"->>'consentVersion')::numeric
            ELSE FALSE END
        ELSE FALSE END AND ($15::text IS NULL OR EXISTS (SELECT 1 FROM "agent_events" AS agenda
          WHERE agenda."id"=$15 AND agenda."sessionId"=$1 AND agenda."turnId"=$2 AND agenda."taskId"=$4
            AND agenda."type"='cognitive.agenda' AND agenda."actor"='orchestrator' AND agenda."itemId" IS NULL
            AND agenda."correlationId"=$7 AND agenda."causationId"=started."id" AND agenda."sequence">later."sequence"))) IS NOT TRUE) AS "post_boundary_event",
  EXISTS (SELECT 1 FROM one_start AS started JOIN "agent_events" AS later
    ON later."sessionId"=$1 AND later."turnId"=$2
    WHERE later."id"<>started."id" AND later."id" IS DISTINCT FROM $15::text AND later."id" IS DISTINCT FROM $16::text
      AND later."sequence">CASE WHEN $15::text IS NULL THEN $11::bigint ELSE started."sequence" END
      AND ($17::bigint IS NULL OR later."sequence"<$17::bigint) AND (later."taskId" IS NULL OR later."taskId"=$4)
      AND later."type"='agent.plan.root_task_history_session_authorization') AS "post_boundary_session_authorization"`

function yes(row: DiagnosticRow, key: string): boolean { return row[key] === true }
function classify(row: DiagnosticRow): PreAgendaStartDiagnostic[] {
  if (!yes(row, "scope_valid")) return ["step_start_diag_scope_unavailable"]
  const codes: PreAgendaStartDiagnostic[] = []
  if (!yes(row, "step_present")) codes.push("step_start_diag_step_missing")
  else if (!yes(row, "step_valid")) codes.push("step_start_diag_step_state")
  if (yes(row, "step_item")) codes.push("step_start_diag_step_item")
  if (yes(row, "step_wait")) codes.push("step_start_diag_step_wait")
  if (yes(row, "sibling_step")) {
    codes.push("step_start_diag_sibling_step", yes(row, "sibling_multiple") ? "step_start_diag_sibling_multiple" : "step_start_diag_sibling_single")
    const details = ["root", "unscoped", "before_prior", "at_prior", "after_prior", "first_attempt", "other_attempt", "streaming", "nonstreaming"] as const
    for (const detail of details) if (yes(row, `sibling_${detail}`)) codes.push(`step_start_diag_sibling_${detail}`)
  }
  if (!yes(row, "start_present")) codes.push(yes(row, "start_wrong_type") ? "step_start_diag_start_wrong_type" : "step_start_diag_start_absent")
  else if (yes(row, "start_ambiguous")) codes.push("step_start_diag_start_ambiguous")
  else {
    if (!yes(row, "start_identity_valid")) codes.push("step_start_diag_start_identity")
    if (!yes(row, "start_boundary_valid")) codes.push("step_start_diag_start_boundary")
    if (!yes(row, "start_payload_valid")) codes.push("step_start_diag_start_payload")
    if (!yes(row, "start_profile_valid")) codes.push("step_start_diag_start_profile")
  }
  if (yes(row, "direct_effect")) codes.push("step_start_diag_direct_effect")
  if (yes(row, "causal_effect")) codes.push("step_start_diag_causal_effect")
  if (yes(row, "post_boundary_event")) codes.push("step_start_diag_post_boundary_event")
  if (yes(row, "post_boundary_session_authorization")) codes.push("step_start_diag_post_boundary_session_authorization_present")
  return codes.length ? codes : ["step_start_diag_unclassified"]
}

export async function diagnosePreAgendaStartFailure(input: DiagnosticInput): Promise<readonly PreAgendaStartDiagnostic[]> {
  const { owner, previous, latest } = input
  const result = await input.client.query<DiagnosticRow>(SQL, [owner.sessionId, owner.turnId, owner.userId, owner.rootTaskId,
    owner.ownerId, owner.leaseVersion, latest.id, latest.ordinal, latest.cursor.toString(), JSON.stringify(latest.inputIds),
    input.closed.toString(), `turn:${owner.turnId}:event:step-started:${latest.id}`, previous?.ordinal ?? 0, previous?.id ?? null,
    input.committedAgendaId ?? null, input.retirement?.eventId ?? null, input.retirement?.sequence.toString() ?? null,
    input.startCause ?? null, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION,
    rootTaskHistorySessionAuthorizationEventId(owner.sessionId)])
  return result.rows.length === 1 ? classify(result.rows[0]!) : ["step_start_diag_unavailable"]
}

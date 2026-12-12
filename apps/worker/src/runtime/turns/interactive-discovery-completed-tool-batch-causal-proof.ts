import type pg from "pg"
import { classifyInteractiveDiscoveryCausalQueryFailure, type InteractiveDiscoveryCausalQueryFailureCategory } from "./interactive-discovery-causal-query-error.js"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type Client = Pick<pg.PoolClient, "query">
export type InteractiveDiscoveryCompletedToolBatchProofRejection =
  | "tool_batch_step_fence_rejected" | "tool_batch_agenda_rejected" | "tool_batch_step_start_rejected" | "tool_batch_model_receipts_rejected" | "tool_batch_model_usage_rejected" | "tool_batch_output_lifecycle_rejected"
  | "tool_batch_loaded_item_projection_rejected" | "tool_batch_reasoning_commentary_lifecycle_rejected" | "tool_batch_call_inventory_rejected" | "tool_batch_call_item_rejected" | "tool_batch_result_item_rejected"
  | "tool_batch_item_lifecycle_rejected" | "tool_batch_item_lifecycle_inventory_rejected"
  | `tool_batch_${"call_item_completion" | "tool_completion" | "result_item_start" | "result_item_completion"}_inventory_rejected` | `tool_batch_tool_start_${"missing" | "ambiguous"}_rejected`
  | "tool_batch_item_lifecycle_call_rejected" | "tool_batch_item_lifecycle_tool_start_rejected" | "tool_batch_item_lifecycle_tool_completion_rejected"
  | "tool_batch_item_lifecycle_result_rejected" | "tool_batch_item_lifecycle_causation_rejected" | "tool_batch_lifecycle_mirror_rejected"
  | "tool_batch_causal_chain_rejected" | "tool_batch_close_evidence_rejected" | "tool_batch_activity_item_rejected" | "tool_batch_activity_event_rejected" | "tool_batch_activity_call_link_rejected"
  | InteractiveDiscoveryLoadedItemProjectionRejection
export type InteractiveDiscoveryLoadedItemProjectionRejection =
  | "tool_batch_loaded_proof_over_limit" | "tool_batch_loaded_proof_id_invalid" | "tool_batch_loaded_proof_id_duplicate"
  | "tool_batch_loaded_proof_step_mismatch" | "tool_batch_loaded_proof_task_mismatch" | "tool_batch_loaded_proof_type_unsupported"
  | "tool_batch_loaded_row_missing" | "tool_batch_loaded_row_duplicate" | "tool_batch_loaded_row_step_mismatch"
  | "tool_batch_loaded_row_task_mismatch" | "tool_batch_loaded_row_type_mismatch" | "tool_batch_loaded_row_status_mismatch"
  | "tool_batch_loaded_row_phase_mismatch" | "tool_batch_loaded_row_revision_mismatch" | "tool_batch_loaded_item_count_mismatch"
  | "tool_batch_activity_operation_rejected" | "tool_batch_activity_payload_rejected"
export type InteractiveDiscoveryRecoveryStage =
  | "turn_input_ineligible" | "candidate_eligible" | "candidate_ineligible" | "owner_fence_rejected" | "root_fence_rejected" | "step_fence_rejected" | "causal_evidence_unavailable"
  | "tool_batch_proof_rejected" | InteractiveDiscoveryCompletedToolBatchProofRejection | "context_binding_mismatch" | "step_write_conflict" | "step_event_conflict" | "tool_batch_recovered" | "pre_model_resume_rejected" | "state_load_failed" | "state_loaded" | "state_loader_entered" | "state_loader_returned"
  | "session_lock_started" | "turn_lock_started" | "admission_check_started" | "root_fence_read_started" | "step_fence_read_started"
  | "causal_items_query_started" | "causal_events_query_started" | "causal_proof_evaluation_started" | "context_binding_read_started"
  | `causal_items_query_failed_${InteractiveDiscoveryCausalQueryFailureCategory}`
  | "step_update_started" | "step_event_append_started"
export function safeInteractiveDiscoveryRecoveryReporter(callback?: (stage: InteractiveDiscoveryRecoveryStage) => unknown): (stage: InteractiveDiscoveryRecoveryStage) => void {
  return stage => { try { void Promise.resolve(callback?.(stage)).catch(() => undefined) } catch { /* Diagnostics never change recovery. */ } }
}
const MAX_STEP_EVENTS = 1024
const MAX_STEP_ITEMS = 258
const EVENT_LINK_FIELDS = ["id", "type", "userId", "sessionId", "turnId", "taskId", "actor", "sequence", "correlationId", "causationId", "itemId", "idempotencyKey", "eventItemType", "eventItemStepId", "eventItemTaskId"] as const
const ACTIVITY_EVENT_LINK_FIELDS = ["activityPayloadType", "activityPayloadOperation", "activityPayloadStatus", "activityPayloadClosed"] as const

export function sequence(value: unknown): bigint | null {
  if (typeof value !== "string" && typeof value !== "bigint") return null
  const raw = String(value)
  if (!/^[1-9][0-9]{0,18}$/.test(raw)) return null
  const parsed = BigInt(raw)
  return parsed <= 9_223_372_036_854_775_807n ? parsed : null
}
export function validId(value: unknown): value is string { return typeof value === "string" && !!value && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) }
function eventRows(events: readonly Row[], type: string, itemId: string, turnId: string, suffix: string): Row[] {
  return events.filter(event => event.type === type && (event.itemId === itemId || event.correlationId === itemId
    || event.idempotencyKey === `turn:${turnId}:event:${suffix}`))
}
export function interactiveDiscoveryItemEventMatchesScope(event: Row, type: string, item: Row, scope: Scope, suffix: string): boolean {
  const correlationId = type === "item.started" ? String(item.stepId) : String(item.id)
  return event.type === type && event.userId === scope.userId && event.sessionId === scope.sessionId && event.turnId === scope.turnId
    && event.taskId === scope.rootTaskId && event.actor === "orchestrator" && event.itemId === item.id
    && event.correlationId === correlationId && event.idempotencyKey === `turn:${scope.turnId}:event:${suffix}`
    && event.eventItemType === item.type && event.eventItemStepId === item.stepId && event.eventItemTaskId === item.taskId
}

/** Read only item identity for one locked Step; never load item bodies. */
export async function readInteractiveDiscoveryStepItems(client: Client, scope: Scope, stepId: string,
  reportStage?: (stage: InteractiveDiscoveryRecoveryStage) => unknown): Promise<Row[] | null> {
  const report = safeInteractiveDiscoveryRecoveryReporter(reportStage); report("causal_items_query_started")
  let rows: Row[]
  try { rows = (await client.query<Row>(`SELECT item."id", item."stepId", item."taskId", item."type", item."status", item."phase", item."revision",
      CASE WHEN item."type"='subagent_activity' THEN item."content"->>'operation' END AS "activityOperation",
      CASE WHEN item."type"='subagent_activity' AND jsonb_typeof(item."content")='object' THEN CASE
        WHEN item."content" - ARRAY['operation','data'] = '{}'::jsonb AND jsonb_typeof(item."content"->'data')='object' THEN CASE
          WHEN (item."content"->'data') - ARRAY['count'] = '{}'::jsonb AND jsonb_typeof(item."content"->'data'->'count')='number' THEN true ELSE false END
        ELSE false END ELSE false END AS "activityContentClosed",
      CASE WHEN item."type"='subagent_activity' AND jsonb_typeof(item."content")='object' THEN CASE
        WHEN item."content" - ARRAY['operation','data'] = '{}'::jsonb AND jsonb_typeof(item."content"->'data')='object' THEN CASE
          WHEN (item."content"->'data') - ARRAY['count'] = '{}'::jsonb AND jsonb_typeof(item."content"->'data'->'count')='number' THEN CASE
            WHEN (item."content"->'data'->>'count') ~ '^(0|[1-9][0-9]?)$' THEN CASE
              WHEN (item."content"->'data'->>'count')::int BETWEEN 0 AND 50 THEN (item."content"->'data'->>'count')::int
            END END END END END AS "activityCount",
      CASE WHEN item."type"='subagent_activity' THEN item."completedAt" IS NOT NULL ELSE false END AS "activityCompleted"
    FROM "agent_items" AS item
    JOIN "agent_sessions" AS item_session ON item_session."id"=item."sessionId" AND item_session."userId"=$1
    JOIN "agent_turns" AS item_turn ON item_turn."id"=item."turnId" AND item_turn."sessionId"=item."sessionId" AND item_turn."userId"=$1
    JOIN "agent_steps" AS proof_step ON proof_step."id"=$5 AND proof_step."sessionId"=$2 AND proof_step."turnId"=$3
      AND proof_step."taskId"=$4 AND proof_step."attempt"=1
    WHERE item."sessionId"=$2 AND item."turnId"=$3 AND item."stepId"=$5
    ORDER BY item."createdAt" ASC, item."id" ASC LIMIT 259`, [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, stepId])).rows }
  catch (error) { report(`causal_items_query_failed_${classifyInteractiveDiscoveryCausalQueryFailure(error)}`); throw error }
  return rows.length > MAX_STEP_ITEMS ? null : rows
}

/** Read only event identity and lineage for one locked Step; never load event bodies. */
export async function readInteractiveDiscoveryStepCausalEvents(client: Client, scope: Scope, stepId: string,
  reportStage?: (stage: InteractiveDiscoveryRecoveryStage) => unknown): Promise<Row[] | null> {
  safeInteractiveDiscoveryRecoveryReporter(reportStage)("causal_events_query_started")
  const result = await client.query<Row>(`SELECT event."id", event."type", event."actor", event_session."userId" AS "userId",
      event."sessionId", event."turnId", event."taskId", event."sequence", event."correlationId", event."causationId",
      event."itemId", event."idempotencyKey", NULL::jsonb AS "payload", event_item."type" AS "eventItemType", event_item."stepId" AS "eventItemStepId",
      event_item."taskId" AS "eventItemTaskId",
      CASE WHEN event."type"='tool_call.completed' THEN CASE WHEN jsonb_typeof(event."payload")='object'
        THEN jsonb_build_object('toolCallId', event."payload"->'toolCallId', 'toolName', event."payload"->'toolName',
          'status', event."payload"->'status', 'errorCode', event."payload"->'errorCode', 'taskId', event."payload"->'taskId') ELSE NULL::jsonb END
        ELSE NULL::jsonb END AS "toolCompletionPayload",
      CASE WHEN event."type"='tool_call.completed' THEN CASE WHEN jsonb_typeof(event."payload")='object'
        THEN event."payload" - ARRAY['toolCallId','toolName','status','errorCode','taskId'] = '{}'::jsonb
          AND event."payload" ? 'toolCallId' AND event."payload" ? 'toolName' AND event."payload" ? 'status'
          AND event."payload" ? 'errorCode' AND event."payload" ? 'taskId' ELSE false END ELSE false END AS "toolCompletionPayloadClosed",
      CASE WHEN event_item."type"='subagent_activity' THEN event."payload"->>'type' END AS "activityPayloadType",
      CASE WHEN event_item."type"='subagent_activity' THEN event."payload"->>'operation' END AS "activityPayloadOperation",
      CASE WHEN event_item."type"='subagent_activity' THEN event."payload"->>'status' END AS "activityPayloadStatus",
      CASE WHEN event_item."type"='subagent_activity' AND jsonb_typeof(event."payload")='object'
        THEN event."payload" - ARRAY['type','operation','status'] = '{}'::jsonb ELSE false END AS "activityPayloadClosed"
    FROM "agent_events" AS event
    JOIN "agent_sessions" AS event_session ON event_session."id"=event."sessionId" AND event_session."userId"=$1
    JOIN "agent_turns" AS event_turn ON event_turn."id"=event."turnId" AND event_turn."sessionId"=event."sessionId" AND event_turn."userId"=$1
    JOIN "agent_steps" AS proof_step ON proof_step."id"=$5 AND proof_step."sessionId"=$2 AND proof_step."turnId"=$3
      AND proof_step."taskId"=$4 AND proof_step."attempt"=1
    LEFT JOIN "agent_items" AS event_item ON event_item."id"=event."itemId" AND event_item."sessionId"=event."sessionId" AND event_item."turnId"=event."turnId"
    WHERE event."sessionId"=$2 AND event."turnId"=$3
      AND (event."correlationId"=$5 OR event_item."stepId"=$5 OR event."payload"->>'stepId'=$5)
    ORDER BY event."sequence" ASC LIMIT 1025`, [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, stepId])
  return result.rows.length > MAX_STEP_EVENTS ? null : result.rows
}

export async function readInteractiveDiscoveryStepCausalProof(client: Client, scope: Scope, stepId: string,
  reportStage?: (stage: InteractiveDiscoveryRecoveryStage) => unknown) {
  const report = safeInteractiveDiscoveryRecoveryReporter(reportStage)
  const items = await readInteractiveDiscoveryStepItems(client, scope, stepId, report)
  if (!items) return null; const events = await readInteractiveDiscoveryStepCausalEvents(client, scope, stepId, report)
  return events ? { items, events } : null
}

export function interactiveDiscoveryLoadedItemProjectionRejection(
  stepItems: readonly Row[], loadedItems: readonly Row[], rootTaskId: string, stepId: string,
): InteractiveDiscoveryLoadedItemProjectionRejection | null {
  if (stepItems.length > MAX_STEP_ITEMS) return "tool_batch_loaded_proof_over_limit"
  const proofIds = new Set<string>()
  for (const item of stepItems) {
    if (!validId(item.id)) return "tool_batch_loaded_proof_id_invalid"
    if (proofIds.has(item.id)) return "tool_batch_loaded_proof_id_duplicate"
    proofIds.add(item.id)
    if (item.stepId !== stepId) return "tool_batch_loaded_proof_step_mismatch"
    if (item.taskId !== rootTaskId) return "tool_batch_loaded_proof_task_mismatch"
    if (!["tool_call", "tool_result", "reasoning_summary", "agent_message", "subagent_activity"].includes(String(item.type)))
      return "tool_batch_loaded_proof_type_unsupported"
    if (item.type === "subagent_activity" && item.activityOperation !== "list_subagents") return "tool_batch_activity_operation_rejected"
    if (item.type === "subagent_activity" && (item.activityContentClosed !== true || !Number.isSafeInteger(item.activityCount)
      || Number(item.activityCount) < 0 || Number(item.activityCount) > 50 || item.activityCompleted !== true
      || item.status !== "completed" || item.phase !== "commentary" || Number(item.revision) !== 0)) return "tool_batch_activity_payload_rejected"
  }
  const proofTools = stepItems.filter(item => item.type === "tool_call" || item.type === "tool_result")
  const proofActivities = stepItems.filter(item => item.type === "subagent_activity")
  const loadedById = new Map<string, Row>(), duplicateLoadedIds = new Set<string>()
  for (const item of loadedItems) {
    if (typeof item.id !== "string") continue
    if (loadedById.has(item.id)) duplicateLoadedIds.add(item.id)
    else loadedById.set(item.id, item)
  }
  for (const item of [...proofTools, ...proofActivities]) {
    if (duplicateLoadedIds.has(item.id as string)) return "tool_batch_loaded_row_duplicate"
    const loaded = loadedById.get(item.id as string)
    if (!loaded && item.type !== "subagent_activity") return "tool_batch_loaded_row_missing"
    if (loaded && (loaded.stepId !== item.stepId || loaded.taskId !== item.taskId || loaded.type !== item.type
      || loaded.status !== item.status || loaded.phase !== item.phase || Number(loaded.revision) !== Number(item.revision)))
      return loaded.stepId !== item.stepId ? "tool_batch_loaded_row_step_mismatch" : loaded.taskId !== item.taskId ? "tool_batch_loaded_row_task_mismatch"
        : loaded.type !== item.type ? "tool_batch_loaded_row_type_mismatch" : loaded.status !== item.status ? "tool_batch_loaded_row_status_mismatch"
          : loaded.phase !== item.phase ? "tool_batch_loaded_row_phase_mismatch" : "tool_batch_loaded_row_revision_mismatch"
    if (item.type === "subagent_activity" && loaded) {
      const content = loaded.content && typeof loaded.content === "object" && !Array.isArray(loaded.content) ? loaded.content as Row : null
      const data = content?.data && typeof content.data === "object" && !Array.isArray(content.data) ? content.data as Row : null
      const contentKeys = content && Object.keys(content).sort().join(","), dataKeys = data && Object.keys(data).sort().join(",")
      if (contentKeys !== "data,operation" || dataKeys !== "count" || content?.operation !== "list_subagents" || !data
        || typeof data.count !== "number" || !Number.isSafeInteger(data.count) || data.count < 0 || data.count > 50)
        return "tool_batch_activity_payload_rejected"
      if (content.operation !== item.activityOperation || data.count !== item.activityCount) return "tool_batch_activity_payload_rejected"
    }
  }
  const loadedStepTools = loadedItems.filter(item => item.stepId === stepId && (item.type === "tool_call" || item.type === "tool_result"))
  return proofTools.length === loadedStepTools.length ? null : "tool_batch_loaded_item_count_mismatch"
}

/** Bind the only supported coordination activity to its exact list call and persisted call span. */
export function proveInteractiveDiscoveryListActivity(input: {
  readonly stepItems: readonly Row[]; readonly loadedItems: readonly Row[]; readonly events: readonly Row[]; readonly scope: Scope
  readonly stepId: string; readonly callId: string; readonly toolStartEvent: Row; readonly toolDoneEvent: Row
}): { readonly itemId: string; readonly event: Row } | InteractiveDiscoveryCompletedToolBatchProofRejection {
  if (!validId(input.callId)) return "tool_batch_activity_call_link_rejected"
  const key = `coordination-activity:${input.scope.sessionId}:${input.callId}:list_subagents`
  const eventCandidates = input.events.filter(event => event.idempotencyKey === key)
  if (eventCandidates.length !== 1) return "tool_batch_activity_event_rejected"
  const event = eventCandidates[0]!, itemId = event.itemId
  const items = input.stepItems.filter(item => item.type === "subagent_activity" && item.id === itemId)
  const loaded = input.loadedItems.filter(item => item.id === itemId)
  if (items.length !== 1 || loaded.length > 1) return "tool_batch_activity_item_rejected"
  const item = items[0]!, loadedItem = loaded[0]
  if (item.taskId !== input.scope.rootTaskId || item.stepId !== input.stepId || item.type !== "subagent_activity"
    || item.status !== "completed" || item.phase !== "commentary" || Number(item.revision) !== 0 || item.activityCompleted !== true
    || item.activityOperation !== "list_subagents" || item.activityContentClosed !== true || !Number.isSafeInteger(item.activityCount)
    || Number(item.activityCount) < 0 || Number(item.activityCount) > 50 || loadedItem && (loadedItem.taskId !== item.taskId || loadedItem.stepId !== item.stepId
      || loadedItem.type !== item.type || loadedItem.status !== item.status || loadedItem.phase !== item.phase || Number(loadedItem.revision) !== Number(item.revision)))
    return "tool_batch_activity_item_rejected"
  if (loadedItem) {
    const content = loadedItem.content && typeof loadedItem.content === "object" && !Array.isArray(loadedItem.content) ? loadedItem.content as Row : null
    const data = content?.data && typeof content.data === "object" && !Array.isArray(content.data) ? content.data as Row : null
    if (!content || Object.keys(content).sort().join(",") !== "data,operation" || !data || Object.keys(data).join(",") !== "count"
      || content.operation !== "list_subagents" || !Number.isSafeInteger(data.count) || Number(data.count) < 0 || Number(data.count) > 50
      || data.count !== item.activityCount) return "tool_batch_activity_item_rejected"
  }
  if (event.type !== "item.completed" || event.userId !== input.scope.userId || event.sessionId !== input.scope.sessionId
    || event.turnId !== input.scope.turnId || event.taskId !== input.scope.rootTaskId || event.actor !== "tool"
    || event.itemId !== item.id || event.correlationId !== input.scope.turnId || event.causationId !== null
    || event.eventItemType !== "subagent_activity" || event.eventItemStepId !== input.stepId || event.eventItemTaskId !== input.scope.rootTaskId
    || event.activityPayloadType !== "subagent_activity" || event.activityPayloadOperation !== "list_subagents"
    || event.activityPayloadStatus !== "completed" || event.activityPayloadClosed !== true) return "tool_batch_activity_event_rejected"
  const activitySequence = sequence(event.sequence), startSequence = sequence(input.toolStartEvent.sequence), doneSequence = sequence(input.toolDoneEvent.sequence)
  if (!activitySequence || !startSequence || !doneSequence || startSequence >= activitySequence || activitySequence >= doneSequence)
    return "tool_batch_activity_call_link_rejected"
  return { itemId: item.id as string, event }
}

/** Accept only the real reasoning/commentary item lifecycle, causally chained from usage to the first tool call. */
export function proveInteractiveDiscoveryOutputLifecycle(input: {
  readonly items: readonly Row[]; readonly events: readonly Row[]; readonly scope: Scope; readonly stepId: string
  readonly usageEvent: Row; readonly usageSequence: bigint
}): { readonly events: readonly Row[]; readonly cause: Row; readonly sequence: bigint } | null {
  const outputs = input.items.filter(item => item.stepId === input.stepId && (item.type === "reasoning_summary" || item.type === "agent_message"))
  if (outputs.some(item => item.taskId !== input.scope.rootTaskId || item.phase !== "commentary" || item.status !== "completed" || Number(item.revision) !== 2)
    || outputs.filter(item => item.type === "reasoning_summary").length > 1 || outputs.filter(item => item.type === "agent_message").length > 1) return null
  const ordered = [outputs.find(item => item.type === "reasoning_summary"), outputs.find(item => item.type === "agent_message")].filter((item): item is Row => !!item)
  let cause = input.usageEvent, lastSequence = input.usageSequence
  const chain: Row[] = []
  for (const item of ordered) {
    const id = String(item.id), name = item.type === "reasoning_summary" ? "reasoning" : "commentary"
    const started = eventRows(input.events, "item.started", id, input.scope.turnId, `item-started:${id}`)
    const deltaKey = `${name}-delta:${id}:1`
    const completedKey = `${name}-completed:${id}:2`
    const delta = eventRows(input.events, "item.delta", id, input.scope.turnId, deltaKey)
    const completed = eventRows(input.events, "item.completed", id, input.scope.turnId, completedKey)
    if (started.length !== 1 || delta.length !== 1 || completed.length !== 1) return null
    const first = started[0]!, middle = delta[0]!, last = completed[0]!
    const firstSequence = sequence(first.sequence), middleSequence = sequence(middle.sequence), completedSequence = sequence(last.sequence)
    if (!interactiveDiscoveryItemEventMatchesScope(first, "item.started", item, input.scope, `item-started:${id}`) || first.payload !== null
      || !interactiveDiscoveryItemEventMatchesScope(middle, "item.delta", item, input.scope, deltaKey) || middle.payload !== null
      || !interactiveDiscoveryItemEventMatchesScope(last, "item.completed", item, input.scope, completedKey) || last.payload !== null
      || first.causationId !== cause.id || middle.causationId !== first.id || last.causationId !== middle.id
      || !firstSequence || !middleSequence || !completedSequence || firstSequence <= lastSequence
      || firstSequence >= middleSequence || middleSequence >= completedSequence) return null
    chain.push(first, middle, last); cause = last; lastSequence = completedSequence
  }
  return { events: chain, cause, sequence: lastSequence }
}

/** Require the queried Step event set to equal the validated causal chain, with no detached or unknown event. */
export function interactiveDiscoveryStepEventsMatchChain(actual: readonly Row[], expected: readonly Row[]): boolean {
  const ranked = actual.map(event => ({ event, sequence: sequence(event.sequence) }))
  if (ranked.length > MAX_STEP_EVENTS || ranked.some(entry => !entry.sequence)) return false
  ranked.sort((left, right) => left.sequence! < right.sequence! ? -1 : left.sequence! > right.sequence! ? 1 : 0)
  return ranked.length === expected.length && expected.every((event, index) => {
    const observed = ranked[index]?.event
    return !!observed && EVENT_LINK_FIELDS.every(key => event[key] === observed[key])
      && (observed.eventItemType !== "subagent_activity" || ACTIVITY_EVENT_LINK_FIELDS.every(key => event[key] === observed[key]))
  })
}

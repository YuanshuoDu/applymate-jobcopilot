import type pg from "pg"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type Client = Pick<pg.PoolClient, "query">
export type InteractiveDiscoveryCompletedToolBatchProofRejection =
  | "tool_batch_step_fence_rejected" | "tool_batch_agenda_rejected" | "tool_batch_step_start_rejected"
  | "tool_batch_model_receipts_rejected" | "tool_batch_model_usage_rejected" | "tool_batch_output_lifecycle_rejected"
  | "tool_batch_loaded_item_projection_rejected" | "tool_batch_reasoning_commentary_lifecycle_rejected"
  | "tool_batch_call_inventory_rejected" | "tool_batch_call_item_rejected" | "tool_batch_result_item_rejected"
  | "tool_batch_item_lifecycle_rejected" | "tool_batch_causal_chain_rejected" | "tool_batch_close_evidence_rejected"
const MAX_STEP_EVENTS = 1024
const MAX_STEP_ITEMS = 258
const EVENT_LINK_FIELDS = ["id", "type", "userId", "sessionId", "turnId", "taskId", "actor", "sequence", "correlationId", "causationId", "itemId", "idempotencyKey", "eventItemType", "eventItemStepId", "eventItemTaskId"] as const

function sequence(value: unknown): bigint | null {
  if (typeof value !== "string" && typeof value !== "bigint") return null
  const raw = String(value)
  if (!/^[1-9][0-9]{0,18}$/.test(raw)) return null
  const parsed = BigInt(raw)
  return parsed <= 9_223_372_036_854_775_807n ? parsed : null
}
function validId(value: unknown): value is string { return typeof value === "string" && !!value && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) }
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
export async function readInteractiveDiscoveryStepItems(client: Client, scope: Scope, stepId: string): Promise<Row[] | null> {
  const result = await client.query<Row>(`SELECT item."id", item."stepId", item."taskId", item."type", item."status", item."phase", item."revision"
    FROM "agent_items" AS item
    JOIN "agent_sessions" AS item_session ON item_session."id"=item."sessionId" AND item_session."userId"=$1
    JOIN "agent_turns" AS item_turn ON item_turn."id"=item."turnId" AND item_turn."sessionId"=item."sessionId" AND item_turn."userId"=$1
    JOIN "agent_steps" AS proof_step ON proof_step."id"=$5 AND proof_step."sessionId"=$2 AND proof_step."turnId"=$3
      AND proof_step."taskId"=$4 AND proof_step."attempt"=1
    WHERE item."sessionId"=$2 AND item."turnId"=$3 AND item."stepId"=$5
    ORDER BY item."createdAt" ASC, item."id" ASC LIMIT 259`, [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, stepId])
  return result.rows.length > MAX_STEP_ITEMS ? null : result.rows
}

/** Read only event identity and lineage for one locked Step; never load event bodies. */
export async function readInteractiveDiscoveryStepCausalEvents(client: Client, scope: Scope, stepId: string): Promise<Row[] | null> {
  const result = await client.query<Row>(`SELECT event."id", event."type", event."actor", event_session."userId" AS "userId",
      event."sessionId", event."turnId", event."taskId", event."sequence", event."correlationId", event."causationId",
      event."itemId", event."idempotencyKey", event_item."type" AS "eventItemType", event_item."stepId" AS "eventItemStepId",
      event_item."taskId" AS "eventItemTaskId"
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

export async function readInteractiveDiscoveryStepCausalProof(client: Client, scope: Scope, stepId: string) {
  const items = await readInteractiveDiscoveryStepItems(client, scope, stepId)
  if (!items) return null
  const events = await readInteractiveDiscoveryStepCausalEvents(client, scope, stepId)
  return events ? { items, events } : null
}

function sameStepItem(left: Row, right: Row | undefined): boolean {
  return !!right && left.id === right.id && left.stepId === right.stepId && left.taskId === right.taskId && left.type === right.type
    && left.status === right.status && left.phase === right.phase && Number(left.revision) === Number(right.revision)
}
export function interactiveDiscoveryStepItemsMatchLoadedTools(stepItems: readonly Row[], loadedItems: readonly Row[], rootTaskId: string): boolean {
  const proofTools = stepItems.filter(item => item.type === "tool_call" || item.type === "tool_result")
  return stepItems.length <= MAX_STEP_ITEMS && proofTools.length === loadedItems.length
    && stepItems.every(item => validId(item.id) && item.taskId === rootTaskId
      && ["tool_call", "tool_result", "reasoning_summary", "agent_message"].includes(String(item.type)))
    && proofTools.every(item => loadedItems.some(loaded => sameStepItem(item, loaded)))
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
  })
}

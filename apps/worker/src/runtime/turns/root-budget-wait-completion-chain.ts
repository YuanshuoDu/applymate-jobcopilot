import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const id = (value: unknown): value is string => typeof value === "string" && ID.test(value)
function fail(code = "completion_invalid"): never { throw new Error(`root_budget_wait_candidate_${code}`) }
function object(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const prototype = Object.getPrototypeOf(parsed)
  return prototype === Object.prototype || prototype === null ? parsed as Row : null
}
function exact(value: Row | null, keys: readonly string[]): value is Row {
  return !!value && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return !!descriptor?.enumerable && "value" in descriptor
  })
}
function sequence(value: unknown): bigint | null {
  const raw = typeof value === "bigint" ? value.toString() : String(value ?? "")
  if (!/^[1-9][0-9]{0,18}$/.test(raw)) return null
  try { const parsed = BigInt(raw); return parsed <= 9_223_372_036_854_775_807n ? parsed : null } catch { return null }
}
function eventIdentity(event: Row, owner: TurnExecutionOwnerFence, correlation: string, type: string, key: string, itemId: string | null): boolean {
  return id(event.id) && event.sessionId === owner.sessionId && event.turnId === owner.turnId && event.userId === owner.userId
    && event.taskId === owner.rootTaskId && event.itemId === itemId && event.type === type && event.actor === "orchestrator"
    && event.correlationId === correlation && event.idempotencyKey === `turn:${owner.turnId}:event:${key}` && sequence(event.sequence) !== null
}

/** Validates only the writer's successful post-usage Step-close event grammar. */
export async function assertRootBudgetWaitCompletionChain(client: Queryable, owner: TurnExecutionOwnerFence, input: {
  stepId: string; items: readonly Row[]; events: readonly Row[]; usageEvent: Row; closeEvent: Row; modelToolCallCount: number
}): Promise<void> {
  const { stepId, items, events, usageEvent, closeEvent, modelToolCallCount } = input
  const itemMap = new Map(items.map(item => [String(item.id), item]))
  let causeId = String(usageEvent.id), openTextItem: string | null = null, activeCall: ToolChain | null = null
  let parsedCalls = 0, rejectedCount = 0
  const usedItems = new Set<string>()
  const usageSequence = sequence(usageEvent.sequence), closeSequence = sequence(closeEvent.sequence)
  if (!usageSequence || !closeSequence) fail()
  const chain = events.filter(event => {
    const seq = sequence(event.sequence)
    return seq !== null && seq > usageSequence && seq < closeSequence
  }).sort((left, right) => compareSequence(left.sequence, right.sequence))
  for (const event of chain) {
    if (!id(event.id) || event.userId !== owner.userId || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId
      || event.taskId !== owner.rootTaskId || event.actor !== "orchestrator" || event.causationId !== causeId) fail()
    const seq = sequence(event.sequence), previous = sequence((chain.find(row => row.id === causeId) ?? usageEvent).sequence)
    if (!seq || !previous || seq <= previous) fail()
    if (event.type === "item.started" && object(event.payload)?.type === "tool_call") {
      if (openTextItem || activeCall) fail()
      activeCall = startCallItem(event, owner, stepId, itemMap)
      usedItems.add(activeCall.callItemId)
    } else if (event.type === "tool_call.started") {
      if (!activeCall || activeCall.stage !== "call_started") fail()
      validateToolStarted(event, owner, activeCall)
      activeCall.stage = "tool_started"
    } else if (event.type === "tool_call.completed" || event.type === "tool_call.failed") {
      if (!activeCall || activeCall.stage !== "call_item_completed") fail()
      validateToolFinished(event, owner, activeCall)
      activeCall.stage = "call_finished"
    } else if (event.type === "item.started" && object(event.payload)?.type === "tool_result") {
      if (!activeCall || activeCall.stage !== "call_finished") fail()
      activeCall = startResultItem(event, owner, stepId, itemMap, activeCall)
      usedItems.add(activeCall.resultItemId!)
    } else if (event.type === "item.started" || event.type === "item.delta" || event.type === "item.completed") {
      if (activeCall) {
        if (event.type !== "item.completed") fail()
        if (activeCall.stage === "tool_started") {
          validateCallItemCompletion(event, owner, activeCall, itemMap)
          activeCall.stage = "call_item_completed"
          usedItems.add(activeCall.callItemId)
        } else if (activeCall.stage === "result_started") {
          validateResultItemCompletion(event, owner, activeCall, itemMap)
          activeCall = null
          parsedCalls += 1
        } else fail()
      } else {
        openTextItem = validateTextItemEvent(event, owner, stepId, itemMap, openTextItem)
        if (openTextItem === null && event.itemId !== null) usedItems.add(String(event.itemId))
      }
    } else if (event.type === "final.rejected") {
      if (activeCall || openTextItem || rejectedCount > 0) fail()
      validateFinalRejected(event, owner, stepId)
      rejectedCount += 1
    } else fail()
    await assertRootBudgetWaitEventOutbox(client, owner, event)
    causeId = String(event.id)
  }
  if (activeCall || openTextItem || parsedCalls !== modelToolCallCount || causeId !== closeEvent.causationId) fail()
  for (const item of items) {
    const afterCloseFinal = item.type === "agent_message" && item.phase === "final_answer" && item.status === "completed"
    if ((item.type === "tool_call" || item.type === "tool_result" || item.type === "reasoning_summary"
      || item.type === "agent_message" && item.phase === "commentary") && !usedItems.has(String(item.id))) fail()
    if (!afterCloseFinal && !usedItems.has(String(item.id))) fail()
  }
}

type ToolChain = { callItemId: string; callId: string; name: string; errorCode: unknown; stage: string; resultItemId?: string; output?: unknown }
function startCallItem(event: Row, owner: TurnExecutionOwnerFence, stepId: string, items: Map<string, Row>): ToolChain {
  const itemId = event.itemId, payload = object(event.payload), item = typeof itemId === "string" ? items.get(itemId) : undefined, content = object(item?.content)
  if (!item || !eventIdentity(event, owner, stepId, "item.started", `item-started:${itemId}`, itemId as string)
    || item.type !== "tool_call" || item.status !== "completed" || item.phase !== null || Number(item.revision) !== 1
    || !exact(payload, ["itemId", "type", "phase"]) || payload.itemId !== itemId || payload.type !== "tool_call" || payload.phase !== null
    || !exact(content, ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])
    || !id(content.toolCallId) || typeof content.toolName !== "string" || !content.toolName.trim() || content.toolName.length > 128
    || content.toolName === "agent.ask_user" || content.toolVersion !== "1"
    || content.status !== "completed" && content.status !== "failed" || content.status === "completed" && content.errorCode !== null
    || content.status === "failed" && !safeError(content.errorCode)) fail()
  return { callItemId: itemId as string, callId: content.toolCallId, name: content.toolName, errorCode: content.errorCode, stage: "call_started" }
}
function validateToolStarted(event: Row, owner: TurnExecutionOwnerFence, call: ToolChain): void {
  const body = object(event.payload)
  if (!eventIdentity(event, owner, call.callId, "tool_call.started", `tool-started:${call.callId}`, call.callItemId)
    || !exact(body, ["toolCallId", "toolName", "taskId"]) || body.toolCallId !== call.callId || body.toolName !== call.name
    || body.taskId !== owner.rootTaskId) fail()
}
function validateCallItemCompletion(event: Row, owner: TurnExecutionOwnerFence, call: ToolChain, items: Map<string, Row>): void {
  const item = items.get(call.callItemId), content = object(item?.content), payload = object(event.payload)
  if (!item || Number(item.revision) !== 1 || !eventIdentity(event, owner, call.callItemId, "item.completed",
    `tool-call-completed:${call.callId}:${call.callItemId}:1`, call.callItemId)
    || !exact(payload, ["itemId", "status", "content"]) || payload.itemId !== call.callItemId || payload.status !== "completed"
    || !isDeepStrictEqual(payload.content, content)) fail()
}
function validateToolFinished(event: Row, owner: TurnExecutionOwnerFence, call: ToolChain): void {
  const status = call.errorCode === null ? "completed" : "failed", body = object(event.payload)
  if (!eventIdentity(event, owner, call.callId, `tool_call.${status}`, `tool-finished:${call.callId}`, call.callItemId)
    || !exact(body, ["toolCallId", "toolName", "status", "errorCode", "taskId"])
    || body.toolCallId !== call.callId || body.toolName !== call.name || body.status !== status
    || body.errorCode !== call.errorCode || body.taskId !== owner.rootTaskId) fail()
}
function startResultItem(event: Row, owner: TurnExecutionOwnerFence, stepId: string, items: Map<string, Row>, call: ToolChain): ToolChain {
  const itemId = event.itemId, payload = object(event.payload), item = typeof itemId === "string" ? items.get(itemId) : undefined, content = object(item?.content)
  if (!item || !eventIdentity(event, owner, stepId, "item.started", `item-started:${itemId}`, itemId as string)
    || item.type !== "tool_result" || item.status !== "completed" || item.phase !== null || Number(item.revision) !== 1
    || !exact(payload, ["itemId", "type", "phase"]) || payload.itemId !== itemId || payload.type !== "tool_result" || payload.phase !== null
    || !exact(content, ["toolCallId", "output", "errorCode"]) || content.toolCallId !== call.callId || content.errorCode !== call.errorCode) fail()
  return { ...call, stage: "result_started", resultItemId: itemId as string, output: content.output }
}
function validateResultItemCompletion(event: Row, owner: TurnExecutionOwnerFence, call: ToolChain, items: Map<string, Row>): void {
  const item = items.get(call.resultItemId!), content = object(item?.content), payload = object(event.payload)
  if (!item || Number(item.revision) !== 1 || !eventIdentity(event, owner, call.resultItemId!, "item.completed",
    `tool-result-completed:${call.callId}:${call.resultItemId}:1`, call.resultItemId!)
    || !exact(payload, ["itemId", "status", "content"]) || payload.itemId !== call.resultItemId || payload.status !== "completed"
    || !isDeepStrictEqual(payload.content, content) || !content || content.toolCallId !== call.callId
    || content.errorCode !== call.errorCode || !isDeepStrictEqual(content.output, call.output)) fail()
}
function validateTextItemEvent(event: Row, owner: TurnExecutionOwnerFence, stepId: string, items: Map<string, Row>, openItemId: string | null): string | null {
  const itemId = typeof event.itemId === "string" ? event.itemId : null, item = itemId ? items.get(itemId) : undefined, content = object(item?.content), payload = object(event.payload)
  if (!itemId) fail()
  if (!item || item.taskId !== owner.rootTaskId || item.stepId !== stepId || item.status !== "completed" || item.phase !== "commentary"
    || Number(item.revision) !== 2 || !["agent_message", "reasoning_summary"].includes(String(item.type))) fail()
  const isReasoning = item.type === "reasoning_summary", bodyKey = isReasoning ? "body" : "text", baseKey = isReasoning ? "reasoning" : "commentary"
  if (event.type === "item.started") {
    if (openItemId || !eventIdentity(event, owner, stepId, "item.started", `item-started:${itemId}`, itemId)
      || !exact(payload, ["itemId", "type", "phase"]) || payload.itemId !== itemId || payload.type !== item.type || payload.phase !== "commentary"
      || !exact(content, [bodyKey]) || typeof content[bodyKey] !== "string") fail()
    return itemId
  }
  if (openItemId !== itemId) fail()
  if (event.type === "item.delta") {
    if (!eventIdentity(event, owner, itemId, "item.delta", `${baseKey}-delta:${itemId}:1`, itemId)
      || !exact(payload, ["itemId", "status", "content"]) || payload.itemId !== itemId || payload.status !== "streaming"
      || !exact(object(payload.content), [bodyKey]) || typeof object(payload.content)?.[bodyKey] !== "string") fail()
    return openItemId
  }
  if (event.type !== "item.completed" || !eventIdentity(event, owner, itemId, "item.completed", `${baseKey}-completed:${itemId}:2`, itemId)
    || !exact(payload, ["itemId", "status", "content"]) || payload.itemId !== itemId || payload.status !== "completed"
    || !isDeepStrictEqual(payload.content, content)) fail()
  return null
}
function validateFinalRejected(event: Row, owner: TurnExecutionOwnerFence, stepId: string): void {
  const body = object(event.payload), suffixes = ["", ":evidence-recovery-once", ":task-graph-race", ":steering-reconciliation-race"]
  const keys = suffixes.map(suffix => `final-rejected:${stepId}${suffix}`)
  if (event.itemId !== null || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId || event.taskId !== owner.rootTaskId
    || event.userId !== owner.userId || event.type !== "final.rejected" || event.actor !== "orchestrator" || event.correlationId !== stepId
    || !keys.includes(String(event.idempotencyKey).slice(`turn:${owner.turnId}:event:`.length))
    || !exact(body, ["code", "blocker", "feedback", "taskId"]) || body.taskId !== owner.rootTaskId
    || !safeError(body.code) || !boundedBlocker(body.blocker) || typeof body.feedback !== "string" || body.feedback.length > 2_048) fail()
}
function safeError(value: unknown): boolean { return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) }
function boundedBlocker(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
}
function compareSequence(left: unknown, right: unknown): number {
  const a = sequence(left), b = sequence(right)
  return a === null || b === null ? 0 : a < b ? -1 : a > b ? 1 : 0
}

export async function assertRootBudgetWaitEventOutbox(client: Queryable, owner: TurnExecutionOwnerFence, event: Row): Promise<void> {
  const sequenceText = sequence(event.sequence)?.toString(), payload = object(event.payload), itemId = event.itemId
  if (!sequenceText || !payload || itemId !== null && !id(itemId)) fail("event_outbox_invalid")
  const key = `agent-event:${String(event.id)}`
  const rows = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR SHARE`, [key])
  const expected = { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, itemId,
    sequence: sequenceText, type: event.type, actor: event.actor, correlationId: event.correlationId,
    causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload }
  if (rows.rows.length !== 1 || rows.rows[0]!.id !== `agent-outbox-${String(event.id)}` || rows.rows[0]!.topic !== "agent.events"
    || rows.rows[0]!.aggregateId !== owner.sessionId || rows.rows[0]!.idempotencyKey !== key
    || !isDeepStrictEqual(object(rows.rows[0]!.payload), expected)) fail("event_outbox_invalid")
}

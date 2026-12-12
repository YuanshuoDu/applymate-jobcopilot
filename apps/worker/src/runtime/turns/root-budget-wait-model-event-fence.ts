import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { parseModelCompletedReceipt } from "./model-completed-receipt.js"
import { assertRootBudgetWaitCompletionChain, assertRootBudgetWaitEventOutbox } from "./root-budget-wait-completion-chain.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const id = (value: unknown): value is string => typeof value === "string" && ID.test(value)
function fail(): never { throw new Error("root_budget_wait_candidate_completion_invalid") }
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
function identity(event: Row, owner: TurnExecutionOwnerFence, stepId: string, type: string, key: string): boolean {
  return id(event.id) && event.sessionId === owner.sessionId && event.turnId === owner.turnId && event.userId === owner.userId
    && event.taskId === owner.rootTaskId && event.itemId === null && event.type === type && event.actor === "orchestrator"
    && event.correlationId === stepId && event.idempotencyKey === `turn:${owner.turnId}:event:${key}` && sequence(event.sequence) !== null
}
function usageValid(value: unknown): boolean {
  if (value === null) return true
  const usage = object(value)
  return exact(usage, ["inputTokens", "outputTokens", "estimatedCostUsd"])
    && typeof usage.inputTokens === "number" && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0
    && typeof usage.outputTokens === "number" && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0
    && typeof usage.estimatedCostUsd === "number" && Number.isFinite(usage.estimatedCostUsd)
    && usage.estimatedCostUsd >= 0 && usage.estimatedCostUsd < 10_000
}

/** Proves the complete successful model-to-Step receipt before a candidate can be retired. */
export async function assertRootBudgetWakeCandidateModelCompletion(client: Queryable, owner: TurnExecutionOwnerFence,
  input: { stepId: string; agendaEventId: string }): Promise<void> {
  const { stepId, agendaEventId } = input
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !id(stepId) || !id(agendaEventId)) fail()
  const itemRows = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "phase", "revision", "content"
    FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "stepId" = $4 ORDER BY "id" FOR SHARE`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, stepId])
  const items = itemRows.rows
  if (items.some(item => !id(item.id) || item.sessionId !== owner.sessionId || item.turnId !== owner.turnId
    || item.taskId !== owner.rootTaskId || item.stepId !== stepId || !["agent_message", "reasoning_summary", "tool_call", "tool_result"].includes(String(item.type)))) fail()
  const callIds = items.filter(item => item.type === "tool_call").map(item => object(item.content)?.toolCallId)
  if (callIds.some(callId => !id(callId)) || new Set(callIds).size !== callIds.length) fail()
  const keys = [`model-started:${stepId}`, `model-completed:${stepId}`, `model-usage:${stepId}`, `model-failed:${stepId}`,
    `step-completed:${stepId}`, `step-failed:${stepId}`].map(key => `turn:${owner.turnId}:event:${key}`)
  for (const item of items) {
    const itemId = String(item.id), content = object(item.content)
    keys.push(`turn:${owner.turnId}:event:item-started:${itemId}`)
    if (item.type === "reasoning_summary" || item.type === "agent_message" && item.phase === "commentary") {
      const prefix = item.type === "reasoning_summary" ? "reasoning" : "commentary"
      keys.push(`turn:${owner.turnId}:event:${prefix}-delta:${itemId}:1`, `turn:${owner.turnId}:event:${prefix}-completed:${itemId}:2`)
    }
    if (item.type === "tool_call" && content && id(content.toolCallId)) {
      const callId = content.toolCallId
      keys.push(`turn:${owner.turnId}:event:tool-started:${callId}`, `turn:${owner.turnId}:event:tool-finished:${callId}`,
        `turn:${owner.turnId}:event:tool-call-completed:${callId}:${itemId}:${Number(item.revision)}`)
    }
    if (item.type === "tool_result" && content && id(content.toolCallId)) {
      keys.push(`turn:${owner.turnId}:event:tool-result-completed:${content.toolCallId}:${itemId}:${Number(item.revision)}`)
    }
  }
  const eventRows = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."taskId", event."itemId", event."sequence",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $5
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND ((event."taskId" = $3
      AND (event."correlationId" = $4 OR event."itemId" = ANY($6::text[]) OR event."correlationId" = ANY($7::text[])))
      OR event."idempotencyKey" = ANY($8::text[])) ORDER BY event."sequence" FOR SHARE OF event, session`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, stepId, owner.userId, items.map(item => item.id), callIds, keys])
  const events = eventRows.rows, stepEvents = events.filter(event => event.correlationId === stepId)
  const starts = stepEvents.filter(event => event.type === "model.started"), completions = stepEvents.filter(event => event.type === "model.completed")
  const usages = stepEvents.filter(event => event.type === "model.usage"), failures = stepEvents.filter(event => event.type === "model.failed")
  const closes = stepEvents.filter(event => event.type === "step.completed"), failedCloses = stepEvents.filter(event => event.type === "step.failed")
  const started = starts[0], completed = completions[0], usageEvent = usages[0], close = closes[0]
  const startBody = object(started?.payload), completedBody = parseModelCompletedReceipt(completed?.payload)
  const usageBody = object(usageEvent?.payload), closeBody = object(close?.payload)
  const requiredKeys = [
    [`turn:${owner.turnId}:event:model-started:${stepId}`, started],
    [`turn:${owner.turnId}:event:model-completed:${stepId}`, completed],
    [`turn:${owner.turnId}:event:model-usage:${stepId}`, usageEvent],
    [`turn:${owner.turnId}:event:step-completed:${stepId}`, close],
  ] as const
  if (requiredKeys.some(([key, expected]) => {
    const matches = events.filter(event => event.idempotencyKey === key)
    return matches.length !== 1 || matches[0]?.id !== expected?.id
  })) fail()
  if (starts.length !== 1 || completions.length !== 1 || usages.length !== 1 || failures.length !== 0 || closes.length !== 1 || failedCloses.length !== 0
    || !started || !completed || !usageEvent || !close
    || !identity(started, owner, stepId, "model.started", `model-started:${stepId}`)
    || !exact(startBody, ["taskId", "provider", "model"]) || startBody.taskId !== owner.rootTaskId
    || typeof startBody.provider !== "string" || !startBody.provider.trim() || startBody.provider.length > 128
    || typeof startBody.model !== "string" || !startBody.model.trim() || startBody.model.length > 128
    || !identity(completed, owner, stepId, "model.completed", `model-completed:${stepId}`) || completed.causationId !== started.id
    || !completedBody || completedBody.taskId !== owner.rootTaskId || completedBody.provider !== startBody.provider || completedBody.model !== startBody.model
    || completedBody.toolCallCount === undefined
    || !identity(usageEvent, owner, stepId, "model.usage", `model-usage:${stepId}`) || usageEvent.causationId !== completed.id
    || !exact(usageBody, ["provider", "model", "usage", "taskId"]) || usageBody.taskId !== owner.rootTaskId
    || usageBody.provider !== startBody.provider || usageBody.model !== startBody.model || !usageValid(usageBody.usage)
    || !identity(close, owner, stepId, "step.completed", `step-completed:${stepId}`)
    || !closePayloadValid(closeBody, stepId, owner.rootTaskId, completedBody.toolCallCount)
    || !sequenceBefore(started, completed) || !sequenceBefore(completed, usageEvent) || !sequenceBefore(usageEvent, close)) fail()
  const agenda = stepEvents.find(event => event.id === agendaEventId)
  if (!agenda || agenda.type !== "cognitive.agenda" || agenda.taskId !== owner.rootTaskId || agenda.userId !== owner.userId
    || started.causationId !== agendaEventId || !sequenceBefore(agenda, started)) fail()
  const agendaSeq = sequence(agenda.sequence), usageSeq = sequence(usageEvent.sequence)
  const modelPipeline = stepEvents.filter(event => {
    const eventSeq = sequence(event.sequence)
    return eventSeq !== null && agendaSeq !== null && usageSeq !== null && eventSeq > agendaSeq && eventSeq <= usageSeq
  }).sort((left, right) => {
    const a = sequence(left.sequence)!, b = sequence(right.sequence)!
    return a < b ? -1 : a > b ? 1 : 0
  })
  if (modelPipeline.length !== 3 || modelPipeline[0]?.id !== started.id || modelPipeline[1]?.id !== completed.id || modelPipeline[2]?.id !== usageEvent.id) fail()
  await assertRootBudgetWaitEventOutbox(client, owner, started)
  await assertRootBudgetWaitEventOutbox(client, owner, completed)
  await assertRootBudgetWaitEventOutbox(client, owner, usageEvent)
  const between = events.filter(event => {
    const seq = sequence(event.sequence), usageSeq = sequence(usageEvent.sequence), closeSeq = sequence(close.sequence)
    return seq !== null && usageSeq !== null && closeSeq !== null && seq > usageSeq && seq < closeSeq
  })
  await assertRootBudgetWaitCompletionChain(client, owner, { stepId, items, events: between, usageEvent, closeEvent: close,
    modelToolCallCount: completedBody.toolCallCount })
  await assertRootBudgetWaitEventOutbox(client, owner, close)
}

function closePayloadValid(payload: Row | null, stepId: string, rootTaskId: string, toolCallCount: number): boolean {
  if (!payload || payload.stepId !== stepId || payload.status !== "completed" || payload.taskId !== rootTaskId) return false
  if (Object.hasOwn(payload, "toolCallCount")) return exact(payload, ["stepId", "status", "toolCallCount", "taskId"])
    && payload.toolCallCount === toolCallCount
  return toolCallCount === 0 && exact(payload, ["stepId", "status", "taskId"])
}
function sequenceBefore(left: Row, right: Row): boolean {
  const a = sequence(left.sequence), b = sequence(right.sequence)
  return a !== null && b !== null && a < b
}

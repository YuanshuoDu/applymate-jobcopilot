import { Prisma, type PrismaClient } from "@prisma/client"
import { AGENT_STREAM_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { redactSensitiveText } from "@jobcopilot/shared"

const MAX_SOURCES = 64, MAX_TEXT_LENGTH = 20_000
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
type Client = Prisma.TransactionClient
type MailboxRow = Readonly<{ id: string; sessionId: string; turnId: string; fromTaskId: string | null; toTaskId: string | null
  kind: string; targetAttemptCount: number | null; payload: unknown; idempotencyKey: string; createdAt: Date }>
type LineageRow = Readonly<{ id: string; sessionId: string; turnId: string; rootTaskId: string; parentTaskId: string | null
  path: string; depth: number }>
type TaskIdentity = Readonly<{
  id: string; sessionId: string; turnId: string; rootTaskId: string; parentTaskId: string | null; path: string; depth: number; attemptCount: number
  turnIdFromTurn: string; turnSessionId: string; turnUserId: string; turnSource: string; executionMode: string; turnRootTaskId: string | null
  rootId: string; rootSessionId: string; rootTurnId: string | null; rootRootTaskId: string | null; rootParentTaskId: string | null
  rootPath: string; rootDepth: number; rootRole: string; rootTaskType: string
}>
type EventRow = Readonly<{ sessionId: string; turnId: string; itemId: string | null; taskId: string | null; type: string
  actor: string; correlationId: string; causationId: string | null; idempotencyKey: string | null; sequence: bigint; payload: unknown }>
type ItemRow = Readonly<{ id: string; sessionId: string; turnId: string; taskId: string | null; stepId: string | null
  type: string; status: string; phase: string | null; revision: number; content: unknown }>

export type ObjectivePlanningMailboxSource = Readonly<{
  sourceKind: "task_mailbox"; sourceId: string; sourceSessionId: string; turnId: string; taskId: string; attempt: number
  delivery: "follow_up"; text: string; acceptedSequence: string; createdAt: string
}>
export type ObjectivePlanningMailboxReadOptions = Readonly<{ historical?: boolean; lockRows?: boolean }>

const messageSelect = { id: true, sessionId: true, turnId: true, fromTaskId: true, toTaskId: true, kind: true,
  targetAttemptCount: true, payload: true, idempotencyKey: true, createdAt: true } as const
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return null
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) { const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null
      result[key] = descriptor.value }
    return result
  } catch { return null }
}
function safeId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value }
function positiveInt(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0 }
function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value === value.trim() && value.length <= MAX_TEXT_LENGTH
}
function timestamp(value: unknown): value is string {
  if (typeof value !== "string") return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}
function messageText(value: unknown): string | null {
  const payload = exactRecord(value, ["text"])
  return text(payload?.text) ? payload.text : null
}
function itemText(value: unknown, clientMessageId: string, attempt: number): string | null {
  const content = exactRecord(value, ["clientMessageId", "source", "delivery", "disposition", "targetAttemptCount", "parts"])
  const parts = content?.parts
  if (!content || !Array.isArray(parts) || Object.getPrototypeOf(parts) !== Array.prototype || parts.length !== 1
    || Reflect.ownKeys(parts).length !== 2) return null
  const part = exactRecord(parts[0], ["type", "text"])
  return content.clientMessageId === clientMessageId && content.source === "user" && content.delivery === "follow_up"
    && content.disposition === "queued_follow_up" && content.targetAttemptCount === attempt
    && part?.type === "text" && text(part.text) ? part.text : null
}
function eventItemMatches(value: unknown, item: ItemRow, event: EventRow): boolean {
  const nested = exactRecord(value, ["schemaVersion", "id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "phase",
    "revision", "content", "startedAt", "completedAt", "createdAt", "updatedAt"])
  return nested?.schemaVersion === AGENT_STREAM_SCHEMA_VERSION && nested.id === event.itemId && nested.id === item.id
    && nested.sessionId === item.sessionId && nested.turnId === item.turnId && nested.stepId === null && nested.taskId === item.taskId
    && nested.type === "user_message" && nested.status === "completed" && nested.phase === "commentary" && nested.revision === 0
    && nested.content === "[REDACTED]" && [nested.startedAt, nested.completedAt, nested.createdAt, nested.updatedAt].every(timestamp)
}
function eventPayloadMatches(value: unknown, message: MailboxRow, event: EventRow, item: ItemRow, attempt: number, clientMessageId: string): boolean {
  const payload = exactRecord(value, ["messageId", "clientMessageId", "delivery", "source", "disposition", "targetAttemptCount", "item"])
  return payload?.messageId === message.id && payload.clientMessageId === redactSensitiveText(clientMessageId)
    && payload.delivery === "follow_up" && payload.source === "user" && payload.disposition === "queued_follow_up"
    && payload.targetAttemptCount === attempt && eventItemMatches(payload.item, item, event)
}
async function ownedSession(tx: Client, userId: string, sessionId: string, lockRows: boolean): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "agent_sessions"
    WHERE "id"=${sessionId} AND "userId"=${userId} ${lockRows ? Prisma.sql`FOR UPDATE` : Prisma.empty}`)
  return rows.length === 1 && rows[0]?.id === sessionId
}
async function readTaskIdentity(tx: Client, userId: string, sessionId: string, message: MailboxRow, lockRows: boolean): Promise<TaskIdentity | null> {
  if (!message.toTaskId || !safeId(message.toTaskId)) return null
  const rows = await tx.$queryRaw<TaskIdentity[]>(Prisma.sql`
    SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId", task."path", task."depth", task."attemptCount",
      turn."id" AS "turnIdFromTurn", turn."sessionId" AS "turnSessionId", turn."userId" AS "turnUserId", turn."source" AS "turnSource",
      turn."executionMode", turn."rootTaskId" AS "turnRootTaskId", root."id" AS "rootId", root."sessionId" AS "rootSessionId",
      root."turnId" AS "rootTurnId", root."rootTaskId" AS "rootRootTaskId", root."parentTaskId" AS "rootParentTaskId",
      root."path" AS "rootPath", root."depth" AS "rootDepth", root."role" AS "rootRole", root."taskType" AS "rootTaskType"
    FROM "sub_agent_tasks" AS task
    JOIN "agent_turns" AS turn ON turn."id"=task."turnId" AND turn."sessionId"=task."sessionId"
    JOIN "sub_agent_tasks" AS root ON root."id"=task."rootTaskId" AND root."sessionId"=task."sessionId"
    WHERE task."id"=${message.toTaskId} AND task."sessionId"=${sessionId} AND task."turnId"=${message.turnId}
      AND turn."userId"=${userId} AND turn."source"='user' AND turn."executionMode"='canonical_task_graph'
    ${lockRows ? Prisma.sql`FOR UPDATE OF task, turn, root` : Prisma.empty}`)
  return rows.length === 1 ? rows[0]! : null
}
async function validLineage(tx: Client, userId: string, sessionId: string, message: MailboxRow, identity: TaskIdentity): Promise<boolean> {
  const rows = await tx.$queryRaw<LineageRow[]>(Prisma.sql`
    WITH RECURSIVE lineage AS (
      SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId", task."path", task."depth",
        0 AS "hops", ARRAY[task."id"]::text[] AS "visited" FROM "sub_agent_tasks" AS task
      WHERE task."id"=${message.toTaskId} AND task."sessionId"=${sessionId} AND task."turnId"=${message.turnId} AND task."rootTaskId"=${identity.rootId}
      UNION ALL
      SELECT parent."id", parent."sessionId", parent."turnId", parent."rootTaskId", parent."parentTaskId", parent."path", parent."depth",
        child."hops"+1, child."visited" || parent."id" FROM "sub_agent_tasks" AS parent
      JOIN lineage AS child ON child."parentTaskId"=parent."id"
      WHERE parent."sessionId"=${sessionId} AND parent."turnId"=${message.turnId} AND parent."rootTaskId"=${identity.rootId}
        AND NOT parent."id"=ANY(child."visited") AND child."hops"<10
    ) SELECT "id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth" FROM lineage ORDER BY "depth" ASC`)
  let path = ""
  for (const [index, row] of [...rows].sort((a, b) => a.depth - b.depth).entries()) {
    path = index === 0 ? `/${row.id}` : `${path}/${row.id}`
    if (row.sessionId !== sessionId || row.turnId !== message.turnId || row.rootTaskId !== identity.rootId || row.depth !== index
      || row.path !== path || row.parentTaskId !== (index === 0 ? null : rows.find(candidate => candidate.depth === index - 1)?.id)) return false
  }
  return rows.length >= 2 && rows[0]?.id === identity.rootId && rows.at(-1)?.id === message.toTaskId
    && identity.id === message.toTaskId && identity.parentTaskId !== null && identity.id !== identity.rootId
    && identity.sessionId === sessionId && identity.turnId === message.turnId && identity.rootTaskId === identity.rootId
    && identity.turnIdFromTurn === message.turnId && identity.turnSessionId === sessionId && identity.turnUserId === userId
    && identity.turnSource === "user" && identity.executionMode === "canonical_task_graph" && identity.turnRootTaskId === identity.rootId
    && identity.rootSessionId === sessionId && identity.rootTurnId === message.turnId && identity.rootRootTaskId === identity.rootId
    && identity.rootParentTaskId === null && identity.rootPath === `/${identity.rootId}` && identity.rootDepth === 0
    && identity.rootRole === "orchestrator" && identity.rootTaskType === "root" && positiveInt(identity.attemptCount)
}
async function verifyMessage(tx: Client, userId: string, sessionId: string, message: MailboxRow,
  lockRows: boolean): Promise<ObjectivePlanningMailboxSource | null> {
  const rawText = messageText(message.payload), attempt = message.targetAttemptCount
  const prefix = "human-follow-up:", clientMessageId = message.idempotencyKey.startsWith(prefix) ? message.idempotencyKey.slice(prefix.length) : ""
  if (!UUID_V4.test(message.id) || message.sessionId !== sessionId || !safeId(message.turnId) || message.fromTaskId !== null
    || !message.toTaskId || message.kind !== "human_follow_up" || !positiveInt(attempt) || !text(rawText)
    || !safeId(clientMessageId) || clientMessageId.length > 128 || !(message.createdAt instanceof Date)
    || !Number.isFinite(message.createdAt.getTime())) return null
  const identity = await readTaskIdentity(tx, userId, sessionId, message, lockRows)
  if (!identity || !await validLineage(tx, userId, sessionId, message, identity) || attempt > identity.attemptCount) return null
  const key = `agent-task-follow-up-accepted:${sessionId}:${clientMessageId}`
  const events = await tx.agentEvent.findMany({ where: { sessionId, idempotencyKey: key }, take: 2,
    select: { sessionId: true, turnId: true, itemId: true, taskId: true, type: true, actor: true, correlationId: true,
      causationId: true, idempotencyKey: true, sequence: true, payload: true } }) as unknown as EventRow[]
  const event = events.length === 1 ? events[0] : null
  if (!event || !event.itemId || !UUID_V4.test(event.itemId) || typeof event.sequence !== "bigint" || event.sequence <= BigInt(0)
    || event.sessionId !== sessionId || event.turnId !== message.turnId || event.taskId !== message.toTaskId || event.type !== "input.accepted"
    || event.actor !== "user" || event.correlationId !== message.turnId || event.causationId !== null || event.idempotencyKey !== key) return null
  const itemRows = await tx.agentItem.findMany({ where: { id: event.itemId, sessionId, turnId: message.turnId }, take: 2,
    select: { id: true, sessionId: true, turnId: true, taskId: true, stepId: true, type: true, status: true, phase: true,
      revision: true, content: true } }) as unknown as ItemRow[]
  const item = itemRows.length === 1 ? itemRows[0] : null
  if (!item || item.id !== event.itemId || item.sessionId !== sessionId || item.turnId !== message.turnId || item.taskId !== message.toTaskId
    || item.stepId !== null || item.type !== "user_message" || item.status !== "completed" || item.phase !== "commentary" || item.revision !== 0
    || messageText(message.payload) !== itemText(item.content, clientMessageId, attempt)
    || !eventPayloadMatches(event.payload, message, event, item, attempt, clientMessageId)) return null
  return { sourceKind: "task_mailbox", sourceId: message.id, sourceSessionId: sessionId, turnId: message.turnId,
    taskId: message.toTaskId, attempt, delivery: "follow_up", text: rawText, acceptedSequence: event.sequence.toString(),
    createdAt: message.createdAt.toISOString() }
}

export async function readObjectivePlanningMailboxSource(tx: Client, userId: string, sessionId: string,
  messageId: string, options: ObjectivePlanningMailboxReadOptions = {}): Promise<ObjectivePlanningMailboxSource | null> {
  const lockRows = options.lockRows !== false
  if (!safeId(userId) || !safeId(sessionId) || !UUID_V4.test(messageId) || !await ownedSession(tx, userId, sessionId, lockRows)) return null
  const rows = await tx.agentMailboxMessage.findMany({ where: { id: messageId, sessionId }, select: messageSelect, take: 2 }) as unknown as MailboxRow[]
  return rows.length === 1 ? verifyMessage(tx, userId, sessionId, rows[0]!, lockRows) : null
}

export async function listObjectivePlanningMailboxSources(tx: Client, userId: string,
  sessionId: string): Promise<readonly ObjectivePlanningMailboxSource[]> {
  if (!safeId(userId) || !safeId(sessionId) || !await ownedSession(tx, userId, sessionId, false)) return []
  const rows = await tx.agentMailboxMessage.findMany({ where: { sessionId, fromTaskId: null, toTaskId: { not: null }, kind: "human_follow_up" },
    select: messageSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: MAX_SOURCES + 1 }) as unknown as MailboxRow[]
  if (rows.length > MAX_SOURCES) throw new Error("planning_instruction_unavailable")
  const sources: ObjectivePlanningMailboxSource[] = []
  for (const row of rows) { const source = await verifyMessage(tx, userId, sessionId, row, false); if (source) sources.push(source) }
  return sources
}

export type ObjectivePlanningTaskMailboxSource = ObjectivePlanningMailboxSource
export const readObjectivePlanningTaskMailboxSource = readObjectivePlanningMailboxSource
export const listObjectivePlanningTaskMailboxSources = listObjectivePlanningMailboxSources

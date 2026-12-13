import { Prisma, type PrismaClient } from "@prisma/client"
import { canonicalJson, redactSensitiveText } from "@jobcopilot/shared"
import { commandEventKey } from "@/lib/agent/control-plane/commands/transaction"

const MAX_SOURCE_CHARS = 20_000, MAX_SOURCES = 64
const SOURCE_STATUSES = ["accepted", "queued", "consumed"]
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
type Client = Prisma.TransactionClient
type Database = Pick<PrismaClient, "$transaction">
export type ObjectivePlanningInstructionScope = Readonly<{ userId: string; sessionId: string }>
export type ObjectivePlanningInstructionSource = Readonly<{ inputId: string; sourceSessionId: string; turnId: string
  delivery: "steer" | "follow_up"; text: string; acceptedSequence: string; createdAt: string }>
type InputRow = Readonly<{ id: string; sessionId: string; userId: string; targetTurnId: string | null; clientMessageId: string
  delivery: string; status: string; content: unknown; acceptedSequence: bigint; cancelledAt: Date | null; createdAt: Date }>
type RootRow = Readonly<{ id: string; sessionId: string; turnId: string; rootTaskId: string; parentTaskId: string | null
  path: string; depth: number; role: string; taskType: string }>
type EventRow = Readonly<{ id: string; sessionId: string; turnId: string; itemId: string | null; taskId: string | null
  type: string; actor: string; correlationId: string; causationId: string | null; idempotencyKey: string; sequence: bigint; payload: unknown }>
type ItemRow = Readonly<{ id: string; sessionId: string; turnId: string; taskId: string | null; stepId: string | null
  type: string; status: string; phase: string; revision: number; content: unknown }>
const inputSelect = { id: true, sessionId: true, userId: true, targetTurnId: true, clientMessageId: true, delivery: true,
  status: true, content: true, acceptedSequence: true, cancelledAt: true, createdAt: true } as const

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
function inputText(value: unknown): string | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length !== 1 || Reflect.ownKeys(value).length !== 2) return null
  const slot = Object.getOwnPropertyDescriptor(value, "0")
  const part = slot?.enumerable && Object.hasOwn(slot, "value") ? exactRecord(slot.value, ["text", "type"]) : null
  return part?.type === "text" && typeof part.text === "string" && part.text.trim().length > 0 && part.text.length <= MAX_SOURCE_CHARS
    ? part.text : null
}
function id(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value }
function dispositionMatches(delivery: string, value: unknown): boolean {
  return delivery === "steer" ? value === "steered" || value === "started"
    : delivery === "follow_up" && (value === "queued_follow_up" || value === "started")
}
function eventKey(row: InputRow): string { return `${row.sessionId}\u0000${commandEventKey(row.clientMessageId)}` }
function sourceFromRows(input: InputRow, turn: unknown, root: unknown, event: EventRow | undefined, item: ItemRow | undefined,
  historical: boolean): ObjectivePlanningInstructionSource | null {
  const text = inputText(input.content), turnRow = exactRecord(turn, ["id", "sessionId", "userId", "source", "executionMode", "rootTaskId"])
  const rootRow = exactRecord(root, ["id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType"])
  const rootId = turnRow?.rootTaskId
  if (!text || !id(input.id) || !UUID.test(input.id) || !input.targetTurnId || !id(input.clientMessageId)
    || !["steer", "follow_up"].includes(input.delivery) || input.userId === "" || !SOURCE_STATUSES.includes(input.status)
      && !(historical && input.status === "cancelled") || input.cancelledAt !== null && !historical
    || typeof input.acceptedSequence !== "bigint" || input.acceptedSequence <= BigInt(0) || !turnRow
    || turnRow.id !== input.targetTurnId || turnRow.sessionId !== input.sessionId || turnRow.userId !== input.userId
    || turnRow.source !== "user" || turnRow.executionMode !== "canonical_task_graph" || !id(rootId)
    || !rootRow || rootRow.id !== rootId || rootRow.sessionId !== input.sessionId || rootRow.turnId !== input.targetTurnId
    || rootRow.rootTaskId !== rootId || rootRow.parentTaskId !== null || rootRow.path !== `/${rootId}` || rootRow.depth !== 0
    || rootRow.role !== "orchestrator" || rootRow.taskType !== "root" || !event || !item) return null
  const payload = exactRecord(event.payload, ["clientMessageId", "delivery", "disposition", "inputId", "source"])
  const itemContent = exactRecord(item.content, ["clientMessageId", "disposition", "parts", "source"])
  const inputRef = payload?.inputId === input.id || payload?.inputId === redactSensitiveText(input.id)
  if (!payload || !itemContent || event.sessionId !== input.sessionId || event.turnId !== input.targetTurnId || event.itemId !== item.id
    || event.taskId !== null || event.type !== "input.accepted" || event.actor !== "user" || event.correlationId !== input.targetTurnId
    || event.causationId !== null || event.idempotencyKey !== commandEventKey(input.clientMessageId)
    || event.sequence !== input.acceptedSequence || !inputRef || payload.clientMessageId !== redactSensitiveText(input.clientMessageId)
    || payload.delivery !== input.delivery || payload.source !== "user" || !dispositionMatches(input.delivery, payload.disposition)
    || item.sessionId !== input.sessionId || item.turnId !== input.targetTurnId || item.taskId !== null || item.stepId !== null
    || item.type !== "user_message" || item.status !== "completed" || item.phase !== "commentary" || item.revision !== 0
    || itemContent.clientMessageId !== input.clientMessageId || itemContent.source !== "user" || itemContent.disposition !== payload.disposition
    || inputText(itemContent.parts) !== text || canonicalJson(itemContent.parts) !== canonicalJson(input.content)) return null
  const createdAt = input.createdAt instanceof Date && Number.isFinite(input.createdAt.getTime()) ? input.createdAt.toISOString() : null
  return createdAt ? { inputId: input.id, sourceSessionId: input.sessionId, turnId: input.targetTurnId,
    delivery: input.delivery as "steer" | "follow_up", text, acceptedSequence: input.acceptedSequence.toString(), createdAt } : null
}

async function verifiedSources(tx: Client, userId: string, rows: readonly InputRow[], historicalIds: ReadonlySet<string>): Promise<Map<string, ObjectivePlanningInstructionSource>> {
  if (!rows.length) return new Map()
  const turns = await tx.agentTurn.findMany({ where: { userId, id: { in: [...new Set(rows.map(row => row.targetTurnId).filter((value): value is string => !!value))] } },
    select: { id: true, sessionId: true, userId: true, source: true, executionMode: true, rootTaskId: true } })
  const rootTargets = turns.flatMap(turn => typeof turn.rootTaskId === "string" && id(turn.rootTaskId)
    ? [{ id: turn.rootTaskId, sessionId: turn.sessionId, turnId: turn.id }] : [])
  const roots = rootTargets.length ? await tx.subAgentTask.findMany({ where: { OR: rootTargets },
    select: { id: true, sessionId: true, turnId: true, rootTaskId: true, parentTaskId: true,
      path: true, depth: true, role: true, taskType: true } }) as unknown as RootRow[] : []
  const events = await tx.agentEvent.findMany({ where: { OR: rows.map(row => ({ sessionId: row.sessionId, idempotencyKey: commandEventKey(row.clientMessageId) })) },
    select: { id: true, sessionId: true, turnId: true, itemId: true, taskId: true, type: true, actor: true, correlationId: true,
      causationId: true, idempotencyKey: true, sequence: true, payload: true } }) as unknown as EventRow[]
  const itemIds = events.map(event => event.itemId).filter((value): value is string => typeof value === "string")
  const items = await tx.agentItem.findMany({ where: { id: { in: [...new Set(itemIds)] } }, select: { id: true, sessionId: true, turnId: true,
    taskId: true, stepId: true, type: true, status: true, phase: true, revision: true, content: true } }) as unknown as ItemRow[]
  const turnMap = new Map(turns.map(row => [row.id, row])), itemMap = new Map(items.map(row => [row.id, row]))
  const rootMap = new Map<string, RootRow | null>()
  for (const row of roots) rootMap.set(row.id, rootMap.has(row.id) ? null : row)
  const eventMap = new Map<string, EventRow | null>()
  for (const row of events) {
    const key = `${row.sessionId}\u0000${row.idempotencyKey}`
    eventMap.set(key, eventMap.has(key) ? null : row)
  }
  const result = new Map<string, ObjectivePlanningInstructionSource>()
  for (const row of rows) {
    const event = eventMap.get(eventKey(row))
    const turn = row.targetTurnId ? turnMap.get(row.targetTurnId) : null
    const source = sourceFromRows(row, turn, turn?.rootTaskId ? rootMap.get(turn.rootTaskId) : null, event ?? undefined,
      event?.itemId ? itemMap.get(event.itemId) : undefined, historicalIds.has(row.id))
    if (source) result.set(row.id, source)
  }
  return result
}

export async function listObjectivePlanningInstructionSources(tx: Client, scope: ObjectivePlanningInstructionScope): Promise<readonly ObjectivePlanningInstructionSource[]> {
  const rows = await tx.agentInput.findMany({ where: { sessionId: scope.sessionId, userId: scope.userId, targetTurnId: { not: null },
    delivery: { in: ["steer", "follow_up"] }, status: { in: SOURCE_STATUSES }, cancelledAt: null }, select: inputSelect,
    orderBy: { acceptedSequence: "desc" }, take: MAX_SOURCES + 1 }) as unknown as InputRow[]
  if (rows.length > MAX_SOURCES) throw new Error("planning_instruction_unavailable")
  const verified = await verifiedSources(tx, scope.userId, rows, new Set())
  return rows.flatMap(row => verified.get(row.id) ? [verified.get(row.id)!] : [])
}

export async function readObjectivePlanningInstructionSource(tx: Client, userId: string, sessionId: string | null,
  inputId: string, historical = false): Promise<ObjectivePlanningInstructionSource | null> {
  if (!UUID.test(inputId)) return null
  const inputs = await tx.agentInput.findMany({ where: { id: inputId, userId, ...(sessionId ? { sessionId } : {}) }, select: inputSelect, take: 2 }) as unknown as InputRow[]
  if (inputs.length !== 1) return null
  const rows = inputs
  if (!historical) {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "agent_inputs" WHERE "id"=${inputId}
      AND "userId"=${userId} ${sessionId ? Prisma.sql`AND "sessionId"=${sessionId}` : Prisma.empty} FOR UPDATE`
    if (locked.length !== 1 || locked[0]?.id !== inputId) return null
    const fresh = await tx.agentInput.findMany({ where: { id: inputId, userId, ...(sessionId ? { sessionId } : {}) }, select: inputSelect, take: 2 }) as unknown as InputRow[]
    if (fresh.length !== 1) return null
    rows.splice(0, 1, fresh[0]!)
  }
  const verified = await verifiedSources(tx, userId, rows, historical ? new Set([inputId]) : new Set())
  return verified.get(inputId) ?? null
}

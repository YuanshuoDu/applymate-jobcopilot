import { createHash } from "node:crypto"
import { Prisma, type PrismaClient } from "@prisma/client"
import {
  OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT, OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT,
  canonicalJson, objectivePlanningInstructionOriginMatchesSource, parseObjectivePlanningPersonaOverflowPayload,
  parseObjectivePlanningPersonaSnapshotPayload, type ObjectivePlanningPersonaSnapshotPayload,
} from "@jobcopilot/shared"
import { readObjectivePlanningInstructionSource, type ObjectivePlanningInstructionSource } from "./objective-planning-instruction-source-binding"

const MAX_ROWS = 512
const SNAPSHOT_PREFIX = "objective-planning-persona-snapshot:"
const OVERFLOW_PREFIX = "objective-planning-persona-overflow:"
const OUTBOX_PREFIX = "agent-event:agent-objective-planning-persona-"
const OUTBOX_ID_PREFIX = "agent-outbox-agent-objective-planning-persona-"

type Client = Prisma.TransactionClient
type Database = Pick<PrismaClient, "$transaction">
type Input = Readonly<{ userId: string; sessionId: string }>
type Candidate = Readonly<{ event: EventRow; key: string; payload: unknown; sequence: bigint }>
type EventRow = Readonly<{
  id: string; sessionId: string; turnId: string; taskId: string | null; itemId: string | null; sequence: bigint
  type: string; actor: string; correlationId: string; causationId: string | null; idempotencyKey: string | null
  payload: unknown; createdAt: Date
}>

export type ObjectivePlanningPersonaSnapshotView =
  | Readonly<{ kind: "not_found" }>
  | Readonly<{ kind: "not_captured" }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "overflow"; reason: "fact_limit" | "byte_limit"; observedFactCount: number }>
  | Readonly<{ kind: "captured"; capturedAt: string; facts: readonly Readonly<{
      key: string; label: string; category: string; source: string; value: string; updatedAt: string
    }>[]; instructions: readonly CapturedInstruction[] }>
type CapturedInstruction = Readonly<{ text: string; updatedAt: string; origin: InstructionOriginView }>
type InstructionOriginView = Readonly<{ kind: "legacy_unavailable" | "unavailable" }>
  | Readonly<{ kind: "verified"; sourceKind: "agent_input" | "task_mailbox"; sourceSession: "current" | "other"
      delivery: "steer" | "follow_up"; sourceText: string; sourceCreatedAt: string }>

/** Reads only a verified immutable snapshot for this owner and Session. */
export function readObjectivePlanningPersonaSnapshot(database: Database, input: Input): Promise<ObjectivePlanningPersonaSnapshotView> {
  if (!id(input.userId) || !id(input.sessionId)) return Promise.resolve({ kind: "not_found" })
  return database.$transaction(tx => readInTransaction(tx, input), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  })
}

async function readInTransaction(tx: Client, input: Input): Promise<ObjectivePlanningPersonaSnapshotView> {
  const session = await tx.agentSession.findFirst({ where: { id: input.sessionId, userId: input.userId }, select: { id: true, userId: true } })
  if (!session) return { kind: "not_found" }
  if (session.id !== input.sessionId || session.userId !== input.userId) return { kind: "unavailable" }
  const snapshotPrefix = SNAPSHOT_PREFIX + input.sessionId + ":"
  const overflowPrefix = OVERFLOW_PREFIX + input.sessionId + ":"
  const rows = await tx.agentEvent.findMany({
    where: { sessionId: input.sessionId, OR: [
      { type: { in: [OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT, OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT] } },
      { idempotencyKey: { startsWith: snapshotPrefix } }, { idempotencyKey: { startsWith: overflowPrefix } },
    ] },
    select: { id: true, sessionId: true, turnId: true, taskId: true, itemId: true, sequence: true, type: true,
      actor: true, correlationId: true, causationId: true, idempotencyKey: true, payload: true, createdAt: true },
    orderBy: { sequence: "asc" }, take: MAX_ROWS + 1,
  })
  if (rows.length > MAX_ROWS) return { kind: "unavailable" }
  const candidates: Candidate[] = []
  const overflowTurns = new Set<string>()
  for (const event of rows) {
    const parsed = candidate(event, input.sessionId)
    if (!parsed || (parsed.kind === "overflow" && overflowTurns.has(event.turnId))) return { kind: "unavailable" }
    if (parsed.kind === "overflow") overflowTurns.add(event.turnId)
    candidates.push(parsed.candidate)
  }
  if (!(await verifyOwners(tx, input, candidates)) || !(await verifyOutboxes(tx, input.sessionId, candidates))) return { kind: "unavailable" }
  const snapshots = candidates.filter(item => item.event.type === OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT)
  const overflows = candidates.filter(item => item.event.type === OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT)
  if (snapshots.length > 1 || snapshots.some(snapshot => overflows.some(value => value.event.turnId === snapshot.event.turnId
    || value.sequence >= snapshot.sequence))) return { kind: "unavailable" }
  const snapshot = snapshots[0]
  if (snapshot) {
    const payload = parseObjectivePlanningPersonaSnapshotPayload(snapshot.payload)
    const capturedAt = iso(snapshot.event.createdAt)
    if (!payload || !capturedAt) return { kind: "unavailable" }
    return { kind: "captured", capturedAt,
      facts: payload.projection.facts.filter(fact => fact.category !== "planning_instruction").map(fact => ({ key: fact.key,
        label: fact.label, category: fact.category, source: fact.source, value: fact.value, updatedAt: fact.updatedAt })),
      instructions: await capturedInstructions(tx, input.userId, input.sessionId, payload) }
  }
  const latestOverflow = overflows.at(-1)
  if (!latestOverflow) return { kind: "not_captured" }
  const overflow = parseObjectivePlanningPersonaOverflowPayload(latestOverflow.payload)
  return overflow ? { kind: "overflow", reason: overflow.reason, observedFactCount: overflow.observedFactCount } : { kind: "unavailable" }
}

async function capturedInstructions(tx: Client, userId: string,
  sessionId: string, payload: ObjectivePlanningPersonaSnapshotPayload): Promise<readonly CapturedInstruction[]> {
  const facts = payload.projection.facts.filter(fact => fact.category === "planning_instruction")
  if (payload.schemaVersion !== "applymate.objective-planning-persona-snapshot.v2") {
    return facts.map(fact => ({ text: fact.value, updatedAt: fact.updatedAt, origin: { kind: "legacy_unavailable" } }))
  }
  const byFactId = new Map(payload.instructionOrigins.entries.map(origin => [origin.factId, origin]))
  return Promise.all(facts.map(async fact => {
    const origin = byFactId.get(fact.factId)
    const source = origin ? await readObjectivePlanningInstructionSource(tx, userId, origin.sourceSessionId,
      origin.selector, { historical: true, lockRows: false }) : null
    return { text: fact.value, updatedAt: fact.updatedAt,
      origin: source && origin && objectivePlanningInstructionOriginMatchesSource(origin, source)
        ? sourceView(source, origin.sourceSessionId === sessionId ? "current" : "other") : { kind: "unavailable" as const } }
  }))
}

function sourceView(source: ObjectivePlanningInstructionSource, sourceSession: "current" | "other"): InstructionOriginView {
  return { kind: "verified", sourceKind: source.sourceKind, sourceSession,
    delivery: source.delivery, sourceText: source.text, sourceCreatedAt: source.createdAt }
}

function candidate(event: EventRow, sessionId: string): { kind: "snapshot" | "overflow"; candidate: Candidate } | null {
  if (event.sessionId !== sessionId || !id(event.id) || !id(event.turnId) || !id(event.taskId)
    || event.itemId !== null || event.actor !== "orchestrator" || event.correlationId !== event.taskId || event.causationId !== null
    || !positiveSequence(event.sequence)) return null
  const snapshotKey = SNAPSHOT_PREFIX + sessionId + ":v1"
  if (event.type === OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT && event.idempotencyKey === snapshotKey
    && event.id === eventId(snapshotKey)) {
    const payload = parseJson(event.payload)
    if (!parseObjectivePlanningPersonaSnapshotPayload(payload)) return null
    return { kind: "snapshot", candidate: { event, key: event.idempotencyKey, payload, sequence: event.sequence } }
  }
  const overflowKey = OVERFLOW_PREFIX + sessionId + ":" + event.turnId + ":v1"
  if (event.type === OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT && event.idempotencyKey === overflowKey
    && event.id === eventId(overflowKey)) {
    const payload = parseJson(event.payload)
    if (!parseObjectivePlanningPersonaOverflowPayload(payload)) return null
    return { kind: "overflow", candidate: { event, key: event.idempotencyKey, payload, sequence: event.sequence } }
  }
  return null
}

async function verifyOwners(tx: Client, input: Input, candidates: readonly Candidate[]): Promise<boolean> {
  if (!candidates.length) return true
  const turns = await tx.agentTurn.findMany({ where: { sessionId: input.sessionId, userId: input.userId,
    OR: candidates.map(({ event }) => ({ id: event.turnId, rootTaskId: event.taskId })) },
    select: { id: true, sessionId: true, userId: true, source: true, executionMode: true, rootTaskId: true }, take: MAX_ROWS + 1 })
  if (turns.length !== candidates.length) return false
  const turnMap = new Map(turns.map(turn => [turn.id, turn]))
  if (turnMap.size !== turns.length || candidates.some(({ event }) => {
    const turn = turnMap.get(event.turnId)
    return !turn || turn.sessionId !== input.sessionId || turn.userId !== input.userId || turn.rootTaskId !== event.taskId
      || turn.source !== "user" || turn.executionMode !== "canonical_task_graph"
  })) return false
  const roots = await tx.subAgentTask.findMany({ where: { sessionId: input.sessionId, OR: candidates.map(({ event }) => ({
    id: event.taskId!, turnId: event.turnId, rootTaskId: event.taskId!, parentTaskId: null, role: "orchestrator", taskType: "root",
  })) }, select: { id: true, sessionId: true, turnId: true, rootTaskId: true, parentTaskId: true, role: true, taskType: true }, take: MAX_ROWS + 1 })
  if (roots.length !== candidates.length) return false
  const rootMap = new Map(roots.map(root => [root.id, root]))
  return rootMap.size === roots.length && candidates.every(({ event }) => {
    const root = rootMap.get(event.taskId!)
    return !!root && root.sessionId === input.sessionId && root.turnId === event.turnId && root.rootTaskId === event.taskId
      && root.parentTaskId === null && root.role === "orchestrator" && root.taskType === "root"
  })
}

async function verifyOutboxes(tx: Client, sessionId: string, candidates: readonly Candidate[]): Promise<boolean> {
  const rows = await tx.agentOutbox.findMany({ where: { aggregateId: sessionId, OR: [
    { idempotencyKey: { startsWith: OUTBOX_PREFIX } }, { id: { startsWith: OUTBOX_ID_PREFIX } },
  ] },
    select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true }, take: MAX_ROWS + 1 })
  if (rows.length > MAX_ROWS || rows.length !== candidates.length) return false
  const byKey = new Map(rows.map(row => [row.idempotencyKey, row]))
  if (byKey.size !== rows.length) return false
  return candidates.every(candidate => {
    const { event, key, payload, sequence } = candidate
    const expectedKey = "agent-event:" + event.id
    const outbox = byKey.get(expectedKey)
    if (!outbox) return false
    const expectedPayload = { eventId: event.id, sessionId, turnId: event.turnId, taskId: event.taskId!, itemId: null,
      sequence: sequence.toString(), type: event.type, actor: "orchestrator", correlationId: event.taskId!, causationId: null,
      idempotencyKey: key, payload }
    try { return outbox.id === "agent-outbox-" + event.id && outbox.topic === "agent.events" && outbox.aggregateId === sessionId
      && outbox.idempotencyKey === expectedKey && canonical(outbox.payload) === canonical(expectedPayload) } catch { return false }
  })
}

function canonical(value: unknown): string { return canonicalJson(value) }
function parseJson(value: unknown): unknown { if (typeof value !== "string") return value; try { return JSON.parse(value) as unknown } catch { return undefined } }
function eventId(key: string): string { return "agent-objective-planning-persona-" + createHash("sha256").update(key).digest("hex") }
function positiveSequence(value: unknown): value is bigint { return typeof value === "bigint" && value > BigInt(0) }
function iso(value: unknown): string | null { return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null }
function id(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value }

import { createHash } from "node:crypto"
import { Buffer } from "node:buffer"
import { canonicalJson } from "@jobcopilot/shared"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey, parseCognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { lockTurnEngineOpenSession, lockTurnEngineOwnedTurn, type TurnEngineQueryClient as QueryClient, type TurnEngineRow as Row } from "./turn-engine-owner-sql.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import type { TurnExecutionIdentity } from "./turn-execution-types.js"
import type { StepContext } from "../context/step-context-builder.js"
import { assertSessionWorkAdmission } from "../session-gate.js"

export type AgendaContextBindingScope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string }>
export type AgendaContextBindingMetadata = Readonly<{ scope: AgendaContextBindingScope; digest: string; ownerId: string; leaseVersion: number }>
export type AgendaContextBindingEventInput = Omit<TurnEngineEventInput, "owner"> &
  ({ readonly owner: ExecutionOwnerFence; readonly identity?: never } | { readonly identity: TurnExecutionIdentity; readonly owner?: never })
export function createAgendaContextEventBinder(identity: TurnExecutionIdentity) {
  let binding: Readonly<{ scope: AgendaContextBindingScope; context: StepContext }> | null = null
  return {
    bind(context: StepContext, enabled: boolean) {
      binding = enabled && identity.kind === "turn" && identity.taskId === identity.rootTaskId
        ? { scope: { userId: identity.userId, sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId, stepId: context.stepId }, context } : null
    },
    attach<T extends object>(event: T, type: string) {
      if (binding && (type === COGNITIVE_AGENDA_EVENT_TYPE || type === "model.started"))
        attachAgendaContextBinding(event as T & AgendaContextBindingEventInput, binding.scope, binding.context)
    },
  }
}
type ContextBinding = AgendaContextBindingMetadata
const contextBindings = new WeakMap<object, ContextBinding>()
const DOMAIN = "applymate:ordinary-objective-step-context:v1\0"
export const PRIVATE_AGENDA_CONTEXT_OUTBOX_TOPIC = "agent.private.step-context-binding.v1"
const PRIVATE_RECEIPT_SCHEMA = "agent-harness.step-context-binding.v1"
const MAX_CONTEXT_BYTES = 8 * 1024 * 1024
const SCOPE_FIELDS = ["userId", "sessionId", "turnId", "rootTaskId", "stepId"] as const

function safeId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value }
function validScope(scope: AgendaContextBindingScope): boolean { return SCOPE_FIELDS.every(key => safeId(scope[key])) }
function sameScope(left: AgendaContextBindingScope, right: AgendaContextBindingScope): boolean {
  return SCOPE_FIELDS.every(key => left[key] === right[key])
}
function expectedAgendaKey(scope: AgendaContextBindingScope): string | null {
  const key = cognitiveAgendaReceiptIdempotencyKey(scope.stepId)
  return key ? `turn:${scope.turnId}:event:${key}` : null
}
function eventOwner(event: AgendaContextBindingEventInput): ExecutionOwnerFence { return event.owner ?? event.identity }
function validBoundEvent(event: AgendaContextBindingEventInput, scope: AgendaContextBindingScope): boolean {
  const owner = eventOwner(event)
  if (!validScope(scope) || owner.kind !== "turn" || owner.userId !== scope.userId || owner.sessionId !== scope.sessionId
    || owner.turnId !== scope.turnId || owner.taskId !== scope.rootTaskId || owner.rootTaskId !== scope.rootTaskId
    || !safeId(owner.ownerId) || !Number.isSafeInteger(owner.leaseVersion) || owner.leaseVersion < 1
    || event.itemId !== null || event.actor !== undefined || event.correlationId !== scope.stepId || !safeId(event.id)) return false
  if (event.type === COGNITIVE_AGENDA_EVENT_TYPE) return event.idempotencyKey === expectedAgendaKey(scope)
    && parseCognitiveAgendaReceipt(event.payload, { sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId: scope.stepId }) !== null
  if (event.type !== "model.started" || event.idempotencyKey !== `turn:${scope.turnId}:event:model-started:${scope.stepId}`) return false
  const payload = parsedRecord(event.payload)
  return Boolean(payload && Object.keys(payload).sort().join("\0") === ["model", "provider", "taskId"].join("\0")
    && payload.taskId === scope.rootTaskId && safeId(payload.model) && safeId(payload.provider))
}

/** Attach non-serializable evidence to the exact agenda or model-start event input. */
export function attachAgendaContextBinding(event: AgendaContextBindingEventInput, scope: AgendaContextBindingScope, context: StepContext): void {
  const digest = digestAgendaStepContext(context, scope)
  if (!digest || !validBoundEvent(event, scope)) throw new Error("agenda_context_binding_invalid")
  const owner = eventOwner(event)
  if (owner.kind !== "turn") throw new Error("agenda_context_binding_invalid")
  const next = Object.freeze({ scope: Object.freeze({ ...scope }), digest, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion })
  const existing = contextBindings.get(event)
  if (existing && (!sameScope(existing.scope, next.scope) || existing.digest !== next.digest
    || existing.ownerId !== next.ownerId || existing.leaseVersion !== next.leaseVersion)) throw new Error("agenda_context_binding_conflict")
  contextBindings.set(event, next)
}

/** Carry only the process-private WeakMap record when a trusted writer clones an event. */
export function carryAgendaContextBinding<T extends object>(source: object, target: T): T {
  const binding = contextBindings.get(source)
  if (!binding) return target
  const candidate = target as AgendaContextBindingEventInput
  if (!validBoundEvent(candidate, binding.scope)) throw new Error("agenda_context_binding_target_invalid")
  const owner = eventOwner(candidate)
  if (owner.kind !== "turn" || owner.ownerId !== binding.ownerId || owner.leaseVersion !== binding.leaseVersion) throw new Error("agenda_context_binding_target_invalid")
  const existing = contextBindings.get(target)
  if (existing && (!sameScope(existing.scope, binding.scope) || existing.digest !== binding.digest
    || existing.ownerId !== binding.ownerId || existing.leaseVersion !== binding.leaseVersion)) throw new Error("agenda_context_binding_conflict")
  contextBindings.set(target, binding)
  return target
}

export function hasAgendaContextBinding(event: unknown): event is AgendaContextBindingEventInput {
  return typeof event === "object" && event !== null && contextBindings.has(event)
}

export function inspectAgendaContextBinding(event: unknown): AgendaContextBindingMetadata | null {
  if (typeof event !== "object" || event === null) return null
  const binding = contextBindings.get(event)
  if (!binding || !validBoundEvent(event as AgendaContextBindingEventInput, binding.scope)) return null
  const owner = eventOwner(event as AgendaContextBindingEventInput)
  return owner.kind === "turn" && owner.ownerId === binding.ownerId && owner.leaseVersion === binding.leaseVersion ? binding : null
}

/** A digest is evidence of equality only; it is not an execution capability. */
export function digestAgendaStepContext(context: StepContext, scope: AgendaContextBindingScope): string | null {
  if (context.schemaVersion !== "agent-harness.v2" || context.sessionId !== scope.sessionId || context.turnId !== scope.turnId
    || context.stepId !== scope.stepId || !validScope(scope)
    || typeof context.inputThroughSequence !== "bigint" || context.inputThroughSequence < 0n) return null
  try {
    const serialized = canonicalJson({ scope, context: { ...context, inputThroughSequence: context.inputThroughSequence.toString() } })
    if (Buffer.byteLength(serialized, "utf8") > MAX_CONTEXT_BYTES) return null
    return createHash("sha256").update(DOMAIN, "utf8").update(serialized, "utf8").digest("hex")
  } catch { return null }
}

type ReceiptRow = Row & { id?: unknown; topic?: unknown; aggregateId?: unknown; idempotencyKey?: unknown; payload?: unknown
  publishedAt?: unknown; attemptCount?: unknown; lastError?: unknown; agendaPayload?: unknown }

function receiptIdentity(scope: AgendaContextBindingScope, stepId: string, agendaEventId: string, digest: string, ownerId: string, leaseVersion: number) {
  return { schemaVersion: PRIVATE_RECEIPT_SCHEMA, ...scope, stepId, agendaEventId, digest, ownerId, leaseVersion }
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "string") return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null))
  try { return plainRecord(JSON.parse(value) as unknown) } catch { return false }
}

function parsedRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") { try { return parsedRecord(JSON.parse(value) as unknown) } catch { return null } }
  return plainRecord(value) ? value as Record<string, unknown> : null
}

function exactReceipt(row: ReceiptRow, scope: AgendaContextBindingScope, stepId: string, agendaEventId: string, digest: string): boolean {
  const expectedKey = `agent-step-context-binding:v1:${agendaEventId}`
  const expectedId = `agent-outbox-step-context:${agendaEventId}`
  const payload = parsedRecord(row.payload)
  const expectedKeys = ["schemaVersion", ...SCOPE_FIELDS, "agendaEventId", "digest", "ownerId", "leaseVersion"].sort().join("\0")
  return row.id === expectedId && row.topic === PRIVATE_AGENDA_CONTEXT_OUTBOX_TOPIC && row.aggregateId === scope.sessionId
    && row.idempotencyKey === expectedKey && row.publishedAt == null && Number(row.attemptCount) === 0 && row.lastError == null
    && Boolean(payload) && Object.keys(payload!).sort().join("\0") === expectedKeys
    && payload!.schemaVersion === PRIVATE_RECEIPT_SCHEMA && SCOPE_FIELDS.every(key => payload![key] === scope[key])
    && payload!.agendaEventId === agendaEventId && payload!.digest === digest && safeId(payload!.ownerId)
    && Number.isSafeInteger(payload!.leaseVersion) && Number(payload!.leaseVersion) >= 1
}

/** Persist the digest beside the event, but never in its public payload or event outbox row. */
export async function persistAgendaContextBinding(client: QueryClient, event: TurnEngineEventInput, agendaEventId: string, created: boolean): Promise<void> {
  const binding = contextBindings.get(event)
  if (!binding || event.type !== COGNITIVE_AGENDA_EVENT_TYPE || !safeId(agendaEventId) || !validBoundEvent(event, binding.scope)
    || event.owner.kind !== "turn" || event.owner.ownerId !== binding.ownerId || event.owner.leaseVersion !== binding.leaseVersion
    || (created && event.id !== agendaEventId)) throw new Error("agenda_context_binding_invalid")
  const scope = binding.scope, stepId = scope.stepId, digest = binding.digest
  if (!created) {
    if (!await readAgendaContextBinding(client, scope, stepId, agendaEventId, digest)) throw new Error("agenda_context_binding_receipt_missing")
    return
  }
  const receipt = receiptIdentity(scope, stepId, agendaEventId, digest, binding.ownerId, binding.leaseVersion)
  const key = `agent-step-context-binding:v1:${agendaEventId}`
  await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
    VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING`,
  [`agent-outbox-step-context:${agendaEventId}`, PRIVATE_AGENDA_CONTEXT_OUTBOX_TOPIC, scope.sessionId, key, JSON.stringify(receipt)])
  if (!await readAgendaContextBinding(client, scope, stepId, agendaEventId, digest)) throw new Error("agenda_context_binding_receipt_conflict")
}

async function exactBindingRow(client: QueryClient, scope: AgendaContextBindingScope, stepId: string,
  agendaEventId: string, expectedDigest?: string): Promise<ReceiptRow | null> {
  if (!validScope(scope) || stepId !== scope.stepId || !safeId(agendaEventId)) return null
  const key = `agent-step-context-binding:v1:${agendaEventId}`
  const idempotencyKey = expectedAgendaKey(scope)
  if (!idempotencyKey) return null
  try {
    const rows = (await client.query<ReceiptRow>(`SELECT binding."id", binding."topic", binding."aggregateId", binding."idempotencyKey", binding."payload",
        binding."publishedAt", binding."attemptCount", binding."lastError", agenda."payload" AS "agendaPayload"
      FROM "agent_outbox" AS binding
      JOIN "agent_events" AS agenda ON agenda."id" = $6 AND agenda."sessionId" = $2 AND agenda."turnId" = $3 AND agenda."taskId" = $4
        AND agenda."type" = 'cognitive.agenda' AND agenda."actor" = 'orchestrator' AND agenda."itemId" IS NULL
        AND agenda."correlationId" = $5 AND agenda."idempotencyKey" = $9
      JOIN "agent_sessions" AS session ON session."id" = agenda."sessionId" AND session."userId" = $1
      JOIN "agent_turns" AS turn ON turn."id" = agenda."turnId" AND turn."sessionId" = session."id" AND turn."userId" = session."userId"
        AND turn."rootTaskId" = $4
      JOIN "agent_steps" AS step ON step."id" = $5 AND step."sessionId" = session."id" AND step."turnId" = turn."id" AND step."taskId" = $4
      WHERE binding."id" = $7 OR binding."idempotencyKey" = $8
      ORDER BY binding."id" LIMIT 2`,
    [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, stepId, agendaEventId,
      `agent-outbox-step-context:${agendaEventId}`, key, idempotencyKey])).rows
    const saved = rows[0], payload = saved && parsedRecord(saved.payload), digest = payload?.digest
    if (rows.length !== 1 || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)
      || (expectedDigest !== undefined && digest !== expectedDigest) || !exactReceipt(saved!, scope, stepId, agendaEventId, digest)) return null
    const agenda = parseCognitiveAgendaReceipt(rows[0]!.agendaPayload, { sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId })
    return agenda ? saved! : null
  } catch { return null }
}

/** Return the unique exact receipt only when its canonical agenda still matches. */
export async function readAgendaContextBinding(client: QueryClient, scope: AgendaContextBindingScope, stepId: string,
  agendaEventId: string, digest: string): Promise<boolean> {
  return !!await exactBindingRow(client, scope, stepId, agendaEventId, digest)
}

/** Startup recovery may read, but never invent, the digest sealed before model.started. */
export async function readAgendaContextBindingDigest(client: QueryClient, scope: AgendaContextBindingScope,
  stepId: string, agendaEventId: string): Promise<string | null> {
  const row = await exactBindingRow(client, scope, stepId, agendaEventId)
  const digest = parsedRecord(row?.payload)?.digest
  return typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) ? digest : null
}

/** Prove the current lease and exact persisted agenda before allowing model.started. */
export async function assertAgendaContextModelStart(client: QueryClient, event: TurnEngineEventInput): Promise<void> {
  const binding = inspectAgendaContextBinding(event), owner = event.owner
  if (!binding || event.type !== "model.started" || owner.kind !== "turn" || !event.causationId
    || !await lockTurnEngineOpenSession(client, owner) || !await lockTurnEngineOwnedTurn(client, owner, true)) {
    throw new Error("agenda_context_model_start_scope_invalid")
  }
  await assertSessionWorkAdmission(client, owner)
  if (!await readAgendaContextBinding(client, binding.scope, binding.scope.stepId, event.causationId, binding.digest)) {
    throw new Error("agenda_context_model_start_receipt_missing")
  }
}

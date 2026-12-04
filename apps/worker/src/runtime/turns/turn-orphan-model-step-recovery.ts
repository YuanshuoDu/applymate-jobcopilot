import { createHmac, timingSafeEqual } from "node:crypto"
import type pg from "pg"
import type { TurnEngineEventInput } from "./turn-engine-types.js"

export const ORPHAN_MODEL_STEP_TOPIC = "agent.turn.orphan_model_step"
const VERSION = "agent-harness.v2.orphan-model-step-witness.v1"
const DOMAIN = "applymate.orphan-model-step-witness.v1"
const MAX_INT = 2_147_483_647
const MAX_SEQUENCE = 9_223_372_036_854_775_807n
const FIELDS = ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "rootAttempt", "stepId", "stepOrdinal",
  "stepStartedEventId", "stepStartedSequence", "agendaEventId", "agendaSequence", "modelStartedEventId", "modelStartedSequence",
  "oldLeaseOwnerId", "oldLeaseVersion", "oldLeaseStartedAt", "oldLeaseExpiresAt", "reclaimedAt", "queuedLeaseVersion", "queuedRevision"] as const

export type OrphanModelStepFacts = Readonly<{
  schemaVersion: typeof VERSION; userId: string; sessionId: string; turnId: string; rootTaskId: string; rootAttempt: 1
  stepId: string; stepOrdinal: number; stepStartedEventId: string; stepStartedSequence: string
  agendaEventId: string; agendaSequence: string; modelStartedEventId: string; modelStartedSequence: string
  oldLeaseOwnerId: string; oldLeaseVersion: number; oldLeaseStartedAt: string; oldLeaseExpiresAt: string; reclaimedAt: string
  queuedLeaseVersion: number; queuedRevision: number
}>
export type OrphanModelStepEnvelope = Readonly<{ id: string; topic: typeof ORPHAN_MODEL_STEP_TOPIC; aggregateId: string;
  idempotencyKey: string; payload: OrphanModelStepFacts & Readonly<{ mac: string }> }>
export type OrphanModelStepCurrentClaim = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string;
  rootAttempt: number; leaseOwnerId: string; leaseVersion: number }>

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value), own = Reflect.ownKeys(value)
  return (proto === Object.prototype || proto === null) && own.length === keys.length && own.every(key => typeof key === "string"
    && keys.includes(key) && Object.getOwnPropertyDescriptor(value, key)?.enumerable === true
    && "value" in Object.getOwnPropertyDescriptor(value, key)!)
}
function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}
function integer(value: unknown, min: number, max = MAX_INT): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
}
function seq(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return undefined
  const result = BigInt(value)
  return result <= MAX_SEQUENCE ? result : undefined
}
function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return undefined
  const date = new Date(value), time = date.getTime()
  return Number.isFinite(time) && date.toISOString() === value ? time : undefined
}
function facts(value: unknown): OrphanModelStepFacts | undefined {
  if (!exact(value, FIELDS) || value.schemaVersion !== VERSION || value.rootAttempt !== 1
    || !["userId", "sessionId", "turnId", "rootTaskId", "stepId", "stepStartedEventId", "agendaEventId", "modelStartedEventId", "oldLeaseOwnerId"].every(key => id(value[key]))
    || !integer(value.stepOrdinal, 0) || !integer(value.oldLeaseVersion, 1, MAX_INT - 2)
    || !integer(value.queuedLeaseVersion, 2, MAX_INT - 1) || value.queuedLeaseVersion !== value.oldLeaseVersion + 1
    || !integer(value.queuedRevision, 1)) return undefined
  const step = seq(value.stepStartedSequence), agenda = seq(value.agendaSequence), model = seq(value.modelStartedSequence)
  const start = timestamp(value.oldLeaseStartedAt), expiry = timestamp(value.oldLeaseExpiresAt), reclaimed = timestamp(value.reclaimedAt)
  if (step === undefined || agenda === undefined || model === undefined || !(step < agenda && agenda < model)
    || new Set([value.stepStartedEventId, value.agendaEventId, value.modelStartedEventId]).size !== 3
    || start === undefined || expiry === undefined || reclaimed === undefined || !(start < expiry && expiry <= reclaimed)) return undefined
  return Object.freeze(Object.fromEntries(FIELDS.map(key => [key, value[key]]))) as OrphanModelStepFacts
}
function secretValue(secret: unknown): string | undefined {
  return typeof secret === "string" && secret.trim().length > 0 ? secret.trim() : undefined
}
function digest(secret: string, label: string, value: OrphanModelStepFacts): string {
  return createHmac("sha256", secret).update(`${DOMAIN}:${label}\0${JSON.stringify(FIELDS.map(key => value[key]))}`, "utf8").digest("hex")
}
function locator(value: Pick<OrphanModelStepFacts, "userId" | "sessionId" | "turnId" | "rootTaskId" | "rootAttempt" | "queuedLeaseVersion">, secret: string) {
  const identity = createHmac("sha256", secret).update(`${DOMAIN}:identity\0${JSON.stringify([VERSION, value.userId, value.sessionId,
    value.turnId, value.rootTaskId, value.rootAttempt, value.queuedLeaseVersion])}`, "utf8").digest("hex")
  return Object.freeze({ id: `agent-orphan-model-step-${identity}`, topic: ORPHAN_MODEL_STEP_TOPIC, aggregateId: value.sessionId,
    idempotencyKey: `orphan-model-step:${identity}` })
}
/** Locates only the immediately preceding reclaimed generation; the MAC still binds the entire witness. */
export function orphanModelStepWitnessLocator(claim: OrphanModelStepCurrentClaim, secret: unknown) {
  const key = secretValue(secret)
  if (!key || !claim || !id(claim.userId) || !id(claim.sessionId) || !id(claim.turnId) || !id(claim.rootTaskId)
    || !id(claim.leaseOwnerId) || claim.rootAttempt !== 1 || !integer(claim.leaseVersion, 3)) return undefined
  return locator({ userId: claim.userId, sessionId: claim.sessionId, turnId: claim.turnId, rootTaskId: claim.rootTaskId,
    rootAttempt: 1, queuedLeaseVersion: claim.leaseVersion - 1 }, key)
}
function signatureMatches(actual: unknown, expected: string): boolean {
  return typeof actual === "string" && /^[0-9a-f]{64}$/.test(actual)
    && timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))
}
export function sealOrphanModelStepWitness(input: unknown, secret: unknown): OrphanModelStepEnvelope | undefined {
  const value = facts(input), key = secretValue(secret)
  if (!value || !key) return undefined
  const mac = digest(key, "mac", value)
  return Object.freeze({ ...locator(value, key), payload: Object.freeze({ ...value, mac }) })
}
/** A valid signature is necessary but does not replace transaction-locked ownership and evidence checks. */
export function verifyOrphanModelStepWitness(envelope: unknown, claim: OrphanModelStepCurrentClaim, secret: unknown): OrphanModelStepFacts | undefined {
  if (!exact(envelope, ["id", "topic", "aggregateId", "idempotencyKey", "payload"])
    || !exact(envelope.payload, [...FIELDS, "mac"])) return undefined
  const key = secretValue(secret), raw = envelope.payload
  const value = facts(Object.fromEntries(FIELDS.map(field => [field, raw[field]])))
  if (!key || !value || !signatureMatches(raw.mac, digest(key, "mac", value))) return undefined
  const expected = orphanModelStepWitnessLocator(claim, key)
  if (!expected || envelope.topic !== expected.topic || envelope.aggregateId !== expected.aggregateId
    || envelope.id !== expected.id || envelope.idempotencyKey !== expected.idempotencyKey
    || claim.userId !== value.userId || claim.sessionId !== value.sessionId
    || claim.turnId !== value.turnId || claim.rootTaskId !== value.rootTaskId || claim.rootAttempt !== 1
    || claim.leaseVersion !== value.queuedLeaseVersion + 1) return undefined
  return value
}

export const ORPHAN_MODEL_STEP_WITNESS_SCHEMA_VERSION = VERSION

const START_TOPIC = "agent.turn.orphan_model_start"
const START_DOMAIN = "applymate.orphan-model-start-binding.v1"
const START_FIELDS = ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "rootAttempt", "stepId",
  "modelStartedEventId", "leaseOwnerId", "leaseVersion", "leaseStartedAt"] as const
export type OrphanModelStartFacts = Readonly<{ schemaVersion: typeof START_DOMAIN; userId: string; sessionId: string; turnId: string;
  rootTaskId: string; rootAttempt: 1; stepId: string; modelStartedEventId: string; leaseOwnerId: string;
  leaseVersion: number; leaseStartedAt: string }>
type StartEnvelope = Readonly<{ id: string; topic: string; aggregateId: string; idempotencyKey: string;
  payload: OrphanModelStartFacts & Readonly<{ mac: string }> }>

function startEnvelope(value: OrphanModelStartFacts, secret: string): StartEnvelope {
  const identity = createHmac("sha256", secret).update(`${START_DOMAIN}:identity\0${JSON.stringify([
    value.userId, value.sessionId, value.turnId, value.rootTaskId, value.stepId, value.leaseVersion,
  ])}`).digest("hex")
  const mac = createHmac("sha256", secret).update(`${START_DOMAIN}:mac\0${JSON.stringify(START_FIELDS.map(key => value[key]))}`).digest("hex")
  return { id: `agent-orphan-model-start-${identity}`, topic: START_TOPIC, aggregateId: value.sessionId,
    idempotencyKey: `orphan-model-start:${identity}`, payload: { ...value, mac } }
}

/** A matching signed start is necessary; the caller must also re-read the locked rows. */
export function verifyOrphanModelStartWitness(envelope: unknown, expected: OrphanModelStartFacts, secret: unknown): boolean {
  const key = secretValue(secret)
  if (!key || !exact(envelope, ["id", "topic", "aggregateId", "idempotencyKey", "payload"])
    || !exact(envelope.payload, [...START_FIELDS, "mac"]) || !exact(expected, START_FIELDS)
    || expected.schemaVersion !== START_DOMAIN || expected.rootAttempt !== 1 || !integer(expected.leaseVersion, 1)
    || ![expected.userId, expected.sessionId, expected.turnId, expected.rootTaskId, expected.stepId,
      expected.modelStartedEventId, expected.leaseOwnerId].every(id) || timestamp(expected.leaseStartedAt) === undefined) return false
  const signed = startEnvelope(expected, key), payload = envelope.payload
  return envelope.id === signed.id && envelope.topic === signed.topic && envelope.aggregateId === signed.aggregateId
    && envelope.idempotencyKey === signed.idempotencyKey && START_FIELDS.every(field => payload[field] === expected[field])
    && signatureMatches(payload.mac, signed.payload.mac)
}

/** Prepare only a genuinely new event, while the admission transaction still owns its locks. */
export async function prepareOrphanModelStartWitness(client: Pick<pg.PoolClient, "query">, event: TurnEngineEventInput):
  Promise<undefined | ((persistedEventId: string) => Promise<void>)> {
  const secret = secretValue(process.env.AGENT_WORKER_SECRET), owner = event.owner
  if (!secret || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || event.type !== "model.started"
    || event.actor !== undefined || event.itemId !== null || !id(event.correlationId) || !id(event.id)
    || event.idempotencyKey !== `turn:${owner.turnId}:event:model-started:${event.correlationId}`) return undefined
  const result = await client.query<Record<string, unknown>>(`SELECT turn."source", turn."executionMode", turn."input", turn."rootTaskId",
      turn."leaseStartedAt", EXISTS (SELECT 1 FROM "agent_events" AS event
        WHERE event."sessionId" = $1 AND event."idempotencyKey" = $7) AS "eventExists"
    FROM "agent_turns" AS turn JOIN "agent_steps" AS step ON step."sessionId" = turn."sessionId"
      AND step."turnId" = turn."id" AND step."taskId" = turn."rootTaskId" AND step."id" = $8
      AND step."attempt" = 1 AND step."status" = 'streaming'
    WHERE turn."sessionId" = $1 AND turn."id" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
      AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6 AND turn."status" = 'in_progress'
      AND turn."leaseExpiresAt" > clock_timestamp()`,
  [owner.sessionId, owner.turnId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion, event.idempotencyKey, event.correlationId])
  const row = result.rows[0], startedAt = row?.leaseStartedAt
  if (result.rows.length !== 1 || !row || row.eventExists !== false || row.source !== "user" || row.executionMode !== "canonical_task_graph"
    || !(startedAt instanceof Date) || !Number.isFinite(startedAt.getTime())) return undefined
  const { ordinaryObjectiveScope } = await import("./turn-ordinary-objective-agenda-admission.js")
  if (!ordinaryObjectiveScope(row, owner)) return undefined
  const facts: OrphanModelStartFacts = { schemaVersion: START_DOMAIN, userId: owner.userId, sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, rootAttempt: 1, stepId: event.correlationId,
    modelStartedEventId: event.id, leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion, leaseStartedAt: startedAt.toISOString() }
  return async persistedEventId => {
    if (persistedEventId !== facts.modelStartedEventId) throw new Error("orphan_model_start_identity_conflict")
    const sealed = startEnvelope(facts, secret)
    const inserted = await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
      VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT DO NOTHING`,
    [sealed.id, sealed.topic, sealed.aggregateId, sealed.idempotencyKey, JSON.stringify(sealed.payload)])
    if (inserted.rowCount !== 1) throw new Error("orphan_model_start_witness_conflict")
  }
}

export const ORPHAN_MODEL_START_SCHEMA_VERSION = START_DOMAIN

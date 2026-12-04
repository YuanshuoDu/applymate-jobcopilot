import { createHmac, timingSafeEqual } from "node:crypto"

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

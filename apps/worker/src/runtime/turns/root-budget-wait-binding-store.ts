import type { HarnessModelRequest } from "@jobcopilot/agent-model"
import { types as nodeTypes } from "node:util"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { StepContext } from "../context/step-context-builder.js"
import type { TurnLease } from "./lease.js"
import { assertLatestRootBudgetWait, lockRootBudgetWaitScope, validateRootBudgetWaitAnchor,
  type RootBudgetWaitPool } from "../subagents/root-budget-wait-db.js"
import { bindRootBudgetWaitConsumerLease, consumeRootBudgetWaitOutcomes, withRootBudgetWaitConsumerTransaction } from "../subagents/root-budget-wait-consumer.js"
import { rootBudgetWaitCandidateStepId, type RootBudgetWaitProjection } from "../subagents/root-budget-wait-protocol.js"
import { rootBudgetWaitContextMatchesRequest, rootBudgetWaitModelRequestDigest } from "../subagents/root-budget-wait-model-request.js"
import { lockRootBudgetWaitTurnScope } from "./root-budget-wait-step-store.js"
import type { TurnEngineStep } from "./turn-engine-types.js"

type JsonSnapshot = null | boolean | number | string | JsonSnapshot[] | { readonly [key: string]: JsonSnapshot }
const REQUEST_KEYS = new Set(["schemaVersion", "provider", "model", "messages", "tools", "capabilities", "outputSchema", "toolChoice", "continuation", "maxOutputTokens", "signal", "metadata"])
const METADATA_KEYS = new Set(["sessionId", "turnId", "stepId", "taskId", "userId", "featureId", "traceId"])
function isTypeBoxMetadata(key: symbol, value: unknown): boolean {
  if (key === Symbol.for("TypeBox.Kind")) return typeof value === "string" && value.length > 0 && value.length <= 64
  if (key === Symbol.for("TypeBox.Optional")) return value === "Optional"
  return key === Symbol.for("TypeBox.Readonly") && value === "Readonly"
}

function invalidSnapshot(): never { throw new Error("root_budget_wait_request_snapshot_invalid") }
function ownDataRecord(value: unknown, allowed?: ReadonlySet<string>, allowTypeBoxMetadata = false): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || nodeTypes.isProxy(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const result: Row = {}
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key === "symbol") {
      if (!allowTypeBoxMetadata || !descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || !isTypeBoxMetadata(key, descriptor.value)) return null
      continue
    }
    if (key === "toJSON" || allowed && !allowed.has(key)) return null
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null
    Object.defineProperty(result, key, { value: descriptor.value, enumerable: true, writable: true, configurable: true })
  }
  return result
}
function cloneJson(value: unknown, ancestors = new WeakSet<object>(), allowTypeBoxMetadata = false): JsonSnapshot {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (!value || typeof value !== "object" || nodeTypes.isProxy(value) || ancestors.has(value)) return invalidSnapshot()
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const length = value.length, keys = Reflect.ownKeys(value)
      if (Object.getPrototypeOf(value) !== Array.prototype || !Number.isSafeInteger(length) || keys.length !== length + 1
        || !keys.includes("length") || keys.some(key => key !== "length" && (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= length))) return invalidSnapshot()
      const result: JsonSnapshot[] = []
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return invalidSnapshot()
        result.push(cloneJson(descriptor.value, ancestors, allowTypeBoxMetadata))
      }
      return result
    }
    const record = ownDataRecord(value, undefined, allowTypeBoxMetadata)
    if (!record) return invalidSnapshot()
    const result: Record<string, JsonSnapshot> = {}
    for (const key of Object.keys(record).sort()) Object.defineProperty(result, key, {
      value: cloneJson(record[key], ancestors, allowTypeBoxMetadata), enumerable: true, writable: true, configurable: true,
    })
    return result
  } finally { ancestors.delete(value) }
}
function freezeJson(value: JsonSnapshot): JsonSnapshot {
  if (value && typeof value === "object") {
    if (Array.isArray(value)) value.forEach(child => freezeJson(child))
    else Object.values(value).forEach(child => freezeJson(child))
    Object.freeze(value)
  }
  return value
}
export function snapshotRootBudgetWaitModelRequest(value: HarnessModelRequest): HarnessModelRequest {
  const request = ownDataRecord(value, REQUEST_KEYS)
  if (!request || !["schemaVersion", "provider", "model", "messages", "tools", "capabilities", "signal", "metadata"].every(key => Object.hasOwn(request, key))) return invalidSnapshot()
  const signal = request.signal
  if (typeof AbortSignal === "undefined" || !(signal instanceof AbortSignal) || nodeTypes.isProxy(signal) || Object.isFrozen(signal)) return invalidSnapshot()
  const metadata = ownDataRecord(request.metadata, METADATA_KEYS)
  if (!metadata || !["sessionId", "turnId", "stepId", "taskId"].every(key => typeof metadata[key] === "string")) return invalidSnapshot()
  const clonedMetadata: Record<string, JsonSnapshot> = {}
  for (const key of Object.keys(metadata).sort()) if (metadata[key] !== undefined) Object.defineProperty(clonedMetadata, key, {
    value: cloneJson(metadata[key]), enumerable: true, writable: true, configurable: true,
  })
  const copy = (key: string): JsonSnapshot => freezeJson(cloneJson(request[key], new WeakSet<object>(), key === "tools"))
  const snapshot = {
    schemaVersion: request.schemaVersion,
    provider: request.provider,
    model: request.model,
    messages: copy("messages") as unknown as HarnessModelRequest["messages"],
    tools: copy("tools") as HarnessModelRequest["tools"],
    capabilities: copy("capabilities") as HarnessModelRequest["capabilities"],
    ...(request.outputSchema === undefined ? {} : { outputSchema: copy("outputSchema") }),
    ...(request.toolChoice === undefined ? {} : { toolChoice: copy("toolChoice") }),
    ...(request.continuation === undefined ? {} : { continuation: copy("continuation") }),
    ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: copy("maxOutputTokens") }),
    signal,
    metadata: freezeJson(clonedMetadata) as unknown as HarnessModelRequest["metadata"],
  }
  return Object.freeze(snapshot) as HarnessModelRequest
}
type Row = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const text = (value: unknown): value is string => typeof value === "string" && ID.test(value)
const date = (value: unknown): Date | null => {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}
const json = (value: unknown): string => JSON.stringify(value)
const sameJson = (a: unknown, b: unknown): boolean => json(a) === json(b)
function fail(code: string): never { throw new Error(code) }
function sequence(value: unknown): bigint | null {
  const raw = typeof value === "bigint" ? value.toString() : String(value ?? "")
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null
  const parsed = BigInt(raw)
  return parsed <= 9_223_372_036_854_775_807n ? parsed : null
}
function ids(value: unknown): string[] | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  return Array.isArray(parsed) && parsed.length <= 256 && parsed.every(text) && new Set(parsed).size === parsed.length ? parsed : null
}
function modelProfileMatches(value: unknown, request: HarnessModelRequest): boolean {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false
  const profile = parsed as Record<string, unknown>
  return profile.provider === request.provider && profile.model === request.model
}
function sameLease(left: TurnLease, right: TurnLease): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.turnId === right.turnId && left.ownerId === right.ownerId
    && left.leaseVersion === right.leaseVersion && date(left.leaseStartedAt)?.getTime() === date(right.leaseStartedAt)?.getTime()
    && date(left.leaseExpiresAt)?.getTime() === date(right.leaseExpiresAt)?.getTime()
}
function lease(owner: TurnExecutionOwnerFence, turn: Row): TurnLease {
  const leaseStartedAt = date(turn.leaseStartedAt), leaseExpiresAt = date(turn.leaseExpiresAt)
  if (!leaseStartedAt || !leaseExpiresAt) fail("root_budget_wait_turn_fenced")
  return { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, ownerId: owner.ownerId,
    leaseVersion: owner.leaseVersion, leaseStartedAt, leaseExpiresAt }
}

export type RootBudgetWaitBindingInput = Readonly<{
  owner: TurnExecutionOwnerFence
  waitId: string
  context: StepContext
  preparedRequest: HarnessModelRequest
}>
export type RootBudgetWaitBindingResult = Readonly<{
  kind: "bound" | "bound_replay"
  step: TurnEngineStep
  waitId: string
  outcomeDigest: string
  contextDigest: string
  projection: RootBudgetWaitProjection
  preparedRequest: HarnessModelRequest
}>

async function assertRealInputFence(client: pg.PoolClient, owner: TurnExecutionOwnerFence, stepId: string,
  cursor: bigint, inputIds: readonly string[]): Promise<void> {
  const rows = await client.query<Row>(`SELECT "id", "sessionId", "targetTurnId", "userId", "delivery", "status", "acceptedSequence", "consumedByStepId", "consumedAt"
    FROM "agent_inputs" WHERE "sessionId" = $1 AND "targetTurnId" = $2 AND "userId" = $3 AND "status" = 'consumed'
      AND "consumedByStepId" = $4 ORDER BY "acceptedSequence", "id" FOR SHARE`, [owner.sessionId, owner.turnId, owner.userId, stepId])
  const actual = rows.rows.map(row => row.id)
  if (!sameJson(actual, inputIds)) fail("root_budget_wait_input_fence_invalid")
  for (const row of rows.rows) {
    const accepted = sequence(row.acceptedSequence)
    if (!text(row.id) || row.sessionId !== owner.sessionId || row.targetTurnId !== owner.turnId || row.userId !== owner.userId
      || !["steer", "follow_up"].includes(String(row.delivery)) || row.status !== "consumed" || row.consumedByStepId !== stepId
      || !date(row.consumedAt) || accepted === null || accepted > cursor) fail("root_budget_wait_input_fence_invalid")
  }
}

export async function bindRootBudgetWakeCandidate(pool: RootBudgetWaitPool, input: RootBudgetWaitBindingInput): Promise<RootBudgetWaitBindingResult> {
  const { owner, waitId, context } = input
  const preparedRequest = snapshotRootBudgetWaitModelRequest(input.preparedRequest)
  const candidateId = rootBudgetWaitCandidateStepId(waitId)
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || ![owner.userId, owner.sessionId, owner.turnId, owner.taskId, owner.ownerId, waitId].every(text)
    || !candidateId || context.schemaVersion !== "agent-harness.v2" || context.sessionId !== owner.sessionId || context.turnId !== owner.turnId || context.stepId !== candidateId
    || preparedRequest.metadata.sessionId !== owner.sessionId || preparedRequest.metadata.turnId !== owner.turnId
    || preparedRequest.metadata.stepId !== candidateId || preparedRequest.metadata.taskId !== owner.rootTaskId
    || typeof context.inputThroughSequence !== "bigint" || context.inputThroughSequence < 0n) fail("root_budget_wait_binding_input_invalid")
  const contextIds = ids(context.consumedInputIds), semanticDigest = rootBudgetWaitModelRequestDigest(preparedRequest)
  if (!contextIds || !semanticDigest) fail("root_budget_wait_context_invalid")
  return withRootBudgetWaitConsumerTransaction({ pool, userId: owner.userId, work: async ({ transaction, client }) => {
    const locked = await lockRootBudgetWaitTurnScope(client, owner)
    const consumerLease = await bindRootBudgetWaitConsumerLease({ transaction, owner, rootTaskId: owner.rootTaskId, now: locked.now })
    const currentLease = lease(owner, locked.turn)
    if (consumerLease.transaction !== transaction || !sameLease(consumerLease.lease, currentLease)) fail("root_budget_wait_turn_fenced")
    const scope = await lockRootBudgetWaitScope(client, { userId: owner.userId, sessionId: owner.sessionId, waitId })
    const wait = scope.wait
    if (wait.id !== waitId || wait.userId !== owner.userId || wait.sessionId !== owner.sessionId || wait.turnId !== owner.turnId
      || wait.rootTaskId !== owner.rootTaskId || wait.protocolVersion !== 1 || !["ready", "timed_out", "scope_conflict"].includes(wait.status)
      || !await validateRootBudgetWaitAnchor(client, wait)) fail("root_budget_wait_binding_scope_invalid")
    await assertLatestRootBudgetWait(client, wait)
    const stepRows = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"
      FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 FOR UPDATE`,
    [candidateId, owner.sessionId, owner.turnId, owner.rootTaskId])
    const step = stepRows.rows[0], ordinal = Number(step?.ordinal), storedCursor = sequence(step?.inputThroughSequence), storedIds = ids(step?.consumedInputIds)
    if (!step || step.id !== candidateId || step.sessionId !== owner.sessionId || step.turnId !== owner.turnId || step.taskId !== owner.rootTaskId
      || !Number.isSafeInteger(ordinal) || ordinal <= 0 || Number(step.attempt) !== 1 || storedCursor !== context.inputThroughSequence
      || !storedIds || !sameJson(storedIds, contextIds) || !modelProfileMatches(step.modelProfileSnapshot, preparedRequest)) fail("root_budget_wait_candidate_fence_invalid")
    await assertRealInputFence(client, owner, candidateId, storedCursor, storedIds)

    const results = await consumeRootBudgetWaitOutcomes({ transaction: consumerLease.transaction, lease: consumerLease.lease, turn: consumerLease.turn, now: consumerLease.now, stepId: candidateId })
    if (results.length !== 1 || results[0]!.waitId !== waitId || results[0]!.stepId !== candidateId) fail("root_budget_wait_binding_outcome_invalid")
    const outcome = results[0]!, expected = { waitId, outcomeDigest: outcome.outcomeDigest, projection: outcome.projection }
    if (!rootBudgetWaitContextMatchesRequest(context, preparedRequest, expected)) fail("root_budget_wait_context_mismatch")
    if (outcome.kind === "bound_replay") {
      if (wait.consumedAt == null || outcome.contextDigest !== semanticDigest || step.status === "queued") fail("root_budget_wait_binding_replay_mismatch")
      return { kind: "bound_replay", step: { id: candidateId, ordinal }, waitId, outcomeDigest: outcome.outcomeDigest,
        contextDigest: semanticDigest, projection: outcome.projection, preparedRequest }
    }
    if (wait.consumedAt != null || step.status !== "queued") fail("root_budget_wait_binding_already_consumed")
    const binding = await client.query(`INSERT INTO "agent_root_budget_wait_bindings"
      ("waitId", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "inputThroughSequence", "consumedInputIds", "outcomeDigest", "contextDigest")
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10) ON CONFLICT ("waitId") DO NOTHING`,
    [waitId, owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, candidateId, storedCursor.toString(), json(storedIds), outcome.outcomeDigest, semanticDigest])
    if (binding.rowCount !== 1) fail("root_budget_wait_binding_insert_conflict")
    const consumed = await client.query(`UPDATE "agent_root_budget_waits" SET "consumedAt" = $1, "updatedAt" = $1
      WHERE "id" = $2 AND "userId" = $3 AND "sessionId" = $4 AND "turnId" = $5 AND "rootTaskId" = $6
        AND "status" IN ('ready', 'timed_out', 'scope_conflict') AND "consumedAt" IS NULL`,
    [locked.now, waitId, owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId])
    if (consumed.rowCount !== 1) fail("root_budget_wait_consume_conflict")
    const completed = await client.query(`UPDATE "agent_steps" SET "status" = 'completed', "completedAt" = $1
      WHERE "id" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "taskId" = $5 AND "attempt" = 1 AND "status" = 'waiting_for_dependency'`,
    [locked.now, wait.stepId, owner.sessionId, owner.turnId, owner.rootTaskId])
    if (completed.rowCount !== 1) fail("root_budget_wait_step_complete_conflict")
    const started = await client.query(`UPDATE "agent_steps" SET "status" = 'streaming', "startedAt" = $1
      WHERE "id" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "taskId" = $5 AND "attempt" = 1 AND "status" = 'queued'`,
    [locked.now, candidateId, owner.sessionId, owner.turnId, owner.rootTaskId])
    if (started.rowCount !== 1) fail("root_budget_wait_candidate_start_conflict")
    return { kind: "bound", step: { id: candidateId, ordinal }, waitId, outcomeDigest: outcome.outcomeDigest,
      contextDigest: semanticDigest, projection: outcome.projection, preparedRequest }
  } })
}

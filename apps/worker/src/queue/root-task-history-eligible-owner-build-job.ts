import { createHash } from "node:crypto"
import type { TenantScope } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import { DelayedError, UnrecoverableError, type Job } from "bullmq"
import type pg from "pg"
import {
  isRootTaskHistoryEligibleSourceGeneration, ROOT_TASK_HISTORY_ELIGIBLE_INITIAL_GENERATION,
} from "../runtime/context/root-task-history-eligible-directory-generation.js"
import {
  isTrustedRootTaskHistoryOwnerBuildStartAnchor, rootTaskHistoryOwnerBuildStartAnchorIdentityFromJob,
  rootTaskHistoryOwnerBuildStartAnchorJobFields, ROOT_TASK_HISTORY_OWNER_BUILD_START_ANCHOR_JOB_FIELDS,
  type RootTaskHistoryOwnerBuildStartAnchor, type RootTaskHistoryOwnerBuildStartAnchorJobFields,
} from "./root-task-history-owner-build-start-anchor.js"
import {
  runRootTaskHistoryEligibleOwnerBuildStep, type RootTaskHistoryEligibleOwnerBuildAdmission, type RootTaskHistoryEligibleOwnerBuildIntent,
} from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import {
  canonicalUserId, closedIntent, closedRecord,
  createRootTaskHistoryEligibleOwnerBuildJobDataV3, parseRootTaskHistoryEligibleOwnerBuildJobDataV3,
  rootTaskHistoryEligibleOwnerBuildJobV3Id, sameRootTaskHistoryEligibleOwnerBuildJobPayload,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3,
  type RootTaskHistoryEligibleOwnerBuildJobDataV3,
} from "./root-task-history-eligible-owner-build-job-wire.js"

export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME = "root-task-history-eligible-owner-build"
export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME = "root-task-history-eligible-owner-build-v3"
export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME = "owner-build-step"
export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA = "agent-harness.v2.root-task-history-eligible-owner-build-job.v1"
export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2 = "agent-harness.v2.root-task-history-eligible-owner-build-job.v2"
export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS = 30_000
export const ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE = "native-explicit-v3"
const DELAY_MS = 500
const ID_PREFIX = "root-task-history-eligible-owner-build-"
const SEMANTICS = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION

type V1Data = Readonly<{
  schemaVersion: typeof ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA
  semanticsVersion: typeof SEMANTICS
  userId: string
}> & RootTaskHistoryEligibleOwnerBuildIntent
export type RootTaskHistoryEligibleOwnerBuildJobDataV2 = Readonly<{
  schemaVersion: typeof ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2
  semanticsVersion: typeof SEMANTICS
  userId: string
}> & RootTaskHistoryOwnerBuildStartAnchorJobFields & RootTaskHistoryEligibleOwnerBuildIntent
export type RootTaskHistoryEligibleOwnerBuildJobData = V1Data | RootTaskHistoryEligibleOwnerBuildJobDataV2 | RootTaskHistoryEligibleOwnerBuildJobDataV3

const BINDING: unique symbol = Symbol("rootTaskHistoryEligibleOwnerBuildJob")
type BindingFor<Data extends RootTaskHistoryEligibleOwnerBuildJobData> = Readonly<{
  readonly [BINDING]: true
  id: string
  name: typeof ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME
  queueName: Data extends RootTaskHistoryEligibleOwnerBuildJobDataV3 ? typeof ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME : typeof ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME
  data: Data
}>
export type RootTaskHistoryEligibleOwnerBuildJobBinding = BindingFor<V1Data> | BindingFor<RootTaskHistoryEligibleOwnerBuildJobDataV2> | BindingFor<RootTaskHistoryEligibleOwnerBuildJobDataV3>
const trustedBindings = new WeakSet<RootTaskHistoryEligibleOwnerBuildJobBinding>()

export type RootTaskHistoryOwnerBuildDelivery = Pick<Job<unknown>, "queueName" | "name" | "id" | "data" | "token" | "attemptsStarted"
  | "repeatJobKey" | "extendLock" | "moveToDelayed">
type Completion = Readonly<{ status: "unavailable" }> | Readonly<{ status: "bootstrapped" | "ready"; replayed: boolean }>
type Processor = (job: RootTaskHistoryOwnerBuildDelivery, token?: string) => Promise<Completion>

export function parseRootTaskHistoryEligibleOwnerBuildJobData(value: unknown): RootTaskHistoryEligibleOwnerBuildJobData | undefined {
  const prefix = ["schemaVersion", "semanticsVersion", "userId"]
  if (closedIntent(value, prefix)) {
    const data = value as V1Data
    return data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA
      && data.semanticsVersion === SEMANTICS && canonicalUserId(data.userId) ? data : undefined
  }
  const v3 = parseRootTaskHistoryEligibleOwnerBuildJobDataV3(value)
  if (v3) return v3
  if (!closedIntent(value, [...prefix, ...ROOT_TASK_HISTORY_OWNER_BUILD_START_ANCHOR_JOB_FIELDS])) return undefined
  const data = value as RootTaskHistoryEligibleOwnerBuildJobDataV2
  return data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2
    && data.semanticsVersion === SEMANTICS && canonicalUserId(data.userId)
    && rootTaskHistoryOwnerBuildStartAnchorIdentityFromJob(data) ? data : undefined
}
function jobId(data: RootTaskHistoryEligibleOwnerBuildJobData): string {
  if (data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3) return rootTaskHistoryEligibleOwnerBuildJobV3Id(data)
  const key = data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA
    ? [data.schemaVersion, data.semanticsVersion, data.userId, data.expectedConsentVersion, data.kind,
      data.kind === "advance" ? data.expectedSourceGeneration : null]
    : [data.schemaVersion, data.semanticsVersion, data.userId, data.expectedConsentVersion, data.kind,
      data.kind === "advance" ? data.expectedSourceGeneration : null, data.sourceSessionId, data.sourceTurnId,
      data.sourceRootTaskId, data.nativeStartEventId, data.nativeStartEventIdempotencyKey,
      data.nativeStartOutboxId, data.nativeStartOutboxTopic,
      data.nativeStartOutboxIdempotencyKey, data.startWitnessEventId, data.startWitnessXid8]
  return ID_PREFIX + createHash("sha256").update(JSON.stringify(key)).digest("hex")
}
function queueFor(data: RootTaskHistoryEligibleOwnerBuildJobData) {
  return data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
    ? ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME : ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME
}
function issueBinding<Data extends RootTaskHistoryEligibleOwnerBuildJobData>(data: Data): BindingFor<Data> {
  const binding = Object.freeze({ [BINDING]: true as const, id: jobId(data),
    name: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME, queueName: queueFor(data) as BindingFor<Data>["queueName"], data })
  trustedBindings.add(binding as RootTaskHistoryEligibleOwnerBuildJobBinding)
  return binding
}

/** Issue a private binding from the trusted owner scope, never from a delivered job's data. */
export function bindRootTaskHistoryEligibleOwnerBuildJob(scope: TenantScope,
  intent: RootTaskHistoryEligibleOwnerBuildIntent): BindingFor<V1Data>
export function bindRootTaskHistoryEligibleOwnerBuildJob(scope: TenantScope,
  intent: RootTaskHistoryEligibleOwnerBuildIntent, anchor: RootTaskHistoryOwnerBuildStartAnchor): BindingFor<RootTaskHistoryEligibleOwnerBuildJobDataV2>
export function bindRootTaskHistoryEligibleOwnerBuildJob(scope: TenantScope,
  intent: RootTaskHistoryEligibleOwnerBuildIntent, anchor?: RootTaskHistoryOwnerBuildStartAnchor): RootTaskHistoryEligibleOwnerBuildJobBinding {
  if (!closedRecord(scope, ["userId"]) || !canonicalUserId(scope.userId) || !closedIntent(intent)) {
    throw new TypeError("root_task_history_owner_build_binding_invalid")
  }
  if (anchor === undefined) {
    const data: V1Data = Object.freeze({ ...intent, schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA,
      semanticsVersion: SEMANTICS, userId: scope.userId })
    return issueBinding(data)
  }
  if (!isTrustedRootTaskHistoryOwnerBuildStartAnchor(anchor) || anchor.userId !== scope.userId) {
    throw new TypeError("root_task_history_owner_build_binding_invalid")
  }
  const sourceAnchor = rootTaskHistoryOwnerBuildStartAnchorJobFields(anchor)
  if (!sourceAnchor) throw new TypeError("root_task_history_owner_build_binding_invalid")
  const data: RootTaskHistoryEligibleOwnerBuildJobDataV2 = Object.freeze({ ...intent,
    schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2, semanticsVersion: SEMANTICS,
    userId: scope.userId, ...sourceAnchor })
  return issueBinding(data)
}
export function bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(scope: TenantScope,
  intent: RootTaskHistoryEligibleOwnerBuildIntent, anchor: RootTaskHistoryOwnerBuildStartAnchor): BindingFor<RootTaskHistoryEligibleOwnerBuildJobDataV3> {
  const data = createRootTaskHistoryEligibleOwnerBuildJobDataV3(scope, intent, anchor)
  if (!data) throw new TypeError("root_task_history_owner_build_binding_invalid")
  return issueBinding(data)
}
export function restoreRootTaskHistoryEligibleOwnerBuildJobBinding(value: unknown): RootTaskHistoryEligibleOwnerBuildJobBinding | undefined {
  const parsed = parseRootTaskHistoryEligibleOwnerBuildJobData(value)
  if (parsed?.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2) return issueBinding(Object.freeze({ ...parsed }))
  if (parsed?.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3) return issueBinding(Object.freeze({ ...parsed }))
  return undefined
}
export function restoreRootTaskHistoryEligibleOwnerBuildIntentBinding(userId: string, id: string, payload: unknown): RootTaskHistoryEligibleOwnerBuildJobBinding | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined
  const field = (key: string) => Object.getOwnPropertyDescriptor(payload, key)?.value
  const schema = field("schemaVersion")
  if (schema === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2 || schema === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3) {
    const binding = restoreRootTaskHistoryEligibleOwnerBuildJobBinding(payload)
    return binding?.data.userId === userId && binding.id === id && sameRootTaskHistoryEligibleOwnerBuildJobPayload(payload, binding.data) ? binding : undefined
  }
  const kind: unknown = field("kind"), expectedConsentVersion: unknown = field("expectedConsentVersion")
  if (typeof expectedConsentVersion !== "number") return undefined
  const expectedSourceGeneration: unknown = field("expectedSourceGeneration")
  const intent = kind === "bootstrap" ? { kind, expectedConsentVersion } as const
    : kind === "advance" && typeof expectedSourceGeneration === "string" ? { kind, expectedConsentVersion, expectedSourceGeneration } as const : undefined
  const binding = intent && bindRootTaskHistoryEligibleOwnerBuildJob({ userId }, intent)
  return binding?.id === id && sameRootTaskHistoryEligibleOwnerBuildJobPayload(payload, binding.data) ? binding : undefined
}
function exactDelivery(job: RootTaskHistoryOwnerBuildDelivery): { id: string; data: RootTaskHistoryEligibleOwnerBuildJobData } | undefined {
  const { id, name, queueName, repeatJobKey } = job
  if (typeof id !== "string" || name !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME || repeatJobKey !== undefined) return undefined
  const data = parseRootTaskHistoryEligibleOwnerBuildJobData(job.data)
  return data && queueFor(data) === queueName && jobId(data) === id ? { id, data } : undefined
}
function assertStarted(job: RootTaskHistoryOwnerBuildDelivery): void {
  if (!Number.isSafeInteger(job.attemptsStarted) || job.attemptsStarted < 1) {
    throw new UnrecoverableError("root_task_history_owner_build_delivery_invalid")
  }
}
function currentToken(job: RootTaskHistoryOwnerBuildDelivery, token: unknown): token is string {
  return typeof token === "string" && token !== "0" && token.length > 0 && token.length <= 512
    && token.trim() === token && !token.includes("\0") && job.token === token
}
/** Selects one durable intent. Redis data is never a trusted build binding. */
export function inspectRootTaskHistoryEligibleOwnerBuildDelivery(job: RootTaskHistoryOwnerBuildDelivery, token?: string,
  privateMode?: typeof ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE): Readonly<{ jobId: string; userId: string }> {
  const received = exactDelivery(job)
  if (!received) throw new UnrecoverableError("root_task_history_owner_build_identity_invalid")
  assertStarted(job)
  if (!currentToken(job, token)) throw new Error("root_task_history_owner_build_lock_unconfirmed")
  const nativeV3 = received.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
  if (nativeV3 !== (privateMode === ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE)) {
    throw new UnrecoverableError(nativeV3 ? "root_task_history_owner_build_v3_requires_explicit_processor" : "root_task_history_owner_build_identity_invalid")
  }
  return { jobId: received.id, userId: received.data.userId }
}
export function confirmsRootTaskHistoryOwnerBuildCertificate(value: unknown, data: Extract<RootTaskHistoryEligibleOwnerBuildJobData, { kind: "advance" }>): boolean {
  return closedRecord(value, ["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "verifierRevision"])
    && value.userId === data.userId && value.semanticsVersion === data.semanticsVersion
    && value.sourceGeneration === data.expectedSourceGeneration && isRootTaskHistoryEligibleSourceGeneration(value.producerRevision)
    && isRootTaskHistoryEligibleSourceGeneration(value.verifierRevision)
}
function resultInvalid(): Error { return new Error("root_task_history_owner_build_result_invalid") }

export async function confirmRootTaskHistoryOwnerBuildLease(job: RootTaskHistoryOwnerBuildDelivery,
  binding: RootTaskHistoryEligibleOwnerBuildJobBinding, token?: string): Promise<string> {
  if (!trustedBindings.has(binding) || exactDelivery(job)?.id !== binding.id)
    throw new UnrecoverableError("root_task_history_owner_build_identity_invalid")
  assertStarted(job)
  if (!currentToken(job, token) || await job.extendLock(token, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS) !== 1
    || exactDelivery(job)?.id !== binding.id || !currentToken(job, token)) throw new Error("root_task_history_owner_build_lock_unconfirmed")
  return token
}
export async function delayRootTaskHistoryOwnerBuildDelivery(job: RootTaskHistoryOwnerBuildDelivery,
  binding: RootTaskHistoryEligibleOwnerBuildJobBinding, token: string): Promise<never> {
  if (exactDelivery(job)?.id !== binding.id || !currentToken(job, token)) throw new Error("root_task_history_owner_build_lock_unconfirmed")
  await job.moveToDelayed(Date.now() + DELAY_MS, token)
  throw new DelayedError()
}

/** Without an exact process-private binding there is no processor to register. */
export function createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool: Pick<pg.Pool, "connect">,
  binding: RootTaskHistoryEligibleOwnerBuildJobBinding, requireCurrentIntent: RootTaskHistoryEligibleOwnerBuildAdmission): Processor
export function createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool: Pick<pg.Pool, "connect">,
  binding?: RootTaskHistoryEligibleOwnerBuildJobBinding): Processor | undefined
export function createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool: Pick<pg.Pool, "connect">,
  binding?: RootTaskHistoryEligibleOwnerBuildJobBinding, requireCurrentIntent?: RootTaskHistoryEligibleOwnerBuildAdmission): Processor | undefined {
  if (binding === undefined) return undefined
  if (!trustedBindings.has(binding)) throw new TypeError("root_task_history_owner_build_binding_invalid")
  if (binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3) {
    return async () => { throw new UnrecoverableError("root_task_history_owner_build_v3_requires_explicit_processor") }
  }
  if (binding.data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2 && requireCurrentIntent === undefined) {
    throw new TypeError("root_task_history_owner_build_v2_anchor_required")
  }
  const data = binding.data, scope = Object.freeze({ userId: data.userId })
  const { expectedConsentVersion } = data
  const intent: RootTaskHistoryEligibleOwnerBuildIntent = Object.freeze(data.kind === "bootstrap"
    ? { kind: "bootstrap", expectedConsentVersion } : { kind: "advance", expectedConsentVersion, expectedSourceGeneration: data.expectedSourceGeneration })

  return async (job, token) => {
    const confirmedToken = await confirmRootTaskHistoryOwnerBuildLease(job, binding, token)
    const result = await (requireCurrentIntent === undefined
      ? runRootTaskHistoryEligibleOwnerBuildStep(pool, scope, intent)
      : runRootTaskHistoryEligibleOwnerBuildStep(pool, scope, intent, requireCurrentIntent))
    if (result?.status === "unavailable" && closedRecord(result, ["status"])) return { status: "unavailable" }
    if (data.kind === "bootstrap") {
      if (result?.status !== "bootstrapped" || !closedRecord(result, ["status", "sourceGeneration", "replayed"])
        || result.sourceGeneration !== ROOT_TASK_HISTORY_ELIGIBLE_INITIAL_GENERATION || typeof result.replayed !== "boolean") {
        throw resultInvalid()
      }
      return { status: "bootstrapped", replayed: result.replayed }
    }
    if (result?.status === "ready" && closedRecord(result, ["status", "certificate", "replayed"])
      && typeof result.replayed === "boolean" && confirmsRootTaskHistoryOwnerBuildCertificate(result.certificate, data)) {
      return { status: "ready", replayed: result.replayed }
    }
    if (result?.status !== "advanced" || !closedRecord(result, ["status", "phase", "sourceGeneration"])
      || (result.phase !== "producer" && result.phase !== "verifier") || result.sourceGeneration !== data.expectedSourceGeneration) {
      throw resultInvalid()
    }
    return delayRootTaskHistoryOwnerBuildDelivery(job, binding, confirmedToken)
  }
}

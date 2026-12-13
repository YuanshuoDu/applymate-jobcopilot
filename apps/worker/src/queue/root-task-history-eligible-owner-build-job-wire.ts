import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import type { TenantScope } from "@jobcopilot/agent-protocol"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "../runtime/context/root-task-history-origin.js"
import {
  isTrustedRootTaskHistoryOwnerBuildStartAnchor, rootTaskHistoryOwnerBuildStartAnchorIdentityFromJob,
  rootTaskHistoryOwnerBuildStartAnchorJobFields, ROOT_TASK_HISTORY_OWNER_BUILD_START_ANCHOR_JOB_FIELDS,
  type RootTaskHistoryOwnerBuildStartAnchor,
} from "./root-task-history-owner-build-start-anchor.js"
import type { RootTaskHistoryEligibleOwnerBuildIntent } from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "../runtime/context/root-task-history-eligible-directory-generation.js"
import { isEligibleHistoryIdentifier } from "../runtime/context/root-task-history-eligible-run-insert.js"

export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 = "agent-harness.v2.root-task-history-eligible-owner-build-job.v3"
const V2_SCHEMA = "agent-harness.v2.root-task-history-eligible-owner-build-job.v2"
const SEMANTICS = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
export type RootTaskHistoryEligibleOwnerBuildJobDataV3 = Readonly<{
  schemaVersion: typeof ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
  semanticsVersion: typeof SEMANTICS
  userId: string
  sourceSessionId: string
  sourceTurnId: string
  sourceRootTaskId: string
  nativeStartEventId: string
  nativeStartEventIdempotencyKey: string
  nativeStartOutboxId: string
  nativeStartOutboxTopic: "agent.events"
  nativeStartOutboxIdempotencyKey: string
  startWitnessEventId: string
  startWitnessXid8: string
}> & RootTaskHistoryEligibleOwnerBuildIntent

export function closedRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === fields.length
    && fields.every(field => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field)
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value")
    })
}
export function canonicalUserId(value: unknown): value is string {
  return isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value
}
export function consentVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 && !Object.is(value, -0)
}
export function closedIntent(value: unknown, prefix: readonly string[] = []): value is RootTaskHistoryEligibleOwnerBuildIntent {
  const fields = [...prefix, "kind", "expectedConsentVersion"]
  if (closedRecord(value, fields)) return value.kind === "bootstrap" && consentVersion(value.expectedConsentVersion)
  return closedRecord(value, [...fields, "expectedSourceGeneration"]) && value.kind === "advance"
    && consentVersion(value.expectedConsentVersion) && isRootTaskHistoryEligibleSourceGeneration(value.expectedSourceGeneration)
}

export function parseRootTaskHistoryEligibleOwnerBuildJobDataV3(value: unknown): RootTaskHistoryEligibleOwnerBuildJobDataV3 | undefined {
  const prefix = ["schemaVersion", "semanticsVersion", "userId", ...ROOT_TASK_HISTORY_OWNER_BUILD_START_ANCHOR_JOB_FIELDS]
  if (!closedIntent(value, prefix)) return
  const data = value as unknown as Record<string, unknown>
  return data.schemaVersion === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
    && data.semanticsVersion === SEMANTICS && canonicalUserId(data.userId)
    && rootTaskHistoryOwnerBuildStartAnchorIdentityFromJob(value) ? value as RootTaskHistoryEligibleOwnerBuildJobDataV3 : undefined
}

export function createRootTaskHistoryEligibleOwnerBuildJobDataV3(
  scope: TenantScope, intent: RootTaskHistoryEligibleOwnerBuildIntent, anchor: RootTaskHistoryOwnerBuildStartAnchor,
): RootTaskHistoryEligibleOwnerBuildJobDataV3 | undefined {
  if (!closedRecord(scope, ["userId"]) || !canonicalUserId(scope.userId) || !closedIntent(intent)
    || !isTrustedRootTaskHistoryOwnerBuildStartAnchor(anchor) || anchor.userId !== scope.userId) return
  const sourceAnchor = rootTaskHistoryOwnerBuildStartAnchorJobFields(anchor)
  if (!sourceAnchor) return
  const data = Object.freeze({ ...intent, schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3,
    semanticsVersion: SEMANTICS, userId: scope.userId, ...sourceAnchor })
  return parseRootTaskHistoryEligibleOwnerBuildJobDataV3(data)
}

export function rootTaskHistoryEligibleOwnerBuildJobV3Id(data: RootTaskHistoryEligibleOwnerBuildJobDataV3): string {
  const key = [data.schemaVersion, data.semanticsVersion, data.userId, data.expectedConsentVersion, data.kind,
    data.kind === "advance" ? data.expectedSourceGeneration : null, data.sourceSessionId, data.sourceTurnId,
    data.sourceRootTaskId, data.nativeStartEventId, data.nativeStartEventIdempotencyKey,
    data.nativeStartOutboxId, data.nativeStartOutboxTopic, data.nativeStartOutboxIdempotencyKey,
    data.startWitnessEventId, data.startWitnessXid8]
  return "root-task-history-eligible-owner-build-" + createHash("sha256").update(JSON.stringify(key)).digest("hex")
}

export function rootTaskHistoryEligibleOwnerBuildJobStartAnchor(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return
  const schema = Object.getOwnPropertyDescriptor(data, "schemaVersion")?.value
  return schema === V2_SCHEMA || schema === ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3
    ? rootTaskHistoryOwnerBuildStartAnchorIdentityFromJob(data) : undefined
}

export function sameRootTaskHistoryEligibleOwnerBuildJobPayload(payload: unknown, data: object): payload is Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const prototype = Object.getPrototypeOf(payload), fields = Object.entries(data)
  return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(payload).length === fields.length
    && fields.every(([key, value]) => {
      const field = Object.getOwnPropertyDescriptor(payload, key)
      return field?.enumerable === true && Object.hasOwn(field, "value") && Object.is(field.value, value)
    })
}

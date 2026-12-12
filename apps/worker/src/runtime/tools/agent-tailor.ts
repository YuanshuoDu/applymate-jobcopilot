import { Buffer } from "node:buffer"
import { Type } from "@sinclair/typebox"
import { schemaVersion } from "@jobcopilot/agent-protocol"
import { normalizeAgentLocationAllowlist, redactSensitiveText } from "@jobcopilot/shared"
import { TASK_GRAPH_VERIFICATION_LIMITS } from "../planning/task-graph-verification.js"
import type { TaskGraphObjectiveCoverageRejection } from "../planning/task-graph-objective-coverage.js"
import type { TaskGraphCommandPort } from "../subagents/task-graph-command-port.js"
import { DEFAULT_MAX_LIFECYCLE_BYTES } from "./redaction.js"
import { taskGraphExecutionScope, type ReconciliationFenceOptions } from "./steering-reconciliation.js"
import { ToolExecutionError, type RuntimeToolDefinition } from "./types.js"

type TailorToolRegistry = Readonly<{ register?: (definition: RuntimeToolDefinition) => void }>

const Input = Type.Object({
  expectedRevision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  candidateRef: Type.String({ minLength: 69, maxLength: 69, pattern: "^otc1_[a-f0-9]{64}$" }),
}, { additionalProperties: false })
const Id = Type.String({ minLength: 1, maxLength: 256 })
const Output = Type.Object({
  status: Type.Union([Type.Literal("accepted"), Type.Literal("duplicate")]),
  revision: Type.Integer({ minimum: 0 }),
  nodes: Type.Array(Type.Object({ key: Id, taskId: Id,
    status: Type.Union([Type.Literal("queued"), Type.Literal("waiting")]) }, { additionalProperties: false })),
  readyTaskIds: Type.Array(Id),
}, { additionalProperties: false })

const COVERAGE_ID = /^[a-z][a-z0-9._-]{0,63}$/
const SAFE_LOCATION_LABEL = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ,.'’()&+\/-]*$/u

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const ownKeys = Reflect.ownKeys(value)
    if ((Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      || ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return undefined
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const row: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) {
      const descriptor = descriptors[key]
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined
      row[key] = descriptor.value
    }
    return row
  } catch { return undefined }
}

function denseArray(value: unknown, maximum: number): unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined
    const keys = Reflect.ownKeys(value), descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<string, PropertyDescriptor>
    const length = descriptors.length?.value
    if (!Number.isSafeInteger(length) || typeof length !== "number" || length < 1 || length > maximum
      || keys.length !== length + 1 || keys.some(key => typeof key !== "string"
        || (key !== "length" && (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= length)))) return undefined
    const rows: unknown[] = []
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined
      rows.push(descriptor.value)
    }
    return rows
  } catch { return undefined }
}

function safeCoverageRequirements(value: unknown): readonly TaskGraphObjectiveCoverageRejection[] | undefined {
  const rows = denseArray(value, TASK_GRAPH_VERIFICATION_LIMITS.maxCriteria)
  if (!rows) return undefined
  const seen = new Set<string>(), safe: TaskGraphObjectiveCoverageRejection[] = []
  for (const value of rows) {
    const count = exactRecord(value, ["id", "kind", "role", "minimum"])
    const location = count ? undefined : exactRecord(value, ["id", "kind", "role", "locations"])
    const row = count ?? location
    if (!row || typeof row.id !== "string" || !COVERAGE_ID.test(row.id) || seen.has(row.id)) return undefined
    seen.add(row.id)
    if (count) {
      const expectedRole = count.kind === "candidate_count_gte" ? "scout"
        : count.kind === "finding_count_gte" ? "analyst" : undefined
      if (!expectedRole || count.role !== expectedRole || typeof count.minimum !== "number"
        || !Number.isSafeInteger(count.minimum) || count.minimum < 1
        || count.minimum > TASK_GRAPH_VERIFICATION_LIMITS.maxItems) return undefined
      safe.push(count.kind === "candidate_count_gte"
        ? { id: row.id, kind: "candidate_count_gte", role: "scout", minimum: count.minimum }
        : { id: row.id, kind: "finding_count_gte", role: "analyst", minimum: count.minimum })
      continue
    }
    if (!location || location.kind !== "candidate_location_in" || location.role !== "scout") return undefined
    const sourceLocations = denseArray(location.locations, 8)
    const normalized = normalizeAgentLocationAllowlist(location.locations)
    if (!sourceLocations || !normalized || sourceLocations.length !== normalized.length
      || sourceLocations.some((item, index) => item !== normalized[index])
      || normalized.some(item => redactSensitiveText(item) !== item || !SAFE_LOCATION_LABEL.test(item))) return undefined
    safe.push({ id: row.id, kind: "candidate_location_in", role: "scout", locations: normalized })
  }
  return safe
}

function ownDataValue(value: unknown, key: string): unknown {
  try {
    if (!value || typeof value !== "object") return undefined
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && "value" in descriptor && descriptor.enumerable ? descriptor.value : undefined
  } catch { return undefined }
}

export function createAgentTailorTool(commandPort: TaskGraphCommandPort, options: ReconciliationFenceOptions): RuntimeToolDefinition {
  return {
    schemaVersion, name: "agent.tailor", version: "1",
    description: "First run a read-only Scout and Analyst plan, wait for its current graph to become terminal, and confirm each shortlisted job has a passed Analyst with verified Scout-membership evidence and an exact jobs.get receipt. Then append one Writer and same-job Reviewer pair using only the current catalog's candidateRef and graphRevision. Do not provide job IDs, source evidence, draft content, or review proof.",
    capabilities: ["coordination"], inputSchema: Input, outputSchema: Output,
    risk: "internal_write", domain: "coordination", idempotency: "idempotent", timeoutMs: 30_000,
    requiredCapabilities: ["coordination", "canManageChildren"],
    async execute(context, value) {
      if (context.actorRole !== "orchestrator" || !context.taskId || context.taskId !== context.rootTaskId
        || !context.capabilities.includes("coordination") || !context.capabilities.includes("canManageChildren")) {
        throw new ToolExecutionError("objective_tailor_root_only", "Only the active Objective root can append a tailoring pair")
      }
      if (!context.remainingTurnSteps || !Number.isSafeInteger(context.remainingTurnSteps) || context.remainingTurnSteps < 2) {
        throw new ToolExecutionError("task_graph_continuation_budget_required", "The Turn needs two remaining steps to supervise the tailoring pair")
      }
      if (typeof commandPort.appendObjectiveTailor !== "function") {
        throw new ToolExecutionError("objective_tailor_unavailable", "Objective tailoring is unavailable for this Turn")
      }
      const input = value as { expectedRevision: number; candidateRef: string }
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 || typeof input.candidateRef !== "string"
        || !/^otc1_[a-f0-9]{64}$/.test(input.candidateRef)) {
        throw new ToolExecutionError("objective_tailor_input_invalid", "Provide the current catalog revision and one exact candidate reference")
      }
      const scope = { ...taskGraphExecutionScope(context, options), ...(options.rootInputId === undefined ? {} : { rootInputId: options.rootInputId }) }
      try {
        return await commandPort.appendObjectiveTailor({ scope, expectedRevision: input.expectedRevision, candidateRef: input.candidateRef })
      } catch (error: unknown) {
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
          && /^[a-z][a-z0-9_]{0,79}$/.test(error.code) ? error.code : "objective_tailor_failed"
        const safeOutput: { code: string; currentRevision?: number; requirements?: readonly TaskGraphObjectiveCoverageRejection[] } = { code }
        const currentRevision = error && typeof error === "object" && "currentRevision" in error ? error.currentRevision : undefined
        if (typeof currentRevision === "number" && Number.isSafeInteger(currentRevision)) safeOutput.currentRevision = currentRevision
        if (code === "task_graph_objective_coverage_incomplete") {
          const requirements = safeCoverageRequirements(ownDataValue(error, "requirements"))
          if (requirements) safeOutput.requirements = requirements
        }
        const encoded = JSON.stringify(safeOutput)
        if (!encoded || Buffer.byteLength(encoded, "utf8") > DEFAULT_MAX_LIFECYCLE_BYTES) delete safeOutput.requirements
        throw new ToolExecutionError(code, "The candidate could not be added to the current objective graph",
          safeOutput)
      }
    },
  }
}

export function registerAgentTailorTool(
  registry: TailorToolRegistry, commandPort: TaskGraphCommandPort | undefined,
  enabled: () => boolean, options: ReconciliationFenceOptions,
): boolean {
  if (!enabled() || typeof registry.register !== "function"
    || typeof commandPort?.readObjectiveTailorCatalog !== "function"
    || typeof commandPort.appendObjectiveTailor !== "function") return false
  registry.register(createAgentTailorTool(commandPort, options))
  return true
}

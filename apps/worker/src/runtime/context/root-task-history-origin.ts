import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"

const DISCOVERY = "interactive_discovery_shortlist"
const OBJECTIVE = OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
export const EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION = 3
export type RootTaskHistoryCoverageSemanticsVersion = typeof OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
  | typeof EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION

export function isRootTaskHistoryCoverageSemanticsVersion(value: unknown): value is RootTaskHistoryCoverageSemanticsVersion {
  return value === OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION || value === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
}
export const EXPLICIT_OBJECTIVE_HISTORY_ORIGIN = JSON.stringify(["user", OBJECTIVE, 1])
export const EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS = Object.freeze([
  "selectedJobPreparation", "verifiedShortlistSelection", "selectedJobId", "jobId", "automationRunMode", "scheduledAutomationSnapshot",
])

export const EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES = Object.freeze([
  JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS,
])

/** Selects the same persisted explicit Objective in the bounded Turn scan and exact terminal proof. */
export function rootTaskHistoryExplicitObjectiveTurnPredicate(intent: `$${number}`, incompatibleKeys: `$${number}`): string {
  const input = 'turn."input"', nested = `(${input}->'input')`
  return `turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
    AND jsonb_typeof(${input}) = 'object'
    AND (NOT (${input} ? 'input') OR jsonb_typeof(${nested}) = 'object')
    AND ((${input} ? 'intent') <> COALESCE(${nested} ? 'intent', FALSE))
    AND (NOT (${input} ? 'intent') OR ${input}->'intent' = ${intent}::jsonb)
    AND (NOT COALESCE(${nested} ? 'intent', FALSE) OR ${nested}->'intent' = ${intent}::jsonb)
    AND NOT (${input} ?| ${incompatibleKeys}::text[]) AND NOT COALESCE(${nested} ?| ${incompatibleKeys}::text[], FALSE)
    AND NOT COALESCE(${nested} ? 'input', FALSE)`
}

type Fields = Record<string, unknown>
type IntentKind = typeof DISCOVERY | typeof OBJECTIVE
type CanonicalOrigin = Readonly<{ source: string } & (
  { kind: null; version: null } | { kind: IntentKind; version: 1 }
)>

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim() === value
}

function record(value: unknown): Fields | undefined {
  let parsed = value
  if (typeof value === "string") {
    try { parsed = JSON.parse(value) as unknown } catch { return undefined }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  try {
    const prototype = Object.getPrototypeOf(parsed)
    return prototype === Object.prototype || prototype === null ? parsed as Fields : undefined
  } catch { return undefined }
}

function ownData(value: Fields, key: string): PropertyDescriptor | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value") ? descriptor : undefined
}

function intentKind(container: Fields): IntentKind | undefined {
  const field = ownData(container, "intent")
  if (!field) return undefined
  const intent = record(field.value)
  if (!intent || Reflect.ownKeys(intent).length !== 2 || ownData(intent, "version")?.value !== 1) return
  const kind: unknown = ownData(intent, "kind")?.value
  if (kind === DISCOVERY || (kind === OBJECTIVE && typeof field.value === "object")) return kind
}

/** Encodes the closed intent on the persisted Turn. Mode is mandatory only for explicit Objective. */
export function rootTaskHistoryOrigin(source: unknown, turnInput: unknown, executionMode?: unknown): string | undefined {
  if (!text(source)) return undefined
  const envelope = record(turnInput)
  if (!envelope) return undefined
  const nestedField = ownData(envelope, "input")
  const nested = nestedField && record(nestedField.value)
  if (Object.hasOwn(envelope, "input") && !nested) return undefined

  const envelopes = nested ? [envelope, nested] : [envelope]
  const copies = envelopes.filter(value => Object.hasOwn(value, "intent"))
  if (!copies.length) return JSON.stringify([source, "none"])
  const kind = intentKind(copies[0]!)
  if (!kind || copies.some(copy => intentKind(copy) !== kind)) return undefined
  if (kind === DISCOVERY) return JSON.stringify([source, DISCOVERY, 1])

  if (copies.length !== 1 || source !== "user" || executionMode !== "canonical_task_graph" || typeof turnInput !== "object"
    || (nested && (typeof nestedField?.value !== "object" || Object.hasOwn(nested, "input")))
    || envelopes.some(value => EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS.some(key => Object.hasOwn(value, key)))) return undefined
  return EXPLICIT_OBJECTIVE_HISTORY_ORIGIN
}

export function rootTaskHistoryCoverageSemanticsForOrigin(value: unknown): RootTaskHistoryCoverageSemanticsVersion | undefined {
  const origin = parseRootTaskHistoryOrigin(value)
  if (!origin) return undefined
  return origin.kind === OBJECTIVE ? EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION : OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
}

/** Shared codec for persisted scope and snapshot identities. */
export function parseRootTaskHistoryOrigin(value: unknown): CanonicalOrigin | undefined {
  if (!text(value)) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || JSON.stringify(parsed) !== value || !text(parsed[0])) return undefined
    const [source, kind, version] = parsed
    if (parsed.length === 2 && kind === "none") return { source, kind: null, version: null }
    if (parsed.length === 3 && version === 1 && (kind === DISCOVERY || (kind === OBJECTIVE && source === "user"))) {
      return { source, kind, version }
    }
  } catch { return undefined }
}

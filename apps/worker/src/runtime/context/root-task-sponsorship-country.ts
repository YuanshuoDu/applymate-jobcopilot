import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { parseObjectiveSponsorshipTargetCountry, type ObjectiveSponsorshipTargetCountry } from "@jobcopilot/shared"

type Row = Record<string, unknown>

export type RootTaskObjectiveOwnField = Readonly<{ status: "absent" }>
  | Readonly<{ status: "present"; value: unknown }>
  | Readonly<{ status: "invalid" }>

export type RootTaskSponsorshipTargetCountryResolution = Readonly<{ status: "absent" }>
  | Readonly<{ status: "valid"; sponsorshipTargetCountry: ObjectiveSponsorshipTargetCountry }>
  | Readonly<{ status: "invalid" }>

/** Closed persisted Objective input readers shared with the verification-requirements resolver. */
export function rootObjectiveRecord(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { const prototype = Object.getPrototypeOf(parsed); return prototype === Object.prototype || prototype === null ? parsed as Row : null } catch { return null }
}

export function rootObjectiveOwnDataField(value: unknown, key: string): RootTaskObjectiveOwnField {
  if (!value || typeof value !== "object") return { status: "absent" }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor) return { status: "absent" }
    return "value" in descriptor && descriptor.enumerable
      ? { status: "present", value: descriptor.value }
      : { status: "invalid" }
  } catch { return { status: "invalid" } }
}

export function exactRootObjectiveRecord(value: unknown, keys: readonly string[]): Row | null {
  if (!value || typeof value !== "object") return null
  try {
    if (Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    const ownKeys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || ownKeys.length !== keys.length
      || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return null
    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<string, PropertyDescriptor>
    const result: Row = Object.create(null) as Row
    for (const key of keys) {
      const descriptor = descriptors[key]
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return null
      result[key] = descriptor.value
    }
    return result
  } catch { return null }
}

function hasObjectiveExecutionIntent(value: unknown): boolean {
  const intent = exactRootObjectiveRecord(value, ["kind", "version"])
  return intent?.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
    && intent.version === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version
}

/** Resolves only an explicitly persisted country on this Objective Turn; malformed presence never becomes absence. */
export function resolveRootTaskSponsorshipTargetCountry(turnInput: unknown): RootTaskSponsorshipTargetCountryResolution {
  const envelope = rootObjectiveRecord(turnInput)
  if (!envelope) return turnInput !== null && typeof turnInput === "object"
    ? { status: "invalid" } : { status: "absent" }
  const topCountry = rootObjectiveOwnDataField(envelope, "sponsorshipTargetCountry")
  const nestedInput = rootObjectiveOwnDataField(envelope, "input")
  if (topCountry.status === "invalid" || nestedInput.status === "invalid") return { status: "invalid" }
  const nested = nestedInput.status === "present" ? rootObjectiveRecord(nestedInput.value) : null
  if (nestedInput.status === "present" && nested === null && nestedInput.value
    && typeof nestedInput.value === "object") return { status: "invalid" }
  const nestedCountry = rootObjectiveOwnDataField(nested, "sponsorshipTargetCountry")
  if (nestedCountry.status === "invalid") return { status: "invalid" }
  const candidates = [
    ...(topCountry.status === "present" ? [{ value: topCountry.value, owner: envelope }] : []),
    ...(nestedCountry.status === "present" && nested ? [{ value: nestedCountry.value, owner: nested }] : []),
  ]
  if (!candidates.length) return { status: "absent" }
  const parsed = candidates.map(candidate => ({
    target: parseObjectiveSponsorshipTargetCountry(candidate.value),
    intent: rootObjectiveOwnDataField(candidate.owner, "intent"),
  }))
  if (parsed.some(value => !value.target || value.intent.status !== "present" || !hasObjectiveExecutionIntent(value.intent.value))) {
    return { status: "invalid" }
  }
  const target = parsed[0]?.target
  if (!target || parsed.some(value => value.target?.countryCode !== target.countryCode)) return { status: "invalid" }
  return { status: "valid", sponsorshipTargetCountry: target }
}

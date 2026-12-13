export type ObjectivePlanningInstructionSelector = Readonly<{
  sourceKind: "agent_input" | "task_mailbox"; sourceId: string
}>
export type ObjectivePlanningInstructionBinding = Readonly<{
  selector: ObjectivePlanningInstructionSelector; sourceSessionId: string; sourceTurnId: string
  delivery: "steer" | "follow_up" | null; acceptedSequence: string | null; requestId: string
  sourceTaskId?: string; sourceAttempt?: number
}>
export type ObjectivePlanningInstructionBoundSource = Readonly<{
  sourceKind: "agent_input" | "task_mailbox"; sourceId: string; sourceSessionId: string; turnId: string
  delivery: "steer" | "follow_up"; acceptedSequence: string; taskId?: string; attempt?: number
}>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const SOURCE_PREFIX = "objective-planning-source", LABEL = "Objective planning instruction"
const V1 = "applymate.objective-planning-instruction.v1", V2 = "applymate.objective-planning-instruction.v2"

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return null
    const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) { const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null
      record[key] = descriptor.value }
    return record
  } catch { return null }
}
function validId(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value.length <= 128 && value.trim() === value }
function positiveSequence(value: unknown): value is string { return typeof value === "string" && /^[1-9][0-9]{0,39}$/u.test(value) }
export function objectivePlanningInstructionSourceRef(selector: ObjectivePlanningInstructionSelector): string {
  return `${SOURCE_PREFIX}:${selector.sourceKind}:${selector.sourceId}`
}
export function objectivePlanningInstructionSourceRefs(selector: ObjectivePlanningInstructionSelector): readonly string[] {
  return selector.sourceKind === "agent_input" ? [objectivePlanningInstructionSourceRef(selector), selector.sourceId]
    : [objectivePlanningInstructionSourceRef(selector)]
}
export function parseObjectivePlanningInstructionBinding(value: unknown, sourceRef: string | null): ObjectivePlanningInstructionBinding | null {
  const legacyKeys = ["schemaVersion", "label", "sourceSessionId", "sourceTurnId", "sourceInputId", "requestId"]
  const legacy = exact(value, legacyKeys)
  if (legacy && legacy.schemaVersion === V1 && legacy.label === LABEL && typeof legacy.sourceInputId === "string"
    && UUID.test(legacy.sourceInputId) && sourceRef === legacy.sourceInputId && validId(legacy.sourceSessionId)
    && validId(legacy.sourceTurnId) && typeof legacy.requestId === "string" && UUID.test(legacy.requestId)) {
    return { selector: { sourceKind: "agent_input", sourceId: legacy.sourceInputId }, sourceSessionId: legacy.sourceSessionId,
      sourceTurnId: legacy.sourceTurnId, delivery: null, acceptedSequence: null, requestId: legacy.requestId }
  }
  const baseKeys = ["schemaVersion", "label", "sourceKind", "sourceId", "sourceSessionId", "sourceTurnId", "delivery", "acceptedSequence", "requestId"]
  const mailboxKeys = [...baseKeys, "sourceTaskId", "sourceAttempt"]
  const modern = exact(value, sourceRef?.startsWith(`${SOURCE_PREFIX}:task_mailbox:`) ? mailboxKeys : baseKeys)
  const kind = modern?.sourceKind
  if (!modern || modern.schemaVersion !== V2 || modern.label !== LABEL || (kind !== "agent_input" && kind !== "task_mailbox")
    || typeof modern.sourceId !== "string" || !UUID.test(modern.sourceId) || !validId(modern.sourceSessionId) || !validId(modern.sourceTurnId)
    || (modern.delivery !== "steer" && modern.delivery !== "follow_up") || !positiveSequence(modern.acceptedSequence)
    || typeof modern.requestId !== "string" || !UUID.test(modern.requestId)) return null
  const selector: ObjectivePlanningInstructionSelector = { sourceKind: kind, sourceId: modern.sourceId }
  if (sourceRef !== objectivePlanningInstructionSourceRef(selector)) return null
  if (kind === "task_mailbox" && (modern.delivery !== "follow_up" || !validId(modern.sourceTaskId)
    || !Number.isSafeInteger(modern.sourceAttempt) || (modern.sourceAttempt as number) < 1)) return null
  if (kind === "agent_input" && (modern.sourceTaskId !== undefined || modern.sourceAttempt !== undefined)) return null
  return { selector, sourceSessionId: modern.sourceSessionId as string, sourceTurnId: modern.sourceTurnId as string,
    delivery: modern.delivery as "steer" | "follow_up", acceptedSequence: modern.acceptedSequence as string, requestId: modern.requestId,
    ...(kind === "task_mailbox" ? { sourceTaskId: modern.sourceTaskId as string, sourceAttempt: modern.sourceAttempt as number } : {}) }
}
export function objectivePlanningEvidenceMatchesSource(value: unknown, sourceRef: string | null,
  source: ObjectivePlanningInstructionBoundSource): boolean {
  const binding = parseObjectivePlanningInstructionBinding(value, sourceRef)
  return !!binding && binding.selector.sourceKind === source.sourceKind && binding.selector.sourceId === source.sourceId
    && binding.sourceSessionId === source.sourceSessionId && binding.sourceTurnId === source.turnId
    && (binding.delivery === null || binding.delivery === source.delivery)
    && (binding.acceptedSequence === null || binding.acceptedSequence === source.acceptedSequence)
    && (source.sourceKind !== "task_mailbox" || binding.sourceTaskId === source.taskId && binding.sourceAttempt === source.attempt)
}
export function objectivePlanningInstructionOriginMatchesSource(origin: Readonly<{
  selector: ObjectivePlanningInstructionSelector; sourceSessionId: string; sourceTurnId: string
  delivery: "steer" | "follow_up" | null; acceptedSequence: string | null; sourceTaskId?: string; sourceAttempt?: number
}>, source: ObjectivePlanningInstructionBoundSource): boolean {
  return origin.selector.sourceKind === source.sourceKind && origin.selector.sourceId === source.sourceId
    && origin.sourceSessionId === source.sourceSessionId && origin.sourceTurnId === source.turnId
    && (origin.delivery === null || origin.delivery === source.delivery)
    && (origin.acceptedSequence === null || origin.acceptedSequence === source.acceptedSequence)
    && (source.sourceKind !== "task_mailbox" || origin.sourceTaskId === source.taskId && origin.sourceAttempt === source.attempt)
}

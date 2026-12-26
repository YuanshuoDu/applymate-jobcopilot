import type { Prisma } from "@prisma/client"
import { listObjectivePlanningInstructionSources as listInputSources,
  readObjectivePlanningInstructionSource as readInputSource,
  type ObjectivePlanningInstructionSource as InputSource } from "./objective-planning-instruction-source"
import { listObjectivePlanningTaskMailboxSources, readObjectivePlanningTaskMailboxSource,
  type ObjectivePlanningTaskMailboxSource as MailboxSource } from "./objective-planning-instruction-mailbox"

const MAX_SOURCES = 64
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const SOURCE_PREFIX = "objective-planning-source"
const LABEL = "Objective planning instruction"
const V1 = "applymate.objective-planning-instruction.v1"
const V2 = "applymate.objective-planning-instruction.v2"
type Client = Prisma.TransactionClient
export type ObjectivePlanningInstructionSelector = Readonly<{
  sourceKind: "agent_input" | "task_mailbox"
  sourceId: string
}>
export type ObjectivePlanningInstructionReadOptions = Readonly<{ historical?: boolean; lockRows?: boolean }>
export type ObjectivePlanningInstructionSource = Readonly<{
  sourceKind: "agent_input"; sourceId: string; inputId: string; sourceSessionId: string; turnId: string
  delivery: "steer" | "follow_up"; text: string; acceptedSequence: string; createdAt: string
}> | MailboxSource
export type ObjectivePlanningInstructionBinding = Readonly<{
  selector: ObjectivePlanningInstructionSelector; sourceSessionId: string; sourceTurnId: string
  delivery: "steer" | "follow_up" | null; acceptedSequence: string | null; requestId: string
  sourceTaskId?: string; sourceAttempt?: number
}>

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== "string" || !keys.includes(key))) return null
    const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null
      record[key] = descriptor.value
    }
    return record
  } catch { return null }
}
function validId(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value.length <= 128 && value.trim() === value }
function positiveSequence(value: unknown): value is string { return typeof value === "string" && /^[1-9][0-9]{0,39}$/u.test(value) }
export function objectivePlanningInstructionSourceRef(selector: ObjectivePlanningInstructionSelector): string {
  return `${SOURCE_PREFIX}:${selector.sourceKind}:${selector.sourceId}`
}
export function objectivePlanningInstructionSourceRefs(selector: ObjectivePlanningInstructionSelector): readonly string[] {
  return selector.sourceKind === "agent_input"
    ? [objectivePlanningInstructionSourceRef(selector), selector.sourceId] : [objectivePlanningInstructionSourceRef(selector)]
}
export function objectivePlanningInstructionEvidence(source: ObjectivePlanningInstructionSource, requestId: string): Record<string, unknown> {
  const common = { schemaVersion: V2, label: LABEL, sourceKind: source.sourceKind, sourceId: source.sourceId,
    sourceSessionId: source.sourceSessionId, sourceTurnId: source.turnId, delivery: source.delivery,
    acceptedSequence: source.acceptedSequence, requestId }
  return source.sourceKind === "task_mailbox"
    ? { ...common, sourceTaskId: source.taskId, sourceAttempt: source.attempt }
    : common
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
    || typeof modern.sourceId !== "string" || !UUID.test(modern.sourceId)
    || !validId(modern.sourceSessionId) || !validId(modern.sourceTurnId)
    || (modern.delivery !== "steer" && modern.delivery !== "follow_up") || !positiveSequence(modern.acceptedSequence)
    || typeof modern.requestId !== "string" || !UUID.test(modern.requestId)) return null
  const selector: ObjectivePlanningInstructionSelector = { sourceKind: kind as "agent_input" | "task_mailbox", sourceId: modern.sourceId }
  if (sourceRef !== objectivePlanningInstructionSourceRef(selector)) return null
  if (kind === "task_mailbox" && (modern.delivery !== "follow_up" || !validId(modern.sourceTaskId)
    || !Number.isSafeInteger(modern.sourceAttempt) || (modern.sourceAttempt as number) < 1)) return null
  if (kind === "agent_input" && (modern.sourceTaskId !== undefined || modern.sourceAttempt !== undefined)) return null
  return { selector, sourceSessionId: modern.sourceSessionId as string, sourceTurnId: modern.sourceTurnId as string,
    delivery: modern.delivery as "steer" | "follow_up", acceptedSequence: modern.acceptedSequence as string, requestId: modern.requestId,
    ...(kind === "task_mailbox" ? { sourceTaskId: modern.sourceTaskId as string, sourceAttempt: modern.sourceAttempt as number } : {}) }
}
export function objectivePlanningEvidenceMatchesSource(value: unknown, sourceRef: string | null,
  source: ObjectivePlanningInstructionSource): boolean {
  const binding = parseObjectivePlanningInstructionBinding(value, sourceRef)
  return !!binding && binding.selector.sourceKind === source.sourceKind && binding.selector.sourceId === source.sourceId
    && binding.sourceSessionId === source.sourceSessionId && binding.sourceTurnId === source.turnId
    && (binding.delivery === null || binding.delivery === source.delivery)
    && (binding.acceptedSequence === null || binding.acceptedSequence === source.acceptedSequence)
    && (source.sourceKind !== "task_mailbox" || binding.sourceTaskId === source.taskId && binding.sourceAttempt === source.attempt)
}

export async function listObjectivePlanningInstructionSources(tx: Client, userId: string, sessionId: string): Promise<readonly ObjectivePlanningInstructionSource[]> {
  const [inputs, mailbox] = await Promise.all([
    listInputSources(tx, { userId, sessionId }), listObjectivePlanningTaskMailboxSources(tx, userId, sessionId),
  ])
  if (inputs.length + mailbox.length > MAX_SOURCES) throw new Error("planning_instruction_unavailable")
  return [
    ...inputs.map((source): ObjectivePlanningInstructionSource => ({ ...source, sourceKind: "agent_input", sourceId: source.inputId })),
    ...mailbox,
  ].sort((a, b) => Number(BigInt(b.acceptedSequence) - BigInt(a.acceptedSequence)))
}
export async function readObjectivePlanningInstructionSource(tx: Client, userId: string, sessionId: string,
  selector: ObjectivePlanningInstructionSelector, options: ObjectivePlanningInstructionReadOptions = {}): Promise<ObjectivePlanningInstructionSource | null> {
  if (!validId(selector.sourceId)) return null
  const historical = options.historical ?? false
  if (selector.sourceKind === "agent_input") {
    const source: InputSource | null = await readInputSource(tx, userId, sessionId, selector.sourceId, historical)
    return source ? { ...source, sourceKind: "agent_input", sourceId: source.inputId } : null
  }
  if (selector.sourceKind === "task_mailbox") return readObjectivePlanningTaskMailboxSource(tx, userId, sessionId,
    selector.sourceId, { historical, lockRows: options.lockRows ?? !historical })
  return null
}

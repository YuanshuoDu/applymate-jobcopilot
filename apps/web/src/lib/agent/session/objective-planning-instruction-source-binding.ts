import type { Prisma } from "@prisma/client"
import { listObjectivePlanningInstructionSources as listInputSources,
  readObjectivePlanningInstructionSource as readInputSource,
  type ObjectivePlanningInstructionSource as InputSource } from "./objective-planning-instruction-source"
import { listObjectivePlanningTaskMailboxSources, readObjectivePlanningTaskMailboxSource,
  type ObjectivePlanningTaskMailboxSource as MailboxSource } from "./objective-planning-instruction-mailbox"
import type { ObjectivePlanningInstructionSelector } from "@jobcopilot/shared"
export { objectivePlanningEvidenceMatchesSource, objectivePlanningInstructionSourceRef, objectivePlanningInstructionSourceRefs,
  parseObjectivePlanningInstructionBinding } from "@jobcopilot/shared"
export type { ObjectivePlanningInstructionBinding, ObjectivePlanningInstructionSelector } from "@jobcopilot/shared"

const MAX_SOURCES = 64, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const LABEL = "Objective planning instruction", V2 = "applymate.objective-planning-instruction.v2"
type Client = Prisma.TransactionClient
export type ObjectivePlanningInstructionReadOptions = Readonly<{ historical?: boolean; lockRows?: boolean }>
export type ObjectivePlanningInstructionSource = Readonly<{
  sourceKind: "agent_input"; sourceId: string; inputId: string; sourceSessionId: string; turnId: string
  delivery: "steer" | "follow_up"; text: string; acceptedSequence: string; createdAt: string
}> | MailboxSource

function validId(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value.length <= 128 && value.trim() === value }
export function objectivePlanningInstructionEvidence(source: ObjectivePlanningInstructionSource, requestId: string): Record<string, unknown> {
  const common = { schemaVersion: V2, label: LABEL, sourceKind: source.sourceKind, sourceId: source.sourceId,
    sourceSessionId: source.sourceSessionId, sourceTurnId: source.turnId, delivery: source.delivery,
    acceptedSequence: source.acceptedSequence, requestId }
  return source.sourceKind === "task_mailbox" ? { ...common, sourceTaskId: source.taskId, sourceAttempt: source.attempt } : common
}
export async function listObjectivePlanningInstructionSources(tx: Client, userId: string, sessionId: string): Promise<readonly ObjectivePlanningInstructionSource[]> {
  const [inputs, mailbox] = await Promise.all([
    listInputSources(tx, { userId, sessionId }), listObjectivePlanningTaskMailboxSources(tx, userId, sessionId),
  ])
  if (inputs.length + mailbox.length > MAX_SOURCES) throw new Error("planning_instruction_unavailable")
  return [...inputs.map((source): ObjectivePlanningInstructionSource => ({ ...source, sourceKind: "agent_input", sourceId: source.inputId })),
    ...mailbox].sort((a, b) => Number(BigInt(b.acceptedSequence) - BigInt(a.acceptedSequence)))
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

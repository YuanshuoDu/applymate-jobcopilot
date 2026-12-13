import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { parseRegisteredScoutEnvelope } from "../subagents/task-graph-command-port.js"
import type { StoredTaskGraphNode } from "../subagents/task-graph-snapshot.js"
import { templatesForInteractiveScoutDelegation } from "../subagents/nested-scout-profile.js"
import { validateTaskGraphVerificationContract } from "../planning/task-graph-verification-contract.js"

export const CHILD_STEP_RESERVATION_POLICY = "task_graph_scout_jobs_search_v1" as const
export const CHILD_STEP_RESERVATION_LIMIT = 2
export type ChildStepReservationPolicy = typeof CHILD_STEP_RESERVATION_POLICY
export type ScoutActionProfile = "standard" | "interactive"

type ScoutTemplate = Readonly<{ role: string; taskType: string; allowedActions: readonly string[] }>
type ScoutProof = Pick<StoredTaskGraphNode, "templateId" | "verificationDisposition" | "verification" | "registeredScoutEnvelope">
const STANDARD = TASK_GRAPH_TEMPLATES.scout
const INTERACTIVE = templatesForInteractiveScoutDelegation(TASK_GRAPH_TEMPLATES, TASK_GRAPH_TEMPLATES)?.scout

function denseStrings(value: unknown): readonly string[] | null {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length) return null
    const keys = Reflect.ownKeys(value)
    if (keys.length !== value.length + 1 || !keys.includes("length") || value.length > 32) return null
    const result: string[] = []
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor) || typeof descriptor.value !== "string"
        || !descriptor.value.trim() || descriptor.value !== descriptor.value.trim() || descriptor.value.length > 128) return null
      result.push(descriptor.value)
    }
    return result
  } catch { return null }
}

function sameActions(value: unknown, expected: readonly string[]): boolean {
  const actual = denseStrings(value)
  return !!actual && actual.length === expected.length
    && [...actual].sort().join("\0") === [...expected].sort().join("\0")
}

export function childStepReservationActionProfile(value: unknown): ScoutActionProfile | null {
  if (sameActions(value, STANDARD.allowedActions)) return "standard"
  if (INTERACTIVE && sameActions(value, INTERACTIVE.allowedActions)) return "interactive"
  return null
}

export function childStepReservationProofProfile(proof: ScoutProof): ScoutActionProfile | null {
  if (proof.templateId !== "scout" || proof.verificationDisposition !== "typed") return null
  const verification = validateTaskGraphVerificationContract(proof.verification, "scout")
  if (!verification.ok || verification.contract.role !== "scout" || verification.contract.criteria.length === 0) return null
  const envelope = parseRegisteredScoutEnvelope(proof.registeredScoutEnvelope)
  if (!envelope || envelope.role !== STANDARD.role || envelope.taskType !== STANDARD.taskType
    || envelope.expectedOutputSchema.schemaVersion !== STANDARD.expectedOutputSchema.schemaVersion
    || envelope.expectedOutputSchema.role !== STANDARD.role) return null
  return childStepReservationActionProfile(envelope.allowedActions)
}

export function taskGraphChildStepReservationPolicy(templateId: string, template: ScoutTemplate, proof?: ScoutProof): ChildStepReservationPolicy | null {
  const templateProfile = template.role === STANDARD.role && template.taskType === STANDARD.taskType
    ? childStepReservationActionProfile(template.allowedActions) : null
  const proofProfile = proof ? childStepReservationProofProfile(proof) : null
  return templateId === "scout" && templateProfile !== null && templateProfile === proofProfile
    ? CHILD_STEP_RESERVATION_POLICY : null
}

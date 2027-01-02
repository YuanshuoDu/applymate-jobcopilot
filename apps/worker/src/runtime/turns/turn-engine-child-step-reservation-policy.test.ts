import { describe, expect, it } from "vitest"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification-contract.js"
import { templatesForInteractiveScoutDelegation } from "../subagents/nested-scout-profile.js"
import type { StoredTaskGraphNode } from "../subagents/task-graph-snapshot.js"
import {
  CHILD_STEP_RESERVATION_POLICY, childStepReservationActionProfile, childStepReservationProofProfile,
  taskGraphChildStepReservationPolicy,
} from "./turn-engine-child-step-reservation-policy.js"

const standard = TASK_GRAPH_TEMPLATES.scout
const interactive = templatesForInteractiveScoutDelegation(TASK_GRAPH_TEMPLATES, TASK_GRAPH_TEMPLATES)!.scout!
function node(actions: readonly string[] = standard.allowedActions, overrides: Record<string, unknown> = {}):
  Pick<StoredTaskGraphNode, "templateId" | "verificationDisposition" | "verification" | "registeredScoutEnvelope"> {
  return {
    templateId: "scout", verificationDisposition: "typed",
    verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
      criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] },
    registeredScoutEnvelope: { role: "scout", taskType: standard.taskType,
      expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, allowedActions: [...actions] },
    ...overrides,
  } as Pick<StoredTaskGraphNode, "templateId" | "verificationDisposition" | "verification" | "registeredScoutEnvelope">
}

describe("closed Scout child-step reservation profiles", () => {
  it.each([
    ["standard", standard],
    ["interactive", interactive],
  ] as const)("accepts only the canonical %s server profile", (_label, template) => {
    const proof = node(template.allowedActions)
    expect(childStepReservationActionProfile(template.allowedActions)).toBe(_label)
    expect(childStepReservationProofProfile(proof)).toBe(_label)
    expect(taskGraphChildStepReservationPolicy("scout", template, proof)).toBe(CHILD_STEP_RESERVATION_POLICY)
  })

  it.each([
    ["extra action", [...standard.allowedActions, "jobs.publish"]],
    ["missing action", standard.allowedActions.slice(1)],
    ["mixed standard and interactive actions", [...standard.allowedActions, "scout.delegate"]],
  ])("rejects %s instead of accepting an action superset", (_label, actions) => {
    expect(childStepReservationActionProfile(actions)).toBeNull()
    expect(taskGraphChildStepReservationPolicy("scout", { ...standard, allowedActions: actions }, node(actions))).toBeNull()
  })

  it.each([
    ["legacy verification", { verificationDisposition: "legacy_unverified", verification: undefined }],
    ["invalid verification", { verification: { schemaVersion: "unknown", role: "scout", criteria: [] } }],
    ["unknown envelope action", { registeredScoutEnvelope: { ...node().registeredScoutEnvelope,
      allowedActions: [...standard.allowedActions, "jobs.publish"] } }],
    ["wrong envelope task type", { registeredScoutEnvelope: { ...node().registeredScoutEnvelope, taskType: "research" } }],
  ])("rejects %s proof before deriving a reservation", (_label, overrides) => {
    const proof = node(standard.allowedActions, overrides)
    expect(childStepReservationProofProfile(proof)).toBeNull()
    expect(taskGraphChildStepReservationPolicy("scout", standard, proof)).toBeNull()
  })

  it("rejects template role, task type, and profile mismatches against the immutable envelope", () => {
    const proof = node(interactive.allowedActions)
    expect(taskGraphChildStepReservationPolicy("analyst", interactive, proof)).toBeNull()
    expect(taskGraphChildStepReservationPolicy("scout", { ...interactive, role: "analyst" }, proof)).toBeNull()
    expect(taskGraphChildStepReservationPolicy("scout", { ...interactive, taskType: "research" }, proof)).toBeNull()
    expect(taskGraphChildStepReservationPolicy("scout", standard, proof)).toBeNull()
  })
})

import { normalizeAgentLocationAllowlist } from "@jobcopilot/shared"
import type { TaskGraphVerificationEvaluation, TaskGraphVerificationReasonCode } from "../planning/task-graph-verification-contract.js"
import {
  parseTaskGraphVerificationEvidenceProjection,
  TASK_GRAPH_VERIFICATION_EVIDENCE_V2_SCHEMA_VERSION,
  TASK_GRAPH_VERIFICATION_LIMITS,
  type TaskGraphVerificationCandidateProjectionV2,
  type TaskGraphVerificationEvidenceProjection,
} from "../planning/task-graph-verification-cross-node.js"

type LocationConstraintInput = Readonly<{
  selectedLocation: string
  analystProjection: TaskGraphVerificationEvidenceProjection
  scoutProjection?: TaskGraphVerificationEvidenceProjection
  scoutLocationCandidates?: readonly TaskGraphVerificationCandidateProjectionV2[]
}>
type LocationConstraintVerdict = Pick<TaskGraphVerificationEvaluation, "status" | "reasonCode">

const PASSED = { status: "passed", reasonCode: "criteria_met" } as const
const FAILED = { status: "failed", reasonCode: "criterion_not_met" } as const

function unverified(reasonCode: TaskGraphVerificationReasonCode): LocationConstraintVerdict {
  return { status: "unverified", reasonCode }
}

/**
 * The caller supplies the server-selected location and revalidated Scout projection. A separate
 * location view, when needed, must derive from the same owner-, task-, attempt- and receipt-bound proof.
 */
export function evaluateTaskGraphAnalystLocationConstraint(input: LocationConstraintInput): LocationConstraintVerdict {
  const { selectedLocation, scoutProjection } = input
  if (!selectedLocation || normalizeAgentLocationAllowlist([selectedLocation])?.[0] !== selectedLocation) {
    return unverified("contract_invalid")
  }

  const analyst = parseTaskGraphVerificationEvidenceProjection(input.analystProjection)
  if (!analyst.ok) return unverified(analyst.reasonCode)
  if (analyst.value.role !== "analyst") return unverified("role_mismatch")
  if (analyst.value.items.length === 0) return FAILED

  if (!scoutProjection) return unverified("canonical_evidence_missing")
  const scout = parseTaskGraphVerificationEvidenceProjection(scoutProjection)
  if (!scout.ok) return unverified(scout.reasonCode)
  if (scout.value.role !== "scout") return unverified("role_mismatch")

  const candidates = new Map(scout.value.items.map(candidate => [candidate.jobId, candidate]))
  const locationCandidates = input.scoutLocationCandidates ?? (
    scoutProjection.role === "scout" && scoutProjection.schemaVersion === TASK_GRAPH_VERIFICATION_EVIDENCE_V2_SCHEMA_VERSION
      ? scoutProjection.candidates : []
  )
  if (!Array.isArray(locationCandidates) || locationCandidates.length > TASK_GRAPH_VERIFICATION_LIMITS.maxItems) {
    return unverified("canonical_evidence_invalid")
  }
  const locations = new Map<string, TaskGraphVerificationCandidateProjectionV2 | null>()
  for (const fact of locationCandidates) {
    if (typeof fact?.jobId === "string") locations.set(fact.jobId, locations.has(fact.jobId) ? null : fact)
  }

  let unverifiedReason: TaskGraphVerificationReasonCode | undefined
  for (const { jobId } of analyst.value.items) {
    const candidate = candidates.get(jobId)
    if (!candidate) return FAILED

    const fact = locations.get(jobId)
    if (!fact) {
      unverifiedReason ??= fact === null ? "canonical_evidence_ambiguous" : "canonical_evidence_missing"
      continue
    }

    // Validate the location independently without altering the Scout's original evidence projection.
    const location = parseTaskGraphVerificationEvidenceProjection({
      schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_V2_SCHEMA_VERSION,
      role: "scout",
      candidates: [fact],
      evidenceIds: candidate.evidenceIds,
    })
    if (!location.ok) {
      unverifiedReason ??= location.reasonCode
      continue
    }

    const witnessed = location.value.items[0]!
    if (witnessed.evidenceIds.length !== candidate.evidenceIds.length) {
      unverifiedReason ??= "result_evidence_unbound"
      continue
    }
    if (candidate.locationEvidenceStatus !== undefined
      && (candidate.locationEvidenceStatus !== witnessed.locationEvidenceStatus || candidate.observedLocation !== witnessed.observedLocation)) {
      unverifiedReason ??= "canonical_evidence_ambiguous"
      continue
    }
    if (witnessed.locationEvidenceStatus === "verified") {
      if (witnessed.observedLocation !== selectedLocation) return FAILED
    } else {
      unverifiedReason ??= witnessed.locationEvidenceStatus === "conflicting" ? "canonical_evidence_ambiguous" : "canonical_evidence_missing"
    }
  }

  return unverifiedReason ? unverified(unverifiedReason) : PASSED
}

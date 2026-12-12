import { describe, expect, it } from "vitest"
import {
  TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION,
  TASK_GRAPH_VERIFICATION_EVIDENCE_V2_SCHEMA_VERSION,
  type TaskGraphVerificationCandidateProjectionV2,
  type TaskGraphVerificationEvidenceProjection,
} from "../planning/task-graph-verification-cross-node.js"
import { evaluateTaskGraphAnalystLocationConstraint } from "./task-graph-analyst-location-constraint.js"

function jobEvidenceId(jobId: string): string {
  return `read:job:${jobId}`
}

function scoutProjection(...jobIds: string[]) {
  return {
    schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION,
    role: "scout",
    evidenceIds: [...new Set(jobIds.map(jobEvidenceId))],
    candidates: jobIds.map(jobId => ({ jobId, evidenceIds: [jobEvidenceId(jobId)] })),
  } as const
}

function analystProjection(...jobIds: string[]) {
  return {
    schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION,
    role: "analyst",
    evidenceIds: [...new Set(jobIds.map(jobEvidenceId))],
    findings: jobIds.map(jobId => ({ jobId, evidenceIds: [jobEvidenceId(jobId)], score: 8 })),
  } as const
}

function observedLocation(jobId: string, location: string): TaskGraphVerificationCandidateProjectionV2 {
  return { jobId, evidenceIds: [jobEvidenceId(jobId)], observedLocation: location, locationEvidenceStatus: "verified" }
}

const scout = scoutProjection("dublin-job", "amsterdam-job")
const dublin = observedLocation("dublin-job", "dublin")
const amsterdam = observedLocation("amsterdam-job", "amsterdam")

function evaluate(
  findingJobIds: readonly string[],
  overrides: Partial<Parameters<typeof evaluateTaskGraphAnalystLocationConstraint>[0]> = {},
) {
  return evaluateTaskGraphAnalystLocationConstraint({
    selectedLocation: "dublin",
    analystProjection: analystProjection(...findingJobIds),
    scoutProjection: scout,
    scoutLocationCandidates: [dublin, amsterdam],
    ...overrides,
  })
}

describe("evaluateTaskGraphAnalystLocationConstraint", () => {
  it("accepts a Dublin finding from the retained two-city Scout without altering its projection", () => {
    const original = Object.freeze(scoutProjection("dublin-job", "amsterdam-job"))
    Object.freeze(original.candidates)
    expect(evaluate(["dublin-job"], { scoutProjection: original })).toEqual({ status: "passed", reasonCode: "criteria_met" })
    expect(original).toEqual(scout)
  })

  it("accepts multiple findings only when all of their verified locations match", () => {
    expect(evaluate(["dublin-job", "second-dublin-job"], {
      scoutProjection: scoutProjection("dublin-job", "second-dublin-job", "amsterdam-job"),
      scoutLocationCandidates: [dublin, observedLocation("second-dublin-job", "dublin"), amsterdam],
    })).toEqual({ status: "passed", reasonCode: "criteria_met" })
  })

  it("can read location directly from a completed Scout whose original projection is already V2", () => {
    const original: TaskGraphVerificationEvidenceProjection = {
      ...scout,
      schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_V2_SCHEMA_VERSION,
      candidates: [dublin, amsterdam],
    }
    expect(evaluate(["dublin-job"], {
      scoutProjection: original,
      scoutLocationCandidates: undefined,
    })).toEqual({ status: "passed", reasonCode: "criteria_met" })
  })

  it.each([
    ["Amsterdam only", ["amsterdam-job"]],
    ["Dublin and Amsterdam", ["dublin-job", "amsterdam-job"]],
  ] as const)("fails a conclusively out-of-scope result with %s", (_label, jobIds) => {
    expect(evaluate(jobIds)).toEqual({ status: "failed", reasonCode: "criterion_not_met" })
  })

  it("fails an empty result even with the verified-empty discovery projection shape", () => {
    expect(evaluate([], {
      analystProjection: { ...analystProjection(), emptyDiscoveryReceipt: { digest: "a".repeat(64) } },
    })).toEqual({ status: "failed", reasonCode: "criterion_not_met" })
    expect(evaluate([])).toEqual({ status: "unverified", reasonCode: "canonical_evidence_missing" })
  })

  it("requires Scout membership even when the location view contains an extra job in Dublin", () => {
    const extra = observedLocation("not-in-scout", "dublin")
    expect(evaluate(["not-in-scout"], { scoutLocationCandidates: [dublin, amsterdam, extra] })).toEqual({
      status: "failed", reasonCode: "criterion_not_met",
    })
  })

  it("requires the revalidated Scout and its location evidence", () => {
    expect(evaluate(["dublin-job"], { scoutProjection: undefined })).toEqual({
      status: "unverified", reasonCode: "canonical_evidence_missing",
    })
    expect(evaluate(["dublin-job"], { scoutLocationCandidates: undefined })).toEqual({
      status: "unverified", reasonCode: "canonical_evidence_missing",
    })
  })

  it.each([
    ["missing", { ...dublin, observedLocation: null, locationEvidenceStatus: "missing" }, "canonical_evidence_missing"],
    ["conflicting", { ...dublin, observedLocation: null, locationEvidenceStatus: "conflicting" }, "canonical_evidence_ambiguous"],
    ["noncanonical", { ...dublin, observedLocation: "Dublin" }, "canonical_evidence_invalid"],
    ["invalid", { ...dublin, observedLocation: "" }, "canonical_evidence_invalid"],
  ] as const)("keeps %s evidence unverified and still fails a separate proven mismatch", (_label, candidate, reasonCode) => {
    const scoutLocationCandidates = [candidate, amsterdam]
    expect(evaluate(["dublin-job"], { scoutLocationCandidates })).toEqual({ status: "unverified", reasonCode })
    expect(evaluate(["dublin-job", "amsterdam-job"], { scoutLocationCandidates })).toEqual({
      status: "failed", reasonCode: "criterion_not_met",
    })
  })

  it("requires exact canonical matching of location values", () => {
    expect(evaluate(["dublin-job"], { selectedLocation: " Dublin " })).toEqual({
      status: "unverified", reasonCode: "contract_invalid",
    })
    expect(evaluate(["dublin-job"], { selectedLocation: "dublin, ireland" })).toEqual({
      status: "failed", reasonCode: "criterion_not_met",
    })
  })

  it("rejects duplicated finding and Scout candidate identities", () => {
    expect(evaluate(["dublin-job", "dublin-job"])).toEqual({
      status: "unverified", reasonCode: "result_ambiguous",
    })
    expect(evaluate(["dublin-job"], { scoutProjection: scoutProjection("dublin-job", "dublin-job") })).toEqual({
      status: "unverified", reasonCode: "result_ambiguous",
    })
  })

  it("keeps duplicate location rows for the same Job unverified even when one matches", () => {
    const duplicate = observedLocation(dublin.jobId, "amsterdam")
    for (const repeated of [dublin, duplicate]) {
      expect(evaluate(["dublin-job"], { scoutLocationCandidates: [dublin, repeated, amsterdam] })).toEqual({
        status: "unverified", reasonCode: "canonical_evidence_ambiguous",
      })
    }
  })

  it("requires both the finding and its location to carry that Job's exact evidence", () => {
    const analyst = analystProjection("dublin-job")
    expect(evaluate(["dublin-job"], {
      analystProjection: {
        ...analyst,
        evidenceIds: amsterdam.evidenceIds,
        findings: [{ ...analyst.findings[0]!, evidenceIds: amsterdam.evidenceIds }],
      },
    })).toEqual({ status: "unverified", reasonCode: "result_evidence_unbound" })
    expect(evaluate(["dublin-job"], {
      scoutLocationCandidates: [{ ...dublin, evidenceIds: amsterdam.evidenceIds }],
    })).toEqual({ status: "unverified", reasonCode: "result_evidence_unbound" })
  })

  it("requires the location evidence references to match the original candidate binding exactly", () => {
    const evidenceIds = [...dublin.evidenceIds, "read:persona:persona-1"]
    const original = { ...scout, evidenceIds: [...evidenceIds, ...amsterdam.evidenceIds],
      candidates: [{ jobId: "dublin-job", evidenceIds }, scout.candidates[1]!] }
    expect(evaluate(["dublin-job"], { scoutProjection: original })).toEqual({
      status: "unverified", reasonCode: "result_evidence_unbound",
    })
    expect(evaluate(["dublin-job"], {
      scoutProjection: original,
      scoutLocationCandidates: [{ ...dublin, evidenceIds: [...evidenceIds].reverse() }, amsterdam],
    })).toEqual({ status: "passed", reasonCode: "criteria_met" })
    expect(evaluate(["dublin-job"], {
      scoutProjection: original,
      scoutLocationCandidates: [{ ...dublin, evidenceIds: [...dublin.evidenceIds, ...dublin.evidenceIds] }],
    })).toEqual({ status: "unverified", reasonCode: "result_invalid" })
  })

  it("keeps a location view that contradicts the original V2 proof unverified", () => {
    const original: TaskGraphVerificationEvidenceProjection = {
      ...scout,
      schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_V2_SCHEMA_VERSION,
      candidates: [observedLocation("dublin-job", "amsterdam"), amsterdam],
    }
    expect(evaluate(["dublin-job"], { scoutProjection: original })).toEqual({
      status: "unverified", reasonCode: "canonical_evidence_ambiguous",
    })
  })
})

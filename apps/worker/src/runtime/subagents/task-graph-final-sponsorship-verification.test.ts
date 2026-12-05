import { describe, expect, it, vi } from "vitest"
import { withFinalSponsorshipStatuses, readFinalSponsorshipRows, readFinalSponsorshipStatuses, formatFinalSponsorshipRows, formatFinalSponsorshipStatuses,
  readFinalSponsorshipVerification } from "./task-graph-final-sponsorship-verification.js"
import type { LoadedGraph } from "./task-graph-pg-state.js"
import type { TaskGraphFinalSummary } from "./task-graph-final-summary.js"

const summary = { graphRevision: 7, counts: {
  discoveredJobs: { knownCount: 0, coverage: "complete" }, analyzedJobs: { knownCount: 0, coverage: "complete" },
  prepareJobs: { knownCount: 0, coverage: "complete" }, artifactReferences: { knownCount: 0, coverage: "complete" },
  reviewOutcomes: { knownCount: 0, coverage: "complete" },
}, discoveredJobs: [], analyzedJobs: [], prepareResults: [], artifactReferences: [], reviewOutcomes: [], taskOutcomes: [],
} as unknown as TaskGraphFinalSummary

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
  turnLeaseOwner: "worker-1", turnLeaseVersion: 2, parentLeaseOwner: "worker-1", parentAttemptCount: 1 }

describe("final sponsorship verification projection", () => {
  it("keeps private proof digests out of JSON while rendering only fixed labels", () => {
    const binding = withFinalSponsorshipStatuses(summary, {
      statuses: ["supported", "not_supported", "unavailable"],
      labels: ["Job 1 — Acme — Engineer", "Job 2 — Acme — Engineer", "Job 3 — job identity unavailable"],
      proofDigests: [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`, `sha256:${"c".repeat(64)}`],
    })
    expect(readFinalSponsorshipStatuses(binding)).toEqual(["supported", "not_supported", "unavailable"])
    expect(readFinalSponsorshipRows(binding)).toEqual([
      { label: "Job 1 — Acme — Engineer", status: "supported" },
      { label: "Job 2 — Acme — Engineer", status: "not_supported" },
      { label: "Job 3 — job identity unavailable", status: "unavailable" },
    ])
    expect(formatFinalSponsorshipRows(readFinalSponsorshipRows(binding))).toEqual([
      "Job 1 — Acme — Engineer: supported",
      "Job 2 — Acme — Engineer: not supported",
      "Job 3 — job identity unavailable: unavailable",
    ])
    expect(JSON.stringify(binding)).not.toContain("a".repeat(64))
    expect(JSON.stringify(binding)).not.toContain("Job 1")
    expect(formatFinalSponsorshipStatuses(readFinalSponsorshipStatuses(binding))).toBe(
      "Sponsorship review status: supported 1, not supported 1, inconclusive 0, not checked 0, unavailable 1. Listing text only; not employer policy or eligibility.")
  })

  it("keeps inconclusive and not-checked candidates distinct in the fixed projection", () => {
    const binding = withFinalSponsorshipStatuses(summary, {
      statuses: ["inconclusive", "not_checked"],
      labels: ["Job 1 — Acme — Engineer", "Job 2 — Beta — Engineer"],
      proofDigests: [`sha256:${"d".repeat(64)}`, `sha256:${"e".repeat(64)}`],
    })
    expect(readFinalSponsorshipStatuses(binding)).toEqual(["inconclusive", "not_checked"])
    expect(formatFinalSponsorshipRows(readFinalSponsorshipRows(binding))).toEqual([
      "Job 1 — Acme — Engineer: inconclusive",
      "Job 2 — Beta — Engineer: not checked",
    ])
    expect(formatFinalSponsorshipStatuses(readFinalSponsorshipStatuses(binding))).toBe(
      "Sponsorship review status: supported 0, not supported 0, inconclusive 1, not checked 1, unavailable 0. Listing text only; not employer policy or eligibility.")
  })

  it("does not query private proof for an ordinary graph without sponsorship controls", async () => {
    const query = vi.fn(async () => ({ rows: [] }))
    const loaded = { ...({ rootTaskId: "root-1", item: { id: "item-1", revision: 7 }, snapshot: { nodes: [] }, state: { revision: 7 } } as unknown as LoadedGraph), tasks: new Map() }
    await expect(readFinalSponsorshipVerification({ client: { query } as never, scope, loaded, graphRevision: 7, rootAttemptCount: 1,
      applicableTaskIds: new Set() })).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("leaves a summary without a private verification projection unchanged", () => {
    expect(readFinalSponsorshipStatuses(summary)).toBeUndefined()
    expect(formatFinalSponsorshipStatuses(undefined)).toBeNull()
    expect(formatFinalSponsorshipRows(undefined)).toEqual([])
    expect(withFinalSponsorshipStatuses(summary)).toBe(summary)
  })

  it("rejects labels or proof rows that are not in one-to-one fixed projection", () => {
    expect(() => withFinalSponsorshipStatuses(summary, {
      statuses: ["supported"], labels: ["Job 1 — Acme — Engineer"], proofDigests: [],
    })).toThrow("task_graph_final_sponsorship_projection_invalid")
    expect(() => withFinalSponsorshipStatuses(summary, {
      statuses: ["supported"], labels: ["Job 1 — bad.example"], proofDigests: [`sha256:${"a".repeat(64)}`],
    })).toThrow("task_graph_final_sponsorship_projection_invalid")
    expect(formatFinalSponsorshipRows([{ label: "Job 1 — bad.example", status: "supported" }]))
      .toEqual(["Per-job sponsorship review status unavailable (summary details are inconsistent)."])
  })

  it("rejects a malformed sponsorship marker instead of bypassing final verification", async () => {
    const loaded = { ...({ rootTaskId: "root-1", item: { id: "item-1", revision: 7 }, snapshot: { nodes: [] }, state: { revision: 7 } } as unknown as LoadedGraph),
      tasks: new Map([[
        "control-1", { id: "control-1", role: "auditor", taskType: "native_verification", status: "completed" as const, failureReason: null,
          result: null, expectedOutputSchema: { schemaVersion: "agent-harness.v2.native-verifier-control.v1", target: { kind: "sponsorship_source" } },
        },
      ]]) }
    const query = vi.fn(async () => ({ rows: [{ expectedOutputSchema: { schemaVersion: "agent-harness.v2.native-verifier-control.v1",
      target: { kind: "sponsorship_source" } } }] }))
    await expect(readFinalSponsorshipVerification({ client: { query } as never, scope, loaded, graphRevision: 7, rootAttemptCount: 1,
      applicableTaskIds: new Set() }))
      .rejects.toThrow("native_verification_control_marker_invalid")
  })
})

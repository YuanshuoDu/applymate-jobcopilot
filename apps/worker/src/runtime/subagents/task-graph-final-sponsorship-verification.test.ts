import { afterEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION } from "@jobcopilot/shared"
import * as nativeVerificationRequests from "./native-verification-pg-request.js"
import * as sponsorshipReviewReader from "./sponsorship-review-current-reader.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { withFinalSponsorshipStatuses, readFinalSponsorshipRows, readFinalSponsorshipStatuses, readFinalSponsorshipOmittedCount,
  formatFinalSponsorshipRows, formatFinalSponsorshipStatuses,
  readFinalSponsorshipVerification } from "./task-graph-final-sponsorship-verification.js"
import type { NativeVerificationTargetBinding } from "./native-verification-contract.js"
import type { NativeVerificationControlTask } from "./native-verification-pg-request.js"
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
const sponsorshipInput = { intent: { kind: "objective_task_graph_execution", version: 1 }, sponsorshipTargetCountry: {
  schemaVersion: OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION, countryCode: "IE",
} }

afterEach(() => vi.restoreAllMocks())

describe("final sponsorship verification projection", () => {
  it("keeps private proof digests out of JSON while rendering only fixed labels", () => {
    const binding = withFinalSponsorshipStatuses(summary, {
      statuses: ["supported", "not_supported", "unavailable"],
      labels: ["Job 1 — Acme — Engineer", "Job 2 — Acme — Engineer", "Job 3 — job identity unavailable"],
      proofDigests: [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`, `sha256:${"c".repeat(64)}`],
      omittedCount: 0,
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
      omittedCount: 0,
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
      statuses: ["supported"], labels: ["Job 1 — Acme — Engineer"], proofDigests: [], omittedCount: 0,
    })).toThrow("task_graph_final_sponsorship_projection_invalid")
    expect(() => withFinalSponsorshipStatuses(summary, {
      statuses: ["supported"], labels: ["Job 1 — bad.example"], proofDigests: [`sha256:${"a".repeat(64)}`], omittedCount: 0,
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

  it("ignores a lower attempt only when the exact current Scout task proves it stale", async () => {
    const currentScout = scout("scout-current", 2, ["job-a"])
    const controls = [
      sponsorshipControl("review-old-attempt", target("job-a", "scout-current", 1, 1, "a")),
      sponsorshipControl("review-current", target("job-a", "scout-current", 2, 1, "b")),
    ]
    const { client } = verificationClient()
    vi.spyOn(nativeVerificationRequests, "readNativeVerificationControlTasks").mockResolvedValue(controls)
    const review = vi.spyOn(sponsorshipReviewReader, "readCurrentSponsorshipReviewWithClient").mockResolvedValue(
      explicitReview("job-a") as never)

    const result = await readFinalSponsorshipVerification(input(client, [currentScout], new Set([currentScout.id]), 1))

    expect(result?.statuses).toEqual(["supported"])
    expect(result?.labels).toEqual(["Job 1 — Acme — Engineer"])
    expect(result?.proofDigests).toHaveLength(1)
    expect(review.mock.calls.map(call => call[1].reviewerTaskId)).toEqual(["review-current"])
  })

  it("drops controls only for a proven earlier root attempt or a non-applicable Scout graph node", async () => {
    const oldRootScout = scout("scout-root", 1, ["job-root"])
    const currentScout = scout("scout-live", 1, ["job-retired"])
    const controls = [
      sponsorshipControl("review-old-root", target("job-root", "scout-root", 1, 1, "a")),
      sponsorshipControl("review-retired-node", target("job-retired", "scout-retired", 1, 2, "b")),
      sponsorshipControl("review-live", target("job-retired", "scout-live", 1, 2, "c")),
    ]
    const { client } = verificationClient()
    const loaded = makeLoaded([oldRootScout, currentScout, scout("scout-retired", 1, ["job-retired"])])
    vi.spyOn(nativeVerificationRequests, "readNativeVerificationControlTasks").mockResolvedValue(controls)
    const review = vi.spyOn(sponsorshipReviewReader, "readCurrentSponsorshipReviewWithClient").mockResolvedValue(
      explicitReview("job-retired") as never)

    const result = await readFinalSponsorshipVerification(input(client, loaded, new Set([oldRootScout.id, currentScout.id]), 2))

    expect(result?.statuses).toEqual(["supported", "not_checked"])
    expect(result?.labels).toEqual(["Job 1 — Acme — Engineer", "Job 2 — Acme — Engineer"])
    expect(result?.proofDigests).toHaveLength(2)
    expect(review.mock.calls.map(call => call[1].reviewerTaskId)).toEqual(["review-live"])
  })

  it("retains current drifted, wrong-Job and unprovable graph controls as unavailable", async () => {
    const currentScout = scout("scout-current", 1, ["job-a"])
    const controls = [
      sponsorshipControl("review-current-a", target("job-a", "scout-current", 1, 1, "a")),
      sponsorshipControl("review-wrong-job", target("job-b", "scout-current", 1, 1, "c")),
      sponsorshipControl("review-unknown-graph", target("job-c", "scout-not-loaded", 1, 1, "d")),
    ]
    const { client } = verificationClient()
    vi.spyOn(nativeVerificationRequests, "readNativeVerificationControlTasks").mockResolvedValue(controls)
    const review = vi.spyOn(sponsorshipReviewReader, "readCurrentSponsorshipReviewWithClient").mockResolvedValue(undefined)

    const result = await readFinalSponsorshipVerification(input(client, [currentScout], new Set([currentScout.id]), 1))

    expect(result?.statuses).toEqual(["unavailable", "unavailable", "unavailable"])
    expect(result?.labels).toEqual([
      "Job 1 — Acme — Engineer", "Job 2 — job identity unavailable", "Job 3 — job identity unavailable",
    ])
    expect(result?.proofDigests).toHaveLength(3)
    expect(review.mock.calls.map(call => call[1].reviewerTaskId)).toEqual(["review-current-a"])
  })

  it("keeps duplicate current controls ambiguous instead of choosing one receipt", async () => {
    const currentScout = scout("scout-current", 1, ["job-a"])
    const controls = [
      sponsorshipControl("review-current-a", target("job-a", "scout-current", 1, 1, "a")),
      sponsorshipControl("review-current-b", target("job-a", "scout-current", 1, 1, "b")),
    ]
    const { client } = verificationClient()
    vi.spyOn(nativeVerificationRequests, "readNativeVerificationControlTasks").mockResolvedValue(controls)
    const review = vi.spyOn(sponsorshipReviewReader, "readCurrentSponsorshipReviewWithClient").mockResolvedValue(
      explicitReview("job-a") as never)

    const result = await readFinalSponsorshipVerification(input(client, [currentScout], new Set([currentScout.id]), 1))

    expect(result?.statuses).toEqual(["unavailable"])
    expect(result?.proofDigests).toHaveLength(1)
    expect(review).not.toHaveBeenCalled()
  })

  it("does not discard a future-root control as stale", async () => {
    const currentScout = scout("scout-current", 1, ["job-a"])
    const controls = [sponsorshipControl("review-future", target("job-a", "scout-current", 1, 2, "a"))]
    const { client } = verificationClient()
    vi.spyOn(nativeVerificationRequests, "readNativeVerificationControlTasks").mockResolvedValue(controls)
    const review = vi.spyOn(sponsorshipReviewReader, "readCurrentSponsorshipReviewWithClient").mockResolvedValue(
      explicitReview("job-a") as never)

    const result = await readFinalSponsorshipVerification(input(client, [currentScout], new Set([currentScout.id]), 1))

    expect(result?.statuses).toEqual(["unavailable"])
    expect(result?.proofDigests).toHaveLength(1)
    expect(review).not.toHaveBeenCalled()
  })

  it("keeps a future Scout attempt unavailable instead of treating it as historical", async () => {
    const currentScout = scout("scout-current", 1, ["job-a"])
    const controls = [sponsorshipControl("review-future-scout", target("job-a", "scout-current", 2, 1, "a"))]
    const { client } = verificationClient()
    vi.spyOn(nativeVerificationRequests, "readNativeVerificationControlTasks").mockResolvedValue(controls)
    const review = vi.spyOn(sponsorshipReviewReader, "readCurrentSponsorshipReviewWithClient").mockResolvedValue(
      explicitReview("job-a") as never)

    const result = await readFinalSponsorshipVerification(input(client, [currentScout], new Set([currentScout.id]), 1))

    expect(result?.statuses).toEqual(["unavailable"])
    expect(result?.proofDigests).toHaveLength(1)
    expect(review).not.toHaveBeenCalled()
  })

  it("verifies all Jobs but displays only eight labels while binding the ninth proof", async () => {
    const scouts = Array.from({ length: 9 }, (_, index) => scout(`scout-${index + 1}`, 1, [`job-${String(index + 1).padStart(2, "0")}`]))
    const controls = scouts.map((task, index) => sponsorshipControl(`review-${index + 1}`,
      target(`job-${String(index + 1).padStart(2, "0")}`, task.id, 1, 1, String(index % 10))))
    const { client, query } = verificationClient()
    vi.spyOn(nativeVerificationRequests, "readNativeVerificationControlTasks").mockResolvedValue(controls)
    const review = vi.spyOn(sponsorshipReviewReader, "readCurrentSponsorshipReviewWithClient").mockImplementation(
      async (_client, value) => explicitReview(value.reviewerTaskId) as never)

    const verification = await readFinalSponsorshipVerification(input(client, scouts, new Set(scouts.map(task => task.id)), 1))
    expect(verification).toMatchObject({ omittedCount: 1, statuses: Array(8).fill("supported") })
    expect(verification?.labels).toHaveLength(8)
    expect(verification?.proofDigests).toHaveLength(9)
    expect(review).toHaveBeenCalledTimes(9)
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('FROM "Job"'))).toHaveLength(8)

    const binding = withFinalSponsorshipStatuses(summary, verification)
    expect(readFinalSponsorshipRows(binding)).toHaveLength(8)
    expect(readFinalSponsorshipOmittedCount(binding)).toBe(1)
    expect(formatFinalSponsorshipStatuses(readFinalSponsorshipStatuses(binding), readFinalSponsorshipOmittedCount(binding)))
      .toContain("1 additional job has no displayed status.")
    expect(() => withFinalSponsorshipStatuses(summary, { ...verification!, omittedCount: 0 }))
      .toThrow("task_graph_final_sponsorship_projection_invalid")
  })
})

function input(client: unknown, tasks: readonly ReturnType<typeof scout>[] | LoadedGraph, applicableTaskIds: ReadonlySet<string>, rootAttemptCount: number) {
  const loaded = Array.isArray(tasks) ? makeLoaded(tasks) : tasks as LoadedGraph
  return { client: client as never, scope, loaded, graphRevision: 7, rootAttemptCount, applicableTaskIds }
}

function makeLoaded(tasks: readonly ReturnType<typeof scout>[]): LoadedGraph {
  return {
    rootTaskId: scope.rootTaskId,
    item: { id: "graph-item", revision: 7, content: null, createdAt: null },
    state: { revision: 7 } as never,
    snapshot: { schemaVersion: "agent-harness.v2.task-graph", nodes: tasks.map(task => ({ taskId: task.id, key: task.id, templateId: "scout" })) } as never,
    tasks: new Map(tasks.map(task => [task.id, task])),
  }
}

function scout(id: string, attemptCount: number, jobIds: readonly string[]) {
  const candidates = jobIds.map(jobId => ({ jobId, source: "fixture", url: null, evidenceIds: [`e-${jobId}`] }))
  const evidence = jobIds.map(jobId => ({ id: `e-${jobId}`, kind: "job", ref: jobId, source: "fixture" }))
  return { id, status: "completed" as const, role: "scout", taskType: "job_discovery", attemptCount, failureReason: null,
    result: { structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates, evidence, summary: "fixture" } } }
}

function target(jobId: string, scoutTaskId: string, scoutAttempt: number, rootAttemptCount: number, digestChar: string): NativeVerificationTargetBinding {
  const digest = `sha256:${digestChar.repeat(64)}`
  return { kind: "sponsorship_source", jobId, scoutTaskId, scoutAttempt, scoutResultDigest: digest,
    sourceReceiptDigest: digest, materialDigest: digest, roleDigest: digest, targetCountryCode: "IE", rootAttemptCount,
    sourceBindingDigest: digest }
}

function sponsorshipControl(taskId: string, targetBinding: NativeVerificationTargetBinding): NativeVerificationControlTask {
  const control = { schemaVersion: "agent-harness.v2.native-verifier-control.v1", controlOperationId: taskId,
    controlTaskId: taskId, owner: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
      rootTaskId: scope.rootTaskId, parentTaskId: scope.rootTaskId }, target: targetBinding,
    goalDigest: "a".repeat(64), criteriaDigest: "b".repeat(64), evidencePacketDigest: "c".repeat(64) }
  return { taskId, status: "completed", attemptCount: 1, failureReason: null, control,
    packet: {} as never, result: null } as NativeVerificationControlTask
}

function explicitReview(jobId: string) {
  return { jobId, observation: { status: "explicit", claim: { scope: "same_role", countryCode: "IE", polarity: "available" } } }
}

function verificationClient() {
  const query = vi.fn(async (sql: string) => ({ rows: sql.includes('SELECT turn."input"')
    ? [{ input: sponsorshipInput }] : sql.includes('FROM "Job"')
      ? [{ company: "Acme", role: "Engineer", location: null }] : [] }))
  return { client: { query }, query }
}

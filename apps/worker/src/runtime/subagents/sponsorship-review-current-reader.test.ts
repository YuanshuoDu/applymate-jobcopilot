import { beforeEach, describe, expect, it, vi } from "vitest"
import { SPONSORSHIP_OBSERVATION_SCHEMA, type SponsorshipObservation } from "./sponsorship-observation-contract.js"
import { digestNativeVerificationValue } from "./native-verification-contract.js"

const harness = vi.hoisted(() => ({ controls: vi.fn(), source: vi.fn(), packet: vi.fn(), matches: vi.fn(), readback: vi.fn() }))
vi.mock("./native-verification-pg-request.js", () => ({ nativeVerificationControlContentMatches: harness.matches,
  readNativeVerificationControlTasks: harness.controls }))
vi.mock("./sponsorship-candidate-source-verifier.js", () => ({ readSponsorshipReviewerSourceWithClient: harness.source }))
vi.mock("./sponsorship-review-packet.js", () => ({ buildSponsorshipReviewPacket: harness.packet }))
vi.mock("./sponsorship-review-readback.js", () => ({ readSponsorshipReviewObservation: harness.readback }))

import { readCurrentSponsorshipReviewWithClient } from "./sponsorship-review-current-reader.js"

const userId = "user-1", sessionId = "session-1", turnId = "turn-1", rootTaskId = "root-1"
const reviewerTaskId = "subagent-12345678-1234-4234-9234-123456789012"
const scoutTaskId = "subagent-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", jobId = "c123456789012345678901234"
const controlOperationId = "native-verification:reviewer-attempt-1"
const evidencePacketDigest = digestNativeVerificationValue({ controlOperationId, controlTaskId: reviewerTaskId,
  packet: { criteria: [] } })
const source = { job: { id: jobId, company: "Example", description: "Current source bytes", role: "Engineer" },
  scoutResultDigest: `sha256:${"1".repeat(64)}`, sourceReceiptDigest: `sha256:${"2".repeat(64)}`, materialDigest: "3".repeat(64) }
const target = { kind: "sponsorship_source", jobId, scoutTaskId, scoutAttempt: 1, scoutResultDigest: source.scoutResultDigest,
  sourceReceiptDigest: source.sourceReceiptDigest, materialDigest: source.materialDigest, roleDigest: `sha256:${"4".repeat(64)}`,
  targetCountryCode: "IE", rootAttemptCount: 2, sourceBindingDigest: `sha256:${"5".repeat(64)}` }
const reviewer = { taskId: reviewerTaskId, status: "completed", failureReason: null, interruptRequestedAt: null, attemptCount: 1,
  qualityGateResultOversize: false, result: {}, qualityGateResult: {}, packet: { criteria: [] },
  control: { controlOperationId, evidencePacketDigest, target } }
const scope = { userId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, turnLeaseOwner: "worker-1",
  turnLeaseVersion: 7, parentLeaseOwner: "worker-1", parentAttemptCount: 2 }
const scout = { id: scoutTaskId, userId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: "scout",
  taskType: "job_discovery", status: "completed", attemptCount: 1, context: {}, result: {} }
const observation: SponsorshipObservation = { schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "inconclusive",
  reason: "interpretation_unverified", binding: { bindingDigest: `sha256:${"6".repeat(64)}`, sourceReceiptDigest: source.sourceReceiptDigest,
    materialDigest: `sha256:${source.materialDigest}`, roleDigest: target.roleDigest, targetCountryCode: "IE" },
  sourceContext: { source: "greenhouse", sourceUrl: "https://jobs.example", company: "Example", role: "Engineer",
    location: "Dublin", descriptionExcerpt: "Current source bytes", descriptionExcerptStartByte: 0 } }

function runtime() {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('SELECT task."id"')) return { rows: [scout] }
    if (sql.includes('SELECT "id" FROM "Job"')) return { rows: [{ id: jobId }] }
    throw new Error("unexpected current sponsorship review query")
  })
  return { query, client: { query } as never }
}

describe("current sponsorship review source readback", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    harness.controls.mockResolvedValue([reviewer])
    harness.source.mockResolvedValue(source)
    harness.packet.mockReturnValue({ target, content: { target: { sourceText: "current" } } })
    harness.matches.mockReturnValue(true)
    harness.readback.mockReturnValue(observation)
  })

  it("rebuilds Reviewer input from the exact selected Scout source and target bindings", async () => {
    const f = runtime()
    const result = await readCurrentSponsorshipReviewWithClient(f.client, { scope, reviewerTaskId,
      rootAttemptCount: 2, targetCountryCode: "IE" })

    expect(result).toMatchObject({ jobId, observation: { status: "inconclusive", sourceContext: {
      trustBoundary: "untrusted_saved_job_listing", descriptionExcerpt: "Current source bytes" } } })
    expect(harness.source).toHaveBeenCalledWith(f.client, expect.objectContaining({ id: scoutTaskId, attemptCount: 1 }), jobId)
    expect(harness.packet).toHaveBeenCalledWith(expect.objectContaining({ scoutResultDigest: source.scoutResultDigest,
      sourceReceiptDigest: source.sourceReceiptDigest, materialDigest: source.materialDigest, job: source.job }))
    expect(harness.readback).toHaveBeenCalledWith(expect.objectContaining({ source: expect.objectContaining({ content: { target: { sourceText: "current" } } }) }))
  })

  it("binds the exact native verification operation and evidence packet digests", async () => {
    const baseline = await readCurrentSponsorshipReviewWithClient(runtime().client, { scope, reviewerTaskId,
      rootAttemptCount: 2, targetCountryCode: "IE" })
    expect(baseline?.reviewBindingDigest).toMatch(/^sha256:[a-f0-9]{64}$/)

    const changedControls = [
      { ...reviewer.control, controlOperationId: `${controlOperationId}:changed` },
      { ...reviewer.control, evidencePacketDigest: digestNativeVerificationValue({ controlOperationId, changed: true }) },
    ]
    for (const control of changedControls) {
      harness.controls.mockResolvedValueOnce([{ ...reviewer, control }])
      const changed = await readCurrentSponsorshipReviewWithClient(runtime().client, { scope, reviewerTaskId,
        rootAttemptCount: 2, targetCountryCode: "IE" })
      expect(changed?.reviewBindingDigest).not.toBe(baseline?.reviewBindingDigest)
    }
  })

  it("rejects changed source proof digests before rebuilding or reading a Reviewer result", async () => {
    for (const changedTarget of [
      { ...target, scoutResultDigest: `sha256:${"a".repeat(64)}` },
      { ...target, sourceReceiptDigest: `sha256:${"b".repeat(64)}` },
      { ...target, materialDigest: "c".repeat(64) },
    ]) {
      harness.controls.mockResolvedValueOnce([{ ...reviewer, control: { target: changedTarget } }])
      const f = runtime()
      expect(await readCurrentSponsorshipReviewWithClient(f.client, { scope, reviewerTaskId,
        rootAttemptCount: 2, targetCountryCode: "IE" })).toBeUndefined()
    }
    expect(harness.packet).not.toHaveBeenCalled()
    expect(harness.readback).not.toHaveBeenCalled()
  })

  it("fails closed when no exact owner-scoped Scout or Job row remains", async () => {
    const missingScout = runtime()
    missingScout.query.mockImplementation(async (sql: string) => sql.includes('SELECT task."id"') ? { rows: [] } : { rows: [{ id: jobId }] })
    expect(await readCurrentSponsorshipReviewWithClient(missingScout.client, { scope, reviewerTaskId,
      rootAttemptCount: 2, targetCountryCode: "IE" })).toBeUndefined()
    expect(harness.source).not.toHaveBeenCalled()

    harness.controls.mockResolvedValueOnce([reviewer])
    const missingJob = runtime()
    missingJob.query.mockImplementation(async (sql: string) => sql.includes('SELECT task."id"') ? { rows: [scout] } : { rows: [] })
    expect(await readCurrentSponsorshipReviewWithClient(missingJob.client, { scope, reviewerTaskId,
      rootAttemptCount: 2, targetCountryCode: "IE" })).toBeUndefined()
  })
})

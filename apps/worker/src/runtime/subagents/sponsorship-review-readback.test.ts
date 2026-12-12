import { Buffer } from "node:buffer"
import { describe, expect, it } from "vitest"
import {
  NATIVE_VERIFICATION_CONTROL_SCHEMA, NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA, NATIVE_VERIFICATION_PACKET_SCHEMA,
  canonicalNativeVerificationJson, digestNativeVerificationValue,
  type NativeVerificationControl, type NativeVerificationPacket,
} from "./native-verification-contract.js"
import { attachNativeVerificationReport } from "./native-verification-report.js"
import { buildSponsorshipReviewPacket } from "./sponsorship-review-packet.js"
import { readSponsorshipReviewObservation } from "./sponsorship-review-readback.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const taskId = "subagent-123e4567-e89b-42d3-a456-426614174000"

function setup(description = "For this Backend Engineer role in Ireland, work visa sponsorship is available.",
  targetCountryCode = "IE", role = "Backend Engineer") {
  const source = buildSponsorshipReviewPacket({ userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root",
    rootAttemptCount: 1, scoutTaskId: "subagent-123e4567-e89b-42d3-a456-426614174001", scoutAttempt: 1,
    scoutResultDigest: DIGEST, jobId: "job-1", sourceReceiptDigest: DIGEST, materialDigest: DIGEST,
    targetCountryCode, job: { id: "job-1", company: "Example Ltd", role, location: "Dublin",
      source: "greenhouse", url: "https://user:secret@jobs.example.test/role?token=private#fragment",
      description } })!
  const controlOperationId = `native-verification-${"b".repeat(48)}`
  const packet: NativeVerificationPacket = { schemaVersion: NATIVE_VERIFICATION_PACKET_SCHEMA, controlOperationId,
    controlTaskId: taskId, goal: source.content.goal, criteria: source.content.criteria, target: source.content.target,
    evidence: source.content.evidence }
  const control: NativeVerificationControl = { schemaVersion: NATIVE_VERIFICATION_CONTROL_SCHEMA, controlOperationId,
    controlTaskId: taskId, owner: { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root" },
    target: source.target, goalDigest: digestNativeVerificationValue(packet.goal), criteriaDigest: digestNativeVerificationValue(packet.criteria),
    evidencePacketDigest: digestNativeVerificationValue(packet) }
  return { source, packet, control }
}

function resultFor(source: ReturnType<typeof setup>["source"], packet: NativeVerificationPacket, control: NativeVerificationControl,
  verdicts: readonly Readonly<{ disposition: "passed" | "failed" | "uncertain"; reasonCode: "meets_criterion" | "does_not_meet_criterion" | "evidence_missing" | "evidence_conflict" | "ambiguous" | "unsupported_claim"; evidenceReferenceIds: readonly string[] }>[],
  overrides: Record<string, unknown> = {}) {
  const report = attachNativeVerificationReport(control, 1, {
    schemaVersion: NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA,
    criteria: verdicts.map((item, index) => ({ criterionId: `criterion-${index + 1}`, ...item })),
  })!
  return readSponsorshipReviewObservation({ taskId, status: "completed", attemptCount: 1, failureReason: null,
    interruptRequestedAt: null, result: { status: "completed", stepCount: 1, toolCallCount: 0 },
    qualityGateResult: report, control, packet, source, ...overrides })
}

describe("private sponsorship review readback", () => {
  it("accepts one exact saved-description segment only when one criterion passes and the other explicitly does not", () => {
    const description = "For this Backend Engineer role in Ireland, work visa sponsorship is available."
    const { source, packet, control } = setup(description)
    const citationRef = packet.evidence[0]!.referenceId
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [citationRef] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "explicit", claim: { polarity: "available", countryCode: "IE" },
      citation: { field: "description", quote: expect.stringContaining("Ireland") },
      reviewProof: { disposition: "passed", bindingDigest: source.binding.bindingDigest } })
    if (observation?.status !== "explicit") throw new Error("expected explicit observation")
    expect(observation.citation).toEqual({ field: "description", startByte: 0,
      endByte: Buffer.byteLength(description, "utf8"), quote: description })
    expect(source.sourceContext.sourceUrl).toBe("https://jobs.example.test/role")
    expect(canonicalNativeVerificationJson(observation)).not.toMatch(/secret|token=private|#fragment/u)
    expect(canonicalNativeVerificationJson(observation)).not.toContain("controlTaskId")
  })

  it("normalizes only documented whitespace, Unicode, and case in the whole closed claim", () => {
    const description = "  FOR THIS Backend Engineer role in Ireland，\twork visa sponsorship is available．  \n"
    const { source, packet, control } = setup(description)
    const ref = packet.evidence[0]!.referenceId
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation?.status).toBe("explicit")
    if (observation?.status !== "explicit") throw new Error("expected explicit observation")
    expect(observation.citation).toEqual({ field: "description", startByte: 0,
      endByte: Buffer.byteLength(description, "utf8"), quote: description })
  })

  it("accepts an explicit unavailable statement only for the matching negative Reviewer criterion", () => {
    const description = "For this Backend Engineer role in Ireland, work visa sponsorship is not available."
    const { source, packet, control } = setup(description)
    const ref = packet.evidence[0]!.referenceId
    const observation = resultFor(source, packet, control, [
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] },
    ])
    expect(observation).toMatchObject({ status: "explicit", claim: { polarity: "unavailable", countryCode: "IE" } })
  })

  it("keeps an Inc. phrase outside the closed role-country claim inconclusive", () => {
    const description = "For this Backend Engineer role at Example Inc. in Ireland, work visa sponsorship is available."
    const { source, packet, control } = setup(description)
    const ref = packet.evidence[0]!.referenceId
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it.each([
    ["neutral sponsorship reference", "For this Backend Engineer role in Ireland, see our work visa sponsorship information."],
    ["conditional availability", "For this Backend Engineer role in Ireland, work visa sponsorship is available only to eligible candidates."],
    ["cannot sponsor wording", "We cannot sponsor this Backend Engineer role in Ireland."],
    ["not able to sponsor wording", "The company is not able to sponsor this Backend Engineer role in Ireland."],
    ["only if wording", "For this Backend Engineer role in Ireland, work visa sponsorship is available only if the applicant already has the right to work."],
    ["question wording", "For this Backend Engineer role in Ireland, work visa sponsorship is available?"],
    ["incomplete statement", "For this Backend Engineer role in Ireland, work visa sponsorship is available"],
    ["company-level statement", "Work visa sponsorship is available at our company. This Backend Engineer role is based in Ireland."],
    ["ellipsis before qualifier", "For this Backend Engineer role in Ireland, work visa sponsorship is available... only if the applicant already has the right to work."],
    ["e.g. before qualifier", "For this Backend Engineer role in Ireland, work visa sponsorship is available, e.g. only if the applicant already has the right to work."],
    ["Inc. before ellipsis qualifier", "For this Backend Engineer role at Example Inc. in Ireland, work visa sponsorship is available... only if the applicant already has the right to work."],
    ["repeated terminal punctuation", "For this Backend Engineer role in Ireland, work visa sponsorship is available!!!"],
    ["later correction", "For this Backend Engineer role in Ireland, work visa sponsorship is available. That statement is incorrect."],
    ["later correction synonym", "For this Backend Engineer role in Ireland, work visa sponsorship is available. The statement is inaccurate."],
    ["later not-correct correction", "For this Backend Engineer role in Ireland, work visa sponsorship is available. That statement is not correct."],
    ["later false claim", "For this Backend Engineer role in Ireland, work visa sponsorship is available. That is not true."],
    ["later employer negation", "For this Backend Engineer role in Ireland, work visa sponsorship is available. We don't sponsor this role."],
    ["later lie correction", "For this Backend Engineer role in Ireland, work visa sponsorship is available. That statement is a lie."],
    ["same-sentence applicant permit condition", "For this Backend Engineer role in Ireland, work visa sponsorship is available to candidates who already hold an Irish employment permit."],
    ["same-sentence applicant work-right condition", "For this Backend Engineer role in Ireland, work visa sponsorship is available to candidates who already have the right to work."],
    ["later applicant permit condition", "For this Backend Engineer role in Ireland, work visa sponsorship is available. It is only available to candidates who already hold an Irish employment permit."],
    ["later applicant condition", "For this Backend Engineer role in Ireland, work visa sponsorship is available. It is available to applicants who already possess an Irish employment permit."],
    ["otherwise neutral second sentence", "For this Backend Engineer role in Ireland, work visa sponsorship is available. The office is in Dublin."],
    ["provided condition", "For this Backend Engineer role in Ireland, work visa sponsorship is available, provided the applicant already holds a permit."],
    ["when condition", "For this Backend Engineer role in Ireland, work visa sponsorship is available when the applicant has an employment permit."],
  ])("keeps %s inconclusive despite a passing available criterion", (_label, description) => {
    const { source, packet, control } = setup(description)
    const ref = packet.evidence[0]!.referenceId
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it("keeps a qualifier that begins across a citation segment boundary inconclusive", () => {
    const statement = "For this Backend Engineer role in Ireland, work visa sponsorship is available"
    const prefix = "x".repeat(900 - Buffer.byteLength(statement, "utf8") - 2) + ". "
    const description = prefix + statement + " unless the applicant already has the right to work."
    const { source, packet, control } = setup(description)
    const selected = packet.evidence.find(item => {
      const segment = JSON.parse(item.summary) as { quote: string }
      return segment.quote.includes(statement) && !segment.quote.includes("unless")
    })!
    const segment = JSON.parse(selected.summary) as { endByte: number; quote: string }
    const qualifierSegment = packet.evidence.find(item => (JSON.parse(item.summary) as { quote: string }).quote.includes("unless"))!
    expect((JSON.parse(qualifierSegment.summary) as { startByte: number }).startByte).toBeGreaterThanOrEqual(900)
    expect(segment.endByte).toBe(900)
    expect(segment.quote.endsWith(statement)).toBe(true)
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [selected.referenceId] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it("keeps a later cross-segment negation in the full listing inconclusive", () => {
    const statement = "For this Backend Engineer role in Ireland, work visa sponsorship is available."
    const prefix = "x".repeat(900 - Buffer.byteLength(statement, "utf8") - 40) + ". "
    const description = prefix + statement + " ".repeat(40) + "This does not apply to applicants without existing work authorization."
    const { source, packet, control } = setup(description)
    const selected = packet.evidence.find(item => (JSON.parse(item.summary) as { quote: string }).quote.includes(statement))!
    const negationSegment = packet.evidence.find(item => (JSON.parse(item.summary) as { quote: string }).quote.includes("does not apply"))!
    expect((JSON.parse(negationSegment.summary) as { startByte: number }).startByte).toBeGreaterThanOrEqual(900)
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [selected.referenceId] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it("keeps a distant full-description qualifier inconclusive", () => {
    const statement = "For this Backend Engineer role in Ireland, work visa sponsorship is available."
    const description = statement + " Additional listing detail. ".repeat(45)
      + "Only applicants who already have the right to work are eligible."
    expect(Buffer.byteLength(description, "utf8")).toBeGreaterThan(900)
    const { source, packet, control } = setup(description)
    const selected = packet.evidence.find(item => (JSON.parse(item.summary) as { quote: string }).quote.includes(statement))!
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [selected.referenceId] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it("keeps contradictory sponsorship statements in separate segments inconclusive", () => {
    const available = "For this Backend Engineer role in Ireland, work visa sponsorship is available."
    const unavailable = "For this Backend Engineer role in Ireland, work visa sponsorship is not available."
    const description = "x".repeat(800) + ". " + available + " ".repeat(30) + unavailable
    const { source, packet, control } = setup(description)
    const selected = packet.evidence.find(item => (JSON.parse(item.summary) as { quote: string }).quote.includes(available))!
    expect((JSON.parse(selected.summary) as { startByte: number }).startByte).toBeLessThan(900)
    const contradictionSegment = packet.evidence.find(item => (JSON.parse(item.summary) as { quote: string }).quote.includes(unavailable))!
    expect((JSON.parse(contradictionSegment.summary) as { startByte: number }).startByte).toBeGreaterThanOrEqual(900)
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [selected.referenceId] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it("keeps an 8 KiB reviewed listing private while projecting its bounded segment with the sponsorship privacy canary", () => {
    const description = `For this Backend Engineer role in Ireland, work visa sponsorship is available. PRIVATE-SPONSORSHIP-REVIEW-CANARY. ${"Additional listing details. ".repeat(285)}`
    expect(Buffer.byteLength(description, "utf8")).toBeGreaterThan(1024)
    expect(Buffer.byteLength(description, "utf8")).toBeLessThanOrEqual(8 * 1024)
    const { source, packet, control } = setup(description)
    const selected = packet.evidence.find(item => item.summary.includes("PRIVATE-SPONSORSHIP-REVIEW-CANARY"))!
    const segment = JSON.parse(selected.summary) as { startByte: number; endByte: number; quote: string }
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [selected.referenceId] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])

    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
    if (observation?.status !== "inconclusive") throw new Error("expected inconclusive observation")
    expect("citation" in observation).toBe(false)
    expect(observation.sourceContext.descriptionExcerpt).toBe(segment.quote)
    expect(observation.sourceContext.descriptionExcerptStartByte).toBe(segment.startByte)
    expect(Buffer.byteLength(observation.sourceContext.descriptionExcerpt, "utf8")).toBeLessThanOrEqual(900)
    expect(observation.sourceContext.descriptionExcerpt).toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
    expect(JSON.stringify(observation)).not.toContain(description)
  })

  it("keeps a late UTF-8 citation as a bounded inconclusive source-offset excerpt", () => {
    const description = `${"€".repeat(900)}${"x".repeat(1800)}. For this Backend Engineer role in Ireland, work visa sponsorship is available.`
    const { source, packet, control } = setup(description)
    const selected = packet.evidence.at(-1)!
    const segment = JSON.parse(selected.summary) as { startByte: number; endByte: number; quote: string }
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [selected.referenceId] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])

    expect(observation?.status).toBe("inconclusive")
    if (observation?.status !== "inconclusive") throw new Error("expected inconclusive observation")
    expect("citation" in observation).toBe(false)
    expect(segment.startByte).toBeGreaterThan(1024)
    expect(Buffer.byteLength(segment.quote, "utf8")).toBeLessThanOrEqual(900)
    expect(observation.sourceContext).toMatchObject({ descriptionExcerpt: segment.quote, descriptionExcerptStartByte: segment.startByte })
    expect(Buffer.byteLength(observation.sourceContext.descriptionExcerpt, "utf8")).toBeLessThanOrEqual(1024)
  })

  it("bounds inconclusive Root excerpts at a UTF-8 boundary without changing source-relative origin", () => {
    const description = `${"€".repeat(900)} No sponsorship information is present.`
    const { source, packet, control } = setup(description)
    const observation = resultFor(source, packet, control, [
      { disposition: "uncertain", reasonCode: "evidence_missing", evidenceReferenceIds: [] },
      { disposition: "uncertain", reasonCode: "evidence_missing", evidenceReferenceIds: [] },
    ])

    expect(observation?.status).toBe("inconclusive")
    if (observation?.status !== "inconclusive") throw new Error("expected inconclusive observation")
    const excerpt = Buffer.from(observation.sourceContext.descriptionExcerpt, "utf8")
    expect(excerpt.byteLength).toBeLessThanOrEqual(1024)
    expect(observation.sourceContext.descriptionExcerptStartByte).toBe(0)
    expect(Buffer.from(description, "utf8").subarray(0, excerpt.byteLength)).toEqual(excerpt)
  })

  it("keeps omissions, uncertainty, conflicting criteria, and multiple references inconclusive", () => {
    const { source, packet, control } = setup()
    const ref = packet.evidence[0]!.referenceId
    const cases = [
      [{ disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] }, { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] }],
      [{ disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] }, { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] }],
      [{ disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] }, { disposition: "uncertain", reasonCode: "ambiguous", evidenceReferenceIds: [] }],
      [{ disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] }, { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [ref] }],
    ] as const
    for (const verdicts of cases) expect(resultFor(source, packet, control, verdicts)).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it("rejects the generic target reference as a citation even when the native report parser accepts it", () => {
    const { source, packet, control } = setup()
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [packet.target.referenceId] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it("rejects a mapped reference when its packet evidence kind is not a saved listing description segment", () => {
    const { source, packet, control } = setup()
    const referenceId = packet.evidence[0]!.referenceId
    expect(source.citationByReference.has(referenceId)).toBe(true)
    const alteredPacket: NativeVerificationPacket = {
      ...packet,
      evidence: packet.evidence.map(item => item.referenceId === referenceId ? { ...item, kind: "job_metadata" } : item),
    }
    const alteredControl: NativeVerificationControl = {
      ...control,
      evidencePacketDigest: digestNativeVerificationValue(alteredPacket),
    }
    const observation = resultFor(source, alteredPacket, alteredControl, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [referenceId] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it.each([
    ["generic sponsorship wording", "Visa sponsorship is available."],
    ["a different country", "For this Backend Engineer role in the United Kingdom, work visa sponsorship is available."],
    ["a different role", "For this Data Engineer role in Ireland, work visa sponsorship is available."],
  ])("keeps %s inconclusive even when the native criteria verdict is explicit", (_label, description) => {
    const { source, packet, control } = setup(description)
    const ref = packet.evidence[0]!.referenceId
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it.each([
    ["IN must not match the ordinary word in", "For this Backend Engineer role, sponsorship is available in Ireland.", "IN", "Backend Engineer"],
    ["IT must not match the pronoun It", "It may be available for this Backend Engineer role.", "IT", "Backend Engineer"],
    ["Georgia must be disambiguated as a country", "For this Backend Engineer role in Georgia, sponsorship is available.", "GE", "Backend Engineer"],
    ["uppercase role acronym must not match a lowercase pronoun", "It sponsorship is available for this role in Ireland.", "IE", "IT"],
  ])("keeps ambiguous scope inconclusive: %s", (_label, description, countryCode, role) => {
    const { source, packet, control } = setup(description, countryCode, role)
    const ref = packet.evidence[0]!.referenceId
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "inconclusive", reason: "interpretation_unverified" })
  })

  it("accepts only an explicitly disambiguated Georgia country name", () => {
    const description = "For this Backend Engineer role in Georgia (country), work visa sponsorship is available."
    const { source, packet, control } = setup(description, "GE")
    const ref = packet.evidence[0]!.referenceId
    const observation = resultFor(source, packet, control, [
      { disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [ref] },
      { disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
    ])
    expect(observation).toMatchObject({ status: "explicit", claim: { countryCode: "GE", polarity: "available" } })
  })

  it("rejects incomplete, interrupted, wrong-attempt, and oversize private reports", () => {
    const { source, packet, control } = setup()
    const ref = packet.evidence[0]!.referenceId
    const validVerdicts = [
      { disposition: "passed" as const, reasonCode: "meets_criterion" as const, evidenceReferenceIds: [ref] },
      { disposition: "failed" as const, reasonCode: "does_not_meet_criterion" as const, evidenceReferenceIds: [] },
    ]
    expect(resultFor(source, packet, control, validVerdicts, { interruptRequestedAt: new Date() })).toBeNull()
    expect(resultFor(source, packet, control, validVerdicts, { attemptCount: 2 })).toBeNull()
    expect(resultFor(source, packet, control, validVerdicts, { qualityGateResultOversize: true })).toBeNull()
    expect(resultFor(source, packet, control, validVerdicts, { result: { status: "completed", nativeVerificationReport: {} } })).toBeNull()
  })

  it("rejects reserved/non-ISO country values", () => {
    const { source } = setup()
    const sourceInput = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", rootAttemptCount: 1,
      scoutTaskId: "subagent-123e4567-e89b-42d3-a456-426614174001", scoutAttempt: 1, scoutResultDigest: DIGEST,
      jobId: "job-1", sourceReceiptDigest: DIGEST, materialDigest: DIGEST,
      targetCountryCode: "ZZ", job: { id: "job-1", ...source.sourceContext } }
    expect(buildSponsorshipReviewPacket(sourceInput)).toBeNull()
  })
})

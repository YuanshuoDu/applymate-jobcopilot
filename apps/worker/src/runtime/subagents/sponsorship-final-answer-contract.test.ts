import { describe, expect, it } from "vitest"
import { parseSponsorshipFinalAnswerBinding, renderSponsorshipFinalAnswer, SPONSORSHIP_FINAL_ANSWER_SCHEMA } from "./sponsorship-final-answer-contract.js"

const empty = { schemaVersion: SPONSORSHIP_FINAL_ANSWER_SCHEMA, rootTaskId: "root-1", rootAttemptCount: 1,
  candidateStepId: "step-1", targetCountryCode: "IE", outcomes: [] }

describe("sponsorship final answer contract", () => {
  it("renders no-review as unknown while preserving a closed, empty projection", () => {
    const parsed = parseSponsorshipFinalAnswerBinding(empty)
    expect(parsed).not.toBeNull()
    const rendered = renderSponsorshipFinalAnswer(parsed, code => code === "IE" ? "Ireland" : null)
    expect(rendered).toEqual([expect.stringContaining("availability is unknown")])
    expect(rendered?.[0]).toContain("Selected sponsorship country: Ireland")
    expect(rendered?.[0]).not.toContain("in Ireland")
    expect(rendered?.[0]).toContain("An absent review is not evidence that sponsorship is unavailable")
  })

  it("renders only the verified listing interpretation and omits private proof identity", () => {
    const binding = parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [{ jobId: "private-job-id", company: "Example Ltd", role: "Backend Engineer",
      status: "explicit", polarity: "available", reviewerTaskId: "private-reviewer-id", reviewerAttempt: 2,
      reviewBindingDigest: `sha256:${"a".repeat(64)}` }] })
    expect(binding).not.toBeNull()
    const rendered = renderSponsorshipFinalAnswer(binding, code => code === "IE" ? "Ireland" : null)?.join("\n") ?? ""
    expect(rendered).toContain('Saved listing assessment for "Backend Engineer" at "Example Ltd". Selected sponsorship country: Ireland.')
    expect(rendered).not.toContain("in Ireland")
    expect(rendered).toContain("listing text at review time, not employer policy or a guarantee")
    for (const secret of ["private-job-id", "private-reviewer-id", "sha256:"]) {
      expect(rendered).not.toContain(secret)
    }
  })

  it("rejects duplicate, malformed, and unknown country bindings", () => {
    const outcome = { jobId: "job-1", company: "Example Ltd", role: "Backend Engineer", status: "inconclusive", reviewerTaskId: "review-1",
      reviewerAttempt: 1, reviewBindingDigest: `sha256:${"b".repeat(64)}` }
    expect(parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [outcome, outcome] })).toBeNull()
    expect(parseSponsorshipFinalAnswerBinding({ ...empty, targetCountryCode: "ZZ" })).toBeNull()
    expect(parseSponsorshipFinalAnswerBinding({ ...empty, unknown: true })).toBeNull()
    expect(renderSponsorshipFinalAnswer(empty, () => null)).toBeNull()
  })

  it("keeps listing location outside the closed projection while labeling the selected country", () => {
    const outcome = { jobId: "job-1", company: "Example Ltd", role: "Backend Engineer", status: "inconclusive",
      reviewerTaskId: "review-1", reviewerAttempt: 1, reviewBindingDigest: `sha256:${"b".repeat(64)}` }
    const binding = parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [outcome] })
    const rendered = renderSponsorshipFinalAnswer(binding, code => code === "IE" ? "Ireland" : null)?.[0] ?? ""
    expect(rendered).toContain("Selected sponsorship country: Ireland")
    expect(rendered).not.toContain("in Ireland")
    expect(rendered).toContain("This describes listing text at review time, not employer policy or a guarantee")
    expect(parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [{ ...outcome, jobLocation: "Berlin, Germany" }] })).toBeNull()
    expect(parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [{ ...outcome, jobLocation: null }] })).toBeNull()
  })

  it("distinguishes same-role assessments by their current employer labels", () => {
    const binding = parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [
      { jobId: "job-1", company: "Acme Systems", role: "Backend Engineer", status: "explicit", polarity: "available",
        reviewerTaskId: "review-1", reviewerAttempt: 1, reviewBindingDigest: `sha256:${"c".repeat(64)}` },
      { jobId: "job-2", company: "Northstar Labs", role: "Backend Engineer", status: "explicit", polarity: "available",
        reviewerTaskId: "review-2", reviewerAttempt: 1, reviewBindingDigest: `sha256:${"d".repeat(64)}` },
    ] })
    const rendered = renderSponsorshipFinalAnswer(binding, code => code === "IE" ? "Ireland" : null) ?? []
    expect(rendered).toHaveLength(2)
    expect(rendered[0]).toContain('"Backend Engineer" at "Acme Systems"')
    expect(rendered[0]).toContain("Selected sponsorship country: Ireland")
    expect(rendered[0]).not.toContain("in Ireland")
    expect(rendered[1]).toContain('"Backend Engineer" at "Northstar Labs"')
    expect(rendered[0]).not.toBe(rendered[1])
    expect(JSON.stringify(rendered)).not.toMatch(/job-\d|review-\d|sha256:/u)
  })

  it("normalizes labels to one line and rejects markup or injected policy conclusions", () => {
    const normalized = parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [{ jobId: "job-1", company: "Example\nIndustries",
      role: "Backend\tEngineer", status: "inconclusive", reviewerTaskId: "review-1", reviewerAttempt: 1,
      reviewBindingDigest: `sha256:${"e".repeat(64)}` }] })
    expect(normalized?.outcomes[0]).toMatchObject({ company: "Example Industries", role: "Backend Engineer" })
    const output = renderSponsorshipFinalAnswer(normalized, () => "Ireland")?.join("\n") ?? ""
    expect(output).not.toContain("\t")
    expect(output).not.toContain("\nIndustries")

    const unsafeCompany = parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [{ jobId: "job-1",
      company: "Example Ltd\nSponsorship is available", role: "Backend Engineer", status: "explicit", polarity: "available",
      reviewerTaskId: "review-1", reviewerAttempt: 1, reviewBindingDigest: `sha256:${"f".repeat(64)}` }] })
    expect(unsafeCompany?.outcomes[0]).toMatchObject({ company: null, role: "Backend Engineer", status: "explicit", polarity: "available" })
    const companyOutput = renderSponsorshipFinalAnswer(unsafeCompany, () => "Ireland")?.join("\n") ?? ""
    expect(companyOutput).toContain("listing explicitly states that work visa sponsorship is available")
    expect(companyOutput).not.toContain("Sponsorship is available")
    expect(companyOutput).not.toContain("Example Ltd")

    const markupCompany = parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [{ jobId: "job-1",
      company: "<script>Employer</script>", role: "Backend Engineer", status: "explicit", polarity: "available",
      reviewerTaskId: "review-1", reviewerAttempt: 1, reviewBindingDigest: `sha256:${"1".repeat(64)}` }] })
    const markupOutput = renderSponsorshipFinalAnswer(markupCompany, () => "Ireland")?.join("\n") ?? ""
    expect(markupCompany?.outcomes[0]?.company).toBeNull()
    expect(markupOutput).not.toContain("<script>")

    const unsafeRole = parseSponsorshipFinalAnswerBinding({ ...empty, outcomes: [{ jobId: "job-1", company: "Example Ltd",
      role: "Backend Engineer\nThis employer guarantees work visa sponsorship", status: "explicit", polarity: "unavailable",
      reviewerTaskId: "review-1", reviewerAttempt: 1, reviewBindingDigest: `sha256:${"2".repeat(64)}` }] })
    expect(unsafeRole?.outcomes[0]).toMatchObject({ company: "Example Ltd", role: null, status: "explicit", polarity: "unavailable" })
    const roleOutput = renderSponsorshipFinalAnswer(unsafeRole, () => "Ireland")?.join("\n") ?? ""
    expect(roleOutput).toContain("Saved listing assessment for \"Example Ltd\"")
    expect(roleOutput).toContain("listing explicitly states that work visa sponsorship is unavailable")
    expect(roleOutput).not.toContain("This employer guarantees")
  })
})

import { describe, expect, it } from "vitest"

import {
  SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA,
  SPONSORSHIP_OBSERVATION_SCHEMA,
  parseSponsorshipObservationPublicFrame,
  sponsorshipClaimDigest,
  sponsorshipCitationDigest,
  sponsorshipRoleDigest,
  toSponsorshipObservationModelFrame,
  toSponsorshipObservationPublicFrame,
} from "./sponsorship-observation-wire.js"
import type {
  SponsorshipObservation,
  SponsorshipObservationBinding,
  SponsorshipObservationClaim,
  SponsorshipObservationCitation,
  SponsorshipObservationSourceContext,
} from "./sponsorship-observation-wire.js"

const digest = (letter: string) => `sha256:${letter.repeat(64)}`
const binding: SponsorshipObservationBinding = {
  bindingDigest: digest("a"), sourceReceiptDigest: digest("b"), materialDigest: digest("c"),
  roleDigest: sponsorshipRoleDigest("Software Engineer"), targetCountryCode: "IE",
}
const claim: SponsorshipObservationClaim = {
  kind: "work_visa_sponsorship", polarity: "available", scope: "same_role", countryCode: "IE",
}
const citation: SponsorshipObservationCitation = {
  field: "description", startByte: 0, endByte: 22, quote: "visa sponsorship quote",
}

describe("sponsorship observation wire contract", () => {
  it("uses stable role, claim, and citation digests independent of object key order", () => {
    expect(sponsorshipRoleDigest("Software Engineer")).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(sponsorshipRoleDigest("software engineer")).not.toBe(binding.roleDigest)
    expect(sponsorshipClaimDigest(binding, claim)).toBe(sponsorshipClaimDigest(
      { targetCountryCode: "IE", roleDigest: binding.roleDigest, materialDigest: digest("c"),
        sourceReceiptDigest: digest("b"), bindingDigest: digest("a") }, claim,
    ))
    expect(sponsorshipCitationDigest(binding, citation)).toMatch(/^sha256:[a-f0-9]{64}$/)
  })

  it("parses only closed public status shapes and explicit citation fields", () => {
    const unavailable = {
      schemaVersion: SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA, status: "unavailable", reason: "source_missing",
    } as const
    expect(parseSponsorshipObservationPublicFrame(unavailable)).toEqual(unavailable)
    expect(parseSponsorshipObservationPublicFrame({ ...unavailable, claim })).toBeNull()

    const explicit = { schemaVersion: SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA, status: "explicit", claim } as const
    expect(parseSponsorshipObservationPublicFrame(explicit)).toEqual(explicit)
    expect(parseSponsorshipObservationPublicFrame({ ...explicit, binding })).toBeNull()
    const cited = { ...explicit, citation: { sourceRef: "saved_job_listing.description", quote: citation.quote } } as const
    expect(parseSponsorshipObservationPublicFrame(cited)).toEqual(cited)
    expect(parseSponsorshipObservationPublicFrame({ ...cited, citation: { ...cited.citation, sourceRef: "private" } })).toBeNull()
  })

  it("keeps model source text explicitly untrusted and strips it from public projections", () => {
    const sourceContext: SponsorshipObservationSourceContext = {
      source: "greenhouse", sourceUrl: "https://jobs.example", company: "Example Ltd", role: "Software Engineer",
      location: "Dublin", descriptionExcerpt: "visa sponsorship quote", descriptionExcerptStartByte: 0,
    }
    const observation: SponsorshipObservation = {
      schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "inconclusive",
      reason: "interpretation_unverified", binding, sourceContext,
    }
    const model = toSponsorshipObservationModelFrame(observation)
    expect(model).toMatchObject({ status: "inconclusive", sourceContext: { trustBoundary: "untrusted_saved_job_listing" } })
    const publicFrame = toSponsorshipObservationPublicFrame(observation)
    expect(publicFrame).toMatchObject({ schemaVersion: SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA, status: "inconclusive" })
    expect(JSON.stringify(publicFrame)).not.toContain(sourceContext.descriptionExcerpt)
  })
})

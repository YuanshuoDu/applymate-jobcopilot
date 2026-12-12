import { Buffer } from "node:buffer"
import { isIso3166Alpha2CountryCode } from "@jobcopilot/shared"

import {
  SPONSORSHIP_OBSERVATION_MAX_CONTEXT_BYTES,
  SPONSORSHIP_OBSERVATION_MAX_CITATION_BYTES,
  SPONSORSHIP_OBSERVATION_REVIEW_SCHEMA,
  SPONSORSHIP_OBSERVATION_SCHEMA,
  sponsorshipCitationDigest,
  sponsorshipClaimDigest,
  sponsorshipObservationWireInternals as wire,
  parseSponsorshipObservationPublicFrame as parseWirePublicFrame,
  sponsorshipRoleDigest,
} from "./sponsorship-observation-wire.js"
import type {
  SponsorshipObservation,
  SponsorshipObservationBinding,
  SponsorshipObservationClaim,
  SponsorshipObservationCitation,
  SponsorshipObservationReviewProof,
  SponsorshipObservationPublicFrame,
  SponsorshipObservationSourceContext,
} from "./sponsorship-observation-wire.js"

export {
  SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA,
  SPONSORSHIP_OBSERVATION_MAX_CITATION_BYTES,
  SPONSORSHIP_OBSERVATION_MAX_CONTEXT_BYTES,
  SPONSORSHIP_OBSERVATION_REVIEW_SCHEMA,
  SPONSORSHIP_OBSERVATION_SCHEMA,
  sponsorshipCitationDigest,
  sponsorshipClaimDigest,
  sponsorshipRoleDigest,
  toSponsorshipObservationModelFrame,
  toSponsorshipObservationPublicFrame,
} from "./sponsorship-observation-wire.js"
export type {
  SponsorshipObservation,
  SponsorshipObservationBinding,
  SponsorshipObservationClaim,
  SponsorshipObservationCitation,
  SponsorshipObservationModelFrame,
  SponsorshipObservationModelSourceContext,
  SponsorshipObservationPublicCitation,
  SponsorshipObservationPublicFrame,
  SponsorshipObservationReviewProof,
  SponsorshipObservationSourceContext,
} from "./sponsorship-observation-wire.js"

export type SponsorshipObservationExpectation = Readonly<{
  binding: SponsorshipObservationBinding
  sourceContext?: SponsorshipObservationSourceContext
  sourceFields?: Readonly<{ description: string | null }>
  /** Supply only after independently revalidating the persisted Reviewer result. */
  trustedReviewProof?: SponsorshipObservationReviewProof
}>

const {
  record, exact, text, digest, safeOffset, sameJson,
  SOURCE_CONTEXT_KEYS, BINDING_KEYS, REVIEW_KEYS, CLAIM_KEYS, CITATION_KEYS,
} = wire

function country(value: unknown): value is string { return isIso3166Alpha2CountryCode(value) }
function optionalCountry(value: unknown): value is string | null { return value === null || country(value) }

/** Apply the shared ISO country registry to the otherwise closed public projection parser. */
export function parseSponsorshipObservationPublicFrame(value: unknown): SponsorshipObservationPublicFrame | null {
  const parsed = parseWirePublicFrame(value)
  return parsed?.status !== "explicit" || country(parsed.claim.countryCode) ? parsed : null
}

function parseBinding(value: unknown): SponsorshipObservationBinding | undefined {
  const row = exact(value, BINDING_KEYS)
  if (!row || !digest(row.bindingDigest) || !(row.sourceReceiptDigest === null || digest(row.sourceReceiptDigest))
    || !(row.materialDigest === null || digest(row.materialDigest)) || !digest(row.roleDigest)
    || !optionalCountry(row.targetCountryCode)) return undefined
  return {
    bindingDigest: row.bindingDigest, sourceReceiptDigest: row.sourceReceiptDigest,
    materialDigest: row.materialDigest, roleDigest: row.roleDigest, targetCountryCode: row.targetCountryCode,
  }
}

function normalizeSourceUrl(value: unknown): string | undefined {
  if (!text(value, 4096)) return undefined
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined
    parsed.username = ""
    parsed.password = ""
    parsed.search = ""
    parsed.hash = ""
    return `${parsed.origin}${parsed.pathname}`
  } catch { return undefined }
}

function byteSlice(value: string, startByte: number, endByte: number): string | undefined {
  if (!safeOffset(startByte) || !safeOffset(endByte) || endByte <= startByte) return undefined
  const bytes = Buffer.from(value, "utf8")
  if (endByte > bytes.length) return undefined
  const slice = bytes.subarray(startByte, endByte)
  const decoded = slice.toString("utf8")
  return Buffer.from(decoded, "utf8").equals(slice) ? decoded : undefined
}

function parseSourceContext(value: unknown, binding: SponsorshipObservationBinding, description: string | null): SponsorshipObservationSourceContext | undefined {
  const row = exact(value, SOURCE_CONTEXT_KEYS)
  if (!row) return undefined
  const source = row.source, sourceUrl = normalizeSourceUrl(row.sourceUrl), company = row.company, role = row.role
  const location = row.location, excerpt = row.descriptionExcerpt, start = row.descriptionExcerptStartByte
  if (!text(source, 80) || !sourceUrl || !text(company, 500) || !text(role, 500)
    || !(location === null || text(location, 500)) || !text(excerpt, SPONSORSHIP_OBSERVATION_MAX_CONTEXT_BYTES, true)
    || !safeOffset(start) || sponsorshipRoleDigest(role) !== binding.roleDigest) return undefined
  if (description === null) {
    if (excerpt !== "" || start !== 0) return undefined
  } else {
    const exactExcerpt = excerpt.length === 0 ? "" : byteSlice(description, start, start + Buffer.byteLength(excerpt, "utf8"))
    if (description.length > 0 && (!excerpt || exactExcerpt !== excerpt)) return undefined
    if (description.length === 0 && (excerpt !== "" || start !== 0)) return undefined
  }
  return {
    source, sourceUrl, company, role, location, descriptionExcerpt: excerpt, descriptionExcerptStartByte: start,
  }
}


function parseClaim(value: unknown, binding: SponsorshipObservationBinding): SponsorshipObservationClaim | undefined {
  const row = exact(value, CLAIM_KEYS)
  if (!row || row.kind !== "work_visa_sponsorship" || (row.polarity !== "available" && row.polarity !== "unavailable")
    || row.scope !== "same_role" || !country(row.countryCode) || row.countryCode !== binding.targetCountryCode) return undefined
  return { kind: "work_visa_sponsorship", polarity: row.polarity, scope: "same_role", countryCode: row.countryCode }
}

function parseCitation(value: unknown, binding: SponsorshipObservationBinding, description: string | null): SponsorshipObservationCitation | undefined {
  const row = exact(value, CITATION_KEYS)
  if (!row || row.field !== "description" || !safeOffset(row.startByte) || !safeOffset(row.endByte)
    || !text(row.quote, SPONSORSHIP_OBSERVATION_MAX_CITATION_BYTES) || row.endByte <= row.startByte
    || Buffer.byteLength(row.quote, "utf8") !== row.endByte - row.startByte || typeof description !== "string") return undefined
  const actual = byteSlice(description, row.startByte, row.endByte)
  if (actual !== row.quote || description.indexOf(row.quote) !== description.lastIndexOf(row.quote)
    || !binding.materialDigest) return undefined
  return { field: "description", startByte: row.startByte, endByte: row.endByte, quote: row.quote }
}

function parseReviewProof(value: unknown): SponsorshipObservationReviewProof | undefined {
  const row = exact(value, REVIEW_KEYS)
  if (!row || row.schemaVersion !== SPONSORSHIP_OBSERVATION_REVIEW_SCHEMA || row.disposition !== "passed"
    || !digest(row.reviewerTaskAttemptDigest) || !digest(row.reviewerResultDigest) || !digest(row.bindingDigest)
    || !digest(row.sourceReceiptDigest) || !digest(row.materialDigest) || !digest(row.roleDigest)
    || !country(row.countryCode) || !digest(row.claimDigest) || !digest(row.citationDigest)) return undefined
  return {
    schemaVersion: SPONSORSHIP_OBSERVATION_REVIEW_SCHEMA, disposition: "passed",
    reviewerTaskAttemptDigest: row.reviewerTaskAttemptDigest, reviewerResultDigest: row.reviewerResultDigest,
    bindingDigest: row.bindingDigest, sourceReceiptDigest: row.sourceReceiptDigest, materialDigest: row.materialDigest,
    roleDigest: row.roleDigest, countryCode: row.countryCode, claimDigest: row.claimDigest, citationDigest: row.citationDigest,
  }
}

function proofMatches(proof: SponsorshipObservationReviewProof, binding: SponsorshipObservationBinding,
  claim: SponsorshipObservationClaim, citation: SponsorshipObservationCitation): boolean {
  return binding.sourceReceiptDigest !== null && binding.materialDigest !== null && binding.targetCountryCode !== null
    && proof.bindingDigest === binding.bindingDigest && proof.sourceReceiptDigest === binding.sourceReceiptDigest
    && proof.materialDigest === binding.materialDigest && proof.roleDigest === binding.roleDigest
    && proof.countryCode === binding.targetCountryCode && proof.claimDigest === sponsorshipClaimDigest(binding, claim)
    && proof.citationDigest === sponsorshipCitationDigest(binding, citation)
}

/** Parses a server-built observation against current source and separately trusted Reviewer proof. */
export function parseSponsorshipObservation(value: unknown, expected: SponsorshipObservationExpectation): SponsorshipObservation | null {
  try {
    const root = record(value)
    const binding = root && parseBinding(root.binding)
    const expectedBinding = parseBinding(expected.binding)
    if (!root || !binding || !expectedBinding || root.schemaVersion !== SPONSORSHIP_OBSERVATION_SCHEMA
      || !sameJson(binding, expectedBinding)) return null
    if (root.status === "not_checked") {
      if (!exact(root, "binding,reason,schemaVersion,status") || root.reason !== "not_performed"
        || binding.sourceReceiptDigest !== null || binding.materialDigest !== null) return null
      return { schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "not_checked", reason: "not_performed", binding }
    }
    if (root.status === "unavailable") {
      if (!exact(root, "binding,reason,schemaVersion,status") || binding.materialDigest !== null
        || !["read_failed", "source_missing", "invalid_receipt", "duplicate_receipt", "source_drift", "wrong_job"].includes(String(root.reason))) return null
      return { schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "unavailable", reason: root.reason as Extract<SponsorshipObservation, { status: "unavailable" }>["reason"], binding }
    }
    if (root.status !== "inconclusive" && root.status !== "explicit") return null
    if (binding.sourceReceiptDigest === null || binding.materialDigest === null || !expected.sourceFields
      || !Object.hasOwn(expected.sourceFields, "description")) return null
    const description = expected.sourceFields.description
    if (description !== null && typeof description !== "string") return null
    const sourceContext = parseSourceContext(root.sourceContext, binding, description)
    const expectedSourceContext = parseSourceContext(expected.sourceContext, expectedBinding, description)
    if (!sourceContext || !expectedSourceContext || !sameJson(sourceContext, expectedSourceContext)) return null
    if (root.status === "inconclusive") {
      if (!exact(root, "binding,reason,schemaVersion,sourceContext,status") || root.reason !== "interpretation_unverified") return null
      return { schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "inconclusive", reason: "interpretation_unverified", binding, sourceContext }
    }
    if (!exact(root, "binding,citation,claim,reviewProof,schemaVersion,sourceContext,status")
      || binding.targetCountryCode === null) return null
    const claim = parseClaim(root.claim, binding)
    const citation = parseCitation(root.citation, binding, description)
    const reviewProof = parseReviewProof(root.reviewProof)
    const trustedReviewProof = parseReviewProof(expected.trustedReviewProof)
    if (!claim || !citation || !reviewProof || !trustedReviewProof || !sameJson(reviewProof, trustedReviewProof)
      || !proofMatches(reviewProof, binding, claim, citation)) return null
    const excerptEnd = sourceContext.descriptionExcerptStartByte + Buffer.byteLength(sourceContext.descriptionExcerpt, "utf8")
    if (citation.startByte < sourceContext.descriptionExcerptStartByte || citation.endByte > excerptEnd) return null
    return { schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "explicit", binding, claim, citation, sourceContext, reviewProof }
  } catch { return null }
}

import { Buffer } from "node:buffer"
import {
  SPONSORSHIP_OBSERVATION_SCHEMA, SPONSORSHIP_OBSERVATION_REVIEW_SCHEMA,
  parseSponsorshipObservation, sponsorshipCitationDigest, sponsorshipClaimDigest,
  type SponsorshipObservation, type SponsorshipObservationBinding, type SponsorshipObservationSourceContext,
} from "./sponsorship-observation-contract.js"
import { canonicalNativeVerificationJson, digestNativeVerificationValue, type NativeVerificationControl, type NativeVerificationPacket } from "./native-verification-contract.js"
import { parseNativeVerificationReport } from "./native-verification-report.js"
import { sponsorshipCountryName, sponsorshipQuoteMatchesTargetScope, type SponsorshipReviewPacket } from "./sponsorship-review-packet.js"

type Row = Record<string, unknown>
const MAX_PRIVATE_PROOF_BYTES = 32 * 1024
const MAX_ROOT_DESCRIPTION_EXCERPT_BYTES = 1024

function record(value: unknown): Row | undefined {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  try { const prototype = Object.getPrototypeOf(parsed); return prototype === Object.prototype || prototype === null ? parsed as Row : undefined } catch { return undefined }
}
function exact(value: unknown, keys: readonly string[]): Row | undefined {
  const parsed = record(value)
  if (!parsed) return undefined
  const own = Reflect.ownKeys(parsed)
  if (own.length !== keys.length || own.some(key => typeof key !== "string" || !keys.includes(key))) return undefined
  return keys.every(key => Object.hasOwn(parsed, key)) ? parsed : undefined
}
function privateDigest(value: unknown): string { return `sha256:${digestNativeVerificationValue(value)}` }

function utf8Prefix(value: string, maxBytes: number): string {
  let excerpt = "", bytes = 0
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8")
    if (bytes + size > maxBytes) break
    excerpt += character
    bytes += size
  }
  return excerpt
}

type CitationSegment = Readonly<{ startByte: number; endByte: number; quote: string }>
type SentenceSpan = CitationSegment

const QUALIFIER_OR_CONTRADICTION = /\b(?:if|unless|except|only|provided|subject\s+to|depending|contingent|conditional|may|might|could|would|typically|generally|case[- ]by[- ]case|eligible|where\s+applicable|based\s+on|when|however|although|but|whereas|otherwise|requires?|required|not|no|never|cannot|can(?:not|'t|’t)|unable|refus(?:e|al)|deny|denied|depends?)\b/iu
const EXPLICIT_SPONSORSHIP_STATUS = /\b(?:work\s+)?visa\s+sponsorship\s+(?:(?:is|are)\s+)?(?:available|unavailable|not\s+available)\b/giu
const REVIEW_ABBREVIATIONS = /\b(?:e\.g\.|i\.e\.|inc\.|ltd\.|co\.|corp\.|llc\.|plc\.|dr\.|mr\.|mrs\.|ms\.|prof\.|sr\.|jr\.|st\.|vs\.|etc\.|(?:[A-Z]\.){2,})/giu
const SOURCE_CONTEXT_RISK = /\b(?:if|unless|except|only|provided|subject\s+to|depending|contingent|conditional|may|might|could|would|typically|generally|case[- ]by[- ]case|eligible|where\s+applicable|based\s+on|when|however|although|but|whereas|otherwise|requires?|required|must|need(?:s)?|not|no|never|cannot|can(?:not|'t|’t)|unable|refus(?:e|al)|deny|denied|depends?|incorrect|inaccurate|false|wrong|untrue|misleading|contradict(?:s|ed|ion|ory)?|correction|clarification|supersed(?:e|ed)|disregard|ignore|not\s+correct|not\s+accurate|not\s+true|does\s+not\s+apply|doesn't\s+apply|not\s+applicable)\b/iu
const APPLICANT_RESTRICTION = /\b(?:to\s+(?:applicants?|candidates?|employees?)\s+who|already\s+(?:hold|have|possess)|(?:employment|work|residence|visa)\s+permits?|permit\s+holders?|right\s+to\s+work|work\s+authori[sz]ation|citizens?|residents?|nationals?|visa\s+holders?)\b/iu

function abbreviationPeriods(value: string): ReadonlySet<number> {
  const periods = new Set<number>()
  for (const match of value.matchAll(REVIEW_ABBREVIATIONS)) {
    const start = match.index ?? 0
    for (let offset = 0; offset < match[0].length; offset++) {
      if (match[0][offset] === ".") periods.add(start + offset)
    }
  }
  return periods
}

function sentenceSpans(value: string): readonly SentenceSpan[] {
  const spans: SentenceSpan[] = []
  const abbreviations = abbreviationPeriods(value)
  let start = 0
  const append = (end: number) => {
    let first = start
    while (first < end && /\s/u.test(value[first]!)) first++
    while (end > first && /\s/u.test(value[end - 1]!)) end--
    if (first < end) {
      const startByte = Buffer.byteLength(value.slice(0, first), "utf8")
      const quote = value.slice(first, end)
      spans.push({ startByte, endByte: startByte + Buffer.byteLength(quote, "utf8"), quote })
    }
  }
  for (let index = 0; index < value.length; index++) {
    const character = value[index]!
    if (character === "\r" || character === "\n") {
      append(index + 1)
      start = index + 1
      continue
    }
    if (!/[.!?…]/u.test(character)) continue
    if (character === "." && (abbreviations.has(index)
      || /[\p{L}\p{N}]/u.test(value[index - 1] ?? "") && /[\p{L}\p{N}]/u.test(value[index + 1] ?? ""))) continue
    let end = index + 1
    while (end < value.length && /[.!?…]/u.test(value[end]!)) end++
    append(end)
    start = end
    index = end - 1
  }
  append(value.length)
  return spans
}

function hasQualifierOrContradiction(value: string, polarity: "available" | "unavailable"): boolean {
  const normalized = value.normalize("NFKC")
  const checked = polarity === "unavailable"
    ? normalized.replace(/\b(?:work\s+)?visa\s+sponsorship\s+(?:(?:is|are)\s+)?not\s+available\b/giu, "visa sponsorship unavailable")
    : normalized
  return QUALIFIER_OR_CONTRADICTION.test(checked)
    || /\bfor\s+(?:applicants?|candidates?|employees?|citizens?|residents?|nationals?|non[- ]?EU|EU\s+citizens?)\b/iu.test(checked)
    || /\b(?:e\.g|i\.e)\./iu.test(checked)
    || /(?:\.{2,}|(?:\.\s*){2,}|…|[!?]{2,})/u.test(checked)
}

function normalizedStatement(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLocaleLowerCase("en")
}

function safeRolePhrase(role: string): boolean {
  return !/[.!?;:\r\n]/u.test(role)
    && !/\b(?:sponsor(?:s|ed|ing)?|sponsorships?|available|unavailable|if|unless|only|provided|eligible|permit|authori[sz]ation|right\s+to\s+work)\b/iu.test(role)
}

function exactSourceSegment(description: string, segment: CitationSegment): boolean {
  const bytes = Buffer.from(description, "utf8")
  return Number.isSafeInteger(segment.startByte) && Number.isSafeInteger(segment.endByte)
    && segment.startByte >= 0 && segment.endByte > segment.startByte && segment.endByte <= bytes.length
    && bytes.subarray(segment.startByte, segment.endByte).toString("utf8") === segment.quote
}

function sponsorshipStatementTemplates(role: string, countryCode: string, polarity: "available" | "unavailable"): string[] {
  const countryName = sponsorshipCountryName(countryCode)
  if (!countryName || !safeRolePhrase(role)) return []
  const countries = countryCode === "GE"
    ? ["Georgia (country)", "Georgia (the country)", "Georgia, the country", "the country of Georgia", "Republic of Georgia"]
    : [countryName]
  const verdicts = polarity === "available" ? ["available"] : ["not available", "unavailable"]
  return countries.flatMap(country => verdicts.map(verdict =>
    `For this ${role} role in ${country}, work visa sponsorship is ${verdict}.`))
}

/** Exact sentence syntax carries the claim; known context risks and the full Reviewer proof still gate it. */
function verifiedSponsorshipClaimSpan(input: Readonly<{
  description: string; segment: CitationSegment; role: string; countryCode: string; polarity: "available" | "unavailable"
}>): SentenceSpan | undefined {
  const { description, segment, role, countryCode, polarity } = input
  if (!exactSourceSegment(description, segment)) return undefined

  const templates = sponsorshipStatementTemplates(role, countryCode, polarity)
  if (templates.length === 0) return undefined
  const normalizedTemplates = templates.map(normalizedStatement)
  const claimSentences = sentenceSpans(description).filter(sentence => normalizedTemplates.includes(normalizedStatement(sentence.quote)))
  if (claimSentences.length !== 1) return undefined
  const claim = claimSentences[0]!
  if (claim.quote.match(/[.!?…]+$/u)?.[0] !== "." || segment.startByte > claim.startByte || segment.endByte < claim.endByte
    || !sponsorshipQuoteMatchesTargetScope(claim.quote, role, countryCode)) return undefined

  const claimStart = description.indexOf(claim.quote)
  if (claimStart < 0 || description.lastIndexOf(claim.quote) !== claimStart) return undefined
  const outsideClaim = description.slice(0, claimStart) + description.slice(claimStart + claim.quote.length)
  if ([...outsideClaim.matchAll(EXPLICIT_SPONSORSHIP_STATUS)].length > 0
    || hasQualifierOrContradiction(outsideClaim, polarity)
    || SOURCE_CONTEXT_RISK.test(outsideClaim) || APPLICANT_RESTRICTION.test(outsideClaim)
    || /\b(?:e\.g|i\.e)\./iu.test(outsideClaim)) return undefined
  return claim
}

/** Maps only exact Reviewer verdict/citation identities; all uncertainty stays inconclusive. */
export function readSponsorshipReviewObservation(input: Readonly<{
  taskId: string; status: string; attemptCount: number; failureReason: string | null; interruptRequestedAt: unknown
  result: unknown; qualityGateResult: unknown; qualityGateResultOversize?: boolean
  control: NativeVerificationControl; packet: NativeVerificationPacket; source: SponsorshipReviewPacket
}>): SponsorshipObservation | null {
  const { control, packet, source } = input
  if (control.target.kind !== "sponsorship_source" || control.controlTaskId !== input.taskId
    || control.target.rootAttemptCount !== source.target.rootAttemptCount || input.status !== "completed"
    || input.failureReason !== null || input.interruptRequestedAt !== null || input.qualityGateResultOversize === true
    || !Number.isSafeInteger(input.attemptCount) || input.attemptCount < 1
    || canonicalNativeVerificationJson(control.target) !== canonicalNativeVerificationJson(source.target)
    || canonicalNativeVerificationJson(packet) === "" || input.result === null) return null
  const result = exact(input.result, ["status", "stepCount", "toolCallCount"])
  if (!result || result.status !== "completed" || !Number.isSafeInteger(result.stepCount) || Number(result.stepCount) < 0
    || result.toolCallCount !== 0) return null
  let proofBytes: number
  try { proofBytes = Buffer.byteLength(canonicalNativeVerificationJson(input.qualityGateResult), "utf8") } catch { return null }
  if (proofBytes > MAX_PRIVATE_PROOF_BYTES) return null
  const report = parseNativeVerificationReport(input.qualityGateResult, control, packet, input.attemptCount)
  if (!report || report.target.kind !== "sponsorship_source") return null

  const available = report.criteria.find(item => item.criterionId === "criterion-1")
  const unavailable = report.criteria.find(item => item.criterionId === "criterion-2")
  if (!available || !unavailable) return null
  const allReferences = report.criteria.flatMap(item => item.evidenceReferenceIds)
  let claim: Extract<SponsorshipObservation, { status: "explicit" }> ["claim"] | undefined
  let selectedReference: string | undefined
  if (available.disposition === "passed" && available.reasonCode === "meets_criterion"
    && unavailable.disposition === "failed" && unavailable.reasonCode === "does_not_meet_criterion"
    && available.evidenceReferenceIds.length === 1 && unavailable.evidenceReferenceIds.length === 0
    && allReferences.length === 1) {
    claim = { kind: "work_visa_sponsorship", polarity: "available", scope: "same_role", countryCode: source.binding.targetCountryCode! }
    selectedReference = available.evidenceReferenceIds[0]
  } else if (unavailable.disposition === "passed" && unavailable.reasonCode === "meets_criterion"
    && available.disposition === "failed" && available.reasonCode === "does_not_meet_criterion"
    && unavailable.evidenceReferenceIds.length === 1 && available.evidenceReferenceIds.length === 0
    && allReferences.length === 1) {
    claim = { kind: "work_visa_sponsorship", polarity: "unavailable", scope: "same_role", countryCode: source.binding.targetCountryCode! }
    selectedReference = unavailable.evidenceReferenceIds[0]
  }
  const segment = selectedReference ? source.citationByReference.get(selectedReference) : undefined
  const evidence = selectedReference ? packet.evidence.find(item => item.referenceId === selectedReference) : undefined
  const sourceContextBase = {
    source: source.sourceContext.source, sourceUrl: source.sourceContext.sourceUrl, company: source.sourceContext.company,
    role: source.sourceContext.role, location: source.sourceContext.location,
  }
  const binding: SponsorshipObservationBinding = source.binding
  const verifiedClaim = claim && segment && evidence?.kind === "saved_job_listing_description_segment"
    ? verifiedSponsorshipClaimSpan({ description: source.sourceContext.description, segment,
      role: source.sourceContext.role, countryCode: claim.countryCode, polarity: claim.polarity })
    : undefined
  if (!claim || !segment || !evidence || evidence.kind !== "saved_job_listing_description_segment"
    || !verifiedClaim) {
    const untrustedSegment = segment && evidence?.kind === "saved_job_listing_description_segment"
      && exactSourceSegment(source.sourceContext.description, segment) ? segment : undefined
    const sourceContext: SponsorshipObservationSourceContext = { ...sourceContextBase,
      descriptionExcerpt: untrustedSegment?.quote ?? utf8Prefix(source.sourceContext.description, MAX_ROOT_DESCRIPTION_EXCERPT_BYTES),
      descriptionExcerptStartByte: untrustedSegment?.startByte ?? 0 }
    const raw = { schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "inconclusive", reason: "interpretation_unverified",
      binding, sourceContext }
    return parseSponsorshipObservation(raw, { binding, sourceContext, sourceFields: { description: source.sourceContext.description } })
  }
  const citation = { field: "description" as const, startByte: segment.startByte, endByte: segment.endByte, quote: segment.quote }
  const sourceContext: SponsorshipObservationSourceContext = { ...sourceContextBase,
    descriptionExcerpt: segment.quote, descriptionExcerptStartByte: segment.startByte }
  const trustedReviewProof = {
    schemaVersion: SPONSORSHIP_OBSERVATION_REVIEW_SCHEMA, disposition: "passed" as const,
    reviewerTaskAttemptDigest: privateDigest({ taskId: input.taskId, attemptCount: input.attemptCount,
      controlOperationId: control.controlOperationId, rootAttemptCount: control.target.rootAttemptCount,
      sourceBindingDigest: control.target.sourceBindingDigest }),
    reviewerResultDigest: privateDigest(report), bindingDigest: binding.bindingDigest,
    sourceReceiptDigest: binding.sourceReceiptDigest!, materialDigest: binding.materialDigest!, roleDigest: binding.roleDigest,
    countryCode: binding.targetCountryCode!, claimDigest: sponsorshipClaimDigest(binding, claim),
    citationDigest: sponsorshipCitationDigest(binding, citation),
  }
  const raw = { schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "explicit", binding, claim, citation, sourceContext,
    reviewProof: trustedReviewProof }
  return parseSponsorshipObservation(raw, { binding, sourceContext, sourceFields: { description: source.sourceContext.description }, trustedReviewProof })
}

import { Buffer } from "node:buffer"
import {
  SPONSORSHIP_OBSERVATION_SCHEMA, SPONSORSHIP_OBSERVATION_REVIEW_SCHEMA,
  parseSponsorshipObservation, sponsorshipCitationDigest, sponsorshipClaimDigest,
  type SponsorshipObservation, type SponsorshipObservationBinding, type SponsorshipObservationSourceContext,
} from "./sponsorship-observation-contract.js"
import { canonicalNativeVerificationJson, digestNativeVerificationValue, type NativeVerificationControl, type NativeVerificationPacket } from "./native-verification-contract.js"
import { parseNativeVerificationReport } from "./native-verification-report.js"
import { sponsorshipQuoteMatchesTargetScope, type SponsorshipReviewPacket } from "./sponsorship-review-packet.js"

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

const SPONSOR_OR_SPONSORSHIP_MENTION = /\bsponsor(?:s|ed|ing)?\b|\bsponsorships?\b/giu
const HAS_SPONSORSHIP_MENTION = /\bsponsorships?\b/iu
const AVAILABLE_SPONSORSHIP = /\b(?:work\s+)?visa\s+sponsorship\s+(?:(?:is|are)\s+)?available\b/giu
const UNAVAILABLE_SPONSORSHIP = /\b(?:work\s+)?visa\s+sponsorship\s+(?:(?:is|are)\s+)?(?:not\s+available|unavailable)\b/giu
const QUALIFIER_OR_CONTRADICTION = /\b(?:if|unless|except|only|provided|subject\s+to|depending|contingent|conditional|may|might|could|would|typically|generally|case[- ]by[- ]case|eligible|where\s+applicable|based\s+on|when|however|although|but|whereas|otherwise|requires?|required|not|no|never|cannot|can(?:not|'t|’t)|unable|refus(?:e|al)|deny|denied|depends?)\b/iu
const REVIEW_ABBREVIATIONS = /\b(?:e\.g\.|i\.e\.|inc\.|ltd\.|co\.|corp\.|llc\.|plc\.|dr\.|mr\.|mrs\.|ms\.|prof\.|sr\.|jr\.|st\.|vs\.|etc\.|(?:[A-Z]\.){2,})/giu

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

/** Requires a complete citation and scans the whole listing so chunk or punctuation boundaries cannot hide caveats. */
function citationSupportsSponsorshipClaim(input: Readonly<{
  description: string; segment: CitationSegment; role: string; countryCode: string; polarity: "available" | "unavailable"
}>): boolean {
  const { description, segment, role, countryCode, polarity } = input
  const sourceBytes = Buffer.from(description, "utf8")
  if (segment.startByte < 0 || segment.endByte > sourceBytes.byteLength || segment.endByte <= segment.startByte
    || sourceBytes.subarray(segment.startByte, segment.endByte).toString("utf8") !== segment.quote
    || [...description.matchAll(SPONSOR_OR_SPONSORSHIP_MENTION)].length !== 1) return false

  const sentences = sentenceSpans(description)
  const claimIndex = sentences.findIndex(sentence => HAS_SPONSORSHIP_MENTION.test(sentence.quote))
  if (claimIndex < 0 || sentences.filter(sentence => HAS_SPONSORSHIP_MENTION.test(sentence.quote)).length !== 1) return false
  const claim = sentences[claimIndex]!
  if (claim.quote.match(/[.!?…]+$/u)?.[0] !== "." || segment.startByte > claim.startByte || segment.endByte < claim.endByte
    || !sponsorshipQuoteMatchesTargetScope(claim.quote, role, countryCode)) return false

  const availableCount = [...claim.quote.matchAll(AVAILABLE_SPONSORSHIP)].length
  const unavailableCount = [...claim.quote.matchAll(UNAVAILABLE_SPONSORSHIP)].length
  if (availableCount + unavailableCount !== 1
    || (polarity === "available" ? availableCount !== 1 : unavailableCount !== 1)) return false

  return !hasQualifierOrContradiction(description, polarity)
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
  if (!claim || !segment || !evidence || evidence.kind !== "saved_job_listing_description_segment"
    || !citationSupportsSponsorshipClaim({ description: source.sourceContext.description, segment,
      role: source.sourceContext.role, countryCode: claim.countryCode, polarity: claim.polarity })) {
    const sourceContext: SponsorshipObservationSourceContext = { ...sourceContextBase,
      descriptionExcerpt: utf8Prefix(source.sourceContext.description, MAX_ROOT_DESCRIPTION_EXCERPT_BYTES), descriptionExcerptStartByte: 0 }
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

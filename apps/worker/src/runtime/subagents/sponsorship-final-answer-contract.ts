import { isIso3166Alpha2CountryCode } from "@jobcopilot/shared"
import { isSafeAnswerEvidenceDisplayText } from "../turns/final-answer-evidence-projection.js"

export const SPONSORSHIP_FINAL_ANSWER_SCHEMA = "agent-harness.v2.sponsorship-final-answer.v1" as const
/** Trusted code brands the only terminal guard allowed to complete a country-scoped sponsorship Turn. */
export const SPONSORSHIP_FINAL_ANSWER_TERMINAL_GUARD: unique symbol = Symbol("sponsorship_final_answer_terminal_guard")
const HASH = /^sha256:[a-f0-9]{64}$/
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MAX_LABEL_LENGTH = 120
const SAFE_LABEL = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M}\s&,'’()+/#.-]{0,119}$/u
const SPONSORSHIP_TERMS = /\b(?:sponsorship|work visa|work permit)\b/iu
const CLAIM_VERBS = /\b(?:available|unavailable|supported|offered|provided|guaranteed|considered|possible|eligible)\b/iu
const EMPLOYER_PROMISE = /\b(?:we|our company|this employer)\b.{0,24}\b(?:sponsor|sponsorship|provide|offer)\b/iu

export type SponsorshipFinalAnswerOutcome = Readonly<{
  jobId: string
  company: string | null
  role: string | null
  status: "explicit" | "inconclusive"
  polarity?: "available" | "unavailable"
  reviewerTaskId: string
  reviewerAttempt: number
  reviewBindingDigest: string
}>

export type SponsorshipFinalAnswerBinding = Readonly<{
  schemaVersion: typeof SPONSORSHIP_FINAL_ANSWER_SCHEMA
  rootTaskId: string
  rootAttemptCount: number
  candidateStepId: string
  targetCountryCode: string
  outcomes: readonly SponsorshipFinalAnswerOutcome[]
}>

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return undefined
    if (Object.getOwnPropertySymbols(value).length) return undefined
    return value as Record<string, unknown>
  } catch { return undefined }
}

function exact(row: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(row)
  return own.length === keys.length && own.every(key => typeof key === "string" && keys.includes(key))
    && keys.every(key => Object.hasOwn(row, key))
}

function identifier(value: unknown): value is string { return typeof value === "string" && IDENTIFIER.test(value) }
function displayLabel(value: unknown, protectedIds: readonly string[]): string | null {
  if (typeof value !== "string") return null
  const normalized = value.trim().replace(/\s+/gu, " ")
  if (!normalized || normalized.length > MAX_LABEL_LENGTH || !SAFE_LABEL.test(normalized)
    || isPolicyClaimLabel(normalized) || !isSafeAnswerEvidenceDisplayText(normalized, MAX_LABEL_LENGTH, protectedIds)) return null
  return normalized
}

function isPolicyClaimLabel(value: string): boolean {
  return SPONSORSHIP_TERMS.test(value) && CLAIM_VERBS.test(value) || EMPLOYER_PROMISE.test(value)
}

export function parseSponsorshipFinalAnswerBinding(value: unknown): SponsorshipFinalAnswerBinding | null {
  const row = record(value)
  if (!row || !exact(row, ["candidateStepId", "outcomes", "rootAttemptCount", "rootTaskId", "schemaVersion", "targetCountryCode"])
    || row.schemaVersion !== SPONSORSHIP_FINAL_ANSWER_SCHEMA
    || !Number.isSafeInteger(row.rootAttemptCount) || Number(row.rootAttemptCount) < 1
    || typeof row.targetCountryCode !== "string" || !isIso3166Alpha2CountryCode(row.targetCountryCode)
    || !Array.isArray(row.outcomes) || row.outcomes.length > 8 || Reflect.ownKeys(row.outcomes).length !== row.outcomes.length + 1) return null
  if (!identifier(row.rootTaskId) || !identifier(row.candidateStepId)) return null
  const rootTaskId = row.rootTaskId, candidateStepId = row.candidateStepId
  const seenJobs = new Set<string>(), seenReviewers = new Set<string>(), outcomes: SponsorshipFinalAnswerOutcome[] = []
  for (let index = 0; index < row.outcomes.length; index += 1) {
    if (!Object.hasOwn(row.outcomes, index)) return null
    const entry = record(row.outcomes[index])
    if (!entry) return null
    const explicit = entry.status === "explicit"
    if (!(explicit
      ? exact(entry, ["company", "jobId", "polarity", "reviewBindingDigest", "reviewerAttempt", "reviewerTaskId", "role", "status"])
      : exact(entry, ["company", "jobId", "reviewBindingDigest", "reviewerAttempt", "reviewerTaskId", "role", "status"]))
      || !identifier(entry.jobId) || seenJobs.has(entry.jobId) || !identifier(entry.reviewerTaskId) || seenReviewers.has(entry.reviewerTaskId)
      || !Number.isSafeInteger(entry.reviewerAttempt) || Number(entry.reviewerAttempt) < 1
      || typeof entry.reviewBindingDigest !== "string" || !HASH.test(entry.reviewBindingDigest)) return null
    const jobId = entry.jobId, reviewerTaskId = entry.reviewerTaskId
    const protectedIds = [rootTaskId, candidateStepId, jobId, reviewerTaskId]
    const company = displayLabel(entry.company, protectedIds), role = displayLabel(entry.role, protectedIds)
    if (explicit) {
      if (entry.polarity !== "available" && entry.polarity !== "unavailable") return null
      outcomes.push({ jobId, company, role, status: "explicit", polarity: entry.polarity,
        reviewerTaskId, reviewerAttempt: Number(entry.reviewerAttempt), reviewBindingDigest: entry.reviewBindingDigest })
    } else if (entry.status === "inconclusive") {
      outcomes.push({ jobId, company, role, status: "inconclusive", reviewerTaskId,
        reviewerAttempt: Number(entry.reviewerAttempt), reviewBindingDigest: entry.reviewBindingDigest })
    } else return null
    seenJobs.add(jobId); seenReviewers.add(reviewerTaskId)
  }
  return { schemaVersion: SPONSORSHIP_FINAL_ANSWER_SCHEMA, rootTaskId,
    rootAttemptCount: Number(row.rootAttemptCount), candidateStepId,
    targetCountryCode: row.targetCountryCode, outcomes }
}

export function sameSponsorshipFinalAnswerBinding(left: unknown, right: unknown): boolean {
  const a = parseSponsorshipFinalAnswerBinding(left), b = parseSponsorshipFinalAnswerBinding(right)
  return !!a && !!b && JSON.stringify(a) === JSON.stringify(b)
}

/** Renders only server-validated listing interpretations; no quote, URL, Job ID, or proof leaves the private binding. */
export function renderSponsorshipFinalAnswer(value: unknown, countryName: (code: string) => string | null): readonly string[] | null {
  const binding = parseSponsorshipFinalAnswerBinding(value)
  if (!binding) return null
  const country = countryName(binding.targetCountryCode)
  if (!country) return null
  if (binding.outcomes.length === 0) return [
    `Selected sponsorship country: ${country}. No current completed listing review was available, so availability is unknown. An absent review is not evidence that sponsorship is unavailable.`,
  ]
  return binding.outcomes.map(outcome => outcome.status === "explicit"
    ? `Saved listing assessment for ${listingLabel(outcome)}. Selected sponsorship country: ${country}. The listing explicitly states that work visa sponsorship is ${outcome.polarity}. This describes listing text at review time, not employer policy or a guarantee.`
    : `Saved listing assessment for ${listingLabel(outcome)}. Selected sponsorship country: ${country}. No explicit same-role sponsorship statement was verified. This is inconclusive, not evidence that sponsorship is unavailable. This describes listing text at review time, not employer policy or a guarantee.`)
}

function listingLabel(outcome: SponsorshipFinalAnswerOutcome): string {
  if (outcome.role && outcome.company) return `"${outcome.role}" at "${outcome.company}"`
  if (outcome.company) return `"${outcome.company}"`
  if (outcome.role) return `"${outcome.role}"`
  return "a saved listing"
}

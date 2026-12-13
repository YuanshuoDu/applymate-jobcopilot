import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, REVIEWED_APPLICATION_REVIEW_INTENT,
  TurnIntentSchema, validate, type InputContentPart, type TurnIntent,
} from '@jobcopilot/agent-protocol'
import { parseObjectiveSponsorshipTargetCountry, type ObjectiveSponsorshipTargetCountry } from '@jobcopilot/shared'

import { retryInputInvalid } from './errors'
import {
  OBJECTIVE_LOCATION_REQUIREMENTS_SCHEMA_VERSION,
  objectiveLocationVerificationEnabled,
  parseObjectiveVerificationRequirements,
  type ObjectiveVerificationRequirements,
} from './types'
import { parseRetryLineageReceipt } from './retry-lineage'

const RETRYABLE_STATUSES = new Set(['failed', 'interrupted', 'cancelled'])
const MAX_RETRY_PARTS = 32
const MAX_RETRY_ATTACHMENT_REFS = 8
const MAX_RETRY_TEXT_BYTES = 20_000
const MAX_RETRY_CONTENT_BYTES = 256 * 1024

export function isRetryableTurnStatus(status: string): boolean {
  return RETRYABLE_STATUSES.has(status)
}

export function parsePersistedRetryContent(turnId: string, value: unknown): {
  goal: string
  content: InputContentPart[]
  selectedJobPreparation?: { jobId: string }
  intent?: TurnIntent
  verificationRequirements?: ObjectiveVerificationRequirements | null
  sponsorshipTargetCountry?: ObjectiveSponsorshipTargetCountry
} {
  if (!isRecord(value) || !exactKeys(value, ['goal', 'content', 'clientMessageId', 'selectedJobPreparation', 'intent', 'verificationRequirements', 'sponsorshipTargetCountry', 'retryLineage']) ||
    !boundedGoal(value.goal) || (value.clientMessageId !== undefined && !boundedString(value.clientMessageId, 256)) ||
    !Array.isArray(value.content) || value.content.length < 1 || value.content.length > MAX_RETRY_PARTS) throw retryInputInvalid(turnId)
  if (Object.hasOwn(value, 'retryLineage') && !parseRetryLineageReceipt(value.retryLineage)) throw retryInputInvalid(turnId)
  const goal = value.goal
  const content: InputContentPart[] = []
  let attachmentCount = 0
  for (const part of value.content) {
    if (!isRecord(part) || typeof part.type !== 'string') throw retryInputInvalid(turnId)
    if (part.type === 'text') {
      if (Object.keys(part).length !== 2 || !boundedString(part.text, MAX_RETRY_TEXT_BYTES)) throw retryInputInvalid(turnId)
      content.push({ type: 'text', text: part.text })
    } else if (part.type === 'attachment_ref') {
      if (!exactKeys(part, ['type', 'attachmentId', 'mediaType', 'filename']) || !boundedString(part.attachmentId, 256) || !boundedString(part.mediaType, 256) || (part.filename !== undefined && !boundedString(part.filename, 256))) throw retryInputInvalid(turnId)
      attachmentCount += 1
      if (attachmentCount > MAX_RETRY_ATTACHMENT_REFS) throw retryInputInvalid(turnId)
      content.push({ type: 'attachment_ref', attachmentId: part.attachmentId, mediaType: part.mediaType, ...(part.filename === undefined ? {} : { filename: part.filename }) })
    } else throw retryInputInvalid(turnId)
  }
  if (new TextEncoder().encode(JSON.stringify(content)).byteLength > MAX_RETRY_CONTENT_BYTES) throw retryInputInvalid(turnId)
  const selectedJobPreparation = value.selectedJobPreparation === undefined
    ? undefined
    : parseSelectedJobPreparation(value.selectedJobPreparation)
  if (value.selectedJobPreparation !== undefined && !selectedJobPreparation) throw retryInputInvalid(turnId)
  const hasIntent = Object.hasOwn(value, 'intent')
  const intent = hasIntent && validate(TurnIntentSchema, value.intent) ? value.intent as TurnIntent : undefined
  if (hasIntent && (!intent || intent.kind === REVIEWED_APPLICATION_REVIEW_INTENT.kind)) throw retryInputInvalid(turnId)
  const sponsorshipCountryPresent = Object.hasOwn(value, 'sponsorshipTargetCountry')
  const sponsorshipTargetCountry = sponsorshipCountryPresent
    ? parseObjectiveSponsorshipTargetCountry(value.sponsorshipTargetCountry) : undefined
  if (sponsorshipCountryPresent && (!sponsorshipTargetCountry || !intent ||
      intent.kind !== OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind || intent.version !== OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version)) {
    throw retryInputInvalid(turnId)
  }
  let verificationRequirements: ObjectiveVerificationRequirements | null | undefined
  if (Object.hasOwn(value, 'verificationRequirements')) {
    if (value.verificationRequirements === null) verificationRequirements = null
    else {
      verificationRequirements = parseObjectiveVerificationRequirements(value.verificationRequirements) ?? undefined
      if (!verificationRequirements) throw retryInputInvalid(turnId)
      if (verificationRequirements.schemaVersion === OBJECTIVE_LOCATION_REQUIREMENTS_SCHEMA_VERSION &&
        !objectiveLocationVerificationEnabled()) throw retryInputInvalid(turnId)
    }
  }
  return {
    goal,
    content,
    ...(selectedJobPreparation ? { selectedJobPreparation } : {}),
    ...(intent ? { intent } : {}),
    ...(Object.hasOwn(value, 'verificationRequirements') ? { verificationRequirements } : {}),
    ...(sponsorshipTargetCountry ? { sponsorshipTargetCountry } : {}),
  }
}

export function persistedRetryHasExactSponsorshipCountry(turnId: string, value: unknown, country: unknown): boolean {
  const requested = parseObjectiveSponsorshipTargetCountry(country)
  if (!requested) return false
  try {
    const persisted = parsePersistedRetryContent(turnId, value).sponsorshipTargetCountry
    return persisted?.schemaVersion === requested.schemaVersion && persisted.countryCode === requested.countryCode
  } catch {
    return false
  }
}

function parseSelectedJobPreparation(value: unknown): { jobId: string } | null {
  if (!isRecord(value) || !exactKeys(value, ['jobId']) || !boundedString(value.jobId, 256)) return null
  return { jobId: value.jobId }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

function boundedString(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && new TextEncoder().encode(value).byteLength <= maxBytes && !/[\u0000-\u001f\u007f]/.test(value)
}

function boundedGoal(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && new TextEncoder().encode(value).byteLength <= MAX_RETRY_CONTENT_BYTES && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value)
}

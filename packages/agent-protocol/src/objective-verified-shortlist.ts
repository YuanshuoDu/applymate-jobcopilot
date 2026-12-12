import { SELECTED_JOB_BATCH_SLOT_IDS } from './selected-job-batch-templates.js'
import { parseVerifiedShortlistJobIds, parseVerifiedShortlistSourceIdentity, type VerifiedShortlistSourceIdentity } from './verified-shortlist-selection.js'

export const OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA = 'agent-harness.v2.objective-verified-shortlist.v1' as const

export const OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE = 'agent.plan.objective_verified_shortlist' as const

export type ObjectiveVerifiedShortlistAuthority = Readonly<{
  userId: string
  source: VerifiedShortlistSourceIdentity
  graphDigest: string
  terminalEventId: string
  finalItemId: string
  finalEvidenceDigest: string
}>

type AnalystProofBinding = Readonly<{
  nodeKey: string
  taskId: string
  attemptCount: number
  /** Digest of the verified Analyst binding, including its exact Scout dependency bindings. */
  proofDigest: string
}>

type ObjectiveVerifiedShortlistCandidate = Readonly<{
  jobId: string
  score: number
  materialDigest: string
  analyst: AnalystProofBinding
}>

export type ObjectiveVerifiedShortlistReceipt = Readonly<{
  schemaVersion: typeof OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA
  authority: ObjectiveVerifiedShortlistAuthority
  candidates: readonly ObjectiveVerifiedShortlistCandidate[]
}>

const RECEIPT_KEYS = ['schemaVersion', 'authority', 'candidates'] as const
const AUTHORITY_KEYS = ['userId', 'source', 'graphDigest', 'terminalEventId', 'finalItemId', 'finalEvidenceDigest'] as const
const CANDIDATE_KEYS = ['jobId', 'score', 'materialDigest', 'analyst'] as const
const ANALYST_KEYS = ['nodeKey', 'taskId', 'attemptCount', 'proofDigest'] as const
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const GRAPH_ITEM_ID = /^task-graph-[a-f0-9]{64}$/
const SHA256 = /^[a-f0-9]{64}$/
const MATERIAL_DIGEST = /^sha256:[a-f0-9]{64}$/

/** Binds a closed receipt to separately loaded terminal evidence. Callers must verify that evidence and the candidate proof. */
export function parseObjectiveVerifiedShortlistReceipt(
  value: unknown, expected: ObjectiveVerifiedShortlistAuthority,
): ObjectiveVerifiedShortlistReceipt | null {
  const receipt = dataRecord(value, RECEIPT_KEYS)
  if (receipt?.schemaVersion !== OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA) return null
  const authority = parseAuthority(receipt.authority)
  const expectedAuthority = parseAuthority(expected)
  if (!authority || !expectedAuthority || !sameAuthority(authority, expectedAuthority)) return null

  const values = denseCandidateValues(receipt.candidates)
  if (!values) return null
  const candidates: ObjectiveVerifiedShortlistCandidate[] = []
  for (const candidateValue of values) {
    const candidate = parseCandidate(candidateValue)
    if (!candidate || candidate.analyst.taskId === authority.source.rootTaskId) return null
    const previous = candidates[candidates.length - 1]
    if (previous && (previous.score < candidate.score
      || (previous.score === candidate.score && previous.jobId > candidate.jobId))) return null
    if (candidates.some(({ analyst }) => (analyst.nodeKey === candidate.analyst.nodeKey || analyst.taskId === candidate.analyst.taskId)
      && ANALYST_KEYS.some(key => analyst[key] !== candidate.analyst[key]))) return null
    candidates.push(candidate)
  }
  if (!parseVerifiedShortlistJobIds(candidates.map(candidate => candidate.jobId))) return null
  return Object.freeze({ schemaVersion: OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA, authority, candidates: Object.freeze(candidates) })
}

function parseAuthority(value: unknown): ObjectiveVerifiedShortlistAuthority | null {
  const row = dataRecord(value, AUTHORITY_KEYS)
  if (!row || !safeId(row.userId, 128) || !safeId(row.terminalEventId, 256) || !safeId(row.finalItemId, 256)
    || !safeDigest(row.graphDigest, SHA256, 64) || !safeDigest(row.finalEvidenceDigest, SHA256, 64)) return null
  const source = parseVerifiedShortlistSourceIdentity(row.source)
  if (!source || !GRAPH_ITEM_ID.test(source.graphItemId)) return null
  return Object.freeze({
    userId: row.userId, source, graphDigest: row.graphDigest, terminalEventId: row.terminalEventId,
    finalItemId: row.finalItemId, finalEvidenceDigest: row.finalEvidenceDigest,
  })
}

function sameAuthority(left: ObjectiveVerifiedShortlistAuthority, right: ObjectiveVerifiedShortlistAuthority): boolean {
  const a = left.source, b = right.source
  return left.userId === right.userId && left.graphDigest === right.graphDigest
    && left.terminalEventId === right.terminalEventId && left.finalItemId === right.finalItemId
    && left.finalEvidenceDigest === right.finalEvidenceDigest
    && a.sessionId === b.sessionId && a.sourceTurnId === b.sourceTurnId && a.rootTaskId === b.rootTaskId
    && a.graphItemId === b.graphItemId && a.graphRevision === b.graphRevision
}

function parseCandidate(value: unknown): ObjectiveVerifiedShortlistCandidate | null {
  const row = dataRecord(value, CANDIDATE_KEYS)
  if (!row || typeof row.jobId !== 'string' || typeof row.score !== 'number' || !Number.isFinite(row.score)
    || row.score < 0 || row.score > 10 || !safeDigest(row.materialDigest, MATERIAL_DIGEST, 71)) return null
  const analyst = dataRecord(row.analyst, ANALYST_KEYS)
  if (!analyst || !safeId(analyst.nodeKey, 128) || !safeId(analyst.taskId, 128)
    || typeof analyst.attemptCount !== 'number' || !Number.isSafeInteger(analyst.attemptCount) || analyst.attemptCount < 1
    || !safeDigest(analyst.proofDigest, SHA256, 64)) return null
  return Object.freeze({
    jobId: row.jobId, score: row.score, materialDigest: row.materialDigest,
    analyst: Object.freeze({ nodeKey: analyst.nodeKey, taskId: analyst.taskId, attemptCount: analyst.attemptCount, proofDigest: analyst.proofDigest }),
  })
}

function safeId(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length <= maximum && value.trim() === value && ID.test(value)
}

function safeDigest(value: unknown, pattern: RegExp, length: number): value is string {
  return typeof value === 'string' && value.length === length && pattern.test(value)
}

function dataRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== keys.length) return null
    const fields: Record<string, unknown> = {}
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!field?.enumerable || !('value' in field)) return null
      fields[key] = field.value
    }
    return fields
  } catch { return null }
}

function denseCandidateValues(value: unknown): unknown[] | null {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const length = Object.getOwnPropertyDescriptor(value, 'length')?.value
    if (typeof length !== 'number' || length > SELECTED_JOB_BATCH_SLOT_IDS.length
      || Reflect.ownKeys(descriptors).length !== length + 1) return null
    const result: unknown[] = []
    for (let index = 0; index < length; index += 1) {
      const field = descriptors[String(index)]
      if (!field?.enumerable || !('value' in field)) return null
      result.push(field.value)
    }
    return result
  } catch { return null }
}

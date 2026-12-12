import { redactSensitiveText } from '@jobcopilot/shared/agent-redaction'

export type ObjectiveShortlistJobLabel = Readonly<{
  jobId: string
  role: string
  company?: string
  location?: string
}>

const LABEL_KEYS = ['jobId', 'role', 'company', 'location']
const MAX_LABEL_LENGTH = 160
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069<>]|\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|data:|javascript:)/iu

/** Returns labels only for the complete, exact set of already-validated candidate IDs. */
export function parseObjectiveShortlistJobLabels(value: unknown, jobIds: readonly string[]): readonly ObjectiveShortlistJobLabel[] | null {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < 2 || value.length > 3
      || value.length !== jobIds.length || Reflect.ownKeys(value).length !== value.length + 1) return null
    const expected = new Set(jobIds)
    const labels = new Map<string, ObjectiveShortlistJobLabel>()
    for (let index = 0; index < value.length; index += 1) {
      const field = Object.getOwnPropertyDescriptor(value, String(index))
      const label = field?.enumerable && Object.hasOwn(field, 'value') ? parseLabel(field.value) : null
      if (!label || !expected.delete(label.jobId)) return null
      labels.set(label.jobId, label)
    }
    return jobIds.map(jobId => labels.get(jobId)!)
  } catch {
    return null
  }
}

function parseLabel(value: unknown): ObjectiveShortlistJobLabel | null {
  if (!value || typeof value !== 'object') return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const fields = Object.getOwnPropertyDescriptors(value)
  if (Reflect.ownKeys(fields).some(key => typeof key !== 'string' || !LABEL_KEYS.includes(key)
    || !fields[key]?.enumerable || !Object.hasOwn(fields[key]!, 'value'))) return null
  const jobId: unknown = fields.jobId?.value
  const role: unknown = fields.role?.value
  const company: unknown = fields.company?.value
  const location: unknown = fields.location?.value
  if (typeof jobId !== 'string' || !safeLabel(role)
    || (fields.company && !safeLabel(company)) || (fields.location && !safeLabel(location))) return null
  return { jobId, role, ...(typeof company === 'string' ? { company } : {}), ...(typeof location === 'string' ? { location } : {}) }
}

function safeLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_LABEL_LENGTH && value.trim() === value
    && !UNSAFE_TEXT.test(value) && redactSensitiveText(value) === value
}

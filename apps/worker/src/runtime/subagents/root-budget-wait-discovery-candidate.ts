export type RootBudgetWaitDiscoveredCandidate = Readonly<{
  delivery: "fresh" | "retry"
  protocolVersion: number
  waitId: string
  discoverySequence: string
  userId: string
  sessionId: string
  turnId: string
  rootTaskId: string
  stepId: string
}>

export type RootBudgetWaitDiscoveryPage = Readonly<{
  status: "claimed" | "empty" | "busy"
  capacityLimited: boolean
  leaseToken: string | null
  candidates: readonly RootBudgetWaitDiscoveredCandidate[]
}>

type Row = Readonly<Record<string, unknown>>
const KEYS = "capacityLimited,delivery,discoverySequence,leaseToken,protocolVersion,rootTaskId,sessionId,status,stepId,turnId,userId,waitId"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SEQUENCE = /^[1-9][0-9]{0,18}$/
const MAX_SEQUENCE = 9223372036854775807n

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && value.length <= 256
}

function candidate(row: Row): RootBudgetWaitDiscoveredCandidate | null {
  const { delivery, protocolVersion, waitId, discoverySequence, userId, sessionId, turnId, rootTaskId, stepId } = row
  if ((delivery !== "fresh" && delivery !== "retry") || !Number.isSafeInteger(protocolVersion)) return null
  if (!text(waitId) || typeof discoverySequence !== "string" || !SEQUENCE.test(discoverySequence)
    || BigInt(discoverySequence) > MAX_SEQUENCE || !text(userId) || !text(sessionId) || !text(turnId) || !text(rootTaskId) || !text(stepId)) return null
  return { delivery, protocolVersion: Number(protocolVersion), waitId, discoverySequence, userId, sessionId, turnId, rootTaskId, stepId }
}

const EMPTY_FIELDS = ["delivery", "protocolVersion", "waitId", "discoverySequence", "userId", "sessionId", "turnId", "rootTaskId", "stepId"]
function emptyCandidate(row: Row): boolean { return EMPTY_FIELDS.every(key => row[key] === null) }

/** Parses the closed SQL result; no cursor or identity is accepted from a caller. */
export function parseRootBudgetWaitDiscoveryPage(rows: readonly Row[], limit: number): RootBudgetWaitDiscoveryPage | null {
  if (!Number.isSafeInteger(limit) || limit < 2 || limit > 100 || rows.length < 1 || rows.length > limit) return null
  if (rows.some(row => Object.keys(row).sort().join(",") !== KEYS)) return null
  if (typeof rows[0]?.capacityLimited !== "boolean" || rows.some(row => row.capacityLimited !== rows[0]?.capacityLimited)) return null
  const status = rows[0]?.status
  if (status === "busy") {
    return rows.length === 1 && rows[0]?.leaseToken === null
      && rows[0]?.capacityLimited === false
      && emptyCandidate(rows[0]!)
      ? { status, capacityLimited: false, leaseToken: null, candidates: [] } : null
  }
  if (status !== "claimed" && status !== "empty") return null
  const token = rows[0]?.leaseToken
  if (typeof token !== "string" || !UUID.test(token) || rows.some(row => row.status !== status || row.leaseToken !== token)) return null
  if (status === "empty") {
    return rows.length === 1 && emptyCandidate(rows[0]!)
      ? { status, capacityLimited: rows[0]!.capacityLimited as boolean, leaseToken: token, candidates: [] } : null
  }
  if (rows.length === 1 && emptyCandidate(rows[0]!))
    return { status, capacityLimited: rows[0]!.capacityLimited as boolean, leaseToken: token, candidates: [] }
  const candidates = rows.map(candidate)
  if (candidates.some(value => value === null)) return null
  const parsed = candidates as RootBudgetWaitDiscoveredCandidate[]
  const identities = parsed.map(value => JSON.stringify([value.waitId, value.discoverySequence]))
  const scopes = parsed.map(value => JSON.stringify([value.userId, value.sessionId, value.turnId, value.rootTaskId, value.stepId]))
  const scopeOwners = new Map<string, string>()
  for (const [index, scope] of scopes.entries()) {
    const owner = scopeOwners.get(scope)
    if (owner !== undefined && owner !== parsed[index]!.waitId) return null
    scopeOwners.set(scope, parsed[index]!.waitId)
  }
  if (new Set(identities).size !== parsed.length) return null
  return { status, capacityLimited: rows[0]!.capacityLimited as boolean, leaseToken: token, candidates: parsed }
}

export function validRootBudgetWaitDiscoveryLeaseToken(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value)
}

export function rootBudgetWaitDiscoveryCandidateMatches(candidateValue: RootBudgetWaitDiscoveredCandidate,
  wait: Readonly<Record<string, unknown>>): boolean {
  return wait.id === candidateValue.waitId && wait.protocolVersion === candidateValue.protocolVersion
    && wait.discoverySequence === candidateValue.discoverySequence
    && wait.userId === candidateValue.userId && wait.sessionId === candidateValue.sessionId
    && wait.turnId === candidateValue.turnId && wait.rootTaskId === candidateValue.rootTaskId && wait.stepId === candidateValue.stepId
}

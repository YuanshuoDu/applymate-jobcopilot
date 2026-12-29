'use client'

import { useCallback, useEffect, useSyncExternalStore, useState } from 'react'
import { normalizeAgentLocationAllowlist } from '@jobcopilot/shared/agent-location-normalization'
import { parseScheduledPipelineRecoveryReason, stateForSelectedAgentSession, type ScheduledPipelineRecoveryReason } from './scheduled-source-recovery'

export const AGENT_SESSION_QUERY_PARAM = 'sessionId'

export type ActiveTurnStatus =
  | 'queued'
  | 'in_progress'
  | 'waiting_for_dependency'
  | 'waiting_for_approval'
  | 'waiting_for_user'

export interface ActiveTurnDto {
  id: string
  status: ActiveTurnStatus
  revision: number
  goal?: string
  canSteerLocation?: true
  locationScope?: ActiveTurnLocationScopeDto
}

export interface ActiveTurnLocationScopeDto {
  confirmed: { locations: string[]; status: 'pending' | 'adopted' }
  appliedLocations?: string[]
}

export interface AgentTurnsResponse {
  schemaVersion?: string
  turns?: unknown[]
  projection?: {
    activeTurnId?: string | null
    activeTurn?: unknown
    queuedInputCount?: number
    scheduledPipelineRecoveryReason?: unknown
  }
}

export interface AgentSessionState {
  activeTurn: ActiveTurnDto | null
  queuedInputCount: number
  scheduledPipelineRecoveryReason: ScheduledPipelineRecoveryReason | null
}

const EMPTY_AGENT_SESSION_STATE: AgentSessionState = {
  activeTurn: null, queuedInputCount: 0, scheduledPipelineRecoveryReason: null,
}


export type AgentTurnStateReadiness = 'loading' | 'ready' | 'error'

const ACTIVE_TURN_STATUSES = new Set<ActiveTurnStatus>([
  'queued', 'in_progress', 'waiting_for_dependency', 'waiting_for_approval', 'waiting_for_user',
])

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function canonicalLocations(value: unknown): string[] | null {
  const normalized = normalizeAgentLocationAllowlist(value)
  return normalized && Array.isArray(value) && normalized.length === value.length
    && normalized.every((location, index) => location === value[index]) ? [...normalized] : null
}

function parseLocationScope(value: unknown): ActiveTurnLocationScopeDto | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>, confirmed = row.confirmed
  if (Object.keys(row).some(key => key !== 'confirmed' && key !== 'appliedLocations')
    || !confirmed || typeof confirmed !== 'object' || Array.isArray(confirmed)) return undefined
  const confirmation = confirmed as Record<string, unknown>, locations = canonicalLocations(confirmation.locations)
  if (Object.keys(confirmation).length !== 2 || !locations
    || confirmation.status !== 'pending' && confirmation.status !== 'adopted') return undefined
  const applied = Object.hasOwn(row, 'appliedLocations') ? canonicalLocations(row.appliedLocations) : undefined
  if (Object.hasOwn(row, 'appliedLocations') && !applied
    || confirmation.status === 'adopted' && (!applied || locations.join('\0') !== applied.join('\0'))) return undefined
  return { confirmed: { locations, status: confirmation.status as 'pending' | 'adopted' }, ...(applied ? { appliedLocations: applied } : {}) }
}

export function parseActiveTurn(value: unknown): ActiveTurnDto | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const id = nonEmptyString(row.id)
  const status = row.status
  const revision = row.revision
  if (!id || typeof status !== 'string' || !ACTIVE_TURN_STATUSES.has(status as ActiveTurnStatus)) return null
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null
  const goal = typeof row.goal === 'string' && row.goal.trim() ? row.goal : undefined
  const locationScope = parseLocationScope(row.locationScope)
  return {
    id, status: status as ActiveTurnStatus, revision,
    ...(goal ? { goal } : {}),
    ...(row.canSteerLocation === true && (status === 'in_progress' || status === 'waiting_for_dependency')
      ? { canSteerLocation: true as const } : {}),
    ...(locationScope ? { locationScope } : {}),
  }
}

export function parseAgentTurnsResponse(value: unknown): AgentSessionState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return EMPTY_AGENT_SESSION_STATE
  const response = value as AgentTurnsResponse
  const projection = response.projection
  const activeTurnId = nonEmptyString(projection?.activeTurnId)
  const projectionTurn = parseActiveTurn(projection?.activeTurn)
  const turns = Array.isArray(response.turns) ? response.turns : []
  const listedTurn = activeTurnId
    ? turns.map(parseActiveTurn).find((turn) => turn?.id === activeTurnId) ?? null
    : null
  const projectionMatches = projectionTurn?.id === activeTurnId
  const projectedActiveTurn = !activeTurnId || projection?.activeTurn === null
    ? null
    : projectionMatches ? projectionTurn : listedTurn ? { id: listedTurn.id, status: listedTurn.status, revision: listedTurn.revision } : null
  const activeTurn = activeTurnId && projectedActiveTurn ? projectedActiveTurn : null
  return {
    activeTurn,
    queuedInputCount: typeof projection?.queuedInputCount === 'number' && Number.isSafeInteger(projection.queuedInputCount) && projection.queuedInputCount >= 0
      ? Math.floor(projection.queuedInputCount)
      : 0,
    scheduledPipelineRecoveryReason: parseScheduledPipelineRecoveryReason(projection?.scheduledPipelineRecoveryReason),
  }
}

export function hasAuthoritativeAgentTurnState(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const response = value as Record<string, unknown>
  if (!Array.isArray(response.turns) || !response.projection || typeof response.projection !== 'object' || Array.isArray(response.projection)) return false
  const projection = response.projection as Record<string, unknown>
  const activeTurnId = nonEmptyString(projection.activeTurnId)
  if (projection.activeTurnId === null) {
    return projection.activeTurn === null && response.turns.every((turn) => parseActiveTurn(turn) === null)
  }
  if (!activeTurnId) return false
  const projectedTurn = parseActiveTurn(projection.activeTurn)
  if (projectedTurn?.id === activeTurnId) return true
  return response.turns.some((turn) => parseActiveTurn(turn)?.id === activeTurnId)
}

export function resolveAgentTurnStateReadiness(
  sessionId: string | null,
  stateSessionId: string | null,
  loading: boolean,
  error: string | null,
): AgentTurnStateReadiness {
  if (sessionId !== stateSessionId || loading) return 'loading'
  return error ? 'error' : 'ready'
}

export function selectedSessionControlStatusValue(
  selectedSessionId: string | null,
  session: { id?: string; status?: unknown } | null | undefined,
): unknown | null {
  return selectedSessionId && session?.id === selectedSessionId ? session.status ?? null : null
}

export function shouldRefetchTurnStateAfterAutomationRun(selectedSessionId: string | null, runSessionId: string): boolean {
  return selectedSessionId === runSessionId
}

export function readAgentSessionId(href: string): string | null {
  try {
    return nonEmptyString(new URL(href, 'https://applymate.local').searchParams.get(AGENT_SESSION_QUERY_PARAM))
  } catch {
    return null
  }
}

export function agentSessionUrl(sessionId: string | null, href: string): string {
  const url = new URL(href, 'https://applymate.local')
  if (sessionId) url.searchParams.set(AGENT_SESSION_QUERY_PARAM, sessionId)
  else url.searchParams.delete(AGENT_SESSION_QUERY_PARAM)
  return `${url.pathname}${url.search}${url.hash}`
}

const SESSION_URL_CHANGED = 'applymate:agent-session-url-changed'

function subscribeToAgentSessionUrl(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange)
  window.addEventListener(SESSION_URL_CHANGED, onChange)
  return () => {
    window.removeEventListener('popstate', onChange)
    window.removeEventListener(SESSION_URL_CHANGED, onChange)
  }
}

export function useAgentSessionUrl() {
  const sessionId = useSyncExternalStore(
    subscribeToAgentSessionUrl,
    () => readAgentSessionId(window.location.href),
    () => null,
  )
  const setSessionId = useCallback((nextSessionId: string | null) => {
    if (typeof window === 'undefined') return
    const nextUrl = agentSessionUrl(nextSessionId, window.location.href)
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (nextUrl === currentUrl) return
    window.history.replaceState(window.history.state, '', nextUrl)
    window.dispatchEvent(new Event(SESSION_URL_CHANGED))
  }, [])
  return { sessionId, setSessionId }
}

export function useAgentSessionState(sessionId: string | null) {
  const [state, setState] = useState<AgentSessionState>(EMPTY_AGENT_SESSION_STATE)
  const [stateSessionId, setStateSessionId] = useState<string | null>(sessionId)
  const [loading, setLoading] = useState(Boolean(sessionId))
  const [error, setError] = useState<string | null>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)

  const refetch = useCallback(() => setRefreshVersion((version) => version + 1), [])

  useEffect(() => {
    if (!sessionId) {
      setStateSessionId(null)
      setState(EMPTY_AGENT_SESSION_STATE)
      setLoading(false)
      setError(null)
      return
    }
    const controller = new AbortController()
    setStateSessionId(sessionId)
    setState(EMPTY_AGENT_SESSION_STATE)
    setLoading(true)
    setError(null)
    void fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/turns?limit=1`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => ({})) as unknown
        if (!response.ok) throw new Error(`Turn state failed (${response.status})`)
        if (!hasAuthoritativeAgentTurnState(body)) throw new Error('Turn state response did not confirm whether a Turn is active')
        if (!controller.signal.aborted) setState(parseAgentTurnsResponse(body))
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Turn state failed')
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [sessionId, refreshVersion])

  const visibleState = stateForSelectedAgentSession(sessionId, stateSessionId, state, EMPTY_AGENT_SESSION_STATE)
  const turnStateReadiness = resolveAgentTurnStateReadiness(sessionId, stateSessionId, loading, error)
  return { ...visibleState, loading, error, turnStateReadiness, refetch }
}

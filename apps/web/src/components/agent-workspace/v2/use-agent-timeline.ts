'use client'

import { useEffect, useMemo, useState } from 'react'

import { streamAgentTimeline } from './stream-client'
import { selectApprovalLedgerProjection } from './approval-ledger-view'
import type { CognitiveAgendaView } from './cognitive-agenda-view'
import { createTimelineState, selectTimelineItems, timelineReducer, type TimelineConnection, type TimelineItem, type TimelineState } from './timeline-reducer'
import type { TimelineCognitiveAgendaEntry } from './timeline-cognitive-agenda'
import type { TimelineSteeringMarkerState } from './timeline-steering-markers'
import { projectSessionPauseBlocker } from './session-pause-blocker-projection'
import type { SessionPauseBlocker } from './session-pause-blocker-projection'

export type { SessionPauseBlocker, SessionPauseBlockerReason } from './session-pause-blocker-projection'

export type AgentCognitiveAgendaSnapshot = CognitiveAgendaView & {
  readonly steeringMarkers?: TimelineSteeringMarkerState
}

export interface AgentTimelineSnapshot {
  readonly sessionId: string | null
  readonly items: readonly TimelineItem[]
  readonly lastEventId: string | null
  readonly lifecycleRevision: number
  readonly cognitiveAgenda: AgentCognitiveAgendaSnapshot | null
  readonly cognitiveAgendas: readonly TimelineCognitiveAgendaEntry[]
  readonly pauseBlocker?: SessionPauseBlocker | null
  readonly approvalLedger: ReturnType<typeof selectApprovalLedgerProjection>
  readonly steeringMarkers?: TimelineSteeringMarkerState
  readonly connection: TimelineConnection
  readonly restoring: boolean
  readonly error: string | null
}

/** Returns only the items belonging to the currently selected session. */
export function timelineItemsForSession(state: TimelineState, sessionId: string | null): TimelineItem[] {
  if (!sessionId || state.sessionId !== sessionId) return []
  return selectTimelineItems(state)
}

/** Owns the single V2 timeline stream for a page and cleans it up on switch. */
export function useAgentTimeline(sessionId: string | null): AgentTimelineSnapshot {
  const [state, setState] = useState<TimelineState>(() => createTimelineState(sessionId ?? 'draft'))
  const [restoring, setRestoring] = useState(Boolean(sessionId))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setState(createTimelineState(sessionId ?? 'draft'))
    setRestoring(Boolean(sessionId))
    setError(null)

    if (!sessionId) {
      return () => controller.abort()
    }

    void streamAgentTimeline({
      sessionId,
      signal: controller.signal,
      onConnected: () => {
        if (!controller.signal.aborted) setRestoring(false)
      },
      dispatch: action => {
        if (controller.signal.aborted) return
        if (action.type === 'connected' || action.type === 'disconnected') setRestoring(false)
        setState(current => timelineReducer(current, action))
      },
    }).then(() => {
      if (!controller.signal.aborted) setRestoring(false)
    }).catch(reason => {
      if (controller.signal.aborted) return
      controller.abort()
      setState(current => timelineReducer(current, { type: 'disconnected' }))
      setRestoring(false)
      setError(reason instanceof Error ? reason.message : 'Timeline stream failed')
    })

    return () => controller.abort()
  }, [sessionId])

  const items = useMemo(() => timelineItemsForSession(state, sessionId), [state, sessionId])
  const sessionMatches = Boolean(sessionId && state.sessionId === sessionId)
  const pauseBlocker = useMemo(() => sessionMatches ? projectSessionPauseBlocker(state.events, sessionId) : null,
    [state.events, sessionMatches, sessionId])
  const cognitiveAgenda = sessionMatches && state.cognitiveAgenda.latest
    ? { ...state.cognitiveAgenda.latest, steeringMarkers: state.steeringMarkers }
    : null
  return useMemo(() => ({
    sessionId,
    items,
    lastEventId: sessionMatches ? state.lastEventId : null,
    lifecycleRevision: sessionMatches ? state.lifecycleRevision : 0,
    cognitiveAgenda,
    cognitiveAgendas: sessionMatches ? state.cognitiveAgenda.scoped : [],
    pauseBlocker,
    approvalLedger: sessionMatches ? selectApprovalLedgerProjection(state.approvalLedger) : { sessionId: sessionId ?? 'draft', approvals: [], pending: [], pendingActions: [], currentPending: null, pendingCount: 0 },
    steeringMarkers: sessionMatches ? state.steeringMarkers : { observed: [], applied: [], active: [], observedCount: 0, appliedCount: 0, activeCount: 0 },
    connection: sessionMatches ? state.connection : 'idle',
    restoring: sessionMatches ? restoring : Boolean(sessionId),
    error: sessionMatches ? error : null,
  }), [sessionId, items, sessionMatches, state.lastEventId, state.connection, state.steeringMarkers, state.cognitiveAgenda.scoped, state.approvalLedger, cognitiveAgenda, pauseBlocker, restoring, error])
}

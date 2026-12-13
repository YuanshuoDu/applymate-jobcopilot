'use client'

import React from 'react'
import { useApi } from '@/lib/hooks'
import type { AgentSessionDetail } from './session-view-model'

type ReviewedFillDelivery = { tasks: Array<{ id: string; reviewedFillDelivery: 'pending' | 'unavailable' }> }

/** A client-side hint only: the server independently validates task and receipt. */
export function hasReviewedFillCandidate(session: AgentSessionDetail | undefined): boolean {
  if (!Array.isArray(session?.applicationTasks) || !Array.isArray(session.approvals)
    || !session.applicationTasks.some(task => task?.status === 'waiting_for_user' && task.checkpoint === 'materials_ready')) return false
  const prefix = 'reviewed-application-review:'
  return session.approvals.some(approval => {
    if (!approval || approval.type !== 'review_application' || approval.status !== 'approved' || typeof approval.id !== 'string'
      || approval.id.length > 256 || !approval.id.startsWith(prefix)) return false
    const turnId = approval.id.slice(prefix.length)
    return turnId.length > 0 && !/\s/.test(turnId)
  })
}

/** Read-only observation; inactive sessions never schedule or refetch it. */
export function useReviewedFillDelivery(sessionId: string, enabled: boolean, refreshSession: () => void) {
  const result = useApi<ReviewedFillDelivery>(
    `/api/agent/application-tasks?projection=reviewed-fill-delivery&sessionId=${encodeURIComponent(sessionId)}`,
    { cache: false, latestOnly: true, enabled },
  )
  const { refetch } = result
  React.useEffect(() => {
    if (!enabled) return
    const refresh = (event: Event) => {
      if (event instanceof CustomEvent && event.detail?.sessionId !== sessionId) return
      void refetch()
    }
    window.addEventListener('applymate:sessions-changed', refresh)
    const timer = setInterval(() => {
      void refreshSession()
      void refetch()
    }, 10_000)
    return () => {
      clearInterval(timer)
      window.removeEventListener('applymate:sessions-changed', refresh)
    }
  }, [enabled, refetch, refreshSession, sessionId])
  return result
}

'use client'

import { useEffect, useRef, useState } from 'react'

import { hasExpiredDispatchAuthorityNotice } from './ExpiredDispatchAuthorityNotice'

const CHECK_INTERVAL_MS = 30_000
const MAX_CHECKS = 30

type Input = Readonly<{
  sessionId: string
  response: unknown
  loading: boolean
  refetch: () => Promise<unknown>
}>

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function queuedTurnKey(sessionId: string, response: unknown): string | null {
  const root = record(response), projection = record(root?.projection), active = record(projection?.activeTurn)
  if (root?.schemaVersion !== 'agent-harness.v2' || typeof projection?.activeTurnId !== 'string'
    || active?.id !== projection.activeTurnId || active.status !== 'queued'
    || active.sessionId !== undefined && active.sessionId !== sessionId
    || typeof active.revision !== 'number' || !Number.isSafeInteger(active.revision) || active.revision < 0) return null
  return JSON.stringify([sessionId, active.id, active.revision])
}

/** Performs a bounded, visible-tab-only read while the current Turn remains queued. */
export function useQueuedTurnStatusRefresh(input: Input): void {
  const key = queuedTurnKey(input.sessionId, input.response)
  const expired = hasExpiredDispatchAuthorityNotice(input.response, input.sessionId)
  const loadingRef = useRef(input.loading)
  loadingRef.current = input.loading
  const inFlight = useRef(false)
  const budget = useRef({ key: '', checks: 0 })
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const update = () => setVisible(document.visibilityState === 'visible')
    update()
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])

  useEffect(() => {
    if (budget.current.key !== key) budget.current = { key: key ?? '', checks: 0 }
    if (!key || expired || !visible) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => { if (active && budget.current.checks < MAX_CHECKS) timer = setTimeout(check, CHECK_INTERVAL_MS) }
    const check = async () => {
      if (!active || budget.current.checks >= MAX_CHECKS) return
      budget.current.checks += 1
      if (document.visibilityState === 'visible' && !loadingRef.current && !inFlight.current) {
        inFlight.current = true
        try { await input.refetch() } catch { /* The next bounded read can confirm the status. */ }
        finally { inFlight.current = false }
      }
      schedule()
    }
    schedule()
    return () => { active = false; clearTimeout(timer) }
  }, [expired, input.refetch, key, visible])
}

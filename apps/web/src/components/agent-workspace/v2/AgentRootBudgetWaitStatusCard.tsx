import React from 'react'

import { rootBudgetWaitStatusCopy, type RootBudgetWaitStatus } from './root-budget-wait-status-copy'

export interface RootBudgetWaitStatusProjection {
  readonly status: RootBudgetWaitStatus
  readonly paused: boolean
  readonly deadlineAt: string
  readonly targetCount: number
  readonly endedTargetCount: number
}

const STATUSES = new Set<RootBudgetWaitStatus>(['waiting', 'ready', 'timed_out', 'scope_conflict', 'interrupted', 'closed'])

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  return keys.length === sortedExpected.length && keys.every((key, index) => key === sortedExpected[index])
}

function validDeadline(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value
}

export function readRootBudgetWaitStatusProjection(value: unknown): RootBudgetWaitStatusProjection | null {
  const projection = record(value)
  if (!projection || !hasExactKeys(projection, ['status', 'paused', 'deadlineAt', 'targetCount', 'endedTargetCount'])) return null
  if (typeof projection.status !== 'string' || !STATUSES.has(projection.status as RootBudgetWaitStatus)
    || typeof projection.paused !== 'boolean' || !validDeadline(projection.deadlineAt)
    || !Number.isSafeInteger(projection.targetCount) || (projection.targetCount as number) < 1
    || (projection.targetCount as number) > 64 || !Number.isSafeInteger(projection.endedTargetCount)
    || (projection.endedTargetCount as number) < 0 || (projection.endedTargetCount as number) > (projection.targetCount as number)) return null
  if ((projection.status === 'ready' || projection.status === 'timed_out' || projection.status === 'scope_conflict') && !projection.paused) return null
  if (projection.status === 'ready' && projection.endedTargetCount !== projection.targetCount) return null
  return {
    status: projection.status as RootBudgetWaitStatus,
    paused: projection.paused,
    deadlineAt: projection.deadlineAt,
    targetCount: projection.targetCount as number,
    endedTargetCount: projection.endedTargetCount as number,
  }
}

function formatDeadline(value: string, lang: string): string {
  const locale = lang === 'zh' ? 'zh-CN' : 'en-IE'
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: 'UTC', timeZoneName: 'short',
  }).format(new Date(value))
}

export function AgentRootBudgetWaitStatusCard({ projection: rawProjection, lang }: { readonly projection: unknown; readonly lang: string }) {
  const projection = readRootBudgetWaitStatusProjection(rawProjection)
  if (!projection) return null

  const copy = rootBudgetWaitStatusCopy(lang)
  const statusLabel = copy.status[projection.status]
  const showPause = projection.paused && projection.status !== 'interrupted' && projection.status !== 'closed'
  const deadline = formatDeadline(projection.deadlineAt, lang)
  return (
    <section aria-label={copy.heading} data-root-budget-wait-status={projection.status} style={cardStyle}>
      <strong>{copy.heading}</strong>
      <div role="status" aria-live="polite" aria-atomic="true" style={textStyle}>
        <span>{statusLabel}.</span>{' '}
        <span>{copy.progress(projection.endedTargetCount, projection.targetCount)}</span>
      </div>
      <p style={textStyle}>{copy.message[projection.status]}</p>
      {showPause && <p role="note" style={textStyle}>{copy.paused}</p>}
      <p style={textStyle}>{copy.deadline}: <time dateTime={projection.deadlineAt}>{deadline}</time></p>
    </section>
  )
}

const cardStyle: React.CSSProperties = { display: 'grid', gap: 5, padding: 10, border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }
const textStyle: React.CSSProperties = { margin: 0, color: 'var(--text-muted)' }

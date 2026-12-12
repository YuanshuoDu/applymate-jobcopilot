import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { AgentRootBudgetWaitStatusCard, readRootBudgetWaitStatusProjection } from './AgentRootBudgetWaitStatusCard'

const projection = {
  status: 'waiting', paused: false, deadlineAt: '2026-12-07T18:00:00.000Z', targetCount: 3, endedTargetCount: 1,
}

function render(value: unknown, lang = 'en'): string {
  return renderToStaticMarkup(<AgentRootBudgetWaitStatusCard projection={value} lang={lang} />)
}

describe('AgentRootBudgetWaitStatusCard', () => {
  it('renders only the closed progress summary and never invents task identities', () => {
    const html = render(projection)
    expect(html).toContain('Waiting for child work')
    expect(html).toContain('1 of 3 child task trees have ended')
    expect(html).toContain('dateTime="2026-12-07T18:00:00.000Z"')
    expect(html).toContain('UTC')
    expect(html).not.toContain('taskId')
    expect(html).not.toContain('rootTaskId')
    expect(html).not.toContain('leaseOwnerId')
  })

  it('explains paused waits without changing their outcome', () => {
    const html = render({ ...projection, paused: true, status: 'ready', endedTargetCount: 3 })
    expect(html).toContain('data-root-budget-wait-status="ready"')
    expect(html).toContain('The Root will evaluate the results next')
    expect(html).toContain('This wait is preserved while the session is paused')
    expect(html).toContain('Resume the session')
  })

  it('keeps timeout and scope conflict visibly distinct from ready', () => {
    const timeout = render({ ...projection, status: 'timed_out', paused: true })
    const scopeConflict = render({ ...projection, status: 'scope_conflict', paused: true })
    expect(timeout).toContain('Wait timed out')
    expect(timeout).toContain('timeout does not mean it completed')
    expect(scopeConflict).toContain('Task scope changed')
    expect(scopeConflict).toContain('reassess the plan')
  })

  it('hides ready, timeout, and scope outcomes unless the paused session retained the wait', () => {
    for (const status of ['ready', 'timed_out', 'scope_conflict'] as const) {
      expect(render({ ...projection, status, paused: false, endedTargetCount: status === 'ready' ? 3 : 1 })).toBe('')
    }
  })

  it('does not present interrupted or closed waits as automatically continuing', () => {
    expect(render({ ...projection, status: 'interrupted' })).toContain('will not continue automatically')
    expect(render({ ...projection, status: 'closed' })).toContain('will not continue automatically')
  })

  it('shows Chinese status and next-step copy', () => {
    const html = render({ ...projection, status: 'timed_out', paused: true }, 'zh')
    expect(html).toContain('等待已超时')
    expect(html).toContain('超时不代表任务已完成')
    expect(html).toContain('恢复会话')
  })

  it('renders nothing when no backend projection exists', () => {
    expect(render(null)).toBe('')
  })

  it('announces status and progress through one polite atomic live region', () => {
    const html = render(projection)
    expect(html.match(/role="status"/g)).toHaveLength(1)
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('aria-atomic="true"')
    const liveRegion = html.match(/<div[^>]*role="status"[^>]*>(.*?)<\/div>/)?.[1]
    expect(liveRegion).toContain('Waiting for child work.')
    expect(liveRegion).toContain('1 of 3 child task trees have ended')
  })

  it('requires a valid persisted deadline for every status in both languages', () => {
    const statuses = ['waiting', 'ready', 'timed_out', 'scope_conflict', 'interrupted', 'closed'] as const
    for (const lang of ['en', 'zh']) {
      for (const status of statuses) {
        const valid = {
          ...projection,
          status,
          paused: status === 'ready' || status === 'timed_out' || status === 'scope_conflict',
          endedTargetCount: status === 'ready' ? 3 : 1,
        }
        expect(render(valid, lang)).toContain('dateTime="2026-12-07T18:00:00.000Z"')
        expect(render({ ...valid, deadlineAt: null }, lang)).toBe('')
        const missingDeadline = {
          status: valid.status,
          paused: valid.paused,
          targetCount: valid.targetCount,
          endedTargetCount: valid.endedTargetCount,
        }
        expect(render(missingDeadline, lang)).toBe('')
      }
    }
  })

  it('fails closed on extra private fields, invalid counts, statuses, or dates', () => {
    const privatePayload = { ...projection, taskId: 'internal-task-id', credential: 'secret-value' }
    expect(readRootBudgetWaitStatusProjection(privatePayload)).toBeNull()
    expect(render(privatePayload)).toBe('')
    expect(readRootBudgetWaitStatusProjection({ ...projection, targetCount: 65 })).toBeNull()
    expect(readRootBudgetWaitStatusProjection({ ...projection, endedTargetCount: 4 })).toBeNull()
    expect(readRootBudgetWaitStatusProjection({ ...projection, status: 'ready', endedTargetCount: 2 })).toBeNull()
    expect(readRootBudgetWaitStatusProjection({ ...projection, status: 'completed' })).toBeNull()
    expect(readRootBudgetWaitStatusProjection({ ...projection, deadlineAt: 'not-a-date' })).toBeNull()
  })

  it('rejects malformed projections with extra identifiers', () => {
    expect(render(undefined)).toBe('')
    expect(render({ ...projection, rootTaskId: 'root-123' })).toBe('')
    expect(readRootBudgetWaitStatusProjection({ ...projection, targetCount: 0 })).toBeNull()
  })
})

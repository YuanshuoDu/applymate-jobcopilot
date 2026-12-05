import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

const waitHook = vi.hoisted(() => ({ input: null as unknown, state: null as unknown }))
vi.mock('./use-agent-task-wait', () => ({
  useAgentTaskWait: (input: unknown) => { waitHook.input = input; return waitHook.state },
}))

const language = vi.hoisted(() => ({ value: 'en' }))
vi.mock('@/lib/i18n', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/i18n')>(),
  useI18n: () => ({ lang: language.value, t: (key: string) => key }),
}))

import { AgentTaskWaitDetailsCard, AgentTaskWaitDetailsContent, isEligibleWaitParent } from './AgentTaskWaitDetailsCard'
import type { ChildWorkerTask } from './ChildWorkerAttachView'
import type { AgentTaskWaitState } from './use-agent-task-wait'

const wait: NonNullable<AgentTaskWaitState['wait']> = {
  mode: 'any', status: 'waiting', deadlineAt: '2026-10-27T12:00:00.000Z', parentDeadlineAt: '2026-10-27T12:30:00.000Z',
  targets: [
    { taskId: 'child-a', label: 'Researcher', status: 'completed', matched: true },
    { taskId: 'child-b', label: null, status: 'running', matched: false },
  ],
}
const state = (phase: AgentTaskWaitState['phase'], value: AgentTaskWaitState['wait'] = null): AgentTaskWaitState => ({
  phase, loading: phase === 'checking', wait: value, due: null,
})

describe('AgentTaskWaitDetailsContent', () => {
  it('renders mode, deadline, status, match state, and an action for each wait target', () => {
    const html = renderToStaticMarkup(<AgentTaskWaitDetailsContent
      state={{ ...state('available', wait), due: 'wait' }} selectedTaskId="child-b"
      onSelectTarget={vi.fn()}
    />)
    expect(html).toContain('Any child')
    expect(html).toContain('Wait deadline reached')
    expect(html).toContain('Task deadline')
    expect(html).toContain('dateTime="2026-10-27T12:30:00.000Z"')
    expect(html).toContain('Waiting')
    expect(html).toContain('Researcher')
    expect(html).toContain('Matched')
    expect(html).toContain('Not matched')
    expect(html).toContain('Child')
    expect(html).toContain('aria-label="Select Researcher"')
    expect(html).toContain('aria-label="Select Child"')
    expect(html).toContain('data-wait-target-matched="true"')
    expect(html).toContain('data-wait-target-matched="false"')
  })

  it('renders all-mode and neutral empty, unavailable, and error states', () => {
    language.value = 'zh'
    const all = renderToStaticMarkup(<AgentTaskWaitDetailsContent
      state={{ ...state('available', { ...wait, mode: 'all' }) }} onSelectTarget={vi.fn()}
    />)
    expect(all).toContain('所有子任务')
    expect(all).toContain('子任务')
    expect((all.match(/<button/g) ?? []).length).toBe(2)
    expect(renderToStaticMarkup(<AgentTaskWaitDetailsContent state={state('empty')} onSelectTarget={vi.fn()} />)).toContain('当前没有等待中的子任务。')
    expect(renderToStaticMarkup(<AgentTaskWaitDetailsContent state={state('unavailable')} onSelectTarget={vi.fn()} />)).toContain('等待详情不可用。')
    expect(renderToStaticMarkup(<AgentTaskWaitDetailsContent state={state('error')} onSelectTarget={vi.fn()} />)).toContain('无法加载等待详情。')
    expect(renderToStaticMarkup(<AgentTaskWaitDetailsContent
      state={state('available', { ...wait, parentDeadlineAt: null })} onSelectTarget={vi.fn()}
    />)).toContain('未记录任务总截止时间')
    language.value = 'en'
  })

  it('announces an unavailable target while leaving its retry action available', () => {
    const html = renderToStaticMarkup(<AgentTaskWaitDetailsContent
      state={state('available', wait)} targetUnavailable onSelectTarget={vi.fn()}
    />)
    expect(html).toContain('role="status"')
    expect(html).toContain('Wait details are unavailable.')
    expect(html).toContain('aria-label="Select Researcher"')
  })
})

describe('AgentTaskWaitDetailsCard', () => {
  const root: ChildWorkerTask = {
    id: 'root-1', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-1', parentTaskId: null,
    role: 'orchestrator', taskType: 'root', status: 'waiting', goal: 'Find roles', hasResult: false,
  }

  it('queries and renders the safe wait for the exact selected Root', () => {
    waitHook.state = { ...state('available', wait), refresh: vi.fn() }
    const html = renderToStaticMarkup(<AgentTaskWaitDetailsCard
      sessionId="session-1" parent={root} lifecycleRevision={4} selectedTaskId="root-1"
      onSelectTarget={vi.fn()} onWaitScopeChange={vi.fn()}
    />)
    expect(waitHook.input).toMatchObject({ sessionId: 'session-1', parentTaskId: 'root-1', lifecycleRevision: 4, enabled: true })
    expect(html).toContain('Any child')
    expect(html).toContain('Researcher')
    expect(html).toContain('aria-label="Select Researcher"')
    expect(html).toContain('aria-label="Select Child"')
  })

  it('admits a canonical Root only while waiting and preserves child eligibility', () => {
    expect(isEligibleWaitParent(root)).toBe(true)
    expect(isEligibleWaitParent({ ...root, status: 'running' })).toBe(false)
    expect(isEligibleWaitParent({ ...root, parentTaskId: undefined })).toBe(false)
    expect(isEligibleWaitParent({ ...root, parentTaskId: 'root-1' })).toBe(false)
    expect(isEligibleWaitParent({ ...root, id: 'other-root' })).toBe(false)
    expect(isEligibleWaitParent({ ...root, role: 'scout' })).toBe(false)
    expect(isEligibleWaitParent({ ...root, taskType: 'analysis' })).toBe(false)
    expect(isEligibleWaitParent({ ...root, status: 'completed' })).toBe(false)
    expect(isEligibleWaitParent({ ...root, id: 'child-1', parentTaskId: 'root-1', role: 'scout', taskType: 'research' })).toBe(true)
    expect(isEligibleWaitParent({ ...root, id: 'child-1', parentTaskId: null, role: 'scout', taskType: 'research' })).toBe(false)
  })

  it('shows the existing empty state without inventing Root wait details', () => {
    waitHook.state = { ...state('empty'), refresh: vi.fn() }
    const html = renderToStaticMarkup(<AgentTaskWaitDetailsCard
      sessionId="session-1" parent={root} lifecycleRevision={5} onSelectTarget={vi.fn()} onWaitScopeChange={vi.fn()}
    />)
    expect(waitHook.input).toMatchObject({ enabled: true, parentTaskId: 'root-1' })
    expect(html).toContain('No current child wait.')
    expect(html).not.toContain('Researcher')
    expect(html).not.toContain('<button')
  })
})

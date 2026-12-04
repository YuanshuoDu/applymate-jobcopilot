import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ConsentFixtureHooks = {
  state: (initial: unknown) => [unknown, (value: unknown) => void]
  ref: (initial: unknown) => { current: unknown }
  effect: (setup: React.EffectCallback) => void
}

const language = vi.hoisted(() => ({ value: 'en' }))
const hooks = vi.hoisted(() => ({ fixture: null as ConsentFixtureHooks | null }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: language.value }) }))
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useEffect: (setup: React.EffectCallback) => { hooks.fixture?.effect(setup) },
    useRef: (initial: unknown) => hooks.fixture?.ref(initial) ?? { current: initial },
    useState: (initial: unknown) => hooks.fixture?.state(initial) ?? [initial, vi.fn()],
  }
})

import {
  AgentTaskHistoryMemoryConsent,
  agentTaskHistoryMemoryConsentRequestBody,
  parseAgentTaskHistoryMemoryConsent,
  parseAgentTaskHistoryMemorySaveResponse,
} from './AgentTaskHistoryMemoryConsent'

const endpoint = '/api/me/agent-task-history-memory'

function consentFixture() {
  const cells: unknown[] = []
  let index = 0
  let setup: React.EffectCallback | undefined
  let cleanup: ReturnType<React.EffectCallback>
  const fixture: ConsentFixtureHooks = {
    state(initial) {
      const current = index++
      if (!(current in cells)) cells[current] = initial
      return [cells[current], value => { cells[current] = value }]
    },
    ref(initial) {
      const current = index++
      if (!(current in cells)) cells[current] = { current: initial }
      return cells[current] as { current: unknown }
    },
    effect(callback) { setup = callback },
  }

  function view() {
    index = 0
    hooks.fixture = fixture
    try {
      return AgentTaskHistoryMemoryConsent()
    } finally { hooks.fixture = null }
  }

  function reread() {
    cleanup?.()
    view()
    if (!setup) throw new Error('Missing consent effect')
    cleanup = setup()
  }

  function control() {
    const [header] = React.Children.toArray(view().props.children) as React.ReactElement<{ children: React.ReactNode }>[]
    const [, button] = React.Children.toArray(header.props.children) as React.ReactElement<{
      disabled: boolean
      'aria-checked': boolean
      onClick: () => void
    }>[]
    return button.props
  }

  reread()
  return { control, markup: () => renderToStaticMarkup(view()), reread }
}

async function startConsent(enabled: boolean, version = 4) {
  const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected fixture request'))
    .mockResolvedValueOnce(Response.json({ enabled, version }))
  vi.stubGlobal('fetch', request)
  const fixture = consentFixture()
  await vi.waitFor(() => expect(fixture.markup()).not.toContain('Loading your saved choice'))
  expect(fixture.control()['aria-checked']).toBe(enabled)
  return { fixture, request }
}

describe('AgentTaskHistoryMemoryConsent', () => {
  beforeEach(() => {
    language.value = 'en'
    hooks.fixture = null
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps consent disabled until the authenticated setting has loaded', () => {
    const html = renderToStaticMarkup(<AgentTaskHistoryMemoryConsent />)

    expect(html).toContain('aria-checked="false"')
    expect(html).toContain('disabled=""')
    expect(html).toContain('Loading your saved choice')
  })

  it('explains scope, service availability, revocation, and action limits before opt-in', () => {
    const html = renderToStaticMarkup(<AgentTaskHistoryMemoryConsent />)

    expect(html).toContain('historical terminal outcomes from completed Root TaskGraphs')
    expect(html).toContain('does not cover all Agent tasks or activity')
    expect(html).toContain('same verified objective, origin, and intent')
    expect(html).toContain('advisory only')
    expect(html).toContain('depends on the server rollout')
    expect(html).toContain('new Sessions from receiving memory permission')
    expect(html).toContain('already pinned a choice keeps it')
    expect(html).toContain('cannot be recalled')
    expect(html).toContain('no tool, approval, credential, application, send, submit, or other action authority')
  })

  it('renders the Chinese disclosure for Chinese users', () => {
    language.value = 'zh'
    const html = renderToStaticMarkup(<AgentTaskHistoryMemoryConsent />)

    expect(html).toContain('先前已完成 Root TaskGraph 的历史终态结果')
    expect(html).toContain('不涵盖所有 Agent 任务或活动')
    expect(html).toContain('同一已验证目标、来源和意图')
    expect(html).toContain('服务端的发布状态')
    expect(html).toContain('已发送给 AI 服务商的信息无法撤回')
  })

  it('accepts only a boolean choice and a nonnegative safe version', () => {
    expect(parseAgentTaskHistoryMemoryConsent({ enabled: false, version: 0 })).toEqual({ enabled: false, version: 0 })
    expect(parseAgentTaskHistoryMemoryConsent({ enabled: true, version: 3 })).toEqual({ enabled: true, version: 3 })
    expect(parseAgentTaskHistoryMemoryConsent({ enabled: true, version: -1 })).toBeNull()
    expect(parseAgentTaskHistoryMemoryConsent({ enabled: true, version: 1.5 })).toBeNull()
    expect(parseAgentTaskHistoryMemoryConsent({ enabled: true, version: 2_147_483_648 })).toBeNull()
    expect(parseAgentTaskHistoryMemoryConsent({ enabled: 'true', version: 1 })).toBeNull()
  })

  it('sends only the explicit choice and expected consent version', () => {
    expect(agentTaskHistoryMemoryConsentRequestBody(true, 7)).toEqual({ enabled: true, expectedVersion: 7 })
  })

  it('adopts the current server choice on a CAS conflict without retrying the write', () => {
    expect(parseAgentTaskHistoryMemorySaveResponse(409, {
      error: 'VERSION_CONFLICT', enabled: false, version: 8,
    })).toEqual({ kind: 'conflict', consent: { enabled: false, version: 8 } })
    expect(parseAgentTaskHistoryMemorySaveResponse(409, {
      error: 'VERSION_EXHAUSTED', enabled: true, version: 2_147_483_647,
    })).toEqual({ kind: 'version-exhausted', consent: { enabled: true, version: 2_147_483_647 } })
    expect(parseAgentTaskHistoryMemorySaveResponse(409, {
      error: 'VERSION_CONFLICT', enabled: 'true', version: 8,
    })).toEqual({ kind: 'invalid' })
  })

  it('disables the switch and sends no mutation at the maximum Int32 consent version', async () => {
    const { fixture, request } = await startConsent(true, 2_147_483_647)
    expect(fixture.control().disabled).toBe(true)
    fixture.control().onClick()
    expect(request).toHaveBeenCalledExactlyOnceWith(endpoint, { cache: 'no-store' })
  })

  it.each([true, false])('reads back a committed choice of %s after its response is lost', async enabled => {
    const { fixture, request } = await startConsent(!enabled)
    request.mockRejectedValueOnce(new TypeError('Fixture response dropped'))
      .mockResolvedValueOnce(Response.json({ enabled, version: 5 }))
    const before = fixture.control()

    before.onClick()
    before.onClick()

    await vi.waitFor(() => expect(fixture.markup()).toContain('The current saved choice has been confirmed'))
    expect(fixture.control()).toMatchObject({ 'aria-checked': enabled, disabled: false })
    expect(request).toHaveBeenNthCalledWith(2, endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled, expectedVersion: 4 }),
    })
    expect(request).toHaveBeenNthCalledWith(3, endpoint, { cache: 'no-store' })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('shows a different newer server choice after an unusable acknowledgement', async () => {
    const { fixture, request } = await startConsent(false)
    request.mockResolvedValueOnce(Response.json({ enabled: true, version: 4 }))
      .mockResolvedValueOnce(Response.json({ enabled: false, version: 6 }))
    fixture.control().onClick()

    await vi.waitFor(() => expect(fixture.markup()).toContain('The server saved a different choice'))
    expect(fixture.markup()).not.toContain('Your choice has been saved')
    expect(fixture.control()).toMatchObject({ 'aria-checked': false, disabled: false })
    expect(request).toHaveBeenNthCalledWith(3, endpoint, { cache: 'no-store' })
    expect(request).toHaveBeenCalledTimes(3)
    language.value = 'zh'
    expect(fixture.markup()).toContain('服务器保存的是另一项选择')
  })

  it.each([
    ['same version', () => Promise.resolve(Response.json({ enabled: false, version: 4 }))],
    ['older version', () => Promise.resolve(Response.json({ enabled: false, version: 3 }))],
    ['out-of-range version', () => Promise.resolve(Response.json({ enabled: false, version: 2_147_483_648 }))],
    ['malformed choice', () => Promise.resolve(Response.json({ enabled: 'false', version: 5 }))],
    ['unsuccessful read', () => Promise.resolve(Response.json({ enabled: false, version: 5 }, { status: 500 }))],
    ['failed read', () => Promise.reject(new TypeError('Fixture read failed'))],
  ] as const)('leaves the view uncertain after a %s', async (_case, readBack) => {
    const { fixture, request } = await startConsent(true)
    request.mockRejectedValueOnce(new TypeError('Fixture response dropped')).mockImplementationOnce(readBack)
    const previousControl = fixture.control()
    previousControl.onClick()

    await vi.waitFor(() => expect(fixture.markup()).toContain('Could not confirm the saved choice'))
    expect(fixture.control()).toMatchObject({ 'aria-checked': true, disabled: true })
    expect(fixture.markup()).not.toContain('Your saved setting was not changed')
    fixture.control().onClick()
    previousControl.onClick()
    expect(request).toHaveBeenNthCalledWith(3, endpoint, { cache: 'no-store' })
    expect(request).toHaveBeenCalledTimes(3)
    language.value = 'zh'
    expect(fixture.markup()).toContain('无法确认保存结果')
  })

  it('permits a new choice only after a fresh read of an uncertain setting', async () => {
    const { fixture, request } = await startConsent(true)
    request.mockRejectedValueOnce(new TypeError('Fixture response dropped'))
      .mockResolvedValueOnce(Response.json({ enabled: true, version: 4 }))
      .mockResolvedValueOnce(Response.json({ enabled: false, version: 5 }))
    fixture.control().onClick()
    await vi.waitFor(() => expect(fixture.control().disabled).toBe(true))
    await vi.waitFor(() => expect(fixture.markup()).toContain('Could not confirm the saved choice'))

    fixture.reread()
    await vi.waitFor(() => expect(fixture.control()).toMatchObject({ 'aria-checked': false, disabled: false }))
    expect(request).toHaveBeenNthCalledWith(4, endpoint, { cache: 'no-store' })
    request.mockResolvedValueOnce(Response.json({ enabled: true, version: 6 }))
    fixture.control().onClick()
    await vi.waitFor(() => expect(fixture.markup()).toContain('Your choice has been saved'))
    expect(request).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ enabled: true, expectedVersion: 5 }),
    }))
    expect(request).toHaveBeenCalledTimes(5)
  })

  it('does not apply an obsolete recovery response after a newer read', async () => {
    const { fixture, request } = await startConsent(false)
    let release!: (response: Response) => void
    const lateRead = new Promise<Response>(resolve => { release = resolve })
    request.mockRejectedValueOnce(new TypeError('Fixture response dropped')).mockReturnValueOnce(lateRead)
    fixture.control().onClick()
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))

    request.mockResolvedValueOnce(Response.json({ enabled: false, version: 6 }))
    fixture.reread()
    await vi.waitFor(() => expect(fixture.control().disabled).toBe(false))
    const stale = Response.json({ enabled: true, version: 5 })
    const parsed = vi.spyOn(stale, 'json')
    release(stale)
    await vi.waitFor(() => expect(parsed).toHaveBeenCalledOnce())
    await new Promise<void>(resolve => setImmediate(resolve))

    expect(fixture.control()).toMatchObject({ 'aria-checked': false, disabled: false })
    expect(fixture.markup()).not.toContain('The current saved choice has been confirmed')
    expect(request).toHaveBeenCalledTimes(4)
  })

  it.each([
    [200, { enabled: true, version: 5 }, 'Your choice has been saved', true, false],
    [409, { error: 'VERSION_CONFLICT', enabled: false, version: 6 }, 'This choice changed in another tab', false, false],
    [409, { error: 'VERSION_EXHAUSTED', enabled: false, version: 2_147_483_647 }, 'This setting can no longer be changed', false, true],
  ] as const)('keeps the existing %i acknowledgement flow for %s', async (status, body, notice, enabled, disabled) => {
    const { fixture, request } = await startConsent(false)
    request.mockResolvedValueOnce(Response.json(body, { status }))
    fixture.control().onClick()

    await vi.waitFor(() => expect(fixture.markup()).toContain(notice))
    expect(fixture.control()).toMatchObject({ 'aria-checked': enabled, disabled })
    expect(request).toHaveBeenCalledTimes(2)
  })
})

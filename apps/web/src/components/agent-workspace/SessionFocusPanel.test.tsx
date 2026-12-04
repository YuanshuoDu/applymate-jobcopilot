import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formAnswerDraftKey, needsApplicationFillRetryPolling, RetryApplicationFillButton, SessionFocusPanel, startApplicationFillRetryPolling, useApplicationOutcomeReconnect } from './SessionFocusPanel'
import type { AgentSessionDetail } from './session-view-model'
import type { TimelineConnection } from './v2/timeline-reducer'

const mocks = vi.hoisted(() => ({ useApi: vi.fn(), formQuestionFields: vi.fn() }))
vi.mock('@/lib/hooks', () => ({ useApi: mocks.useApi }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key, lang: 'en' }) }))
vi.mock('@/lib/agent/application-task-input', () => ({ formQuestionFields: mocks.formQuestionFields }))

type ApplicationTask = {
  id: string
  status: string
  checkpoint: string | null
  error: string | null
  question: unknown
  submissionEvidence?: unknown
  accountingStatus?: unknown
  job: { company: string; role: string }
}

function installSession(applicationTasks: ApplicationTask[], retryTasks?: Array<{ id: string; cancelledFillRetryReady: boolean }>, retryLoading = false, overrides: Partial<AgentSessionDetail> = {}, reviewedTasks: Array<{ id: string; reviewedFillDelivery: string }> = []) {
  const session = {
    id: 'session_1', goal: 'Fill application', status: 'completed', source: 'user', memorySummary: '',
    qualityScore: null, currentTaskId: null, createdAt: '2026-10-15T10:00:00.000Z', updatedAt: '2026-10-15T10:00:00.000Z', completedAt: null,
    tasks: [], approvals: [], applicationTasks, execution: null, questions: [], ...overrides,
  } as unknown as AgentSessionDetail
  const readiness = retryTasks ?? applicationTasks.map(item => ({ id: item.id, cancelledFillRetryReady: true }))
  mocks.useApi.mockImplementation((url: string) => url.includes('projection=cancelled-fill-retry')
    ? { data: retryLoading ? null : { tasks: readiness }, loading: retryLoading, error: null, refetch: vi.fn() }
    : url.includes('projection=reviewed-fill-delivery')
      ? { data: { tasks: reviewedTasks }, loading: false, error: null, refetch: vi.fn() }
      : { data: { session }, loading: false, error: null, refetch: vi.fn() })
}

const reviewApproval = { id: 'reviewed-application-review:turn_1', type: 'review_application', status: 'approved', title: 'Review', createdAt: '2026-10-15T10:00:00.000Z' }

function task(status = 'cancelled', checkpoint: string | null = 'cancelled_by_user'): ApplicationTask {
  return { id: 'application_1', status, checkpoint, error: null, question: null, job: { company: 'Example', role: 'Engineer' } }
}

describe('SessionFocusPanel application fill retry', () => {
  beforeEach(() => {
    mocks.useApi.mockReset()
    mocks.formQuestionFields.mockReset().mockReturnValue([])
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks() })

  it('renders incomplete Session detail without starting reviewed Fill polling', () => {
    installSession([], undefined, false, { applicationTasks: undefined, approvals: undefined })
    expect(() => renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)).not.toThrow()
    const delivery = mocks.useApi.mock.calls.find(([url]) => typeof url === 'string' && url.includes('projection=reviewed-fill-delivery'))
    expect(delivery?.[1]).toMatchObject({ enabled: false })
  })

  it('polls while any retryable TaskGraph fill checkpoint is not ready', () => {
    expect(needsApplicationFillRetryPolling([task()], [], false)).toBe(true)
    expect(needsApplicationFillRetryPolling([task()], [{ id: 'application_1', cancelledFillRetryReady: true }], false)).toBe(false)
    expect(needsApplicationFillRetryPolling([task()], undefined, true)).toBe(false)
    expect(needsApplicationFillRetryPolling([task('cancelled', 'turn_stopped_before_submit')], [], false)).toBe(true)
    expect(needsApplicationFillRetryPolling([task('failed', 'fill_prestart_failed')], [], false)).toBe(true)
    expect(needsApplicationFillRetryPolling([task('failed', 'worker_failed')], [], false)).toBe(false)
  })

  it('cleans up the readiness poll and does not poll when disabled', () => {
    vi.useFakeTimers()
    const refresh = vi.fn()
    const stop = startApplicationFillRetryPolling(true, refresh)
    vi.advanceTimersByTime(20_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    stop()
    vi.advanceTimersByTime(20_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    const stopDisabled = startApplicationFillRetryPolling(false, refresh)
    vi.advanceTimersByTime(20_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    stopDisabled()
  })

  it('refreshes only the connected session detail after losing a prior connection', () => {
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const pendingEffects: React.EffectCallback[] = []
    vi.spyOn(React, 'useEffect').mockImplementation(effect => { pendingEffects.push(effect) })
    const previous: React.RefObject<{ sessionId: string | null; phase: TimelineConnection }> = {
      current: { sessionId: null, phase: 'idle' },
    }
    vi.spyOn(React, 'useRef').mockReturnValue(previous)
    const refreshA = vi.fn(), refreshB = vi.fn(), reviewedA = vi.fn(), reviewedB = vi.fn()
    mocks.useApi.mockImplementation((url: string) => ({
      data: null, loading: false, error: null, refetch: url.includes('projection=reviewed-fill-delivery')
        ? url.endsWith('sessionId=session_a') ? reviewedA : reviewedB : url.endsWith('/session_a') ? refreshA : refreshB,
    }))
    renderToStaticMarkup(<><SessionFocusPanel sessionId="session_a" /><SessionFocusPanel sessionId="session_b" /></>)
    const cleanups = pendingEffects.splice(0).map(effect => effect())
    function TimelineConnectionFixture({ sessionId, connection }: { sessionId: string | null; connection: TimelineConnection }) {
      useApplicationOutcomeReconnect(sessionId, connection)
      return null
    }
    const signal = (sessionId: string | null, connection: TimelineConnection) => {
      renderToStaticMarkup(<TimelineConnectionFixture sessionId={sessionId} connection={connection} />)
      for (const effect of pendingEffects.splice(0)) effect()
    }
    try {
      signal('session_a', 'idle')
      signal('session_a', 'reconnecting')
      signal('session_a', 'connected')
      expect(refreshA).not.toHaveBeenCalled()
      expect(refreshB).not.toHaveBeenCalled()

      signal('session_a', 'reconnecting')
      signal('session_a', 'connected')
      signal('session_a', 'connected')
      expect(refreshA).toHaveBeenCalledOnce()
      expect(refreshB).not.toHaveBeenCalled()
      expect(reviewedA).not.toHaveBeenCalled()
      expect(reviewedB).not.toHaveBeenCalled()

      signal('session_a', 'reconnecting')
      signal(null, 'idle')
      signal('session_b', 'reconnecting')
      signal('session_b', 'connected')
      expect(refreshA).toHaveBeenCalledOnce()
      expect(refreshB).not.toHaveBeenCalled()
    } finally { cleanups.forEach(cleanup => { if (cleanup) cleanup() }) }
  })

  it('shows the scoped approved delivery as waiting without adding an action', () => {
    installSession([task('waiting_for_user', 'materials_ready')], undefined, false, { approvals: [reviewApproval] }, [{ id: 'application_1', reviewedFillDelivery: 'pending' }])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('Approved. Waiting to start form fill.')
    expect(html).not.toContain('Retry form fill')
    expect(mocks.useApi).toHaveBeenCalledWith('/api/agent/application-tasks?projection=reviewed-fill-delivery&sessionId=session_1', { cache: false, latestOnly: true, enabled: true })
  })

  it('keeps reviewed delivery, submitted evidence and pending accounting on their own tasks', () => {
    const submitted = { visible: true, availability: 'available', workerReport: 'submitted', localRecord: 'recorded', employerReceipt: 'unverified' }
    installSession([
      { ...task('waiting_for_user', 'materials_ready'), id: 'reviewed', job: { company: 'Review Company', role: 'Engineer' } },
      { ...task('submitted', 'submission_verified'), id: 'submitted', job: { company: 'Submitted Company', role: 'Designer' },
        submissionEvidence: submitted, accountingStatus: 'pending' },
    ], undefined, false, { approvals: [reviewApproval] }, [{ id: 'reviewed', reviewedFillDelivery: 'pending' }])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    const review = html.indexOf('Review Company'), pending = html.indexOf('Approved. Waiting to start form fill.')
    const submission = html.indexOf('Submitted Company'), recorded = html.indexOf('System recorded a submission')
    const accounting = html.indexOf('The model step was interrupted. Model usage is awaiting reconciliation.')
    expect(review).toBeGreaterThanOrEqual(0)
    expect(pending).toBeGreaterThan(review)
    expect(submission).toBeGreaterThan(pending)
    expect(recorded).toBeGreaterThan(submission)
    expect(accounting).toBeGreaterThan(recorded)
    expect(html.match(/Approved\. Waiting to start form fill\./g)).toHaveLength(1)
    expect(html.match(/Model usage is awaiting reconciliation/g)).toHaveLength(1)
    expect(html).toContain('Not verified')
  })

  it('shows a fixed unavailable message for the exact reviewed task without adding an action', () => {
    installSession([task('waiting_for_user', 'materials_ready')], undefined, false, { approvals: [reviewApproval] }, [{ id: 'application_1', reviewedFillDelivery: 'unavailable' }])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('Reviewed form fill is unavailable.')
    expect(html).not.toContain('Approved. Waiting to start form fill.')
    expect(html).not.toContain('Retry form fill')
  })

  it.each([
    { ...reviewApproval, status: 'pending' },
    { ...reviewApproval, status: 'rejected' },
    { ...reviewApproval, type: 'submit_application' },
    { ...reviewApproval, id: 'reviewed-application-review:' },
    { ...reviewApproval, id: 'reviewed-application-review:bad turn' },
    { ...reviewApproval, id: 'other-approval' },
  ])('does not read delivery for an unapproved or malformed review hint', approval => {
    installSession([task('waiting_for_user', 'materials_ready')], undefined, false, { approvals: [approval] }, [{ id: 'application_1', reviewedFillDelivery: 'pending' }])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).not.toContain('Approved. Waiting to start form fill.')
    expect(mocks.useApi).toHaveBeenCalledWith(expect.stringContaining('projection=reviewed-fill-delivery'), { cache: false, latestOnly: true, enabled: false })
  })

  it('never refetches delivery while disabled, even after a session change event', () => {
    vi.useFakeTimers()
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const effects: React.EffectCallback[] = []
    vi.spyOn(React, 'useEffect').mockImplementation(effect => { effects.push(effect) })
    installSession([task('waiting_for_user', 'materials_ready')], undefined, false, { approvals: [{ ...reviewApproval, status: 'pending' }] })
    const original = mocks.useApi.getMockImplementation()!
    const deliveryRefresh = vi.fn()
    mocks.useApi.mockImplementation((url: string, ...args: unknown[]) => ({ ...original(url, ...args),
      refetch: url.includes('projection=reviewed-fill-delivery') ? deliveryRefresh : vi.fn() }))
    renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    const cleanup = effects.splice(0).map(effect => effect())
    events.dispatchEvent(new Event('applymate:sessions-changed'))
    vi.advanceTimersByTime(20_000)
    expect(deliveryRefresh).not.toHaveBeenCalled()
    cleanup.forEach(stop => { if (stop) stop() })
  })

  it('starts on an approved hint, then stops refetching when it is removed', () => {
    vi.useFakeTimers()
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    const effects: React.EffectCallback[] = []
    vi.spyOn(React, 'useEffect').mockImplementation(effect => { effects.push(effect) })
    const deliveryRefresh = vi.fn()
    const mount = (approvals: AgentSessionDetail['approvals']) => {
      installSession([task('waiting_for_user', 'materials_ready')], undefined, false, { approvals })
      const original = mocks.useApi.getMockImplementation()!
      mocks.useApi.mockImplementation((url: string, ...args: unknown[]) => ({ ...original(url, ...args),
        refetch: url.includes('projection=reviewed-fill-delivery') ? deliveryRefresh : vi.fn() }))
      renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
      return effects.splice(0).map(effect => effect())
    }
    const stop = (callbacks: Array<void | (() => void)>) => callbacks.forEach(callback => { if (callback) callback() })
    let cleanup = mount([])
    events.dispatchEvent(new Event('applymate:sessions-changed'))
    vi.advanceTimersByTime(10_000)
    expect(deliveryRefresh).not.toHaveBeenCalled()
    stop(cleanup)
    cleanup = mount([reviewApproval])
    events.dispatchEvent(new Event('applymate:sessions-changed'))
    vi.advanceTimersByTime(10_000)
    expect(deliveryRefresh).toHaveBeenCalledTimes(2)
    stop(cleanup)
    cleanup = mount([{ ...reviewApproval, status: 'rejected' }])
    events.dispatchEvent(new Event('applymate:sessions-changed'))
    vi.advanceTimersByTime(10_000)
    expect(deliveryRefresh).toHaveBeenCalledTimes(2)
    stop(cleanup)
  })

  it('does not request the delivery proof when no task is waiting for reviewed materials', () => {
    installSession([task('filling', 'taskgraph_fill_queued')])
    renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(mocks.useApi).toHaveBeenCalledWith('/api/agent/application-tasks?projection=reviewed-fill-delivery&sessionId=session_1', { cache: false, latestOnly: true, enabled: false })
  })

  it.each([
    ['no status', 'waiting_for_user', 'materials_ready', []],
    ['other task', 'waiting_for_user', 'materials_ready', [{ id: 'other', reviewedFillDelivery: 'pending' }]],
    ['unknown value', 'waiting_for_user', 'materials_ready', [{ id: 'application_1', reviewedFillDelivery: 'other' }]],
    ['duplicate identity', 'waiting_for_user', 'materials_ready', [{ id: 'application_1', reviewedFillDelivery: 'pending' }, { id: 'application_1', reviewedFillDelivery: 'unavailable' }]],
    ['unavailable for another task', 'waiting_for_user', 'materials_ready', [{ id: 'other', reviewedFillDelivery: 'unavailable' }]],
    ['unavailable after start', 'filling', 'taskgraph_fill_queued', [{ id: 'application_1', reviewedFillDelivery: 'unavailable' }]],
    ['started', 'filling', 'taskgraph_fill_queued', [{ id: 'application_1', reviewedFillDelivery: 'pending' }]],
    ['different checkpoint', 'waiting_for_user', 'form_answer_required', [{ id: 'application_1', reviewedFillDelivery: 'pending' }]],
    ['cancelled', 'cancelled', 'cancelled_by_user', [{ id: 'application_1', reviewedFillDelivery: 'pending' }]],
  ] as const)('does not show a stale or unrelated reviewed delivery: %s', (_label, status, checkpoint, rows) => {
    installSession([task(status, checkpoint)], undefined, false, { approvals: [reviewApproval] }, [...rows])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).not.toContain('Approved. Waiting to start form fill.')
    expect(html).not.toContain('Reviewed form fill is unavailable.')
  })

  it.each([
    { label: 'before proof', rows: [] },
    { label: 'after proof', rows: [{ id: 'application_1', reviewedFillDelivery: 'pending' }] },
    { label: 'when unavailable', rows: [{ id: 'application_1', reviewedFillDelivery: 'unavailable' }] },
  ])('polls a materials-ready task $label and stops on cleanup', ({ rows: reviewedTasks }) => {
    vi.useFakeTimers()
    vi.stubGlobal('window', new EventTarget())
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const effects: React.EffectCallback[] = []
    vi.spyOn(React, 'useEffect').mockImplementation(effect => { effects.push(effect) })
    installSession([task('waiting_for_user', 'materials_ready')], undefined, false, { approvals: [reviewApproval] }, reviewedTasks)
    const original = mocks.useApi.getMockImplementation()!
    const sessionRefresh = vi.fn(), deliveryRefresh = vi.fn()
    mocks.useApi.mockImplementation((url: string, ...args: unknown[]) => ({ ...original(url, ...args),
      refetch: url.includes('projection=reviewed-fill-delivery') ? deliveryRefresh : sessionRefresh }))
    renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    const cleanup = effects.splice(0).map(effect => effect())
    vi.advanceTimersByTime(20_000)
    expect(sessionRefresh).toHaveBeenCalledTimes(2)
    expect(deliveryRefresh).toHaveBeenCalledTimes(2)
    cleanup.forEach(stop => { if (stop) stop() })
    installSession([task('waiting_for_user', 'materials_ready')], undefined, false, { id: 'session_2' })
    renderToStaticMarkup(<SessionFocusPanel sessionId="session_2" />)
    const newCleanup = effects.splice(0).map(effect => effect())
    vi.advanceTimersByTime(20_000)
    expect(sessionRefresh).toHaveBeenCalledTimes(2)
    expect(deliveryRefresh).toHaveBeenCalledTimes(2)
    expect(fetchMock).not.toHaveBeenCalled()
    newCleanup.forEach(stop => { if (stop) stop() })
  })

  it.each([
    ['submitted', 'submission_verified', false],
    ['waiting_for_user', 'submission_uncertain', true],
    ['waiting_for_user', 'user_takeover', false],
  ] as const)('uses the exact current detail to display %s/%s and its recovery eligibility', (status, checkpoint, recovery) => {
    installSession([task(status, checkpoint)])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(mocks.useApi).toHaveBeenCalledWith('/api/agent/sessions/session_1', { cache: false, latestOnly: true })
    if (checkpoint === 'submission_verified') {
      expect(html).not.toContain(checkpoint)
      expect(html).toContain('Unknown')
    } else expect(html).toContain(checkpoint)
    expect(html.includes('data-submission-recovery="true"')).toBe(recovery)
  })

  it('ignores a mismatched session detail even when it contains a recoverable application', () => {
    installSession([task('waiting_for_user', 'submission_uncertain')], undefined, false, { id: 'old_session' })
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).not.toContain('submission_uncertain')
    expect(html).not.toContain('data-submission-recovery')
  })

  it('displays the scoped submission evidence beside its own application only', () => {
    installSession([{ ...task('submitted', 'submission_verified'), submissionEvidence: {
      visible: true, availability: 'available', workerReport: 'submitted', localRecord: 'recorded', employerReceipt: 'unverified',
    } }, { ...task('waiting_for_user', 'submission_uncertain'), id: 'other', job: { company: 'Other', role: 'Designer' },
      submissionEvidence: { visible: true, availability: 'unknown', workerReport: 'unknown', localRecord: 'unknown', employerReceipt: 'unverified' } }])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('System recorded a submission')
    expect(html).toContain('Not verified')
    expect(html).toContain('Unknown')
    expect(html).toContain('Confirm and start fresh fill for review')
    expect(html.indexOf('System recorded a submission')).toBeLessThan(html.indexOf('Other'))
    expect(html).not.toContain('submission_verified')
  })

  it('displays accounting pending only alongside its own verified submission', () => {
    const submitted = { visible: true, availability: 'available', workerReport: 'submitted', localRecord: 'recorded', employerReceipt: 'unverified' }
    installSession([{ ...task('submitted', 'submission_verified'), submissionEvidence: submitted, accountingStatus: 'pending' },
      { ...task('submitted', 'submission_verified'), id: 'other', job: { company: 'Other', role: 'Designer' }, submissionEvidence: submitted }])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    const pending = 'The model step was interrupted. Model usage is awaiting reconciliation.'
    expect(html.split(pending)).toHaveLength(2)
    expect(html.indexOf(pending)).toBeLessThan(html.indexOf('Other'))
    expect(html.match(/Not verified/g)).toHaveLength(2)
  })

  it.each([
    undefined,
    { visible: false, availability: 'unknown', workerReport: 'unknown', localRecord: 'unknown', employerReceipt: 'unverified' },
    { visible: true, availability: 'unknown', workerReport: 'unknown', localRecord: 'unknown', employerReceipt: 'unverified' },
    { visible: true, availability: 'unavailable', workerReport: 'unknown', localRecord: 'unknown', employerReceipt: 'unverified' },
    { visible: true, availability: 'available', workerReport: 'submitted', localRecord: 'recorded', employerReceipt: 'confirmed' },
  ])('does not present a raw submitted claim as confirmed with incomplete evidence', submissionEvidence => {
    installSession([{ ...task('submitted', 'submission_verified'), submissionEvidence }])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('Unknown')
    expect(html).not.toContain('submission_verified')
    expect(html).not.toContain('submitted')
    expect(html).not.toContain('System recorded a submission')
  })

  it('keeps an unrelated status when the old checkpoint claims submission', () => {
    installSession([task('failed', 'submission_verified')])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('failed')
    expect(html).not.toContain('submission_verified')
    expect(html).toContain('Unknown')
  })

  it.each([
    ['read is loading', [{ id: 'application_1', cancelledFillRetryReady: true }], true],
    ['read is missing the task', [], false],
    ['server says not ready', [{ id: 'application_1', cancelledFillRetryReady: false }], false],
  ])('hides retry while readiness %s', (_state, retryTasks, retryLoading) => {
    installSession([task()], retryTasks, retryLoading)

    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)

    expect(html).not.toContain('Retry form fill')
    expect(mocks.useApi).toHaveBeenCalledWith(expect.stringContaining('projection=cancelled-fill-retry'), { cache: false, enabled: true })
  })

  it('does not request retry readiness when the session has no retryable application fill', () => {
    installSession([task('failed', 'worker_failed')])

    renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)

    expect(mocks.useApi).toHaveBeenCalledWith(expect.stringContaining('projection=cancelled-fill-retry'), { cache: false, enabled: false })
  })

  it.each([
    ['cancelled', 'cancelled_by_user'],
    ['cancelled', 'turn_stopped_before_submit'],
    ['failed', 'fill_prestart_failed'],
    ['failed', 'taskgraph_fill_failed'],
  ])('shows the retry button for %s / %s', (status, checkpoint) => {
    installSession([task(status, checkpoint)])
    expect(renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)).toContain('Retry form fill')
  })

  it.each([
    ['cancelled', 'worker_failed'],
    ['failed', 'cancelled_by_user'],
    ['failed', 'fill_outcome_uncertain'],
    ['waiting_for_user', 'fill_outcome_uncertain'],
    ['filling', 'taskgraph_fill_queued'],
  ])('hides the retry button for unsupported %s / %s states', (status, checkpoint) => {
    installSession([task(status, checkpoint)])
    expect(renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)).not.toContain('Retry form fill')
  })

  it('shows submission recovery only for the uncertain waiting task', () => {
    installSession([task('waiting_for_user', 'submission_uncertain')])
    expect(renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)).toContain('Confirm and start fresh fill for review')
  })

  it.each([
    ['waiting_for_user', 'form_answer_required'],
    ['filling', 'submission_uncertain'],
    ['failed', 'submission_uncertain'],
  ])('hides submission recovery for other %s / %s states', (status, checkpoint) => {
    installSession([task(status, checkpoint)])
    expect(renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)).not.toContain('Confirm and start fresh fill for review')
  })

  it('posts one explicit retry and refreshes only after success', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 })
    const randomUUID = vi.fn().mockReturnValue('retry_request_12345678')
    const dispatchEvent = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('crypto', { randomUUID })
    vi.stubGlobal('window', { dispatchEvent })
    const element = RetryApplicationFillButton({ sessionId: 'session_1', taskId: 'application_1' }) as React.ReactElement<{ children: React.ReactNode }>
    const [button, alert] = React.Children.toArray(element.props.children) as React.ReactElement[]
    await (button!.props as { onClick: (event: React.MouseEvent<HTMLButtonElement>) => Promise<void> }).onClick({ currentTarget: { nextElementSibling: { textContent: '' } } } as unknown as React.MouseEvent<HTMLButtonElement>)

    expect(randomUUID).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/sessions/session_1/actions', expect.objectContaining({
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'retry_application_fill', applicationTaskId: 'application_1', requestId: 'retry_request_12345678' }),
    }))
    expect((alert!.props as { role?: string; 'aria-live'?: string })).toMatchObject({ role: 'alert', 'aria-live': 'assertive' })
    expect(dispatchEvent).toHaveBeenCalledOnce()
  })

  it.each([
    ['server rejection', async () => ({ ok: false, status: 409 }), 'Retry rejected by the server (HTTP 409). Refresh and try again.'],
    ['network failure', async () => { throw new Error('offline') }, 'Could not retry the form fill. Check your connection and try again.'],
  ])('announces %s in the alert region without dispatching success', async (_reason, respond, expectedMessage) => {
    const fetchMock = vi.fn().mockImplementation(respond)
    const dispatchEvent = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('crypto', { randomUUID: vi.fn().mockReturnValue('retry_request_12345678') })
    vi.stubGlobal('window', { dispatchEvent })
    const element = RetryApplicationFillButton({ sessionId: 'session_1', taskId: 'application_1' }) as React.ReactElement<{ children: React.ReactNode }>
    const [button, alert] = React.Children.toArray(element.props.children) as React.ReactElement[]
    const feedback = { textContent: '' }
    await (button!.props as { onClick: (event: React.MouseEvent<HTMLButtonElement>) => Promise<void> }).onClick({ currentTarget: { nextElementSibling: feedback } } as unknown as React.MouseEvent<HTMLButtonElement>)

    expect((alert!.props as { role?: string; 'aria-live'?: string })).toMatchObject({ role: 'alert', 'aria-live': 'assertive' })
    expect(feedback.textContent).toBe(expectedMessage)
    expect(dispatchEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['cancelled', 'cancelled_by_user'],
    ['cancelled', 'turn_stopped_before_submit'],
    ['failed', 'fill_prestart_failed'],
    ['failed', 'taskgraph_fill_failed'],
  ])('does not dispatch retry while rendering %s / %s', (status, checkpoint) => {
    const fetchMock = vi.fn()
    const randomUUID = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('crypto', { randomUUID })
    installSession([task(status, checkpoint)])

    expect(renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)).toContain('Retry form fill')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(randomUUID).not.toHaveBeenCalled()
  })

  it('uses stable field keys for answers and safe labels for display', () => {
    const validKey = `form-answer-v2-${'a'.repeat(64)}`
    mocks.formQuestionFields.mockReturnValue([{ key: validKey, label: 'Work authorization' }, { key: null, label: 'Unmapped field' }])
    installSession([{ ...task('waiting_for_user', 'form_answer_required'), question: { waitId: 'wait_1' } }])

    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)

    expect(html).toContain(`name="${validKey}"`)
    expect(html).toContain('placeholder="Work authorization"')
    expect(html).toContain('Unmapped field')
    expect(html).not.toContain('name="Unmapped field"')
    expect(formAnswerDraftKey('application_1', 'wait_1', validKey)).toBe(`application_1:wait_1:${validKey}`)
  })

  it('does not show a wall of empty sections or query a session before one is selected', () => {
    expect(renderToStaticMarkup(<SessionFocusPanel sessionId={null} />)).toBe('')
    expect(mocks.useApi).not.toHaveBeenCalled()
    installSession([])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toBe('')
    expect(html).not.toContain('agent.noTaskRecords')
    expect(html).not.toContain('agent.noPendingApprovals')
    expect(html).not.toContain('agent.noApplicationTasks')
    expect(html).not.toContain('agent.noExecution')
    expect(html).not.toContain('agent.noQuestions')
    expect(html).not.toContain('agent.sessionQuality')
  })

  it('keeps pending answers, approvals, application recovery and execution controls directly visible', () => {
    installSession([task('waiting_for_user', 'submission_uncertain')], undefined, false, {
      execution: { id: 'execution_1', status: 'running', checkpoint: 'filling', error: null, attemptCount: 1 },
      approvals: [{ id: 'approval_1', title: 'Review application', status: 'pending', type: 'submit', createdAt: '2026-10-15T10:00:00.000Z' }],
      questions: [{ id: 'question_1', stage: 'Prepare', question: 'Can you work in Ireland?', pending: true, options: [{ label: 'Yes, authorised', value: 'yes' }] }],
    })
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('Review application')
    expect(html).toContain('Yes, authorised')
    expect(html).toContain('Confirm and start fresh fill for review')
    expect(html).toContain('agent.cancelRun')
    expect(html).not.toContain('Session session_1')
    expect(html).not.toContain('<details')
  })

  it('does not hide a pending application recovery after five historical applications', () => {
    installSession([
      ...Array.from({ length: 5 }, (_, index) => ({ ...task('submitted', null), id: `done_${index}` })),
      task('waiting_for_user', 'submission_uncertain'),
    ])
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('Confirm and start fresh fill for review')
  })

  it('removes duplicate task history, session metadata and quality without turning answered questions into actions', () => {
    installSession([], undefined, false, {
      tasks: [{ id: 'task_1', role: 'scout', taskType: 'discovery', goal: 'Find roles', status: 'completed', confidence: 0.9, failureReason: null, createdAt: '2026-10-15', updatedAt: '2026-10-15' }],
      questions: [{ id: 'question_1', stage: 'Prepare', question: 'Previously answered', answered: true, options: [{ label: 'Answer again', value: 'yes' }] }],
      qualityScore: 98,
    })
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('Answered · read-only')
    expect(html).not.toContain('Answer again')
    expect(html).not.toContain('Find roles')
    expect(html).not.toContain('agent.sessionQuality')
    expect(html).not.toContain('98%')
    expect(html).not.toContain('Session session_1')
    expect(html).not.toContain('2026-10-15')
    expect(html).not.toContain('data-agent-session-details')
  })

  it('retains actual artifacts and unknown outcome evidence without nominal budget or compaction summaries', () => {
    installSession([], undefined, false, {
      artifacts: [{ id: 'artifact_1', title: 'Draft cover letter', type: 'cover_letter', version: 2, hash: 'verified-hash', stale: true, staleReason: 'Job requirements changed.' }],
      budget: { used: 20, limit: 100, unit: 'tokens' },
      compaction: { status: 'completed', beforeTokens: 1000, afterTokens: 500 },
      uncertain: [{ id: 'evidence_1', label: 'Application receipt', detail: 'Submission outcome is still unknown.' }],
    })
    const html = renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)
    expect(html).toContain('Draft cover letter')
    expect(html).toContain('Job requirements changed.')
    expect(html).toContain('Application receipt')
    expect(html).toContain('Submission outcome is still unknown.')
    expect(html).not.toContain('Cost and confidence')
    expect(html).not.toContain('Budget')
    expect(html).not.toContain('Compaction')
  })

  it.each([
    [{ used: 80, limit: 100, unit: 'tokens' }, 'Near limit'],
    [{ used: 100, limit: 100, unit: 'tokens' }, 'Budget exhausted'],
    [{ used: 20, limit: 100, warning: 'This run needs a higher budget to finish.' }, 'This run needs a higher budget to finish.'],
  ])('keeps actionable budget feedback visible for %j', (budget, expected) => {
    installSession([], undefined, false, { budget })
    expect(renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" />)).toContain(expected)
  })

  it.each([
    ['uncertain submission on a completed session', [task('waiting_for_user', 'submission_uncertain')], {}],
    ['unknown application outcome', [task('unknown', null)], {}],
    ['failed application', [task('failed', 'worker_failed')], {}],
    ['retryable cancelled fill', [task()], {}],
    ['pending approval', [], { approvals: [{ id: 'approval_1', title: 'Review', status: 'pending', type: 'submit', createdAt: '2026-10-15' }] }],
    ['unanswered question', [], { questions: [{ id: 'question_1', stage: 'Prepare', question: 'Authorised?', options: [], answered: false, pending: true }] }],
    ['uncertain answer state', [], { questions: [{ id: 'question_1', stage: 'Prepare', question: 'Authorised?', options: [], answered: false, pending: false, answerAvailable: false }] }],
    ['uncertain evidence', [], { uncertain: [{ id: 'evidence_1', label: 'Submission result', detail: 'No receipt available' }] }],
    ['near-limit budget', [], { budget: { used: 80, limit: 100 } }],
    ['exhausted budget', [], { budget: { used: 100, limit: 100 } }],
    ['explicit budget warning', [], { budget: { used: 20, limit: 100, warning: 'Increase the limit to finish.' } }],
  ] as Array<[string, ApplicationTask[], Partial<AgentSessionDetail>]>)('reports attention for %s regardless of session completion', (_label, applicationTasks, overrides) => {
    installSession(applicationTasks, undefined, false, { status: 'completed', ...overrides })
    const onAttentionChange = vi.fn()
    const effects: Array<{ effect: React.EffectCallback; dependencies: React.DependencyList | undefined }> = []
    vi.spyOn(React, 'useEffect').mockImplementation((effect, dependencies) => { effects.push({ effect, dependencies }) })
    renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" onAttentionChange={onAttentionChange} />)
    const notification = effects.find(entry => entry.dependencies?.includes(onAttentionChange))
    expect(notification).toBeDefined()
    notification!.effect()
    expect(onAttentionChange).toHaveBeenCalledWith('session_1', true)
  })

  it('clears attention for answered questions and uses stable effect dependencies across equivalent data refreshes', () => {
    const onAttentionChange = vi.fn()
    const effects: Array<{ effect: React.EffectCallback; dependencies: React.DependencyList | undefined }> = []
    vi.spyOn(React, 'useEffect').mockImplementation((effect, dependencies) => { effects.push({ effect, dependencies }) })
    for (let refresh = 0; refresh < 2; refresh += 1) {
      installSession([], undefined, false, { questions: [{ id: 'question_1', stage: 'Prepare', question: 'Authorised?', options: [], answered: false, pending: false, answerAvailable: true }] })
      renderToStaticMarkup(<SessionFocusPanel sessionId="session_1" onAttentionChange={onAttentionChange} />)
    }
    const notifications = effects.filter(entry => entry.dependencies?.includes(onAttentionChange))
    expect(notifications).toHaveLength(2)
    expect(notifications[0].dependencies).toEqual(notifications[1].dependencies)
    notifications[0].effect()
    expect(onAttentionChange).toHaveBeenCalledWith('session_1', false)
  })
})

import { describe, expect, it, vi } from 'vitest'

import { createQuestionHydrationPump, filterQuestionHydrationValues, hydrateFinalItemFromResponse, type FinalItemHydrationTarget } from './question-hydration'

function questionStub(questionId: string, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 'agent-harness.v2', id: `event-${questionId}`, sessionId: 'session-1', turnId: 'turn-1',
    itemId: `item-${questionId}`, taskId: null, type: 'item.started', actor: 'orchestrator', sequence: '1',
    payload: { itemId: `item-${questionId}`, waitKind: 'question', questionId, toolCallId: null }, ...overrides,
  }
}

function finalStub(overrides: Record<string, unknown> = {}) {
  const itemId = 'turn:turn-1:item:final:step-1'
  return {
    schemaVersion: 'agent-harness.v2', id: 'turn:turn-1:event:turn-completed', sessionId: 'session-1', turnId: 'turn-1',
    itemId, taskId: 'task-1', type: 'turn.completed', actor: 'orchestrator', sequence: '2',
    payload: { turnId: 'turn-1', taskId: 'task-1', finalItemId: itemId, usage: {} }, ...overrides,
  }
}

function finalItemDto(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 'agent-harness.v2', id: 'turn:turn-1:item:final:step-1', sessionId: 'session-1', turnId: 'turn-1',
    stepId: 'step-1', taskId: 'task-1', type: 'agent_message', status: 'completed', phase: 'final_answer', revision: 1,
    content: { text: 'Synthetic final answer.' }, startedAt: null, completedAt: '2026-09-03T00:00:00.000Z',
    createdAt: '2026-09-03T00:00:00.000Z', updatedAt: '2026-09-03T00:00:00.000Z', ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((next, fail) => { resolve = next; reject = fail })
  return { promise, resolve, reject }
}

describe('question hydration pump', () => {
  it('projects a strictly bound canonical final item before replay dispatch', async () => {
    const onProjection = vi.fn()
    const target = { itemId: 'turn:turn-1:item:final:step-1', turnId: 'turn-1' }
    const item = await hydrateFinalItemFromResponse([finalItemDto()], target, 'session-1', onProjection)
    expect(item).toMatchObject({ id: target.itemId, turnId: target.turnId, type: 'agent_message', status: 'completed', phase: 'final_answer' })
    expect(onProjection).toHaveBeenCalledOnce()
    expect(await hydrateFinalItemFromResponse([finalItemDto({ turnId: 'turn-2' })], target, 'session-1', onProjection)).toBeNull()
    expect(onProjection).toHaveBeenCalledOnce()
  })

  it('preserves only the closed Objective Tailor sidecar during final-item reconnect', async () => {
    const sidecar = { schemaVersion: 'agent-harness.v2.objective-tailor-final-outcomes.v1', slots: [
      { ordinal: 1, status: 'ready' }, { ordinal: 2, status: 'failed' },
    ] }
    const target = { itemId: 'turn:turn-1:item:final:step-1', turnId: 'turn-1' }
    const item = await hydrateFinalItemFromResponse([finalItemDto({ content: { text: 'Answer', objectiveTailorFinalOutcomes: sidecar } })], target, 'session-1')
    expect(item?.content).toEqual({ text: 'Answer', objectiveTailorFinalOutcomes: sidecar })
    const malformed = await hydrateFinalItemFromResponse([finalItemDto({ content: {
      text: 'Answer', objectiveTailorFinalOutcomes: { ...sidecar, privateProof: 'PRIVATE' },
    } })], target, 'session-1')
    expect(malformed?.content).toEqual({ text: 'Answer' })
  })

  it('reports only bounded booleans for an accepted target completion', async () => {
    const diagnostics = {
      matchesTarget: vi.fn((sessionId: unknown, turnId: unknown) => sessionId === 'session-1' && turnId === 'turn-1'),
      recordTurnCompleted: vi.fn(), recordFinalItemTarget: vi.fn(), recordFinalItemHydration: vi.fn(),
    }
    vi.stubGlobal('window', { __applymateFinalDiagnostics: diagnostics })
    try {
      const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate: vi.fn().mockResolvedValue(undefined),
        hydrateFinalItem: vi.fn().mockResolvedValue(undefined) })
      pump.request(finalStub())
      expect(diagnostics.recordFinalItemTarget).toHaveBeenCalledWith({
        targetSessionMatches: true, targetTurnMatches: true, actorMatches: true, sequencePresent: true, itemPresent: true,
        payloadRecord: true, payloadTurnMatches: true, payloadTaskMatches: true, finalItemMatchesEventItem: true, targetAccepted: true,
      })
      await Promise.resolve()
      const current = pump.current()
      if (current) await current
      expect(JSON.stringify(diagnostics.recordFinalItemTarget.mock.calls)).not.toContain('turn:turn-1')
    } finally { vi.unstubAllGlobals() }
  })

  it('coalesces synchronous stubs into one hydration and loops newly queued keys', async () => {
    const first = deferred<void>()
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(undefined)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate })

    pump.request(questionStub('one'))
    pump.request(questionStub('two'))
    await Promise.resolve()
    expect(hydrate).toHaveBeenCalledTimes(1)

    pump.request(questionStub('three'))
    first.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(hydrate).toHaveBeenCalledTimes(2)
    expect(hydrate.mock.calls[0]?.[0]).toEqual(['item-one', 'item-two'])
    expect(hydrate.mock.calls[1]?.[0]).toEqual(['item-three'])
  })

  it('resets queued and seen targets after a successful full snapshot without reviving stale work', async () => {
    const first = deferred<void>()
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(undefined)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate })

    pump.request(questionStub('old'))
    await Promise.resolve()
    const firstRun = pump.current()
    expect(hydrate).toHaveBeenCalledWith(['item-old'])

    pump.resetAfterSnapshot()
    pump.request(questionStub('new'))
    first.reject(new Error('stale targeted request failed'))
    if (firstRun) await firstRun
    pump.pump()
    await Promise.resolve()
    const nextRun = pump.current()
    if (nextRun) await nextRun

    expect(hydrate.mock.calls.map(([ids]) => ids)).toEqual([['item-old'], ['item-new']])

    const hydrateFinalItem = vi.fn<(target: FinalItemHydrationTarget) => Promise<void>>().mockResolvedValue(undefined)
    const finalHydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>().mockResolvedValue(undefined)
    const finalPump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate: finalHydrate, hydrateFinalItem })
    finalPump.request(finalStub())
    await Promise.resolve()
    const initialFinalRun = finalPump.current()
    if (initialFinalRun) await initialFinalRun
    expect(hydrateFinalItem).toHaveBeenCalledOnce()
    finalPump.resetAfterSnapshot()
    finalPump.request(finalStub({ sequence: '3' }))
    await Promise.resolve()
    const resetFinalRun = finalPump.current()
    if (resetFinalRun) await resetFinalRun
    expect(hydrateFinalItem).toHaveBeenCalledTimes(2)
    expect(hydrateFinalItem).toHaveBeenCalledWith({ itemId: 'turn:turn-1:item:final:step-1', turnId: 'turn-1' })
  })

  it('does not start or dispatch work after the stream signal is aborted', async () => {
    const controller = new AbortController()
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>().mockResolvedValue(undefined)
    const hydrateFinalItem = vi.fn<(target: FinalItemHydrationTarget) => Promise<void>>().mockResolvedValue(undefined)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', signal: controller.signal, hydrate, hydrateFinalItem })

    controller.abort()
    pump.request(questionStub('one'))
    pump.request(finalStub())
    pump.pump()
    await Promise.resolve()

    expect(hydrate).not.toHaveBeenCalled()
    expect(hydrateFinalItem).not.toHaveBeenCalled()
    expect(pump.current()).toBeNull()
  })

  it('rejects malformed or foreign stubs and filters foreign hydration values', () => {
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>().mockResolvedValue(undefined)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate })
    pump.request(questionStub('valid'))
    pump.request(questionStub('foreign', { sessionId: 'session-2' }))
    pump.request(questionStub('extra', { payload: { ...questionStub('extra').payload, extra: 'reject' } }))

    const local = { id: 'local', sessionId: 'session-1' }
    const foreign = { id: 'foreign', sessionId: 'session-2' }
    expect(filterQuestionHydrationValues([local, foreign, { id: 'legacy' }], 'session-1')).toEqual([local, { id: 'legacy' }])
  })

  it('schedules a colon-bearing final item once across a batch and later redelivery', async () => {
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>().mockResolvedValue(undefined)
    const hydrateFinalItem = vi.fn<(target: FinalItemHydrationTarget) => Promise<void>>().mockResolvedValue(undefined)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate, hydrateFinalItem })
    const target = { itemId: 'turn:turn-1:item:final:step-1', turnId: 'turn-1' }

    pump.request(finalStub())
    pump.request(finalStub())
    await Promise.resolve()
    const current = pump.current()
    if (current) await current
    pump.request(finalStub({ sequence: '3' }))
    await Promise.resolve()

    expect(hydrateFinalItem).toHaveBeenCalledTimes(1)
    expect(hydrateFinalItem).toHaveBeenCalledWith(target)
    expect(hydrate).not.toHaveBeenCalled()
  })

  it('ignores foreign, mismatched, malformed, and non-orchestrator completions', async () => {
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>().mockResolvedValue(undefined)
    const hydrateFinalItem = vi.fn<(target: FinalItemHydrationTarget) => Promise<void>>().mockResolvedValue(undefined)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate, hydrateFinalItem })

    pump.request(finalStub({ sessionId: 'session-2' }))
    pump.request(finalStub({ itemId: 'turn:turn-1:item:final:other' }))
    pump.request(finalStub({ payload: { turnId: 'turn-2', taskId: 'task-1', finalItemId: 'turn:turn-1:item:final:step-1' } }))
    pump.request(finalStub({ payload: { turnId: 'turn-1', taskId: 'task-2', finalItemId: 'turn:turn-1:item:final:step-1' } }))
    pump.request(finalStub({ actor: 'user' }))
    pump.request(finalStub({ sequence: null }))
    pump.request(finalStub({ turnId: 'turn-\u0001' }))
    await Promise.resolve()

    expect(hydrateFinalItem).not.toHaveBeenCalled()
    expect(hydrate).not.toHaveBeenCalled()
  })

  it('drains a completion queued during a failed question batch without retrying that batch', async () => {
    const question = deferred<void>()
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>()
      .mockReturnValueOnce(question.promise)
      .mockResolvedValue(undefined)
    const hydrateFinalItem = vi.fn<(target: FinalItemHydrationTarget) => Promise<void>>().mockResolvedValue(undefined)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate, hydrateFinalItem })

    pump.request(questionStub('one'))
    await Promise.resolve()
    const questionRun = pump.current()
    expect(hydrate).toHaveBeenCalledTimes(1)

    pump.request(finalStub())
    question.reject(new Error('temporary page failure'))
    if (questionRun) await questionRun
    await Promise.resolve()
    const finalRun = pump.current()
    if (finalRun) await finalRun

    expect(hydrate).toHaveBeenCalledTimes(1)
    expect(hydrateFinalItem).toHaveBeenCalledTimes(1)
    expect(hydrateFinalItem).toHaveBeenCalledWith({ itemId: 'turn:turn-1:item:final:step-1', turnId: 'turn-1' })
  })

  it('resumes new-generation questions when an old final-only drain settles', async () => {
    const oldQuestion = deferred<void>()
    const oldFinal = deferred<void>()
    const finalStarted = deferred<void>()
    const oldController = new AbortController()
    const nextController = new AbortController()
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>()
      .mockReturnValueOnce(oldQuestion.promise)
      .mockResolvedValueOnce(undefined)
    const hydrateFinalItem = vi.fn<(target: FinalItemHydrationTarget) => Promise<void>>(() => {
      finalStarted.resolve()
      return oldFinal.promise
    })
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', signal: oldController.signal, hydrate, hydrateFinalItem })

    pump.request(questionStub('old'))
    await Promise.resolve()
    const questionRun = pump.current()
    pump.request(finalStub())
    oldQuestion.reject(new Error('old question hydration failed'))
    if (questionRun) await questionRun
    await finalStarted.promise
    const finalRun = pump.current()

    oldController.abort()
    pump.resetAfterSnapshot(nextController.signal)
    pump.request(questionStub('new'))
    expect(hydrate).toHaveBeenCalledTimes(1)
    oldFinal.resolve()
    if (finalRun) await finalRun
    await Promise.resolve()
    const newRun = pump.current()
    if (newRun) await newRun

    expect(hydrate.mock.calls.map(([ids]) => ids)).toEqual([['item-old'], ['item-new']])
    expect(hydrateFinalItem).toHaveBeenCalledOnce()
  })

  it('resumes a new-generation question when a scheduled final-only drain finds its queue reset', async () => {
    const question = deferred<void>()
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>()
      .mockReturnValueOnce(question.promise)
      .mockResolvedValueOnce(undefined)
    const hydrateFinalItem = vi.fn<(target: FinalItemHydrationTarget) => Promise<void>>().mockResolvedValue(undefined)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate, hydrateFinalItem })

    pump.request(questionStub('old'))
    await Promise.resolve()
    const questionRun = pump.current()
    pump.request(finalStub())
    const queuedMicrotasks: Array<() => void> = []
    vi.stubGlobal('queueMicrotask', (callback: () => void) => { queuedMicrotasks.push(callback) })
    try {
      question.reject(new Error('old question hydration failed'))
      if (questionRun) await questionRun
      expect(queuedMicrotasks).toHaveLength(1)

      pump.resetAfterSnapshot(new AbortController().signal)
      pump.request(questionStub('new'))
      queuedMicrotasks.shift()?.()
      expect(queuedMicrotasks).toHaveLength(1)
      queuedMicrotasks.shift()?.()
      const newRun = pump.current()
      if (newRun) await newRun

      expect(hydrate.mock.calls.map(([ids]) => ids)).toEqual([['item-old'], ['item-new']])
      expect(hydrateFinalItem).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resumes question batching after a new question arrives during a final-only drain', async () => {
    const question = deferred<void>()
    const final = deferred<void>()
    const hydrate = vi.fn<(itemIds: readonly string[]) => Promise<void>>()
      .mockReturnValueOnce(question.promise)
      .mockResolvedValue(undefined)
    const hydrateFinalItem = vi.fn<(target: FinalItemHydrationTarget) => Promise<void>>().mockReturnValueOnce(final.promise)
    const pump = createQuestionHydrationPump({ sessionId: 'session-1', hydrate, hydrateFinalItem })

    pump.request(questionStub('one'))
    await Promise.resolve()
    const questionRun = pump.current()
    pump.request(finalStub())
    question.reject(new Error('temporary page failure'))
    if (questionRun) await questionRun
    await Promise.resolve()
    const finalRun = pump.current()
    expect(hydrateFinalItem).toHaveBeenCalledTimes(1)

    pump.request(questionStub('two'))
    final.resolve()
    if (finalRun) await finalRun
    await Promise.resolve()
    const retryRun = pump.current()
    if (retryRun) await retryRun

    expect(hydrate).toHaveBeenCalledTimes(2)
    expect(hydrate.mock.calls[0]?.[0]).toEqual(['item-one'])
    expect(hydrate.mock.calls[1]?.[0]).toEqual(['item-one', 'item-two'])
  })
})

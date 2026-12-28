import { webcrypto } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import { sendChildTaskFollowUp, type ChildFollowUpRequest } from './child-follow-up-request-client'
import { ChildFollowUpRequestRegistry, type ChildFollowUpRequestScope } from './child-follow-up-request-registry'

const scope: ChildFollowUpRequestScope = { sessionId: 'session-client', turnId: 'turn-client', taskId: 'child-client', attemptCount: 4 }

class TestStorage {
  readonly values = new Map<string, string>()
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
}
function createRegistry(storage = new TestStorage()): ChildFollowUpRequestRegistry {
  return new ChildFollowUpRequestRegistry({ getStorage: () => storage, getCrypto: () => webcrypto as unknown as Crypto })
}
function accepted(request: ChildFollowUpRequest, disposition: 'accepted' | 'duplicate' = 'accepted'): Response {
  return new Response(JSON.stringify({ taskId: request.taskId, turnId: request.turnId, targetAttemptCount: request.attemptCount,
    messageId: 'persisted-message', disposition }), { status: disposition === 'duplicate' ? 200 : 202 })
}
function requestFrom(fetcher: ReturnType<typeof vi.fn>): ChildFollowUpRequest {
  const init = fetcher.mock.calls[0]?.[1]
  if (!init || typeof init.body !== 'string') throw new Error('test request body unavailable')
  const body = JSON.parse(init.body) as { clientMessageId: string; expectedAttemptCount: number; text: string }
  return { ...scope, clientMessageId: body.clientMessageId, text: body.text }
}

describe('child follow-up request client', () => {
  it('keeps the key until the accepted status is committed, then allows a deliberate same-text send', async () => {
    const registry = createRegistry()
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientMessageId: string; text: string }
      return accepted({ ...scope, clientMessageId: body.clientMessageId, text: body.text }, 'accepted')
    })
    const result = await sendChildTaskFollowUp({ scope, text: ' Follow up ', refreshTasks: vi.fn(), registry, fetcher })
    expect(result.kind).toBe('accepted')
    expect(fetcher).toHaveBeenCalledOnce()
    if (result.kind !== 'accepted') return
    expect(await registry.prepare(scope, 'Follow up')).toMatchObject({ kind: 'ready', clientMessageId: result.clientMessageId, reused: true })
    expect(registry.confirm(scope, result.clientMessageId, true)).toEqual({ pendingCleared: true, persistence: 'tab' })
    const repeated = await sendChildTaskFollowUp({ scope, text: 'Follow up', refreshTasks: vi.fn(), registry, fetcher })
    expect(repeated.kind).toBe('accepted')
    if (repeated.kind === 'accepted') expect(repeated.clientMessageId).not.toBe(result.clientMessageId)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('keeps the same ID after ambiguous network failure and accepts an exact duplicate receipt', async () => {
    const storage = new TestStorage()
    const registry = createRegistry(storage)
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockImplementationOnce(async () => accepted(requestFrom(fetcher), 'duplicate'))
    const first = await sendChildTaskFollowUp({ scope, text: 'Continue the task', refreshTasks: vi.fn(), registry, fetcher })
    const firstId = requestFrom(fetcher).clientMessageId
    expect(first).toMatchObject({ kind: 'uncertain', persistence: 'tab' })
    // A remounted composer gets a fresh in-memory registry while sessionStorage survives in this tab.
    const reopenedRegistry = createRegistry(storage)
    const second = await sendChildTaskFollowUp({ scope, text: 'Continue the task', refreshTasks: vi.fn(), registry: reopenedRegistry, fetcher })
    expect(second).toMatchObject({ kind: 'accepted', persistence: 'tab' })
    if (second.kind === 'accepted') {
      expect(second.clientMessageId).toBe(firstId)
      expect(reopenedRegistry.confirm(scope, second.clientMessageId, true)).toEqual({ pendingCleared: true, persistence: 'tab' })
    }
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('retains the pending ID when an accepted response arrives after the composer closes before commit', async () => {
    const storage = new TestStorage()
    const registry = createRegistry(storage)
    const deferred: { resolve: (response: Response) => void } = { resolve: () => {} }
    let mounted = true
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { deferred.resolve = resolve }))
    const firstPromise = sendChildTaskFollowUp({ scope, text: 'Close during ACK', refreshTasks: vi.fn(), registry,
      stillCurrent: () => mounted, fetcher })
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    mounted = false
    deferred.resolve(accepted(requestFrom(fetcher)))
    const first = await firstPromise
    expect(first.kind).toBe('accepted')
    if (first.kind !== 'accepted') return

    // No UI commit called registry.confirm, so a newly mounted composer reuses the saved ID.
    const reopenedRegistry = createRegistry(storage)
    const retryFetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientMessageId: string; text: string }
      return accepted({ ...scope, clientMessageId: body.clientMessageId, text: body.text }, 'duplicate')
    })
    const retry = await sendChildTaskFollowUp({ scope, text: 'Close during ACK', refreshTasks: vi.fn(), registry: reopenedRegistry, fetcher: retryFetcher })
    expect(retry).toMatchObject({ kind: 'accepted', clientMessageId: first.clientMessageId })
    if (retry.kind === 'accepted') expect(reopenedRegistry.confirm(scope, retry.clientMessageId, true).pendingCleared).toBe(true)
  })

  it('keeps pending state when the success receipt has a different task or disposition', async () => {
    const registry = createRegistry()
    const fetcher = vi.fn().mockImplementationOnce(async () => new Response(JSON.stringify({ taskId: 'foreign-task', turnId: scope.turnId,
      targetAttemptCount: scope.attemptCount, messageId: 'message', disposition: 'accepted' }), { status: 202 }))
    const first = await sendChildTaskFollowUp({ scope, text: 'Bound response', refreshTasks: vi.fn(), registry, fetcher })
    expect(first.kind).toBe('uncertain')
    const retry = await registry.prepare(scope, 'Bound response')
    expect(retry.kind).toBe('ready')
    if (retry.kind === 'ready') expect(retry.clientMessageId).toBe(requestFrom(fetcher).clientMessageId)
  })

  it('does not clear pending state for an unknown acceptance disposition', async () => {
    const registry = createRegistry()
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(JSON.stringify({ taskId: scope.taskId, turnId: scope.turnId, targetAttemptCount: scope.attemptCount,
        messageId: 'message', disposition: 'accepted_with_extra' }), { status: 202 })
    })
    const result = await sendChildTaskFollowUp({ scope, text: 'Closed response shape', refreshTasks: vi.fn(), registry, fetcher })
    expect(result.kind).toBe('uncertain')
    const retry = await registry.prepare(scope, 'Closed response shape')
    expect(retry.kind).toBe('ready')
    if (retry.kind === 'ready') expect(retry.clientMessageId).toBe(requestFrom(fetcher).clientMessageId)
  })

  it('does not send after target scope changes during fingerprinting', async () => {
    const fetcher = vi.fn(async () => accepted({ ...scope, clientMessageId: 'unused', text: 'ignored' }))
    const result = await sendChildTaskFollowUp({ scope, text: 'Do not route stale input', refreshTasks: vi.fn(), registry: createRegistry(),
      stillCurrent: () => false, fetcher })
    expect(result).toEqual({ kind: 'blocked', reason: 'scope_changed' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('does not send on a storage-write failure until the user explicitly chooses a new request', async () => {
    const storage = new TestStorage()
    storage.setItem = () => { throw new Error('storage disabled') }
    const registry = createRegistry(storage)
    const fetcher = vi.fn(async () => accepted({ ...scope, clientMessageId: 'unused', text: 'Fallback' }))
    const first = await sendChildTaskFollowUp({ scope, text: 'Fallback', refreshTasks: vi.fn(), registry, fetcher })
    expect(first).toEqual({ kind: 'confirm_new', reason: 'unavailable' })
    expect(fetcher).not.toHaveBeenCalled()
    const confirmedChoice = await sendChildTaskFollowUp({ scope, text: 'Fallback', sendAsNew: true, refreshTasks: vi.fn(), registry, fetcher })
    expect(confirmedChoice.kind).toBe('accepted')
    if (confirmedChoice.kind === 'accepted') expect(confirmedChoice.persistence).toBe('memory')
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('prevents a second explicit new request while the original fetch is still unresolved', async () => {
    const registry = createRegistry()
    const deferred: { resolve: (response: Response) => void } = { resolve: () => {} }
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { deferred.resolve = resolve }))
    const firstPromise = sendChildTaskFollowUp({ scope, text: 'Potentially delivered', refreshTasks: vi.fn(), registry, fetcher })
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const competing = await sendChildTaskFollowUp({ scope, text: 'Potentially delivered', sendAsNew: true,
      refreshTasks: vi.fn(), registry, fetcher })
    expect(competing).toEqual({ kind: 'blocked', reason: 'in_flight' })
    expect(fetcher).toHaveBeenCalledOnce()
    deferred.resolve(accepted(requestFrom(fetcher)))
    await expect(firstPromise).resolves.toMatchObject({ kind: 'accepted' })
  })

  it('releases the local reservation when Stop waiting aborts a fetcher that ignores AbortSignal', async () => {
    const storage = new TestStorage()
    const registry = createRegistry(storage)
    const controller = new AbortController()
    const fetcher = vi.fn(() => new Promise<Response>(() => {}))
    const waiting = sendChildTaskFollowUp({ scope, text: 'Stop waiting only', refreshTasks: vi.fn(), registry, fetcher, signal: controller.signal })
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    controller.abort()
    const uncertain = await waiting
    expect(uncertain).toMatchObject({ kind: 'uncertain', persistence: 'tab' })

    const retryFetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientMessageId: string; text: string }
      return accepted({ ...scope, clientMessageId: body.clientMessageId, text: body.text }, 'duplicate')
    })
    const retried = await sendChildTaskFollowUp({ scope, text: 'Stop waiting only', refreshTasks: vi.fn(), registry, fetcher: retryFetcher })
    expect(retried.kind).toBe('accepted')
    if (retried.kind === 'accepted') expect(retried.clientMessageId).toBe(requestFrom(fetcher).clientMessageId)
    expect(retryFetcher).toHaveBeenCalledOnce()
  })

  it('does not refresh after a fetcher returns 409 late after Stop waiting', async () => {
    const refresh = vi.fn()
    const controller = new AbortController()
    const deferred: { resolve: (response: Response) => void } = { resolve: () => {} }
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { deferred.resolve = resolve }))
    const waiting = sendChildTaskFollowUp({ scope, text: 'Do not refresh after stop', refreshTasks: refresh,
      registry: createRegistry(), fetcher, signal: controller.signal })
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    controller.abort()
    await expect(waiting).resolves.toMatchObject({ kind: 'uncertain', persistence: 'tab' })

    deferred.resolve(new Response(null, { status: 409 }))
    await Promise.resolve()
    await Promise.resolve()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('does not refresh a 409 after the exact target scope changes in flight', async () => {
    const refresh = vi.fn()
    const deferred: { resolve: (response: Response) => void } = { resolve: () => {} }
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { deferred.resolve = resolve }))
    let active = true
    const waiting = sendChildTaskFollowUp({ scope, text: 'Do not refresh another target', refreshTasks: refresh,
      registry: createRegistry(), fetcher, stillCurrent: () => active })
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    active = false
    deferred.resolve(new Response(null, { status: 409 }))
    await expect(waiting).resolves.toEqual({ kind: 'conflict' })
    expect(refresh).not.toHaveBeenCalled()
  })
})

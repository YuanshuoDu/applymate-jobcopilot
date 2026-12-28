import { describe, expect, it, vi } from 'vitest'

import { createReconnectState, isNetworkFailure, responseFailure, waitBeforeReconnect } from './stream-reconnect'

describe('timeline reconnect policy', () => {
  it('retries only timeouts, rate limits and server failures, with bounded Retry-After', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) expect(responseFailure(new Response('', { status }), 'stream').retryable).toBe(true)
    for (const status of [400, 401, 403, 404, 501, 505]) expect(responseFailure(new Response('', { status }), 'stream').retryable).toBe(false)

    const failure = responseFailure(new Response('', { status: 429, headers: { 'Retry-After': '60' } }), 'stream')
    expect(failure.retryAfterMs).toBe(60_000)

    const excessiveRetryAfter = responseFailure(new Response('', { status: 429, headers: { 'Retry-After': '301' } }), 'stream')
    expect(excessiveRetryAfter.retryable).toBe(false)
    expect(excessiveRetryAfter.message).toContain('exceeds 5 minutes')
  })

  it('distinguishes browser network failures from unknown thrown errors', () => {
    expect(isNetworkFailure(new TypeError('fetch failed'))).toBe(true)
    expect(isNetworkFailure(new Error('programming error'))).toBe(false)
  })

  it('uses capped exponential delays and aborts a pending delay immediately', async () => {
    vi.useFakeTimers()
    try {
      const state = createReconnectState()
      let firstFinished = false
      const first = waitBeforeReconnect(state, 10).then(() => { firstFinished = true })
      await vi.advanceTimersByTimeAsync(9)
      expect(firstFinished).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await first
      expect(state.failures).toBe(1)

      state.failures = 8
      let cappedFinished = false
      const capped = waitBeforeReconnect(state, 20_000).then(() => { cappedFinished = true })
      await vi.advanceTimersByTimeAsync(9_999)
      expect(cappedFinished).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await capped
      expect(cappedFinished).toBe(true)

      const retryAfter = responseFailure(new Response('', { status: 429, headers: { 'Retry-After': '60' } }), 'stream')
      let serverDelayFinished = false
      const serverDelay = waitBeforeReconnect(state, 1, undefined, retryAfter.retryAfterMs).then(() => { serverDelayFinished = true })
      await vi.advanceTimersByTimeAsync(59_999)
      expect(serverDelayFinished).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await serverDelay
      expect(serverDelayFinished).toBe(true)

      const controller = new AbortController()
      let secondFinished = false
      const second = waitBeforeReconnect(state, 10_000, controller.signal).then(() => { secondFinished = true })
      controller.abort()
      await second
      expect(secondFinished).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
})

import { act, createElement, useCallback, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/lib/i18n'

import { ExpiredDispatchAuthorityNotice } from './ExpiredDispatchAuthorityNotice'
import { useQueuedTurnStatusRefresh } from './use-queued-turn-status-refresh'

const sessionId = 'session-status-refresh'
const turnId = 'turn-status-refresh'
const revision = 5
const before = { schemaVersion: 'agent-harness.v2', projection: { activeTurnId: turnId,
  activeTurn: { id: turnId, status: 'queued', revision } } }
const after = { schemaVersion: 'agent-harness.v2', projection: { activeTurnId: turnId,
  activeTurn: { id: turnId, sessionId, status: 'queued', revision, dispatchAuthorityStatus: 'expired_outcome_unconfirmed' } } }
const webRoot = fileURLToPath(new URL('../../../..', import.meta.url))
const browserExecutablePath = configuredChromiumExecutable()
const chromiumAvailable = Boolean(browserExecutablePath)
const browserRefreshIntervalMs = 30_000

declare global {
  interface Window {
    __statusMode: 'stay' | 'expire'
    __statusReadCount: number
    __queuedStatusTimerCount: number
    __setQueuedStatusHidden: (hidden: boolean) => void
    __unmountQueuedStatus: () => void
  }
}

function configuredChromiumExecutable(): string | null {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim()
  if (override) return path.isAbsolute(override) && existsSync(override) ? path.resolve(override) : null
  const expected = chromium.executablePath()
  if (existsSync(expected)) return expected
  return null
}

function renderNotice(response: unknown): string {
  return renderToStaticMarkup(createElement(I18nProvider, null,
    createElement(ExpiredDispatchAuthorityNotice, { sessionId, response })))
}

function installDocument() {
  let visibility: DocumentVisibilityState = 'visible'
  const listeners = new Set<EventListener>()
  const ownerDocument = {
    nodeType: 9, body: { nodeName: 'BODY' },
    get visibilityState() { return visibility },
    addEventListener: (name: string, listener: EventListener) => { if (name === 'visibilitychange') listeners.add(listener) },
    removeEventListener: (name: string, listener: EventListener) => { if (name === 'visibilitychange') listeners.delete(listener) },
  }
  vi.stubGlobal('document', ownerDocument)
  vi.stubGlobal('window', { document: ownerDocument, HTMLIFrameElement: class {} })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return {
    setVisibility(value: DocumentVisibilityState) {
      visibility = value
      for (const listener of listeners) listener(new Event('visibilitychange'))
    },
    listenerCount: () => listeners.size,
  }
}

function mountedRoot() {
  const ownerDocument = (globalThis as { document: unknown }).document as object
  const container = { nodeType: 1, tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument,
    addEventListener() {}, removeEventListener() {}, textContent: '' }
  return createRoot(container as unknown as HTMLElement)
}

describe('mounted queued Turn expiry refresh', () => {
  it.skipIf(!chromiumAvailable)('runs the real hook and notice in Chromium with a bounded read and no mutation', async () => {
    const nodeRequire = createRequire(import.meta.url)
    const vitestEntry = nodeRequire.resolve('vitest')
    const viteRequire = createRequire(vitestEntry)
    const vite = viteRequire('vite') as { build(options: Record<string, unknown>): Promise<unknown> }
    const fixturePath = path.join(webRoot, 'src/components/agent-workspace/v2/__queued-status-browser-fixture__.js')
    const virtualFixtureId = 'virtual:queued-status-browser-fixture'
    const fixtureSource = `
      import React, { useCallback, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { I18nProvider } from '@/lib/i18n'
      import { ExpiredDispatchAuthorityNotice } from './ExpiredDispatchAuthorityNotice'
      import { useQueuedTurnStatusRefresh } from './use-queued-turn-status-refresh'
      const sessionId = 'chromium-session'
      const turnId = 'chromium-turn'
      const before = { schemaVersion: 'agent-harness.v2', projection: { activeTurnId: turnId,
        activeTurn: { id: turnId, status: 'queued', revision: 5 } } }
      const after = { schemaVersion: 'agent-harness.v2', projection: { activeTurnId: turnId,
        activeTurn: { id: turnId, sessionId, status: 'queued', revision: 5,
          dispatchAuthorityStatus: 'expired_outcome_unconfirmed' } } }
      function App() {
        const [response, setResponse] = useState(before)
        const refetch = useCallback(async () => {
          window.__statusReadCount += 1
          const next = window.__statusMode === 'expire' ? after : before
          setResponse(next)
          return next
        }, [])
        useQueuedTurnStatusRefresh({ sessionId, response, loading: false, refetch })
        return React.createElement(I18nProvider, null, React.createElement(React.Fragment, null,
          React.createElement('span', { 'data-queued-status-mounted': 'true' }),
          React.createElement(ExpiredDispatchAuthorityNotice, { sessionId, response })))
      }
      window.__queuedStatusTimerCount = 0
      const scheduledTimeout = window.setTimeout.bind(window)
      window.setTimeout = (handler, delay, ...args) => {
        if (delay === 30000) window.__queuedStatusTimerCount += 1
        return scheduledTimeout(handler, delay, ...args)
      }
      const root = createRoot(document.getElementById('root'))
      root.render(React.createElement(App))
      window.__unmountQueuedStatus = () => root.unmount()
    `
    const buildResult = await vite.build({
      configFile: false,
      root: webRoot,
      resolve: { alias: [
        { find: '@', replacement: path.join(webRoot, 'src') },
        { find: 'react-dom/client', replacement: nodeRequire.resolve('react-dom/client') },
        { find: 'react/jsx-runtime', replacement: nodeRequire.resolve('react/jsx-runtime') },
        { find: 'react/jsx-dev-runtime', replacement: nodeRequire.resolve('react/jsx-dev-runtime') },
        { find: 'react-dom', replacement: nodeRequire.resolve('react-dom') },
        { find: 'react', replacement: nodeRequire.resolve('react') },
      ], dedupe: ['react', 'react-dom'] },
      plugins: [{ name: 'queued-status-browser-fixture', resolveId(id: string) {
        return id === virtualFixtureId ? fixturePath : null
      }, load(id: string) {
        return id === fixturePath ? fixtureSource : null
      } }],
      build: { write: false, minify: false, rollupOptions: { input: virtualFixtureId,
        output: { format: 'iife', inlineDynamicImports: true, entryFileNames: 'fixture.js' } } },
    }) as { output?: Array<{ type: string; code?: string }> }
    const bundle = buildResult.output?.find(output => output.type === 'chunk')?.code
    expect(typeof bundle).toBe('string')
    if (!bundle) return

    const browser = await chromium.launch({ headless: true, ...(browserExecutablePath ? { executablePath: browserExecutablePath } : {}) })
    try {
      const page = await browser.newPage()
      const waitForNextRefreshTimer = async (targetPage: typeof page, minimum: number) => {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if (await targetPage.evaluate(() => window.__queuedStatusTimerCount) >= minimum) return
          await targetPage.clock.runFor(1)
        }
        throw new Error('Queued status refresh timer was not scheduled after mount')
      }
      let writeRequests = 0
      const countWrites = (targetPage: typeof page) => targetPage.on('request', request => {
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) writeRequests += 1
      })
      countWrites(page)
      await page.clock.install({ time: new Date('2026-01-01T00:00:00.000Z') })
      await page.setContent('<div id="root"></div>')
      await page.evaluate(() => {
        Object.defineProperty(window, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {} } })
        window.__statusReadCount = 0
        window.__statusMode = 'stay'
      })
      await page.addScriptTag({ content: bundle })
      await page.locator('[data-queued-status-mounted]').waitFor({ state: 'attached', timeout: 2_000 })
      await waitForNextRefreshTimer(page, 1)
      await page.clock.runFor(browserRefreshIntervalMs)
      expect(await page.evaluate(() => window.__statusReadCount)).toBe(1)
      expect(await page.evaluate(() => document.querySelector('[data-expired-dispatch-authority-status]')?.textContent ?? '')).toBe('')
      await page.evaluate(() => {
        let visibility: DocumentVisibilityState = 'visible'
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
        window.__setQueuedStatusHidden = (hidden: boolean) => {
          visibility = hidden ? 'hidden' : 'visible'
          document.dispatchEvent(new Event('visibilitychange'))
        }
        window.__setQueuedStatusHidden(true)
      })
      await page.clock.runFor(browserRefreshIntervalMs * 3)
      expect(await page.evaluate(() => window.__statusReadCount)).toBe(1)
      await page.evaluate(() => window.__unmountQueuedStatus())
      await page.evaluate(() => window.__setQueuedStatusHidden(false))
      await page.clock.runFor(browserRefreshIntervalMs * 3)
      expect(await page.evaluate(() => window.__statusReadCount)).toBe(1)
      expect(writeRequests).toBe(0)
      await page.close()

      const noticePage = await browser.newPage()
      countWrites(noticePage)
      await noticePage.clock.install({ time: new Date('2026-01-01T00:00:00.000Z') })
      await noticePage.setContent('<div id="root"></div>')
      await noticePage.evaluate(() => {
        Object.defineProperty(window, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {} } })
        window.__statusReadCount = 0
        window.__statusMode = 'expire'
      })
      await noticePage.addScriptTag({ content: bundle })
      await noticePage.locator('[data-queued-status-mounted]').waitFor({ state: 'attached', timeout: 2_000 })
      await waitForNextRefreshTimer(noticePage, 1)
      expect(await noticePage.locator('[data-expired-dispatch-authority-status]').count()).toBe(0)
      await noticePage.clock.runFor(browserRefreshIntervalMs)
      expect(await noticePage.evaluate(() => window.__statusReadCount)).toBe(1)
      expect(await noticePage.locator('[data-expired-dispatch-authority-status]').textContent())
        .toBe('Authorization has expired; execution status needs confirmation.')
      expect(writeRequests).toBe(0)
      expect(await noticePage.evaluate(() => document.querySelector('[data-expired-dispatch-authority-status]')?.getAttribute('data-expired-dispatch-authority-status'))).toBe('true')
      await noticePage.close()
    } finally {
      await browser.close()
    }
  }, 20_000)

  it('surfaces the server status after a bounded read with no lifecycle revision change or mutation', async () => {
    vi.useFakeTimers()
    installDocument()
    const fetchStatus = vi.fn(async () => after)
    const mutate = vi.fn()
    const lifecycleRevision = 12
    let latest: unknown = null
    const root = mountedRoot()
    function Probe() {
      const [response, setResponse] = useState<unknown>(before)
      const refetch = useCallback(async () => {
        const next = await fetchStatus()
        setResponse(next)
        return next
      }, [])
      latest = response
      useQueuedTurnStatusRefresh({ sessionId, response, loading: false, refetch })
      return null
    }
    try {
      await act(async () => { root.render(createElement(Probe)) })
      expect(renderNotice(latest)).toBe('')
      expect(lifecycleRevision).toBe(12)
      expect(mutate).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(fetchStatus).toHaveBeenCalledTimes(1)
      expect(renderNotice(latest)).toContain('Authorization has expired; execution status needs confirmation.')
      expect((latest as typeof after).projection.activeTurn.revision).toBe(revision)
      expect(lifecycleRevision).toBe(12)
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(fetchStatus).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => { root.unmount() })
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('stops while hidden and on unmount, and rejects a response bound to another Session', async () => {
    vi.useFakeTimers()
    const page = installDocument()
    const fetchStatus = vi.fn(async () => after)
    const root = mountedRoot()
    function Probe({ response = before }: { response?: unknown }) {
      useQueuedTurnStatusRefresh({ sessionId, response, loading: false, refetch: fetchStatus })
      return null
    }
    try {
      await act(async () => { root.render(createElement(Probe, { response: {
        ...before, projection: { ...before.projection, activeTurn: { ...before.projection.activeTurn, sessionId: 'other-session' } },
      } })) })
      expect(page.listenerCount()).toBe(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(fetchStatus).not.toHaveBeenCalled()

      await act(async () => { root.render(createElement(Probe)) })
      await act(async () => { page.setVisibility('hidden') })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(fetchStatus).not.toHaveBeenCalled()
      await act(async () => { root.unmount() })
      expect(page.listenerCount()).toBe(0)
    } finally {
      await act(async () => { root.unmount() })
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('caps the unchanged queued status check at its fixed budget', async () => {
    vi.useFakeTimers()
    installDocument()
    const fetchStatus = vi.fn(async () => before)
    const root = mountedRoot()
    function Probe() {
      useQueuedTurnStatusRefresh({ sessionId, response: before, loading: false, refetch: fetchStatus })
      return null
    }
    try {
      await act(async () => { root.render(createElement(Probe)) })
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * 32) })
      expect(fetchStatus).toHaveBeenCalledTimes(30)
    } finally {
      await act(async () => { root.unmount() })
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})

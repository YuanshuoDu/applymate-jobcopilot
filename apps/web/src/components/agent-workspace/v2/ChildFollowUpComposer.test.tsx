import React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

const language = vi.hoisted(() => ({ value: 'en' }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: language.value }) }))

import { ChildFollowUpComposer, acceptedFollowUpReceiptMatches } from './ChildFollowUpComposer'

const target = { taskId: 'child-one', turnId: 'turn-one', attemptCount: 2 }

class TestStorage {
  readonly values = new Map<string, string>()
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
}

interface TestElementProps {
  readonly children?: React.ReactNode
  readonly value?: string
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly role?: string
  readonly onChange?: (event: { readonly target: { readonly value: string } }) => void
  readonly onSubmit?: (event: { preventDefault: () => void }) => void
  readonly onClick?: () => void
}
const mountedComposers: Array<() => Promise<void>> = []

describe('ChildFollowUpComposer', () => {
  it('shows an accepted receipt only for the exact session, turn, task, and attempt', () => {
    const receipt = { sessionId: 'session-one', ...target }
    expect(acceptedFollowUpReceiptMatches(receipt, receipt)).toBe(true)
    const mismatches = [
      { ...receipt, sessionId: 'session-two' }, { ...receipt, turnId: 'turn-two' },
      { ...receipt, taskId: 'child-two' }, { ...receipt, attemptCount: 3 },
    ]
    for (const current of mismatches) expect(acceptedFollowUpReceiptMatches(receipt, current)).toBe(false)
    expect(acceptedFollowUpReceiptMatches(receipt, null)).toBe(false)
  })

  it('states same-tab recovery limits and warns that explicit new sends can duplicate', () => {
    language.value = 'en'
    const markup = renderToStaticMarkup(<ChildFollowUpComposer sessionId="session-one" target={target} onConflict={vi.fn()} />)
    expect(markup).toContain('Retry keys are kept in this tab’s session storage')
    expect(markup).toContain('They do not cover other tabs or a closed tab')
    expect(markup).toContain('Send follow-up')
    expect(markup).not.toContain('Send as new (may duplicate)')
    language.value = 'en'
  })

  it('keeps sending disabled when the target is no longer available and has Chinese copy', () => {
    language.value = 'zh'
    const markup = renderToStaticMarkup(<ChildFollowUpComposer sessionId="session-one" target={null} onConflict={vi.fn()} />)
    expect(markup).toContain('重试键只保存在当前标签页的会话存储中')
    expect(markup).toContain('发送跟进消息')
    expect(markup).toContain('disabled=""')
    language.value = 'en'
  })

  it('mounts, closes during an unresolved ACK, reopens in the same tab, and retries with the same key', async () => {
    const storage = new TestStorage()
    let response: ((value: Response) => void) | null = null
    let requestCount = 0
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestCount += 1
      if (requestCount === 1) return new Promise<Response>(resolve => { response = resolve })
      const request = readRequest(init)
      return acceptance(request, 'duplicate')
    })
    vi.stubGlobal('fetch', fetcher)
    const first = mountComposer('session-mounted-ack', storage)
    await first.render()
    await first.changeText('Submit once despite an uncertain ACK')
    await first.submit()
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const firstId = readRequest(fetcher.mock.calls[0]?.[1]).clientMessageId
    await first.unmount()

    const reopened = mountComposer('session-mounted-ack', storage)
    await reopened.render()
    await reopened.changeText('Submit once despite an uncertain ACK')
    await reopened.submit()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(readRequest(fetcher.mock.calls[1]?.[1]).clientMessageId).toBe(firstId)
    expect(renderToStaticMarkup(reopened.tree())).toContain('Follow-up accepted for attempt 2.')
    expect(storage.values.size).toBe(0)
    await reopened.unmount()
  })

  it('lets the mounted composer stop waiting even when fetch ignores abort, then keeps retry on the same ID', async () => {
    const storage = new TestStorage()
    let requestCount = 0
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestCount += 1
      if (requestCount === 1) return new Promise<Response>(() => {})
      return acceptance(readRequest(init), 'duplicate')
    })
    vi.stubGlobal('fetch', fetcher)
    const composer = mountComposer('session-stop-waiting', storage)
    await composer.render()
    await composer.changeText('Stop waiting safely')
    await composer.submit()
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const firstId = readRequest(fetcher.mock.calls[0]?.[1]).clientMessageId
    await composer.clickButton('Stop waiting')
    expect(renderToStaticMarkup(composer.tree())).toContain('Could not confirm delivery')
    await composer.submit()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(readRequest(fetcher.mock.calls[1]?.[1]).clientMessageId).toBe(firstId)
    expect(storage.values.size).toBe(0)
    await composer.unmount()
  })

  it('retains the request key when a real ACK resolves immediately before unmount and before UI commit', async () => {
    const storage = new TestStorage()
    const deferred: { resolve: (value: Response) => void } = { resolve: () => {} }
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>(resolve => { deferred.resolve = resolve }))
    vi.stubGlobal('fetch', fetcher)
    const composer = mountComposer('session-before-commit', storage)
    await composer.render()
    await composer.changeText('ACK just before close')
    await composer.submit()
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const firstId = readRequest(fetcher.mock.calls[0]?.[1]).clientMessageId
    const ack = acceptance(readRequest(fetcher.mock.calls[0]?.[1]), 'accepted')
    await act(async () => {
      deferred.resolve(ack)
      composer.unmountNow()
      await flushMicrotasks()
    })
    expect(storage.values.size).toBe(1)

    const reopened = mountComposer('session-before-commit', storage)
    await reopened.render()
    await reopened.changeText('ACK just before close')
    const retryFetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => acceptance(readRequest(init), 'duplicate'))
    vi.stubGlobal('fetch', retryFetcher)
    await reopened.submit()
    expect(readRequest(retryFetcher.mock.calls[0]?.[1]).clientMessageId).toBe(firstId)
    expect(storage.values.size).toBe(0)
    await reopened.unmount()
  })

  it.each(['accepted', 'conflict'] as const)(
    'ignores a late %s from an aborted request after the retry ACK and preserves a new pending key', async disposition => {
      const storage = new TestStorage()
      let resolveOld: ((value: Response) => void) | null = null
      let resolveNew: ((value: Response) => void) | null = null
      const onConflict = vi.fn()
      let requestCount = 0
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestCount += 1
        if (requestCount === 1) return new Promise<Response>(resolve => { resolveOld = resolve })
        if (requestCount === 2) return acceptance(readRequest(init), 'duplicate')
        return new Promise<Response>(resolve => { resolveNew = resolve })
      })
      vi.stubGlobal('fetch', fetcher)
      const composer = mountComposer(`session-late-${disposition}`, storage, onConflict)
      await composer.render()
      await composer.changeText('Late response must not win')
      await composer.submit()
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
      const firstRequest = readRequestAt(fetcher, 0)
      await composer.clickButton('Stop waiting')

      await composer.submit()
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(readRequestAt(fetcher, 1).clientMessageId).toBe(firstRequest.clientMessageId)
      expect(renderToStaticMarkup(composer.tree())).toContain('Follow-up accepted for attempt 2.')
      expect(storage.values.size).toBe(0)

      await composer.changeText('Late response must not win')
      await composer.submit()
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3))
      const newRequest = readRequestAt(fetcher, 2)
      expect(newRequest.clientMessageId).not.toBe(firstRequest.clientMessageId)

      const lateResponse = disposition === 'accepted'
        ? acceptance(firstRequest, 'accepted')
        : new Response(null, { status: 409 })
      await act(async () => {
        if (!resolveOld) throw new Error('first response resolver unavailable')
        resolveOld(lateResponse)
        await flushMicrotasks()
      })

      expect(storedClientMessageId(storage)).toBe(newRequest.clientMessageId)
      expect(renderToStaticMarkup(composer.tree())).toContain('Sending…')
      expect(renderToStaticMarkup(composer.tree())).not.toContain('Follow-up accepted for attempt 2.')
      expect(onConflict).not.toHaveBeenCalled()
      expect(resolveNew).not.toBeNull()
      await composer.unmount()
    },
  )
})

function mountComposer(sessionId: string, storage: TestStorage, onConflict: () => void = vi.fn()) {
  let tree: React.ReactNode
  function Probe() {
    tree = ChildFollowUpComposer({ sessionId, target, onConflict })
    return null
  }
  const ownerDocument = { nodeType: 9, addEventListener() {}, removeEventListener() {}, body: { nodeName: 'BODY' } }
  const container = { nodeType: 1, tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument,
    addEventListener() {}, removeEventListener() {}, textContent: '' }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', { document: ownerDocument, HTMLIFrameElement: class {}, sessionStorage: storage })
  const root = createRoot(container as unknown as HTMLElement)
  let mounted = true
  const unmountNow = () => { if (mounted) { root.unmount(); mounted = false } }
  const composer = {
    render: async () => { await act(async () => { root.render(createElement(Probe)); await flushMicrotasks() }) },
    changeText: async (value: string) => { await run(() => findElement(tree, element => element.type === 'textarea')?.props.onChange?.({ target: { value } })) },
    submit: async () => { await run(() => findElement(tree, element => element.type === 'form')?.props.onSubmit?.({ preventDefault() {} })) },
    clickButton: async (label: string) => { await run(() => findButton(tree, label)?.props.onClick?.()) },
    tree: () => { if (!tree) throw new Error('ChildFollowUpComposer did not render'); return tree },
    unmountNow,
    unmount: async () => { await act(async () => { unmountNow(); await flushMicrotasks() }) },
  }
  mountedComposers.push(composer.unmount)
  return composer
}

function findButton(node: React.ReactNode, label: string): React.ReactElement<TestElementProps> | null {
  return findElement(node, element => element.type === 'button' && elementText(element).includes(label))
}
function findElement(node: React.ReactNode, predicate: (element: React.ReactElement<TestElementProps>) => boolean): React.ReactElement<TestElementProps> | null {
  if (!React.isValidElement<TestElementProps>(node)) return null
  if (predicate(node)) return node
  for (const child of React.Children.toArray(node.props.children)) {
    const found = findElement(child, predicate)
    if (found) return found
  }
  return null
}
function elementText(node: React.ReactNode): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(elementText).join(' ')
  if (React.isValidElement<TestElementProps>(node)) return elementText(node.props.children)
  return ''
}
function readRequest(init: RequestInit | undefined): { sessionId: string; turnId: string; taskId: string; attemptCount: number; clientMessageId: string; text: string } {
  if (typeof init?.body !== 'string') throw new Error('test request body unavailable')
  const body = JSON.parse(init.body) as { clientMessageId: string; expectedAttemptCount: number; text: string }
  return { sessionId: 'session-mounted', turnId: target.turnId, taskId: target.taskId,
    attemptCount: body.expectedAttemptCount, clientMessageId: body.clientMessageId, text: body.text }
}
function readRequestAt(fetcher: ReturnType<typeof vi.fn>, index: number): ReturnType<typeof readRequest> {
  return readRequest(fetcher.mock.calls[index]?.[1])
}
function storedClientMessageId(storage: TestStorage): string {
  const raw = [...storage.values.values()][0]
  if (!raw) throw new Error('pending request was unexpectedly removed')
  const value = JSON.parse(raw) as { clientMessageId?: unknown }
  if (typeof value.clientMessageId !== 'string') throw new Error('stored client message ID was unavailable')
  return value.clientMessageId
}
function acceptance(request: ReturnType<typeof readRequest>, disposition: 'accepted' | 'duplicate'): Response {
  return new Response(JSON.stringify({ taskId: request.taskId, turnId: request.turnId, targetAttemptCount: request.attemptCount,
    messageId: 'stored-message', disposition }), { status: disposition === 'duplicate' ? 200 : 202 })
}
async function run(action: () => void | undefined): Promise<void> {
  await act(async () => { action(); await flushMicrotasks() })
}
async function flushMicrotasks(): Promise<void> { for (let index = 0; index < 8; index += 1) await Promise.resolve() }

afterEach(async () => {
  try { for (const unmount of mountedComposers.splice(0)) await unmount() }
  finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); language.value = 'en' }
})

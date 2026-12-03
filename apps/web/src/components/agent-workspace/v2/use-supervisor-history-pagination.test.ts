import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useSupervisorHistoryPagination } from './use-supervisor-history-pagination'

const sessionId = 'owned-session'
const createdAt = '2026-10-19T10:00:00.000Z'

function turn(id: string) {
  return { id, sessionId, createdAt, source: 'user', status: 'completed', revision: 1, goal: id,
    activeStepId: null, finalItemId: null, updatedAt: createdAt, completedAt: createdAt }
}

type Turn = ReturnType<typeof turn>
type FirstPage = { hasMore: boolean; nextCursor: string | null }
type ObservedHistory = ReturnType<typeof useSupervisorHistoryPagination<Turn>>

function cursor(row: Turn, owner = row.sessionId) {
  return Buffer.from(JSON.stringify({ collection: 'turns', sessionId: owner, id: row.id, createdAt: row.createdAt })).toString('base64url')
}

let root: Root | undefined

function mountHistory() {
  let observed: ObservedHistory | undefined
  function Probe({ row, page }: { row: Turn; page: FirstPage }) {
    observed = useSupervisorHistoryPagination(sessionId, 'turns', [row], page)
    return null
  }
  // The actual React root owns state and layout effects. The probe renders no DOM nodes.
  const ownerDocument = { nodeType: 9, addEventListener() {}, removeEventListener() {}, body: { nodeName: 'BODY' } }
  const container = { nodeType: 1, tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument,
    addEventListener() {}, removeEventListener() {}, textContent: '' }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', { document: ownerDocument, HTMLIFrameElement: class {} })
  const mountedRoot = createRoot(container as unknown as HTMLElement)
  root = mountedRoot
  return {
    render: async (row: Turn, nextCursor = cursor(row)) => {
      await act(async () => { mountedRoot.render(createElement(Probe, { row, page: { hasMore: true, nextCursor } })) })
    },
    current: () => {
      if (!observed) throw new Error('History probe did not render')
      return observed
    },
  }
}

function returnedPage(turns: readonly Turn[], nextCursor: string | null) {
  return Response.json({ turns, page: { hasMore: nextCursor !== null, nextCursor } })
}

function requestedCursors(calls: ReadonlyArray<Parameters<typeof fetch>>) {
  return calls.map(([url]) => new URL(String(url), 'http://fixture.invalid').searchParams.get('cursor'))
}

afterEach(async () => {
  try {
    await act(async () => { root?.unmount() })
  } finally {
    root = undefined
    vi.unstubAllGlobals()
  }
})

describe('useSupervisorHistoryPagination', () => {
  it('keeps the previous cursor after a loop and only advances on a valid retry', async () => {
    const first = turn('turn-1'), second = turn('turn-2'), third = turn('turn-3')
    const get = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(returnedPage([second], cursor(second)))
      .mockResolvedValueOnce(returnedPage([third, first], cursor(first)))
      .mockResolvedValueOnce(returnedPage([first, second, third], null))
    vi.stubGlobal('fetch', get)
    const history = mountHistory()
    await history.render(first)
    await act(async () => { await history.current().loadMore() })
    expect(history.current().rows).toEqual([first, second])

    await act(async () => { await history.current().loadMore() })
    expect(history.current()).toMatchObject({ rows: [first, second], hasMore: true, failed: true })
    await act(async () => { await history.current().loadMore() })
    expect(history.current()).toMatchObject({ rows: [first, second, third], hasMore: false, failed: false })
    await act(async () => { await history.current().loadMore() })
    expect(requestedCursors(get.mock.calls)).toEqual([cursor(first), cursor(second), cursor(second)])
  })

  it('classifies invalid scopes and conflicting rows as failed pages without replacing trusted rows', async () => {
    const first = turn('turn-1'), second = turn('turn-2'), conflict = { ...second, goal: 'conflicting goal' }
    const get = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(returnedPage([second], cursor(second, 'different-session')))
      .mockResolvedValueOnce(returnedPage([second, conflict], null))
      .mockResolvedValueOnce(returnedPage([{ ...first, goal: 'replayed stale goal' }, second, { ...second }], null))
    vi.stubGlobal('fetch', get)
    const history = mountHistory()
    await history.render(first, cursor(first, 'different-session'))
    await act(async () => { await history.current().loadMore() })
    expect(get).not.toHaveBeenCalled()

    await history.render(first)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await act(async () => { await history.current().loadMore() })
      expect(history.current()).toMatchObject({ rows: [first], hasMore: true, failed: true })
    }
    await act(async () => { await history.current().loadMore() })
    expect(requestedCursors(get.mock.calls)).toEqual([cursor(first), cursor(first), cursor(first)])
    expect(history.current()).toMatchObject({ rows: [first, second], hasMore: false, failed: false })
  })

  it('aborts an abandoned generation and discards a late result even when its cursor becomes current again', async () => {
    const first = turn('turn-1'), replacement = turn('turn-2'), late = turn('late-turn')
    let finish!: (response: Response) => void
    const get = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(returnedPage([replacement], null))
    vi.stubGlobal('fetch', get)
    const history = mountHistory()
    await history.render(first)
    let request: Promise<void> | undefined
    await act(async () => {
      request = history.current().loadMore()
      await history.current().loadMore()
    })
    expect(get).toHaveBeenCalledTimes(1)
    const signal = get.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)

    await history.render(replacement)
    expect(signal?.aborted).toBe(true)
    await history.render(first)
    await act(async () => {
      finish(returnedPage([late], null))
      await request
    })
    expect(history.current()).toMatchObject({ rows: [first], hasMore: true, failed: false, loading: false })
    await act(async () => { await history.current().loadMore() })
    expect(history.current()).toMatchObject({ rows: [first, replacement], hasMore: false })
  })
})

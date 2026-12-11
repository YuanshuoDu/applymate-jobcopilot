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

function task(id: string) {
  return { id, sessionId, createdAt, role: 'writer', taskType: 'cover_letter_draft', hasResult: true, status: 'completed', goal: id }
}

type Turn = ReturnType<typeof turn>
type Task = ReturnType<typeof task>
type HistoryCollection = 'turns' | 'tasks'
type HistoryRow = Turn | Task
type FirstPage = { hasMore: boolean; nextCursor: string | null }
type ObservedHistory = ReturnType<typeof useSupervisorHistoryPagination<HistoryRow>>

function cursor(row: HistoryRow, owner = row.sessionId, collection: HistoryCollection = 'turns') {
  return Buffer.from(JSON.stringify({ collection, sessionId: owner, id: row.id, createdAt: row.createdAt })).toString('base64url')
}

let root: Root | undefined

function mountHistory(collection: HistoryCollection, firstRow: HistoryRow) {
  let observed: ObservedHistory | undefined
  function Probe({ row, page }: { row: HistoryRow; page: FirstPage }) {
    observed = useSupervisorHistoryPagination(sessionId, collection, [row], page)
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
    render: async (row: HistoryRow = firstRow, nextCursor = cursor(row, row.sessionId, collection)) => {
      await act(async () => { mountedRoot.render(createElement(Probe, { row, page: { hasMore: true, nextCursor } })) })
    },
    current: () => {
      if (!observed) throw new Error('History probe did not render')
      return observed
    },
  }
}

function returnedPage(collection: HistoryCollection, rows: readonly HistoryRow[], nextCursor: string | null) {
  return Response.json({ [collection]: rows, page: { hasMore: nextCursor !== null, nextCursor } })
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
      .mockResolvedValueOnce(returnedPage('turns', [second], cursor(second)))
      .mockResolvedValueOnce(returnedPage('turns', [third, first], cursor(first)))
      .mockResolvedValueOnce(returnedPage('turns', [first, second, third], null))
    vi.stubGlobal('fetch', get)
    const history = mountHistory('turns', first)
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

  it.each(['turns', 'tasks'] as const)('rejects replay-only terminal pages and retries with same-time rows for %s', async collection => {
    const makeRow = (id: string) => collection === 'turns' ? turn(id) : task(id)
    const boundary = makeRow(`${collection}-m`), replay = makeRow(`${collection}-a`), unknownBehind = makeRow(`${collection}-b`), fresh = makeRow(`${collection}-z`)
    const staleBoundary = { ...boundary, goal: 'stale duplicate' }
    const get = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(returnedPage(collection, [replay], null))
      .mockResolvedValueOnce(returnedPage(collection, [unknownBehind, staleBoundary, fresh], null))
    vi.stubGlobal('fetch', get)
    const history = mountHistory(collection, boundary)
    await history.render()

    await act(async () => { await history.current().loadMore() })
    expect(history.current()).toMatchObject({ rows: [boundary], hasMore: true, failed: true })
    await act(async () => { await history.current().loadMore() })
    expect(history.current()).toMatchObject({ rows: [boundary, fresh], hasMore: false, failed: false })
    expect(requestedCursors(get.mock.calls)).toEqual([
      cursor(boundary, sessionId, collection), cursor(boundary, sessionId, collection),
    ])
  })

  it.each(['turns', 'tasks'] as const)('keeps an empty terminal page valid for %s', async collection => {
    const first = collection === 'turns' ? turn(`${collection}-m`) : task(`${collection}-m`)
    const get = vi.fn<typeof fetch>().mockResolvedValueOnce(returnedPage(collection, [], null))
    vi.stubGlobal('fetch', get)
    const history = mountHistory(collection, first)
    await history.render()
    await act(async () => { await history.current().loadMore() })

    expect(history.current()).toMatchObject({ rows: [first], hasMore: false, failed: false })
  })

  it.each(['turns', 'tasks'] as const)('requires strict same-time cursor progress for %s', async collection => {
    const makeRow = (id: string) => collection === 'turns' ? turn(id) : task(id)
    const boundary = makeRow(`${collection}-m`), behind = makeRow(`${collection}-a`), ahead = makeRow(`${collection}-z`)
    const get = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(returnedPage(collection, [behind], cursor(behind, sessionId, collection)))
      .mockResolvedValueOnce(returnedPage(collection, [ahead], cursor(ahead, sessionId, collection)))
    vi.stubGlobal('fetch', get)
    const history = mountHistory(collection, boundary)
    await history.render()

    await act(async () => { await history.current().loadMore() })
    expect(history.current()).toMatchObject({ rows: [boundary], hasMore: true, failed: true })
    await act(async () => { await history.current().loadMore() })
    expect(history.current()).toMatchObject({ rows: [boundary, ahead], hasMore: true, failed: false })
    expect(requestedCursors(get.mock.calls)).toEqual([
      cursor(boundary, sessionId, collection), cursor(boundary, sessionId, collection),
    ])
  })

  it('classifies invalid scopes and conflicting rows as failed pages without replacing trusted rows', async () => {
    const first = turn('turn-1'), second = turn('turn-2'), conflict = { ...second, goal: 'conflicting goal' }
    const get = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(returnedPage('turns', [second], cursor(second, 'different-session')))
      .mockResolvedValueOnce(returnedPage('turns', [second, conflict], null))
      .mockResolvedValueOnce(returnedPage('turns', [{ ...first, goal: 'replayed stale goal' }, second, { ...second }], null))
    vi.stubGlobal('fetch', get)
    const history = mountHistory('turns', first)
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
      .mockResolvedValueOnce(returnedPage('turns', [replacement], null))
    vi.stubGlobal('fetch', get)
    const history = mountHistory('turns', first)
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
      finish(returnedPage('turns', [late], null))
      await request
    })
    expect(history.current()).toMatchObject({ rows: [first], hasMore: true, failed: false, loading: false })
    await act(async () => { await history.current().loadMore() })
    expect(history.current()).toMatchObject({ rows: [first, replacement], hasMore: false })
  })
})

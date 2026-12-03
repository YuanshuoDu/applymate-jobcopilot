import { useLayoutEffect, useMemo, useRef, useState } from 'react'

import { isRecord } from './timeline-reducer-utils'

type HistoryCollection = 'turns' | 'tasks'
type HistoryScope = { readonly sessionId: string; readonly collection: HistoryCollection }
type HistoryRow = { readonly id: string; readonly sessionId: string; readonly createdAt?: string }
type Cursor = { readonly token: string; readonly id: string; readonly createdAt: string; readonly time: number }
type Generation = HistoryScope & { readonly firstToken: string | null }
type HistoryState<Row> = {
  readonly generation: Generation
  readonly rows: readonly Row[]
  readonly cursor: Cursor | null
  readonly seenCursorIds: ReadonlySet<string>
  readonly loading: boolean
  readonly failed: boolean
}
type MountedGeneration = { readonly generation: Generation; request: AbortController | null }

const PAGE_LIMIT = 100

/** Continues one authenticated history listing from its current first-page cursor. */
export function useSupervisorHistoryPagination<Row extends HistoryRow>(
  sessionId: string, collection: HistoryCollection, firstRows: readonly Row[], firstPage: unknown,
) {
  const firstCursor = useMemo(() => readNextCursor(firstPage, { sessionId, collection }) ?? null, [collection, firstPage, sessionId])
  const firstToken = firstCursor?.token ?? null
  const [history, setHistory] = useState(() => startHistory<Row>({ sessionId, collection, firstToken }, firstCursor))
  const active = useRef<MountedGeneration | null>(null)
  let current = history
  if (history.generation.sessionId !== sessionId || history.generation.collection !== collection || history.generation.firstToken !== firstToken) {
    current = startHistory<Row>({ sessionId, collection, firstToken }, firstCursor)
    setHistory(current)
  }
  const { generation, cursor, seenCursorIds, loading, failed } = current
  useLayoutEffect(() => {
    const mounted: MountedGeneration = { generation, request: null }
    active.current = mounted
    return () => {
      active.current = null
      mounted.request?.abort()
    }
  }, [generation])

  const rows = useMemo(() => appendUniqueRows(firstRows, current.rows), [firstRows, current.rows])
  async function loadMore(): Promise<void> {
    const mounted = active.current
    if (!cursor || !mounted || mounted.generation !== generation || mounted.request || loading) return
    const controller = new AbortController()
    mounted.request = controller
    const update = (apply: (state: HistoryState<Row>) => HistoryState<Row>) => setHistory(state =>
      state.generation === generation && state.cursor?.token === cursor.token ? apply(state) : state)
    update(state => ({ ...state, loading: true, failed: false }))

    try {
      const query = new URLSearchParams({ limit: String(PAGE_LIMIT), cursor: cursor.token })
      const response = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/${collection}?${query}`, { signal: controller.signal })
      if (!response.ok) throw new Error('history page request failed')
      const value: unknown = await response.json()
      if (active.current !== mounted || controller.signal.aborted) return
      const page = readHistoryPage<Row>(value, generation, cursor, seenCursorIds)
      if (!page) throw new Error('history page is invalid')
      update(state => ({ ...state, cursor: page.cursor, rows: appendUniqueRows(state.rows, page.rows), loading: false,
        seenCursorIds: page.cursor ? new Set([...state.seenCursorIds, page.cursor.id]) : state.seenCursorIds }))
    } catch {
      if (active.current === mounted && !controller.signal.aborted) update(state => ({ ...state, loading: false, failed: true }))
    } finally {
      mounted.request = null
    }
  }

  return { rows, hasMore: cursor !== null, loading, failed, loadMore }
}

function startHistory<Row>(generation: Generation, cursor: Cursor | null): HistoryState<Row> {
  return { generation, rows: [], cursor, seenCursorIds: new Set(cursor ? [cursor.id] : []), loading: false, failed: false }
}

function appendUniqueRows<Row extends HistoryRow>(rows: readonly Row[], incoming: readonly Row[]): readonly Row[] {
  if (incoming.length === 0) return rows
  const ids = new Set(rows.map(row => row.id))
  return [...rows, ...incoming.filter(row => {
    if (ids.has(row.id)) return false
    ids.add(row.id)
    return true
  })]
}

function readHistoryPage<Row extends HistoryRow>(value: unknown, scope: HistoryScope, requested: Cursor,
  seenCursorIds: ReadonlySet<string>): { rows: readonly Row[]; cursor: Cursor | null } | null {
  if (!isRecord(value)) return null
  const entries = value[scope.collection]
  const cursor = readNextCursor(value.page, scope)
  if (!Array.isArray(entries) || entries.length > PAGE_LIMIT || cursor === undefined) return null
  if (cursor && (compareHistoryPosition(cursor, requested) <= 0 || seenCursorIds.has(cursor.id))) return null

  const byId = new Map<string, HistoryRow>()
  const orderedRows: HistoryRow[] = []
  for (const row of entries) {
    if (!isHistoryRow(row, scope)) return null
    orderedRows.push(row)
    const duplicate = byId.get(row.id)
    if (duplicate && JSON.stringify(duplicate) !== JSON.stringify(row)) return null
    byId.set(row.id, row)
  }
  if (cursor === null && orderedRows.length > 0 && !orderedRows.some(row => followsHistoryPosition(row, requested))) return null
  const tail = entries.at(-1)
  if (cursor && (!isHistoryRow(tail, scope) || cursor.id !== tail.id || cursor.createdAt !== tail.createdAt)) return null
  return { rows: [...byId.values()] as Row[], cursor }
}

function compareHistoryPosition(left: Pick<Cursor, 'time' | 'id'>, right: Pick<Cursor, 'time' | 'id'>): number {
  if (left.time !== right.time) return left.time < right.time ? -1 : 1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

function followsHistoryPosition(row: HistoryRow, position: Cursor): boolean {
  const time = isoTime(row.createdAt)
  return time !== null && compareHistoryPosition({ id: row.id, time }, position) > 0
}

function isHistoryRow(value: unknown, scope: HistoryScope): value is HistoryRow {
  if (!isRecord(value) || value.sessionId !== scope.sessionId || !safeId(value.id) || isoTime(value.createdAt) === null
    || typeof value.goal !== 'string' || typeof value.status !== 'string') return false
  if (scope.collection === 'turns') {
    return typeof value.source === 'string' && typeof value.revision === 'number'
      && Number.isSafeInteger(value.revision) && value.revision >= 0
  }
  return typeof value.role === 'string' && typeof value.taskType === 'string' && typeof value.hasResult === 'boolean'
}

// null is a clean end. undefined is an invalid page and cannot advance the cursor.
function readNextCursor(page: unknown, scope: HistoryScope): Cursor | null | undefined {
  if (!isRecord(page)) return undefined
  if (page.hasMore === false && page.nextCursor === null) return null
  const token = page.nextCursor
  if (page.hasMore !== true || typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(token)) return undefined
  try {
    const binary = atob(token.replace(/-/g, '+').replace(/_/g, '/'))
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0))))
    if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'collection,createdAt,id,sessionId'
      || value.collection !== scope.collection || value.sessionId !== scope.sessionId || !safeId(value.id)
      || typeof value.createdAt !== 'string') return undefined
    const time = isoTime(value.createdAt)
    if (time === null) return undefined
    return { token, id: value.id, createdAt: value.createdAt, time }
  } catch {
    return undefined
  }
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function isoTime(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : null
}

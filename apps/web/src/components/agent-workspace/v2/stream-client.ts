/** CANONICAL Phase 9 timeline state root — do not duplicate. See #459. */

import { normalizeTimelineEvent, type TimelineAction } from './timeline-reducer'
import { createQuestionHydrationPump, filterQuestionHydrationValues, hydrateFinalItemFromResponse, type FinalItemHydrationTarget } from './question-hydration'
import { hasAllTimelineTargetItems, sortTimelineTailEvents } from './timeline-hydration-order'
import { getFinalAnswerDiagnostics, isRecord, observeFinalTurnCompleted, type FinalItemHydrationDiagnostic } from './timeline-reducer-utils'
import { createReconnectState, fetchTimelineResponse, isNetworkFailure, parseTimelineResponse, readSseBody, responseFailure, SseReadNetworkFailure, TimelineRequestFailure, waitBeforeReconnect, type ReconnectState } from './stream-reconnect'

interface TimelinePageResponse { items?: unknown[]; page?: { hasMore?: boolean; nextCursor?: string | null }; agenda?: unknown; agendas?: unknown[]; steeringMarkers?: unknown[]; approvalEvents?: unknown[] }

export interface TimelineStreamClientOptions {
  sessionId: string; dispatch: (action: TimelineAction) => void; signal?: AbortSignal; fetcher?: typeof fetch
  retryDelayMs?: number; pageSize?: number; onConnected?: () => void; onLegacyEvents?: (events: unknown[]) => void
}

const DEFAULT_RETRY_DELAY_MS = 250
const DEFAULT_PAGE_SIZE = 100
const MAX_TARGETED_HYDRATION_EVENTS_PER_STREAM = 64

type TimelineHydrationOptions = Pick<TimelineStreamClientOptions, 'sessionId' | 'dispatch' | 'signal' | 'fetcher' | 'pageSize'> & { targetItemIds?: readonly string[]; finalItemTarget?: FinalItemHydrationTarget }

/** Hydrates the canonical item projection before a live stream is attached. */
export async function hydrateTimeline(options: TimelineHydrationOptions): Promise<void> {
  const fetcher = options.fetcher ?? fetch
  if (options.finalItemTarget) {
    const diagnostics = getFinalAnswerDiagnostics()
    const summary: FinalItemHydrationDiagnostic = { requestStarted: true, responseReceived: false, responseCategory: 'unavailable',
      jsonParsed: false, itemCountCategory: 'unavailable', itemAccepted: false, projectionAccepted: false, replayDispatched: false }
    const query = new URLSearchParams({ itemId: options.finalItemTarget.itemId })
    let response: Response
    try { response = await fetchTimelineResponse(fetcher, `/api/agent/sessions/${encodeURIComponent(options.sessionId)}/timeline?${query}`, options.signal) }
    catch (error) { diagnostics?.recordFinalItemHydration(summary); throw error }
    summary.responseReceived = true
    summary.responseCategory = response.ok ? 'ok' : 'non_ok'
    if (!response.ok) { diagnostics?.recordFinalItemHydration(summary); throw responseFailure(response, 'Timeline restore failed') }
    let page: TimelinePageResponse
    try { page = await parseTimelineResponse<TimelinePageResponse>(response, options.signal) }
    catch (error) { diagnostics?.recordFinalItemHydration(summary); throw error }
    summary.jsonParsed = true
    summary.itemCountCategory = Array.isArray(page.items) ? page.items.length === 0 ? 'zero' : page.items.length === 1 ? 'one' : 'many' : 'unavailable'
    if (options.signal?.aborted) { diagnostics?.recordFinalItemHydration(summary); return }
    let projectionAccepted = false
    const item = await hydrateFinalItemFromResponse(page.items, options.finalItemTarget, options.sessionId, () => { projectionAccepted = true })
    if (options.signal?.aborted) { diagnostics?.recordFinalItemHydration(summary); return }
    summary.itemAccepted = Boolean(item)
    summary.projectionAccepted = projectionAccepted
    if (item) { options.dispatch({ type: 'replay', items: [item] }); summary.replayDispatched = true }
    diagnostics?.recordFinalItemHydration(summary)
    return
  }
  const items: unknown[] = []
  let agenda: unknown = undefined
  let agendas: unknown[] | undefined
  let steeringMarkers: unknown[] | undefined
  let approvalEvents: unknown[] | undefined
  let cursor: string | null = null
  const targetItemIds = options.targetItemIds?.length ? new Set(options.targetItemIds) : null
  do {
    const query = new URLSearchParams({ limit: String(options.pageSize ?? DEFAULT_PAGE_SIZE) })
    if (cursor) query.set('cursor', cursor)
    const response = await fetchTimelineResponse(fetcher, `/api/agent/sessions/${encodeURIComponent(options.sessionId)}/timeline?${query}`, options.signal)
    if (!response.ok) throw responseFailure(response, 'Timeline restore failed')
    const page = await parseTimelineResponse<TimelinePageResponse>(response, options.signal)
    if (Array.isArray(page.items)) items.push(...page.items)
    if (cursor === null && page.agenda !== undefined && page.agenda !== null) agenda = page.agenda
    if (cursor === null && Array.isArray(page.agendas)) agendas = page.agendas
    if (cursor === null && Array.isArray(page.steeringMarkers)) steeringMarkers = page.steeringMarkers
    if (cursor === null && Array.isArray(page.approvalEvents)) approvalEvents = page.approvalEvents
    const sessionItems = filterQuestionHydrationValues(items, options.sessionId)
    const targetFound = targetItemIds !== null && hasAllTimelineTargetItems(sessionItems, targetItemIds)
    cursor = !targetFound && page.page?.hasMore === true && typeof page.page.nextCursor === 'string' ? page.page.nextCursor : null
  } while (cursor && !options.signal?.aborted)
  if (options.signal?.aborted) return
  const agendaTail = agendas ?? (agenda === undefined || agenda === null ? [] : [agenda])
  const tail = [...agendaTail, ...(steeringMarkers ?? [])]
    .concat(approvalEvents ?? [])
    .filter(value => filterQuestionHydrationValues([value], options.sessionId).length > 0)
    .filter((value): value is unknown => value !== undefined && value !== null)
    .sort(sortTimelineTailEvents)
  const sessionItems = filterQuestionHydrationValues(items, options.sessionId)
  options.dispatch(tail.length === 0 ? { type: 'hydrate', items: sessionItems } : { type: 'hydrate', items: sessionItems, tail })
}

/** Attaches one reconnecting V2 SSE consumer to the same reducer used by replay. */
export async function streamAgentTimeline(options: TimelineStreamClientOptions): Promise<void> {
  const fetcher = options.fetcher ?? fetch
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  const reconnectState = createReconnectState()
  const questionReconnectState = createReconnectState()
  let afterSequence = BigInt(0)
  let targetedHydrationEvents = 0
  let selectedV2 = false
  let connected = false
  let questionAbortController = new AbortController()
  const abortQuestionHydration = () => questionAbortController.abort()
  if (options.signal?.aborted) abortQuestionHydration()
  else options.signal?.addEventListener('abort', abortQuestionHydration, { once: true })
  const questionHydration = createQuestionHydrationPump({
    sessionId: options.sessionId,
    signal: questionAbortController.signal,
    hydrate: targetItemIds => hydrateWithReconnect({ ...options, signal: questionAbortController.signal, targetItemIds }, retryDelayMs, questionReconnectState, false, true),
    hydrateFinalItem: target => hydrateWithReconnect({ ...options, signal: questionAbortController.signal, finalItemTarget: target }, retryDelayMs, questionReconnectState, false, true),
  })

  try {
    await hydrateWithReconnect(options, retryDelayMs, reconnectState)
    while (!options.signal?.aborted) {
    questionHydration.pump()
    const path = `/api/agent/sessions/${encodeURIComponent(options.sessionId)}/events`
    const url = selectedV2 ? `${path}?afterSequence=${afterSequence.toString()}` : path
    let response: Response
    try {
      response = await fetcher(url, { signal: options.signal })
    } catch (error) {
      if (options.signal?.aborted || isAbort(error)) return
      connected = false
      options.dispatch({ type: 'disconnected' })
      if (!isNetworkFailure(error)) throw error
      await waitBeforeReconnect(reconnectState, retryDelayMs, options.signal)
      continue
    }
    if (!response.ok) {
      const failure = responseFailure(response, 'Session stream failed')
      connected = false
      options.dispatch({ type: 'disconnected' })
      if (!failure.retryable) throw failure
      await waitBeforeReconnect(reconnectState, retryDelayMs, options.signal, failure.retryAfterMs)
      continue
    }
    if (!isEventStream(response)) {
      if (selectedV2) {
        connected = false
        options.dispatch({ type: 'disconnected' })
        throw new Error('Session stream protocol changed during reconnect')
      }
      if (!connected) {
        connected = true
        options.dispatch({ type: 'connected' })
        options.onConnected?.()
      }
      let body: { events?: unknown[] }
      try { body = await response.json() as { events?: unknown[] } }
      catch (error) {
        if (options.signal?.aborted || isAbort(error)) return
        connected = false
        options.dispatch({ type: 'disconnected' })
        if (!isNetworkFailure(error)) throw error
        await waitBeforeReconnect(reconnectState, retryDelayMs, options.signal)
        continue
      }
      const events = Array.isArray(body.events) ? body.events : []
      for (const event of events) {
        options.dispatch({ type: 'legacy', event })
      }
      options.onLegacyEvents?.(events)
      return
    }
    selectedV2 = true
    if (!connected) {
      connected = true
      options.dispatch({ type: 'connected' })
      options.onConnected?.()
    }
    if (!response.body) {
      connected = false
      options.dispatch({ type: 'disconnected' })
      throw new Error('Session event stream has no body')
    }
    const connectedAt = Date.now()
    let snapshotRequired = false
    try {
      await readSseBody(response.body, frame => {
        const event = normalizeTimelineEvent(frame.data)
        observeFinalTurnCompleted(frame.event, frame.data, event, options.sessionId)
        if (!event || event.sessionId !== options.sessionId) return
        const sequence = event.sequence === null ? null : BigInt(event.sequence)
        if (sequence !== null && sequence <= afterSequence) return
        if (event.type === 'stream.overflow') {
          snapshotRequired = true
          options.dispatch({ type: 'snapshot-required' })
        } else {
          options.dispatch(event.kind ? { type: 'delta', delta: event } : { type: 'event', event })
        }
        if (sequence !== null) afterSequence = sequence
        const questionCandidate = event.type === 'item.started' && event.actor === 'orchestrator' &&
          isRecord(event.payload) && event.payload.waitKind === 'question'
        const finalCandidate = event.type === 'turn.completed'
        if (questionCandidate || finalCandidate) {
          if (targetedHydrationEvents >= MAX_TARGETED_HYDRATION_EVENTS_PER_STREAM) {
            snapshotRequired = true
            options.dispatch({ type: 'snapshot-required' })
            return false
          }
          targetedHydrationEvents += 1
          questionHydration.request(frame.data)
        }
        return true
      }, options.signal)
    } catch (error) {
      if (options.signal?.aborted || isAbort(error)) return
      if (!(error instanceof SseReadNetworkFailure)) {
        connected = false
        options.dispatch({ type: 'disconnected' })
        throw error
      }
    }
    if (!options.signal?.aborted) {
      connected = false
      options.dispatch({ type: 'disconnected' })
      if (snapshotRequired) {
        await hydrateWithReconnect(options, retryDelayMs, reconnectState)
        if (!options.signal?.aborted) {
          questionAbortController.abort()
          questionAbortController = new AbortController()
          if (options.signal?.aborted) questionAbortController.abort()
          questionHydration.resetAfterSnapshot(questionAbortController.signal)
          targetedHydrationEvents = 0
        }
      }
      if (!options.signal?.aborted) await waitBeforeReconnect(reconnectState, retryDelayMs, options.signal, undefined, connectedAt)
    }
    }
  } finally {
    options.signal?.removeEventListener('abort', abortQuestionHydration)
    questionAbortController.abort()
  }
}
async function hydrateWithReconnect(options: TimelineHydrationOptions, retryDelayMs: number, state: ReconnectState,
  reportConnection = true, resetFailuresOnSuccess = false): Promise<void> {
  while (!options.signal?.aborted) {
    try {
      await hydrateTimeline(options)
      if (resetFailuresOnSuccess && !options.signal?.aborted) state.failures = 0
      return
    }
    catch (error) {
      if (options.signal?.aborted || isAbort(error)) return
      const failure = error instanceof TimelineRequestFailure ? error : null
      if (reportConnection) options.dispatch({ type: 'disconnected' })
      if (!failure?.retryable) throw error
      await waitBeforeReconnect(state, retryDelayMs, options.signal, failure.retryAfterMs)
    }
  }
}
function isEventStream(response: Response): boolean { return response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') === true }

function isAbort(value: unknown): boolean { return value instanceof Error && value.name === 'AbortError' }

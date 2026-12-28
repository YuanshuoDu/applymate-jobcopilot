export interface ReconnectState { failures: number }

const MAX_RETRY_DELAY_MS = 10_000
const MAX_RETRY_AFTER_MS = 5 * 60_000
const RETRY_RESET_AFTER_MS = 30_000

export function createReconnectState(): ReconnectState { return { failures: 0 } }

export class TimelineRequestFailure extends Error {
  constructor(message: string, readonly retryable: boolean, readonly retryAfterMs?: number) {
    super(message)
    this.name = 'TimelineRequestFailure'
  }
}

export function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError || (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'NetworkError')
}

export function responseFailure(response: Response, prefix: string): TimelineRequestFailure {
  const retryAfter = response.headers.get('retry-after')
  const seconds = Number(retryAfter)
  const parsedDelay = retryAfter && Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(retryAfter ?? '') - Date.now()
  const parsedRetryAfter = Number.isFinite(parsedDelay) && parsedDelay >= 0 ? parsedDelay : undefined
  const statusRetryable = response.status === 408 || response.status === 429 || [500, 502, 503, 504].includes(response.status)
  const retryAfterTooLong = statusRetryable && parsedRetryAfter !== undefined && parsedRetryAfter > MAX_RETRY_AFTER_MS
  const retryAfterMs = parsedRetryAfter !== undefined && !retryAfterTooLong ? parsedRetryAfter : undefined
  const retryable = statusRetryable && !retryAfterTooLong
  const message = retryAfterTooLong
    ? `${prefix} retry window exceeds 5 minutes (${response.status})`
    : `${prefix} (${response.status})`
  return new TimelineRequestFailure(message, retryable, retryAfterMs)
}

export async function fetchTimelineResponse(fetcher: typeof fetch, url: string, signal?: AbortSignal): Promise<Response> {
  try { return await fetcher(url, { signal }) }
  catch (error) {
    if (signal?.aborted || isAbort(error) || !isNetworkFailure(error)) throw error
    throw new TimelineRequestFailure('Timeline request failed', true)
  }
}

export async function parseTimelineResponse<T>(response: Response, signal?: AbortSignal): Promise<T> {
  try { return await response.json() as T }
  catch (error) {
    if (signal?.aborted || isAbort(error) || !isNetworkFailure(error)) throw error
    throw new TimelineRequestFailure('Timeline response interrupted', true)
  }
}

export async function waitBeforeReconnect(state: ReconnectState, retryDelayMs: number, signal?: AbortSignal,
  retryAfterMs?: number, connectedAt?: number): Promise<void> {
  if (signal?.aborted) return
  if (connectedAt !== undefined && Date.now() - connectedAt >= RETRY_RESET_AFTER_MS) state.failures = 0
  state.failures += 1
  const backoff = Math.min(Math.max(0, retryDelayMs) * 2 ** Math.min(state.failures - 1, 8), MAX_RETRY_DELAY_MS)
  await delay(Math.max(backoff, retryAfterMs ?? 0), signal)
}

async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0 || signal?.aborted) return
  let remaining = milliseconds
  while (remaining > 0 && !signal?.aborted) {
    const duration = Math.min(remaining, 2_147_483_647)
    await new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout>
      const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve() }
      timer = setTimeout(finish, duration)
      signal?.addEventListener('abort', finish, { once: true })
    })
    remaining -= duration
  }
}

function isAbort(error: unknown): boolean { return error instanceof Error && error.name === 'AbortError' }

export interface SseFrame { event: string; id: string | null; data: unknown }

export class SseReadNetworkFailure extends Error {
  constructor() { super('Session event stream interrupted'); this.name = 'SseReadNetworkFailure' }
}

export async function readSseBody(body: ReadableStream<Uint8Array>, onFrame: (frame: SseFrame) => boolean | void,
  signal?: AbortSignal): Promise<void> {
  const reader = body.getReader(), decoder = new TextDecoder()
  let buffer = '', event = '', id: string | null = null
  const data: string[] = []
  const flush = (): boolean => {
    if (!data.length) return true
    let parsed: unknown
    try { parsed = JSON.parse(data.join('\n')) as unknown } catch { event = ''; id = null; data.length = 0; return true }
    const frame = { event, id, data: parsed }
    event = ''; id = null; data.length = 0
    return onFrame(frame) !== false
  }
  const process = (raw: string): boolean => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!line) return flush()
    if (line.startsWith(':')) return true
    const separator = line.indexOf(':')
    const field = separator < 0 ? line : line.slice(0, separator)
    const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '')
    if (field === 'event') event = value; else if (field === 'id') id = value; else if (field === 'data') data.push(value)
    return true
  }
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  let stoppedEarly = false
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (!signal?.aborted) {
      let result: ReadableStreamReadResult<Uint8Array>
      try { result = await reader.read() }
      catch (error) {
        if (signal?.aborted || isAbort(error)) throw error
        if (isNetworkFailure(error)) throw new SseReadNetworkFailure()
        throw error
      }
      const { done, value } = result
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      let keepReading = true
      for (const line of lines) {
        if (!process(line)) { keepReading = false; break }
      }
      if (!keepReading) {
        stoppedEarly = true
        await reader.cancel().catch(() => undefined)
        break
      }
    }
    if (!signal?.aborted && !stoppedEarly) { buffer += decoder.decode(); if (buffer) process(buffer); flush() }
  } finally {
    signal?.removeEventListener('abort', cancel); reader.releaseLock()
  }
}

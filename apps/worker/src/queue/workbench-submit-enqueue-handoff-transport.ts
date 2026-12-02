const MAX_WIRE_BYTES = 1_024
const DEFAULT_TIMEOUT_MS = 10_000
const TARGET: unique symbol = Symbol()
const STATUSES = ["enqueued", "acknowledged", "unavailable", "conflict", "expired", "stopped", "ineligible", "retryable"] as const

type Disposition = typeof STATUSES[number]
type Deliver = (ownerId: string, handoffId: string, shutdown: AbortSignal) => Promise<Disposition | null>
type TargetOptions = {
  endpointUrl: string
  secret: string
  fetch?: typeof fetch
  timeoutMs?: number
}

export type WorkbenchSubmitEnqueueHandoffTarget = Readonly<{ [TARGET]: true }>
const targets = new WeakMap<WorkbenchSubmitEnqueueHandoffTarget, Deliver>()

export function isWorkbenchSubmitEnqueueOwnerId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export function isWorkbenchSubmitEnqueueHandoffId(value: unknown): value is string {
  return typeof value === "string" && /^application-submit-enqueue-handoff-[0-9a-f]{64}$/.test(value)
}

export function createWorkbenchSubmitEnqueueHandoffTarget(options: TargetOptions): WorkbenchSubmitEnqueueHandoffTarget {
  const { endpointUrl, secret, fetch: fetcher = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  const url = parseTargetUrl(endpointUrl)
  if (!url || typeof secret !== "string" || secret.trim() !== secret || !/^[\x20-\x7e]+$/.test(secret)
    || typeof fetcher !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error("Workbench submit handoff transport is unavailable")
  }
  const target: WorkbenchSubmitEnqueueHandoffTarget = Object.freeze({ [TARGET]: true })
  targets.set(target, (ownerId, handoffId, shutdown) => {
    return deliver(ownerId, handoffId, shutdown, { url, secret, fetcher, timeoutMs })
  })
  return target
}

export function requireWorkbenchSubmitEnqueueHandoffTransport(target: WorkbenchSubmitEnqueueHandoffTarget): Deliver {
  const transport = targets.get(target)
  if (!transport) throw new Error("Workbench submit handoff transport is unavailable")
  return transport
}

function parseTargetUrl(input: string): string | null {
  if (typeof input !== "string" || /[\u0000-\u0020\u007f]/.test(input)) return null
  let url: URL
  try { url = new URL(input) } catch { return null }
  if (url.username || url.password || url.search || url.hash) return null
  if (url.protocol === "https:") return url.href

  // URL normalizes alternate IP spellings, so check the literal HTTP authority.
  const literalLoopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:\/|$)/i.test(input)
  return url.protocol === "http:" && literalLoopback ? url.href : null
}

type Destination = { url: string; secret: string; fetcher: typeof fetch; timeoutMs: number }

async function deliver(ownerId: string, handoffId: string, shutdown: AbortSignal, destination: Destination): Promise<Disposition | null> {
  if (shutdown.aborted || !isWorkbenchSubmitEnqueueOwnerId(ownerId) || !isWorkbenchSubmitEnqueueHandoffId(handoffId)) return null
  const body = JSON.stringify({ ownerId, handoffId })
  if (Buffer.byteLength(body) > MAX_WIRE_BYTES) return null

  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), destination.timeoutMs)
  timer.unref?.()
  const signal = AbortSignal.any([shutdown, timeout.signal])
  let onAbort: (() => void) | undefined
  try {
    const aborted = new Promise<null>(resolve => {
      onAbort = () => resolve(null)
      signal.addEventListener("abort", onAbort, { once: true })
    })
    return await Promise.race([aborted, requestDisposition(body, destination, signal)])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

async function requestDisposition(body: string, destination: Destination, signal: AbortSignal): Promise<Disposition | null> {
  try {
    const response = await destination.fetcher(destination.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-worker-secret": destination.secret },
      body, cache: "no-store", redirect: "error", signal,
    })
    if (signal.aborted || response.status !== 200 || response.redirected
      || Number(response.headers.get("content-length")) > MAX_WIRE_BYTES) {
      void response.body?.cancel().catch(() => undefined)
      return null
    }
    const text = await readBoundedText(response, signal)
    if (text === null || signal.aborted) return null
    const status = /^[\t\n\r ]*\{[\t\n\r ]*"status"[\t\n\r ]*:[\t\n\r ]*"([a-z]+)"[\t\n\r ]*\}[\t\n\r ]*$/.exec(text)?.[1]
    return STATUSES.find(candidate => candidate === status) ?? null
  } catch {
    return null
  }
}

async function readBoundedText(response: Response, signal: AbortSignal): Promise<string | null> {
  const reader = response.body?.getReader()
  if (!reader) return null
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener("abort", cancel, { once: true })
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let bytes = 0
  let text = ""
  try {
    while (!signal.aborted) {
      const chunk = await reader.read()
      if (chunk.done) return text + decoder.decode()
      bytes += chunk.value.byteLength
      if (bytes > MAX_WIRE_BYTES) {
        cancel()
        return null
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    return null
  } catch {
    cancel()
    return null
  } finally {
    signal.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
}

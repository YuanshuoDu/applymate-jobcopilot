import type { Pool, QueryConfig, QueryResultRow } from "pg"
import {
  parseReviewedFillHandoffOutboxRow,
  REVIEWED_FILL_HANDOFF_TOPIC,
  type ReviewedFillHandoffOutboxRow,
} from "@jobcopilot/shared"

const PATH = "/api/internal/agent-runtime/reviewed-fill"
const DEFAULT_POLL_MS = 1_000
const DEFAULT_TIMEOUT_MS = 10_000
const QUERY_TIMEOUT_MS = 5_000
const MAX_BATCH_SIZE = 25
const MAX_WIRE_BYTES = 1_024

type Cursor = { createdAt: string; id: string }
type Sweep = { after?: Cursor; through: Cursor }
type BoundRow = QueryResultRow & { id: string; createdAtCursor: string }
type SelectedRow = QueryResultRow & {
  id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown; createdAtCursor: string
}
type Ack = "queued" | "duplicate" | "deferred" | "terminal"
type Bridge = { url: string; secret: string; fetcher: typeof fetch; timeoutMs: number }
const sweeps = new WeakMap<Pool, Sweep>()

type OutboxOptions = {
  endpointUrl?: string
  secret?: string
  fetch?: typeof fetch
  timeoutMs?: number
  batchSize?: number
}
type StartOptions = OutboxOptions & {
  pollMs?: number
  drain?: (pool: Pool, signal: AbortSignal) => Promise<number>
}

function bridge(options: OutboxOptions): Bridge | null {
  const secret = options.secret?.trim() || process.env.AGENT_WORKER_SECRET?.trim()
  const direct = options.endpointUrl?.trim()
  const base = process.env.AGENT_WEB_URL?.trim() || process.env.WEB_APP_URL?.trim() || process.env.APPLYMATE_WEB_URL?.trim()
  const fetcher = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new RangeError("Reviewed fill handoff timeout is invalid")
  }
  if (!secret || (!direct && !base) || typeof fetcher !== "function") return null
  try {
    const url = new URL(direct || base!)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || (direct && url.pathname !== PATH)) return null
    url.pathname = PATH
    return { url: url.toString(), secret, fetcher, timeoutMs }
  } catch {
    return null
  }
}

function exactAck(text: string): Ack | null {
  const status = /^[\t\n\r ]*\{[\t\n\r ]*"status"[\t\n\r ]*:[\t\n\r ]*"([a-z]+)"[\t\n\r ]*\}[\t\n\r ]*$/.exec(text)?.[1]
  return status === "queued" || status === "duplicate" || status === "deferred" || status === "terminal" ? status : null
}

async function requestAck(id: string, config: Bridge, shutdown: AbortSignal): Promise<Ack | null> {
  const body = JSON.stringify({ outboxId: id })
  if (shutdown.aborted || Buffer.byteLength(body, "utf8") > MAX_WIRE_BYTES) return null
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(config.timeoutMs)])
  let onAbort: (() => void) | undefined
  try {
    const aborted = new Promise<null>(resolve => {
      onAbort = () => resolve(null)
      signal.addEventListener("abort", onAbort, { once: true })
    })
    return await Promise.race([aborted, fetchAck(body, config, signal)])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

async function fetchAck(body: string, config: Bridge, signal: AbortSignal): Promise<Ack | null> {
  try {
    const response = await config.fetcher(config.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-worker-secret": config.secret },
      body, cache: "no-store", redirect: "error", signal,
    })
    if (signal.aborted || response.status !== 200 || response.redirected
      || Number(response.headers.get("content-length")) > MAX_WIRE_BYTES) {
      void response.body?.cancel().catch(() => undefined)
      return null
    }
    const text = await readBoundedText(response, signal)
    return text === null || signal.aborted ? null : exactAck(text)
  } catch {
    return null
  }
}

async function readBoundedText(response: Response, signal: AbortSignal): Promise<string | null> {
  const reader = response.body?.getReader()
  if (!reader) return null
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener("abort", cancel, { once: true })
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let size = 0
  let text = ""
  try {
    while (!signal.aborted) {
      const chunk = await reader.read()
      if (chunk.done) return text + decoder.decode()
      size += chunk.value.byteLength
      if (size > MAX_WIRE_BYTES) { cancel(); return null }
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

function query<Row extends QueryResultRow>(pool: Pool, text: string, values: unknown[]) {
  const config: QueryConfig<unknown[]> & { query_timeout: number } = { text, values, query_timeout: QUERY_TIMEOUT_MS }
  return pool.query<Row>(config)
}

function cursor(row: BoundRow | undefined): Cursor | null {
  return row && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/.test(row.createdAtCursor) ? { createdAt: row.createdAtCursor, id: row.id } : null
}

async function beginSweep(pool: Pool): Promise<Sweep | null> {
  const result = await query<BoundRow>(pool, `SELECT "id", to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "createdAtCursor" FROM "agent_outbox"
    WHERE "topic" = $1 AND "publishedAt" IS NULL ORDER BY "createdAt" DESC, "id" DESC LIMIT 1`, [REVIEWED_FILL_HANDOFF_TOPIC])
  const through = cursor(result.rows[0])
  return through ? { through } : null
}

async function selectSweepPage(pool: Pool, limit: number, sweep: Sweep): Promise<SelectedRow[]> {
  const after = sweep.after
  const result = await query<SelectedRow>(pool, `SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload",
    to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "createdAtCursor"
    FROM "agent_outbox" WHERE "topic" = $1 AND "publishedAt" IS NULL
      AND ("createdAt", "id") <= ($2::timestamp, $3::text)
      ${after ? `AND ("createdAt", "id") > ($4::timestamp, $5::text)` : ""}
    ORDER BY "createdAt" ASC, "id" ASC LIMIT $${after ? 6 : 4}`,
  after
    ? [REVIEWED_FILL_HANDOFF_TOPIC, sweep.through.createdAt, sweep.through.id, after.createdAt, after.id, limit]
    : [REVIEWED_FILL_HANDOFF_TOPIC, sweep.through.createdAt, sweep.through.id, limit])
  const last = result.rows.at(-1)
  const next = cursor(last)
  if (next) sweep.after = next
  return result.rows
}

async function selectPending(pool: Pool, limit: number, shutdown: AbortSignal): Promise<SelectedRow[]> {
  if (shutdown.aborted) return []
  let sweep = sweeps.get(pool) ?? await beginSweep(pool) ?? undefined
  if (!sweep || shutdown.aborted) return []
  sweeps.set(pool, sweep)
  const rows = await selectSweepPage(pool, limit, sweep)
  if (rows.length || shutdown.aborted) return rows

  // The finite snapshot was exhausted; start a fresh sweep so deferred rows retry.
  sweeps.delete(pool)
  const next = await beginSweep(pool)
  if (!next || shutdown.aborted) return []
  sweeps.set(pool, next)
  return selectSweepPage(pool, limit, next)
}

async function markPublished(pool: Pool, row: ReviewedFillHandoffOutboxRow): Promise<boolean> {
  const result = await query(pool, `UPDATE "agent_outbox" SET "publishedAt" = CURRENT_TIMESTAMP,
    "attemptCount" = "attemptCount" + 1, "lastError" = NULL
    WHERE "id" = $1 AND "topic" = $2 AND "aggregateId" = $3 AND "idempotencyKey" = $4
      AND "payload" = $5::jsonb AND "publishedAt" IS NULL`,
  [row.id, row.topic, row.aggregateId, row.idempotencyKey, JSON.stringify(row.payload)])
  return result.rowCount === 1
}

export async function drainReviewedFillHandoffOutbox(
  pool: Pool, options: OutboxOptions = {}, shutdown = new AbortController().signal,
): Promise<number> {
  const limit = options.batchSize ?? MAX_BATCH_SIZE
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Reviewed fill handoff batch size must be positive")
  const config = bridge(options)
  if (!config || shutdown.aborted) return 0
  const rows = await selectPending(pool, Math.min(limit, MAX_BATCH_SIZE), shutdown)
  let published = 0
  for (const { id, topic, aggregateId, idempotencyKey, payload } of rows) {
    if (shutdown.aborted) break
    const row = parseReviewedFillHandoffOutboxRow({ id, topic, aggregateId, idempotencyKey, payload })
    if (!row) continue
    const ack = await requestAck(row.id, config, shutdown)
    if (shutdown.aborted) break
    if (ack !== null && ack !== "deferred" && await markPublished(pool, row)) published += 1
  }
  return published
}

async function settleBeforeClose(pass: Promise<void> | null): Promise<void> {
  if (!pass) return
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const deadline = new Promise<void>(resolve => { timeout = setTimeout(resolve, QUERY_TIMEOUT_MS) })
    await Promise.race([pass, deadline])
  } finally {
    clearTimeout(timeout)
  }
}

export function startReviewedFillHandoffOutboxPublisher(pool: Pool, options: StartOptions = {}) {
  const config = bridge(options)
  if (!config) {
    console.error("[reviewed-fill-handoff-outbox] bridge unavailable; publisher disabled")
    return { async close() {} }
  }
  const configuredPoll = Number(options.pollMs ?? process.env.REVIEWED_FILL_HANDOFF_OUTBOX_POLL_MS ?? DEFAULT_POLL_MS)
  const pollMs = Number.isInteger(configuredPoll) && configuredPoll >= 250 && configuredPoll <= 30_000
    ? configuredPoll : DEFAULT_POLL_MS
  const controller = new AbortController()
  const drain = options.drain ?? ((target, signal) => drainReviewedFillHandoffOutbox(target, {
    ...options, endpointUrl: config.url, secret: config.secret, fetch: config.fetcher, timeoutMs: config.timeoutMs,
  }, signal))
  let closing: Promise<void> | undefined
  let inFlight: Promise<void> | null = null
  const run = () => {
    if (controller.signal.aborted || inFlight) return
    inFlight = Promise.resolve().then(() => {
      if (!controller.signal.aborted) return drain(pool, controller.signal)
    })
      .then(() => undefined)
      .catch(() => {
        if (!controller.signal.aborted) console.error("[reviewed-fill-handoff-outbox] drain failed")
      }).finally(() => { inFlight = null })
  }
  const timer = setInterval(run, pollMs)
  timer.unref?.()
  run()
  return {
    close() {
      if (closing) return closing
      clearInterval(timer)
      controller.abort()
      closing = settleBeforeClose(inFlight)
      return closing
    },
  }
}

import type { Pool } from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"
import { drainReviewedFillHandoffOutbox, startReviewedFillHandoffOutboxPublisher } from "./reviewed-fill-handoff-outbox.js"

type Entry = {
  id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown
  createdAt: Date; publishedAt: Date | null; attemptCount: number
}
const identity = { userId: "user_1", sessionId: "session_1", applicationTaskId: "application_1", approvalId: "approval_1", predecessorTurnId: "turn_1" }
const data = buildReviewedFillHandoffOutboxData(identity)!
const endpointUrl = "https://web.example/api/internal/agent-runtime/reviewed-fill"
const options = { endpointUrl, secret: "worker-secret", fetch: vi.fn(), batchSize: 10 }
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers() })

function entry(id: string, createdAt: string, payload: unknown = data.payload,
  handoff: typeof data = data): Entry {
  return { id, ...handoff, payload, createdAt: new Date(createdAt), publishedAt: null, attemptCount: 0 }
}

function fixture(rows: Entry[]) {
  const statements: string[] = []
  const query = vi.fn(async (input: string | { text: string; values?: unknown[]; query_timeout?: number }, passedValues: unknown[] = []) => {
    const sql = typeof input === "string" ? input : input.text
    const values = typeof input === "string" ? passedValues : input.values ?? []
    statements.push(sql)
    if (sql.startsWith("SELECT")) {
      const pending = rows.filter(row => row.topic === values[0] && row.publishedAt === null)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      if (sql.includes('ORDER BY "createdAt" DESC')) {
        const newest = pending.at(-1)
        return { rows: newest ? [{ id: newest.id, createdAtCursor: dateCursor(newest.createdAt) }] : [], rowCount: newest ? 1 : 0 }
      }
      const after = sql.includes('("createdAt", "id") >')
        ? { createdAt: String(values[3]), id: String(values[4]) } : null
      const through = { createdAt: String(values[1]), id: String(values[2]) }
      const limit = Number(values[after ? 5 : 3])
      const found = pending
        .filter(row => dateCursor(row.createdAt) < through.createdAt
          || dateCursor(row.createdAt) === through.createdAt && row.id <= through.id)
        .filter(row => !after || dateCursor(row.createdAt) > after.createdAt
          || dateCursor(row.createdAt) === after.createdAt && row.id > after.id)
        .slice(0, limit).map(row => ({ ...row, createdAtCursor: dateCursor(row.createdAt) }))
      return { rows: found, rowCount: found.length }
    }
    if (sql.startsWith("UPDATE")) {
      const [id, topic, aggregate, key, payload] = values
      const found = rows.find(row => row.id === id && row.topic === topic && row.aggregateId === aggregate
        && row.idempotencyKey === key && JSON.stringify(row.payload) === payload && row.publishedAt === null)
      if (!found) return { rows: [], rowCount: 0 }
      found.publishedAt = new Date("2026-11-20T00:00:00.000Z")
      found.attemptCount += 1
      return { rows: [], rowCount: 1 }
    }
    throw new Error("unexpected query")
  })
  return { rows, statements, query, pool: { query } as unknown as Pool }
}

function dateCursor(date: Date): string { return date.toISOString().slice(0, -1) }

function response(status: number, body: string | object, redirected = false, contentLength = true): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body)
  const bytes = new TextEncoder().encode(text)
  const headers = new Headers()
  if (contentLength) headers.set("content-length", String(bytes.byteLength))
  return { status, redirected, headers,
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close() } }) } as Response
}

describe("reviewed fill handoff outbox publisher", () => {
  it.each(["queued", "duplicate", "terminal"] as const)("publishes only after exact %s acknowledgement", async status => {
    const state = fixture([entry("outbox_1", "2026-01-01T00:00:00.000Z")])
    const fetcher = vi.fn<typeof fetch>(async (_input, _init) => response(200, { status }))
    const count = await drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })

    expect(count).toBe(1)
    expect(state.rows[0]?.publishedAt).toBeInstanceOf(Date)
    expect(state.rows[0]?.attemptCount).toBe(1)
    expect(fetcher).toHaveBeenCalledOnce()
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe(endpointUrl)
    expect(init?.method).toBe("POST")
    expect(init?.headers).toEqual({ "content-type": "application/json", "x-agent-worker-secret": "worker-secret" })
    expect(JSON.parse(String(init?.body))).toEqual({ outboxId: "outbox_1" })
    expect(Object.keys(JSON.parse(String(init?.body)))).toEqual(["outboxId"])
    expect(init?.redirect).toBe("error")
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(state.statements.every(sql => !/BEGIN|FOR UPDATE/i.test(sql))).toBe(true)
    expect(state.query.mock.calls.every(([input]) => typeof input !== "string" && input.query_timeout === 5_000)).toBe(true)
  })

  it.each([
    { label: "deferred", makeResponse: () => response(200, { status: "deferred" }) },
    { label: "extra response fields", makeResponse: () => response(200, { status: "queued", outboxId: "outbox_1" }) },
    { label: "ambiguous status", makeResponse: () => response(200, '{"status":"deferred","status":"queued"}') },
    { label: "unknown status", makeResponse: () => response(200, { status: "ok" }) },
    { label: "malformed response", makeResponse: () => response(200, "not-json") },
    { label: "oversized response", makeResponse: () => response(200, "x".repeat(2_000)) },
    { label: "redirect", makeResponse: () => response(200, { status: "queued" }, true) },
    { label: "non-200", makeResponse: () => response(503, { status: "queued" }) },
  ])("leaves $label responses pending", async ({ makeResponse }) => {
    const state = fixture([entry("outbox_1", "2026-01-01T00:00:00.000Z")])
    const fetcher = vi.fn(async () => makeResponse())
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).resolves.toBe(0)
    expect(state.rows[0]?.publishedAt).toBeNull()
    expect(state.statements.some(sql => sql.startsWith("UPDATE"))).toBe(false)
  })

  it.each([
    "http://remote.example/api/internal/agent-runtime/reviewed-fill",
    "http://127.1/api/internal/agent-runtime/reviewed-fill",
    "http://2130706433/api/internal/agent-runtime/reviewed-fill",
    "http://localhost/api/internal/agent-runtime/reviewed-fill",
    "http://127.0.0.1.evil.example/api/internal/agent-runtime/reviewed-fill",
    "http://user@127.0.0.1/api/internal/agent-runtime/reviewed-fill",
  ])("rejects insecure or ambiguous target %s", async endpoint => {
    const state = fixture([entry("outbox_1", "2026-01-01T00:00:00.000Z")])
    const fetcher = vi.fn(async () => response(200, { status: "queued" }))
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, endpointUrl: endpoint, fetch: fetcher })).resolves.toBe(0)
    expect(fetcher).not.toHaveBeenCalled()
    expect(state.query).not.toHaveBeenCalled()
  })

  it.each([
    "http://127.0.0.1:3000/api/internal/agent-runtime/reviewed-fill",
    "http://[::1]:3000/api/internal/agent-runtime/reviewed-fill",
  ])("allows literal loopback target %s", async endpoint => {
    const state = fixture([entry("outbox_1", "2026-01-01T00:00:00.000Z")])
    const fetcher = vi.fn(async () => response(200, { status: "queued" }))
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, endpointUrl: endpoint, fetch: fetcher })).resolves.toBe(1)
  })

  it("does not send an oversized UTF-8 encoded request", async () => {
    const state = fixture([entry("a" + "\u0001".repeat(254) + "a", "2026-01-01T00:00:00.000Z")])
    const fetcher = vi.fn(async () => response(200, { status: "queued" }))
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).resolves.toBe(0)
    expect(fetcher).not.toHaveBeenCalled()
    expect(state.rows[0]?.publishedAt).toBeNull()
  })

  it("aborts an unresponsive response body without acknowledging", async () => {
    let bodyController!: ReadableStreamDefaultController<Uint8Array>
    const fetcher = vi.fn(async () => ({ status: 200, redirected: false, headers: new Headers(),
      body: new ReadableStream<Uint8Array>({ start(controller) { bodyController = controller } }) }) as Response)
    const state = fixture([entry("outbox_body", "2026-01-01T00:00:00.000Z")])
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher, timeoutMs: 20 })).resolves.toBe(0)
    expect(state.rows[0]?.publishedAt).toBeNull()
    expect(state.statements.some(sql => sql.startsWith("UPDATE"))).toBe(false)
    expect(bodyController).toBeDefined()
  })

  it("leaves network and database failures pending", async () => {
    const state = fixture([entry("outbox_1", "2026-01-01T00:00:00.000Z")])
    const fetcher = vi.fn(async () => { throw new Error("private failure") })
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).resolves.toBe(0)
    expect(state.rows[0]?.publishedAt).toBeNull()
    state.query.mockRejectedValueOnce(new Error("database unavailable"))
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).rejects.toThrow("database unavailable")
    expect(state.rows[0]?.publishedAt).toBeNull()
  })

  it("caps a chunked response without Content-Length while streaming", async () => {
    const state = fixture([entry("outbox_1", "2026-01-01T00:00:00.000Z")])
    let cancelled = false
    const fetcher = vi.fn(async () => ({
      status: 200, redirected: false, headers: new Headers(),
      body: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(2_000)) },
        cancel() { cancelled = true },
      }),
    }) as Response)
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).resolves.toBe(0)
    expect(cancelled).toBe(true)
    expect(state.rows[0]?.publishedAt).toBeNull()
    expect(state.statements.some(sql => sql.startsWith("UPDATE"))).toBe(false)
  })

  it("rejects malformed outbox rows and exact-CASes a row changed during the request", async () => {
    const malformed = entry("bad", "2026-01-01T00:00:00.000Z", { ...data.payload, sourceTurnId: "forged" })
    const changed = entry("changed", "2026-01-02T00:00:00.000Z")
    const state = fixture([malformed, changed])
    const fetcher = vi.fn(async () => {
      changed.payload = { ...data.payload, approvalId: "approval_changed" }
      return response(200, { status: "queued" })
    })
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).resolves.toBe(0)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(state.rows.every(row => row.publishedAt === null)).toBe(true)
    expect(state.statements.filter(sql => sql.startsWith("UPDATE"))).toHaveLength(1)
  })

  it("advances an oldest-first cursor so a deferred row cannot starve newer handoffs", async () => {
    const secondData = buildReviewedFillHandoffOutboxData({ ...identity, approvalId: "approval_2" })!
    const state = fixture([
      entry("older", "2026-01-01T00:00:00.000Z"),
      entry("newer", "2026-01-02T00:00:00.000Z", secondData.payload, secondData),
    ])
    let calls = 0
    const fetcher = vi.fn(async () => response(200, { status: ++calls === 1 ? "deferred" : "queued" }))
    const one = await drainReviewedFillHandoffOutbox(state.pool, { ...options, batchSize: 1, fetch: fetcher })
    const two = await drainReviewedFillHandoffOutbox(state.pool, { ...options, batchSize: 1, fetch: fetcher })
    expect(one).toBe(0)
    expect(two).toBe(1)
    expect(state.rows.map(row => row.publishedAt !== null)).toEqual([false, true])
  })

  it("retries a deferred row after a finite sweep while newer rows keep arriving", async () => {
    const state = fixture([
      entry("oldest", "2026-01-01T00:00:00.000Z"),
      entry("seed", "2026-01-02T00:00:00.000Z"),
    ])
    let arrivals = 0
    let responses = 0
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      responses += 1
      const { outboxId } = JSON.parse(String(init?.body)) as { outboxId: string }
      if (arrivals < 2) {
        arrivals += 1
        const day = String(arrivals + 2).padStart(2, "0")
        const createdAt = "2026-01-" + day + "T00:00:00.000Z"
        const message = buildReviewedFillHandoffOutboxData({ ...identity, approvalId: "arrival_" + arrivals })!
        state.rows.push(entry("arrival_" + arrivals, createdAt, message.payload, message))
      }
      const status = outboxId === "oldest" && responses === 1 ? "deferred" : "queued"
      return response(200, { status })
    })

    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, batchSize: 1, fetch: fetcher })).resolves.toBe(0)
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, batchSize: 1, fetch: fetcher })).resolves.toBe(1)
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, batchSize: 1, fetch: fetcher })).resolves.toBe(1)
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).outboxId)).toEqual([
      "oldest", "seed", "oldest",
    ])
    expect(state.rows.find(row => row.id === "oldest")?.publishedAt).toBeInstanceOf(Date)

    while (state.rows.some(row => row.publishedAt === null)) {
      await drainReviewedFillHandoffOutbox(state.pool, { ...options, batchSize: 1, fetch: fetcher })
    }
    expect(state.rows.every(row => row.publishedAt instanceof Date)).toBe(true)
    expect(state.rows.map(row => row.id)).toEqual(["oldest", "seed", "arrival_1", "arrival_2"])
  })

  it("aborts the in-flight bounded request and waits for drain completion on close", async () => {
    vi.stubEnv("AGENT_WEB_URL", "https://web.example")
    vi.stubEnv("AGENT_WORKER_SECRET", "worker-secret")
    let observedSignal: AbortSignal | undefined
    const drain = vi.fn((_pool: Pool, signal: AbortSignal) => new Promise<number>(resolve => {
      observedSignal = signal
      signal.addEventListener("abort", () => resolve(0), { once: true })
    }))
    const publisher = startReviewedFillHandoffOutboxPublisher({} as Pool, { pollMs: 30_000, drain })
    await Promise.resolve()
    expect(observedSignal?.aborted).toBe(false)
    await publisher.close()
    expect(observedSignal?.aborted).toBe(true)
    expect(drain).toHaveBeenCalledOnce()
  })

  it("uses the current bridge origin and sends only the bounded outbox identity", async () => {
    vi.stubEnv("AGENT_WEB_URL", "https://primary-web.example/existing-path")
    vi.stubEnv("WEB_APP_URL", "https://secondary-web.example")
    vi.stubEnv("APPLYMATE_WEB_URL", "https://fallback-web.example")
    vi.stubEnv("AGENT_WORKER_SECRET", "test-secret")
    const created = "2026-01-01T00:00:00.000Z"
    const state = fixture([entry("\u0001".repeat(256), created), entry("outbox_1", created)])
    const fetcher = vi.fn<typeof fetch>(async () => response(200, { status: "queued" }))
    await expect(drainReviewedFillHandoffOutbox(state.pool, { fetch: fetcher })).resolves.toBe(1)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      "https://primary-web.example/api/internal/agent-runtime/reviewed-fill",
      expect.objectContaining({ body: '{"outboxId":"outbox_1"}', headers: {
        "content-type": "application/json", "x-agent-worker-secret": "test-secret",
      } }),
    )
    expect(state.rows[0]?.publishedAt).toBeNull()
  })

  it("leaves an accepted handoff pending after a lost response and publishes the same id once on duplicate", async () => {
    const state = fixture([entry("outbox_replay", "2026-01-01T00:00:00.000Z")])
    const accepted = new Set<string>()
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const delivery = JSON.parse(String(init?.body)) as { outboxId: string }
      if (accepted.has(delivery.outboxId)) return response(200, { status: "duplicate" })
      accepted.add(delivery.outboxId)
      throw new Error("Acknowledgement was lost")
    })
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).resolves.toBe(0)
    expect(state.rows[0]?.publishedAt).toBeNull()
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).resolves.toBe(1)
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher })).resolves.toBe(0)
    expect(accepted).toEqual(new Set(["outbox_replay"]))
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(state.rows[0]?.attemptCount).toBe(1)
  })

  it("bounds a stalled request and ignores a late acknowledgement", async () => {
    let finish!: (response: Response) => void
    const fetcher = vi.fn<typeof fetch>(() => new Promise(resolve => { finish = resolve }))
    const state = fixture([entry("outbox_timeout", "2026-01-01T00:00:00.000Z")])
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, fetch: fetcher, timeoutMs: 20 })).resolves.toBe(0)
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    finish(response(200, { status: "queued" }))
    await Promise.resolve()
    expect(state.rows[0]?.publishedAt).toBeNull()
    expect(state.statements.some(sql => sql.startsWith("UPDATE"))).toBe(false)
  })

  it("never sends a pending row to an override outside the reviewed-fill route", async () => {
    const state = fixture([entry("outbox_1", "2026-01-01T00:00:00.000Z")])
    const fetcher = vi.fn<typeof fetch>()
    await expect(drainReviewedFillHandoffOutbox(state.pool, {
      ...options, endpointUrl: "https://web.example/api/internal/agent-runtime/usage", fetch: fetcher,
    })).resolves.toBe(0)
    expect(fetcher).not.toHaveBeenCalled()
    expect(state.query).not.toHaveBeenCalled()
  })

  it("caps a scan and advances by id when many pending rows share one timestamp", async () => {
    const rows = Array.from({ length: 28 }, (_, index) => {
      const id = String(index).padStart(2, "0")
      const message = buildReviewedFillHandoffOutboxData({ ...identity, approvalId: "approval_" + id })!
      return entry("outbox_" + id, "2026-01-01T00:00:00.000Z", message.payload, message)
    })
    const state = fixture(rows)
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const delivery = JSON.parse(String(init?.body)) as { outboxId: string }
      return response(200, { status: delivery.outboxId < "outbox_25" ? "deferred" : "queued" })
    })
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, batchSize: 1_000, fetch: fetcher })).resolves.toBe(0)
    expect(fetcher).toHaveBeenCalledTimes(25)
    await expect(drainReviewedFillHandoffOutbox(state.pool, { ...options, batchSize: 1_000, fetch: fetcher })).resolves.toBe(3)
    expect(fetcher).toHaveBeenCalledTimes(28)
    expect(state.rows.slice(0, 25).every(row => row.publishedAt === null)).toBe(true)
  })

  it("closes a stuck fetch and never acknowledges its late response", async () => {
    let respond!: (result: Response) => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const fetcher = vi.fn<typeof fetch>(() => { entered(); return new Promise(resolve => { respond = resolve }) })
    const state = fixture([entry("outbox_close", "2026-01-01T00:00:00.000Z")])
    const publisher = startReviewedFillHandoffOutboxPublisher(state.pool, { ...options, fetch: fetcher })
    await started
    await publisher.close()
    respond(response(200, { status: "queued" }))
    await Promise.resolve()
    expect(state.rows[0]?.publishedAt).toBeNull()
    expect(state.statements.some(sql => sql.startsWith("UPDATE"))).toBe(false)
  })

  it("joins the admitted drain before close resolves", async () => {
    let release!: () => void
    const drain = vi.fn((_pool: Pool, _signal: AbortSignal) => new Promise<number>(resolve => { release = () => resolve(0) }))
    const publisher = startReviewedFillHandoffOutboxPublisher({} as Pool, { ...options, pollMs: 250, drain })
    await Promise.resolve()
    let finished = false
    const closed = publisher.close().then(() => { finished = true })
    await Promise.resolve()
    expect(finished).toBe(false)
    expect(drain).toHaveBeenCalledOnce()
    release()
    await closed
    expect(finished).toBe(true)
  })

  it("does not block older optional Worker setups when bridge configuration is absent", async () => {
    vi.stubEnv("AGENT_WEB_URL", "")
    vi.stubEnv("WEB_APP_URL", "")
    vi.stubEnv("APPLYMATE_WEB_URL", "")
    vi.stubEnv("AGENT_WORKER_SECRET", "")
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const drain = vi.fn(async () => 0)
    const publisher = startReviewedFillHandoffOutboxPublisher({} as Pool, { drain })
    await publisher.close()
    expect(drain).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith("[reviewed-fill-handoff-outbox] bridge unavailable; publisher disabled")
    error.mockRestore()
  })
})

import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { resolve } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const io = vi.hoisted(() => ({ pool: vi.fn(), lstat: vi.fn(), http: vi.fn() }))
vi.mock("pg", () => ({ Pool: io.pool }))
vi.mock("node:fs/promises", async importOriginal => ({ ...await importOriginal<object>(), lstat: io.lstat }))
vi.mock("node:http", async importOriginal => ({ ...await importOriginal<object>(), request: io.http }))

type RelayRequest = EventEmitter & { method: string; url: string; headers: Record<string, string>; aborted: boolean; pipe: ReturnType<typeof vi.fn> }
type RelayResponse = EventEmitter & { destroyed: boolean; destroy: ReturnType<typeof vi.fn>; writeHead: ReturnType<typeof vi.fn> }
const helperPath: string = "./application-task-full-loop.submit-recovery.fixture-support.mjs"
const { createWorkbenchSubmitRecoveryRelay, runWorkbenchSubmitRecoveryPublisher } = await import(helperPath) as {
  createWorkbenchSubmitRecoveryRelay(env: NodeJS.ProcessEnv, platform: NodeJS.Platform):
    ((request: RelayRequest, response: RelayResponse) => boolean) | undefined
  runWorkbenchSubmitRecoveryPublisher(options: {
    env: NodeJS.ProcessEnv; platform: NodeJS.Platform; input: PassThrough; report: (marker: string) => void
  }): Promise<void>
}

const path = "/__applymate_internal/workbench-submit-enqueue-recovery"
const ready = "WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_READY"
const scanCommitted = "WORKBENCH_SUBMIT_RECOVERY_OWNER_SCAN_COMMITTED"
const scanEmpty = "WORKBENCH_SUBMIT_RECOVERY_OWNER_SCAN_EMPTY"
const topic = "application.submit.enqueue-handoff.v1"
const ownerId = "full-loop-user-synthetic"
const handoffId = "application-submit-enqueue-handoff-" + "0".repeat(64)
const dbUrl = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const redisUrl = "redis://127.0.0.1:6379/15"
const restrictedLogin = "workbench_test_reader"
const secret = randomUUID()
const publisherUrl = "postgresql://" + restrictedLogin + ":" + randomUUID() + "@127.0.0.1:5432/applymate_agent_brain_ci"
const recoverySocket = resolve("isolated", "recovery.sock")

function fixtureEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CI: "true",
    APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "true",
    AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
    AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
    AGENT_RUNTIME_PG_TEST_URL: dbUrl,
    DATABASE_URL: dbUrl,
    RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
    AGENT_TURN_REDIS_TEST_DISPOSABLE: "true",
    AGENT_TURN_REDIS_TEST_URL: redisUrl,
    REDIS_URL: redisUrl,
    AGENT_TEST_TLS_CERT_PATH: "fixture-cert",
    AGENT_TEST_TLS_KEY_PATH: "fixture-key",
    AGENT_TEST_TLS_CA_PATH: "fixture-ca",
    CLOAK_PROXY_URL: "http://127.0.0.1:9443",
    APPLICATION_TASK_FULL_LOOP_SOCKET_PATH: resolve("isolated", "site.sock"),
    APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH: resolve("isolated", "reviewed.sock"),
    WORKBENCH_SUBMIT_RECOVERY_SOCKET: recoverySocket,
    WORKBENCH_SUBMIT_RECOVERY_OWNER_ID: ownerId,
    WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_PG_URL: publisherUrl,
    AGENT_WORKER_SECRET: secret,
    ...overrides,
  }
}

beforeEach(() => {
  io.pool.mockReset()
  io.lstat.mockReset()
  io.http.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

function relayPeers(method = "POST", url = path) {
  const request = Object.assign(new EventEmitter(), {
    method, url, aborted: false, pipe: vi.fn(),
    headers: {
      "content-type": "application/json", "content-length": "91",
      "x-agent-worker-secret": secret, "proxy-authorization": "unused",
    },
  })
  const response = Object.assign(new EventEmitter(), { destroyed: false, destroy: vi.fn(), writeHead: vi.fn() })
  const forwarded = Object.assign(new EventEmitter(), { destroy: vi.fn() })
  const upstream = Object.assign(new EventEmitter(), {
    statusCode: 200, headers: { "content-type": "application/json" }, pipe: vi.fn(),
  })
  return { request, response, forwarded, upstream }
}

describe("one Workbench recovery fixture relay", () => {
  it("only handles the configured exact POST and pipes it to the owned socket", async () => {
    const { request, response, forwarded, upstream } = relayPeers()
    io.lstat.mockResolvedValue({ isSocket: () => true, uid: process.getuid?.(), mode: 0o140600 })
    io.http.mockImplementation((_options, onResponse) => {
      onResponse(upstream)
      return forwarded
    })
    const relay = createWorkbenchSubmitRecoveryRelay(fixtureEnv(), "linux")!

    expect(relay({ ...request, method: "GET" }, response)).toBe(false)
    expect(relay({ ...request, url: path + "?other" }, response)).toBe(false)
    expect(relay({ ...request, url: "http://other.example" + path }, response)).toBe(false)
    expect(io.lstat).not.toHaveBeenCalled()

    expect(relay(request, response)).toBe(true)
    await vi.waitFor(() => expect(request.pipe).toHaveBeenCalledExactlyOnceWith(forwarded))
    expect(io.lstat).toHaveBeenCalledExactlyOnceWith(recoverySocket)
    expect(io.http).toHaveBeenCalledExactlyOnceWith({
      socketPath: recoverySocket, path, method: "POST",
      headers: { "content-type": "application/json", "content-length": "91", "x-agent-worker-secret": secret },
    }, expect.any(Function))
    expect(response.writeHead).toHaveBeenCalledExactlyOnceWith(200, {
      "content-type": "application/json", "cache-control": "no-store",
    })
    expect(upstream.pipe).toHaveBeenCalledExactlyOnceWith(response)
    forwarded.emit("error", new Error("upstream disconnected before response"))
    expect(response.destroy).toHaveBeenCalledOnce()
  })

  it("leaves unconfigured modes alone and rejects an unguarded or aliased socket", () => {
    expect(createWorkbenchSubmitRecoveryRelay({}, "win32")).toBeUndefined()
    expect(() => createWorkbenchSubmitRecoveryRelay(fixtureEnv({ APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: undefined }), "linux")).toThrow()
    expect(() => createWorkbenchSubmitRecoveryRelay(fixtureEnv({
      WORKBENCH_SUBMIT_RECOVERY_SOCKET: resolve("isolated", "reviewed.sock"),
    }), "linux")).toThrow()
    expect(() => createWorkbenchSubmitRecoveryRelay(fixtureEnv({
      WORKBENCH_SUBMIT_RECOVERY_SOCKET: resolve("other", "recovery.sock"),
    }), "linux")).toThrow()
    expect(io.http).not.toHaveBeenCalled()
  })

  it.each([
    { isSocket: () => false, uid: process.getuid?.(), mode: 0o600 },
    { isSocket: () => true, uid: (process.getuid?.() ?? 0) + 1, mode: 0o600 },
    { isSocket: () => true, uid: process.getuid?.(), mode: 0o666 },
  ])("closes without forwarding when the path is not a private owned socket", async stat => {
    const { request, response } = relayPeers()
    io.lstat.mockResolvedValue(stat)
    expect(createWorkbenchSubmitRecoveryRelay(fixtureEnv(), "linux")!(request, response)).toBe(true)
    await vi.waitFor(() => expect(response.destroy).toHaveBeenCalledOnce())
    expect(io.http).not.toHaveBeenCalled()
  })
})

type Sql = { text: string; values: unknown[] }
function fixturePool(options: {
  pending?: boolean; emptyPage?: boolean; restricted?: boolean; scoped?: boolean; gateCommit?: Promise<void>; scanTag?: string
} = {}) {
  const statements: Array<Sql & { transaction: number }> = []
  const commitSubmitted = vi.fn()
  const release = vi.fn()
  const pool = {
    query: vi.fn(async () => ({ rows: [{ restricted: options.restricted ?? true }] })),
    connect: vi.fn(),
    end: vi.fn(async () => {}),
  }
  let transactions = 0
  pool.connect.mockImplementation(async () => {
    const transaction = ++transactions
    const query = vi.fn(async (input: string | Sql, parameters: unknown[] = []) => {
      const { text, values } = typeof input === "string" ? { text: input, values: parameters } : input
      statements.push({ text, values, transaction })
      if (text.startsWith("SELECT set_config")) return { command: "SELECT", rows: [{ set_config: values[1] }] }
      if (text.includes("row_security_active")) return { command: "SELECT", rows: [{ active: transaction === 1 || options.scoped !== false }] }
      if (text.includes('FROM "agent_outbox"')) {
        const pending = values[4] && options.pending && (values[3] === null || !options.emptyPage)
        const rows = pending ? [{ ownerId, handoffId }] : []
        return { command: "SELECT", rows, rowCount: rows.length }
      }
      if (text === "COMMIT" && transaction > 1) {
        commitSubmitted()
        await options.gateCommit
        return { command: options.scanTag ?? "COMMIT", rows: [] }
      }
      return { command: text, rows: [] }
    })
    return { query, release }
  })
  io.pool.mockImplementation(function () { return pool })
  return { pool, statements, commitSubmitted, release }
}

function startChild(options: { env?: NodeJS.ProcessEnv; report?: (marker: string) => void } = {}) {
  const input = new PassThrough()
  const report = vi.fn(options.report)
  const running = runWorkbenchSubmitRecoveryPublisher({ env: options.env ?? fixtureEnv(), platform: "linux", input, report })
  return { input, report, running }
}

describe("Workbench recovery publisher-only child", () => {
  it.each([
    { WORKBENCH_SUBMIT_RECOVERY_OWNER_ID: "ordinary-user" },
    { WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_PG_URL: dbUrl },
    { WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_PG_URL: publisherUrl + "?host=remote.example" },
    { WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_PG_URL: publisherUrl.replace("127.0.0.1", "localhost") },
    { WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_PG_URL: publisherUrl.replace("applymate_agent_brain_ci", "other") },
    { AGENT_WORKER_SECRET: undefined },
    { AGENT_RUNTIME_PG_TEST_DISPOSABLE: "false" },
  ] satisfies NodeJS.ProcessEnv[])("fails closed before connecting with an invalid protected input", async overrides => {
    const child = startChild({ env: fixtureEnv(overrides) })
    await expect(child.running).rejects.toThrow()
    expect(io.pool).not.toHaveBeenCalled()
    expect(child.report).not.toHaveBeenCalled()
  })

  it("checks the actual restricted login before issuing an owner scan", async () => {
    const { pool } = fixturePool({ restricted: false })
    const child = startChild()
    await expect(child.running).rejects.toThrow("workbench_submit_recovery_fixture_unavailable")
    expect(pool.query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: expect.stringContaining("r.rolsuper OR r.rolbypassrls"),
      values: [restrictedLogin],
    }))
    expect(pool.connect).not.toHaveBeenCalled()
    expect(pool.end).toHaveBeenCalledOnce()
    expect(child.report).not.toHaveBeenCalled()
  })

  it("emits both scan markers after the empty upper-key transaction commits", async () => {
    let finishCommit!: () => void
    const gateCommit = new Promise<void>(resolveCommit => { finishCommit = resolveCommit })
    const { statements, commitSubmitted } = fixturePool({ gateCommit })
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetcher)
    const child = startChild()
    try {
      await vi.waitFor(() => expect(commitSubmitted).toHaveBeenCalledOnce())
      expect(child.report.mock.calls).toEqual([[ready]])
      expect(statements.filter(statement => statement.text.includes('FROM "agent_outbox"')).map(read => read.values.slice(2)))
        .toEqual([[null, null, 0], [null, null, 1]])
      finishCommit()
      await vi.waitFor(() => expect(child.report.mock.calls).toEqual([[ready], [scanCommitted], [scanEmpty]]))
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      finishCommit()
      child.input.end()
      await child.running
    }
  })

  it("reports only a committed scan when its upper-key read is nonempty and its bounded page is empty", async () => {
    const { statements } = fixturePool({ pending: true, emptyPage: true })
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetcher)
    const child = startChild()
    try {
      await vi.waitFor(() => expect(child.report).toHaveBeenCalledWith(scanCommitted))
      const firstScan = statements.filter(statement => statement.transaction === 2 && statement.text.includes('FROM "agent_outbox"'))
      expect(firstScan.map(read => read.values.slice(2))).toEqual([[null, null, 1], [null, handoffId, 25]])
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      child.input.end()
      await child.running
    }
    expect(child.report.mock.calls).toEqual([[ready], [scanCommitted]])
  })

  it("does not claim a scan commit when PostgreSQL returns a rollback tag", async () => {
    const { commitSubmitted } = fixturePool({ scanTag: "ROLLBACK" })
    vi.stubGlobal("fetch", vi.fn<typeof fetch>())
    const child = startChild()
    try {
      await vi.waitFor(() => expect(commitSubmitted).toHaveBeenCalledOnce())
    } finally {
      child.input.end()
      await child.running
    }
    expect(child.report.mock.calls).toEqual([[ready]])
  })

  it("publishes no marker or request if runtime owner RLS fails after readiness", async () => {
    const { statements } = fixturePool({ scoped: false })
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetcher)
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const child = startChild()
    try {
      await vi.waitFor(() => expect(statements.some(sql => sql.transaction === 2 && sql.text === "ROLLBACK")).toBe(true))
      expect(child.report.mock.calls).toEqual([[ready]])
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      child.input.end()
      try { await child.running }
      finally { log.mockRestore() }
    }
  })

  it("closes and joins on a broken parent command stream", async () => {
    const { pool, commitSubmitted } = fixturePool()
    vi.stubGlobal("fetch", vi.fn<typeof fetch>())
    const child = startChild()
    await vi.waitFor(() => expect(commitSubmitted).toHaveBeenCalledOnce())
    child.input.write("x".repeat(65))
    await expect(child.running).rejects.toThrow("workbench_submit_recovery_fixture_unavailable")
    expect(child.input.closed).toBe(true)
    expect(pool.end).toHaveBeenCalledOnce()
  })

  it("forwards the real scanned hint, aborts the delivery, and joins before closing the pool", async () => {
    const { pool, release } = fixturePool({ pending: true })
    const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}))
    vi.stubGlobal("fetch", fetcher)
    pool.end.mockImplementation(async () => {
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(release).toHaveBeenCalledTimes(2)
    })
    const child = startChild()
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
      expect(child.report.mock.calls).toEqual([[ready], [scanCommitted]])
      expect(fetcher).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:9443" + path, expect.objectContaining({
        body: JSON.stringify({ ownerId, handoffId }),
        headers: { "content-type": "application/json", "x-agent-worker-secret": secret },
        redirect: "error",
      }))
      expect(pool.end).not.toHaveBeenCalled()
    } finally {
      child.input.write("shut")
      child.input.write("down\n")
      await child.running
    }
    expect(child.input.closed).toBe(true)
    expect(pool.end).toHaveBeenCalledOnce()
  })
})

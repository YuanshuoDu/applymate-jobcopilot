import { runInNewContext } from "node:vm"
import { describe, expect, it, vi } from "vitest"
import {
  assertReviewedFinalSourceHttp, observeReviewedFinalWorkbenchStream, requireReviewedFinalWorkbench, reviewedFinalSourceKeys,
} from "./task-graph-reviewed-final-workbench.fixture.js"

const origin = "http://127.0.0.1:3100"
const database = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const redis = "redis://127.0.0.1:6379/15"
const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const check = { kind: "candidate_count_gte", minimum: 4 }
const sources = [
  { nodeIndex: 0, role: "scout", goal: "Discover the first group", checks: [check] },
  { nodeIndex: 1, role: "scout", goal: "Discover the second group", checks: [check] },
  { nodeIndex: 4, role: "analyst", goal: "Verify findings", checks: [{ kind: "finding_count_gte", minimum: 1 }] },
] as const
const key = (char: string) => "src_" + char.repeat(43)
const expected = { finalItemId: "final", text: "Réponse", graphRevision: 7, historicalIndices: [2, 3], historicalKeys: [key("H"), key("I")],
  sources, privateValues: ["db-only-child-id", "db-only-proof-digest"] }
const item = {
  sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, itemId: expected.finalItemId,
  sequence: "10", type: "item.completed",
  payload: { itemId: expected.finalItemId, status: "completed", content: { text: "Réponse",
    taskGraphSources: {
      schemaVersion: "agent-harness.v2.task-graph-sources.v2", graphRevision: expected.graphRevision,
      historicalNodeIndices: expected.historicalIndices, sources: sources.map((source, index) => ({
        nodeIndex: source.nodeIndex, role: source.role, taskStatus: "completed", resultState: "valid", roleResultStatus: "completed",
        sourceKey: key(String(index)),
      })),
    },
  } },
}
const turn = {
  sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, itemId: expected.finalItemId,
  sequence: "11", type: "turn.completed", payload: { turnId: scope.turnId, taskId: scope.rootTaskId, finalItemId: expected.finalItemId },
}
const stream = (finalEvent: unknown = item, terminal: unknown = turn) => ({
  connected: true, items: [{ id: expected.finalItemId, data: JSON.stringify(finalEvent) }], terminal: JSON.stringify(terminal),
})

describe("guarded Workbench selection", () => {
  const guarded = {
    AGENT_REVIEWED_FINAL_WORKBENCH_ORIGIN: origin, AGENT_REVIEWED_FINAL_WORKBENCH_V5_ONLY: "true",
    CI: "true", AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
    AGENT_RUNTIME_PG_TEST_REQUIRED: "true", AGENT_TURN_REDIS_TEST_DISPOSABLE: "true",
    DATABASE_URL: database, DIRECT_URL: database, REDIS_URL: redis, PLATFORM_ENV: "development", RLS_RUNTIME_MODE: "off",
    AUTH_URL: origin, NEXTAUTH_URL: origin,
  }
  it("only enables the browser on the already selected disposable services", () => {
    expect(requireReviewedFinalWorkbench(null, null, {})).toBe(false)
    expect(requireReviewedFinalWorkbench(database, redis, guarded)).toBe(true)
    expect(() => requireReviewedFinalWorkbench(null, redis, guarded)).toThrow("workbench_guard")
  })
  it.each([
    ["AGENT_REVIEWED_FINAL_WORKBENCH_V5_ONLY", "false"],
    ["AGENT_REVIEWED_FINAL_WORKBENCH_ORIGIN", origin + "@" + "external.example.invalid"],
    ["AGENT_REVIEWED_FINAL_WORKBENCH_ORIGIN", "http://localhost:3100"],
    ["DIRECT_URL", "postgresql://external.example.invalid/other"],
    ["REDIS_URL", "redis://127.0.0.1:6379/0"],
    ["AUTH_URL", "https://external.example.invalid"],
    ["AGENT_RUNTIME_PG_TEST_REQUIRED", "false"],
    ["AGENT_PREVIEW_FIXTURE", "1"],
  ])("rejects a conflicting %s before starting the browser", (name, value) => {
    expect(() => requireReviewedFinalWorkbench(database, redis, { ...guarded, [name]: value })).toThrow("workbench_guard")
  })
})

describe("Workbench final event readback", () => {
  it("uses only the current public keys in the exact final item's stream", () => {
    expect(reviewedFinalSourceKeys(stream(), scope, expected)).toEqual([key("0"), key("1"), key("2")])
  })
  it.each([["sessionId", "other-session"], ["turnId", "other-turn"], ["taskId", "other-root"], ["itemId", "other-item"], ["sequence", "9"]])(
    "rejects a different terminal %s", (field, value) => {
      expect(() => reviewedFinalSourceKeys(stream(item, { ...turn, [field]: value }), scope, expected)).toThrow("workbench_sse_binding")
    },
  )
  it("rejects a duplicated final receipt or an old source alias", () => {
    const duplicated = stream()
    duplicated.items.push(duplicated.items[0]!)
    expect(() => reviewedFinalSourceKeys(duplicated, scope, expected)).toThrow("workbench_sse_binding")
    const stale = JSON.stringify(item).replace(key("0"), key("H"))
    expect(() => reviewedFinalSourceKeys({ ...stream(), items: [{ id: "final", data: stale }] }, scope, expected)).toThrow("workbench_sse_source")
  })
  it.each([["proof field", { proof: "hidden" }], ["child ID", { text: "db-only-child-id" }], ["digest", { text: "db-only-proof-digest" }]])(
    "rejects a private %s from the actual final event", (_name, content) => {
      const event = { ...item, payload: { ...item.payload, content: { ...item.payload.content, ...content } } }
      expect(() => reviewedFinalSourceKeys(stream(event), scope, expected)).toThrow("workbench_private_projection")
    },
  )
  it("rejects a private manifest version and a UTF-8 frame over the byte limit", () => {
    const original = JSON.stringify(item)
    const payload = (data: string) => ({ ...stream(), items: [{ id: "final", data }] })
    expect(() => reviewedFinalSourceKeys(payload(original.replace("sources.v2", "sources.v5")), scope, expected)).toThrow("workbench_private_projection")
    expect(() => reviewedFinalSourceKeys(payload(original.replace("Réponse", "é".repeat(8192))), scope, expected)).toThrow("workbench_public_bytes")
  })
})

describe("read-only observer on the mounted Workbench fetch", () => {
  const path = "/api/agent/sessions/session/events"
  const frame = (event: typeof item | typeof turn) => `event: ${event.type}\nid: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`
  function installResponse(bytes: Uint8Array, url = origin + path, limit = 8192) {
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      const split = bytes.indexOf(195) + 1
      controller.enqueue(bytes.subarray(0, split))
      controller.enqueue(bytes.subarray(split))
      controller.close()
    } })
    const response = new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } })
    Object.defineProperty(response, "url", { value: url })
    const browser = { fetch: vi.fn<typeof fetch>().mockResolvedValue(response), reviewedFinalStream: undefined } as {
      fetch: typeof fetch; reviewedFinalStream?: Parameters<typeof reviewedFinalSourceKeys>[0]
    }
    runInNewContext(`(${observeReviewedFinalWorkbenchStream.toString()})(options)`, {
      window: browser, location: new URL(origin), URL, TextDecoder, TextEncoder, options: { path, scope, limit, frameLimit: 8192 },
    })
    return { browser, response }
  }

  it("observes the same unmodified response and handles split UTF-8 frames", async () => {
    const frames = frame({ ...turn, turnId: "other-turn" }) + frame(item) + frame(turn)
    const { browser, response } = installResponse(Buffer.from(frames))
    expect(await browser.fetch(path)).toBe(response)
    expect(await response.text()).toBe(frames)
    await vi.waitFor(() => expect(browser.reviewedFinalStream?.terminal).toBeTruthy())
    expect(reviewedFinalSourceKeys(browser.reviewedFinalStream!, scope, expected)).toHaveLength(3)
  })
  it("leaves other origins untouched and fails closed at the observed stream byte bound", async () => {
    const bytes = Buffer.from(frame(item) + frame(turn))
    const other = installResponse(bytes, "http://127.0.0.1:3101" + path)
    await other.browser.fetch(path)
    expect(other.browser.reviewedFinalStream?.connected).toBe(false)
    const overLimit = installResponse(bytes, origin + path, bytes.length - 1)
    await overLimit.browser.fetch(path)
    await vi.waitFor(() => expect(overLimit.browser.reviewedFinalStream?.invalid).toBe(true))
    expect(overLimit.browser.reviewedFinalStream?.terminal).toBeUndefined()
  })
})

describe("authenticated source GET response proof", () => {
  const detail = { task: { goal: sources[0].goal, role: "scout", taskStatus: "completed", resultState: "valid", roleResultStatus: "completed",
    verification: { status: "passed", checks: [{ ...check, status: "passed" }] },
  } }
  function http(status: number, value: unknown, headers: Record<string, string> = {}) {
    return { status: () => status, headers: () => ({ "cache-control": "private, no-store", "content-type": "application/json", ...headers }),
      body: vi.fn(async () => Buffer.from(JSON.stringify(value))) }
  }
  it("requires the private uncached verified detail with the expected check", async () => {
    const source = sources[0]
    await expect(assertReviewedFinalSourceHttp(http(200, detail), source, [])).resolves.toBeUndefined()
    await expect(assertReviewedFinalSourceHttp(http(200, detail, { "cache-control": "public" }), source, [])).rejects.toThrow("workbench_http_detail")
    await expect(assertReviewedFinalSourceHttp(http(200, detail), { ...source, checks: [{ ...check, minimum: 3 }] }, [])).rejects.toThrow("workbench_http_checks")
  })
  it("requires the actual unavailable response rather than login redirects or arbitrary not-found pages", async () => {
    const coded = { error: { code: "task_graph_source_unavailable", message: "Related task details are unavailable.", details: {} } }
    await expect(assertReviewedFinalSourceHttp(http(404, coded), null, [])).resolves.toBeUndefined()
    await expect(assertReviewedFinalSourceHttp(http(404, { error: "Not found" }), null, [])).rejects.toThrow("workbench_http_unavailable")
    const redirect = http(302, coded)
    await expect(assertReviewedFinalSourceHttp(redirect, null, [])).rejects.toThrow("workbench_http_status")
    expect(redirect.body).not.toHaveBeenCalled()
  })
  it("rejects private proof data and oversized bytes even on valid HTTP statuses", async () => {
    await expect(assertReviewedFinalSourceHttp(http(200, { ...detail, trace: "db-only-child-id" }), sources[0], expected.privateValues))
      .rejects.toThrow("workbench_private_projection")
    await expect(assertReviewedFinalSourceHttp(http(200, { ...detail, padding: "é".repeat(8192) }), sources[0], []))
      .rejects.toThrow("workbench_public_bytes")
  })
})

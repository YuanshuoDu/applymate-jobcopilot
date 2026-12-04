import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildReviewedFillHandoffOutboxData } from "@jobcopilot/shared"

const mocks = vi.hoisted(() => ({ db: {}, receive: vi.fn(), launch: vi.fn() }))
vi.mock("@/lib/db", () => ({ db: mocks.db }))
vi.mock("@/lib/agent/control-plane/commands/application-fill-command", () => ({ startReviewedApplicationFillForReview: mocks.launch }))
vi.mock("@/lib/agent/approval/reviewed-fill-handoff-receiver", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/agent/approval/reviewed-fill-handoff-receiver")>(),
  receiveReviewedFillHandoff: mocks.receive,
}))

import { ReviewedFillHandoffNotFoundError } from "@/lib/agent/approval/reviewed-fill-handoff-receiver"
import { POST } from "./route"

const secret = "reviewed-fill-test-secret"

function request(body: string, credential = secret, extra: Record<string, string> = {}) {
  return new Request("https://worker-bridge.test/api/internal/agent-runtime/reviewed-fill", {
    method: "POST", headers: { "content-type": "application/json", "x-agent-worker-secret": credential, ...extra }, body,
  })
}

describe("reviewed fill Worker bridge", () => {
  beforeEach(() => {
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    mocks.receive.mockReset().mockResolvedValue("queued")
    mocks.launch.mockReset().mockResolvedValue("queued")
  })
  afterEach(() => vi.unstubAllEnvs())

  it("requires the configured Worker secret before inspecting the request", async () => {
    expect((await POST(request('{"outboxId":"handoff"}', "bad-secret"))).status).toBe(401)
    vi.stubEnv("AGENT_WORKER_SECRET", undefined)
    expect((await POST(request('{"outboxId":"handoff"}'))).status).toBe(401)
    expect(mocks.receive).not.toHaveBeenCalled()
  })

  it("uses the same normalized secret as the Worker publisher", async () => {
    vi.stubEnv("AGENT_WORKER_SECRET", `  ${secret}  `)
    expect((await POST(request('{"outboxId":"handoff"}'))).status).toBe(200)
  })

  it.each([
    "", "{", "[]", '{"outboxId":1}', '{"outboxId":" "}', '{"outboxId":" handoff"}',
    '{"outboxId":"handoff","sourceTurnId":"forged"}', '{"outboxId":"one","outboxId":"two"}',
    JSON.stringify({ outboxId: "x".repeat(257) }),
    ' '.repeat(1025) + '{"outboxId":"handoff"}',
  ])("rejects a malformed or unbounded body", async body => {
    expect((await POST(request(body))).status).toBe(400)
    expect(mocks.receive).not.toHaveBeenCalled()
  })

  it("bounds the request both with and without a size claim", async () => {
    expect((await POST(request('{"outboxId":"handoff"}', secret, { "content-length": "1025" }))).status).toBe(400)
    expect(mocks.receive).not.toHaveBeenCalled()
  })

  it.each(["queued", "duplicate", "deferred", "terminal"] as const)("returns only the bounded %s acknowledgement", async status => {
    mocks.receive.mockResolvedValueOnce(status)
    const response = await POST(request('{"outboxId":"handoff"}'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status })
    expect(mocks.receive).toHaveBeenCalledWith(mocks.db, "handoff", expect.any(Function))
  })

  it("returns a scoped failure when the outbox is unavailable", async () => {
    mocks.receive.mockRejectedValueOnce(new ReviewedFillHandoffNotFoundError())
    const response = await POST(request('{"outboxId":"handoff"}'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "Handoff not found" })
  })

  it("passes the receiver's persisted delivery to the existing Fill command", async () => {
    const delivery = { row: { id: "handoff" }, published: false }
    mocks.receive.mockImplementationOnce((_db, _id, dispatch: (value: typeof delivery) => Promise<string>) => dispatch(delivery))
    const response = await POST(request('{"outboxId":"handoff"}'))
    expect(await response.json()).toEqual({ status: "queued" })
    expect(mocks.launch).toHaveBeenCalledExactlyOnceWith(mocks.db, delivery)
  })

  it("passes the real closed receiver's persisted row to the Fill command", async () => {
    const actual = await vi.importActual<typeof import("@/lib/agent/approval/reviewed-fill-handoff-receiver")>(
      "@/lib/agent/approval/reviewed-fill-handoff-receiver")
    const outbox = { id: "handoff", ...buildReviewedFillHandoffOutboxData({ userId: "user", sessionId: "session",
      applicationTaskId: "task", approvalId: "reviewed-application-review:turn", predecessorTurnId: "turn" })!, publishedAt: null }
    Object.assign(mocks.db, { agentOutbox: { findUnique: vi.fn().mockResolvedValue(outbox) } })
    mocks.receive.mockImplementationOnce(actual.receiveReviewedFillHandoff)
    const response = await POST(request('{"outboxId":"handoff"}'))
    expect(await response.json()).toEqual({ status: "queued" })
    const { publishedAt: _publishedAt, ...row } = outbox
    expect(mocks.launch).toHaveBeenCalledExactlyOnceWith(mocks.db, { row, published: false })
  })

  it("keeps temporary and unexpected dispatcher results retryable with a bounded response", async () => {
    mocks.receive.mockRejectedValueOnce(new Error("private diagnostic")).mockResolvedValueOnce({ secret: "private diagnostic" })
    for (let index = 0; index < 2; index++) {
      const response = await POST(request('{"outboxId":"handoff"}'))
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: "Handoff unavailable" })
    }
  })
})

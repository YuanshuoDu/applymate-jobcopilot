import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ recover: vi.fn() }))
vi.mock("../../auto-apply", () => ({ recoverWorkbenchSubmitEnqueueHandoff: mocks.recover }))

import { createWorkbenchSubmitEnqueueReceiver } from "./workbench-submit-enqueue-receiver"

const secret = "local-worker-receiver-secret", endpoint = "https://worker-bridge.test/private-submit-recovery"
const ownerId = "owner_1", handoffId = "application-submit-enqueue-handoff-" + "a".repeat(64)
const nomination = { ownerId, handoffId }, wire = JSON.stringify(nomination)
const encode = (text: string) => new TextEncoder().encode(text)
const receive = createWorkbenchSubmitEnqueueReceiver({ secret })

function request(body: BodyInit | null, settings: { headers?: HeadersInit; method?: string; signal?: AbortSignal } = {}) {
  const headers = new Headers({ "content-type": "application/json", "x-agent-worker-secret": secret })
  new Headers(settings.headers).forEach((value, name) => headers.set(name, value))
  const init: RequestInit & { duplex?: "half" } = {
    body, headers, method: settings.method ?? "POST", signal: settings.signal,
    duplex: body instanceof ReadableStream ? "half" : undefined,
  }
  return new Request(endpoint, init)
}

async function expectResponse(response: Response, code: number, status: string) {
  expect(response.status).toBe(code)
  expect(response.headers.get("content-type")).toMatch(/^application\/json\b/)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(await response.json()).toStrictEqual({ status })
}

describe("private Workbench submit enqueue receiver", () => {
  beforeEach(() => {
    mocks.recover.mockReset().mockResolvedValue({ status: "enqueued" })
  })
  afterEach(() => vi.unstubAllEnvs())

  it("uses only the explicitly configured credential and normalizes its surrounding whitespace", async () => {
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    expect(() => createWorkbenchSubmitEnqueueReceiver({ secret: "   " })).toThrow("Worker credential must be configured")
    await expectResponse(await createWorkbenchSubmitEnqueueReceiver({ secret: `  ${secret}  ` })(request(wire)), 200, "enqueued")
    expect(mocks.recover).toHaveBeenCalledExactlyOnceWith({ userId: ownerId, candidateId: handoffId })
  })

  it("rejects public-style requests and wrong/duplicated Worker credentials before reading the body", async () => {
    const publicRequest = request(wire, { headers: { authorization: `Bearer ${secret}`, cookie: "session=synthetic-session" } })
    publicRequest.headers.delete("x-agent-worker-secret")
    const wrong = request(wire, { headers: { "x-agent-worker-secret": "wrong-worker-secret" } })
    const duplicated = request(wire)
    duplicated.headers.append("x-agent-worker-secret", secret)
    for (const unauthenticated of [publicRequest, wrong, duplicated]) {
      await expectResponse(await receive(unauthenticated), 401, "unavailable")
      expect(unauthenticated.bodyUsed).toBe(false)
    }
    expect(mocks.recover).not.toHaveBeenCalled()
  })

  it("only accepts POST and advertises the method for authenticated callers", async () => {
    const response = await receive(request(null, { method: "GET" }))
    expect(response.headers.get("allow")).toBe("POST")
    await expectResponse(response, 405, "unavailable")
    expect(mocks.recover).not.toHaveBeenCalled()
  })

  it.each(["text/plain", "application/json-patch+json", "application/json; charset=utf-16", "application/json; version=1",
    "application/json, application/json", "application/json; charset=utf-8; charset=utf-8"])("rejects the media type %s", async contentType => {
    const unsupported = request(wire, { headers: { "content-type": contentType } })
    await expectResponse(await receive(unsupported), 415, "unavailable")
    expect(unsupported.bodyUsed).toBe(false)
    expect(mocks.recover).not.toHaveBeenCalled()
  })

  it("rejects a missing media type and unsupported content encoding", async () => {
    const missing = request(wire)
    missing.headers.delete("content-type")
    await expectResponse(await receive(missing), 415, "unavailable")
    await expectResponse(await receive(request(wire, { headers: { "content-encoding": "gzip" } })), 415, "unavailable")
    expect(mocks.recover).not.toHaveBeenCalled()
  })

  it("accepts UTF-8 JSON with either member order and escaped JSON strings", async () => {
    const reversedWire = String.raw`{"handoffId":"${handoffId}","\u006fwnerId":"\u006fwner_1"}`
    await expectResponse(await receive(request(reversedWire, { headers: { "content-type": 'Application/JSON; charset="UTF-8"' } })), 200, "enqueued")
    expect(mocks.recover).toHaveBeenCalledExactlyOnceWith({ userId: ownerId, candidateId: handoffId })
  })

  it.each([
    null, "", "{", "null", "[]", JSON.stringify({ ownerId }), JSON.stringify({ handoffId }),
    JSON.stringify({ ...nomination, receiptNonce: "unexpected" }),
    JSON.stringify({ ...nomination, ownerId: "owner.with.period" }),
    JSON.stringify({ ...nomination, ownerId: "u".repeat(129) }),
    JSON.stringify({ ...nomination, ownerId: ownerId + "\n" }),
    JSON.stringify({ ...nomination, handoffId: handoffId + "\n" }),
    JSON.stringify({ ...nomination, handoffId: handoffId.toUpperCase() }),
    JSON.stringify({ ...nomination, handoffId: handoffId.slice(0, -1) }),
    JSON.stringify({ ...nomination, handoffId: ["other"] }),
    JSON.stringify({ ...nomination, ownerId: 7 }),
    `{"ownerId":"${ownerId}","ownerId":"other_owner","handoffId":"${handoffId}"}`,
    String.raw`{"ownerId":"${ownerId}","handoffId":"${handoffId}","\u0068andoffId":"${handoffId}"}`,
    `{"ownerId":"${ownerId}","handoffId":"${handoffId}"} {"another":"object"}`,
  ])("rejects malformed, mixed or noncanonical nominations", async value => {
    await expectResponse(await receive(request(value)), 400, "unavailable")
    expect(mocks.recover).not.toHaveBeenCalled()
  })

  it("checks the declared length before reading and independently rejects false claims", async () => {
    const knownLarge = request(wire, { headers: { "content-length": "1025" } })
    await expectResponse(await receive(knownLarge), 413, "unavailable")
    expect(knownLarge.bodyUsed).toBe(false)
    for (const length of ["bogus", "7, 7", "1", `${wire.length + 1}`]) {
      await expectResponse(await receive(request(wire, { headers: { "content-length": length } })), 400, "unavailable")
    }
    expect(mocks.recover).not.toHaveBeenCalled()
  })

  it("accepts exactly 1 KiB across chunks and cancels an overlong unknown-length body", async () => {
    const exact = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode(wire.slice(0, 9)))
        controller.enqueue(encode(wire.slice(9) + " ".repeat(1024 - wire.length)))
        controller.close()
      },
    })
    await expectResponse(await receive(request(exact, { headers: { "content-length": "1024" } })), 200, "enqueued")

    const cancel = vi.fn()
    const tooLarge = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode(" ".repeat(900)))
        controller.enqueue(encode("é".repeat(63)))
      },
      cancel,
    })
    const oversized = request(tooLarge)
    await expectResponse(await receive(oversized), 413, "unavailable")
    expect(cancel).toHaveBeenCalledOnce()
    expect(oversized.body?.locked).toBe(false)
    expect(mocks.recover).toHaveBeenCalledOnce()
  })

  it("rejects invalid UTF-8 and a stream error without exposing the cause", async () => {
    await expectResponse(await receive(request(Uint8Array.of(0xc0, 0x80))), 400, "unavailable")
    const failed = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error("synthetic private stream diagnostics")) },
    })
    const broken = request(failed)
    await expectResponse(await receive(broken), 400, "unavailable")
    expect(broken.body?.locked).toBe(false)
    expect(mocks.recover).not.toHaveBeenCalled()
  })

  it("cancels a disconnected request and releases its stream lock before recovering", async () => {
    const abort = new AbortController(), cancel = vi.fn()
    let started!: () => void
    const reading = new Promise<void>(resolve => { started = resolve })
    const incomplete = new ReadableStream<Uint8Array>({
      pull() { started() },
      cancel,
    }, { highWaterMark: 0 })
    const pending = request(incomplete, { signal: abort.signal })
    const result = receive(pending)
    await reading
    abort.abort()
    await expectResponse(await result, 400, "unavailable")
    expect(cancel).toHaveBeenCalledOnce()
    expect(pending.body?.locked).toBe(false)
    expect(mocks.recover).not.toHaveBeenCalled()
  })

  it.each(["enqueued", "acknowledged", "unavailable", "conflict", "expired", "stopped", "ineligible", "retryable"])(
    "returns only the bounded %s recovery status", async status => {
      mocks.recover.mockResolvedValueOnce({ status })
      await expectResponse(await receive(request(wire)), 200, status)
      expect(mocks.recover).toHaveBeenCalledExactlyOnceWith({ userId: ownerId, candidateId: handoffId })
    },
  )

  it("preserves the scoped driver's denial for a stale owner despite valid Worker authentication", async () => {
    mocks.recover.mockImplementation(async ({ userId, candidateId }: { userId: string; candidateId: string }) => ({
      status: userId === ownerId && candidateId === handoffId ? "acknowledged" : "unavailable",
    }))
    await expectResponse(await receive(request(JSON.stringify({ ownerId: "foreign_owner", handoffId }))), 200, "unavailable")
    expect(mocks.recover).toHaveBeenCalledExactlyOnceWith({ userId: "foreign_owner", candidateId: handoffId })
  })

  it("delivers the identical nomination on repeat without introducing a second authority", async () => {
    mocks.recover.mockResolvedValueOnce({ status: "enqueued" }).mockResolvedValueOnce({ status: "acknowledged" })
    await expectResponse(await receive(request(wire)), 200, "enqueued")
    await expectResponse(await receive(request(wire)), 200, "acknowledged")
    expect(mocks.recover.mock.calls).toEqual([
      [{ userId: ownerId, candidateId: handoffId }], [{ userId: ownerId, candidateId: handoffId }],
    ])
  })

  it("treats a thrown driver error and malformed output as transport failures with a closed response", async () => {
    const getter = vi.fn(() => "enqueued")
    const invalid = [
      null, ["enqueued"], { status: "unexpected" }, { status: "enqueued", candidateId: handoffId },
      Object.create({ status: "enqueued" }), { status: "acknowledged", [Symbol()]: true },
      Object.defineProperty({}, "status", { get: getter, enumerable: true }),
    ]
    mocks.recover.mockRejectedValueOnce(new Error("private diagnostic"))
    await expectResponse(await receive(request(wire)), 503, "retryable")
    for (const result of invalid) {
      mocks.recover.mockResolvedValueOnce(result)
      await expectResponse(await receive(request(wire)), 503, "retryable")
    }
    expect(getter).not.toHaveBeenCalled()
  })
})

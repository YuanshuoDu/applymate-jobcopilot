import { afterEach, describe, expect, it, vi } from "vitest"

import {
  createWorkbenchSubmitEnqueueHandoffTarget,
  requireWorkbenchSubmitEnqueueHandoffTransport,
  type WorkbenchSubmitEnqueueHandoffTarget,
} from "./workbench-submit-enqueue-handoff-transport.js"

const endpointUrl = "https://web.example/internal/workbench-submit-enqueue"
const secret = "private-worker-secret"
const ownerId = "owner_1"
const handoffId = "application-submit-enqueue-handoff-" + "a".repeat(64)

function transport(fetcher: typeof fetch, timeoutMs?: number) {
  return requireWorkbenchSubmitEnqueueHandoffTransport(
    createWorkbenchSubmitEnqueueHandoffTarget({ endpointUrl, secret, fetch: fetcher, timeoutMs }),
  )
}

afterEach(() => vi.useRealTimers())

describe("private Workbench submit handoff transport", () => {
  it.each(["enqueued", "acknowledged", "unavailable", "conflict", "expired", "stopped", "ineligible", "retryable"])(
    "passes only the closed %s disposition from the exact authenticated request",
    async status => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status }))
      const signal = new AbortController().signal

      await expect(transport(fetcher)(ownerId, handoffId, signal)).resolves.toBe(status)
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(endpointUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-worker-secret": secret },
        body: JSON.stringify({ ownerId, handoffId }),
        cache: "no-store",
        redirect: "error",
        signal: expect.any(AbortSignal),
      })
    },
  )

  it("binds the configured target and rejects fabricated capabilities", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status: "enqueued" }))
    const options = { endpointUrl, secret, fetch: fetcher }
    const target = createWorkbenchSubmitEnqueueHandoffTarget(options)
    options.endpointUrl = "https://other.example/recovery"
    options.secret = "different-secret"
    expect(() => requireWorkbenchSubmitEnqueueHandoffTransport({ ...target })).toThrow("transport is unavailable")
    expect(() => requireWorkbenchSubmitEnqueueHandoffTransport({} as WorkbenchSubmitEnqueueHandoffTarget)).toThrow()
    await requireWorkbenchSubmitEnqueueHandoffTransport(target)(ownerId, handoffId, new AbortController().signal)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(endpointUrl, expect.objectContaining({
      headers: { "content-type": "application/json", "x-agent-worker-secret": secret },
    }))
  })

  it.each([
    "file:///private", "https://name:password@web.example/private",
    "https://web.example/private?query=1", "https://web.example/private#section", "https://web.example/\nprivate",
  ])("rejects an invalid configured destination", invalidUrl => {
    expect(() => createWorkbenchSubmitEnqueueHandoffTarget({ endpointUrl: invalidUrl, secret })).toThrow()
  })

  it.each([
    "http://127.0.0.1:8080/internal/workbench-submit-enqueue",
    "http://[::1]:8080/internal/workbench-submit-enqueue",
  ])("allows the literal loopback HTTP target %s", async loopbackUrl => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status: "enqueued" }))
    const send = requireWorkbenchSubmitEnqueueHandoffTransport(
      createWorkbenchSubmitEnqueueHandoffTarget({ endpointUrl: loopbackUrl, secret, fetch: fetcher }),
    )
    await expect(send(ownerId, handoffId, new AbortController().signal)).resolves.toBe("enqueued")
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(loopbackUrl, expect.objectContaining({
      headers: { "content-type": "application/json", "x-agent-worker-secret": secret },
      redirect: "error",
    }))
  })

  it.each([
    "http://web.example/recovery", "http://localhost/recovery", "http://127.0.0.2/recovery",
    "http://127.0.0.1.example/recovery", "http://127.0.0.1@web.example/recovery",
    "http://127.1/recovery", "http://2130706433/recovery", "http://0x7f000001/recovery",
    "http://0177.0.0.1/recovery", "http://%31%32%37.0.0.1/recovery",
    "http://[0:0:0:0:0:0:0:1]/recovery", "http://[::ffff:127.0.0.1]/recovery",
    "http:///127.0.0.1/recovery", "http:\\127.0.0.1\\recovery",
  ])("requires HTTPS for the configured target %s", invalidUrl => {
    const fetcher = vi.fn<typeof fetch>()
    expect(() => createWorkbenchSubmitEnqueueHandoffTarget({ endpointUrl: invalidUrl, secret, fetch: fetcher }))
      .toThrow("transport is unavailable")
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("makes no request for an invalid identity, a malformed secret or a closed publisher", async () => {
    const fetcher = vi.fn<typeof fetch>()
    const send = transport(fetcher)
    const controller = new AbortController()
    await expect(send(" owner_1", handoffId, controller.signal)).resolves.toBeNull()
    await expect(send("owner\n1", handoffId, controller.signal)).resolves.toBeNull()
    await expect(send("x".repeat(129), handoffId, controller.signal)).resolves.toBeNull()
    await expect(send(ownerId, handoffId.toUpperCase(), controller.signal)).resolves.toBeNull()
    await expect(send(ownerId, handoffId + "\n", controller.signal)).resolves.toBeNull()
    controller.abort()
    await expect(send(ownerId, handoffId, controller.signal)).resolves.toBeNull()
    expect(() => createWorkbenchSubmitEnqueueHandoffTarget({ endpointUrl, secret: "first\r\nsecond", fetch: fetcher })).toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([
    '{"status":"accepted"}', '{"status":"enqueued","status":"acknowledged"}', '{"status":"enqueued","extra":true}',
    '{"status":null}', '["enqueued"]', '{"status":"enqueued"}[]', '\u00a0{"status":"enqueued"}',
  ])("rejects open or invalid response JSON", async body => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(body))
    await expect(transport(fetcher)(ownerId, handoffId, new AbortController().signal)).resolves.toBeNull()
  })

  it("treats a redirect, non-200 or lost response as a retryable transport miss", async () => {
    const redirected = Response.json({ status: "enqueued" })
    Object.defineProperty(redirected, "redirected", { value: true })
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(redirected)
      .mockResolvedValueOnce(Response.redirect("https://other.example/recovery", 307))
      .mockResolvedValueOnce(Response.json({ status: "enqueued" }, { status: 503 }))
      .mockRejectedValueOnce(new Error("response lost"))
    const send = transport(fetcher)

    for (let attempt = 0; attempt < 4; attempt++) {
      await expect(send(ownerId, handoffId, new AbortController().signal)).resolves.toBeNull()
    }
    expect(fetcher.mock.calls.every(([, options]) => options?.redirect === "error")).toBe(true)
  })

  it("accepts 1 KiB exactly and cancels oversized response streams even without a length header", async () => {
    const exact = '{"status":"enqueued"}'
    const oversizedLength = new Response(exact, { headers: { "content-length": "1025" } })
    const cancel = vi.fn()
    const encoder = new TextEncoder()
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(" ".repeat(512)))
        controller.enqueue(encoder.encode(" ".repeat(513)))
      },
      cancel,
    })
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(exact.padEnd(1_024)))
      .mockResolvedValueOnce(oversizedLength)
      .mockResolvedValueOnce(new Response(oversizedStream))
      .mockResolvedValueOnce(new Response(new Uint8Array([0xff])))
    const send = transport(fetcher)
    const signal = new AbortController().signal

    await expect(send(ownerId, handoffId, signal)).resolves.toBe("enqueued")
    await expect(send(ownerId, handoffId, signal)).resolves.toBeNull()
    await expect(send(ownerId, handoffId, signal)).resolves.toBeNull()
    expect(cancel).toHaveBeenCalledOnce()
    await expect(send(ownerId, handoffId, signal)).resolves.toBeNull()
  })

  it("bounds a timed out call and aborts the response body on shutdown", async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(() => {}))
    const cancel = vi.fn()
    fetcher.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
    const send = transport(fetcher, 50)
    const controller = new AbortController()

    const missed = send(ownerId, handoffId, controller.signal)
    const timeoutSignal = fetcher.mock.calls[0]?.[1]?.signal
    await vi.advanceTimersByTimeAsync(50)
    expect(timeoutSignal?.aborted).toBe(true)
    await expect(missed).resolves.toBeNull()

    const closed = send(ownerId, handoffId, controller.signal)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await expect(closed).resolves.toBeNull()
    expect(cancel).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})

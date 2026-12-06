import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ReviewedSubmissionStartAck } from "./application-submission-route-gate.js"
// @ts-expect-error Fixture-only JavaScript module has no declaration; Vitest resolves it directly.
import { REVIEWED_MULTIPART_PATH, REVIEWED_MULTIPART_URL, REVIEWED_COMPLETED_FILL_PATH,
  REVIEWED_COMPLETED_FILL_URL, provisionReviewedSubmitTransport } from "./application-task-full-loop.reviewed-submit-transport.mjs"
// @ts-expect-error Fixture-only JavaScript module has no declaration; Vitest resolves it directly.
import { REVIEWED_COVER_LETTER } from "./application-task-full-loop.fixture-support.mjs"

class FakeSocket extends EventEmitter {
  authorized = false
  destroy = vi.fn()
}

class FakeRequest extends EventEmitter {
  destroy = vi.fn()
  end = vi.fn<(body: Buffer) => void>()
}

type HttpsOptions = {
  hostname: string
  path: string
  method: string
  headers: Record<string, string>
  socketPath?: string
  agent?: false
  signal?: AbortSignal
  createConnection?: () => FakeSocket
}

const io = vi.hoisted(() => ({
  httpsRequest: vi.fn<(options: HttpsOptions, receive: (incoming: Readable) => void) => FakeRequest>(),
  tlsConnect: vi.fn<(options: { path: string; servername: string; ca: Buffer; rejectUnauthorized: boolean }) => FakeSocket>(),
  stat: vi.fn(),
  readFile: vi.fn(),
}))

vi.mock("node:https", async importOriginal => ({
  ...await importOriginal<typeof import("node:https")>(),
  request: io.httpsRequest,
}))
vi.mock("node:tls", () => ({ connect: io.tlsConnect }))
vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  stat: io.stat,
  readFile: io.readFile,
}))

type HeldTransport = Readonly<{
  attemptToken: string
  continue: (signal: AbortSignal) => Promise<ReviewedSubmissionStartAck>
  close: () => Promise<"closed" | "uncertain">
}>
type PreparedFixture = Readonly<{
  prepareHeld: (request: object, attemptToken: string) => HeldTransport | null
  release: (request: object, signal: AbortSignal) => Promise<ReviewedSubmissionStartAck>
  observeReceipt: (signal: AbortSignal) => Promise<Readonly<{ status: "received" | "uncertain"; attemptToken: string }>>
}>
type Header = { name: string; value: string }

const attemptToken = "00000000-0000-4000-8000-000000000001"
const otherToken = "00000000-0000-4000-8000-000000000002"
const attemptHeader = "x-applymate-fixture-attempt"
const socketPath = "/tmp/applymate-fixture.rs"
const ca = Buffer.from("fixture-cert-for-fake-transport")
const resumeBytes = Buffer.from("%PDF-1.0\nfixture")
const fixtureBoundary = "isolated-review-multipart"
const contentType = "multipart/form-data; boundary=" + fixtureBoundary

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function settlement(promise: Promise<unknown>) {
  const settled = vi.fn()
  void promise.then(settled, settled)
  return settled
}

function multipart(resume: Buffer) {
  const part = "--" + fixtureBoundary
  return Buffer.from([
    part, 'Content-Disposition: form-data; name="first_name"', "", "Fixture",
    part, 'Content-Disposition: form-data; name="cover_letter"', "", REVIEWED_COVER_LETTER,
    part, 'Content-Disposition: form-data; name="resume"; filename="resume.pdf"', "Content-Type: application/pdf", "",
    resume.toString(), part + "--", "",
  ].join("\r\n"))
}

async function prepare({
  destination = REVIEWED_MULTIPART_URL,
  headers = Promise.resolve([{ name: "Content-Type", value: contentType }]),
  body = multipart(resumeBytes),
}: { destination?: string; headers?: Promise<Header[]>; body?: Buffer } = {}) {
  const capture = deferred<string>()
  const report = vi.fn((event: string) => {
    if (event.startsWith("REVIEWED_MULTIPART_CAPTURE ")) capture.resolve(event)
  })
  const frame = {}
  const page = Object.assign(new EventEmitter(), { url: () => destination, mainFrame: () => frame })
  const pausedRequest = {
    method: () => "POST",
    url: () => destination,
    redirectedFrom: () => null,
    isNavigationRequest: () => true,
    frame: () => frame,
    postDataBuffer: () => body,
    headersArray: () => headers,
  }
  const prepared: PreparedFixture | null = await provisionReviewedSubmitTransport({
    socketPath, ca, resumePath: "/tmp/resume.pdf", expectedFirstName: "Fixture", report,
  })(page, { method: "POST", url: destination }, attemptToken)
  if (!prepared) throw new Error("reviewed fixture preparation unavailable")
  const observe = () => page.emit("request", pausedRequest)
  return { prepared, pausedRequest, observe, capture: capture.promise, body, report }
}

async function bind(input?: Parameters<typeof prepare>[0]) {
  const fixture = await prepare(input)
  fixture.observe()
  const transport = fixture.prepared.prepareHeld(fixture.pausedRequest, attemptToken)
  if (!transport) throw new Error("exact held fixture preparation unavailable")
  return { ...fixture, transport }
}

function wire() {
  const socket = new FakeSocket()
  const request = new FakeRequest()
  const created = deferred<HttpsOptions>()
  let receiver: ((message: Readable) => void) | undefined
  let suppliedSocket: FakeSocket | undefined
  io.tlsConnect.mockReturnValue(socket)
  io.httpsRequest.mockImplementation((options, receive) => {
    suppliedSocket = options.createConnection?.()
    receiver = receive
    created.resolve(options)
    return request
  })
  return {
    socket, request, created: created.promise,
    suppliedSocket: () => suppliedSocket,
    assign: () => request.emit("socket", socket),
    authorize() {
      socket.authorized = true
      socket.emit("secureConnect")
    },
    receipt(receipt: Readonly<Record<string, string>>) {
      if (!receiver) throw new Error("fake receiver callback unavailable")
      receiver(Object.assign(Readable.from([Buffer.from(JSON.stringify(receipt))]), {
        statusCode: 201, headers: { "content-type": "application/json" },
      }))
    },
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  io.stat.mockResolvedValue({ isFile: () => true, size: resumeBytes.length })
  io.readFile.mockResolvedValue(resumeBytes)
})

describe("Stage 8 held multipart binding", () => {
  it.each([attemptToken, otherToken])("requires exact Request identity and separates local ACK from receipt for %s", async receiptToken => {
    const { prepared, pausedRequest, observe, body, report } = await prepare()
    const network = wire()
    expect(prepared.prepareHeld(pausedRequest, attemptToken)).toBeNull()
    const capturedBody = Buffer.from(body)
    observe()
    body.fill(0)
    expect(prepared.prepareHeld({ ...pausedRequest }, attemptToken)).toBeNull()
    expect(prepared.prepareHeld(pausedRequest, otherToken)).toBeNull()
    const transport = prepared.prepareHeld(pausedRequest, attemptToken)
    if (!transport) throw new Error("exact held fixture preparation unavailable")
    expect(transport.attemptToken).toBe(attemptToken)
    expect(Object.isFrozen(transport)).toBe(true)
    expect(prepared.prepareHeld(pausedRequest, attemptToken)).toBeNull()
    expect(await prepared.release(pausedRequest, new AbortController().signal)).toEqual({ status: "not_started", attemptToken })

    const continueResult = transport.continue(new AbortController().signal)
    const settled = settlement(continueResult)
    const options = await network.created
    expect(network.suppliedSocket()).toBe(network.socket)
    expect(io.tlsConnect).toHaveBeenCalledExactlyOnceWith({
      path: socketPath, servername: "boards.greenhouse.io", ca, rejectUnauthorized: true,
    })
    expect(options).toEqual({
      hostname: "boards.greenhouse.io", path: REVIEWED_MULTIPART_PATH, method: "POST",
      headers: { host: "boards.greenhouse.io", "content-type": contentType, "content-length": String(body.length), [attemptHeader]: attemptToken },
      createConnection: expect.any(Function),
    })
    expect(network.request.end).not.toHaveBeenCalled()
    network.assign()
    expect(network.request.end).toHaveBeenCalledExactlyOnceWith(capturedBody)
    network.request.emit("finish")
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    expect(await prepared.observeReceipt(new AbortController().signal)).toEqual({ status: "uncertain", attemptToken })

    network.authorize()
    expect(await continueResult).toEqual({ status: "started", attemptToken })
    expect(report).toHaveBeenCalledWith("REVIEWED_MULTIPART_START_ACKNOWLEDGED")
    expect(report).not.toHaveBeenCalledWith("REVIEWED_MULTIPART_RECEIPT_VERIFIED")
    const observed = prepared.observeReceipt(new AbortController().signal)
    const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex")
    network.receipt({ attemptToken: receiptToken, bodySha256: digest(capturedBody), resumeSha256: digest(resumeBytes) })
    expect(await observed).toEqual({ status: receiptToken === attemptToken ? "received" : "uncertain", attemptToken })
    network.request.emit("close")
    network.socket.emit("close")
    expect(await transport.close()).toBe("closed")
  })

  it("rejects an unapproved attachment before opening transport", async () => {
    const { transport } = await bind({ body: multipart(Buffer.from("%PDF-1.0\nchanged")) })
    expect(await transport.continue(new AbortController().signal)).toEqual({ status: "not_started", attemptToken })
    expect(await transport.close()).toBe("closed")
    expect(io.httpsRequest).not.toHaveBeenCalled()
    expect(io.tlsConnect).not.toHaveBeenCalled()
  })

  it("keeps the original release path available by default", async () => {
    const { prepared, pausedRequest, observe, body } = await prepare()
    const network = wire()
    const signal = new AbortController().signal
    observe()
    const released = prepared.release(pausedRequest, signal)
    expect(prepared.prepareHeld(pausedRequest, attemptToken)).toBeNull()
    expect(await network.created).toMatchObject({ socketPath, agent: false, signal })
    expect(io.tlsConnect).not.toHaveBeenCalled()
    expect(network.request.end).toHaveBeenCalledExactlyOnceWith(body)
    network.socket.authorized = true
    network.assign()
    network.request.emit("finish")
    expect(await released).toEqual({ status: "started", attemptToken })
  })

  it("supports only the exact private completed-Fill target on the same loopback transport", async () => {
    const { prepared, pausedRequest, observe } = await prepare({ destination: REVIEWED_COMPLETED_FILL_URL })
    const network = wire()
    observe()
    const released = prepared.release(pausedRequest, new AbortController().signal)
    await expect(network.created).resolves.toMatchObject({ path: REVIEWED_COMPLETED_FILL_PATH })
    network.socket.authorized = true
    network.assign()
    network.request.emit("finish")
    await expect(released).resolves.toEqual({ status: "started", attemptToken })

    const denied = await provisionReviewedSubmitTransport({ socketPath, ca, resumePath: "/tmp/resume.pdf",
      expectedFirstName: "Fixture", report: vi.fn() })(
      Object.assign(new EventEmitter(), { url: () => "https://boards.greenhouse.io/example-other/jobs/1", mainFrame: () => ({}) }),
      { method: "POST", url: "https://boards.greenhouse.io/example-other/jobs/1" }, attemptToken,
    )
    expect(denied).toBeNull()
  })
})

describe("Stage 8 held transport termination", () => {
  it("seals synchronously when aborted during capture and never opens a late connection", async () => {
    const headers = deferred<Header[]>()
    const { transport, capture } = await bind({ headers: headers.promise })
    const controller = new AbortController()
    const continued = transport.continue(controller.signal)
    controller.abort()
    expect(await continued).toEqual({ status: "not_started", attemptToken })
    expect(await transport.close()).toBe("closed")
    headers.resolve([{ name: "Content-Type", value: contentType }])
    expect(await capture).toBe("REVIEWED_MULTIPART_CAPTURE bound")
    expect(await transport.continue(new AbortController().signal)).toEqual({ status: "uncertain", attemptToken })
    expect(io.httpsRequest).not.toHaveBeenCalled()
    expect(io.tlsConnect).not.toHaveBeenCalled()
  })

  it("can close the unclaimed handle even if capture never completes", async () => {
    const { transport } = await bind({ headers: deferred<Header[]>().promise })
    expect(await transport.close()).toBe("closed")
    expect(await transport.continue(new AbortController().signal)).toEqual({ status: "not_started", attemptToken })
    expect(io.httpsRequest).not.toHaveBeenCalled()
  })

  it.each(["request", "socket"] as const)("waits for both close events when %s errors and closes first", async first => {
    const { transport, report } = await bind()
    const network = wire()
    const continued = transport.continue(new AbortController().signal)
    const continuedSettled = settlement(continued)
    await network.created
    network[first].emit("error", new Error("fixture-error-with-detail"))
    expect(network.request.destroy).toHaveBeenCalledOnce()
    expect(network.socket.destroy).toHaveBeenCalledOnce()
    const closing = transport.close()
    const closingSettled = settlement(closing)

    network[first].emit("close")
    network.assign()
    network.authorize()
    network.request.emit("finish")
    await Promise.resolve()
    expect(continuedSettled).not.toHaveBeenCalled()
    expect(closingSettled).not.toHaveBeenCalled()
    expect(network.request.end).not.toHaveBeenCalled()
    expect(report.mock.calls).toEqual([["REVIEWED_MULTIPART_CAPTURE bound"]])

    network[first === "request" ? "socket" : "request"].emit("close")
    expect(await continued).toEqual({ status: "uncertain", attemptToken })
    expect(await closing).toBe("closed")
    expect(network.request.destroy).toHaveBeenCalledOnce()
    expect(network.socket.destroy).toHaveBeenCalledOnce()
  })

  it("proves no connection if synchronous request construction failed before invoking the TLS factory", async () => {
    const { transport } = await bind()
    io.httpsRequest.mockImplementationOnce(() => { throw new Error("fixture-start-failed") })
    expect(await transport.continue(new AbortController().signal)).toEqual({ status: "not_started", attemptToken })
    expect(await transport.close()).toBe("closed")
    expect(io.tlsConnect).not.toHaveBeenCalled()
  })

  it("joins both resources after a synchronous end failure", async () => {
    const { transport, report } = await bind()
    const network = wire()
    const continued = transport.continue(new AbortController().signal)
    const continuedSettled = settlement(continued)
    await network.created
    network.authorize()
    network.request.end.mockImplementationOnce(() => {
      network.request.emit("finish")
      throw new Error("fixture-write-failed")
    })
    network.assign()
    expect(network.request.destroy).toHaveBeenCalledOnce()
    expect(network.socket.destroy).toHaveBeenCalledOnce()
    network.socket.emit("close")
    await Promise.resolve()
    expect(continuedSettled).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalledWith("REVIEWED_MULTIPART_START_ACKNOWLEDGED")
    network.request.emit("close")
    expect(await continued).toEqual({ status: "uncertain", attemptToken })
    expect(await transport.close()).toBe("closed")
  })

  it("keeps the failed continuation pending when a partial constructor leaves request ownership uncertain", async () => {
    const { transport } = await bind()
    const network = wire()
    const allocated = deferred<void>()
    io.httpsRequest.mockImplementationOnce(options => {
      options.createConnection?.()
      allocated.resolve(undefined)
      throw new Error("fixture-partial-constructor")
    })
    const continued = transport.continue(new AbortController().signal)
    const continuedSettled = settlement(continued)
    await allocated.promise
    const closing = transport.close()
    const closingSettled = settlement(closing)
    await Promise.resolve()
    expect(network.socket.destroy).toHaveBeenCalledOnce()
    expect(closingSettled).not.toHaveBeenCalled()
    network.socket.emit("close")
    expect(await closing).toBe("uncertain")
    expect(continuedSettled).not.toHaveBeenCalled()
    expect(network.request.end).not.toHaveBeenCalled()
  })

  it("does not mistake cancellation during TLS allocation for absence of a connection", async () => {
    const { transport } = await bind()
    const network = wire()
    const controller = new AbortController()
    io.tlsConnect.mockImplementationOnce(() => {
      controller.abort()
      return network.socket
    })
    const continued = transport.continue(controller.signal)
    const continuedSettled = settlement(continued)
    await network.created
    const closing = transport.close()
    const closingSettled = settlement(closing)
    network.assign()
    await Promise.resolve()
    expect(continuedSettled).not.toHaveBeenCalled()
    expect(closingSettled).not.toHaveBeenCalled()
    expect(network.request.end).not.toHaveBeenCalled()
    expect(network.request.destroy).toHaveBeenCalledOnce()
    expect(network.socket.destroy).toHaveBeenCalledOnce()
    network.socket.emit("close")
    network.request.emit("close")
    expect(await closing).toBe("closed")
    expect(await continued).toEqual({ status: "uncertain", attemptToken })
  })

  it("does not turn a late local ACK into success after aborting an already started write", async () => {
    const { transport, report } = await bind()
    const network = wire()
    const controller = new AbortController()
    const continued = transport.continue(controller.signal)
    const continuedSettled = settlement(continued)
    await network.created
    network.assign()
    expect(network.request.end).toHaveBeenCalledOnce()
    controller.abort()
    expect(network.request.destroy).toHaveBeenCalledOnce()
    expect(network.socket.destroy).toHaveBeenCalledOnce()
    network.authorize()
    network.request.emit("finish")
    await Promise.resolve()
    expect(continuedSettled).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalledWith("REVIEWED_MULTIPART_START_ACKNOWLEDGED")
    network.request.emit("close")
    network.socket.emit("close")
    expect(await continued).toEqual({ status: "uncertain", attemptToken })
  })

  it("makes duplicate continue wait for shutdown without replaying the local ACK or starting another transport", async () => {
    const { transport } = await bind()
    const network = wire()
    const controller = new AbortController()
    const continued = transport.continue(controller.signal)
    const duplicate = transport.continue(new AbortController().signal)
    const duplicateSettled = settlement(duplicate)
    await network.created
    network.assign()
    network.authorize()
    network.request.emit("finish")
    expect(await continued).toEqual({ status: "started", attemptToken })
    expect(duplicateSettled).not.toHaveBeenCalled()
    controller.abort()
    expect(network.request.destroy).toHaveBeenCalledOnce()
    expect(network.socket.destroy).toHaveBeenCalledOnce()
    network.socket.emit("close")
    await Promise.resolve()
    expect(duplicateSettled).not.toHaveBeenCalled()
    network.request.emit("close")
    expect(await duplicate).toEqual({ status: "uncertain", attemptToken })
    expect(io.httpsRequest).toHaveBeenCalledOnce()
    expect(io.tlsConnect).toHaveBeenCalledOnce()
    expect(network.request.end).toHaveBeenCalledOnce()
  })

  it("does not settle on a destroy failure without actual request and socket termination", async () => {
    const { transport } = await bind()
    const network = wire()
    const continued = transport.continue(new AbortController().signal)
    const continuedSettled = settlement(continued)
    await network.created
    network.socket.destroy.mockImplementationOnce(() => { throw new Error("fixture-close-failed") })
    const closing = transport.close()
    const closingSettled = settlement(closing)
    network.request.emit("close")
    await Promise.resolve()
    expect(continuedSettled).not.toHaveBeenCalled()
    expect(closingSettled).not.toHaveBeenCalled()
    network.socket.emit("close")
    expect(await closing).toBe("closed")
    expect(await continued).toEqual({ status: "uncertain", attemptToken })
  })
})

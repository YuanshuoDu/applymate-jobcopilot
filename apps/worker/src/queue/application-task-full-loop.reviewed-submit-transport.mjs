import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { createServer, request as httpsRequest } from "node:https"
import { basename } from "node:path"
import { REVIEWED_COVER_LETTER } from "./application-task-full-loop.fixture-support.mjs"
import { bindReviewedMultipartAttachment, classifyMultipartWireBody, inspectReviewedMultipartBody, inspectReviewedSubmitPreflight, MAX_MULTIPART_BODY_BYTES }
  from "./application-task-full-loop.multipart-capture-diagnostic.mjs"

const HOST = "boards.greenhouse.io"
export const REVIEWED_MULTIPART_PATH = "/example-reviewed-native/jobs/1"
export const REVIEWED_MULTIPART_URL = "https://" + HOST + REVIEWED_MULTIPART_PATH
const ATTEMPT = "x-applymate-fixture-attempt"
const MAX_BODY_BYTES = MAX_MULTIPART_BODY_BYTES
const MAX_RECEIPT_BYTES = 1024
const NATIVE_HEADERS = new Set(["content-type", "content-length", "content-encoding"])
const RECEIVER_HEADERS = new Set([...NATIVE_HEADERS, "host", ATTEMPT, "transfer-encoding"])

const hash = body => createHash("sha256").update(body).digest("hex")
const exactToken = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const multipartType = value => typeof value === "string" && value.length <= 256
  && /^multipart\/form-data\s*;\s*boundary=/i.test(value) && !/[\r\n]/.test(value)
const identityEncoding = value => value === undefined || /^identity$/i.test(value.trim())
function selectedHeaders(entries, wanted) {
  const values = new Map()
  for (const { name, value } of entries) {
    const key = name.toLowerCase()
    if (!wanted.has(key)) continue
    if (values.has(key) || typeof value !== "string" || /[\r\n]/.test(value)) return null
    values.set(key, value)
  }
  return values
}

async function readBounded(stream, limit) {
  const chunks = []
  let length = 0
  for await (const chunk of stream) {
    length += chunk.length
    if (length > limit) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}

export function createReviewedSubmitReceiver(certificates, report) {
  let armed = false, spent = false, pending = null
  let reviewedReceiverRequestCount = 0, reviewedReceiverAcceptedCount = 0, reviewedReceiverReceiptCount = 0
  const deny = (incoming, outgoing) => {
    incoming.resume()
    if (!outgoing.destroyed) outgoing.writeHead(403, { connection: "close" }).end()
  }
  const receive = async (incoming, outgoing) => {
    reviewedReceiverRequestCount += 1
    if (!armed || spent || incoming.method !== "POST" || incoming.url !== REVIEWED_MULTIPART_PATH) return deny(incoming, outgoing)
    const entries = []
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
      entries.push({ name: incoming.rawHeaders[i], value: incoming.rawHeaders[i + 1] })
    }
    const headers = selectedHeaders(entries, RECEIVER_HEADERS), attemptToken = headers?.get(ATTEMPT)
    const contentType = headers?.get("content-type"), length = Number(headers?.get("content-length"))
    if (headers?.get("host") !== HOST || !exactToken(attemptToken) || !multipartType(contentType)
      || headers.has("transfer-encoding") || !identityEncoding(headers.get("content-encoding"))
      || !Number.isSafeInteger(length) || length < 1 || length > MAX_BODY_BYTES
      || headers.get("content-length") !== String(length)) return deny(incoming, outgoing)
    spent = true
    const body = await readBounded(incoming, MAX_BODY_BYTES)
    if (body?.length !== length) return deny(incoming, outgoing)
    const inspection = await inspectReviewedMultipartBody(body, contentType, REVIEWED_COVER_LETTER)
    if (inspection.kind !== "parsed" || outgoing.destroyed) return deny(incoming, outgoing)
    const attachment = inspection.attachment
    const data = JSON.stringify({ attemptToken, bodySha256: hash(body), resumeSha256: hash(attachment.bytes) })
    pending = { outgoing, data }
    reviewedReceiverAcceptedCount += 1
    report("REVIEWED_MULTIPART_RECEIVER_ACCEPTED")
  }
  return {
    server: createServer(certificates, (incoming, outgoing) => {
      void receive(incoming, outgoing).catch(() => outgoing.destroy())
    }),
    arm() {
      if (armed || spent) return false
      armed = true
      return true
    },
    deliverReceipt() {
      const current = pending
      pending = null
      if (!current || current.outgoing.destroyed) return false
      current.outgoing.writeHead(201, { "content-type": "application/json",
        "content-length": String(Buffer.byteLength(current.data)), connection: "close" }).end(current.data)
      reviewedReceiverReceiptCount += 1
      return true
    },
    stats() { return { reviewedReceiverRequestCount, reviewedReceiverAcceptedCount, reviewedReceiverReceiptCount } },
  }
}

export async function createReviewedFixtureQueueWorker(queue, reviewedTransport, beforeProcess) {
  const [{ Worker }, { createApplyJobProcessor }, { reconcileTerminalSubmitJob }, { getPool }] = await Promise.all([
    import("bullmq"), import("./apply-job-runner.js"), import("./application-submit-outbox-terminal-recovery.js"), import("../db/apply-results.js"),
  ])
  const options = { ...queue.applyWorker.opts, connection: queue.connection, autorun: false }
  await queue.applyWorker.close()
  const processor = createApplyJobProcessor({ isQueuePaused: () => queue.applyQueue.isPaused() }, reviewedTransport)
  const guardedProcessor = beforeProcess ? async job => {
    await beforeProcess(job)
    return processor(job)
  } : processor
  const worker = new Worker(queue.QUEUE_NAME, guardedProcessor, options)
  const reconcile = (job, status) => reconcileTerminalSubmitJob(getPool(), queue.applyQueue, job, status)
    .catch(() => { process.stderr.write("REVIEWED_MULTIPART_QUEUE_RECONCILE_FAILED\n") })
  worker.on("completed", job => reconcile(job, "completed"))
  worker.on("failed", job => {
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) void reconcile(job, "failed")
  })
  return worker
}

async function captureMultipart(request, approvedAttachment, fileName, expectedFirstName) {
  const raw = request.postDataBuffer()
  const wireFailure = classifyMultipartWireBody(raw)
  if (wireFailure) return { status: "attachment_unavailable", detail: wireFailure.reason }
  const body = Buffer.isBuffer(raw) ? Buffer.from(raw) : raw
  const headers = selectedHeaders(await request.headersArray(), NATIVE_HEADERS)
  const contentType = headers?.get("content-type")
  if (!headers || !multipartType(contentType) || !identityEncoding(headers.get("content-encoding"))) {
    return { status: "headers_unavailable", detail: "request_headers_rejected" }
  }
  const parsed = await inspectReviewedMultipartBody(body, contentType, REVIEWED_COVER_LETTER)
  if (parsed.kind !== "parsed") return { status: "attachment_unavailable", detail: parsed.reason }
  const binding = bindReviewedMultipartAttachment(parsed.attachment,
    { fileName, approvedBytes: approvedAttachment, firstName: expectedFirstName })
  if (binding.kind !== "bound") {
    return { status: binding.reason === "attachment_binding_mismatch" ? "attachment_mismatch" : "first_name_mismatch",
      detail: binding.reason }
  }
  // Chromium may omit the wire length while a request is paused. The complete bounded
  // form is required here, including its validated file part and all fixture controls.
  const length = headers.get("content-length")
  if (length !== undefined && length !== String(body.length)) return { status: "length_mismatch", detail: "declared_length_mismatch" }
  return { status: "bound", body, headers: Object.fromEntries(headers),
    bodySha256: hash(body), resumeSha256: hash(approvedAttachment), detail: "bound" }
}

function startProtectedPost(socketPath, ca, capture, attemptToken, signal) {
  let resolveStarted, resolveResponse
  const started = new Promise(resolve => { resolveStarted = resolve })
  const response = new Promise(resolve => { resolveResponse = resolve })
  let authorized = false, flushed = false
  const acknowledge = () => { if (authorized && flushed) resolveStarted("started") }
  const request = httpsRequest({
    socketPath, path: REVIEWED_MULTIPART_PATH, method: "POST", hostname: HOST, servername: HOST, ca,
    rejectUnauthorized: true, agent: false, signal,
    headers: { ...capture.headers, host: HOST, "content-length": String(capture.body.length), [ATTEMPT]: attemptToken },
  }, incoming => {
    incoming.pause()
    incoming.on("error", () => resolveResponse(null))
    resolveResponse(incoming)
  })
  request.once("socket", socket => {
    if (socket.authorized) { authorized = true; acknowledge() }
    else socket.once("secureConnect", () => { authorized = socket.authorized === true; acknowledge() })
  })
  request.once("finish", () => { flushed = true; acknowledge() })
  request.once("error", () => { resolveStarted("uncertain"); resolveResponse(null) })
  request.once("close", () => { resolveStarted("uncertain"); resolveResponse(null) })
  request.end(capture.body)
  return { started, response, abort: () => request.destroy() }
}

export function provisionReviewedSubmitTransport({ socketPath, ca, resumePath, expectedFirstName, report }) {
  return async (page, intent, attemptToken) => {
    const reportMarker = value => { try { report(value) } catch { /* Diagnostics do not affect the guarded request. */ } }
    reportMarker("REVIEWED_MULTIPART_TRANSPORT_CALLBACK_ENTERED")
    const preflight = await inspectReviewedSubmitPreflight({ method: intent.method, intentUrl: intent.url, page, expectedUrl: REVIEWED_MULTIPART_URL,
      token: attemptToken, isExactToken: exactToken, resumePath, expectedFirstName, maxBytes: MAX_BODY_BYTES, statFile: stat, readFile, report: reportMarker })
    if (preflight.kind === "thrown") throw preflight.error
    if (preflight.kind !== "ready") return null
    const { approvedAttachment } = preflight
    reportMarker("REVIEWED_MULTIPART_TRANSPORT_READY")
    let observed, flight, used = false, started = false, observing = false
    let releaseEntered = false
    const inspect = request => {
      if (observed || request.method() !== "POST" || request.url() !== intent.url || request.redirectedFrom() !== null
        || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return
      reportMarker("REVIEWED_MULTIPART_NATIVE_REQUEST_OBSERVED")
      const proof = captureMultipart(request, approvedAttachment, basename(resumePath), expectedFirstName)
        .catch(() => ({ status: "attachment_unavailable", detail: "capture_exception" }))
        .then(capture => {
          try { report("REVIEWED_MULTIPART_CAPTURE " + capture.status) } catch { /* Diagnostics do not affect the guarded request. */ }
          try { report("REVIEWED_MULTIPART_CAPTURE_DETAIL " + capture.detail) } catch { /* Diagnostics do not affect the guarded request. */ }
          return capture
        })
      observed = { request, proof }
    }
    page.on("request", inspect)
    page.once("close", () => page.off("request", inspect))

    return {
      async release(request, signal) {
        if (!releaseEntered) {
          releaseEntered = true
          reportMarker("REVIEWED_MULTIPART_RELEASE_ENTERED")
        }
        const result = (status, outcome) => {
          try { report("REVIEWED_MULTIPART_RELEASE " + outcome) } catch { /* Diagnostics do not affect the guarded request. */ }
          return { status, attemptToken }
        }
        if (used) return result("not_started", "already_used")
        if (signal.aborted) return result("not_started", "signal_aborted")
        used = true
        page.off("request", inspect)
        if (!observed) return result("not_started", "request_not_observed")
        if (observed.request !== request) return result("not_started", "request_mismatch")
        const capture = await observed.proof
        if (capture.status !== "bound") return result("not_started", "capture_rejected")
        if (signal.aborted) return result("not_started", "signal_aborted_after_capture")
        flight = { ...startProtectedPost(socketPath, ca, capture, attemptToken, signal), capture }
        const status = await flight.started
        started = status === "started"
        if (started) {
          try { report("REVIEWED_MULTIPART_START_ACKNOWLEDGED") } catch { /* Diagnostics do not affect the guarded request. */ }
        }
        return result(status, started ? "start_acknowledged" : "start_uncertain")
      },
      async observeReceipt(signal) {
        const sent = flight
        if (!sent || !started || observing || signal.aborted) return { status: "uncertain", attemptToken }
        observing = true
        report("REVIEWED_MULTIPART_RECEIPT_OBSERVING")
        signal.addEventListener("abort", sent.abort, { once: true })
        try {
          const incoming = await sent.response
          if (!incoming || incoming.statusCode !== 201 || incoming.headers["content-type"] !== "application/json") {
            incoming?.destroy()
            return { status: "uncertain", attemptToken }
          }
          const data = await readBounded(incoming, MAX_RECEIPT_BYTES)
          const parsed = data && JSON.parse(data.toString("utf8"))
          if (signal.aborted || !parsed || Object.keys(parsed).sort().join(",") !== "attemptToken,bodySha256,resumeSha256"
            || parsed.attemptToken !== attemptToken || parsed.bodySha256 !== sent.capture.bodySha256
            || parsed.resumeSha256 !== sent.capture.resumeSha256) return { status: "uncertain", attemptToken }
          report("REVIEWED_MULTIPART_RECEIPT_VERIFIED")
          return { status: "received", attemptToken }
        } catch { return { status: "uncertain", attemptToken } }
        finally { signal.removeEventListener("abort", sent.abort) }
      },
    }
  }
}

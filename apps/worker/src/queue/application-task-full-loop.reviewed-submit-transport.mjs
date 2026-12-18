import { createHash } from "node:crypto"
import { createServer, request as httpsRequest } from "node:https"
import { basename } from "node:path"
import { prepareFixtureApprovedResume } from "./application-task-full-loop.completed-fill-native-resume.fixture.mjs"
import { inspectNativeMultipartAttachment } from "./application-task-full-loop.reviewed-native-multipart.fixture-support.mjs"
import { createStage8Transport } from "./application-task-full-loop.stage8-transport.fixture.mjs"
import { REVIEWED_COVER_LETTER } from "./application-task-full-loop.fixture-support.mjs"

const HOST = "boards.greenhouse.io"
export const REVIEWED_MULTIPART_PATH = "/example-reviewed-native/jobs/1"
export const REVIEWED_MULTIPART_URL = "https://" + HOST + REVIEWED_MULTIPART_PATH
export const REVIEWED_COMPLETED_FILL_PATH = "/example-reviewed-submit/jobs/1"
export const REVIEWED_COMPLETED_FILL_URL = "https://" + HOST + REVIEWED_COMPLETED_FILL_PATH
const ATTEMPT = "x-applymate-fixture-attempt"
const MAX_BODY_BYTES = 5 * 1024 * 1024 + 256 * 1024
const MAX_RECEIPT_BYTES = 1024
const NATIVE_HEADERS = new Set(["content-type", "content-length", "content-encoding"])
const RECEIVER_HEADERS = new Set([...NATIVE_HEADERS, "host", ATTEMPT, "transfer-encoding"])
const reviewedPostHeaders = (capture, attemptToken) => ({
  ...capture.headers, host: HOST, "content-length": String(capture.body.length), [ATTEMPT]: attemptToken,
})
const hash = body => createHash("sha256").update(body).digest("hex")
const exactToken = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const contentLengthRelation = (headers, size) => {
  if (!headers) return "unavailable"
  const value = headers.get("content-length")
  if (value === undefined) return "absent"
  const normalized = value.replace(/^[ \t]+|[ \t]+$/g, "")
  if (value.length > 23 || !/^\d+$/.test(normalized)) return "invalid"
  return normalized === String(size) ? "matches" : "mismatch"
}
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
    if (!armed || spent || incoming.method !== "POST"
      || ![REVIEWED_MULTIPART_PATH, REVIEWED_COMPLETED_FILL_PATH].includes(incoming.url)) return deny(incoming, outgoing)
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
    const parsed = await inspectNativeMultipartAttachment(body, contentType, REVIEWED_COVER_LETTER, MAX_BODY_BYTES)
    if (parsed.kind !== "accepted" || outgoing.destroyed) return deny(incoming, outgoing)
    const attachment = parsed.attachment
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
export async function createReviewedFixtureQueueWorker(queue, reviewedTransport) {
  const [{ Worker }, { createApplyJobProcessor }, { reconcileTerminalSubmitJob }, { getPool }] = await Promise.all([
    import("bullmq"), import("./apply-job-runner.js"), import("./application-submit-outbox-terminal-recovery.js"), import("../db/apply-results.js"),
  ])
  const options = { ...queue.applyWorker.opts, connection: queue.connection, autorun: false }
  await queue.applyWorker.close()
  const worker = new Worker(queue.QUEUE_NAME,
    createApplyJobProcessor({ isQueuePaused: () => queue.applyQueue.isPaused() }, reviewedTransport), options)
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
  if (!Buffer.isBuffer(raw) || !raw.length || raw.length > MAX_BODY_BYTES) return { status: "attachment_unavailable", diagnostic: "request_body_unavailable", lengthRelation: "unavailable" }
  const body = Buffer.from(raw)
  const headers = selectedHeaders(await request.headersArray(), NATIVE_HEADERS)
  const contentType = headers?.get("content-type")
  const lengthRelation = contentLengthRelation(headers, body.length)
  if (!headers || !multipartType(contentType) || !identityEncoding(headers.get("content-encoding"))) return { status: "headers_unavailable", lengthRelation }
  const parsed = await inspectNativeMultipartAttachment(body, contentType, REVIEWED_COVER_LETTER, MAX_BODY_BYTES)
  if (parsed.kind !== "accepted") return { status: "attachment_unavailable", diagnostic: parsed.reason, lengthRelation }
  const attachment = parsed.attachment
  if (attachment.name !== fileName || !attachment.bytes.equals(approvedAttachment)) return { status: "attachment_mismatch", lengthRelation }
  if (attachment.firstName !== expectedFirstName) return { status: "first_name_mismatch", lengthRelation }
  // Validate the full bounded form, even when Chromium omits the paused request's wire length.
  const length = headers.get("content-length")
  if (length !== undefined && length !== String(body.length)) return { status: "length_mismatch", lengthRelation }
  return { status: "bound", body, headers: Object.fromEntries(headers),
    bodySha256: hash(body), resumeSha256: hash(approvedAttachment), lengthRelation }
}
function startProtectedPost(socketPath, ca, capture, attemptToken, path, signal) {
  let resolveStarted, resolveResponse
  const started = new Promise(resolve => { resolveStarted = resolve })
  const response = new Promise(resolve => { resolveResponse = resolve })
  let authorized = false, flushed = false
  const acknowledge = () => { if (authorized && flushed) resolveStarted("started") }
  const request = httpsRequest({
    socketPath, path, method: "POST", hostname: HOST, servername: HOST, ca,
    rejectUnauthorized: true, agent: false, signal,
    headers: reviewedPostHeaders(capture, attemptToken),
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
export function provisionReviewedSubmitTransport({ socketPath, ca, resumePath, expectedFirstName, report, nativeResume }) {
  return async (page, intent, attemptToken) => {
    const path = intent.url === REVIEWED_MULTIPART_URL ? REVIEWED_MULTIPART_PATH
      : intent.url === REVIEWED_COMPLETED_FILL_URL ? REVIEWED_COMPLETED_FILL_PATH : null
    if (intent.method !== "POST" || !path || page.url() !== intent.url
      || !exactToken(attemptToken) || !resumePath || !expectedFirstName) return null
    const prepared = await prepareFixtureApprovedResume({ page, intent, expectedUrl: intent.url,
      resumePath, maxBytes: MAX_BODY_BYTES, nativeResume })
    if (!prepared) return null
    const { approvedAttachment, placeApprovedResume } = prepared
    let observed, flight, used = false, started = false, observing = false, releaseReported = false
    const inspect = request => {
      if (observed || request.method() !== "POST" || request.url() !== intent.url || request.redirectedFrom() !== null
        || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return
      const proof = captureMultipart(request, approvedAttachment, basename(resumePath), expectedFirstName)
        .catch(() => ({ status: "attachment_unavailable", diagnostic: "capture_observation_failed" }))
        .then(capture => {
          if (nativeResume === "path-attested") report("REVIEWED_MULTIPART_CONTENT_LENGTH_RELATION " + (capture.lengthRelation ?? "unavailable"))
          report("REVIEWED_MULTIPART_CAPTURE " + capture.status)
          if (capture.diagnostic) report("REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC " + capture.diagnostic)
          return capture
        })
      observed = { request, proof }
    }
    page.on("request", inspect)
    page.once("close", () => page.off("request", inspect))
    return {
      ...(placeApprovedResume ? { placeApprovedResume } : {}),
      ...(nativeResume === "path-attested" ? { observePhase(phase) { report("REVIEWED_MULTIPART_GATE_PHASE " + phase) } } : {}),
      async release(request, signal) {
        if (nativeResume === "path-attested" && !releaseReported) { releaseReported = true; report("REVIEWED_MULTIPART_RELEASE_ENTERED") }
        if (used || signal.aborted) return { status: "not_started", attemptToken }
        used = true
        page.off("request", inspect)
        if (!observed || observed.request !== request) return { status: "not_started", attemptToken }
        const capture = await observed.proof
        if (capture.status !== "bound" || signal.aborted) return { status: "not_started", attemptToken }
        flight = { ...startProtectedPost(socketPath, ca, capture, attemptToken, path, signal), capture }
        const status = await flight.started
        started = status === "started"
        if (started) report("REVIEWED_MULTIPART_START_ACKNOWLEDGED")
        return { status, attemptToken }
      },
      prepareHeld(request, token) { // Stage 8 can reserve the same one-use slot while capture finishes.
        if (used || !observed || observed.request !== request || token !== attemptToken
          || typeof socketPath !== "string" || !socketPath) return null
        used = true
        page.off("request", inspect)
        return createStage8Transport({
          socketPath, ca, host: HOST, path, attemptToken, proof: observed.proof,
          headers: capture => reviewedPostHeaders(capture, attemptToken),
          onStarted(sent) {
            report("REVIEWED_MULTIPART_START_ACKNOWLEDGED")
            flight = sent
            started = true
          },
        })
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

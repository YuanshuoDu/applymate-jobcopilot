import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { createServer, request as httpsRequest } from "node:https"
import { basename } from "node:path"
import { REVIEWED_COVER_LETTER } from "./application-task-full-loop.fixture-support.mjs"
import { isReviewedSubmissionRoutePhase, isReviewedSubmissionRunnerPhase } from "./application-submission-route-protocol.js"
import { bindReviewedMultipartBody, parseReviewedMultipartReceiverAttachment, reviewedRequestProjectionOutcome,
  startReviewedMultipartFileEvidence } from "./application-task-full-loop.reviewed-multipart-body.mjs"
const HOST = "boards.greenhouse.io"
export const REVIEWED_MULTIPART_PATH = "/example-reviewed-native/jobs/1"
export const REVIEWED_MULTIPART_URL = "https://" + HOST + REVIEWED_MULTIPART_PATH
const ATTEMPT = "x-applymate-fixture-attempt"
const MAX_BODY_BYTES = 5 * 1024 * 1024 + 256 * 1024
const MAX_RECEIPT_BYTES = 1024
const MAX_ROUTE_PHASE_RECORDS = 64
const APPLY_JOB_STATES = new Set(["active", "completed_before_fence", "failed_before_fence", "multiple_active", "unobserved"])
const APPLY_JOB_MATCHES = new Set(["exact_worker_task", "same_scope_other_task_id", "no_matching_scope_event"])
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
  const chunks = []; let length = 0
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
  const deny = (incoming, outgoing, reason) => {
    report("REVIEWED_MULTIPART_RECEIVER_DENIED " + reason)
    incoming.resume()
    if (!outgoing.destroyed) outgoing.writeHead(403, { connection: "close" }).end()
  }
  const receive = async (incoming, outgoing) => {
    reviewedReceiverRequestCount += 1; report("REVIEWED_MULTIPART_RECEIVER_PHASE seen")
    if (!armed || spent || incoming.method !== "POST" || incoming.url !== REVIEWED_MULTIPART_PATH) return deny(incoming, outgoing, "route")
    const entries = []
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) entries.push({ name: incoming.rawHeaders[i], value: incoming.rawHeaders[i + 1] })
    const headers = selectedHeaders(entries, RECEIVER_HEADERS), attemptToken = headers?.get(ATTEMPT)
    const contentType = headers?.get("content-type"), length = Number(headers?.get("content-length"))
    if (headers?.get("host") !== HOST || !exactToken(attemptToken) || !multipartType(contentType)
      || headers.has("transfer-encoding") || !identityEncoding(headers.get("content-encoding")) || !Number.isSafeInteger(length)
      || length < 1 || length > MAX_BODY_BYTES || headers.get("content-length") !== String(length)) return deny(incoming, outgoing, "headers")
    spent = true
    const body = await readBounded(incoming, MAX_BODY_BYTES)
    if (body?.length !== length) return deny(incoming, outgoing, "body")
    const attachment = await parseReviewedMultipartReceiverAttachment({ body, contentType, expectedCoverLetter: REVIEWED_COVER_LETTER, maxBodyBytes: MAX_BODY_BYTES })
    if (!attachment || outgoing.destroyed) return deny(incoming, outgoing, "attachment")
    const data = JSON.stringify({ attemptToken, bodySha256: hash(body), resumeSha256: hash(attachment.bytes) })
    pending = { outgoing, data }
    reviewedReceiverAcceptedCount += 1
    report("REVIEWED_MULTIPART_RECEIVER_ACCEPTED")
  }
  return {
    server: createServer(certificates, (incoming, outgoing) => {
      void receive(incoming, outgoing).catch(() => { report("REVIEWED_MULTIPART_RECEIVER_PHASE error"); outgoing.destroy() })
    }),
    arm() { if (armed || spent) return false; armed = true; return true },
    deliverReceipt() {
      const current = pending; pending = null
      if (!current || current.outgoing.destroyed) return false
      current.outgoing.writeHead(201, { "content-type": "application/json", "content-length": String(Buffer.byteLength(current.data)), connection: "close" }).end(current.data)
      reviewedReceiverReceiptCount += 1; return true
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
  const worker = new Worker(queue.QUEUE_NAME, createApplyJobProcessor({ isQueuePaused: () => queue.applyQueue.isPaused() }, reviewedTransport), options)
  const reconcile = (job, status) => reconcileTerminalSubmitJob(getPool(), queue.applyQueue, job, status)
    .catch(() => { process.stderr.write("REVIEWED_MULTIPART_QUEUE_RECONCILE_FAILED\n") })
  worker.on("completed", job => reconcile(job, "completed"))
  worker.on("failed", job => {
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) void reconcile(job, "failed")
  })
  return worker
}
async function captureMultipart(request, page, approvedAttachment, fileName, expectedFirstName) {
  const browserFileEvidence = startReviewedMultipartFileEvidence(page, approvedAttachment, fileName, MAX_BODY_BYTES)
  void browserFileEvidence.catch(() => undefined)
  const diagnostic = Object.fromEntries(("captureThrew requestBodyBuffer requestBodyNonempty requestBodyWithinLimit multipartContentTypeValid identityContentEncoding "
    + "formParsed formFieldsValid filePartPresent fileMimeValid fileSizeNonempty fileSizeWithinLimit fileMetadataValid filePdfMagicValid attachmentNameMatches attachmentBytesMatch firstNameMatches routeProjection "
    + "browserFilePresent browserFileMimeValid browserFileSizeNonempty browserFileSizeWithinLimit browserFileNameMatches browserFileBytesMatch multipartBodyReencoded finalBodyValid").split(" ").map(key => [key, false]))
  diagnostic.routeProjection = "unavailable"
  diagnostic.captureStage = "request_body"
  diagnostic.captureFailureStage = "none"
  try {
    const raw = request.postDataBuffer()
    diagnostic.requestBodyBuffer = Buffer.isBuffer(raw)
    diagnostic.requestBodyNonempty = diagnostic.requestBodyBuffer && raw.length > 0
    diagnostic.requestBodyWithinLimit = diagnostic.requestBodyNonempty && raw.length <= MAX_BODY_BYTES
    if (!diagnostic.requestBodyWithinLimit) return { status: "attachment_unavailable", diagnostic }
    const body = Buffer.from(raw); diagnostic.captureStage = "request_headers"
    const headers = selectedHeaders(await request.headersArray(), NATIVE_HEADERS), contentType = headers?.get("content-type")
    diagnostic.multipartContentTypeValid = multipartType(contentType)
    diagnostic.identityContentEncoding = identityEncoding(headers?.get("content-encoding"))
    if (!headers || !diagnostic.multipartContentTypeValid || !diagnostic.identityContentEncoding) return { status: "headers_unavailable", diagnostic }
    diagnostic.routeProjection = reviewedRequestProjectionOutcome({ method: request.method(), contentType, contentEncoding: headers.get("content-encoding"), contentLength: headers.get("content-length"), body, fieldName: "cover_letter", text: REVIEWED_COVER_LETTER })
    diagnostic.captureStage = "multipart_form"
    const binding = await bindReviewedMultipartBody({ page, body, contentType, approvedAttachment, fileName,
      expectedFirstName, expectedCoverLetter: REVIEWED_COVER_LETTER, maxBodyBytes: MAX_BODY_BYTES, browserFileEvidence })
    if (binding.failureStage) {
      diagnostic.captureThrew = true
      diagnostic.captureFailureStage = binding.failureStage
    }
    Object.assign(diagnostic, binding.checks)
    if (binding.status !== "bound") return { status: "attachment_unavailable", diagnostic }
    diagnostic.captureStage = "attachment_binding"
    if (!diagnostic.attachmentNameMatches || (!diagnostic.attachmentBytesMatch && !diagnostic.multipartBodyReencoded)) return { status: "attachment_mismatch", diagnostic }
    if (!diagnostic.firstNameMatches) return { status: "first_name_mismatch", diagnostic }
    // Chromium may omit wire length while paused; still require the complete bounded and validated form.
    const length = headers.get("content-length")
    if (!diagnostic.multipartBodyReencoded && length !== undefined && length !== String(body.length)) return { status: "length_mismatch", diagnostic }
    diagnostic.captureStage = "bound"
    const nativeHeaders = Object.fromEntries(headers)
    nativeHeaders["content-type"] = binding.contentType
    return { status: "bound", diagnostic, body: binding.body, headers: nativeHeaders, bodySha256: hash(binding.body), resumeSha256: hash(approvedAttachment) }
  } catch { diagnostic.captureThrew = true; diagnostic.captureFailureStage = "outer_capture"; return { status: "attachment_unavailable", diagnostic } }
}
function startProtectedPost(socketPath, ca, capture, attemptToken, signal, report) {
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
    report("REVIEWED_MULTIPART_RELEASE_PHASE socket_assigned")
    const authorize = () => { authorized = socket.authorized === true; report("REVIEWED_MULTIPART_RELEASE_PHASE " + (authorized ? "tls_authorized" : "tls_denied")); acknowledge() }
    if (socket.authorized) authorize(); else socket.once("secureConnect", authorize)
  })
  request.once("finish", () => { flushed = true; report("REVIEWED_MULTIPART_RELEASE_PHASE body_flushed"); acknowledge() })
  request.once("error", () => { report("REVIEWED_MULTIPART_RELEASE_PHASE request_error"); resolveStarted("uncertain"); resolveResponse(null) })
  request.once("close", () => { resolveStarted("uncertain"); resolveResponse(null) })
  request.end(capture.body)
  return { started, response, abort: () => request.destroy() }
}
export function provisionReviewedSubmitTransport({ socketPath, ca, resumePath, expectedFirstName, report, applyJobState }) {
  return async (page, intent, attemptToken) => {
    if (intent.method !== "POST" || intent.url !== REVIEWED_MULTIPART_URL || page.url() !== REVIEWED_MULTIPART_URL
      || !exactToken(attemptToken) || !resumePath || !expectedFirstName) return null
    const file = await stat(resumePath)
    if (!file.isFile() || !file.size || file.size > MAX_BODY_BYTES) return null
    const approvedAttachment = await readFile(resumePath)
    if (approvedAttachment.length !== file.size) return null
    let observed, flight, used = false, started = false, observing = false
    let routePhaseRecordCount = 0
    const inspect = request => {
      if (observed || request.method() !== "POST" || request.url() !== intent.url || request.redirectedFrom() !== null
        || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return
      const proof = captureMultipart(request, page, approvedAttachment, basename(resumePath), expectedFirstName)
        .then(capture => {
          report("REVIEWED_MULTIPART_CAPTURE " + capture.status)
          if (capture.diagnostic) report("REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC " + JSON.stringify(capture.diagnostic))
          return capture
        })
      observed = { request, proof }
    }
    page.on("request", inspect)
    page.once("close", () => page.off("request", inspect))

    return {
      observeRoutePhase(phase) {
        if (!isReviewedSubmissionRoutePhase(phase) || routePhaseRecordCount >= MAX_ROUTE_PHASE_RECORDS) return
        routePhaseRecordCount += 1
        report((isReviewedSubmissionRunnerPhase(phase) ? "REVIEWED_MULTIPART_RUNNER_PHASE " : "REVIEWED_MULTIPART_GATE_PHASE ") + phase)
        if (phase === "fence_inactive" && typeof applyJobState === "function") {
          let state = "unobserved"
          let match
          try {
            const observed = applyJobState?.()
            if (observed && typeof observed === "object" && !Array.isArray(observed)) {
              if (APPLY_JOB_STATES.has(observed.state)) state = observed.state
              if (APPLY_JOB_MATCHES.has(observed.match)) match = observed.match
            }
          } catch { /* Diagnostic only. */ }
          report("REVIEWED_MULTIPART_APPLY_JOB_STATE " + state)
          if (match) report("REVIEWED_MULTIPART_APPLY_JOB_MATCH " + match)
        }
      },
      async release(request, signal) {
        const notStarted = () => { report("REVIEWED_MULTIPART_RELEASE_OUTCOME not_started"); return { status: "not_started", attemptToken } }
        if (used || signal.aborted) return notStarted()
        used = true
        report("REVIEWED_MULTIPART_RELEASE_PHASE entered")
        page.off("request", inspect)
        if (!observed || observed.request !== request) return notStarted()
        const capture = await observed.proof
        if (capture.status !== "bound" || signal.aborted) return notStarted()
        flight = { ...startProtectedPost(socketPath, ca, capture, attemptToken, signal, report), capture }
        report("REVIEWED_MULTIPART_RELEASE_PHASE request_created")
        const status = await flight.started
        started = status === "started"
        report("REVIEWED_MULTIPART_RELEASE_OUTCOME " + status)
        if (started) report("REVIEWED_MULTIPART_START_ACKNOWLEDGED")
        return { status, attemptToken }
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

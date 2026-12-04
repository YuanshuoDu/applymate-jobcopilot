import { createHash } from "node:crypto"
import { request as createHttpRequest } from "node:http"
import { required } from "./application-task-full-loop.fixture-support.mjs"
import { REVIEWED_COVER_LETTER } from "./application-task-full-loop.reviewed-source.fixture.mjs"

const REVIEWED_FILL_BRIDGE_PATH = "/api/internal/agent-runtime/reviewed-fill"
const REVIEWED_NATIVE_PATH = "/example-reviewed-submit/jobs/1"
const MAX_NATIVE_BODY = 5 * 1024 * 1024 + 256 * 1024

async function matchesReviewedNativeForm(chunks, contentType) {
  if (typeof contentType !== "string" || contentType.length > 256 || !/^multipart\/form-data\s*;\s*boundary=/i.test(contentType)) return false
  try {
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": contentType } }).formData()
    const names = [...form.keys()]
    if (names.length !== 3 || new Set(names).size !== 3 || !["first_name", "cover_letter", "resume"].every(name => names.includes(name))) return false
    const firstName = form.get("first_name"), letter = form.get("cover_letter"), resume = form.get("resume")
    if (typeof firstName !== "string" || !firstName.trim() || firstName.length > 256 || letter !== REVIEWED_COVER_LETTER
      || !resume || typeof resume === "string" || resume.name !== "resume.pdf" || resume.type !== "application/pdf"
      || resume.size < 5 || resume.size > 5 * 1024 * 1024) return false
    const bytes = Buffer.from(await resume.arrayBuffer())
    return bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
  } catch { return false }
}

function receiveReviewedNative(request, response, onExact) {
  const chunks = []; let size = 0, finished = false
  const finish = (status, body = "") => {
    if (finished) return
    finished = true
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body)
  }
  request.on("data", chunk => {
    if (finished) return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_NATIVE_BODY) { chunks.length = 0; finish(413); request.resume(); return }
    chunks.push(bytes)
  })
  request.once("error", () => finish(400))
  request.once("end", () => {
    if (finished) return
    void matchesReviewedNativeForm(chunks, request.headers["content-type"]).then(valid => {
      if (!valid) { finish(400); return }
      onExact()
      finish(200, "<!doctype html><title>Application received</title>")
    }).catch(() => finish(400))
  })
}

function listen(server, ...args) {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(...args, () => { server.off("error", reject); resolve() })
  })
}

function createReviewedSiteState() {
  let reviewedGetCount = 0, reviewedMaterialExactCount = 0, reviewedSubmitCount = 0
  let reviewedNativeSubmitCount = 0, reviewedNativeExactCount = 0
  const reviewedHash = createHash("sha256").update(REVIEWED_COVER_LETTER).digest("hex")
  return {
    trace(trace) {
      if (trace?.event !== "input" || trace.field !== "cover_letter" || trace.valueHash !== reviewedHash) return false
      reviewedMaterialExactCount += 1
      return true
    },
    handle(request, response) {
      if (request.url === REVIEWED_NATIVE_PATH) {
        if (request.method === "GET") {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          response.end(`<!doctype html><title>Fixture Application</title><form method="post" enctype="multipart/form-data" action="${REVIEWED_NATIVE_PATH}">
          <label for="first_name">First name</label><input id="first_name" name="first_name" required>
          <label for="cover_letter">Cover letter</label><textarea id="cover_letter" name="cover_letter" required></textarea>
          <label for="resume">Resume</label><input id="resume" name="resume" type="file" accept="application/pdf" required>
          <button id="submit-app" type="submit">Submit application</button></form>`)
          return true
        }
        if (request.method === "POST") {
          reviewedNativeSubmitCount += 1
          receiveReviewedNative(request, response, () => { reviewedNativeExactCount += 1 })
          return true
        }
        return false
      }
      if (request.url !== "/example-reviewed/jobs/1") return false
      if (request.method === "GET") {
        reviewedGetCount += 1
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.end(`<!doctype html><title>Fixture Application</title><form method="post" action="/example-reviewed/jobs/1">
        <label for="first_name">First name</label><input id="first_name" name="first_name" required>
        <label for="cover_letter">Cover letter</label><textarea id="cover_letter" name="cover_letter" required></textarea>
        <button id="submit-app" type="submit">Submit application</button></form>
        <script>document.getElementById('cover_letter').addEventListener('input', async event => {
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(event.target.value));
          const valueHash = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
          fetch('/__trace?' + new URLSearchParams({ event: 'input', field: 'cover_letter', valueHash }), { method: 'POST', keepalive: true }).catch(() => {});
        });</script>`)
        return true
      }
      if (request.method === "POST") {
        reviewedSubmitCount += 1
        request.resume()
        response.writeHead(409).end()
        return true
      }
      return false
    },
    stats() { return { reviewedGetCount, reviewedMaterialExactCount, reviewedSubmitCount, reviewedNativeSubmitCount, reviewedNativeExactCount } },
  }
}

function forwardReviewedFillBridge(request, response) {
  if (request.method !== "POST" || request.url !== REVIEWED_FILL_BRIDGE_PATH) return false
  const forwarded = createHttpRequest({ socketPath: required("APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH"),
    path: REVIEWED_FILL_BRIDGE_PATH, method: "POST", headers: {
      ...(typeof request.headers["content-type"] === "string" ? { "content-type": request.headers["content-type"] } : {}),
      ...(typeof request.headers["x-agent-worker-secret"] === "string" ? { "x-agent-worker-secret": request.headers["x-agent-worker-secret"] } : {}),
    } }, routed => {
    response.writeHead(routed.statusCode ?? 502, { "content-type": routed.headers["content-type"] ?? "application/json" })
    routed.on("aborted", () => response.destroy()); routed.on("error", () => response.destroy()); routed.pipe(response)
  })
  forwarded.on("error", () => response.destroy())
  request.on("aborted", () => forwarded.destroy()); response.on("close", () => forwarded.destroy())
  request.pipe(forwarded)
  return true
}


export { REVIEWED_FILL_BRIDGE_PATH, createReviewedSiteState, forwardReviewedFillBridge, listen }

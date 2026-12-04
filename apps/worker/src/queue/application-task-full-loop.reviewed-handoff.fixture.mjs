import { createHash } from "node:crypto"
import { request as createHttpRequest } from "node:http"
import { required } from "./application-task-full-loop.fixture-support.mjs"
import { REVIEWED_COVER_LETTER } from "./application-task-full-loop.reviewed-source.fixture.mjs"

const REVIEWED_FILL_BRIDGE_PATH = "/api/internal/agent-runtime/reviewed-fill"

function listen(server, ...args) {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(...args, () => { server.off("error", reject); resolve() })
  })
}

function createReviewedSiteState() {
  let reviewedGetCount = 0, reviewedMaterialExactCount = 0, reviewedSubmitCount = 0
  let reviewedSuccessGetCount = 0, reviewedSuccessSubmitCount = 0
  const reviewedHash = createHash("sha256").update(REVIEWED_COVER_LETTER).digest("hex")
  return {
    trace(trace) {
      if (trace?.event !== "input" || trace.field !== "cover_letter" || trace.valueHash !== reviewedHash) return false
      reviewedMaterialExactCount += 1
      return true
    },
    handle(request, response) {
      const successPath = request.url === "/example-reviewed-success/jobs/1"
      if (!successPath && request.url !== "/example-reviewed/jobs/1") return false
      if (request.method === "GET") {
        if (successPath) reviewedSuccessGetCount += 1
        else reviewedGetCount += 1
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.end(`<!doctype html><title>Fixture Application</title><form method="post" action="${successPath ? "/example-reviewed-success/jobs/1" : "/example-reviewed/jobs/1"}">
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
        if (successPath) {
          let bytes = 0
          request.on("data", chunk => { bytes += Buffer.byteLength(chunk) })
          request.on("end", () => {
            if (bytes > 1_048_576) return response.writeHead(413).end()
            reviewedSuccessSubmitCount += 1
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>Application received</title>")
          })
          request.on("error", () => response.destroy())
          request.resume()
          return true
        }
        reviewedSubmitCount += 1
        request.resume()
        response.writeHead(409).end()
        return true
      }
      return false
    },
    stats() { return { reviewedGetCount, reviewedMaterialExactCount, reviewedSubmitCount, reviewedSuccessGetCount, reviewedSuccessSubmitCount } },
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

import { createHash } from "node:crypto"
import { request as createHttpRequest } from "node:http"
import { required } from "./application-task-full-loop.fixture-support.mjs"
import { REVIEWED_COVER_LETTER } from "./application-task-full-loop.reviewed-source.fixture.mjs"

const REVIEWED_FILL_BRIDGE_PATH = "/api/internal/agent-runtime/reviewed-fill"
const REVIEWED_NATIVE_PATH = "/example-reviewed-submit/jobs/1"
const MAX_NATIVE_BODY = 5 * 1024 * 1024 + 256 * 1024
const STOP_ARM = "arm-reviewed-submit-stop "
const STOP_RELEASE = "release-reviewed-submit-stop"
const STOP_FIELDS = ["applicationTaskId", "approvalId", "constraintHash", "fillTurnId", "jobId", "sessionId", "userId", "workerTaskId"]
const STOP_MARKER_SQL = `WITH started AS (UPDATE application_tasks SET "checkpoint" = 'submission_request_started', "updatedAt" = NOW()
  WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4 AND "fillTurnId" = $5
    AND "status" = 'filling' AND "checkpoint" = 'browser_active' RETURNING "id")
  INSERT INTO application_task_events (id, "taskId", type, actor, body, data, "createdAt")
  SELECT 'evt_' || $6, started."id", 'submission_execution_started', 'worker', 'Submit execution started',
    jsonb_build_object('executionId', $6, 'workerTaskId', $7::text, 'applicationTaskId', $1, 'userId', $2, 'jobId', $3,
      'sessionId', $4, 'fillTurnId', $5, 'approvalId', $8::text, 'constraintHash', $9::text), NOW() FROM started RETURNING "id"`
const normalizeSql = text => text.replace(/\s+/g, " ").trim()

/** Test-only cut after the exact marker commits and before the request boundary. */
function installReviewedSubmitStopBarrier(pool, { userId, say, input = process.stdin }) {
  const connect = pool.connect
  let state = "idle", scope = null, held = null, timer = null, buffer = "", closed = false
  const clear = () => { if (timer) clearTimeout(timer); timer = null }
  const failHeld = code => {
    if (!held) return
    const reject = held.reject; held = null; state = "spent"; clear()
    reject(new Error(code))
  }
  const valid = value => value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === STOP_FIELDS.join(",")
    && STOP_FIELDS.every(key => typeof value[key] === "string" && value[key].length > 0 && value[key].length <= 256 && value[key].trim() === value[key])
    && value.userId === userId && /^[a-f0-9]{64}$/.test(value.constraintHash)
  const marker = (text, values) => typeof text === "string" && Array.isArray(values) && values.length === 9
    && normalizeSql(text) === normalizeSql(STOP_MARKER_SQL)
    && values[0] === scope.applicationTaskId && values[1] === scope.userId && values[2] === scope.jobId
    && values[3] === scope.sessionId && values[4] === scope.fillTurnId && typeof values[5] === "string" && values[5].trim().length > 0
    && values[6] === scope.workerTaskId && values[7] === scope.approvalId && values[8] === scope.constraintHash
  const wrapClient = client => {
    let transaction = false, matched = false
    return new Proxy(client, { get(target, key) {
      if (key !== "query") { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value }
      return (...args) => {
        const [text, values] = args
        if (typeof text === "string" && text.trim().toUpperCase() === "BEGIN" && args.length === 1) transaction = true
        const isMarker = Boolean(scope) && (state === "armed" || closed) && transaction && args.length === 2 && marker(text, values)
        const isCommit = matched && typeof text === "string" && text.trim().toUpperCase() === "COMMIT" && args.length === 1
        const isRollback = matched && typeof text === "string" && text.trim().toUpperCase() === "ROLLBACK" && args.length === 1
        if (closed && (isMarker || isCommit)) return Promise.reject(new Error("reviewed_submit_stop_barrier_closed"))
        let result
        try { result = Reflect.apply(target.query, target, args) }
        catch (error) { if (isMarker || isCommit || isRollback) close(); throw error }
        if (isRollback) {
          matched = false; transaction = false
          if (state === "matched") state = "armed"
          return result && typeof result.then === "function" ? result.catch(error => { close(); throw error }) : result
        }
        if (isMarker && result && typeof result.then === "function") return result.then(value => {
          if (value?.rowCount === 1) {
            if (closed || state !== "armed") { close(); throw new Error("reviewed_submit_stop_barrier_closed") }
            matched = true; state = "matched"
          }
          return value
        }, error => { close(); throw error })
        if (!isCommit || !result || typeof result.then !== "function") return result
        matched = false; transaction = false
        return result.then(value => {
          if (value?.command !== "COMMIT" || state !== "matched" || closed) {
            close()
            throw new Error("reviewed_submit_stop_barrier_commit_unconfirmed")
          }
          state = "held"
          try { say("REVIEWED_SUBMIT_STOP_MARKER_COMMITTED") } catch (error) { close(); throw error }
          return new Promise((resolve, reject) => {
            held = { resolve: () => resolve(value), reject }
            timer = setTimeout(() => { say("REVIEWED_SUBMIT_STOP_TIMEOUT"); failHeld("reviewed_submit_stop_barrier_timeout"); close() }, 20_000)
            timer.unref?.()
          })
        }, error => { close(); throw error })
      }
    } })
  }
  const wrappedConnect = function (...args) {
    const result = Reflect.apply(connect, this, args)
    if (!(state === "armed" || closed && scope) || args.length || !result || typeof result.then !== "function") return result
    return result.then(client => state === "armed" || closed && scope ? wrapClient(client) : client)
  }
  pool.connect = wrappedConnect
  const close = () => {
    if (closed) return
    closed = true; failHeld("reviewed_submit_stop_barrier_closed"); state = "spent"; clear()
    input.off("data", onData); input.off("end", close)
    if (!scope && pool.connect === wrappedConnect) pool.connect = connect
  }
  const onData = chunk => {
    buffer += String(chunk)
    if (buffer.length > 4_096) { buffer = ""; say("REVIEWED_SUBMIT_STOP_INVALID"); return }
    const lines = buffer.split("\n"); buffer = lines.pop() ?? ""
    for (const raw of lines) {
      const line = raw.trim()
      if (line === "shutdown") { close(); return }
      if (line === STOP_RELEASE) {
        if (state !== "held" || !held) { say("REVIEWED_SUBMIT_STOP_INVALID"); continue }
        const resolve = held.resolve; held = null; state = "spent"; clear(); say("REVIEWED_SUBMIT_STOP_RELEASED"); resolve()
      } else if (line.startsWith(STOP_ARM)) {
        let value
        try { value = JSON.parse(line.slice(STOP_ARM.length)) } catch { value = null }
        if (state !== "idle" || !valid(value)) { say("REVIEWED_SUBMIT_STOP_INVALID"); continue }
        scope = Object.freeze({ ...value }); state = "armed"; say("REVIEWED_SUBMIT_STOP_ARMED")
      }
    }
  }
  input.on("data", onData); input.on("end", close)
  return { close }
}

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


export { REVIEWED_FILL_BRIDGE_PATH, createReviewedSiteState, forwardReviewedFillBridge, installReviewedSubmitStopBarrier, listen }

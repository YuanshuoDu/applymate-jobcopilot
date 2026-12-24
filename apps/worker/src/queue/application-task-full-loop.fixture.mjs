import { createServer as createHttpsServer } from "node:https"
import { closeFullLoopFixtureWorker } from "./application-task-full-loop.pre-intent-shutdown.fixture.mjs"
import { createServer as createHttpServer, request as createHttpRequest } from "node:http"
import { connect as connectTcp } from "node:net"
import { createHash } from "node:crypto"
import { chmod, readFile, unlink } from "node:fs/promises"
import { HOST, REVIEWED_COVER_LETTER, REVIEWED_FILL_BRIDGE_PATH, REVIEWED_SOURCE_GOAL,
  fixtureModel, required, reviewedChildModel, reviewedMultipartFinalGate, reviewedPlanModel, safeBlockedTarget } from "./application-task-full-loop.fixture-support.mjs"
import { applicationFillStageTrace, traceApplicationFillExecutor } from "./application-task-full-loop.trace-support.mjs"
import { createSettledMultipartFixtureSupport } from "./application-task-full-loop.multipart-settled.fixture-support.mjs"
import { createReviewedFixtureQueueWorker, createReviewedSubmitReceiver, provisionReviewedSubmitTransport,
  REVIEWED_MULTIPART_PATH, REVIEWED_MULTIPART_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

const [, , mode] = process.argv
const SOCKET = process.env.APPLICATION_TASK_FULL_LOOP_SOCKET_PATH
const REVIEWED_FORM_PATH = "/example-reviewed/jobs/1"
const REVIEWED_CONTAINMENT_PATH = "/__reviewed-submit-containment"
const REVIEWED_BROWSER_DENIAL = "reviewed-browser-write-denied"
const stageObserver = process.env.APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST === "true" ? applicationFillStageTrace() : undefined

const SUBMISSION_FAILURE_CODES = new Set(["browser_412", "browser_manual", "browser_failed", "stale_artifact",
  "submission_guard_denied", "reviewed_submission_invalid", "reviewed_submission_adapter_unavailable", "provider_invalid_response"])
function observeSettledSubmitFailureWrites(pool, report, readScope) {
  let writeCount = 0, startedCount = 0
  const wrappedClients = new WeakSet()
  const originalConnect = pool.connect
  const wrapClient = client => {
    if (!client || typeof client !== "object" || typeof client.query !== "function" || wrappedClients.has(client)) return client
    wrappedClients.add(client)
    const pendingFailureWrites = []
    const originalQuery = client.query.bind(client)
    client.query = function (...args) {
      const statement = args[0], values = args[1]
      const scope = readScope()
      const matchesScope = scope && Array.isArray(values) && values[1] === scope.userId && values[2] === scope.jobId
        && values[3] === scope.approvalId && values[4] === scope.constraintHash
      const failureCode = matchesScope && pendingFailureWrites.length < 8 && typeof statement === "string"
        && statement.includes('UPDATE "submission_attempt" SET "state" = \'failed\'')
        ? Array.isArray(values) && typeof values[0] === "string" && SUBMISSION_FAILURE_CODES.has(values[0]) ? values[0] : "other"
        : null
      const commit = typeof statement === "string" && /^\s*COMMIT\s*;?\s*$/i.test(statement)
      const rollback = typeof statement === "string" && /^\s*ROLLBACK\s*;?\s*$/i.test(statement)
      if (failureCode && startedCount < 8) {
        startedCount += 1
        try { report("REVIEWED_MULTIPART_ATTEMPT_FAILURE_STARTED " + failureCode) } catch { /* Diagnostic only. */ }
      }
      const result = originalQuery(...args)
      if (failureCode) return Promise.resolve(result).then(value => {
        const rowCount = value && typeof value === "object" && Number.isSafeInteger(value.rowCount) ? value.rowCount : null
        pendingFailureWrites.push({ code: failureCode, rowCount })
        return value
      })
      if (!commit && !rollback) return result
      return Promise.resolve(result).then(value => {
        if (commit && writeCount < 8) {
          for (const write of pendingFailureWrites) {
            if (writeCount >= 8) break
            writeCount += 1
            const outcome = write.rowCount === 1 ? "row_updated" : write.rowCount === 0 ? "no_row_updated"
              : Number.isSafeInteger(write.rowCount) && write.rowCount > 1 ? "multiple_rows_updated" : "row_count_unavailable"
            try { report("REVIEWED_MULTIPART_ATTEMPT_FAILURE_COMMITTED " + write.code + " " + outcome) } catch { /* Diagnostic only. */ }
          }
        }
        pendingFailureWrites.length = 0
        return value
      }, error => {
        pendingFailureWrites.length = 0
        throw error
      })
    }
    return client
  }
  pool.connect = function (...args) {
    if (typeof args[0] === "function") {
      const callback = args[0]
      args[0] = (error, client, release) => callback(error, wrapClient(client), release)
      return originalConnect.apply(this, args)
    }
    return Promise.resolve(originalConnect.apply(this, args)).then(wrapClient)
  }
}

const tls = async () => {
  const cert = await readFile(required("AGENT_TEST_TLS_CERT_PATH"))
  const key = await readFile(required("AGENT_TEST_TLS_KEY_PATH"))
  await readFile(required("AGENT_TEST_TLS_CA_PATH"))
  return { cert, key }
}
function say(value) { process.stdout.write(`${value}\n`) }
function listen(server, ...args) {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(...args, () => { server.off("error", reject); resolve() })
  })
}
async function startSite() {
  if (!SOCKET) throw new Error("APPLICATION_TASK_FULL_LOOP_SOCKET_PATH_required")
  const reviewedBridgeSocket = required("APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH")
  const reviewedReceiverSocket = `${SOCKET}.rs`
  if (reviewedReceiverSocket === reviewedBridgeSocket) throw new Error("reviewed_submit_socket_conflict")
  const reviewedHash = createHash("sha256").update(REVIEWED_COVER_LETTER).digest("hex")
  await unlink(SOCKET).catch(() => undefined)
  let reviewedBrowserWritesSealed = false
  let deniedBrowserWriteCount = 0
  let submitCount = 0
  let reviewedGetCount = 0, reviewedMaterialExactCount = 0, reviewedSubmitCount = 0
  const requests = []
  const browserTrace = []
  const browserProgress = []
  const blocked = []
  const held = new Set()
  const siteSockets = new Set()
  const proxySockets = new Set()
  const certificates = await tls()
  const site = createHttpsServer(certificates, (request, response) => {
    const requestUrl = new URL(request.url ?? "/", "https://boards.greenhouse.io")
    const trace = request.method === "POST" && requestUrl.pathname === "/__trace"
    if (reviewedBrowserWritesSealed && request.method !== "GET" && request.method !== "HEAD" && !trace) {
      deniedBrowserWriteCount += 1
      request.resume()
      response.writeHead(403, { "x-applymate-fixture-result": REVIEWED_BROWSER_DENIAL }).end()
      return
    }
    if (reviewedBrowserWritesSealed && request.method === "GET" && request.url === REVIEWED_CONTAINMENT_PATH) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; form-action 'self'" })
      response.end(`<!doctype html><title>Fixture POST containment</title>
        <form method="post" action="${REVIEWED_FORM_PATH}" enctype="application/x-www-form-urlencoded">
          <input type="hidden" name="probe" value="synthetic">
          <button type="submit">Send containment probe</button>
        </form>`)
      return
    }
    requests.push(`${request.method ?? "GET"} ${requestUrl.pathname}`)
    if (requests.length > 20) requests.shift()
    if (request.method === "POST" && requestUrl.pathname === "/__trace") {
      const batch = requestUrl.searchParams.get("batch")
      let traces = [Object.fromEntries(requestUrl.searchParams)]
      try { if (batch) traces = JSON.parse(batch) } catch { traces = [] }
      for (const trace of Array.isArray(traces) ? traces : []) {
        if (!trace || typeof trace !== "object") continue
        const { event, field } = trace
        const elapsedMs = Number(trace.elapsedMs)
        const length = Number(trace.length)
        if (event === "dom_ready") {
          browserTrace.push("dom_ready")
          if (Number.isFinite(elapsedMs) && elapsedMs >= 0) browserProgress.push({ event, elapsedMs })
        } else if (event === "input" && field === "cover_letter" && trace.valueHash === reviewedHash) {
          reviewedMaterialExactCount += 1
          browserTrace.push("input:cover_letter")
        } else if (event === "resume_input" && field === "resume" && ["true", "false"].includes(trace.present)
          && ["true", "false"].includes(trace.nonempty)) {
          browserTrace.push(trace.present !== "true" ? "resume_input_missing" : trace.nonempty === "true" ? "resume_input_nonempty" : "resume_input_empty")
        } else if (event === "input" && ["first_name", "work_authorization"].includes(field)) {
          browserTrace.push(`input:${field}`)
          if (Number.isFinite(elapsedMs) && elapsedMs >= 0 && Number.isSafeInteger(length) && length >= 0) {
            browserProgress.push({ event: `input:${field}`, elapsedMs, length })
          }
        }
      }
      if (browserTrace.length > 20) browserTrace.shift()
      if (browserProgress.length > 40) browserProgress.shift()
      response.writeHead(204).end()
      return
    }
    const multipart = reviewedBrowserWritesSealed && requestUrl.pathname === REVIEWED_MULTIPART_PATH
    if (request.method === "GET" && (requestUrl.pathname === REVIEWED_FORM_PATH || multipart)) {
      reviewedGetCount += 1
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      const action = multipart ? REVIEWED_MULTIPART_PATH : REVIEWED_FORM_PATH
      response.end(`<!doctype html><title>Fixture Application</title><form method="post" action="${action}"${multipart ? ' enctype="multipart/form-data"' : ""}>
        ${multipart ? '<label for="resume">Resume</label><input id="resume" name="resume" type="file" required>' : ""}
        <label for="first_name">First name</label><input id="first_name" name="first_name" required>
        <label for="cover_letter">Cover letter</label><textarea id="cover_letter" name="cover_letter" required></textarea>
        <button id="submit-app" type="submit">Submit application</button></form>
        <script>
          document.getElementById('cover_letter').addEventListener('input', async event => {
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(event.target.value));
            const valueHash = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
            const trace = new URLSearchParams({ event: 'input', field: 'cover_letter', valueHash });
            fetch('/__trace?' + trace, { method: 'POST', keepalive: true }).catch(() => {});
          });
          document.getElementById('resume')?.addEventListener('change', event => {
            const file = event.target?.files?.[0];
            const trace = new URLSearchParams({ event: 'resume_input', field: 'resume', present: String(Boolean(file)), nonempty: String(Boolean(file && file.size > 0)) });
            fetch('/__trace?' + trace, { method: 'POST', keepalive: true }).catch(() => {});
          });
        </script>`)
      return
    }
    if (request.method === "POST" && requestUrl.pathname === REVIEWED_FORM_PATH) {
      reviewedSubmitCount += 1
      request.resume()
      response.writeHead(409).end()
      return
    }
    if (request.method === "GET" && request.url === "/example/jobs/1") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      response.end(`<!doctype html><title>Fixture Application</title><form method="post" action="/example/jobs/1">
        <label for="first_name">First name</label><input id="first_name" name="first_name" required>
        <label for="work_authorization">Are you legally authorized to work in Ireland?</label>
        <input id="work_authorization" name="work_authorization" required>
        <button id="submit-app" type="submit">Submit application</button></form>
        <script>
          const traces = new Map();
          window.addEventListener('pagehide', () => { if (traces.size) fetch('/__trace?batch=' + encodeURIComponent(JSON.stringify([...traces.values()])), { method: 'POST', keepalive: true }).catch(() => {}); });
          document.addEventListener('DOMContentLoaded', () => {
            fetch('/__trace?event=dom_ready&elapsedMs=' + Math.round(performance.now()), { method: 'POST', keepalive: true }).catch(() => {});
          });
          document.querySelectorAll('input').forEach(field => field.addEventListener('input', () => {
            traces.set(field.name, { event: 'input', field: field.name, elapsedMs: Math.round(performance.now()), length: field.value.length });
          }));
        </script>`)
      return
    }
    if (request.method === "POST" && request.url === "/example/jobs/1") {
      submitCount += 1
      held.add(response)
      request.resume()
      say(`SUBMIT_REQUEST ${submitCount}`)
      response.on("close", () => held.delete(response))
      return
    }
    response.writeHead(404).end("fixture route not found")
  })
  // CONNECT only reaches the browser front door. The private receiver is closed to submissions by default.
  const reviewedReceiver = createReviewedSubmitReceiver(certificates, say)
  for (const server of [site, reviewedReceiver.server]) server.on("connection", socket => {
    siteSockets.add(socket)
    socket.once("close", () => siteSockets.delete(socket))
  })
  await listen(site, SOCKET)
  await listen(reviewedReceiver.server, reviewedReceiverSocket)
  await chmod(reviewedReceiverSocket, 0o600)
  const proxy = createHttpServer((request, response) => {
    if (request.method === "POST" && request.url === REVIEWED_FILL_BRIDGE_PATH) {
      const forwarded = createHttpRequest({
        socketPath: reviewedBridgeSocket, path: "/api/internal/agent-runtime/reviewed-fill", method: "POST",
        headers: {
          ...(typeof request.headers["content-type"] === "string" ? { "content-type": request.headers["content-type"] } : {}),
          ...(typeof request.headers["x-agent-worker-secret"] === "string" ? { "x-agent-worker-secret": request.headers["x-agent-worker-secret"] } : {}),
        },
      }, routed => {
        response.writeHead(routed.statusCode ?? 502, { "content-type": routed.headers["content-type"] ?? "application/json" })
        routed.on("aborted", () => response.destroy())
        routed.on("error", () => response.destroy())
        routed.pipe(response)
      })
      forwarded.on("error", () => response.destroy())
      request.on("aborted", () => forwarded.destroy())
      response.on("close", () => forwarded.destroy())
      request.pipe(forwarded)
      return
    }
    blocked.push(safeBlockedTarget(request.url))
    response.writeHead(405).end("CONNECT required")
  })
  proxy.on("connection", socket => {
    proxySockets.add(socket)
    socket.once("close", () => proxySockets.delete(socket))
  })
  proxy.on("connect", (request, client, head) => {
    if (request.url !== HOST) {
      blocked.push(safeBlockedTarget(request.url))
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n")
      return
    }
    const upstream = connectTcp(SOCKET, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    const closeTunnel = () => {
      if (!client.destroyed) client.destroy()
      if (!upstream.destroyed) upstream.destroy()
    }
    upstream.on("error", closeTunnel)
    client.on("error", closeTunnel)
    client.once("close", () => { if (!upstream.destroyed) upstream.destroy() })
    upstream.once("close", () => { if (!client.destroyed) client.destroy() })
  })
  await listen(proxy, 9443, "127.0.0.1")
  say("FIXTURE_READY")
  process.stdin.setEncoding("utf8")
  let buffer = ""
  process.stdin.on("data", chunk => {
    buffer += chunk
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines.map(value => value.trim())) {
      if (line === "seal-reviewed-browser-writes") {
        reviewedBrowserWritesSealed = true
        say("REVIEWED_BROWSER_WRITES_SEALED")
      }
      if (line === "arm-reviewed-multipart-receiver" && reviewedBrowserWritesSealed && reviewedReceiver.arm()) {
        say("REVIEWED_MULTIPART_RECEIVER_ARMED")
      }
      if (line === "release-reviewed-multipart-receipt" && reviewedReceiver.deliverReceipt()) say("REVIEWED_MULTIPART_RECEIPT_RELEASED")
      if (line === "stats") say(`FIXTURE_STATE ${JSON.stringify({ submitCount, reviewedGetCount, reviewedMaterialExactCount,
        reviewedSubmitCount, reviewedBrowserWritesSealed, deniedBrowserWriteCount, ...reviewedReceiver.stats(),
        blocked, requests, browserTrace, browserProgress })}`)
      if (line === "shutdown") {
        process.stdin.pause()
        for (const response of held) response.destroy()
        for (const socket of proxySockets) socket.destroy()
        for (const socket of siteSockets) socket.destroy()
        void Promise.all([
          new Promise(resolve => proxy.close(() => resolve())),
          new Promise(resolve => site.close(() => resolve())),
          new Promise(resolve => reviewedReceiver.server.close(() => resolve())),
        ]).then(() => Promise.all([SOCKET, reviewedReceiverSocket].map(path => unlink(path).catch(error => {
          if (error?.code !== "ENOENT") throw error
        })))).catch(error => {
          process.stderr.write(`FIXTURE_SHUTDOWN_FAILED ${error instanceof Error ? error.message : String(error)}\n`)
        })
      }
    }
  })
}

async function runUnroutedReviewedPostProbe() {
  const userId = required("APPLICATION_TASK_FULL_LOOP_USER_ID")
  if (!userId.startsWith("full-loop-user-") || process.platform !== "linux" || process.env.CI !== "true"
    || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true"
    || process.env.CLOAK_PROXY_URL !== "http://127.0.0.1:9443"
    || process.env.CLOAKBROWSER_AUTO_UPDATE !== "false") throw new Error("reviewed_browser_containment_guard_failed")
  const { withCloakContext, closeAllSlots } = await import("../cloak/pool.js")
  try {
    // This fresh browser process has no application runner or request interception.
    await withCloakContext(`${userId}-containment`, async page => {
      const origin = "https://boards.greenhouse.io"
      const document = await page.goto(`${origin}${REVIEWED_CONTAINMENT_PATH}`, { waitUntil: "domcontentloaded", timeout: 30_000 })
      if (document?.status() !== 200 || document.url() !== `${origin}${REVIEWED_CONTAINMENT_PATH}`) {
        throw new Error("reviewed_browser_containment_page_unavailable")
      }
      const [denial] = await Promise.all([
        page.waitForResponse(response => response.url() === `${origin}${REVIEWED_FORM_PATH}`
          && response.request().method() === "POST" && response.request().isNavigationRequest(), { timeout: 10_000 }),
        page.getByRole("button", { name: "Send containment probe", exact: true }).click({ timeout: 10_000 }),
      ])
      if (denial.status() !== 403 || denial.request().redirectedFrom() !== null
        || await denial.headerValue("x-applymate-fixture-result") !== REVIEWED_BROWSER_DENIAL) {
        throw new Error("reviewed_browser_containment_denial_unavailable")
      }
    })
  } finally { await closeAllSlots() }
  say("REVIEWED_BROWSER_NATIVE_POST_DENIED")
}

async function startWorker({ reviewedSubmit = false, reviewedPreIntent = false, reviewedSettled = false } = {}) {
  const userId = required("APPLICATION_TASK_FULL_LOOP_USER_ID")
  if (!userId.startsWith("full-loop-user-")) throw new Error("application_task_full_loop_synthetic_user_required")
  const databaseUrl = required("AGENT_RUNTIME_PG_TEST_URL")
  const redisUrl = required("AGENT_TURN_REDIS_TEST_URL")
  if (databaseUrl !== process.env.DATABASE_URL || redisUrl !== process.env.REDIS_URL
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
    || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true"
    || process.env.CLOAK_PROXY_URL !== "http://127.0.0.1:9443") throw new Error("application_task_full_loop_service_guard_failed")
  const { Pool } = await import("pg")
  const pool = new Pool({ connectionString: databaseUrl, max: 8 })
  let settledAttemptFailureScope
  if (reviewedSettled) {
    const { getPool } = await import("../db/apply-results.js")
    observeSettledSubmitFailureWrites(getPool(), say, () => settledAttemptFailureScope)
  }
  const noOpProjection = { start: async () => undefined, finish: async () => undefined }
  const [{ createCanonicalTurnRuntime }, { loadCanonicalTurnState }, { loadApplicationFillPreparation },
    { createMultipartRuntimeObserver, armMultipartRuntimeObservation, armMultipartFinalGate }, { createOptionalProductionChildExecutor }, { startProductionAgentRuntime },
    { startProductionWorkerRuntime }, { resolveProductionAgentFlags }, taskGraphCommandPortModule,
    taskGraphTemplatesModule, queue, outbox, { withCloakContext, closeAllSlots }, redis, reviewedOutbox] = await Promise.all([
    import("../runtime/canonical-turn-runtime.ts"), import("../runtime/canonical-turn-state.ts"),
    import("../runtime/application-fill-preparation.ts"), import("./application-task-full-loop.multipart-runtime-observation.fixture.mjs"),
    import("../runtime/subagents/production-child-runtime.ts"),
    import("./production-bootstrap.ts"), import("./production-worker-runtime.ts"), import("../runtime/production-agent-flags.ts"),
    import("../runtime/subagents/pg-task-graph-command-port.ts"), import("../runtime/subagents/task-graph-templates.ts"),
    import("./apply-queue.ts"), import("./application-submit-outbox.ts"), import("../cloak/pool.js"), import("../redis.ts"), import("./reviewed-fill-handoff-outbox.ts"),
  ])
  if (reviewedPreIntent && !await queue.applyQueue.isPaused()) throw new Error("reviewed_pre_intent_queue_not_paused")
  const approvedFillTerminalAdmission = reviewedPreIntent
    ? (await import("../runtime/turns/turn-queue-admission.ts")).protectedApprovedFillTerminalAdmission
    : reviewedSettled ? (await import("../runtime/turns/approved-fill-settled-terminal-claim.ts")).protectedApprovedFillSettledTerminalAdmission : undefined
  const flags = { ...resolveProductionAgentFlags(), taskGraphPlanningEnabled: true, childExecutionEnabled: true,
    coordinationEnabled: true, consumeWaitOutcomes: true, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false }
  const taskGraphCommandPort = flags.taskGraphPlanningEnabled
    ? taskGraphCommandPortModule.createPgTaskGraphCommandPort(pool) : undefined
  const authorizeUsage = async () => ({
    outputReservationRequired: false,
    maxOutputTokens: null,
    settle: async () => undefined,
    settleUnknown: async () => undefined,
  })
  let bootstrap
  const multipartGate = reviewedSubmit ? reviewedMultipartFinalGate(userId, say) : undefined,
    settledMultipart = reviewedSettled ? createSettledMultipartFixtureSupport(say) : undefined,
    observer = createMultipartRuntimeObserver(reviewedSubmit, userId, say, createCanonicalTurnRuntime,
      loadCanonicalTurnState, loadApplicationFillPreparation)
  const runtimeFactory = settledMultipart ? settledMultipart.wrapRuntimeFactory(observer.factory) : observer.factory
  await withCloakContext(userId, async page => {
    const response = await page.goto("https://boards.greenhouse.io/example/jobs/1")
    if (response?.status() !== 200) throw new Error("application_task_full_loop_browser_warmup_http_status_unexpected")
    if (await page.title() !== "Fixture Application") throw new Error("application_task_full_loop_browser_warmup_title_unexpected")
  })
  await startProductionWorkerRuntime({ pool, workerId: `application-full-loop-${process.pid}`, productionFlags: flags,
    onBootstrapReady: value => { bootstrap = value }, startAgentRunWorker() {} }, {
    createOptionalProductionChildExecutor: options => traceApplicationFillExecutor(options.enabled
      ? createOptionalProductionChildExecutor({ ...options, authorizeUsage, modelRuntimeFactory: ({ task }) => reviewedChildModel(task, pool, userId),
        ...(stageObserver ? { applicationFillStageObserver: stageObserver } : {}) }) : undefined),
    createCanonicalTurnRuntime: (runtimePool, productionOptions) => runtimeFactory(runtimePool, {
      ...productionOptions, ...taskGraphTemplatesModule.taskGraphRuntimeOptions(taskGraphCommandPort),
      modelRuntimeFactory: ({ state }) => state.goal === REVIEWED_SOURCE_GOAL ? reviewedPlanModel() : fixtureModel({ beforeFinalResponse: multipartGate?.beforeFinalResponse }), authorizeUsage,
    }),
    createWorkerUsageAuthorizer: () => authorizeUsage,
    createCanonicalExecutionProjection: () => noOpProjection,
    createCanonicalSessionProjection: () => noOpProjection,
    startReviewedFillHandoffOutboxPublisher: publisherPool => reviewedOutbox.startReviewedFillHandoffOutboxPublisher(publisherPool, {
      endpointUrl: `http://127.0.0.1:9443${REVIEWED_FILL_BRIDGE_PATH}`, secret: required("AGENT_WORKER_SECRET"), pollMs: 250,
    }),
    startProductionAgentRuntime: options => startProductionAgentRuntime({
      ...options,
      bootstrapOptions: runtime => {
        const bootstrapOptions = (typeof options.bootstrapOptions === "function"
          ? options.bootstrapOptions(runtime)
          : options.bootstrapOptions) ?? {}
        const subagents = bootstrapOptions.subagents
        return {
          ...bootstrapOptions,
          ...(approvedFillTerminalAdmission ? { approvedFillTerminalAdmission } : {}),
          // Source admission and dependency resume both pass through the real Turn dispatch scan.
          turnRecoveryIntervalMs: 250,
          ...(subagents ? { subagents: { ...subagents, intervalMs: 250 } } : {}),
        }
      },
    }),
  })
  const publisher = outbox.startApplicationSubmitOutboxPublisher(pool, queue.applyQueue, { pollMs: 250 })
  let applyWorker = queue.applyWorker
  const reviewedApplyJobs = new Map()
  const readReviewedApplyJobIdentity = job => {
    const data = job?.data
    if (typeof job?.id !== "string" || !data || data.operation !== "submit") return null
    const identity = { userId: data.userId, sessionId: data.sessionId, fillTurnId: data.fillTurnId,
      applicationTaskId: data.applicationTaskId, jobId: data.jobId, approvalId: data.receiptId, constraintHash: data.constraintHash }
    return Object.values(identity).every(value => typeof value === "string" && value.length > 0)
      ? { identity, workerTaskId: job.id } : null
  }
  const recordReviewedApplyJob = (job, status) => {
    const observed = readReviewedApplyJobIdentity(job)
    if (!observed) return
    if (!reviewedApplyJobs.has(job.id) && reviewedApplyJobs.size >= 16) reviewedApplyJobs.delete(reviewedApplyJobs.keys().next().value)
    const previous = reviewedApplyJobs.get(job.id), activeCount = status === "active"
      ? (previous?.activeCount ?? 0) + 1 : Math.max(0, previous?.activeCount ?? 1) - 1
    reviewedApplyJobs.set(job.id, { ...observed, status: activeCount ? "active" : status, activeCount })
  }
  const reviewedApplyJobState = identity => {
    const expectedWorkerTaskId = "apply-submit-" + createHash("sha256")
      .update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.approvalId])).digest("hex")
    const matches = [...reviewedApplyJobs.values()].filter(record => Object.keys(record.identity).every(key => record.identity[key] === identity[key]))
    const match = matches.some(record => record.workerTaskId === expectedWorkerTaskId) ? "exact_worker_task"
      : matches.length ? "same_scope_other_task_id" : "no_matching_scope_event"
    const active = matches.filter(record => record.activeCount > 0)
    if (active.reduce((count, record) => count + record.activeCount, 0) > 1) return { state: "multiple_active", match }
    const expected = matches.find(record => record.workerTaskId === expectedWorkerTaskId)
    if (expected?.activeCount === 1) return { state: "active", match }
    if (expected?.status === "failed") return { state: "failed_before_fence", match }
    if (expected?.status === "completed") return { state: "completed_before_fence", match }
    return { state: "unobserved", match }
  }
  if (multipartGate) {
    const [ca, { getPersonaValue }] = await Promise.all([
      readFile(required("AGENT_TEST_TLS_CA_PATH")), import("../flows/helpers.js"),
    ])
    const socketPath = required("APPLICATION_TASK_FULL_LOOP_SOCKET_PATH") + ".rs"
    applyWorker = await createReviewedFixtureQueueWorker(queue, (scope, task) =>
      task.applyUrl === REVIEWED_MULTIPART_URL
        && ((multipartGate.holding && multipartGate.matchesScope(scope.userId, scope.sessionId, scope.fillTurnId))
          || settledMultipart?.matchesSubmitScope(scope))
        ? provisionReviewedSubmitTransport({ socketPath, ca, resumePath: task.resumeTempPath,
          expectedFirstName: getPersonaValue(task.persona, "firstName"), report: say,
          ...(reviewedSettled ? { applyJobState: () => reviewedApplyJobState(scope) } : {}) }) : undefined,
    )
  }
  applyWorker.on("active", job => {
    recordReviewedApplyJob(job, "active")
    say(`APPLY_JOB_ACTIVE ${job?.id ?? "unknown"} attemptsMade=${job?.attemptsMade ?? -1} attemptsStarted=${job?.attemptsStarted ?? -1} stalledCounter=${job?.stalledCounter ?? -1}`)
  })
  applyWorker.on("completed", job => recordReviewedApplyJob(job, "completed"))
  applyWorker.on("stalled", (jobId, previousState) => say(`APPLY_JOB_STALLED ${jobId} previousState=${previousState}`))
  applyWorker.on("failed", (job, error) => {
    recordReviewedApplyJob(job, "failed")
    say(`APPLY_JOB_FAILED ${job?.id ?? "unknown"} ${error.message}`)
  })
  const turns = bootstrap?.turns.worker
  turns?.on("active", job => say(`TURN_JOB_ACTIVE ${job?.id ?? "unknown"} turnId=${job?.data?.turnId ?? "unknown"}`))
  turns?.on("completed", (job, result) => say(`TURN_JOB_COMPLETED ${job?.id ?? "unknown"} turnId=${job?.data?.turnId ?? "unknown"} status=${result?.status ?? "unknown"}`))
  turns?.on("failed", (job, error) => say(`TURN_JOB_FAILED ${job?.id ?? "unknown"} turnId=${job?.data?.turnId ?? "unknown"} ${error.message}`))
  turns?.on("error", error => say(`TURN_WORKER_ERROR ${error.message}`))
  turns?.on("stalled", jobId => say(`TURN_JOB_STALLED ${jobId}`))
  const subagents = bootstrap?.subagents?.queue.worker
  subagents?.on("active", job => say(`SUBAGENT_JOB_ACTIVE ${job?.id ?? "unknown"} taskId=${job?.data?.taskId ?? "unknown"}`))
  subagents?.on("completed", (job, result) => say(`SUBAGENT_JOB_COMPLETED ${job?.id ?? "unknown"} taskId=${job?.data?.taskId ?? "unknown"} status=${result?.status ?? "unknown"}`))
  subagents?.on("failed", (job, error) => say(`SUBAGENT_JOB_FAILED ${job?.id ?? "unknown"} taskId=${job?.data?.taskId ?? "unknown"} ${error.message}`))
  subagents?.on("error", error => say(`SUBAGENT_WORKER_ERROR ${error.message}`))
  subagents?.on("stalled", jobId => say(`SUBAGENT_JOB_STALLED ${jobId}`))
  if (!turns || !subagents) throw new Error("canonical_turn_or_subagent_consumer_missing")
  let applyWorkerStarting = false
  const startApplyWorker = () => {
    if (applyWorker.isRunning() || applyWorkerStarting) return
    applyWorkerStarting = true
    void applyWorker.waitUntilReady().then(() => {
      if (applyWorker.isRunning()) return
      void applyWorker.run().catch(() => say("APPLY_WORKER_RUN_FAILED"))
      say("APPLY_WORKER_AVAILABLE")
    }).catch(() => say("APPLY_WORKER_READY_FAILED"))
  }
  if (!multipartGate && !reviewedPreIntent && !reviewedSettled) startApplyWorker()
  say("CANONICAL_TURN_AND_SUBAGENT_CONSUMERS_READY")
  say("WORKER_READY")
  process.stdin.setEncoding("utf8")
  let buffer = ""
  // The approval wakeup consumer belongs to the reviewed witness window.
  let reviewedWakeups, closedReviewedWakeups
  const quiescenceRequested = await new Promise(resolve => process.stdin.on("data", function onWorkerCommand(chunk) {
    buffer += chunk
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    const commands = lines.map(line => line.trim())
    if (reviewedPreIntent && commands.includes("quiesce-reviewed-pre-intent")) {
      process.stdin.off("data", onWorkerCommand)
      resolve(true)
      return
    }
    armMultipartRuntimeObservation(commands, observer.observation, say)
    if (settledMultipart?.armFromCommands(commands)) {
      const prefix = "arm-reviewed-settled-multipart "
      const command = commands.find(value => value.startsWith(prefix))
      try {
        const scope = JSON.parse(command.slice(prefix.length))
        settledAttemptFailureScope = { userId: scope.userId, jobId: scope.jobId, approvalId: scope.approvalId, constraintHash: scope.constraintHash }
      } catch { settledAttemptFailureScope = undefined }
    }
    settledMultipart?.armTerminalFromCommands(commands)
    settledMultipart?.releaseFromCommands(commands)
    if (commands.includes("release-reviewed-multipart-final")) multipartGate?.release()
    if (commands.includes("shutdown")) { multipartGate?.release(); settledMultipart?.release(); process.stdin.pause(); resolve(false); return }
    armMultipartFinalGate(commands, multipartGate)
    if ((multipartGate?.holding || settledMultipart?.transportArmed) && commands.includes("start-reviewed-multipart-apply") && !applyWorker.isRunning()) startApplyWorker()
    if (!reviewedWakeups && commands.includes("start-reviewed-wakeups")) {
      reviewedWakeups = import("../runtime/wakeup/consumer.ts").then(({ startAgentWakeupConsumer }) => {
        const consumer = startAgentWakeupConsumer(pool)
        say("REVIEWED_WAKEUP_CONSUMER_READY")
        return consumer
      }).catch(() => { say("REVIEWED_WAKEUP_CONSUMER_START_FAILED") })
    }
    if (reviewedWakeups && !closedReviewedWakeups && commands.includes("stop-reviewed-wakeups")) {
      closedReviewedWakeups = reviewedWakeups.then(async consumer => {
        await consumer?.close()
        say("REVIEWED_WAKEUP_CONSUMER_CLOSED")
      })
    }
  }))
  await closeFullLoopFixtureWorker({
    quiescenceRequested, reviewedWakeups, closedReviewedWakeups, publisher, bootstrap,
    applyWorker, applyQueue: queue.applyQueue, closeAllSlots, pool, redis,
    loadApplyResultsPool: async () => (await import("../db/apply-results.ts")).getPool(),
  })
}

if (mode === "site") await startSite()
else if (mode === "worker") await startWorker()
else if (mode === "reviewed-submit-worker") await startWorker({ reviewedSubmit: true })
else if (mode === "reviewed-settled-multipart-worker") await startWorker({ reviewedSubmit: true, reviewedSettled: true })
else if (mode === "reviewed-pre-intent-worker") await startWorker({ reviewedPreIntent: true })
else if (mode === "reviewed-browser-probe") {
  try { await runUnroutedReviewedPostProbe() }
  catch { process.stderr.write("REVIEWED_BROWSER_CONTAINMENT_PROBE_FAILED\n"); process.exitCode = 1 }
} else throw new Error("fixture_mode_invalid")

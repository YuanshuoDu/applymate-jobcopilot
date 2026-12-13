import { createServer as createHttpsServer } from "node:https"
import { closeFullLoopFixtureWorker } from "./application-task-full-loop.pre-intent-shutdown.fixture.mjs"
import { createServer as createHttpServer, request as createHttpRequest } from "node:http"
import { connect as connectTcp } from "node:net"
import { createHash, generateKeyPairSync } from "node:crypto"
import { chmod, readFile, unlink } from "node:fs/promises"
import { HOST, REVIEWED_COVER_LETTER, REVIEWED_FILL_BRIDGE_PATH, REVIEWED_SOURCE_GOAL,
  fixtureModel, required, reviewedChildModel, reviewedMultipartFinalGate, reviewedMultipartOriginalPlanGate, reviewedPlanModel, safeBlockedTarget } from "./application-task-full-loop.fixture-support.mjs"
import { createHeldWorkerTurnQueueFactory, holdFinalFillResponse, rejectModelExecution } from "./application-task-full-loop.active-reviewed-fill-recovery.fixture-support.mjs"
import { applicationFillStageTrace, traceApplicationFillExecutor } from "./application-task-full-loop.trace-support.mjs"
import { createReviewedFixtureQueueWorker, createReviewedSubmitReceiver, provisionReviewedSubmitTransport,
  REVIEWED_MULTIPART_PATH, REVIEWED_MULTIPART_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

const [, , mode] = process.argv
const SOCKET = process.env.APPLICATION_TASK_FULL_LOOP_SOCKET_PATH
const REVIEWED_FORM_PATH = "/example-reviewed/jobs/1"
const REVIEWED_SUCCESS_PATH = "/example-reviewed-success/jobs/1"
const REVIEWED_CONTAINMENT_PATH = "/__reviewed-submit-containment"
const REVIEWED_BROWSER_DENIAL = "reviewed-browser-write-denied"
const stageObserver = process.env.APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST === "true" ? applicationFillStageTrace() : undefined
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
  const submitRecoveryRelay = process.env.WORKBENCH_SUBMIT_RECOVERY_SOCKET === undefined ? undefined
    : (await import("./application-task-full-loop.submit-recovery.fixture-support.mjs")).createWorkbenchSubmitRecoveryRelay(process.env)
  const reviewedReceiverSocket = `${SOCKET}.rs`
  if (reviewedReceiverSocket === reviewedBridgeSocket) throw new Error("reviewed_submit_socket_conflict")
  const reviewedHash = createHash("sha256").update(REVIEWED_COVER_LETTER).digest("hex")
  await unlink(SOCKET).catch(() => undefined)
  let reviewedBrowserWritesSealed = false
  let deniedBrowserWriteCount = 0
  let submitCount = 0
  let reviewedGetCount = 0, reviewedMaterialExactCount = 0, reviewedSubmitCount = 0
  let reviewedSuccessGetCount = 0, reviewedSuccessSubmitCount = 0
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
    const success = requestUrl.pathname === REVIEWED_SUCCESS_PATH
    if (request.method === "GET" && (requestUrl.pathname === REVIEWED_FORM_PATH || multipart || success)) {
      if (success) reviewedSuccessGetCount += 1
      else reviewedGetCount += 1
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      const action = success ? REVIEWED_SUCCESS_PATH : multipart ? REVIEWED_MULTIPART_PATH : REVIEWED_FORM_PATH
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
        </script>`)
      return
    }
    if (request.method === "POST" && requestUrl.pathname === REVIEWED_SUCCESS_PATH) {
      let bytes = 0
      request.on("data", chunk => { bytes += Buffer.byteLength(chunk) })
      request.on("end", () => {
        if (bytes > 1_048_576) return response.writeHead(413).end()
        reviewedSuccessSubmitCount += 1
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>Application received</title>")
      })
      request.on("error", () => response.destroy())
      request.resume()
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
    if (submitRecoveryRelay?.(request, response)) return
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
        reviewedSubmitCount, reviewedSuccessGetCount, reviewedSuccessSubmitCount,
        reviewedBrowserWritesSealed, deniedBrowserWriteCount, ...reviewedReceiver.stats(),
        blocked, requests, browserTrace, browserProgress })}`)
      if (line === "shutdown") {
        process.stdin.destroy()
        for (const resource of [...held, ...proxySockets, ...siteSockets]) resource.destroy()
        void Promise.allSettled([proxy, site, reviewedReceiver.server].map(server => new Promise((resolve, reject) =>
          server.close(error => error ? reject(error) : resolve())
        ))).then(async closed => {
          const removed = await Promise.allSettled([SOCKET, reviewedReceiverSocket].map(path => unlink(path).catch(error => {
            if (error?.code !== "ENOENT") throw error
          })))
          if (closed.concat(removed).every(result => result.status === "fulfilled")) return
          process.exitCode = 1
          process.stderr.write("FIXTURE_SHUTDOWN_FAILED\n")
        })
        return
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
async function startWorker({ reviewedSubmit = false, reviewedPreIntent = false, reviewedMultipartOriginal = false,
  terminalOnlyPreIntent = false, terminalOnlyClaimRestart = false, terminalOnlyClaimCrash = false, activeReviewedRecovery = false,
  activeReviewedStepOrigins = false, holdFinalResponse = false } = {}) {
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
  const terminalOnly = terminalOnlyPreIntent
    ? (await import("../runtime/wakeup/application-fill-terminal-only-wake.ts")).prepareApplicationFillTerminalOnlyWake(pool, userId) : undefined
  const approvedFillTerminalAdmission = terminalOnly?.capability ?? (reviewedPreIntent
    ? (await import("../runtime/turns/turn-queue-admission.ts")).protectedApprovedFillTerminalAdmission : undefined)
  let crashTurnQueueFactory
  if (terminalOnlyClaimCrash) {
    const { createReviewedTerminalOnlyClaimGate, REVIEWED_TERMINAL_ONLY_CRASH_LEASE_MS } =
      await import("./application-task-full-loop.terminal-only-claim-gate.fixture.mjs")
    const { getApplicationFillTerminalOnlyClaim } = await import("../runtime/turns/approved-fill-terminal-claim.ts")
    const { createTurnQueue } = await import("../runtime/turns/turn-queue.ts")
    const execute = createReviewedTerminalOnlyClaimGate(userId, getApplicationFillTerminalOnlyClaim, say)
    crashTurnQueueFactory = options => createTurnQueue({ ...options, execute, leaseMs: REVIEWED_TERMINAL_ONLY_CRASH_LEASE_MS })
  }
  let activeFactories
  if (activeReviewedRecovery) {
    if (typeof process.send !== "function" || !process.connected) throw new Error("reviewed_active_accounting_ipc_unavailable")
    let role
    try {
      const observed = await pool.query(`SELECT current_user = 'postgres' AS "fixturePostgres", r.rolsuper AS "superuser",
        r.rolbypassrls AS "bypassRls", row_security_active('public."application_task_events"'::regclass) AS "eventRls",
        row_security_active('public."agent_outbox"'::regclass) AS "outboxRls",
        (SELECT bool_and(has_column_privilege('public."application_task_events"', col, 'SELECT'))
          FROM unnest(ARRAY['id','taskId','type','actor','body','data','createdAt']) col) AS "eventSelect",
        (SELECT bool_and(has_column_privilege('public."agent_outbox"', col, 'SELECT'))
          FROM unnest(ARRAY['id','topic','aggregateId','idempotencyKey','payload','publishedAt','attemptCount','lastError']) col) AS "outboxSelect",
        (SELECT bool_and(has_column_privilege('public."agent_outbox"', col, 'INSERT'))
          FROM unnest(ARRAY['id','topic','aggregateId','idempotencyKey','payload']) col) AS "outboxInsert",
        has_any_column_privilege('public."agent_outbox"', 'UPDATE') AS "outboxLock"
        FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`)
      const row = observed.rows.length === 1 ? observed.rows[0] : null
      const fields = ["fixturePostgres", "superuser", "bypassRls", "eventSelect", "outboxSelect", "outboxInsert", "outboxLock", "eventRls", "outboxRls"]
      if (!row || !fields.every(field => typeof row[field] === "boolean")
        || !row.eventSelect || !row.outboxSelect || !row.outboxInsert || !row.outboxLock) throw new Error()
      role = { identity: row.fixturePostgres ? "fixture_postgres" : "other", superuser: row.superuser, bypassRls: row.bypassRls,
        eventSelect: row.eventSelect, outboxSelect: row.outboxSelect, outboxInsert: row.outboxInsert,
        outboxLock: row.outboxLock, eventRls: row.eventRls, outboxRls: row.outboxRls }
    } catch { throw new Error("reviewed_active_accounting_role_unavailable") }
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    const keyId = "reviewed-active-accounting-fixture-v1"
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" })
    await new Promise((resolve, reject) => {
      process.send({ type: "reviewed-active-accounting-public-key", keyId, publicKey: publicKeyPem, role }, error => {
        if (error || !process.connected) reject(new Error("reviewed_active_accounting_ipc_unavailable"))
        else resolve()
      })
    })
    activeFactories = (await import("./application-task-full-loop.active-reviewed-fill-recovery.fixture-support.mjs"))
      .createActiveReviewedFillRecoveryFactories({ pool, accountingSigner: { keyId, privateKey },
        ...(await import("../runtime/turns/turn-queue.ts")), ...(await import("../runtime/turns/recovery-scanner.ts")) })
  }
  const heldWorkerFactories = holdFinalResponse
    ? { turnQueueFactory: createHeldWorkerTurnQueueFactory((await import("../runtime/turns/turn-queue.ts")).createTurnQueue) }
    : undefined
  const flags = { ...resolveProductionAgentFlags(), taskGraphPlanningEnabled: true, childExecutionEnabled: !activeReviewedRecovery,
    coordinationEnabled: !activeReviewedRecovery, consumeWaitOutcomes: !activeReviewedRecovery, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false }
  const taskGraphCommandPort = flags.taskGraphPlanningEnabled
    ? taskGraphCommandPortModule.createPgTaskGraphCommandPort(pool) : undefined
  const authorizeUsage = async () => ({
    outputReservationRequired: false,
    maxOutputTokens: null,
    settle: async () => undefined,
    settleUnknown: async () => undefined,
  })
  let bootstrap
  const multipartGate = reviewedSubmit ? reviewedMultipartFinalGate(userId, say) : undefined
  const originalPlanGate = reviewedMultipartOriginal ? reviewedMultipartOriginalPlanGate(userId, say) : undefined
  const createRuntime = originalPlanGate ? originalPlanGate.wrapRuntimeFactory(createCanonicalTurnRuntime,
    (await import("../runtime/turns/turn-engine-store.ts")).createPgTurnEngineStore) : createCanonicalTurnRuntime
  const createOriginStore = activeReviewedStepOrigins
    ? (await import("../runtime/turns/turn-engine-store.ts")).createPgTurnEngineStore : undefined
  const observer = createMultipartRuntimeObserver(reviewedSubmit, userId, say, createRuntime,
    loadCanonicalTurnState, loadApplicationFillPreparation)
  if (!terminalOnlyClaimRestart && !activeReviewedRecovery) await withCloakContext(userId, async page => {
    const response = await page.goto("https://boards.greenhouse.io/example/jobs/1")
    if (response?.status() !== 200) throw new Error("application_task_full_loop_browser_warmup_http_status_unexpected")
    if (await page.title() !== "Fixture Application") throw new Error("application_task_full_loop_browser_warmup_title_unexpected")
  })
  await startProductionWorkerRuntime({ pool, workerId: `application-full-loop-${process.pid}`, productionFlags: flags,
    onBootstrapReady: value => { bootstrap = value }, startAgentRunWorker() {} }, {
    createOptionalProductionChildExecutor: options => {
      const execute = traceApplicationFillExecutor(options.enabled
        ? createOptionalProductionChildExecutor({ ...options, authorizeUsage, modelRuntimeFactory: ({ task }) => reviewedChildModel(task, pool, userId),
          ...(stageObserver ? { applicationFillStageObserver: stageObserver } : {}) }) : undefined)
      return originalPlanGate ? originalPlanGate.wrapFiller(execute) : execute
    },
    createCanonicalTurnRuntime: (runtimePool, productionOptions) => observer.factory(runtimePool, {
      ...productionOptions, ...taskGraphTemplatesModule.taskGraphRuntimeOptions(taskGraphCommandPort),
      ...(createOriginStore ? { turnEngineStoreFactory: (storePool, terminalGuard) =>
        createOriginStore(storePool, terminalGuard, { enableActiveReviewedFillStepOrigins: true }) } : {}),
      modelRuntimeFactory: ({ state }) => {
        const model = activeReviewedRecovery ? rejectModelExecution(fixtureModel(), say)
          : state.goal === REVIEWED_SOURCE_GOAL ? reviewedPlanModel() : fixtureModel({ beforeFinalResponse: multipartGate?.beforeFinalResponse })
        return holdFinalResponse ? holdFinalFillResponse(model, say) : model
      }, authorizeUsage,
    }),
    createWorkerUsageAuthorizer: () => authorizeUsage,
    createCanonicalExecutionProjection: () => noOpProjection,
    createCanonicalSessionProjection: () => noOpProjection,
    startReviewedFillHandoffOutboxPublisher: publisherPool => activeReviewedRecovery ? { close: async () => undefined } : reviewedOutbox.startReviewedFillHandoffOutboxPublisher(publisherPool, {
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
          ...(crashTurnQueueFactory ? { turnQueueFactory: crashTurnQueueFactory } : {}),
          ...activeFactories,
          ...heldWorkerFactories,
          // Source admission and dependency resume both pass through the real Turn dispatch scan.
          turnRecoveryIntervalMs: 250,
          ...(subagents ? { subagents: { ...subagents, intervalMs: 250 } } : {}),
        }
      },
    }),
  })
  const publisher = activeReviewedRecovery ? { close: async () => undefined }
    : outbox.startApplicationSubmitOutboxPublisher(pool, queue.applyQueue, { pollMs: 250 })
  let applyWorker = queue.applyWorker
  if (multipartGate) {
    const [ca, { getPersonaValue }] = await Promise.all([
      readFile(required("AGENT_TEST_TLS_CA_PATH")), import("../flows/helpers.js"),
    ])
    const socketPath = required("APPLICATION_TASK_FULL_LOOP_SOCKET_PATH") + ".rs"
    applyWorker = await createReviewedFixtureQueueWorker(queue, (scope, task) => {
      const selection = !multipartGate.holding ? "gate_not_holding"
        : !multipartGate.matchesScope(scope.userId, scope.sessionId, scope.fillTurnId) ? "scope_mismatch"
          : task.applyUrl !== REVIEWED_MULTIPART_URL ? "destination_mismatch" : "selected"
      say("REVIEWED_MULTIPART_TRANSPORT_SELECTION " + selection)
      return selection === "selected" ? provisionReviewedSubmitTransport({ socketPath, ca,
        resumePath: task.resumeTempPath, expectedFirstName: getPersonaValue(task.persona, "firstName"), report: say })
        : undefined
    })
  }
  applyWorker.on("active", job => say(`APPLY_JOB_ACTIVE ${job?.id ?? "unknown"} attemptsMade=${job?.attemptsMade ?? -1} attemptsStarted=${job?.attemptsStarted ?? -1} stalledCounter=${job?.stalledCounter ?? -1}`))
  applyWorker.on("stalled", (jobId, previousState) => say(`APPLY_JOB_STALLED ${jobId} previousState=${previousState}`))
  applyWorker.on("failed", (job, error) => say(`APPLY_JOB_FAILED ${job?.id ?? "unknown"} ${error.message}`))
  const turns = bootstrap?.turns.worker
  if (!activeReviewedRecovery) {
  turns?.on("active", job => say(`TURN_JOB_ACTIVE ${job?.id ?? "unknown"} turnId=${job?.data?.turnId ?? "unknown"}`))
  turns?.on("completed", (job, result) => say(`TURN_JOB_COMPLETED ${job?.id ?? "unknown"} turnId=${job?.data?.turnId ?? "unknown"} status=${result?.status ?? "unknown"}`))
  turns?.on("failed", (job, error) => say(`TURN_JOB_FAILED ${job?.id ?? "unknown"} turnId=${job?.data?.turnId ?? "unknown"} ${error.message}`))
  turns?.on("error", error => say(`TURN_WORKER_ERROR ${error.message}`))
  turns?.on("stalled", jobId => say(`TURN_JOB_STALLED ${jobId}`))
  } else turns?.on("error", () => say("REVIEWED_ACTIVE_RECOVERY_WORKER_ERROR"))
  const subagents = bootstrap?.subagents?.queue.worker
  subagents?.on("active", job => say(`SUBAGENT_JOB_ACTIVE ${job?.id ?? "unknown"} taskId=${job?.data?.taskId ?? "unknown"}`))
  subagents?.on("completed", (job, result) => say(`SUBAGENT_JOB_COMPLETED ${job?.id ?? "unknown"} taskId=${job?.data?.taskId ?? "unknown"} status=${result?.status ?? "unknown"}`))
  subagents?.on("failed", (job, error) => say(`SUBAGENT_JOB_FAILED ${job?.id ?? "unknown"} taskId=${job?.data?.taskId ?? "unknown"} ${error.message}`))
  subagents?.on("error", error => say(`SUBAGENT_WORKER_ERROR ${error.message}`))
  subagents?.on("stalled", jobId => say(`SUBAGENT_JOB_STALLED ${jobId}`))
  if (!turns || (!activeReviewedRecovery && !subagents)) throw new Error("canonical_turn_or_subagent_consumer_missing")
  const startApplyWorker = () => { void applyWorker.run().catch(() => say("APPLY_WORKER_RUN_FAILED")) }
  const turnDispatchQueue = bootstrap?.turns.queue
  if (terminalOnlyClaimRestart && (approvedFillTerminalAdmission || !turnDispatchQueue
    || !await turnDispatchQueue.isPaused() || !await queue.applyQueue.isPaused() || applyWorker.isRunning())) {
    throw new Error("reviewed_terminal_only_restart_containment_failed")
  }
  if (terminalOnlyClaimRestart || activeReviewedRecovery) await applyWorker.close()
  if (!multipartGate && !reviewedPreIntent && !terminalOnlyClaimRestart && !activeReviewedRecovery) startApplyWorker()
  if (!activeReviewedRecovery) say("CANONICAL_TURN_AND_SUBAGENT_CONSUMERS_READY")
  say("WORKER_READY")
  if (activeReviewedRecovery) { say("FIXTURE_READY"); say("REVIEWED_ACTIVE_RECOVERY_READY") }
  if (terminalOnlyClaimRestart) say("REVIEWED_TERMINAL_ONLY_CLAIM_WORKER_READY")
  process.stdin.setEncoding("utf8")
  let buffer = ""
  // The approval wakeup consumer belongs to the reviewed witness window.
  let reviewedWakeups, closedReviewedWakeups, reviewedWakeFailureObserver
  const quiescenceRequested = await new Promise(resolve => process.stdin.on("data", function onWorkerCommand(chunk) {
    buffer += chunk
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    const commands = lines.map(line => line.trim())
    if ((reviewedPreIntent || originalPlanGate || terminalOnlyClaimRestart) && commands.includes("quiesce-reviewed-pre-intent")) {
      process.stdin.off("data", onWorkerCommand)
      resolve(true)
      return
    }
    if (terminalOnly) {
      const prefix = "arm-reviewed-pre-intent-wake "
      const command = commands.find(value => value.startsWith(prefix))
      if (command) {
        let scope
        try { if (command.length <= 4096) scope = JSON.parse(command.slice(prefix.length)) } catch {}
        say(terminalOnly.nominate(scope) ? "REVIEWED_PRE_INTENT_WAKE_ARMED" : "REVIEWED_PRE_INTENT_WAKE_REJECTED")
      }
    }
    originalPlanGate?.armFromCommands(commands)
    armMultipartRuntimeObservation(commands, observer.observation, say)
    if (commands.includes("release-reviewed-multipart-final")) multipartGate?.release()
    if (commands.includes("report-reviewed-wake-observation")) reviewedWakeFailureObserver?.reportSnapshot()
    if (commands.includes("shutdown")) { multipartGate?.release(); if (activeReviewedRecovery) process.stdin.destroy(); else process.stdin.pause(); resolve(false); return }
    armMultipartFinalGate(commands, multipartGate)
    if (multipartGate?.holding && commands.includes("start-reviewed-multipart-apply") && !applyWorker.isRunning()) startApplyWorker()
    const wakeCommand = commands.find(value => value === "start-reviewed-wakeups"
      || /^start-reviewed-wakeups [A-Za-z0-9_-]{1,160}$/.test(value))
    if (!reviewedWakeups && wakeCommand) {
      const activeTargetTurnId = /^start-reviewed-wakeups ([A-Za-z0-9_-]{1,160})$/.exec(wakeCommand)?.[1]
      reviewedWakeups = (async () => {
        if (activeTargetTurnId) {
          const diagnostic = await import("./application-task-full-loop.active-wake-diagnostic.fixture.mjs")
          reviewedWakeFailureObserver = diagnostic.observeActiveReviewedWakeFailures(pool, userId, activeTargetTurnId, say)
        }
        const { startAgentWakeupConsumer } = await import("../runtime/wakeup/consumer.ts")
        const consumer = startAgentWakeupConsumer(pool, terminalOnly ? { applicationFillTerminalOnlyWake: terminalOnly.capability } : undefined)
        say("REVIEWED_WAKEUP_CONSUMER_READY")
        return consumer
      })().catch(() => { say("REVIEWED_WAKEUP_CONSUMER_START_FAILED") })
    }
    if (reviewedWakeups && !closedReviewedWakeups && commands.includes("stop-reviewed-wakeups")) {
      closedReviewedWakeups = reviewedWakeups.then(async consumer => {
        await consumer?.close()
        reviewedWakeFailureObserver?.close()
        reviewedWakeFailureObserver = undefined
        say("REVIEWED_WAKEUP_CONSUMER_CLOSED")
      })
    }
  }))
  try {
    await closeFullLoopFixtureWorker({
      quiescenceRequested, reviewedWakeups, closedReviewedWakeups, publisher, bootstrap,
      applyWorker, applyQueue: queue.applyQueue, closeAllSlots, pool, redis,
      loadApplyResultsPool: async () => (await import("../db/apply-results.ts")).getPool(),
    })
  } finally { reviewedWakeFailureObserver?.close() }
}
if (mode === "site") await startSite()
else if (mode === "worker") await startWorker()
else if (mode === "reviewed-submit-worker") await startWorker({ reviewedSubmit: true })
else if (mode === "reviewed-submit-step-origin-worker") await startWorker({ reviewedSubmit: true, activeReviewedStepOrigins: true })
else if (mode === "reviewed-submit-held-step-origin-worker") await startWorker({ reviewedSubmit: true, activeReviewedStepOrigins: true, holdFinalResponse: true })
else if (mode === "reviewed-multipart-original-worker") await startWorker({ reviewedSubmit: true, reviewedMultipartOriginal: true })
else if (mode === "reviewed-pre-intent-worker") await startWorker({ reviewedPreIntent: true })
else if (mode === "reviewed-terminal-only-pre-intent-worker") await startWorker({ reviewedPreIntent: true, terminalOnlyPreIntent: true })
else if (mode === "reviewed-terminal-only-claim-worker") await startWorker({ terminalOnlyClaimRestart: true })
else if (mode === "reviewed-terminal-only-claim-crash-worker") await startWorker({ terminalOnlyClaimRestart: true, terminalOnlyClaimCrash: true })
else if (mode === "reviewed-active-recovery-worker") await startWorker({ activeReviewedRecovery: true })
else if (mode === "reviewed-held-worker") await startWorker({ holdFinalResponse: true })
else if (mode === "workbench-submit-recovery-publisher") {
  try {
    const { runWorkbenchSubmitRecoveryPublisher } = await import("./application-task-full-loop.submit-recovery.fixture-support.mjs")
    await runWorkbenchSubmitRecoveryPublisher({ env: process.env, input: process.stdin, report: say })
  } catch { process.stderr.write("WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_FAILED\n"); process.exitCode = 1 }
}
else if (mode === "reviewed-browser-probe") {
  try { await runUnroutedReviewedPostProbe() }
  catch { process.stderr.write("REVIEWED_BROWSER_CONTAINMENT_PROBE_FAILED\n"); process.exitCode = 1 }
} else if (mode === "parked-settled-fill-worker") {
  const { runParkedSettledFillWorker } = await import("./application-task-full-loop.parked-settled-fill.fixture-support.mjs")
  await runParkedSettledFillWorker({ env: process.env, input: process.stdin, report: say })
} else throw new Error("fixture_mode_invalid")

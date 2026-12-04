import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { isAbsolute, resolve } from "node:path"
import { parkedSettledApplyPhaseMarker, readParkedSettledCommand, waitForParkedSettledWorker }
  from "./application-task-full-loop.parked-settled-apply-observation.fixture.mjs"

const DATABASE = "applymate_agent_brain_ci"
const DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:5432/${DATABASE}`
const REDIS_URL = "redis://127.0.0.1:6379/15"
const PROXY = "http://127.0.0.1:9443"
const RUNNABLE = ["waiting", "active", "delayed", "paused", "waiting-children", "prioritized"]
const INTENT_KEYS = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "receiptId", "constraintHash", "workerTaskId", "submitPayload"]
const SUBMIT_KEYS = ["applicationTaskId", "jobId", "userId", "applyUrl", "personaId", "resumePath", "operation", "sessionId", "fillTurnId", "receiptId", "constraintHash"]
const EVENT_KEYS = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "approvalId", "receiptId", "constraintHash", "workerTaskId"]
const APPROVED_SCOPE_KEYS = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "approvalId", "constraintHash", "executionId", "workerTaskId", "turnId"]
const nonEmpty = value => typeof value === "string" && value.length > 0 && value.trim() === value
const record = value => value !== null && typeof value === "object" && !Array.isArray(value) ? value : null
const keysAre = (value, keys) => record(value) !== null && Object.keys(value).sort().join(",") === [...keys].sort().join(",")
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function matchesParkedSettledApplyJob(job, expected) {
  return record(job) !== null && job.id === expected.workerTaskId && job.name === "apply"
    && isDeepStrictEqual(job.data, expected.submitPayload)
}
export function matchesParkedSettledScope(scope, expected) {
  return keysAre(scope, APPROVED_SCOPE_KEYS) && scope.applicationTaskId === expected.applicationTaskId && scope.userId === expected.userId
    && scope.jobId === expected.jobId && scope.sessionId === expected.sessionId && scope.fillTurnId === expected.fillTurnId
    && scope.approvalId === expected.receiptId && scope.constraintHash === expected.constraintHash
    && scope.workerTaskId === expected.workerTaskId && scope.turnId === expected.fillTurnId && nonEmpty(scope.executionId)
}
export function hasCanonicalParkedSettledSubmitMaterial(submit) {
  return record(submit)?.personaId === "server-side" && submit.resumePath === ""
}

function requireProtectedFixture(env, platform) {
  if (platform !== "linux" || env.CI !== "true" || env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true"
    || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true" || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || env.AGENT_RUNTIME_PG_TEST_URL !== DATABASE_URL || env.DATABASE_URL !== DATABASE_URL
    || env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true" || env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1"
    || env.AGENT_TURN_REDIS_TEST_URL !== REDIS_URL || env.REDIS_URL !== REDIS_URL || env.CLOAK_PROXY_URL !== PROXY
    || !env.AGENT_TEST_TLS_CERT_PATH || !env.AGENT_TEST_TLS_KEY_PATH || !env.AGENT_TEST_TLS_CA_PATH
    || (env.CLOAK_MAX_WORKERS !== undefined && env.CLOAK_MAX_WORKERS !== "1")) {
    throw new Error("parked_settled_fixture_guard_failed")
  }
  if (!env.APPLICATION_TASK_FULL_LOOP_USER_ID?.startsWith("full-loop-user-")) throw new Error("parked_settled_owner_unavailable")
  const socket = env.APPLICATION_TASK_FULL_LOOP_SOCKET_PATH
  if (!socket || !isAbsolute(socket) || resolve(socket) !== socket || socket.includes("\0")) throw new Error("parked_settled_socket_unavailable")
  const base = new URL(DATABASE_URL)
  const worker = roleUrl(env.APPLICATION_TASK_FULL_LOOP_SETTLED_WORKER_PG_URL, base, "parked_fill_worker_")
  const nomination = roleUrl(env.APPLICATION_TASK_FULL_LOOP_SETTLED_NOMINATION_PG_URL, base, "parked_fill_nom_")
  if (worker.login === nomination.login) throw new Error("parked_settled_roles_not_separate")
  return { userId: env.APPLICATION_TASK_FULL_LOOP_USER_ID, worker, nomination, socket }
}

function roleUrl(raw, base, prefix) {
  let url
  try { url = new URL(raw) } catch { throw new Error("parked_settled_role_url_invalid") }
  if (url.protocol !== base.protocol || url.hostname !== base.hostname || url.port !== base.port || url.pathname !== base.pathname
    || url.search || url.hash || !/^[a-f0-9]{48}$/.test(url.password) || !url.username.startsWith(prefix)
    || !/^[a-f0-9]{18}$/.test(url.username.slice(prefix.length))) {
    throw new Error("parked_settled_role_url_invalid")
  }
  return { connectionString: url.href, login: url.username }
}

async function assertRole(pool, expected, nomination) {
  const { rows } = await pool.query(`SELECT current_user AS "login", session_user AS "sessionLogin", current_database() AS "database",
    role.rolsuper AS "superuser", role.rolbypassrls AS "bypassRls", role.rolcanlogin AS "canLogin",
    row_security_active('agent_sessions'::regclass) AS "sessionRls", row_security_active('agent_outbox'::regclass) AS "outboxRls",
    has_column_privilege('agent_outbox', 'payload', 'SELECT') AS "payloadSelect"
    FROM pg_catalog.pg_roles AS role WHERE role.rolname = current_user`)
  const role = rows[0]
  if (rows.length !== 1 || role?.login !== expected || role.sessionLogin !== expected || role.database !== DATABASE
    || role.superuser !== false || role.bypassRls !== false || role.canLogin !== true || role.sessionRls !== true || role.outboxRls !== true
    || role.payloadSelect !== !nomination) throw new Error("parked_settled_role_boundary_invalid")
}
function submitIdentity(intent) {
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash, workerTaskId } = intent
  return { applicationTaskId, userId, jobId, sessionId, fillTurnId, approvalId: receiptId, constraintHash, workerTaskId }
}
async function resolveExactIntent(pool, userId, workerTaskId, destination, matcher) {
  const { turnEngineTenantTransaction } = await import("../runtime/turns/turn-engine-owner-sql.js")
  return turnEngineTenantTransaction(pool, userId, async client => {
    const found = await client.query(`SELECT outbox."id", outbox."topic", outbox."aggregateId", outbox."idempotencyKey",
        outbox."payload", outbox."publishedAt", outbox."attemptCount", outbox."lastError"
      FROM "agent_outbox" AS outbox JOIN "agent_sessions" AS session
        ON session."id" = outbox."aggregateId" AND session."userId" = $1
      WHERE outbox."topic" = 'application.submit.dispatch' AND outbox."payload"->>'workerTaskId' = $2 LIMIT 2`, [userId, workerTaskId])
    if (found.rows.length !== 1) throw new Error("parked_settled_submit_intent_unavailable")
    const row = found.rows[0], payload = record(row.payload)
    if (!keysAre(payload, INTENT_KEYS)) throw new Error("parked_settled_submit_intent_invalid")
    const intent = payload
    const expectedWorkerId = `apply-submit-${digest([intent.applicationTaskId, intent.fillTurnId, intent.receiptId])}`
    const expectedOutboxId = `application-submit-outbox-${digest([intent.applicationTaskId, intent.fillTurnId, intent.receiptId])}`
    const expectedKey = `application-submit:${digest([intent.applicationTaskId, intent.fillTurnId, intent.receiptId])}`
    const submit = record(intent.submitPayload)
    const submitKeys = [...SUBMIT_KEYS, ...(submit && Object.hasOwn(submit, "coverLetterPath") ? ["coverLetterPath"] : []),
      ...(submit && Object.hasOwn(submit, "dryRun") ? ["dryRun"] : [])]
    if (![intent.applicationTaskId, intent.jobId, intent.userId, intent.sessionId, intent.fillTurnId, intent.receiptId, intent.workerTaskId].every(nonEmpty)
      || intent.userId !== userId || intent.workerTaskId !== workerTaskId || !/^[a-f0-9]{64}$/.test(intent.constraintHash)
      || intent.workerTaskId !== expectedWorkerId || row.id !== expectedOutboxId || row.topic !== "application.submit.dispatch"
      || row.aggregateId !== intent.sessionId || row.idempotencyKey !== expectedKey || row.publishedAt !== null
      || row.attemptCount !== 0 || row.lastError !== null || !keysAre(submit, submitKeys)
      || submit.operation !== "submit" || submit.applyUrl !== destination || submit.dryRun === true
      || !hasCanonicalParkedSettledSubmitMaterial(submit) || !matcher(submit, intent)) {
      throw new Error("parked_settled_submit_intent_mismatch")
    }
    const task = await client.query(`SELECT "userId", "jobId", "sessionId", "fillTurnId", "workerTaskId", "status", "checkpoint", "question"
      FROM "application_tasks" WHERE "id" = $1 LIMIT 2`, [intent.applicationTaskId])
    const job = await client.query(`SELECT "userId", "status", "workflowState", "url", "appliedAt" FROM "Job" WHERE "id" = $1 LIMIT 2`, [intent.jobId])
    const approval = await client.query(`SELECT "userId", "sessionId", "turnId", "taskId", "jobId", "toolCallId", "type", "status",
        "scopeHash", "expiresAt", "consumedAt", "payload" FROM "agent_approvals" WHERE "id" = $1 LIMIT 2`, [intent.receiptId])
    const queued = await client.query(`SELECT "actor", "body", "data" FROM "application_task_events" WHERE "taskId" = $1
      AND "type" = 'submission_queued' AND "actor" = 'user' AND "data"->>'workerTaskId' = $2 LIMIT 2`, [intent.applicationTaskId, workerTaskId])
    const attempts = await client.query(`SELECT "id" FROM "submission_attempt" WHERE "receiptId" = $1
      OR ("userId" = $2 AND "jobId" = $3) LIMIT 2`, [intent.receiptId, userId, intent.jobId])
    const taskRow = task.rows[0], jobRow = job.rows[0], approvalRow = approval.rows[0], event = queued.rows[0]
    const approvalPayload = record(approvalRow?.payload), eventData = record(event?.data)
    const expectedEvent = { applicationTaskId: intent.applicationTaskId, userId, jobId: intent.jobId,
      sessionId: intent.sessionId, fillTurnId: intent.fillTurnId, approvalId: intent.receiptId,
      receiptId: intent.receiptId, constraintHash: intent.constraintHash, workerTaskId }
    if (task.rows.length !== 1 || taskRow?.userId !== userId || taskRow.jobId !== intent.jobId || taskRow.sessionId !== intent.sessionId
      || taskRow.fillTurnId !== intent.fillTurnId || taskRow.workerTaskId !== workerTaskId || taskRow.status !== "filling"
      || taskRow.checkpoint !== "submission_authorized" || taskRow.question !== null
      || job.rows.length !== 1 || jobRow?.userId !== userId || jobRow.status !== "saved" || jobRow.workflowState !== "queued"
      || jobRow.url !== destination || jobRow.appliedAt !== null
      || approval.rows.length !== 1 || approvalRow?.userId !== userId || approvalRow.sessionId !== intent.sessionId
      || approvalRow.turnId !== intent.fillTurnId || approvalRow.taskId !== intent.applicationTaskId || approvalRow.jobId !== intent.jobId
      || approvalRow.toolCallId !== `application-submit:${intent.applicationTaskId}` || approvalRow.type !== "submit_application"
      || approvalRow.status !== "approved" || approvalRow.scopeHash !== intent.constraintHash || approvalRow.consumedAt !== null
      || !(approvalRow.expiresAt instanceof Date) || approvalRow.expiresAt <= new Date()
      || approvalPayload?.applicationTaskId !== intent.applicationTaskId || approvalPayload.jobId !== intent.jobId
      || queued.rows.length !== 1 || event?.body !== "User approved this job for background submission."
      || !keysAre(eventData, EVENT_KEYS) || !isDeepStrictEqual(eventData, expectedEvent) || attempts.rows.length !== 0) {
      throw new Error("parked_settled_submit_scope_unavailable")
    }
    return { ...intent, identity: submitIdentity(intent) }
  })
}

async function assertRunnableQueue(queue, expected, allowTarget) {
  if (await queue.applyQueue.isPaused() !== true || await queue.applyQueue.getWorkersCount() !== 0) {
    throw new Error("parked_settled_apply_queue_not_idle")
  }
  const jobs = await queue.applyQueue.getJobs(RUNNABLE, 0, 1)
  if (jobs.length > 1 || (!allowTarget && jobs.length > 0)
    || (jobs.length === 1 && (!expected || !matchesParkedSettledApplyJob(jobs[0], expected)))) {
    throw new Error("parked_settled_apply_queue_conflict")
  }
  if (expected) {
    const job = await queue.applyQueue.getJob(expected.workerTaskId)
    if (job && (!matchesParkedSettledApplyJob(job, expected) || !["waiting", "paused", "wait"].includes(await job.getState())
      || job.attemptsMade !== 0 || job.attemptsStarted !== 0)) throw new Error("parked_settled_apply_target_not_fresh")
  }
}

const RESUME_STAGES = new Set(["nomination", "receipt_read", "scope", "receipt_state", "approval_wait", "accounting",
  "dependency", "claim", "terminal_proof", "terminal_write", "ack", "commit"])
const RESUME_DISPOSITIONS = new Set(["entered", "advanced", "unavailable", "replay", "exception"])

const SHUTDOWN_STAGES = new Set(["shutdown_command", "apply_worker_close", "apply_run", "private_runtime_close",
  "cleanup_apply_worker_close", "cleanup_apply_run", "queue_worker_close", "queue_close", "browser_slots_close",
  "apply_results_pool_close", "worker_pool_close", "nomination_pool_close", "redis_close"])
const SHUTDOWN_DISPOSITIONS = new Set(["started", "completed", "failed"])

/** Fixed, bounded shutdown markers; diagnostics never change the cleanup path. */
function reportParkedSettledShutdownStage(report, stage, disposition) {
  if (!SHUTDOWN_STAGES.has(stage) || !SHUTDOWN_DISPOSITIONS.has(disposition)) return
  try { report(`PARKED_SETTLED_SHUTDOWN_STAGE ${stage} ${disposition}`) } catch { /* Optional observation. */ }
}

async function observeParkedSettledShutdownStage(report, stage, action) {
  reportParkedSettledShutdownStage(report, stage, "started")
  try {
    const result = await action()
    reportParkedSettledShutdownStage(report, stage, "completed")
    return result
  } catch (error) {
    reportParkedSettledShutdownStage(report, stage, "failed")
    throw error
  }
}

/** Fixed, bounded labels only; reports cannot change the observed transaction. */
export function createParkedSettledResumeStageObserver(report) {
  const emitted = new Set()
  return (stage, disposition) => {
    if (!RESUME_STAGES.has(stage) || !RESUME_DISPOSITIONS.has(disposition)) return
    const marker = `PARKED_SETTLED_RESUME_STAGE ${stage} ${disposition}`
    if (emitted.has(marker)) return
    emitted.add(marker)
    try { report(marker) } catch { /* Optional observation cannot affect runtime. */ }
  }
}

export async function runParkedSettledFillWorker({ env, input, report, platform = process.platform }) {
  const guard = requireProtectedFixture(env, platform)
  const { Pool } = await import("pg")
  const workerPool = new Pool({ connectionString: guard.worker.connectionString, max: 4, connectionTimeoutMillis: 5_000 })
  const nominationPool = new Pool({ connectionString: guard.nomination.connectionString, max: 1, connectionTimeoutMillis: 5_000 })
  let queue, applyWorker, applyRun, privateRuntime, applyResultsPool, closeSlots, redis, wakeObserver, releaseResumeObserver,
    runFailed = false, phase = "worker_start_command"
  try {
    await Promise.all([assertRole(workerPool, guard.worker.login, false), assertRole(nominationPool, guard.nomination.login, true)])
    const [queueModule, privateModule, transportModule, shared, cloak, redisModule, applyResults, wakeDiagnostic, holdValidators, wakeTypes] = await Promise.all([
      import("./apply-queue.js"), import("./private-settled-fill-runtime.js"), import("./application-task-full-loop.reviewed-submit-transport.mjs"),
      import("@jobcopilot/shared"), import("../cloak/pool.js"), import("../redis.js"), import("../db/apply-results.js"),
      import("./application-task-full-loop.parked-settled-wake-diagnostic.fixture.mjs"),
      import("../runtime/wakeup/settled-fill-hold.js"), import("../runtime/wakeup/types.js"),
    ])
    queue = queueModule
    await queue.applyWorker.close()
    applyResultsPool = applyResults.getPool()
    closeSlots = cloak.closeAllSlots
    redis = redisModule
    const destination = transportModule.REVIEWED_MULTIPART_URL
    await assertRunnableQueue(queue, undefined, false)
    const prepared = await privateModule.preparePrivateSettledFillRuntime({ workerPool, submitQueue: queue.applyQueue, nomination: { pool: nominationPool, owners: [guard.userId] } })
    wakeObserver = wakeDiagnostic.observeParkedSettledWakeFailures(
      workerPool, guard.userId, report,
      { exactApprovedFillWait: holdValidators.exactApprovedFillWait, scopeMatches: holdValidators.scopeMatches, parseWakeup: wakeTypes.parseWakeup })
    try {
      const { registerSettledFillResumeObserver } = await import("./settled-approved-fill-resume-observation.js")
      releaseResumeObserver = registerSettledFillResumeObserver(workerPool, createParkedSettledResumeStageObserver(report))
    } catch { /* Failure to observe must not affect the real operation. */ }
    privateRuntime = await privateModule.startPrivateSettledFillRuntime(prepared)
    report("PARKED_SETTLED_FILL_READY")
    const line = await readParkedSettledCommand(input)
    const match = /^run-parked-settled-apply (apply-submit-[a-f0-9]{64})$/.exec(line)
    if (!match) throw new Error("parked_settled_apply_command_invalid")
    phase = "worker_exact_intent"
    const expected = await resolveExactIntent(workerPool, guard.userId, match[1], destination, shared.matchesApplyTaskSubmitPayload)
    phase = "worker_queue_preflight"
    await assertRunnableQueue(queue, expected, true)
    phase = "worker_guarded_setup"
    const ca = await (await import("node:fs/promises")).readFile(env.AGENT_TEST_TLS_CA_PATH)
    const socketPath = guard.socket + ".rs"
    if (socketPath === env.APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH) throw new Error("parked_settled_socket_conflict")
    const { getPersonaValue } = await import("../flows/helpers.js")
    const transport = (scope, task) => {
      const expectedFirstName = getPersonaValue(task.persona, "firstName")
      if (!matchesParkedSettledScope(scope, expected) || task.applyUrl !== destination || !nonEmpty(task.resumeTempPath)
        || !nonEmpty(expectedFirstName)) throw new Error("parked_settled_apply_transport_scope_mismatch")
      return transportModule.provisionReviewedSubmitTransport({ socketPath, ca, resumePath: task.resumeTempPath,
        expectedFirstName, report })
    }
    applyWorker = await transportModule.createReviewedFixtureQueueWorker(queue, transport,
      job => { if (!matchesParkedSettledApplyJob(job, expected)) throw new Error("parked_settled_apply_job_scope_mismatch") })
    phase = "worker_registration"
    applyRun = applyWorker.run().catch(() => { runFailed = true })
    await applyWorker.waitUntilReady()
    await waitForParkedSettledWorker(queue)
    phase = "worker_last_readiness"
    if (runFailed || await queue.applyQueue.isPaused() !== true) throw new Error("parked_settled_apply_queue_unpaused_early")
    phase = "worker_armed_marker"
    report("PARKED_SETTLED_APPLY_ARMED")
    const shutdown = await observeParkedSettledShutdownStage(report, "shutdown_command", () => readParkedSettledCommand(input))
    if (shutdown !== "shutdown") throw new Error("parked_settled_worker_shutdown_invalid")
    await observeParkedSettledShutdownStage(report, "apply_worker_close", () => applyWorker.close())
    await observeParkedSettledShutdownStage(report, "apply_run", () => applyRun)
    applyWorker = undefined
    applyRun = undefined
  } catch {
    try { report(parkedSettledApplyPhaseMarker(phase)) } catch {}
    throw new Error("parked_settled_worker_failed")
  } finally {
    try {
      if (applyWorker) await observeParkedSettledShutdownStage(report, "cleanup_apply_worker_close", () => applyWorker.close())
      if (applyRun) await observeParkedSettledShutdownStage(report, "cleanup_apply_run", () => applyRun)
    } catch {}
    try { await observeParkedSettledShutdownStage(report, "private_runtime_close", () => privateRuntime?.close()) } catch {} finally {
      try { releaseResumeObserver?.() } catch {}
      wakeObserver?.close()
    }
    try { await observeParkedSettledShutdownStage(report, "queue_worker_close", () => queue?.applyWorker.close()) } catch {}
    try { await observeParkedSettledShutdownStage(report, "queue_close", () => queue?.applyQueue.close()) } catch {}
    try { await observeParkedSettledShutdownStage(report, "browser_slots_close", () => closeSlots?.()) } catch {}
    try { await observeParkedSettledShutdownStage(report, "apply_results_pool_close", () => applyResultsPool?.end()) } catch {}
    try { await observeParkedSettledShutdownStage(report, "worker_pool_close", () => workerPool.end()) } catch {}
    try { await observeParkedSettledShutdownStage(report, "nomination_pool_close", () => nominationPool.end()) } catch {}
    try { await observeParkedSettledShutdownStage(report, "redis_close", () => redis?.closeSharedRedisConnections()) } catch {}
  }
}

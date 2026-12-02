import { lstat } from "node:fs/promises"
import { request as requestHttp } from "node:http"
import { dirname, isAbsolute, resolve } from "node:path"
import { Pool } from "pg"

import {
  prepareWorkbenchSubmitEnqueueHandoffPublisher, startWorkbenchSubmitEnqueueHandoffPublisher,
} from "./workbench-submit-enqueue-handoff-publisher.ts"
import {
  createWorkbenchSubmitEnqueueHandoffTarget, isWorkbenchSubmitEnqueueOwnerId,
} from "./workbench-submit-enqueue-handoff-transport.ts"

const PATH = "/__applymate_internal/workbench-submit-enqueue-recovery"
const PROXY = "http://127.0.0.1:9443"
const DATABASE = "applymate_agent_brain_ci"
const TOPIC = "application.submit.enqueue-handoff.v1"
const REDIS = "redis://127.0.0.1:6379/15"
const READY = "WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_READY"
const SCAN_COMMITTED = "WORKBENCH_SUBMIT_RECOVERY_OWNER_SCAN_COMMITTED"
const SCAN_EMPTY = "WORKBENCH_SUBMIT_RECOVERY_OWNER_SCAN_EMPTY"
const FORWARDED_HEADERS = ["content-type", "content-length", "content-encoding", "x-agent-worker-secret"]

function unavailable() {
  return new Error("workbench_submit_recovery_fixture_unavailable")
}

function requireProtectedFixture(env, platform) {
  if (platform !== "linux" || env.CI !== "true" || env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true"
    || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true" || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || env.AGENT_RUNTIME_PG_TEST_URL !== `postgresql://postgres:postgres@127.0.0.1:5432/${DATABASE}`
    || env.DATABASE_URL !== env.AGENT_RUNTIME_PG_TEST_URL || env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1" || env.AGENT_TURN_REDIS_TEST_URL !== REDIS || env.REDIS_URL !== REDIS
    || env.CLOAK_PROXY_URL !== PROXY || !env.AGENT_TEST_TLS_CERT_PATH || !env.AGENT_TEST_TLS_KEY_PATH || !env.AGENT_TEST_TLS_CA_PATH) {
    throw unavailable()
  }
}

export function createWorkbenchSubmitRecoveryRelay(env, platform = process.platform) {
  const socketPath = env.WORKBENCH_SUBMIT_RECOVERY_SOCKET
  if (socketPath === undefined) return undefined
  requireProtectedFixture(env, platform)
  const siteSocket = env.APPLICATION_TASK_FULL_LOOP_SOCKET_PATH
  const reviewedBridgeSocket = env.APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH
  if (!siteSocket || !isAbsolute(socketPath) || resolve(socketPath) !== socketPath
    || dirname(siteSocket) !== dirname(socketPath) || socketPath === siteSocket || socketPath === siteSocket + ".rs"
    || socketPath === reviewedBridgeSocket || socketPath.includes("\0")) throw unavailable()

  return (incoming, outgoing) => {
    if (incoming.method !== "POST" || incoming.url !== PATH) return false
    void forwardRecovery(incoming, outgoing, socketPath).catch(() => outgoing.destroy())
    return true
  }
}

async function forwardRecovery(incoming, outgoing, socketPath) {
  const target = await lstat(socketPath)
  if (!target.isSocket() || target.uid !== process.getuid?.() || (target.mode & 0o077) !== 0) throw unavailable()
  if (incoming.aborted || outgoing.destroyed) return

  const headers = {}
  for (const name of FORWARDED_HEADERS) {
    if (typeof incoming.headers[name] === "string") headers[name] = incoming.headers[name]
  }
  const forwarded = requestHttp({ socketPath, path: PATH, method: "POST", headers }, response => {
    outgoing.writeHead(response.statusCode ?? 502, {
      "content-type": response.headers["content-type"] ?? "application/json",
      "cache-control": "no-store",
    })
    response.on("aborted", () => outgoing.destroy())
    response.on("error", () => outgoing.destroy())
    response.pipe(outgoing)
  })
  forwarded.on("error", () => outgoing.destroy())
  incoming.on("aborted", () => forwarded.destroy())
  incoming.on("error", () => forwarded.destroy())
  outgoing.on("close", () => forwarded.destroy())
  incoming.pipe(forwarded)
}

function publisherLogin(value) {
  let url
  try { url = new URL(value) } catch { throw unavailable() }
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.pathname !== "/" + DATABASE
    || url.search || url.hash || !url.password || !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(url.username) || url.username === "postgres") {
    throw unavailable()
  }
  return { connectionString: url.href, login: url.username }
}

async function requireRestrictedPublisher(pool, login) {
  const { rows } = await pool.query({
    text: `SELECT current_user = $1
      AND NOT (r.rolsuper OR r.rolbypassrls)
      AND NOT has_column_privilege('agent_outbox', 'payload', 'SELECT')
      AND NOT has_any_column_privilege('agent_outbox', 'INSERT, UPDATE')
      AND NOT has_table_privilege('agent_outbox', 'DELETE') AS "restricted"
      FROM pg_catalog.pg_roles AS r WHERE r.rolname = current_user`,
    values: [login], query_timeout: 5_000,
  })
  if (rows.length !== 1 || rows[0]?.restricted !== true) throw unavailable()
}

function isOwnerNomination(text, values, ownerId, result) {
  return text.includes('SELECT session."userId" AS "ownerId", receipt."id" AS "handoffId"')
    && text.includes('session."id" = receipt."aggregateId" AND session."userId" = $1')
    && text.includes('receipt."topic" = $2 AND receipt."publishedAt" IS NULL') && text.trimEnd().endsWith("LIMIT $5")
    && values[0] === ownerId && values[1] === TOPIC && Number.isSafeInteger(values[4]) && values[4] > 0
    && result.command === "SELECT" && result.rows.every(row => row.ownerId === ownerId)
}

function observeOwnerScans(pool, ownerId, report) {
  let reported = false
  return {
    async connect() {
      const client = await pool.connect()
      let begun = false, tenantSet = false, scoped = false, scanned = false, emptyUpperKey = false
      return {
        release: () => client.release(),
        async query(input, parameters = []) {
          const { text, values } = typeof input === "string" ? { text: input, values: parameters } : input
          const result = typeof input === "string" ? await client.query(input, parameters) : await client.query(input)
          if (text === "BEGIN") begun = result.command === "BEGIN"
          if (begun && text === "SELECT set_config($1, $2, true)") {
            tenantSet = values[0] === "app.user_id" && values[1] === ownerId && result.rows[0]?.set_config === ownerId
          }
          if (text.includes("pg_catalog.row_security_active")) {
            scoped = tenantSet && values[0] === ownerId && result.rows.length === 1 && result.rows[0]?.active === true
          }
          if (scoped && isOwnerNomination(text, values, ownerId, result)) {
            // The first limit-one DESC read with no cursor is the scan's upper-key lookup.
            emptyUpperKey = !scanned && values[2] === null && values[3] === null && values[4] === 1
              && /ORDER BY receipt\."id" DESC\s+LIMIT \$5\s*$/.test(text)
              && result.rows.length === 0 && result.rowCount === 0
            scanned = true
          }
          if (!reported && scanned && text === "COMMIT" && result.command === "COMMIT") {
            reported = true
            try {
              report(SCAN_COMMITTED)
              if (emptyUpperKey) report(SCAN_EMPTY)
            } catch { /* The parent requires the marker for its witness. */ }
          }
          return result
        },
      }
    },
  }
}

async function waitForShutdown(input) {
  try {
    if (input.readableEnded || input.destroyed) return
    await new Promise((resolveWait, reject) => {
      let pending = ""
      const detach = () => {
        input.off("data", data)
        input.off("end", done)
        input.off("close", done)
        input.off("error", failed)
      }
      const done = () => { detach(); resolveWait() }
      const failed = error => { detach(); reject(error) }
      const data = chunk => {
        pending += String(chunk)
        const lines = pending.split("\n")
        pending = lines.pop() ?? ""
        if (lines.some(line => line === "shutdown" || line === "shutdown\r")) done()
        else if (pending.length > 64) failed(unavailable())
      }
      input.setEncoding("utf8")
      input.on("data", data)
      input.once("end", done)
      input.once("close", done)
      input.once("error", failed)
    })
  } finally {
    if (!input.closed) await new Promise((resolveClose, reject) => {
      const done = () => { input.off("error", failed); resolveClose() }
      const failed = error => { input.off("close", done); reject(error) }
      input.once("close", done)
      input.once("error", failed)
      input.destroy()
    })
  }
}

export async function runWorkbenchSubmitRecoveryPublisher({ env, input, report, platform = process.platform }) {
  requireProtectedFixture(env, platform)
  const ownerId = env.WORKBENCH_SUBMIT_RECOVERY_OWNER_ID
  if (!isWorkbenchSubmitEnqueueOwnerId(ownerId) || !ownerId.startsWith("full-loop-user-") || ownerId === "full-loop-user-") {
    throw unavailable()
  }
  const { connectionString, login } = publisherLogin(env.WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_PG_URL)
  const target = createWorkbenchSubmitEnqueueHandoffTarget({ endpointUrl: PROXY + PATH, secret: env.AGENT_WORKER_SECRET })
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 })
  let publisher
  try {
    await requireRestrictedPublisher(pool, login)
    const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({
      pool: observeOwnerScans(pool, ownerId, report), ownerUserIds: [ownerId], target,
    })
    report(READY)
    publisher = startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs: 250 })
    await waitForShutdown(input)
  } finally {
    try { await publisher?.close() }
    finally { await pool.end() }
  }
}

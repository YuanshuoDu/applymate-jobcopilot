import { setTimeout as delay } from "node:timers/promises"
import { buildAgentSourceMaterialFenceKey } from "@jobcopilot/shared"
import { Prisma, type PrismaClient } from "@prisma/client"
import { NextRequest } from "next/server"

type OriginalScope = Readonly<{
  userId: string; sessionId: string; fillTurnId: string; applicationTaskId: string; jobId: string; workerTaskId: string
}>
type WitnessOptions = Readonly<{
  assertGuarded(): void
  /** Dedicated disposable observer in autocommit, with a bounded query timeout. */
  observer: Pick<PrismaClient, "$queryRaw">
  scope: OriginalScope
  ownerToken: string
  signal: AbortSignal
}>
type Barrier = Readonly<{
  release(): boolean | Promise<boolean>
  /** Signal the fixture owner to abort this barrier and retire the held transaction. */
  abort(): void
}>
type StopOrder = Barrier & (Readonly<{ order: "stop-first" }> | Readonly<{
  order: "grant-first"
  workerApplicationName: string
  webApplicationName: string
}>)
type StopWitness = Readonly<{ outcome: "stop_requested"; waitedForWorker: false }>
  | Readonly<{ outcome: "too_late"; waitedForWorker: true }>
type LockBits = Readonly<{ classId: string; objectId: string }>

const DATABASE = "applymate_agent_brain_ci"
const READ_BUDGET_MS = 4_000
const POST_BUDGET_MS = 7_000
const LOCK_OBSERVATION_MS = 2_500
const WORKER_READ = 'SELECT "id", "taskId", "type", "actor", "body", "data" FROM "application_task_events" WHERE "id" = ANY($1::text[]) ORDER BY "id" ASC FOR UPDATE'
const WEB_READ = 'SELECT "id" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 AND "status" NOT IN (\'aborted\', \'archived\') FOR UPDATE'

class StopWitnessError extends Error {}
function fault(label: string): StopWitnessError { return new StopWitnessError("completed_fill_stop_witness_" + label) }

function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function lockBits(hash: unknown): LockBits {
  if (typeof hash !== "string" || !/^-?\d{1,19}$/.test(hash)) throw fault("scope_unavailable")
  const signed = BigInt(hash)
  if (BigInt.asIntN(64, signed) !== signed) throw fault("scope_unavailable")
  const unsigned = BigInt.asUintN(64, signed)
  return { classId: String(unsigned >> BigInt(32)), objectId: String(unsigned & BigInt(0xffffffff)) }
}

/** Capture the authenticated opaque target while the actual Worker is armed and before grant. */
export async function prepareCompletedFillStopWitness(options: WitnessOptions) {
  const { assertGuarded, observer, ownerToken, signal } = options
  const scope = Object.freeze({ ...options.scope })
  const reading = AbortSignal.any([signal, AbortSignal.timeout(READ_BUDGET_MS)])
  try {
    assertGuarded()
    const scopeIds = [scope.userId, scope.sessionId, scope.fillTurnId, scope.applicationTaskId, scope.jobId, scope.workerTaskId]
    if (!scopeIds.every(value => typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value)
      || typeof ownerToken !== "string" || !ownerToken || ownerToken.trim() !== ownerToken) throw fault("scope_unavailable")
    // The Session projection omits Fill coordinates. Correlate them independently without deriving its token.
    const expected = await bounded(reading, () => readOriginalAttempt(observer, scope))
    const [{ GET }, { POST }] = await bounded(reading, () => Promise.all([
      import("@/app/api/agent/sessions/[id]/route"), import("@/app/api/agent/application-tasks/submission-stop/route"),
    ]))
    const response = await bounded(reading, () => GET(request(`/api/agent/sessions/${encodeURIComponent(scope.sessionId)}`, reading), {
      params: Promise.resolve({ id: scope.sessionId }),
    }))
    const expectedAttemptTarget = await bounded(reading, () => readTarget(response, scope))
    if (await bounded(reading, () => readOriginalAttempt(observer, scope)) !== expected) throw fault("scope_unavailable")
    const bits = lockBits(expected)
    let used = false
    return Object.freeze({ run })

    async function run(order: StopOrder): Promise<StopWitness> {
      if (used) throw fault("already_used")
      used = true
      const cancellation = new AbortController()
      const active = AbortSignal.any([signal, cancellation.signal, AbortSignal.timeout(POST_BUDGET_MS)])
      let pending: Promise<string | null> | undefined
      let responded = false
      try {
        assertGuarded()
        if (active.aborted || typeof order.release !== "function" || typeof order.abort !== "function"
          || (order.order !== "stop-first" && (order.order !== "grant-first" || !validTags(order)))) throw fault("order_unavailable")
        const posted = POST(request("/api/agent/application-tasks/submission-stop", active, {
          sessionId: scope.sessionId, applicationTaskId: scope.applicationTaskId, expectedAttemptTarget,
        }))
        pending = posted.then(async result => {
          responded = true
          return readOutcome(result)
        }, () => { responded = true; return null })

        if (order.order === "grant-first") {
          const observation = AbortSignal.any([active, AbortSignal.timeout(LOCK_OBSERVATION_MS)])
          await waitForBlocker(() => observeLock(observer, bits, order), () => responded, observation)
          if (!await bounded(observation, () => !responded && order.release())) throw fault("release_unavailable")
          if (await bounded(active, () => pending!) !== "too_late") throw fault("unexpected_outcome")
          return { outcome: "too_late", waitedForWorker: true }
        }
        if (await bounded(active, () => pending!) !== "stop_requested") throw fault("unexpected_outcome")
        if (!await bounded(active, () => order.release())) throw fault("release_unavailable")
        return { outcome: "stop_requested", waitedForWorker: false }
      } catch (error) {
        cancellation.abort()
        try { order.abort() } catch { /* The owning fixture still controls teardown. */ }
        throw error instanceof StopWitnessError ? error : fault("post_unavailable")
      } finally {
        // The real handler owns a bounded transaction. Its response is never detached on failure.
        await pending
      }
    }
  } catch (error) {
    throw error instanceof StopWitnessError ? error : fault("target_unavailable")
  }

  function request(path: string, active: AbortSignal, body?: Readonly<Record<string, string>>): NextRequest {
    return new NextRequest(`http://localhost${path}`, {
      method: body ? "POST" : "GET", signal: active,
      headers: { authorization: `Bearer ${ownerToken}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  }
}

async function readOriginalAttempt(observer: WitnessOptions["observer"], scope: OriginalScope): Promise<string> {
  const rows = await observer.$queryRaw<Array<{ hash: string | null }>>(Prisma.sql`
    SELECT CASE WHEN current_database() = ${DATABASE} AND (SELECT COUNT(*) = 1 FROM "application_tasks"
      WHERE "id" = ${scope.applicationTaskId} AND "userId" = ${scope.userId} AND "jobId" = ${scope.jobId}
        AND "sessionId" = ${scope.sessionId} AND "fillTurnId" = ${scope.fillTurnId}
        AND "fillTurnSessionId" = ${scope.sessionId} AND "fillTurnUserId" = ${scope.userId} AND "workerTaskId" = ${scope.workerTaskId}
        AND "status" = 'filling' AND "checkpoint" = 'submission_request_started')
    THEN pg_catalog.hashtextextended(${buildAgentSourceMaterialFenceKey(scope.userId)}::text, 0)::text END AS hash
  `)
  if (rows.length !== 1 || typeof rows[0]?.hash !== "string") throw fault("scope_unavailable")
  return rows[0].hash
}

async function readTarget(response: Response, scope: OriginalScope): Promise<string> {
  if (response.status !== 200) throw fault("target_unavailable")
  const session = jsonRecord(jsonRecord(await response.json())?.session)
  if (session?.id !== scope.sessionId || !Array.isArray(session.applicationTasks)) throw fault("target_unavailable")
  const tasks = session.applicationTasks.map(jsonRecord).filter(task => task?.id === scope.applicationTaskId)
  const task = tasks[0], target = task?.submissionStopTarget
  if (tasks.length !== 1 || task?.status !== "filling" || task.checkpoint !== "submission_request_started"
    || typeof target !== "string" || !/^ast1_[a-f0-9]{64}$/.test(target)) throw fault("target_unavailable")
  return target
}

async function readOutcome(response: Response): Promise<string | null> {
  try {
    const body = response.status === 200 ? jsonRecord(await response.json()) : undefined
    return body && Object.keys(body).length === 1 && (body.outcome === "stop_requested" || body.outcome === "too_late") ? body.outcome : null
  } catch { return null }
}

function validTags(order: Extract<StopOrder, { order: "grant-first" }>): boolean {
  const { workerApplicationName, webApplicationName } = order
  return workerApplicationName !== webApplicationName && [workerApplicationName, webApplicationName]
    .every(value => typeof value === "string" && /^[A-Za-z0-9_.-]{1,63}$/.test(value))
}

async function observeLock(observer: WitnessOptions["observer"], bits: LockBits,
  order: Extract<StopOrder, { order: "grant-first" }>): Promise<boolean> {
  const rows = await observer.$queryRaw<Array<{ guarded: boolean; holders: number; workers: number; waiters: number; blocked: boolean }>>(Prisma.sql`
    WITH db AS (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database() AND datname = ${DATABASE}),
    holders AS (
      SELECT l.pid FROM pg_catalog.pg_locks l JOIN db ON l.database = db.oid
      WHERE l.locktype = 'advisory' AND l.granted AND l.mode = 'ExclusiveLock' AND l.objsubid = 1
        AND l.classid::bigint = ${bits.classId}::bigint AND l.objid::bigint = ${bits.objectId}::bigint
    ), worker AS (
      SELECT a.pid, a.xact_start FROM pg_catalog.pg_stat_activity a JOIN holders h ON h.pid = a.pid JOIN db ON a.datid = db.oid
      WHERE a.backend_type = 'client backend' AND a.pid <> pg_backend_pid() AND a.application_name = ${order.workerApplicationName}
        AND a.state = 'idle in transaction' AND a.xact_start IS NOT NULL
        AND btrim(regexp_replace(a.query, '[[:space:]]+', ' ', 'g')) = ${WORKER_READ}
    ), waiter AS (
      SELECT a.pid, a.xact_start FROM pg_catalog.pg_stat_activity a JOIN db ON a.datid = db.oid
      WHERE a.backend_type = 'client backend' AND a.pid <> pg_backend_pid() AND a.application_name = ${order.webApplicationName}
        AND a.state = 'active' AND a.wait_event_type = 'Lock' AND a.xact_start IS NOT NULL
        AND btrim(regexp_replace(a.query, '[[:space:]]+', ' ', 'g')) = ${WEB_READ}
    )
    SELECT EXISTS (SELECT 1 FROM db) AS guarded, (SELECT count(*)::int FROM holders) AS holders,
      (SELECT count(*)::int FROM worker) AS workers, (SELECT count(*)::int FROM waiter) AS waiters,
      EXISTS (SELECT 1 FROM worker w CROSS JOIN waiter p WHERE p.xact_start >= w.xact_start
        AND pg_catalog.pg_blocking_pids(p.pid) = ARRAY[w.pid]::int[]) AS blocked
  `)
  const row = rows[0]
  if (rows.length !== 1 || row?.guarded !== true
    || ![row.holders, row.workers, row.waiters].every(count => count === 0 || count === 1)
    || row.workers > row.holders || typeof row.blocked !== "boolean") throw fault("lock_observation_unavailable")
  return row.holders === 1 && row.workers === 1 && row.waiters === 1 && row.blocked
}

async function waitForBlocker(observe: () => Promise<boolean>, responded: () => boolean, signal: AbortSignal): Promise<void> {
  while (!responded()) {
    if (await bounded(signal, observe) && !responded()) return
    if (!responded()) await delay(25, undefined, { signal })
  }
  throw fault("post_finished_before_lock")
}

async function bounded<T>(signal: AbortSignal, work: () => T | Promise<T>): Promise<T> {
  if (signal.aborted) throw fault("deadline")
  let cancel!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(fault("deadline"))
    signal.addEventListener("abort", cancel, { once: true })
  })
  try {
    return await Promise.race([interrupted, Promise.resolve().then(() => {
      if (signal.aborted) throw fault("deadline")
      return work()
    })])
  }
  finally { signal.removeEventListener("abort", cancel) }
}

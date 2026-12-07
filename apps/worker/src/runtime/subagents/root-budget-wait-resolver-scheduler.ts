import { randomUUID } from "node:crypto"

import type pg from "pg"

import { resolveRootBudgetWait } from "./root-budget-wait-resolver.js"
import type { RootBudgetWaitPool } from "./root-budget-wait-db.js"
import { postgresRootBudgetWaitScanCapability } from "./root-budget-wait-scan-capability.js"
import type { RootBudgetWaitScanCapability } from "./root-budget-wait-scan-capability.js"
export { postgresRootBudgetWaitScanCapability } from "./root-budget-wait-scan-capability.js"
export type { RootBudgetWaitScanCapability } from "./root-budget-wait-scan-capability.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const CURSOR_TOPIC = "agent.root-budget-wait.scan-cursor"
const CURSOR_AGGREGATE = "root-budget-wait-resolver"
const CURSOR_KEY = "root-budget-wait-scan-cursor:v1"
const DEFAULT_BATCH = 25
const MAX_BATCH = 100
const DEFAULT_INTERVAL_MS = 5_000
const MAX_INTERVAL_MS = 60_000
const WAIT_STATUSES = "'waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict'"
export type RootBudgetWaitScanReport = Readonly<{
  status: "disabled" | "unavailable" | "busy" | "scanned"
  errorCode: "root_budget_wait_scan_unavailable" | "root_budget_wait_scan_busy" | "root_budget_wait_scan_candidate_failed" | null
  scanned: number
  resolved: number
  dispatched: number
  failed: number
}>
export type RootBudgetWaitScanOptions = Readonly<{
  enabled?: boolean
  batchSize?: number
  now?: Date
  capability?: RootBudgetWaitScanCapability
  resolve?: typeof resolveRootBudgetWait
}>
export type RootBudgetWaitSchedulerOptions = RootBudgetWaitScanOptions & Readonly<{
  intervalMs?: number
  onReport?: (value: RootBudgetWaitScanReport) => void
}>
export type RootBudgetWaitScheduler = Readonly<{ runNow: () => Promise<RootBudgetWaitScanReport>; close: () => Promise<void> }>
type Cursor = { afterTurnId: string | null; ownerId: string; token: string }
type Candidate = { userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string }
type DiscoveredCandidate = { turnId: string; candidate: Candidate | null }
type DiscoveryPage = { rows: DiscoveredCandidate[]; unorderable: boolean }

const report = (status: RootBudgetWaitScanReport["status"], scanned = 0, resolved = 0, dispatched = 0, failed = 0,
  errorCode?: RootBudgetWaitScanReport["errorCode"]): RootBudgetWaitScanReport =>
  ({ status, errorCode: errorCode ?? (status === "unavailable" ? "root_budget_wait_scan_unavailable" : status === "busy" ? "root_budget_wait_scan_busy"
    : failed > 0 ? "root_budget_wait_scan_candidate_failed" : null), scanned, resolved, dispatched, failed })
function validOptions(options: RootBudgetWaitScanOptions): { batchSize: number; now: Date } {
  const batchSize = options.batchSize ?? DEFAULT_BATCH, now = options.now ?? new Date()
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH || !(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RangeError("Root budget wait scanner options are invalid")
  }
  return { batchSize, now }
}
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.trim() === value && value.length <= 256 }
function cursorKeyText(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 }
function object(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : null
}
function parseCursor(value: unknown): { valid: true; afterTurnId: string | null } | { valid: false } {
  const row = object(value)
  if (!row || Object.keys(row).sort().join(",") !== "afterTurnId,leaseExpiresAt,leaseOwnerId,leaseToken,protocolVersion"
    || row.protocolVersion !== 1 || row.afterTurnId !== null && !cursorKeyText(row.afterTurnId)
    || row.leaseOwnerId !== null && !text(row.leaseOwnerId) || row.leaseToken !== null && !text(row.leaseToken)
    || row.leaseExpiresAt !== null && (typeof row.leaseExpiresAt !== "string" || !Number.isFinite(Date.parse(row.leaseExpiresAt)))) return { valid: false }
  const leased = row.leaseOwnerId !== null && row.leaseToken !== null && row.leaseExpiresAt !== null
  const released = row.leaseOwnerId === null && row.leaseToken === null && row.leaseExpiresAt === null
  return leased || released ? { valid: true, afterTurnId: row.afterTurnId as string | null } : { valid: false }
}
async function transaction<T>(pool: RootBudgetWaitPool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect(); let committed = false
  try { await client.query("BEGIN ISOLATION LEVEL READ COMMITTED"); const value = await work(client); await client.query("COMMIT"); committed = true; return value }
  catch (error: unknown) { if (!committed) await client.query("ROLLBACK").catch(() => undefined); throw error }
  finally { client.release() }
}

async function claimCursor(client: Queryable, ownerId: string, token: string): Promise<Cursor | "busy" | null> {
  const inserted = await client.query<Row>(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt")
    VALUES ($1, $2, $3, $4, jsonb_build_object('protocolVersion', 1, 'afterTurnId', NULL, 'leaseOwnerId', $5::text,
      'leaseToken', $6::text, 'leaseExpiresAt', clock_timestamp() + INTERVAL '60 seconds'), clock_timestamp())
    ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING "payload"`, [randomUUID(), CURSOR_TOPIC, CURSOR_AGGREGATE, CURSOR_KEY, ownerId, token])
  if (inserted.rows[0]) return { afterTurnId: null, ownerId, token }
  const existing = (await client.query<Row>(`SELECT "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox"
    WHERE "idempotencyKey" = $1 FOR UPDATE`, [CURSOR_KEY])).rows[0]
  if (!existing || existing.topic !== CURSOR_TOPIC || existing.aggregateId !== CURSOR_AGGREGATE || existing.idempotencyKey !== CURSOR_KEY) return null
  const parsed = object(existing.payload), previous = parseCursor(parsed)
  if (!parsed || !previous.valid) return null
  const dbNow = (await client.query<{ now: unknown }>(`SELECT clock_timestamp() AS "now"`)).rows[0]?.now
  const checkedAt = dbNow instanceof Date ? dbNow : dbNow == null ? null : new Date(String(dbNow))
  if (!checkedAt || !Number.isFinite(checkedAt.getTime())) return null
  const expires = parsed.leaseExpiresAt === null ? null : new Date(String(parsed.leaseExpiresAt))
  if (expires && Number.isFinite(expires.getTime()) && expires > checkedAt) return "busy"
  const changed = await client.query(`UPDATE "agent_outbox" SET "payload" = jsonb_build_object('protocolVersion', 1, 'afterTurnId', $1::text,
    'leaseOwnerId', $2::text, 'leaseToken', $3::text, 'leaseExpiresAt', clock_timestamp() + INTERVAL '60 seconds'), "publishedAt" = clock_timestamp(), "lastError" = NULL
    WHERE "idempotencyKey" = $4::text AND "topic" = $5::text AND "aggregateId" = $6::text
      AND ("payload"->>'leaseExpiresAt' IS NULL OR ("payload"->>'leaseExpiresAt')::timestamptz <= clock_timestamp())`,
  [previous.afterTurnId, ownerId, token, CURSOR_KEY, CURSOR_TOPIC, CURSOR_AGGREGATE])
  return changed.rowCount === 1 ? { afterTurnId: previous.afterTurnId, ownerId, token } : null
}
async function writeCursor(client: Queryable, held: Cursor, afterTurnId: string | null, release = false): Promise<boolean> {
  const value = await client.query(`UPDATE "agent_outbox" SET "payload" = jsonb_build_object('protocolVersion', 1, 'afterTurnId', $1::text,
    'leaseOwnerId', CASE WHEN $7::boolean THEN NULL ELSE $2::text END, 'leaseToken', CASE WHEN $7::boolean THEN NULL ELSE $3::text END,
    'leaseExpiresAt', CASE WHEN $7::boolean THEN NULL ELSE clock_timestamp() + INTERVAL '60 seconds' END), "publishedAt" = clock_timestamp()
    WHERE "idempotencyKey" = $4::text AND "topic" = $5::text AND "aggregateId" = $6::text
      AND "payload"->>'leaseOwnerId' = $2::text AND "payload"->>'leaseToken' = $3::text
      AND ("payload"->>'leaseExpiresAt')::timestamptz > clock_timestamp()`,
  [afterTurnId, held.ownerId, held.token, CURSOR_KEY, CURSOR_TOPIC, CURSOR_AGGREGATE, release])
  return value.rowCount === 1
}
async function discover(client: Queryable, afterTurnId: string | null, limit: number): Promise<DiscoveryPage> {
  const result = await client.query<Row>(`SELECT turn."userId", turn."sessionId", turn."id" AS "turnId", turn."rootTaskId", step."id" AS "stepId"
    FROM "agent_turns" AS turn JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    JOIN LATERAL (SELECT "id", "taskId", "attempt", "status" FROM "agent_steps" WHERE "turnId" = turn."id" AND "sessionId" = turn."sessionId"
      AND "taskId" = turn."rootTaskId" ORDER BY "ordinal" DESC LIMIT 1) AS step ON true
    WHERE turn."rootTaskId" IS NOT NULL AND step."attempt" = 1 AND step."status" = 'waiting_for_dependency'
      AND ($1::text IS NULL OR turn."id" COLLATE "C" > $1 COLLATE "C")
    ORDER BY turn."id" COLLATE "C" LIMIT $2`, [afterTurnId, limit])
  const rows: DiscoveredCandidate[] = []
  for (const row of result.rows) {
    // The turn ID is the durable ordering key. Without a bounded, stable key
    // the cursor cannot advance safely, so stop and surface a fixed failure.
    if (!cursorKeyText(row.turnId)) return { rows, unorderable: true }
    const candidate = [row.userId, row.sessionId, row.turnId, row.rootTaskId, row.stepId].every(text)
      ? { userId: String(row.userId), sessionId: String(row.sessionId), turnId: row.turnId,
        rootTaskId: String(row.rootTaskId), stepId: String(row.stepId) }
      : null
    rows.push({ turnId: row.turnId, candidate })
  }
  return { rows, unorderable: false }
}
async function scopedWaitIds(pool: RootBudgetWaitPool, candidate: Candidate): Promise<string[]> {
  return transaction(pool, async client => {
    await client.query("SELECT set_config('app.user_id', $1, true)", [candidate.userId])
    const owner = await client.query<Row>(`SELECT session."userId" FROM "agent_sessions" AS session JOIN "agent_turns" AS turn
      ON turn."sessionId" = session."id" AND turn."userId" = session."userId"
      WHERE session."id" = $1 AND session."userId" = $2 AND turn."id" = $3 AND turn."rootTaskId" = $4`,
    [candidate.sessionId, candidate.userId, candidate.turnId, candidate.rootTaskId])
    if (owner.rows.length !== 1 || owner.rows[0]?.userId !== candidate.userId) return []
    const waits = await client.query<Row>(`SELECT "id" FROM "agent_root_budget_waits" WHERE "userId" = $1 AND "sessionId" = $2
      AND "turnId" = $3 AND "rootTaskId" = $4 AND "stepId" = $5 AND "status" IN (${WAIT_STATUSES}) ORDER BY "id" LIMIT 2`,
    [candidate.userId, candidate.sessionId, candidate.turnId, candidate.rootTaskId, candidate.stepId])
    if (waits.rows.length > 1 || waits.rows.some(row => !text(row.id))) throw new Error("wait_scope_ambiguous")
    return waits.rows.map(row => String(row.id))
  })
}

/** Bounded restart-safe reconciliation. Global reads run only with verified DB capability; tenant waits use DB-derived owner scope. */
export async function reconcileRootBudgetWaits(pool: RootBudgetWaitPool, options: RootBudgetWaitScanOptions = {}): Promise<RootBudgetWaitScanReport> {
  if (options.enabled !== true) return report("disabled")
  const capability = options.capability
  if (!capability) return report("unavailable")
  const { batchSize } = validOptions(options), ownerId = randomUUID(), token = randomUUID(), resolve = options.resolve ?? resolveRootBudgetWait
  let held: Cursor | null = null, afterTurnId: string | null = null
  let scanned = 0, resolved = 0, dispatched = 0, failed = 0
  try {
    const claimed = await transaction(pool, async client => await capability.verify(client) ? claimCursor(client, ownerId, token) : null)
    if (claimed === "busy") return report("busy")
    if (!claimed) return report("unavailable")
    held = claimed; afterTurnId = held.afterTurnId
    const page = await transaction(pool, async client => {
      if (!await capability.verify(client)) throw new Error("scanner_capability_unavailable")
      const discovered = await discover(client, afterTurnId, batchSize)
      if (discovered.rows.length === 0 && !discovered.unorderable && afterTurnId !== null) {
        return { ...await discover(client, null, batchSize), wrapped: true }
      }
      return { ...discovered, wrapped: false }
    })
    if (page.wrapped) {
      if (!await transaction(pool, client => writeCursor(client, held!, null))) return report("busy", 0, 0, 0, 1)
      afterTurnId = null
    }
    for (const discovered of page.rows) {
      const renewed = await transaction(pool, client => writeCursor(client, held!, afterTurnId))
      if (!renewed) return report("busy", scanned, resolved, dispatched, failed)
      scanned += 1
      if (!discovered.candidate) {
        failed += 1
        const advanced = await transaction(pool, client => writeCursor(client, held!, discovered.turnId))
        if (!advanced) return report("busy", scanned, resolved, dispatched, failed + 1)
        afterTurnId = discovered.turnId
        continue
      }
      const candidate = discovered.candidate
      try {
        const ids = await scopedWaitIds(pool, candidate)
        if (ids.length === 0) failed += 1
        for (const waitId of ids) {
          const result = await resolve({ pool, userId: candidate.userId, sessionId: candidate.sessionId, waitId, now: options.now ?? new Date() })
          if (result.status !== "waiting") resolved += 1
          if (result.dispatched) dispatched += 1
        }
      } catch { failed += 1 }
      const advanced = await transaction(pool, client => writeCursor(client, held!, candidate.turnId))
      if (!advanced) return report("busy", scanned, resolved, dispatched, failed + 1)
      afterTurnId = candidate.turnId
    }
    if (page.unorderable) return report("unavailable", scanned, resolved, dispatched, failed + 1, "root_budget_wait_scan_candidate_failed")
    return report("scanned", scanned, resolved, dispatched, failed)
  } catch { return report("unavailable", scanned, resolved, dispatched, failed) }
  finally {
    if (held) await transaction(pool, client => writeCursor(client, held!, afterTurnId, true)).catch(() => false)
  }
}

export function startRootBudgetWaitResolver(pool: RootBudgetWaitPool, options: RootBudgetWaitSchedulerOptions = {}): RootBudgetWaitScheduler {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_INTERVAL_MS) throw new RangeError("Root budget wait scan interval is invalid")
  validOptions(options)
  let closed = false, inFlight: Promise<RootBudgetWaitScanReport> | null = null
  const runNow = (): Promise<RootBudgetWaitScanReport> => {
    if (closed) return Promise.resolve(report("disabled"))
    if (inFlight) return inFlight
    const current = reconcileRootBudgetWaits(pool, options).then(value => {
      try { options.onReport?.(value) } catch { /* Reporting cannot stop a later durable reconciliation. */ }
      return value
    }).finally(() => { if (inFlight === current) inFlight = null })
    inFlight = current
    return current
  }
  const timer = options.enabled === true && options.capability ? setInterval(() => { void runNow() }, intervalMs) : null
  timer?.unref?.()
  if (options.enabled === true) void runNow()
  return { runNow, async close() { closed = true; if (timer) clearInterval(timer); await inFlight } }
}

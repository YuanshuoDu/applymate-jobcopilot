import { Buffer } from "node:buffer"
import { Queue, type Job } from "bullmq"
import type pg from "pg"
import { isEligibleHistoryIdentifier } from "../runtime/context/root-task-history-eligible-run-insert.js"
import { redisConnection } from "../redis.js"
import { publishRootTaskHistoryEligibleOwnerBuildIntent } from "./root-task-history-eligible-owner-build-relay.js"
import {
  ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
  type RootTaskHistoryEligibleOwnerBuildJobData,
} from "./root-task-history-eligible-owner-build-job.js"
import { startRootTaskHistoryEligibleOwnerBuildWorker } from "./root-task-history-eligible-owner-build-worker.js"
import {
  hasExplicitOwnerBuildNominationCapability, ownerBuildDispatchQueueName, ownerBuildNominationSql,
  type NativeExplicitOwnerBuildMode,
} from "./root-task-history-explicit-owner-build-dispatch-mode.js"

export type RootTaskHistoryEligibleOwnerBuildNominationPool = Pick<pg.Pool, "connect">
type Pool = RootTaskHistoryEligibleOwnerBuildNominationPool
type Candidate = Readonly<{ userId: string; jobId: string }>
type Cursor = Readonly<{ createdAt: string; id: string }>
type Row = Record<string, unknown>
type OwnerQueue = Pick<Queue<RootTaskHistoryEligibleOwnerBuildJobData>, "name" | "add" | "getJob" | "waitUntilReady" | "close">
type Consumer = Awaited<ReturnType<typeof startRootTaskHistoryEligibleOwnerBuildWorker>>
type Page = Readonly<{ candidates: readonly Candidate[]; cursor: Cursor | null; count: number }>
type Dependencies = Readonly<{
  queueFactory?: (queueName: string) => OwnerQueue
  startConsumer?: typeof startRootTaskHistoryEligibleOwnerBuildWorker
  publish?: typeof publishRootTaskHistoryEligibleOwnerBuildIntent
  setInterval?: typeof setInterval
  clearInterval?: typeof clearInterval
  pollMs?: number
  pageSize?: number
  pagesPerPoll?: number
}>

const PAGE_SIZE = 25
const PAGES_PER_POLL = 4
const POLL_MS = 5_000
const JOB_ID = /^root-task-history-eligible-owner-build-[0-9a-f]{64}$/
const OUTBOX_ID = /^agent-outbox-(root-task-history-eligible-owner-build-[0-9a-f]{64})$/
export type RootTaskHistoryEligibleOwnerBuildDispatcherOptions = Readonly<{
  nominationPool: RootTaskHistoryEligibleOwnerBuildNominationPool
}> & (Readonly<{ mode?: never }> | Readonly<{ mode: NativeExplicitOwnerBuildMode }>)

function safeRecord(value: unknown): Row | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null ? value as Row : undefined
  } catch { return }
}

function readData(row: Row, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(row, key)
  return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined
}

function normalizedTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value ? value : undefined
}

function compareCursor(left: Cursor, right: Cursor): number {
  const time = left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
  return time || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}

function sameProjection(left: { cursor: Cursor; candidate?: Candidate }, right: { cursor: Cursor; candidate?: Candidate }): boolean {
  return compareCursor(left.cursor, right.cursor) === 0 && left.candidate?.userId === right.candidate?.userId
    && left.candidate?.jobId === right.candidate?.jobId
}

function candidate(rowValue: unknown): { cursor: Cursor; candidate?: Candidate } {
  const row = safeRecord(rowValue)
  if (!row) throw new Error("owner_history_nomination_cursor_invalid")
  const createdAt = normalizedTimestamp(readData(row, "createdAt"))
  const id = readData(row, "id")
  const idMatch = typeof id === "string" ? OUTBOX_ID.exec(id) : null
  if (!createdAt || typeof id !== "string" || !idMatch) throw new Error("owner_history_nomination_cursor_invalid")
  const cursor = { createdAt, id }
  const keys = Reflect.ownKeys(row)
  if (keys.length !== 4 || keys.some(key => typeof key !== "string" || !["userId", "jobId", "createdAt", "id"].includes(key))) return { cursor }
  const userId = readData(row, "userId"), jobId = readData(row, "jobId")
  const userValid = isEligibleHistoryIdentifier(userId) && Buffer.from(userId, "utf8").toString("utf8") === userId
  if (!userValid || typeof jobId !== "string" || !JOB_ID.test(jobId) || idMatch[1] !== jobId) return { cursor }
  return { cursor, candidate: { userId, jobId } }
}

function validatePage(rows: readonly unknown[], previous: Cursor | null, limit: number): Page {
  if (rows.length > limit) throw new Error("owner_history_nomination_page_invalid")
  const parsed = rows.map(candidate), unique: typeof parsed = []
  for (const entry of parsed) {
    const prior = unique.at(-1)
    if (prior && compareCursor(entry.cursor, prior.cursor) === 0) {
      if (!sameProjection(entry, prior)) throw new Error("owner_history_nomination_duplicate_cursor")
      continue
    }
    if (prior && compareCursor(entry.cursor, prior.cursor) < 0) throw new Error("owner_history_nomination_order_invalid")
    if (!prior && previous && compareCursor(entry.cursor, previous) <= 0) throw new Error("owner_history_nomination_cursor_stalled")
    unique.push(entry)
  }
  const counts = new Map<string, number>()
  for (const entry of unique) if (entry.candidate) {
    const key = `${entry.candidate.userId}\0${entry.candidate.jobId}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const candidates = unique.flatMap(entry => {
    const value = entry.candidate
    return value && counts.get(`${value.userId}\0${value.jobId}`) === 1 ? [value] : []
  })
  return { candidates, cursor: unique.at(-1)?.cursor ?? null, count: rows.length }
}

function createQueue(queueName: string): OwnerQueue {
  return new Queue<RootTaskHistoryEligibleOwnerBuildJobData>(queueName,
    { connection: redisConnection, skipVersionCheck: true })
}

async function nominate(pool: Pool, cursor: Cursor | null, limit: number, mode: NativeExplicitOwnerBuildMode | undefined): Promise<Page> {
  const client = await pool.connect()
  let commitSent = false, committed = false, discard = false
  try {
    if ((await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY")).command !== "BEGIN") throw new Error()
    if ((await client.query("SET LOCAL TIME ZONE 'UTC'")).command !== "SET") throw new Error()
    if (mode === ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE && !await hasExplicitOwnerBuildNominationCapability(client)) throw new Error()
    const result = await client.query<Row>(ownerBuildNominationSql(mode), [cursor?.createdAt ?? null, cursor?.id ?? null, limit])
    if (result.command !== "SELECT" || result.rowCount !== result.rows.length) throw new Error()
    const page = validatePage(result.rows, cursor, limit)
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error()
    committed = true
    return page
  } catch {
    try { if ((await client.query("ROLLBACK")).command !== "ROLLBACK") discard = true } catch { discard = true }
    if (commitSent && !committed) discard = true
    throw new Error("owner_history_nomination_unavailable")
  } finally { client.release(discard || (commitSent && !committed)) }
}

function nominationScope(options: unknown, tenantPool: Pool): { nominationPool: Pool; mode: NativeExplicitOwnerBuildMode | undefined } {
  const row = safeRecord(options)
  const mode = row && readData(row, "mode") === ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE
    ? ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE : undefined
  const nominationPool = row && Reflect.ownKeys(row).length === (mode === undefined ? 1 : 2)
    ? readData(row, "nominationPool") : undefined
  if (!nominationPool || typeof nominationPool !== "object"
    || typeof (nominationPool as Pool).connect !== "function" || nominationPool === tenantPool) {
    throw new TypeError("owner_history_nomination_resource_invalid")
  }
  return { nominationPool: nominationPool as Pool, mode }
}

/** Owns the consumer, Queue, and bounded read-only nomination loop as one opt-in resource. */
export async function startRootTaskHistoryEligibleOwnerBuildDispatcher(
  tenantPool: Pool, options: RootTaskHistoryEligibleOwnerBuildDispatcherOptions, dependencies: Dependencies = {},
): Promise<{ close(): Promise<void> }> {
  const { nominationPool, mode } = nominationScope(options, tenantPool)
  const queueName = ownerBuildDispatchQueueName(mode)
  if (!queueName) throw new TypeError("owner_history_nomination_resource_invalid")
  const pageSize = dependencies.pageSize ?? PAGE_SIZE, pagesPerPoll = dependencies.pagesPerPoll ?? PAGES_PER_POLL
  const pollMs = dependencies.pollMs ?? POLL_MS
  if (![pageSize, pagesPerPoll, pollMs].every(value => Number.isSafeInteger(value) && value > 0) || pageSize > 50 || pagesPerPoll > 8) {
    throw new TypeError("owner_history_dispatch_limits_invalid")
  }
  let consumer: Consumer | undefined
  let queue: OwnerQueue | undefined, timer: ReturnType<typeof setInterval> | undefined
  let closed = false, cursor: Cursor | null = null, inFlight: Promise<void> | null = null, closing: Promise<void> | undefined
  const closeQueue = async () => { if (queue) await queue.close() }
  const closeConsumer = async () => { if (consumer) await consumer.close() }
  try {
    if (mode !== undefined) {
      const probe = await nominate(nominationPool, null, 1, mode)
      if (probe.candidates.length !== probe.count) throw new Error()
    }
    queue = (dependencies.queueFactory ?? createQueue)(queueName)
    if (queue.name !== queueName) throw new Error()
    await queue.waitUntilReady()
    if (mode === undefined) await nominate(nominationPool, null, 1, mode)
    const startConsumer = dependencies.startConsumer ?? startRootTaskHistoryEligibleOwnerBuildWorker
    consumer = mode === undefined ? await startConsumer(tenantPool) : await startConsumer(tenantPool, mode)
    const publish = dependencies.publish ?? publishRootTaskHistoryEligibleOwnerBuildIntent
    const scan = async () => {
      const seen = new Set<string>()
      for (let pageNumber = 0; pageNumber < pagesPerPoll; pageNumber++) {
        const page = await nominate(nominationPool, cursor, pageSize, mode)
        if (page.count === 0) { cursor = null; return }
        for (const item of page.candidates) {
          const identity = `${item.userId}\0${item.jobId}`
          if (seen.has(identity)) continue
          seen.add(identity)
          try {
            const scope = { userId: item.userId }
            if (mode === undefined) await publish(tenantPool, queue!, scope, item.jobId)
            else await publish(tenantPool, queue!, scope, item.jobId, mode)
          } catch { /* leave pending for the next sweep */ }
        }
        cursor = page.cursor
        if (page.count < pageSize) { cursor = null; return }
      }
    }
    const run = () => {
      if (closed || inFlight) return
      const current = scan().catch(() => { console.error("[owner-history-build-dispatch] nomination scan failed") })
        .finally(() => { if (inFlight === current) inFlight = null })
      inFlight = current
    }
    const set = dependencies.setInterval ?? setInterval
    timer = set(run, pollMs)
    timer.unref?.()
    run()
    return {
      close() {
        return closing ??= (async () => {
          closed = true
          if (timer) (dependencies.clearInterval ?? clearInterval)(timer)
          await inFlight
          try { await closeQueue() } finally { await closeConsumer() }
        })()
      },
    }
  } catch {
    closed = true
    if (timer) (dependencies.clearInterval ?? clearInterval)(timer)
    await closeQueue().catch(() => undefined)
    await closeConsumer().catch(() => undefined)
    throw new Error("owner_history_dispatcher_startup_unavailable")
  }
}

/** Preserve the earlier private consumer-only opt-in alongside the nomination dispatcher. */
export function startRootTaskHistoryEligibleOwnerBuild(
  tenantPool: Pool, options: true | RootTaskHistoryEligibleOwnerBuildDispatcherOptions, dependencies: Dependencies = {},
): Promise<{ close(): Promise<void> }> {
  return options === true
    ? (dependencies.startConsumer ?? startRootTaskHistoryEligibleOwnerBuildWorker)(tenantPool)
    : startRootTaskHistoryEligibleOwnerBuildDispatcher(tenantPool, options, dependencies)
}

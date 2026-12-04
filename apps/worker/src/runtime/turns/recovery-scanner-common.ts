import type pg from "pg"

import type { LeasePool, TurnJobPayload } from "./lease.js"

export const TURN_DISPATCH_TOPIC = "agent.turn.dispatch"
export const TURN_DISPATCH_MAX_BATCH = 50
export const TURN_DISPATCH_LINEAGE_ERROR = "turn_dispatch_lineage_mismatch"

/** Durable active reviewed Fill origin or private reservation; never generic-rearm these Turns. */
export const ACTIVE_REVIEWED_FILL_RESERVED_ORIGIN = `EXISTS (
  SELECT 1 FROM "application_tasks" AS active_app
  JOIN "application_task_events" AS active_generation ON active_generation."taskId"=active_app."id"
    AND active_generation."type"='reviewed_fill_submit_generation_captured'
  WHERE active_app."fillTurnId"=turn."id" AND active_app."sessionId"=turn."sessionId"
    AND active_app."userId"=turn."userId" AND active_app."fillTurnSessionId"=turn."sessionId"
    AND active_app."fillTurnUserId"=turn."userId"
) OR EXISTS (
  SELECT 1 FROM "agent_outbox" AS active_reclaim
  WHERE active_reclaim."topic"='agent.reviewed-fill.active-reclaim.v1'
    AND active_reclaim."aggregateId"=turn."sessionId"
    AND left(active_reclaim."idempotencyKey",length('active-reviewed-fill-reclaim:v1:' || turn."id" || ':'))
      = 'active-reviewed-fill-reclaim:v1:' || turn."id" || ':'
) OR EXISTS (
  SELECT 1 FROM "agent_outbox" AS active_link
  WHERE active_link."topic"='agent.reviewed-fill.active-dispatch-link.v1'
    AND active_link."aggregateId"=turn."sessionId" AND active_link."payload"->>'turnId'=turn."id"
)`

export type TurnDispatchJobState = "completed" | "failed" | "delayed" | "active" | "prioritized" | "waiting" | "waiting-children" | "unknown"
export type TurnDispatchJobPresence = "missing" | "present" | "unavailable"

export type TurnDispatchQueue = {
  add(name: string, payload: TurnJobPayload, options?: { jobId?: string; attempts?: number }): Promise<unknown>
  // Optional for focused fakes; a published dispatch is never re-armed without a successful state probe.
  getJobState?(jobId: string): Promise<TurnDispatchJobState>
  getJobPresence?(jobId: string): Promise<TurnDispatchJobPresence>
}

type BullQueueJob = { id?: string; getState(): Promise<string> }
type BullQueueWithJobLookup = TurnDispatchQueue & { getJob?: (jobId: string) => Promise<BullQueueJob | undefined> }

function normalizeTurnDispatchJobState(state: string): TurnDispatchJobState {
  switch (state) {
    case "completed":
    case "failed":
    case "delayed":
    case "active":
    case "prioritized":
    case "waiting":
    case "waiting-children":
    case "unknown":
      return state
    default:
      return "unknown"
  }
}

/** Install the recovery probe on BullMQ Queues without guessing when inspection is unavailable. */
export function attachTurnDispatchStateProbe<T extends TurnDispatchQueue>(queue: T): T {
  const source = queue as T & BullQueueWithJobLookup
  if (typeof source.getJob !== "function") return queue

  if (!queue.getJobPresence) queue.getJobPresence = async (jobId) => {
    try {
      const job = await source.getJob!.call(queue, jobId)
      if (job === undefined) return "missing"
      return job && typeof job === "object" && job.id === jobId && typeof job.getState === "function" ? "present" : "unavailable"
    } catch { return "unavailable" }
  }
  if (queue.getJobState) return queue

  queue.getJobState = async (jobId) => {
    const job = await source.getJob!.call(queue, jobId)
    if (!job) return "unknown"
    return normalizeTurnDispatchJobState(await job.getState())
  }
  return queue
}

/** Treat missing capability, malformed results, and lookup failures as inconclusive. */
export async function probeTurnDispatchJobPresence(queue: TurnDispatchQueue, jobId: string): Promise<TurnDispatchJobPresence> {
  if (typeof jobId !== "string" || !jobId || jobId.trim() !== jobId || jobId.length > 2048) return "unavailable"
  try {
    if (typeof queue.getJobPresence !== "function") return "unavailable"
    const result = await queue.getJobPresence(jobId)
    return result === "missing" || result === "present" ? result : "unavailable"
  } catch { return "unavailable" }
}

export type ReclaimedTurn = Readonly<{ turnId: string; sessionId: string; previousLeaseVersion: number;
  dispatchLane?: "active_reviewed_fill" }>

export function turnDispatchKey(turnId: string): string {
  return `turn-dispatch:${turnId}`
}

/** BullMQ custom IDs cannot contain a colon; generation separates resumed work. */
export function turnJobId(turnId: string, generation = 0): string {
  if (!Number.isSafeInteger(generation) || generation < 0) throw new RangeError("Turn dispatch generation must be a non-negative integer")
  return `agent-turn-${safeJobPart(turnId)}-${generation}`
}

function safeJobPart(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url")
}

export function payloadJson(payload: TurnJobPayload): string {
  return JSON.stringify(payload)
}

export async function withTransaction<T>(pool: LeasePool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const value = await work(client)
    await client.query("COMMIT")
    return value
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

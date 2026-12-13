import type pg from "pg"

import type { DurableWaitInvocation, DurableWaitResult } from "../tools/coordination-types.js"
import type { TurnLease } from "../turns/lease.js"
import { signDurableWaitCreateProof } from "./durable-wait-create-proof.js"
import { matchScheduledGateWaitTarget, type ScheduledGateWaitMatcher } from "./scheduled-gate-wait-match.js"

type Pool = Pick<pg.Pool, "connect">
type Client = Pick<pg.PoolClient, "query" | "release">
type Row = { id: string; status: string; deadlineAt: Date | string; matchedTaskIds: unknown }
type GateWaitScope = Parameters<typeof matchScheduledGateWaitTarget>[1]
const WAIT_STATUSES = ["waiting", "ready", "timed_out", "interrupted", "closed"] as const

export class DurableWaitCreateCapabilityError extends Error {
  readonly code = "wait_scope_error"
  constructor() { super("Durable Wait creation capability was unavailable"); this.name = "DurableWaitCreateCapabilityError" }
}

function boundedId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function exactGate(request: DurableWaitInvocation, gate: ScheduledGateWaitMatcher | undefined): GateWaitScope | undefined {
  if (gate === undefined) return undefined
  if (!gate || typeof gate !== "object" || Object.keys(gate).sort().join(",") !== "gateTaskId,requestAttemptCount"
    || !boundedId(gate.gateTaskId) || !boundedId(request.userId) || !boundedId(request.sessionId)
    || !boundedId(request.turnId) || !boundedId(request.rootTaskId) || !boundedId(request.stepId)
    || !Number.isSafeInteger(gate.requestAttemptCount) || gate.requestAttemptCount < 0
    || !Array.isArray(request.targetTaskIds) || request.taskId !== request.rootTaskId || request.mode !== "any" || request.targetTaskIds.length !== 1
    || request.targetTaskIds[0] !== gate.gateTaskId) throw new DurableWaitCreateCapabilityError()
  return { userId: request.userId, sessionId: request.sessionId, turnId: request.turnId, rootTaskId: request.rootTaskId,
    stepId: request.stepId, gateTaskId: gate.gateTaskId, requestAttemptCount: gate.requestAttemptCount }
}

function exactRequest(input: DurableWaitInvocation): void {
  const expected = ["idempotencyKey", "mode", "rootTaskId", "sessionId", "stepId", "targetTaskIds", "taskId", "timeoutMs", "turnId", "userId"]
  if (!input || typeof input !== "object" || Object.keys(input).sort().join(",") !== expected.join(",")) throw new DurableWaitCreateCapabilityError()
}

function waitResult(row: Row): DurableWaitResult {
  const deadline = row.deadlineAt instanceof Date ? row.deadlineAt : new Date(row.deadlineAt)
  if (!Number.isFinite(deadline.getTime()) || !isWaitStatus(row.status)
    || typeof row.id !== "string") throw new DurableWaitCreateCapabilityError()
  let matched: unknown = row.matchedTaskIds
  if (typeof matched === "string") { try { matched = JSON.parse(matched) as unknown } catch { throw new DurableWaitCreateCapabilityError() } }
  if (!Array.isArray(matched) || !matched.every(item => typeof item === "string")) throw new DurableWaitCreateCapabilityError()
  return { waitId: row.id, status: row.status, deadlineAt: deadline.toISOString(), matchedTaskIds: matched }
}
function isWaitStatus(value: string): value is DurableWaitResult["status"] {
  return (WAIT_STATUSES as readonly string[]).includes(value)
}

/** Uses a separate no-table-grant login; the definer validates the signed lease and scopes RLS. */
export function createPgDurableWaitCreateCapability(input: Readonly<{ pool: Pool; lease: TurnLease; key: Uint8Array }>):
  (request: DurableWaitInvocation, gate?: ScheduledGateWaitMatcher) => Promise<DurableWaitResult> {
  const { pool, lease, key } = input
  if (!(key instanceof Uint8Array) || key.byteLength < 32) throw new TypeError("durable_wait_create_capability_invalid")
  return async (request, gate) => {
    exactRequest(request)
    const gateScope = exactGate(request, gate)
    const client = await pool.connect() as Client
    let committed = false
    try {
      await client.query(gate ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN")
      const context = await client.query<{ databaseName: string; backendPid: number; transactionId: string }>(
        "SELECT current_database() AS \"databaseName\", pg_backend_pid() AS \"backendPid\", pg_current_xact_id()::text AS \"transactionId\"")
      const row = context.rows[0]
      if (!row) throw new DurableWaitCreateCapabilityError()
      const signed = signDurableWaitCreateProof({ request, lease, key, context: { ...row, now: new Date() }, ...(gate ? { gate } : {}) })
      const created = await client.query<Row>(`SELECT "id", "status", "deadlineAt", "matchedTaskIds"
        FROM public.agent_durable_wait_create_v1($1, $2)`, [signed.body, signed.signature])
      if (created.rows.length !== 1) throw new DurableWaitCreateCapabilityError()
      let result = waitResult(created.rows[0])
      if (gate) {
        if (!gateScope) throw new DurableWaitCreateCapabilityError()
        await client.query("SET LOCAL search_path TO applymate_durable_wait_create_read_v1, public, pg_temp")
        const disposition = await matchScheduledGateWaitTarget(client as never, gateScope)
        if (disposition === null || disposition === "stale") throw new DurableWaitCreateCapabilityError()
        if (result.status === "waiting" && disposition === "pending" && result.matchedTaskIds.length === 0) {
          // A pending Gate remains unready; generic Wait matching is unchanged.
        } else if (result.status === "waiting" && disposition === "matched" && result.matchedTaskIds.length === 0) {
          const promoted = await client.query<{ ready: boolean }>(
            "SELECT public.agent_durable_wait_create_scheduled_gate_ready_v2($1) AS ready", [result.waitId])
          if (promoted.rows[0]?.ready !== true) throw new DurableWaitCreateCapabilityError()
          result = { ...result, status: "ready", matchedTaskIds: [gate.gateTaskId] }
        } else if (result.status === "ready" && disposition === "matched"
          && result.matchedTaskIds.length === 1 && result.matchedTaskIds[0] === gate.gateTaskId) {
          // Exact replay after the same admitted Gate was already promoted.
        } else if (["timed_out", "interrupted", "closed"].includes(result.status)) {
          // Valid current evidence never reopens a terminal Wait.
        } else throw new DurableWaitCreateCapabilityError()
      }
      await client.query("COMMIT")
      committed = true
      return result
    } catch (error: unknown) {
      if (!committed) await client.query("ROLLBACK").catch(() => undefined)
      throw error instanceof DurableWaitCreateCapabilityError ? error : new DurableWaitCreateCapabilityError()
    } finally { client.release() }
  }
}

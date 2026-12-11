import type pg from "pg"

import type { DurableWaitInvocation, DurableWaitResult } from "../tools/coordination-types.js"
import type { TurnLease } from "../turns/lease.js"
import { signDurableWaitCreateProof } from "./durable-wait-create-proof.js"

type Pool = Pick<pg.Pool, "connect">
type Client = Pick<pg.PoolClient, "query" | "release">
type Row = { id: string; status: string; deadlineAt: Date | string; matchedTaskIds: unknown }

export class DurableWaitCreateCapabilityError extends Error {
  readonly code = "wait_scope_error"
  constructor() { super("Durable Wait creation capability was unavailable"); this.name = "DurableWaitCreateCapabilityError" }
}

function exactRequest(input: DurableWaitInvocation): void {
  const expected = ["idempotencyKey", "mode", "rootTaskId", "sessionId", "stepId", "targetTaskIds", "taskId", "timeoutMs", "turnId", "userId"]
  if (!input || typeof input !== "object" || Object.keys(input).sort().join(",") !== expected.join(",")) throw new DurableWaitCreateCapabilityError()
}

function waitResult(row: Row): DurableWaitResult {
  const deadline = row.deadlineAt instanceof Date ? row.deadlineAt : new Date(row.deadlineAt)
  if (!Number.isFinite(deadline.getTime()) || !["waiting", "ready", "timed_out", "interrupted", "closed"].includes(row.status)
    || typeof row.id !== "string") throw new DurableWaitCreateCapabilityError()
  let matched: unknown = row.matchedTaskIds
  if (typeof matched === "string") { try { matched = JSON.parse(matched) as unknown } catch { throw new DurableWaitCreateCapabilityError() } }
  if (!Array.isArray(matched) || !matched.every(item => typeof item === "string")) throw new DurableWaitCreateCapabilityError()
  return { waitId: row.id, status: row.status, deadlineAt: deadline.toISOString(), matchedTaskIds: matched }
}

/** Uses a separate no-table-grant login; the definer validates the signed lease and scopes RLS. */
export function createPgDurableWaitCreateCapability(input: Readonly<{ pool: Pool; lease: TurnLease; key: Uint8Array }>):
  (request: DurableWaitInvocation) => Promise<DurableWaitResult> {
  const { pool, lease, key } = input
  if (!(key instanceof Uint8Array) || key.byteLength < 32) throw new TypeError("durable_wait_create_capability_invalid")
  return async request => {
    exactRequest(request)
    const client = await pool.connect() as Client
    let committed = false
    try {
      await client.query("BEGIN")
      const context = await client.query<{ databaseName: string; backendPid: number; transactionId: string }>(
        "SELECT current_database() AS \"databaseName\", pg_backend_pid() AS \"backendPid\", pg_current_xact_id()::text AS \"transactionId\"")
      const row = context.rows[0]
      if (!row) throw new DurableWaitCreateCapabilityError()
      const signed = signDurableWaitCreateProof({ request, lease, key, context: { ...row, now: new Date() } })
      const created = await client.query<Row>(`SELECT "id", "status", "deadlineAt", "matchedTaskIds"
        FROM public.agent_durable_wait_create_v1($1, $2)`, [signed.body, signed.signature])
      if (created.rows.length !== 1) throw new DurableWaitCreateCapabilityError()
      const result = waitResult(created.rows[0])
      await client.query("COMMIT")
      committed = true
      return result
    } catch (error: unknown) {
      if (!committed) await client.query("ROLLBACK").catch(() => undefined)
      throw error instanceof DurableWaitCreateCapabilityError ? error : new DurableWaitCreateCapabilityError()
    } finally { client.release() }
  }
}

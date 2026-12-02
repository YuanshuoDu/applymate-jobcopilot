import type { QueryConfig, QueryResultRow } from "pg"

import {
  turnEngineTenantTransaction,
  type TurnEnginePool,
  type TurnEngineQueryClient,
} from "../runtime/turns/turn-engine-owner-sql.js"
import {
  isWorkbenchSubmitEnqueueHandoffId,
  isWorkbenchSubmitEnqueueOwnerId,
  requireWorkbenchSubmitEnqueueHandoffTransport,
  type WorkbenchSubmitEnqueueHandoffTarget,
} from "./workbench-submit-enqueue-handoff-transport.js"

const TOPIC = "application.submit.enqueue-handoff.v1"
const MAX_OWNERS = 128
const MAX_BATCH_SIZE = 25
const MAX_CURSOR_BYTES = 256
const DEFAULT_POLL_MS = 1_000
const QUERY_TIMEOUT_MS = 5_000
const PREPARATION: unique symbol = Symbol()

type Prepared = {
  pool: TurnEnginePool
  owners: readonly string[]
  deliver: ReturnType<typeof requireWorkbenchSubmitEnqueueHandoffTransport>
}
type Sweep = { through: string; after?: string }

export type WorkbenchSubmitEnqueueHandoffPreparation = Readonly<{ [PREPARATION]: true }>
const preparations = new WeakMap<WorkbenchSubmitEnqueueHandoffPreparation, Prepared>()

function unavailable(): Error {
  return new Error("Workbench submit handoff nomination is unavailable")
}

function query<Row extends QueryResultRow>(client: TurnEngineQueryClient, text: string, values: unknown[]) {
  const config: QueryConfig<unknown[]> & { query_timeout: number } = { text, values, query_timeout: QUERY_TIMEOUT_MS }
  return client.query<Row>(config)
}

async function requireTenantScope(client: TurnEngineQueryClient, ownerId: string): Promise<void> {
  const result = await query<{ active: unknown }>(client, `SELECT
    pg_catalog.current_setting('app.user_id', true) = $1
    AND pg_catalog.row_security_active('agent_sessions'::regclass)
    AND pg_catalog.row_security_active('agent_outbox'::regclass) AS "active"`, [ownerId])
  if (result.rows.length !== 1 || result.rows[0]?.active !== true) throw unavailable()
}

async function readPending(
  client: TurnEngineQueryClient, ownerId: string, limit: number, sweep?: Sweep,
): Promise<string[]> {
  const { rows } = await query<{ ownerId: unknown; handoffId: unknown }>(client, `
    SELECT session."userId" AS "ownerId", receipt."id" AS "handoffId"
    FROM "agent_outbox" AS receipt
    JOIN "agent_sessions" AS session ON session."id" = receipt."aggregateId" AND session."userId" = $1
    WHERE receipt."topic" = $2 AND receipt."publishedAt" IS NULL
      AND octet_length(receipt."id") BETWEEN 1 AND ${MAX_CURSOR_BYTES}
      AND ($3::text IS NULL OR receipt."id" > $3)
      AND ($4::text IS NULL OR receipt."id" <= $4)
    ORDER BY receipt."id" ${sweep ? "ASC" : "DESC"}
    LIMIT $5`, [ownerId, TOPIC, sweep?.after ?? null, sweep?.through ?? null, limit])
  if (rows.length > limit) throw unavailable()
  return rows.map(({ ownerId: rowOwner, handoffId }) => {
    if (rowOwner !== ownerId || typeof handoffId !== "string" || !handoffId || Buffer.byteLength(handoffId) > MAX_CURSOR_BYTES) {
      throw unavailable()
    }
    return handoffId
  })
}

export async function prepareWorkbenchSubmitEnqueueHandoffPublisher(options: {
  pool: TurnEnginePool
  ownerUserIds: readonly string[]
  target: WorkbenchSubmitEnqueueHandoffTarget
}): Promise<WorkbenchSubmitEnqueueHandoffPreparation> {
  const { pool, ownerUserIds, target } = options
  const deliver = requireWorkbenchSubmitEnqueueHandoffTransport(target)
  if (!Array.isArray(ownerUserIds) || !ownerUserIds.length || ownerUserIds.length > MAX_OWNERS) throw unavailable()
  const owners = [...new Set(ownerUserIds)]
  if (!owners.every(isWorkbenchSubmitEnqueueOwnerId)) throw unavailable()
  const firstOwner = owners[0]!
  try {
    await turnEngineTenantTransaction(pool, firstOwner, async client => {
      await requireTenantScope(client, firstOwner)
      await readPending(client, firstOwner, 0)
    })
  } catch {
    throw unavailable()
  }
  const preparation: WorkbenchSubmitEnqueueHandoffPreparation = Object.freeze({ [PREPARATION]: true })
  preparations.set(preparation, { pool, owners, deliver })
  return preparation
}

async function selectPage(
  pool: TurnEnginePool, ownerId: string, limit: number, sweep: Sweep | undefined,
): Promise<{ ids: string[]; next: Sweep | undefined }> {
  return turnEngineTenantTransaction(pool, ownerId, async client => {
    await requireTenantScope(client, ownerId)
    // Fix the upper key for this sweep so concurrent arrivals cannot postpone revisiting earlier rows.
    const through = sweep?.through ?? (await readPending(client, ownerId, 1))[0]
    if (through === undefined) return { ids: [], next: undefined }
    const ids = await readPending(client, ownerId, limit, { through, after: sweep?.after })
    const last = ids.at(-1)
    const next = last !== undefined && last !== through && ids.length === limit ? { through, after: last } : undefined
    return { ids, next }
  })
}

export function startWorkbenchSubmitEnqueueHandoffPublisher(
  preparation: WorkbenchSubmitEnqueueHandoffPreparation,
  options: { batchSize?: number; pollMs?: number } = {},
): { close: () => Promise<void> } {
  const prepared = preparations.get(preparation)
  if (!prepared) throw unavailable()
  const { pool, owners, deliver } = prepared
  const { batchSize = MAX_BATCH_SIZE, pollMs = DEFAULT_POLL_MS } = options
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE
    || !Number.isSafeInteger(pollMs) || pollMs < 250 || pollMs > 30_000) {
    throw new RangeError("Workbench submit handoff polling bounds are invalid")
  }

  const shutdown = new AbortController()
  const sweeps = new Map<string, Sweep>()
  let ownerIndex = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined
  let closing: Promise<void> | undefined

  async function drain(): Promise<void> {
    const ownerId = owners[ownerIndex]!
    ownerIndex = (ownerIndex + 1) % owners.length
    const { ids, next } = await selectPage(pool, ownerId, batchSize, sweeps.get(ownerId))
    if (next) sweeps.set(ownerId, next)
    else sweeps.delete(ownerId)

    for (const handoffId of ids) {
      if (shutdown.signal.aborted) break
      // Only the Web transaction can remove a nomination from the pending scan.
      if (isWorkbenchSubmitEnqueueHandoffId(handoffId)) await deliver(ownerId, handoffId, shutdown.signal)
    }
  }

  function run(): void {
    if (shutdown.signal.aborted) return
    inFlight = drain().catch(() => {
      if (!shutdown.signal.aborted) console.error("[workbench-submit-enqueue-handoff] nomination failed")
    }).finally(() => {
      inFlight = undefined
      if (!shutdown.signal.aborted) {
        timer = setTimeout(run, pollMs)
        timer.unref?.()
      }
    })
  }

  run()
  return {
    close() {
      if (closing) return closing
      closing = inFlight ?? Promise.resolve()
      clearTimeout(timer)
      shutdown.abort()
      return closing
    },
  }
}

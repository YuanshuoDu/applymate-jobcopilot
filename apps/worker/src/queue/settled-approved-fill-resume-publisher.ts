import type { Pool } from "pg"
import { turnEngineTenantTransaction, type TurnEnginePool, type TurnEngineQueryClient } from "../runtime/turns/turn-engine-owner-sql.js"
import { consumeSettledApprovedFillResume } from "./settled-approved-fill-resume-consumer.js"
import { parseSettledApprovedFillResumeOutboxRow, SETTLED_APPROVED_FILL_RESUME_TOPIC } from "./settled-approved-fill-resume-outbox.js"
import { getSettledFillResumeObserver, observeSettledFillResume } from "./settled-approved-fill-resume-observation.js"

const MAX_BATCH_SIZE = 25
const DEFAULT_POLL_MS = 1_000

type Nomination = Readonly<{ ownerId: string; receiptId: string; cursor: string }>
type NominationSource = Readonly<{ pool: TurnEnginePool; owners: readonly string[] }>
type PublisherOptions = Readonly<{ batchSize?: number; pollMs?: number }>

declare const nominationBrand: unique symbol
export type SettledFillResumeNominationSource = Readonly<{ [nominationBrand]: true }>
const nominationSources = new WeakMap<SettledFillResumeNominationSource, NominationSource>()

function boundedId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256
}

/** The caller supplies owner identities from its trusted, process-local scope. */
export function createOwnerScopedSettledFillResumeNominationSource(
  pool: TurnEnginePool, authorizedOwners: readonly string[],
): SettledFillResumeNominationSource {
  const owners = [...new Set(authorizedOwners)]
  if (owners.length === 0 || !owners.every(owner => boundedId(owner) && owner.trim() === owner && !/[\u0000-\u001f\u007f]/.test(owner)))
    throw new Error("settled_fill_resume_nomination_scope_invalid")
  const source = Object.freeze({}) as SettledFillResumeNominationSource
  nominationSources.set(source, { pool, owners })
  return source
}

function withOwnedReceiptReader<T>(pool: TurnEnginePool, ownerId: string, work: (client: TurnEngineQueryClient) => Promise<T>): Promise<T> {
  return turnEngineTenantTransaction(pool, ownerId, async client => {
    const { rows } = await client.query<{ scoped: boolean }>(`SELECT
      row_security_active('agent_sessions'::regclass) AND row_security_active('agent_outbox'::regclass) AS "scoped"`)
    if (rows.length !== 1 || rows[0]?.scoped !== true) throw new Error("settled_fill_resume_rls_unavailable")
    return work(client)
  })
}

async function scanPending(
  pool: TurnEnginePool, ownerId: string, cursor: string | null, limit: number,
): Promise<Nomination[]> {
  return withOwnedReceiptReader(pool, ownerId, async client => {
    const { rows } = await client.query<Nomination>(`SELECT session."userId" AS "ownerId", receipt."id" AS "receiptId", receipt."id" AS "cursor"
      FROM "agent_outbox" AS receipt
      JOIN "agent_sessions" AS session ON session."id" = receipt."aggregateId" AND session."userId" = $1
      WHERE receipt."topic" = $2 AND receipt."publishedAt" IS NULL
        AND octet_length(receipt."id") BETWEEN 1 AND 256
        AND ($3::text IS NULL OR receipt."id" > $3)
      ORDER BY receipt."id" ASC LIMIT $4`, [ownerId, SETTLED_APPROVED_FILL_RESUME_TOPIC, cursor, limit])
    if (rows.length > limit) throw new Error("settled_fill_resume_nomination_page_invalid")
    return rows.filter(row => row.ownerId === ownerId && boundedId(row.receiptId) && row.cursor === row.receiptId)
  })
}

async function readExactReceipt(pool: Pool, ownerId: string, receiptId: string | null) {
  return withOwnedReceiptReader(pool, ownerId, async client => {
    // An observed pending receipt may already have been acknowledged by another consumer.
    const { rows } = await client.query(`SELECT receipt."id", receipt."topic", receipt."aggregateId", receipt."idempotencyKey", receipt."payload"
      FROM "agent_outbox" AS receipt
      JOIN "agent_sessions" AS session ON session."id" = receipt."aggregateId" AND session."userId" = $1
      WHERE receipt."topic" = $2 AND receipt."id" = $3 LIMIT 2`, [ownerId, SETTLED_APPROVED_FILL_RESUME_TOPIC, receiptId])
    const receipt = rows.length === 1 ? parseSettledApprovedFillResumeOutboxRow(rows[0]) : null
    return receipt?.id === receiptId && receipt.payload.userId === ownerId ? receipt : null
  })
}

/** Only an explicitly composed private runtime owns the lifetime of this poller. */
export async function startSettledApprovedFillResumePublisher(
  pool: Pool, nomination: SettledFillResumeNominationSource, options: PublisherOptions = {},
): Promise<{ close(): Promise<void> }> {
  const source = nominationSources.get(nomination)
  if (!source) throw new Error("settled_fill_resume_nomination_source_invalid")
  const { pool: nominationPool, owners } = source
  const observer = getSettledFillResumeObserver(pool)
  const { batchSize = MAX_BATCH_SIZE, pollMs = DEFAULT_POLL_MS } = options
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError("Settled Fill scan batch size must be positive")
  if (!Number.isSafeInteger(pollMs) || pollMs < 250 || pollMs > 30_000) throw new RangeError("Settled Fill scan delay must be between 250 and 30000 ms")
  const limit = Math.min(batchSize, MAX_BATCH_SIZE)

  // Exercise the real queries with an empty result before scheduling any work.
  const firstOwner = owners[0]!
  await scanPending(nominationPool, firstOwner, null, 0)
  await readExactReceipt(pool, firstOwner, null)

  const cursors = new Map<string, string>()
  let ownerIndex = 0
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void>
  async function poll() {
    const ownerId = owners[ownerIndex]!
    ownerIndex = (ownerIndex + 1) % owners.length
    let page: Nomination[]
    try { page = await scanPending(nominationPool, ownerId, cursors.get(ownerId) ?? null, limit) }
    catch (error) { observeSettledFillResume(observer, "nomination", "exception"); throw error }
    if (page.length > 0) observeSettledFillResume(observer, "nomination", "advanced")
    if (page.length === limit) cursors.set(ownerId, page[page.length - 1]!.cursor)
    else cursors.delete(ownerId)

    for (const receiptId of new Set(page.map(row => row.receiptId))) {
      if (closed) return
      try {
        let receipt: Awaited<ReturnType<typeof readExactReceipt>>
        try { receipt = await readExactReceipt(pool, ownerId, receiptId) }
        catch (error) { observeSettledFillResume(observer, "receipt_read", "exception"); throw error }
        observeSettledFillResume(observer, "receipt_read", receipt ? "advanced" : "unavailable")
        if (receipt) {
          if (observer) await consumeSettledApprovedFillResume(pool, receipt, observer)
          else await consumeSettledApprovedFillResume(pool, receipt)
        }
      } catch {
        console.warn("[settled-fill-resume] receipt processing will retry")
      }
    }
  }
  function run() {
    inFlight = poll().catch(() => {
      console.warn("[settled-fill-resume] pending scan will retry")
    }).finally(() => {
      if (closed) return
      timer = setTimeout(run, pollMs)
      timer.unref()
    })
  }
  run()

  return { async close() {
    closed = true
    if (timer !== undefined) clearTimeout(timer)
    await inFlight
  } }
}

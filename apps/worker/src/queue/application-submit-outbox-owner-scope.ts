import type { Pool, PoolClient } from "pg"

export const APPLICATION_SUBMIT_OUTBOX_TOPIC = "application.submit.dispatch"
export type SubmitOutboxRow = Readonly<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown }>
export type SubmitOutboxOwner = Readonly<{ userId: string; cursors: { pending?: string; published?: string } }>

declare const scopeBrand: unique symbol
export type ApplicationSubmitOutboxOwnerScope = Readonly<{ [scopeBrand]: true }>
const preparedScopes = new WeakMap<ApplicationSubmitOutboxOwnerScope, { pool: Pool; nextOwner: () => SubmitOutboxOwner }>()
const pendingCursorByPool = new WeakMap<Pool, string>()
const publishedCursorByPool = new WeakMap<Pool, string>()
const retryable = `("lastError" IS NULL OR "lastError" NOT LIKE 'terminal:%')`

function ownedSession(userParameter: number): string {
  return ` AND EXISTS (SELECT 1 FROM "agent_sessions" AS submit_session
    WHERE submit_session."id" = "agent_outbox"."aggregateId" AND submit_session."userId" = $${userParameter})`
}

async function assertActiveRls(client: PoolClient): Promise<void> {
  const { rows } = await client.query<{ scoped: boolean }>(`SELECT
    row_security_active('agent_sessions'::regclass) AND row_security_active('agent_outbox'::regclass) AS "scoped"`)
  if (rows.length !== 1 || rows[0]?.scoped !== true) throw new Error("application_submit_outbox_rls_unavailable")
}

export async function submitOutboxTransaction<T>(
  pool: Pool, work: (client: PoolClient) => Promise<T>, owner?: SubmitOutboxOwner,
): Promise<T> {
  const client = await pool.connect()
  let disposition: "rollback" | "release" | "discard" = "rollback"
  try {
    await client.query("BEGIN")
    if (owner) {
      await client.query("SELECT set_config($1, $2, true)", ["app.user_id", owner.userId])
      await assertActiveRls(client)
    }
    const result = await work(client)
    if (owner) disposition = "discard"
    const commit = await client.query("COMMIT")
    if (owner) {
      if (commit?.command === "COMMIT" || commit?.command === "ROLLBACK") disposition = "release"
      if (commit?.command !== "COMMIT") throw new Error("application_submit_outbox_commit_unconfirmed")
    }
    return result
  } catch (error: unknown) {
    if (disposition === "rollback") {
      if (owner) disposition = "discard"
      const rollback = await client.query("ROLLBACK").catch(() => undefined)
      if (owner && rollback?.command === "ROLLBACK") disposition = "release"
    }
    throw error
  } finally {
    if (disposition === "discard") client.release(true)
    else client.release()
  }
}

async function ownedPage(client: PoolClient, owner: SubmitOutboxOwner, limit: number, published: boolean, after: string | null) {
  const { rows } = await client.query<{ id: string; ownerId: string }>(`SELECT receipt."id", session."userId" AS "ownerId"
    FROM "agent_outbox" AS receipt JOIN "agent_sessions" AS session
      ON session."id" = receipt."aggregateId" AND session."userId" = $4
    WHERE receipt."topic" = $1 AND receipt."publishedAt" IS ${published ? "NOT " : ""}NULL AND ${retryable}
      AND octet_length(receipt."id") BETWEEN 1 AND 256 AND ($3::text IS NULL OR receipt."id" > $3)
    ORDER BY receipt."id" ASC LIMIT $2`, [APPLICATION_SUBMIT_OUTBOX_TOPIC, limit, after, owner.userId])
  if (rows.length > limit || rows.some(row => row.ownerId !== owner.userId || !row.id || row.id.length > 256))
    throw new Error("application_submit_outbox_nomination_invalid")
  return rows
}

export async function selectSubmitOutboxRows(pool: Pool, limit: number, published: boolean, owner?: SubmitOutboxOwner): Promise<Array<{ id: string }>> {
  const stage = published ? "published" : "pending"
  const legacyCursors = published ? publishedCursorByPool : pendingCursorByPool
  const page = (after: string | null) => submitOutboxTransaction(pool, async client => owner
    ? ownedPage(client, owner, limit, published, after)
    : (await client.query<SubmitOutboxRow>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload"
      FROM "agent_outbox" WHERE "topic" = $1 AND "publishedAt" IS ${published ? "NOT " : ""}NULL
        AND ${retryable} AND ($3::text IS NULL OR "id" > $3::text)
      ORDER BY "id" ASC LIMIT $2 ${published ? "" : "FOR UPDATE SKIP LOCKED"}`, [APPLICATION_SUBMIT_OUTBOX_TOPIC, limit, after])).rows, owner)
  const cursor = owner ? owner.cursors[stage] : legacyCursors.get(pool)
  let rows = await page(cursor ?? null)
  if (!rows.length && cursor !== undefined) rows = await page(null)
  const last = rows.at(-1)?.id
  if (owner) owner.cursors[stage] = last
  else if (last !== undefined) legacyCursors.set(pool, last)
  return rows
}

export async function readSubmitOutbox(
  client: PoolClient, id: string | null, published: boolean, lock: boolean, owner?: SubmitOutboxOwner,
): Promise<SubmitOutboxRow | undefined> {
  const status = `"publishedAt" IS ${published ? "NOT " : ""}NULL`
  const eligibility = owner || (lock && !published) ? ` AND ${retryable}` : ""
  const values = [id, APPLICATION_SUBMIT_OUTBOX_TOPIC]
  if (owner) values.push(owner.userId)
  return (await client.query<SubmitOutboxRow>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox"
    WHERE "id" = $1 AND "topic" = $2 AND ${status}${eligibility}${owner ? ownedSession(3) : ""}
    ${lock ? "FOR UPDATE" : 'ORDER BY "id" LIMIT 1'}`, values)).rows[0]
}

function exactOwnedRow(owner: SubmitOutboxOwner | undefined, row: SubmitOutboxRow, values: unknown[]): string {
  if (!owner) return ""
  values.push(owner.userId, row.idempotencyKey, JSON.stringify(row.payload))
  const end = values.length
  return `${ownedSession(end - 2)} AND "idempotencyKey" = $${end - 1} AND "payload" = $${end}::jsonb`
}

export async function markSubmitOutboxPublished(client: PoolClient, row: SubmitOutboxRow, owner?: SubmitOutboxOwner): Promise<void> {
  const values: unknown[] = [row.id, row.aggregateId, APPLICATION_SUBMIT_OUTBOX_TOPIC]
  const scope = exactOwnedRow(owner, row, values)
  const updated = await client.query(`UPDATE "agent_outbox" SET "publishedAt" = CURRENT_TIMESTAMP,
    "attemptCount" = "attemptCount" + 1, "lastError" = NULL
    WHERE "id" = $1 AND "aggregateId" = $2 AND "topic" = $3 AND "publishedAt" IS NULL${scope}`, values)
  if (updated.rowCount !== 1) throw new Error("application_submit_outbox_ack_missing")
}

export async function markSubmitOutboxFailure(
  client: PoolClient, row: SubmitOutboxRow, reason: string, published: boolean, owner?: SubmitOutboxOwner, retry = false,
): Promise<boolean> {
  const values: unknown[] = [row.id, row.aggregateId, APPLICATION_SUBMIT_OUTBOX_TOPIC, reason]
  const scope = exactOwnedRow(owner, row, values)
  const updated = await client.query(`UPDATE "agent_outbox" SET "attemptCount" = "attemptCount" + 1, "lastError" = $4
    WHERE "id" = $1 AND "aggregateId" = $2 AND "topic" = $3 AND "publishedAt" IS ${published ? "NOT " : ""}NULL
    ${retry || owner ? `AND ${retryable}` : ""}${scope}`, values)
  return updated.rowCount === 1
}

/** Checks the actual Worker connection before issuing a private, pool-bound capability. */
export async function prepareApplicationSubmitOutboxOwnerScope(
  pool: Pool, authorizedOwners: readonly string[],
): Promise<ApplicationSubmitOutboxOwnerScope> {
  const owners = [...new Set(authorizedOwners)].map(userId => Object.freeze({ userId, cursors: {} } satisfies SubmitOutboxOwner))
  if (!owners.length || owners.some(({ userId }) => typeof userId !== "string" || !userId || userId.length > 256
    || userId.trim() !== userId || /[\u0000-\u001f\u007f]/.test(userId))) throw new Error("application_submit_outbox_owner_invalid")
  const owner = owners[0]!
  await submitOutboxTransaction(pool, async client => {
    await ownedPage(client, owner, 0, false, null)
    await readSubmitOutbox(client, null, false, true, owner)
    const { rows } = await client.query<{ writable: boolean }>(`SELECT
      has_column_privilege('agent_outbox', 'publishedAt', 'UPDATE')
        AND has_column_privilege('agent_outbox', 'attemptCount', 'UPDATE')
        AND has_column_privilege('agent_outbox', 'lastError', 'UPDATE')
        AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['id','topic','aggregateId','idempotencyKey','payload']) AS field
          WHERE NOT has_column_privilege('agent_outbox', field, 'INSERT')) AS "writable"`)
    if (rows.length !== 1 || rows[0]?.writable !== true) throw new Error("application_submit_outbox_write_unavailable")
  }, owner)

  const capability = Object.freeze({}) as ApplicationSubmitOutboxOwnerScope
  let next = 0
  preparedScopes.set(capability, { pool, nextOwner() {
    const current = owners[next]!
    next = (next + 1) % owners.length
    return current
  } })
  return capability
}

export function requireApplicationSubmitOutboxOwnerScope(pool: Pool, capability: ApplicationSubmitOutboxOwnerScope) {
  const scope = preparedScopes.get(capability)
  if (!scope || scope.pool !== pool) throw new Error("application_submit_outbox_owner_scope_invalid")
  return scope.nextOwner
}

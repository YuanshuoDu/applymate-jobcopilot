import type { Prisma } from '@prisma/client'

export type AdminAiUsageTrendObservationRow = {
  id: string; created_at: Date; day: Date; provider: string; model: string; status: string
  input_tokens: number; output_tokens: number; estimated_cost_usd: number; usage_observation_schema_version: string | null
  usage_observation: unknown; usage_observation_is_sql_null: boolean; latency_ms: number | null
}

type Cursor = { createdAt: Date; id: string }
type QueryClient = Pick<Prisma.TransactionClient, '$queryRawUnsafe'>
const PAGE_SIZE = 500
const MAX_ROWS = 25_000
const FIRST_PAGE_SQL = `
  SELECT id, created_at, DATE_TRUNC('day', created_at) AS day,
    provider, model, status, input_tokens, output_tokens, estimated_cost_usd,
    usage_observation_schema_version, usage_observation,
    usage_observation IS NULL AS usage_observation_is_sql_null, latency_ms
  FROM ai_usage_events
  WHERE created_at >= $1 AND status IN ('success', 'error')
    AND (usage_observation_schema_version IS NOT NULL OR usage_observation IS NOT NULL)
  ORDER BY created_at ASC, id ASC
  LIMIT $2
`
const NEXT_PAGE_SQL = `
  SELECT id, created_at, DATE_TRUNC('day', created_at) AS day,
    provider, model, status, input_tokens, output_tokens, estimated_cost_usd,
    usage_observation_schema_version, usage_observation,
    usage_observation IS NULL AS usage_observation_is_sql_null, latency_ms
  FROM ai_usage_events
  WHERE created_at >= $1 AND status IN ('success', 'error')
    AND (usage_observation_schema_version IS NOT NULL OR usage_observation IS NOT NULL)
    AND (created_at, id) > ($2, $3)
  ORDER BY created_at ASC, id ASC
  LIMIT $4
`

export class AdminAiUsageTrendWorkLimitError extends Error {
  constructor() {
    super('Admin AI usage observation work limit exceeded')
    this.name = 'AdminAiUsageTrendWorkLimitError'
  }
}

/** Read the same repeatable-read snapshot in bounded keyset pages; consume rows before requesting another page. */
export async function readAdminAiUsageTrendObservations(
  tx: QueryClient,
  since: Date,
  consume: (row: AdminAiUsageTrendObservationRow) => void,
): Promise<number> {
  let cursor: Cursor | null = null
  let consumed = 0
  while (true) {
    const limit = Math.min(PAGE_SIZE, MAX_ROWS + 1 - consumed)
    const rows: AdminAiUsageTrendObservationRow[] = cursor
      ? await tx.$queryRawUnsafe<AdminAiUsageTrendObservationRow[]>(NEXT_PAGE_SQL, since, cursor.createdAt, cursor.id, limit)
      : await tx.$queryRawUnsafe<AdminAiUsageTrendObservationRow[]>(FIRST_PAGE_SQL, since, limit)
    if (!Array.isArray(rows) || rows.length > limit) throw new Error('Admin AI usage observation page is malformed')
    if (rows.length > MAX_ROWS - consumed) throw new AdminAiUsageTrendWorkLimitError()
    for (const row of rows) consume(row)
    consumed += rows.length
    if (rows.length < limit) return consumed
    const last: AdminAiUsageTrendObservationRow = rows[rows.length - 1]
    if (!(last.created_at instanceof Date) || !Number.isFinite(last.created_at.getTime()) || typeof last.id !== 'string' || !last.id)
      throw new Error('Admin AI usage observation cursor is malformed')
    cursor = { createdAt: last.created_at, id: last.id }
  }
}

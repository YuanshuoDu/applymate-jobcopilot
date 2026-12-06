import pg from "pg"
import type { Pool, PoolConfig } from "pg"
import { getPool } from "./apply-results.js"

const { Pool: PgPool } = pg
const ENABLED = "ENABLE_COMPLETED_FILL_PRIVATE_WORKER"
const URL = "COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL"
const IDENTITY_SQL = `SELECT session_user::text AS "sessionUser", current_user::text AS "currentUser",
  current_database()::text AS "database", inet_server_addr()::text AS "serverAddress",
  inet_server_port() AS "serverPort", pg_postmaster_start_time() AS "serverStartedAt",
  pg_catalog.pg_has_role(session_user, 'applymate_completed_fill_capability', 'MEMBER') AS "capabilityMember",
  (SELECT count(*) = 2
      AND count(*) FILTER (WHERE granted.rolname = 'applymate_completed_fill_capability') = 1
      AND count(*) FILTER (WHERE granted.rolname = 'applymate_candidate') = 1
    FROM pg_catalog.pg_auth_members AS membership JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
    WHERE membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = session_user)) AS "exactCapabilityMembership",
  COALESCE((SELECT NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR NOT rolinherit
    FROM pg_catalog.pg_roles WHERE rolname = session_user), true) AS "unsafeRole",
  (pg_catalog.has_table_privilege(session_user, 'public.submission_execution', 'SELECT')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution', 'INSERT')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution', 'UPDATE')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution', 'DELETE')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution', 'TRUNCATE')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution', 'REFERENCES')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution', 'TRIGGER')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution_outbox', 'SELECT')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution_outbox', 'INSERT')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution_outbox', 'UPDATE')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution_outbox', 'DELETE')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution_outbox', 'TRUNCATE')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution_outbox', 'REFERENCES')
    OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution_outbox', 'TRIGGER')
    OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution', 'SELECT')
    OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution', 'INSERT')
    OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution', 'UPDATE')
    OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution', 'REFERENCES')
    OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution_outbox', 'SELECT')
    OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution_outbox', 'INSERT')
    OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution_outbox', 'UPDATE')
    OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution_outbox', 'REFERENCES')) AS "directLedgerAccess"`

type IdentityRow = Record<string, unknown> & {
  sessionUser: unknown; currentUser: unknown; database: unknown; serverAddress: unknown; serverPort: unknown
  serverStartedAt: unknown; capabilityMember: unknown; exactCapabilityMembership: unknown; unsafeRole: unknown; directLedgerAccess: unknown
}
type Identity = Readonly<{ login: string; database: string; address: string; port: number; startedAt: number }>
type PoolReader = Pick<Pool, "query">
type PoolCreator = (config: PoolConfig) => Pool
export type CompletedFillWorkerPool = Readonly<{ pool: Pool; close(): Promise<void> }>

/** Opens a private pool only after explicit opt-in and live, fail-closed role checks. */
export async function openCompletedFillWorkerPool(options: Readonly<{
  enabled?: string; connectionString?: string; ordinaryPool?: PoolReader; createPool?: PoolCreator
}> = {}): Promise<CompletedFillWorkerPool | undefined> {
  const enabled = options.enabled ?? process.env[ENABLED]
  if (!enabled) return undefined
  if (enabled !== "1") throw unavailable()
  const connectionString = options.connectionString ?? process.env[URL]
  if (!connectionString?.trim()) throw unavailable()
  const ordinaryPool = options.ordinaryPool ?? getPool()
  let privatePool: Pool
  try { privatePool = (options.createPool ?? (config => new PgPool(config)))({ connectionString, max: 3 }) }
  catch { throw unavailable() }
  try {
    const [ordinary, isolated] = await Promise.all([readIdentity(ordinaryPool), readIdentity(privatePool)])
    if (!ordinary || !isolated || ordinary.identity.login === isolated.identity.login
      || !sameDatabase(ordinary.identity, isolated.identity) || isolated.row.capabilityMember !== true
      || isolated.row.exactCapabilityMembership !== true || isolated.row.unsafeRole !== false
      || isolated.row.directLedgerAccess !== false || ordinary.row.capabilityMember !== false
      || ordinary.row.exactCapabilityMembership !== false || ordinary.row.unsafeRole !== false
      || ordinary.row.directLedgerAccess !== false) throw unavailable()
    let closed = false
    return Object.freeze({ pool: privatePool, async close() {
      if (closed) return
      closed = true
      await privatePool.end()
    } })
  } catch {
    await privatePool.end().catch(() => undefined)
    throw unavailable()
  }
}

async function readIdentity(pool: PoolReader): Promise<Readonly<{ identity: Identity; row: IdentityRow }> | null> {
  try {
    const result = await pool.query<IdentityRow>(IDENTITY_SQL)
    const row = result.rows[0]
    if (result.rowCount !== 1 || result.rows.length !== 1 || !row || row.currentUser !== row.sessionUser
      || typeof row.unsafeRole !== "boolean" || typeof row.directLedgerAccess !== "boolean"
      || typeof row.capabilityMember !== "boolean" || typeof row.exactCapabilityMembership !== "boolean") return null
    const startedAt = row.serverStartedAt instanceof Date ? row.serverStartedAt.getTime()
      : typeof row.serverStartedAt === "string" ? Date.parse(row.serverStartedAt) : Number.NaN
    const port = Number(row.serverPort)
    if (typeof row.sessionUser !== "string" || !row.sessionUser || typeof row.database !== "string" || !row.database
      || typeof row.serverAddress !== "string" || !row.serverAddress || !Number.isSafeInteger(port) || port < 1
      || port > 65535 || !Number.isFinite(startedAt)) return null
    return { identity: { login: row.sessionUser, database: row.database, address: row.serverAddress, port, startedAt }, row }
  } catch { return null }
}

function sameDatabase(a: Identity, b: Identity): boolean {
  return a.database === b.database && a.address === b.address && a.port === b.port && a.startedAt === b.startedAt
}

function unavailable(): Error { return new Error("completed_fill_worker_pool_unavailable") }

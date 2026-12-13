import type pg from "pg"
import { parseRootBudgetWaitDiscoveryPage, validRootBudgetWaitDiscoveryLeaseToken,
  type RootBudgetWaitDiscoveryPage } from "./root-budget-wait-discovery-candidate.js"
import { CAPABILITY_SQL } from "./root-budget-wait-discovery-capability-sql.js"

type Client = Pick<pg.PoolClient, "query" | "release">
export type RootBudgetWaitDiscoveryPool = Readonly<{ connect: () => Promise<Client> }>
type Row = Record<string, unknown>
type Candidate = RootBudgetWaitDiscoveryPage["candidates"][number]
export type RootBudgetWaitDiscoveryFailure = "resolver_error" | "resolver_uncertain" | "unsupported_protocol"
export type RootBudgetWaitDiscovery = Readonly<{
  verify: () => Promise<boolean>
  claimPage: (limit: number) => Promise<RootBudgetWaitDiscoveryPage | null>
  renewPage: (token: string) => Promise<boolean>
  completeCandidate: (token: string, candidate: Candidate) => Promise<boolean>
  deferCandidate: (token: string, candidate: Candidate, category: RootBudgetWaitDiscoveryFailure) => Promise<boolean>
  acknowledgePage: (token: string) => Promise<boolean>
}>
const SERVER_ID_SQL = `SELECT current_database() AS "database", db.oid::text AS "databaseOid",
  inet_server_addr()::text AS "serverAddress", inet_server_port() AS "serverPort",
  current_setting('server_version_num') AS "serverVersion"
  FROM pg_catalog.pg_database AS db WHERE db.datname = current_database()`
function identity(row: Row): string | null {
  const { database, databaseOid, serverAddress, serverPort, serverVersion } = row
  if ([database, databaseOid, serverAddress, serverVersion].some(value => typeof value !== "string" || value.length === 0)
    || typeof serverPort !== "number" || !Number.isSafeInteger(serverPort) || serverPort < 1) return null
  return JSON.stringify([database, databaseOid, serverAddress, serverPort, serverVersion])
}
/** Fixed functions only; caller-supplied cursors and SQL are not part of this capability. */
export function postgresRootBudgetWaitDiscovery(scannerPool: RootBudgetWaitDiscoveryPool,
  candidatePool: RootBudgetWaitDiscoveryPool): RootBudgetWaitDiscovery {
  return {
    async verify() {
      let scanner: Client | undefined, candidate: Client | undefined
      try {
        scanner = await scannerPool.connect()
        candidate = await candidatePool.connect()
        const [probe, candidateIdentity] = await Promise.all([
          scanner.query<Row>(CAPABILITY_SQL), candidate.query<Row>(SERVER_ID_SQL),
        ])
        const row = probe.rows[0], candidateRow = candidateIdentity.rows[0]
        return !!row && row.scannerRoleSafe === true && row.definerRoleSafe === true && row.candidateRoleSafe === true
          && row.roleGraphIsolated === true && row.schemaAclExact === true && row.functionShapeExact === true
          && row.functionAclExact === true && row.scannerCanExecute === true
          && row.waitRlsAndOwnerExact === true && row.definerPublicSchemaExact === true
          && row.waitPolicyExact === true && row.waitSequenceExact === true && row.waitTriggerExact === true
          && row.definerWaitAclExact === true && row.candidateWaitAclExact === true
          && row.privateTablesExact === true && row.privateAclExact === true && row.privatePoliciesExact === true
          && row.scannerHasNoTableAccess === true && row.sessionUser === "applymate_root_wait_discovery_login"
          && row.currentUser === row.sessionUser && identity(row) !== null && identity(row) === identity(candidateRow ?? {})
      } catch { return false }
      finally { scanner?.release(); candidate?.release() }
    },
    async claimPage(limit) {
      if (!Number.isSafeInteger(limit) || limit < 2 || limit > 100) return null
      let client: Client | undefined
      try {
        client = await scannerPool.connect()
        const result = await client.query<Row>("SELECT * FROM root_wait_discovery.claim_page($1)", [limit])
        return parseRootBudgetWaitDiscoveryPage(result.rows, limit)
      } catch { return null }
      finally { client?.release() }
    },
    async renewPage(token) { return mutateLease(scannerPool, "renew_page", token) },
    async completeCandidate(token, candidate) { return mutateCandidate(scannerPool, "complete_candidate", token, candidate) },
    async deferCandidate(token, candidate, category) { return mutateCandidate(scannerPool, "defer_candidate", token, candidate, category) },
    async acknowledgePage(token) { return mutateLease(scannerPool, "ack_page", token) },
  }
}

async function mutateCandidate(pool: RootBudgetWaitDiscoveryPool, action: "complete_candidate" | "defer_candidate", token: string,
  candidate: Candidate, category?: RootBudgetWaitDiscoveryFailure): Promise<boolean> {
  if (!validRootBudgetWaitDiscoveryLeaseToken(token) || (action === "defer_candidate" && category !== "resolver_error"
    && category !== "resolver_uncertain" && category !== "unsupported_protocol")) return false
  let client: Client | undefined
  try {
    client = await pool.connect()
    const identity = [token, candidate.waitId, candidate.discoverySequence, candidate.userId, candidate.sessionId, candidate.turnId, candidate.rootTaskId,
      candidate.stepId, candidate.protocolVersion]
    const sql = action === "complete_candidate"
      ? 'SELECT root_wait_discovery.complete_candidate($1::uuid, $2::text, $3::bigint, $4::text, $5::text, $6::text, $7::text, $8::text, $9::integer) AS "accepted"'
      : 'SELECT root_wait_discovery.defer_candidate($1::uuid, $2::text, $3::bigint, $4::text, $5::text, $6::text, $7::text, $8::text, $9::integer, $10::text) AS "accepted"'
    const result = await client.query<Row>(sql, action === "complete_candidate" ? identity : [...identity, category])
    return result.rows.length === 1 && result.rows[0]?.accepted === true
  } catch { return false }
  finally { client?.release() }
}

async function mutateLease(pool: RootBudgetWaitDiscoveryPool, action: "renew_page" | "ack_page", token: string): Promise<boolean> {
  if (!validRootBudgetWaitDiscoveryLeaseToken(token)) return false
  let client: Client | undefined
  try {
    client = await pool.connect()
    const sql = action === "renew_page"
      ? 'SELECT root_wait_discovery.renew_page($1::uuid) AS "accepted"'
      : 'SELECT root_wait_discovery.ack_page($1::uuid) AS "accepted"'
    const result = await client.query<Row>(sql, [token])
    return result.rows.length === 1 && result.rows[0]?.accepted === true
  } catch { return false }
  finally { client?.release() }
}

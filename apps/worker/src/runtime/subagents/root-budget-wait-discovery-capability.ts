import type pg from "pg"
import { parseRootBudgetWaitDiscoveryPage, validRootBudgetWaitDiscoveryLeaseToken,
  type RootBudgetWaitDiscoveryPage } from "./root-budget-wait-discovery-candidate.js"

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
const CAPABILITY_SQL = `WITH scanner AS (
    SELECT role.oid FROM pg_catalog.pg_roles AS role WHERE role.rolname = 'applymate_root_wait_discovery_login'
  ), definer AS (
    SELECT role.oid FROM pg_catalog.pg_roles AS role WHERE role.rolname = 'applymate_root_wait_discovery_owner'
  ), wait_relation AS (
    SELECT relation.oid, relation.relowner, relation.relrowsecurity
    FROM pg_catalog.pg_class AS relation WHERE relation.oid = 'public.agent_root_budget_waits'::regclass
  ), discovery_schema AS (
    SELECT schema.oid, schema.nspowner, schema.nspacl
    FROM pg_catalog.pg_namespace AS schema WHERE schema.nspname = 'root_wait_discovery'
  ), discovery_functions AS (
    SELECT function.* FROM pg_catalog.pg_proc AS function
    JOIN discovery_schema AS schema ON schema.oid = function.pronamespace
  )
  SELECT session_user::text AS "sessionUser", current_user::text AS "currentUser",
    current_database() AS "database", db.oid::text AS "databaseOid",
    inet_server_addr()::text AS "serverAddress", inet_server_port() AS "serverPort",
    current_setting('server_version_num') AS "serverVersion",
    (SELECT role.rolcanlogin AND NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
      AND NOT role.rolinherit AND NOT role.rolreplication AND NOT role.rolbypassrls
      FROM pg_catalog.pg_roles AS role JOIN scanner ON scanner.oid = role.oid) AS "scannerRoleSafe",
    (SELECT NOT role.rolcanlogin AND NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
      AND NOT role.rolinherit AND NOT role.rolreplication AND NOT role.rolbypassrls
      FROM pg_catalog.pg_roles AS role JOIN definer ON definer.oid = role.oid) AS "definerRoleSafe",
    NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership
      WHERE membership.member IN (SELECT oid FROM scanner UNION SELECT oid FROM definer)
        OR membership.roleid IN (SELECT oid FROM scanner UNION SELECT oid FROM definer))
      AND NOT pg_catalog.pg_has_role((SELECT oid FROM scanner), (SELECT oid FROM definer), 'MEMBER')
      AND NOT pg_catalog.pg_has_role((SELECT oid FROM definer), (SELECT oid FROM scanner), 'MEMBER') AS "roleGraphIsolated",
    (SELECT schema.nspowner = (SELECT oid FROM definer)
      AND has_schema_privilege((SELECT oid FROM scanner), schema.oid, 'USAGE')
      AND NOT has_schema_privilege((SELECT oid FROM scanner), schema.oid, 'CREATE')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(schema.nspacl, pg_catalog.acldefault('n', schema.nspowner))) AS acl
        WHERE acl.grantee = 0 OR acl.grantee NOT IN (schema.nspowner, (SELECT oid FROM scanner))
          OR (acl.grantee = (SELECT oid FROM scanner) AND (acl.privilege_type <> 'USAGE' OR acl.is_grantable)))
      FROM discovery_schema AS schema) AS "schemaAclExact",
    (SELECT count(*) = 5 AND pg_catalog.bool_and(function.prosecdef
      AND function.proowner = (SELECT oid FROM definer)
      AND COALESCE(function.proconfig = ARRAY['search_path=pg_catalog']::text[], false))
      FROM discovery_functions AS function) AS "functionShapeExact",
    (SELECT count(*) = 5 FROM discovery_functions) AS "functionCountExact",
    NOT EXISTS (SELECT 1 FROM discovery_functions AS function
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(function.proacl, pg_catalog.acldefault('f', function.proowner))) AS acl
      WHERE acl.grantee = 0 OR acl.grantee NOT IN (function.proowner, (SELECT oid FROM scanner))
        OR acl.privilege_type <> 'EXECUTE' OR (acl.grantee = (SELECT oid FROM scanner) AND acl.is_grantable)) AS "functionAclExact",
    has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.claim_page(integer)'::regprocedure, 'EXECUTE')
      AND has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.renew_page(uuid)'::regprocedure, 'EXECUTE')
      AND has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.ack_page(uuid)'::regprocedure, 'EXECUTE')
      AND has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.complete_candidate(uuid,text,text,text,text,text,text,integer)'::regprocedure, 'EXECUTE')
      AND has_function_privilege((SELECT oid FROM scanner), 'root_wait_discovery.defer_candidate(uuid,text,text,text,text,text,text,integer,text)'::regprocedure, 'EXECUTE') AS "scannerCanExecute",
    (SELECT count(*) = 3 AND pg_catalog.bool_and(relation.relowner = (SELECT oid FROM definer)
        AND relation.relrowsecurity AND relation.relforcerowsecurity)
      FROM pg_catalog.pg_class AS relation JOIN discovery_schema AS schema ON schema.oid = relation.relnamespace
      WHERE relation.relname IN ('scan_state', 'pending_candidates', 'retry_queue') AND relation.relkind = 'r')
      AND (SELECT count(*) = 3 FROM pg_catalog.pg_class AS relation JOIN discovery_schema AS schema ON schema.oid = relation.relnamespace
        WHERE relation.relkind = 'r') AS "privateTablesExact",
    NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation JOIN discovery_schema AS schema ON schema.oid = relation.relnamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))) AS acl
      WHERE relation.relname IN ('scan_state', 'pending_candidates', 'retry_queue') AND acl.grantee <> relation.relowner) AS "privateAclExact",
    (SELECT count(*) = 3 AND pg_catalog.bool_and(policy.polpermissive AND policy.polcmd = '*'
        AND policy.polroles = ARRAY[(SELECT oid FROM definer)]::oid[]
        AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) = 'true'
        AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) = 'true')
      FROM pg_catalog.pg_policy AS policy JOIN discovery_schema AS schema ON schema.oid = (SELECT oid FROM discovery_schema)
      JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid AND relation.relnamespace = schema.oid
      WHERE relation.relname IN ('scan_state', 'pending_candidates', 'retry_queue')) AS "privatePoliciesExact",
    (SELECT relation.relowner <> (SELECT oid FROM definer) AND relation.relrowsecurity
      FROM wait_relation AS relation) AS "waitRlsAndOwnerExact",
    has_schema_privilege((SELECT oid FROM definer), 'public', 'USAGE')
      AND NOT has_schema_privilege((SELECT oid FROM definer), 'public', 'CREATE') AS "definerPublicSchemaExact",
    EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS policy JOIN wait_relation AS relation ON relation.oid = policy.polrelid
      WHERE policy.polname = 'agent_root_budget_wait_discovery_select' AND policy.polcmd = 'r'
        AND policy.polpermissive
        AND policy.polroles = ARRAY[(SELECT oid FROM definer)]::oid[]
        AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) = 'true' AND policy.polwithcheck IS NULL)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS policy JOIN wait_relation AS relation ON relation.oid = policy.polrelid
        WHERE policy.polname <> 'agent_root_budget_wait_discovery_select'
          AND (policy.polroles @> ARRAY[0::oid] OR policy.polroles @> ARRAY[(SELECT oid FROM definer)]::oid[])) AS "waitPolicyExact",
    NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'id', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'userId', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'sessionId', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'turnId', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'rootTaskId', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'stepId', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'status', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'suspendedAt', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'consumedAt', 'SELECT')
      AND has_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits', 'protocolVersion', 'SELECT')
      AND (SELECT count(*) = 10 FROM pg_catalog.pg_attribute AS column
        WHERE column.attrelid = 'public.agent_root_budget_waits'::regclass AND column.attnum > 0 AND NOT column.attisdropped
          AND has_column_privilege((SELECT oid FROM definer), column.attrelid, column.attname, 'SELECT'))
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'UPDATE')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'INSERT')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'DELETE')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'TRUNCATE')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'REFERENCES')
      AND NOT has_table_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'TRIGGER')
      AND NOT has_any_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'UPDATE')
      AND NOT has_any_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'INSERT')
      AND NOT has_any_column_privilege((SELECT oid FROM definer), 'public.agent_root_budget_waits'::regclass, 'REFERENCES') AS "definerWaitAclExact",
    NOT has_table_privilege((SELECT oid FROM scanner), 'public.agent_root_budget_waits'::regclass, 'SELECT')
      AND NOT has_any_column_privilege((SELECT oid FROM scanner), 'public.agent_root_budget_waits'::regclass, 'SELECT')
      AND NOT has_table_privilege((SELECT oid FROM scanner), 'root_wait_discovery.scan_state'::regclass, 'SELECT')
      AND NOT has_table_privilege((SELECT oid FROM scanner), 'root_wait_discovery.scan_state'::regclass, 'INSERT')
      AND NOT has_table_privilege((SELECT oid FROM scanner), 'root_wait_discovery.scan_state'::regclass, 'UPDATE')
      AND NOT has_table_privilege((SELECT oid FROM scanner), 'root_wait_discovery.scan_state'::regclass, 'DELETE')
      AND NOT has_any_column_privilege((SELECT oid FROM scanner), 'root_wait_discovery.scan_state'::regclass, 'SELECT')
      AND NOT has_database_privilege((SELECT oid FROM scanner), current_database(), 'CREATE')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(db.datacl, pg_catalog.acldefault('d', db.datdba))) AS acl
        WHERE acl.grantee = (SELECT oid FROM scanner))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = relation.relnamespace
        WHERE schema.nspname NOT IN ('pg_catalog', 'information_schema') AND schema.nspname NOT LIKE 'pg_toast%'
          AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND (has_table_privilege((SELECT oid FROM scanner), relation.oid, 'SELECT')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'INSERT')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'UPDATE')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'DELETE')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'TRUNCATE')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'REFERENCES')
            OR has_table_privilege((SELECT oid FROM scanner), relation.oid, 'TRIGGER')
            OR has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'SELECT')
            OR has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'INSERT')
            OR has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'UPDATE')
            OR has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'REFERENCES'))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS function
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = function.pronamespace
        WHERE schema.nspname NOT IN ('pg_catalog', 'information_schema') AND function.prosecdef
          AND has_schema_privilege((SELECT oid FROM scanner), schema.oid, 'USAGE')
          AND has_function_privilege((SELECT oid FROM scanner), function.oid, 'EXECUTE')
          AND function.oid NOT IN (SELECT oid FROM discovery_functions)) AS "scannerHasNoTableAccess",
    (session_user = 'applymate_root_wait_discovery_login' AND current_user = session_user
      AND (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = (SELECT oid FROM discovery_schema)) = 5
      AND (SELECT count(*) FROM discovery_functions AS function WHERE function.oid IN (
        'root_wait_discovery.claim_page(integer)'::regprocedure,
        'root_wait_discovery.renew_page(uuid)'::regprocedure,
        'root_wait_discovery.ack_page(uuid)'::regprocedure,
        'root_wait_discovery.complete_candidate(uuid,text,text,text,text,text,text,integer)'::regprocedure,
        'root_wait_discovery.defer_candidate(uuid,text,text,text,text,text,text,integer,text)'::regprocedure)) = 5
      AND (SELECT count(*) FROM discovery_functions AS function
        CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(function.proacl, pg_catalog.acldefault('f', function.proowner))) AS acl
        WHERE acl.grantee = 0 OR acl.grantee NOT IN (function.proowner, (SELECT oid FROM scanner))
          OR acl.privilege_type <> 'EXECUTE' OR (acl.grantee = (SELECT oid FROM scanner) AND acl.is_grantable)) = 0
      AND (SELECT count(*) FROM pg_catalog.pg_attribute AS column
        WHERE column.attrelid = 'public.agent_root_budget_waits'::regclass AND column.attnum > 0 AND NOT column.attisdropped
          AND has_column_privilege((SELECT oid FROM definer), column.attrelid, column.attname, 'SELECT')) = 10
      AND (SELECT count(*) FROM pg_catalog.pg_policy AS policy JOIN wait_relation AS relation ON relation.oid = policy.polrelid
        WHERE policy.polname = 'agent_root_budget_wait_discovery_select') = 1) AS "capabilityValid"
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
        return !!row && row.capabilityValid === true && row.scannerRoleSafe === true && row.definerRoleSafe === true
          && row.roleGraphIsolated === true && row.schemaAclExact === true && row.functionShapeExact === true
          && row.functionCountExact === true && row.functionAclExact === true && row.scannerCanExecute === true
          && row.waitRlsAndOwnerExact === true && row.definerPublicSchemaExact === true
          && row.waitPolicyExact === true && row.definerWaitAclExact === true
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
    const identity = [token, candidate.waitId, candidate.userId, candidate.sessionId, candidate.turnId, candidate.rootTaskId,
      candidate.stepId, candidate.protocolVersion]
    const sql = action === "complete_candidate"
      ? 'SELECT root_wait_discovery.complete_candidate($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::integer) AS "accepted"'
      : 'SELECT root_wait_discovery.defer_candidate($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::integer, $9::text) AS "accepted"'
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

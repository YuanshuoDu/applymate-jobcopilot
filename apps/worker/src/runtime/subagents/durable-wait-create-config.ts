import { Pool } from "pg"
import type pg from "pg"

const DATABASE_URL = "DURABLE_WAIT_CREATE_DATABASE_URL"
const KEY_HEX = "DURABLE_WAIT_CREATE_HMAC_KEY_HEX"
const CAPABILITY_ROLE = "applymate_durable_wait_create"
const READ_SCHEMA = "applymate_durable_wait_create_read_v1"
const READ_VIEWS = ["scope_v1", "agent_sessions", "agent_turns", "agent_executions", "sub_agent_tasks", "agent_steps", "agent_items",
  "agent_events", "agent_outbox", "agent_wait_conditions", "agent_tool_result_references", "agent_artifact_version", "agent_artifact"] as const
const RLS_TABLES = ["agent_sessions", "agent_turns", "agent_steps", "sub_agent_tasks", "agent_wait_conditions"] as const
const DEFINER_FORBIDDEN_TABLES = [...RLS_TABLES, "agent_executions", "agent_items", "agent_events", "agent_outbox",
  "agent_tool_result_references", "agent_artifact_version", "agent_artifact"] as const
const PRIVATE_TABLES = ["agent_durable_wait_create_key_v1", "agent_durable_wait_create_nonce_v1"] as const
const TABLES = [...DEFINER_FORBIDDEN_TABLES, ...PRIVATE_TABLES] as const

export class DurableWaitCreateConfigError extends Error {
  constructor() { super("Durable Wait creation capability configuration is invalid"); this.name = "DurableWaitCreateConfigError" }
}
export type DurableWaitCreateRuntimeConfig = Readonly<{ databaseUrl: string; key: Uint8Array }>
export type DurableWaitCreatePoolReadiness = Readonly<Record<
  | "identityAvailable" | "sameDatabase" | "workerLoginDistinct" | "workerSessionLoginBound" | "workerNotElevated"
  | "workerNotCapabilityMember" | "workerCannotExecute" | "workerTablesReady" | "workerNoDirectTableAccess"
  | "workerNoCapabilitySchemaCreate" | "workerDefinerRoleSafe" | "capabilitySessionLoginBound" | "capabilityNotElevated"
  | "capabilityMember" | "capabilityDirectMember" | "capabilityNoAdminOption" | "capabilityRoleSafe"
  | "capabilityFunctionInstalled" | "capabilityCanExecute" | "capabilityTablesReady" | "capabilityNoDirectTableAccess"
  | "capabilityNoSchemaCreate" | "capabilityDefinerRoleSafe" | "capabilityGateReadReady", boolean>>
type Identity = Readonly<{ databaseName: string; databaseOid: string; serverAddress: string | null; serverPort: number | null;
  postmasterStartedAt: string; login: string; sessionLogin: string; elevated: boolean; functionInstalled: boolean; canExecute: boolean;
  capabilityMember: boolean; directCapabilityMember: boolean; capabilityAdmin: boolean; capabilityRoleSafe: boolean; tablesReady: boolean;
  directTableAccess: boolean; capabilitySchemaCreate: boolean; definerRoleSafe: boolean; gateReadReady: boolean }>
type PoolConnectionSource = Pick<pg.Pool, "connect">

export function resolveDurableWaitCreateConfig(env: NodeJS.ProcessEnv = process.env): DurableWaitCreateRuntimeConfig | undefined {
  const databaseUrl = env[DATABASE_URL], secret = env[KEY_HEX]
  if (databaseUrl === undefined && secret === undefined) return undefined
  try {
    if (!databaseUrl || !secret || !/^[a-f0-9]{64}$/.test(secret)) throw new Error()
    const url = new URL(databaseUrl)
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.username || !url.password || url.pathname.length < 2) throw new Error()
    return { databaseUrl, key: Buffer.from(secret, "hex") }
  } catch { throw new DurableWaitCreateConfigError() }
}

export function createDurableWaitCreatePool(config: DurableWaitCreateRuntimeConfig): pg.Pool {
  return new Pool({ connectionString: config.databaseUrl, max: 1, connectionTimeoutMillis: 2_000 })
}

async function identity(pool: PoolConnectionSource): Promise<Identity> {
  const client = await pool.connect()
  try {
    const result = await client.query<Identity>(`SELECT current_database() AS "databaseName",
      (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database()) AS "databaseOid",
      inet_server_addr()::text AS "serverAddress", inet_server_port() AS "serverPort",
      pg_postmaster_start_time()::text AS "postmasterStartedAt", current_user AS "login", session_user AS "sessionLogin",
      COALESCE((SELECT rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb FROM pg_catalog.pg_roles WHERE rolname = current_user), true) AS elevated,
      to_regprocedure('public.agent_durable_wait_create_v1(text,text)') IS NOT NULL AS "functionInstalled",
      COALESCE(has_function_privilege(current_user, to_regprocedure('public.agent_durable_wait_create_v1(text,text)'), 'EXECUTE'), false) AS "canExecute",
      COALESCE((SELECT pg_has_role(current_user, role.oid, 'member') FROM pg_catalog.pg_roles AS role WHERE role.rolname = $1), false) AS "capabilityMember",
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership JOIN pg_catalog.pg_roles AS member ON member.oid = membership.member
        JOIN pg_catalog.pg_roles AS capability ON capability.oid = membership.roleid
        WHERE member.rolname = session_user AND capability.rolname = $1) AS "directCapabilityMember",
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership JOIN pg_catalog.pg_roles AS member ON member.oid = membership.member
        JOIN pg_catalog.pg_roles AS capability ON capability.oid = membership.roleid
        WHERE member.rolname = session_user AND capability.rolname = $1 AND membership.admin_option) AS "capabilityAdmin",
      EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS role WHERE role.rolname = $1 AND NOT role.rolcanlogin AND NOT role.rolsuper
        AND NOT role.rolbypassrls AND NOT role.rolcreaterole AND NOT role.rolcreatedb) AS "capabilityRoleSafe",
      COALESCE(has_schema_privilege(current_user, 'public', 'CREATE'), true)
        OR COALESCE(has_schema_privilege(current_user, to_regnamespace($4), 'CREATE'), false) AS "capabilitySchemaCreate",
      EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS owner WHERE owner.rolname = 'applymate_durable_wait_create_owner'
        AND NOT owner.rolcanlogin AND NOT owner.rolsuper AND NOT owner.rolbypassrls AND NOT owner.rolcreaterole AND NOT owner.rolcreatedb
        AND NOT pg_catalog.pg_has_role(session_user, owner.oid, 'SET')
        -- No incoming membership means no login can reach this owner through a SET chain.
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership WHERE membership.roleid = owner.oid)
        AND NOT has_schema_privilege(owner.rolname, 'public', 'CREATE') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation
          JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = 'public'
          AND relation.relname = ANY($6::text[]) AND relation.relowner = owner.oid)) AS "definerRoleSafe",
      EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS owner JOIN pg_catalog.pg_namespace AS read_ns ON read_ns.nspowner = owner.oid
        WHERE owner.rolname = 'applymate_durable_wait_create_owner' AND read_ns.nspname = $4
          AND (SELECT count(*) = ${READ_VIEWS.length} FROM unnest($5::text[]) AS view_name(name)
            JOIN pg_catalog.pg_class AS relation ON relation.relnamespace = read_ns.oid AND relation.relname = view_name.name
            WHERE relation.relkind = 'v' AND relation.relowner = owner.oid
              AND has_table_privilege(current_user, relation.oid, 'SELECT'))
          AND has_schema_privilege(current_user, read_ns.oid, 'USAGE')
          AND to_regprocedure('public.agent_durable_wait_create_scheduled_gate_request_valid_v1(jsonb)') IS NOT NULL
          AND to_regprocedure('public.agent_durable_wait_create_scheduled_gate_step_v1(text,text)') IS NOT NULL
          AND EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS transition
            WHERE transition.oid = to_regprocedure('public.agent_durable_wait_create_scheduled_gate_ready_v2(text)')
              AND transition.proowner = owner.oid AND transition.prosecdef
              AND transition.proconfig @> ARRAY['search_path=pg_catalog']
              AND pg_catalog.obj_description(transition.oid, 'pg_proc') = 'applymate.durable-wait-create.scheduled-gate-terminal-transition.v2'
              AND has_function_privilege(current_user, transition.oid, 'EXECUTE'))
          AND NOT COALESCE(has_function_privilege(current_user,
            to_regprocedure('public.agent_durable_wait_create_scheduled_gate_ready_v1(text)'), 'EXECUTE'), false)
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS other WHERE other.rolname <> owner.rolname AND NOT other.rolsuper
            AND has_schema_privilege(other.rolname, read_ns.oid, 'CREATE'))) AS "gateReadReady",
      (SELECT count(*) = ${RLS_TABLES.length} FROM unnest($2::text[]) AS table_name
        WHERE to_regclass('public.' || quote_ident(table_name)) IS NOT NULL
          AND COALESCE((SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = to_regclass('public.' || quote_ident(table_name))), false)) AS "tablesReady",
      EXISTS (SELECT 1 FROM unnest($3::text[]) AS table_name WHERE to_regclass('public.' || quote_ident(table_name)) IS NOT NULL
        AND (has_table_privilege(current_user, to_regclass('public.' || quote_ident(table_name)), 'SELECT')
          OR has_table_privilege(current_user, to_regclass('public.' || quote_ident(table_name)), 'INSERT')
          OR has_table_privilege(current_user, to_regclass('public.' || quote_ident(table_name)), 'UPDATE')
          OR has_table_privilege(current_user, to_regclass('public.' || quote_ident(table_name)), 'DELETE'))) AS "directTableAccess"`,
    [CAPABILITY_ROLE, [...RLS_TABLES], [...TABLES], READ_SCHEMA, [...READ_VIEWS], [...DEFINER_FORBIDDEN_TABLES]])
    if (result.rows.length !== 1) throw new DurableWaitCreateConfigError()
    return result.rows[0]!
  } catch { throw new DurableWaitCreateConfigError() } finally { client.release() }
}

function sameDatabase(left: Identity, right: Identity): boolean {
  return left.databaseName === right.databaseName && left.databaseOid === right.databaseOid
    && left.serverAddress === right.serverAddress && left.serverPort === right.serverPort
    && left.postmasterStartedAt === right.postmasterStartedAt
}

function unavailableReadiness(): DurableWaitCreatePoolReadiness {
  return { identityAvailable: false, sameDatabase: false, workerLoginDistinct: false, workerSessionLoginBound: false,
    workerNotElevated: false, workerNotCapabilityMember: false, workerCannotExecute: false, workerTablesReady: false,
    workerNoDirectTableAccess: false, workerNoCapabilitySchemaCreate: false, workerDefinerRoleSafe: false,
    capabilitySessionLoginBound: false, capabilityNotElevated: false, capabilityMember: false, capabilityDirectMember: false,
    capabilityNoAdminOption: false, capabilityRoleSafe: false, capabilityFunctionInstalled: false, capabilityCanExecute: false,
    capabilityTablesReady: false, capabilityNoDirectTableAccess: false, capabilityNoSchemaCreate: false,
    capabilityDefinerRoleSafe: false, capabilityGateReadReady: false }
}

/** Returns closed, non-identifying pool checks for diagnostics; never includes role or database names. */
export async function inspectDurableWaitCreatePools(input: {
  workerPool: PoolConnectionSource; capabilityPool: PoolConnectionSource
}): Promise<DurableWaitCreatePoolReadiness> {
  try {
    const [worker, capability] = await Promise.all([identity(input.workerPool), identity(input.capabilityPool)])
    return { identityAvailable: true, sameDatabase: sameDatabase(worker, capability), workerLoginDistinct: worker.login !== capability.login,
      workerSessionLoginBound: worker.sessionLogin === worker.login, workerNotElevated: !worker.elevated,
      workerNotCapabilityMember: !worker.capabilityMember, workerCannotExecute: !worker.canExecute,
      workerTablesReady: worker.tablesReady, workerNoDirectTableAccess: !worker.directTableAccess,
      workerNoCapabilitySchemaCreate: !worker.capabilitySchemaCreate, workerDefinerRoleSafe: worker.definerRoleSafe,
      capabilitySessionLoginBound: capability.sessionLogin === capability.login, capabilityNotElevated: !capability.elevated,
      capabilityMember: capability.capabilityMember, capabilityDirectMember: capability.directCapabilityMember,
      capabilityNoAdminOption: !capability.capabilityAdmin, capabilityRoleSafe: capability.capabilityRoleSafe,
      capabilityFunctionInstalled: capability.functionInstalled, capabilityCanExecute: capability.canExecute,
      capabilityTablesReady: capability.tablesReady, capabilityNoDirectTableAccess: !capability.directTableAccess,
      capabilityNoSchemaCreate: !capability.capabilitySchemaCreate, capabilityDefinerRoleSafe: capability.definerRoleSafe,
      capabilityGateReadReady: capability.gateReadReady }
  } catch { return unavailableReadiness() }
}

/** Proves the opt-in pool is a separate, restricted login to this same PostgreSQL database. */
export async function assertDurableWaitCreatePools(input: {
  workerPool: PoolConnectionSource; capabilityPool: PoolConnectionSource
}): Promise<void> {
  const readiness = await inspectDurableWaitCreatePools(input)
  if (!Object.values(readiness).every(Boolean)) throw new DurableWaitCreateConfigError()
}

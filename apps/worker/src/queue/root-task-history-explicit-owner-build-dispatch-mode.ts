import type pg from "pg"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME,
  ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
} from "./root-task-history-eligible-owner-build-job.js"

export type NativeExplicitOwnerBuildMode = typeof ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE

export const ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_NOMINATION_ROLE = "applymate_owner_history_build_v3_nominator"
const SELECTOR = "public.nominate_agent_owner_history_builds_v3"
const LEGACY_ROLE = "applymate_owner_history_build_nominator"
const LEGACY_SELECTOR = "public.nominate_agent_owner_history_builds"
const SIGNATURE = "(timestamptz,text,integer)"

export function ownerBuildDispatchQueueName(mode?: NativeExplicitOwnerBuildMode) {
  if (mode === undefined) return ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME
  if (mode === ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE) return ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME
}

export function ownerBuildNominationSql(mode: NativeExplicitOwnerBuildMode | undefined): string {
  if (mode !== undefined && mode !== ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE) {
    throw new TypeError("owner_history_nomination_resource_invalid")
  }
  const selector = mode === ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE ? SELECTOR : LEGACY_SELECTOR
  return `SELECT nomination.user_id AS "userId", nomination.job_id AS "jobId",
  to_char(nomination.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS') || 'Z' AS "createdAt",
  nomination.row_id AS "id"
  FROM ${selector}($1::timestamptz, $2::text, $3::integer) AS nomination
  ORDER BY nomination.created_at ASC, nomination.row_id COLLATE "C" ASC`
}

const VERIFY_CAPABILITY = `SELECT (
  NOT (role.rolcanlogin OR role.rolinherit OR role.rolsuper OR role.rolcreatedb OR role.rolcreaterole
    OR role.rolreplication OR role.rolbypassrls)
  AND routine.proowner <> role.oid AND routine.prosecdef AND routine.provolatile = 's'
  AND routine.proconfig @> ARRAY['search_path=pg_catalog, pg_temp', 'row_security=off']
  AND pg_catalog.has_function_privilege(role.oid, routine.oid, 'EXECUTE')
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.aclexplode(COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))) AS acl
    WHERE acl.grantee <> routine.proowner
      AND (acl.grantee <> role.oid OR acl.privilege_type <> 'EXECUTE' OR acl.is_grantable)
  )
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership WHERE membership.member = role.oid)
  AND NOT pg_catalog.has_schema_privilege(role.oid, 'public', 'CREATE')
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    WHERE relation.oid IN ('public.agent_outbox'::pg_catalog.regclass, 'public.agent_sessions'::pg_catalog.regclass)
      AND (pg_catalog.has_table_privilege(role.oid, relation.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR pg_catalog.has_any_column_privilege(role.oid, relation.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
  )
  AND NOT COALESCE(pg_catalog.has_function_privilege(role.oid, pg_catalog.to_regprocedure($3)::oid, 'EXECUTE'), false)
  AND NOT COALESCE(pg_catalog.has_function_privilege(pg_catalog.to_regrole($4)::oid, routine.oid, 'EXECUTE'), false)
) AS "allowed"
FROM pg_catalog.pg_roles AS role
JOIN pg_catalog.pg_proc AS routine ON routine.oid = pg_catalog.to_regprocedure($2)
WHERE role.rolname = CURRENT_USER AND role.rolname = $1`

/** Attest the effective role on the connection that will execute the v3 selector. */
export async function hasExplicitOwnerBuildNominationCapability(client: Pick<pg.PoolClient, "query">): Promise<boolean> {
  const result = await client.query<{ allowed: boolean }>(VERIFY_CAPABILITY,
    [ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_NOMINATION_ROLE, SELECTOR + SIGNATURE, LEGACY_SELECTOR + SIGNATURE, LEGACY_ROLE])
  return result.command === "SELECT" && result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.allowed === true
}

import type pg from "pg"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Access = readonly [table: string, columns: readonly string[]]

export type RootBudgetWaitScanCapability = Readonly<{ verify: (client: Queryable) => Promise<boolean> }>

// Union of columns read by the scanner, resolver, and handoff SQL. Waits are
// selected with *, so every persisted wait column is part of this contract.
const READS: readonly Access[] = [
  ["agent_sessions", ["id", "userId", "status", "eventSequence"]],
  ["agent_turns", ["id", "userId", "sessionId", "rootTaskId", "status", "leaseOwnerId", "leaseVersion", "leaseExpiresAt", "leaseStartedAt", "revision", "completedAt", "updatedAt"]],
  ["sub_agent_tasks", ["id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "role", "taskType", "status", "leaseOwner", "leaseExpiresAt", "interruptRequestedAt", "closedAt", "attemptCount", "depth", "completedAt", "absoluteDeadlineAt"]],
  ["agent_steps", ["id", "sessionId", "turnId", "taskId", "attempt", "ordinal", "status", "errorCode", "completedAt", "inputThroughSequence", "consumedInputIds"]],
  ["agent_root_budget_waits", ["id", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "idempotencyKey", "protocolVersion", "anchorKind", "anchorReceiptEventId", "anchorStepId", "anchorStepOrdinal", "anchorRevision", "targetTaskIds", "matchedTaskIds", "status", "errorCode", "deadlineAt", "result", "createdAt", "updatedAt", "resolvedAt", "suspendedAt", "consumedAt"]],
  ["agent_root_budget_wait_bindings", ["waitId", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "inputThroughSequence", "consumedInputIds", "outcomeDigest", "contextDigest"]],
  ["agent_items", ["id", "sessionId", "turnId", "taskId", "type", "revision", "content"]],
  ["agent_events", ["id", "sessionId", "turnId", "itemId", "taskId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload", "sequence"]],
  ["agent_outbox", ["id", "topic", "aggregateId", "idempotencyKey", "payload", "attemptCount"]],
]

const WRITES: Readonly<{ insert: readonly Access[]; update: readonly Access[] }> = {
  insert: [
    ["agent_events", ["id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"]],
    ["agent_outbox", ["id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt"]],
  ],
  update: [
    ["agent_sessions", ["eventSequence"]],
    ["agent_turns", ["status", "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "revision", "completedAt", "updatedAt"]],
    ["agent_steps", ["status", "errorCode", "completedAt"]],
    ["agent_root_budget_waits", ["status", "matchedTaskIds", "errorCode", "result", "resolvedAt", "updatedAt", "suspendedAt"]],
    ["agent_outbox", ["payload", "publishedAt", "lastError", "attemptCount"]],
  ],
}

const LOCKS = ["agent_sessions", "agent_turns", "sub_agent_tasks", "agent_steps", "agent_root_budget_waits",
  "agent_items", "agent_events", "agent_outbox"] as const
const GLOBAL_TABLES = ["agent_sessions", "agent_turns", "agent_steps", "agent_outbox"] as const
const WAIT_CONSTRAINTS = [
  "public.agent_root_budget_wait_string_array_valid(jsonb,integer,integer)",
  "public.agent_root_budget_wait_matched_ids_valid(jsonb,jsonb)",
  "public.agent_root_budget_wait_consumed_input_ids_valid(jsonb)",
] as const

function quote(value: string): string { return `'${value.replaceAll("'", "''")}'` }
function relation(table: string): string { return quote(`public.${table}`) }
function columnGrant(table: string, column: string, privilege: string): string {
  return `has_column_privilege(current_user, ${relation(table)}, ${quote(column)}, ${quote(privilege)})`
}
function tableGrant(table: string, privilege: string): string {
  return `has_table_privilege(current_user, ${relation(table)}, ${quote(privilege)})`
}
function access(table: string, privilege: string, columns: readonly string[]): string {
  const columnsGranted = columns.map(column => columnGrant(table, column, privilege)).join(" AND ")
  return `(${tableGrant(table, privilege)} OR (${columnsGranted}))`
}
function updateLock(table: string): string {
  return `(${tableGrant(table, "UPDATE")} OR has_any_column_privilege(current_user, ${relation(table)}, 'UPDATE'))`
}

function privilegeExpression(): string {
  return [...READS.map(([table, columns]) => access(table, "SELECT", columns)),
    ...LOCKS.map(updateLock), ...WRITES.insert.map(([table, columns]) => access(table, "INSERT", columns)),
    ...WRITES.update.map(([table, columns]) => access(table, "UPDATE", columns))].join(" AND ")
}

const GLOBAL_OWNER_CHECK = `(
  SELECT bool_and(pg_has_role(current_user, relation.relowner, 'USAGE')) FROM pg_class AS relation
  WHERE relation.oid IN (${GLOBAL_TABLES.map(table => `${relation(table)}::regclass`).join(", ")})
)`
const ROW_SECURITY_CHECK = GLOBAL_TABLES.map(table => `row_security_active(${relation(table)}::regclass)`).join(" OR ")
const WAIT_RLS_CHECK = ["agent_root_budget_waits", "agent_root_budget_wait_bindings"].map(table =>
  `COALESCE((SELECT relation.relrowsecurity FROM pg_class AS relation WHERE relation.oid = ${relation(table)}::regclass), FALSE)`).join(" AND ")
const WAIT_CONSTRAINT_CHECK = WAIT_CONSTRAINTS.map(signature =>
  `has_function_privilege(current_user, ${quote(signature)}::regprocedure, 'EXECUTE')`).join(" AND ")
const BINDING_LOCKER_ROLE = "applymate_root_budget_wait_binding_locker"
const BINDING_LOCK_FUNCTION = "agent_internal.lock_agent_root_budget_wait_binding(text,text,text,text,text,text)"
const BINDING_RUNTIME_MUTATION_CHECK = `NOT EXISTS (
  SELECT 1 FROM pg_roles AS login
  JOIN pg_proc AS fn ON fn.oid = ${quote(BINDING_LOCK_FUNCTION)}::regprocedure
  JOIN pg_roles AS candidate_role ON candidate_role.rolname = 'applymate_candidate'
  WHERE login.rolcanlogin AND NOT login.rolsuper
    AND pg_has_role(login.oid, candidate_role.oid, 'MEMBER')
    AND (
      has_table_privilege(login.oid, 'public.agent_root_budget_wait_bindings', 'UPDATE')
      OR has_any_column_privilege(login.oid, 'public.agent_root_budget_wait_bindings', 'UPDATE')
      OR has_table_privilege(login.oid, 'public.agent_root_budget_wait_bindings', 'DELETE')
      OR EXISTS (
        SELECT 1 FROM pg_roles AS reachable
        WHERE pg_has_role(login.oid, reachable.oid, 'MEMBER')
          AND (has_table_privilege(reachable.oid, 'public.agent_root_budget_wait_bindings', 'UPDATE')
            OR has_any_column_privilege(reachable.oid, 'public.agent_root_budget_wait_bindings', 'UPDATE')
            OR has_table_privilege(reachable.oid, 'public.agent_root_budget_wait_bindings', 'DELETE'))
      )
    )
)`
const BINDING_LOCK_CAPABILITY = `(
  has_schema_privilege(current_user, 'agent_internal', 'USAGE')
  AND pg_has_role(SESSION_USER, 'applymate_candidate', 'MEMBER')
  AND has_function_privilege(current_user, ${quote(BINDING_LOCK_FUNCTION)}::regprocedure, 'EXECUTE')
  AND has_function_privilege('applymate_candidate', ${quote(BINDING_LOCK_FUNCTION)}::regprocedure, 'EXECUTE')
  AND NOT has_table_privilege('applymate_candidate', 'public.agent_root_budget_wait_bindings', 'UPDATE')
  AND NOT has_any_column_privilege('applymate_candidate', 'public.agent_root_budget_wait_bindings', 'UPDATE')
  AND NOT has_table_privilege('applymate_candidate', 'public.agent_root_budget_wait_bindings', 'DELETE')
  AND ${BINDING_RUNTIME_MUTATION_CHECK}
  AND EXISTS (
    SELECT 1 FROM pg_roles AS locker_role
    JOIN pg_proc AS fn ON fn.oid = ${quote(BINDING_LOCK_FUNCTION)}::regprocedure
    JOIN pg_namespace AS namespace ON namespace.oid = fn.pronamespace
    JOIN pg_roles AS candidate_role ON candidate_role.rolname = 'applymate_candidate'
    WHERE locker_role.rolname = ${quote(BINDING_LOCKER_ROLE)}
      AND NOT locker_role.rolcanlogin AND NOT locker_role.rolsuper AND NOT locker_role.rolcreatedb
      AND NOT locker_role.rolcreaterole AND NOT locker_role.rolinherit AND NOT locker_role.rolbypassrls
      AND fn.proowner = locker_role.oid AND namespace.nspname = 'agent_internal'
      AND fn.prosecdef AND fn.proconfig @> ARRAY['search_path=pg_catalog']
      AND NOT EXISTS (
        SELECT 1 FROM pg_auth_members AS membership
        WHERE membership.roleid = locker_role.oid OR membership.member = locker_role.oid
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_auth_members AS membership
        WHERE membership.member = candidate_role.oid AND membership.roleid = locker_role.oid
      )
      AND NOT has_table_privilege(locker_role.rolname, 'public.agent_root_budget_wait_bindings', 'UPDATE')
      AND NOT has_table_privilege(locker_role.rolname, 'public.agent_root_budget_wait_bindings', 'DELETE')
      AND has_column_privilege(locker_role.rolname, 'public.agent_root_budget_wait_bindings', 'contextDigest', 'UPDATE')
      AND NOT EXISTS (
        SELECT 1 FROM pg_attribute AS attribute
        WHERE attribute.attrelid = 'public.agent_root_budget_wait_bindings'::regclass
          AND attribute.attnum > 0 AND NOT attribute.attisdropped AND attribute.attname <> 'contextDigest'
          AND has_column_privilege(locker_role.rolname, 'public.agent_root_budget_wait_bindings', attribute.attname, 'UPDATE')
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_proc AS secured_fn
        CROSS JOIN LATERAL aclexplode(COALESCE(secured_fn.proacl, acldefault('f', secured_fn.proowner))) AS acl
        WHERE secured_fn.oid = fn.oid AND acl.privilege_type = 'EXECUTE'
          AND (acl.grantee = 0 OR acl.grantee NOT IN (secured_fn.proowner, candidate_role.oid)
            OR acl.is_grantable OR acl.grantor <> secured_fn.proowner)
      )
  )
)`

/** Probes the role actually used by this connection; all uncertainty is unavailable. */
export const postgresRootBudgetWaitScanCapability: RootBudgetWaitScanCapability = {
  async verify(client) {
    try {
      const result = await client.query<Row>(`SELECT
        COALESCE((SELECT role.rolsuper FROM pg_roles AS role WHERE role.rolname = current_user), FALSE) AS "superuser",
        COALESCE((SELECT role.rolbypassrls FROM pg_roles AS role WHERE role.rolname = current_user), FALSE) AS "bypassRls",
        ${GLOBAL_OWNER_CHECK} AS "ownsAllGlobalTables",
        has_schema_privilege(current_user, 'public', 'USAGE') AS "publicSchemaUsage",
        (${privilegeExpression()}) AS "accessComplete",
        (${ROW_SECURITY_CHECK}) AS "globalRlsActive",
        (${WAIT_RLS_CHECK}) AS "waitRlsEnabled",
        (${WAIT_CONSTRAINT_CHECK}) AS "waitConstraintFunctions",
        ${BINDING_LOCK_CAPABILITY} AS "bindingLockCapability"`)
      const row = result.rows[0]
      return !!row && row.publicSchemaUsage === true && row.accessComplete === true && row.waitRlsEnabled === true
        && row.waitConstraintFunctions === true && row.globalRlsActive === false
        && row.bindingLockCapability === true
        && (row.superuser === true || row.bypassRls === true || row.ownsAllGlobalTables === true)
    } catch {
      return false
    }
  },
}

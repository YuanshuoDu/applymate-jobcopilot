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
  "agent_root_budget_wait_bindings", "agent_items", "agent_events", "agent_outbox"] as const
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
        (${WAIT_CONSTRAINT_CHECK}) AS "waitConstraintFunctions"`)
      const row = result.rows[0]
      return !!row && row.publicSchemaUsage === true && row.accessComplete === true && row.waitRlsEnabled === true
        && row.waitConstraintFunctions === true && row.globalRlsActive === false
        && (row.superuser === true || row.bypassRls === true || row.ownsAllGlobalTables === true)
    } catch {
      return false
    }
  },
}

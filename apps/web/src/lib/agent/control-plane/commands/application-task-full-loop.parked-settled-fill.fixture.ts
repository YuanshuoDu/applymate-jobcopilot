import { randomBytes } from "node:crypto"
import type { Prisma, PrismaClient } from "@prisma/client"
import { assertWorkbenchRestartRoleTarget } from "./workbench-submit-enqueue-restart-role.fixture"
import { PARKED_SETTLED_SOURCE_GRANTS } from "./application-task-full-loop.parked-settled-source-grants.fixture"

type Tx = Prisma.TransactionClient
type Grant = Readonly<{
  table: string; select: readonly string[]; insert?: readonly string[]; update?: readonly string[]
  scope?: "owner" | "session" | "outbox" | "task"; lockOnly?: boolean
}>
type Scope = Readonly<{ userId: string }>
type WorkerLockScope = Readonly<{ sessionId: string; fillTurnId: string; rootTaskId: string; applicationTaskId: string; approvalId: string; outsideOwner: string }>
const DATABASE = "applymate_agent_brain_ci"
const INVALID = "parked_settled_fill_test_roles_unavailable"
const ID = /^[A-Za-z0-9_-]{1,128}$/
const RECORD_ID = /^[A-Za-z0-9_:-]{1,256}$/
const WORKER: readonly Grant[] = [
  { table: "agent_sessions", scope: "owner", select: ["id", "userId", "status", "eventSequence"], update: ["eventSequence", "status", "completedAt", "updatedAt"] },
  { table: "agent_turns", scope: "owner", select: ["id", "sessionId", "userId", "rootTaskId", "source", "executionMode", "input", "status", "revision", "leaseOwnerId", "leaseVersion", "leaseStartedAt", "leaseExpiresAt", "error", "completedAt", "finalResponse", "startedAt", "durationMs"], update: ["status", "revision", "leaseOwnerId", "leaseVersion", "leaseStartedAt", "leaseExpiresAt", "updatedAt", "finalResponse", "error", "inputTokens", "outputTokens", "estimatedCostUsd", "durationMs", "completedAt", "terminalEventSequence", "terminalEventAt"] },
  { table: "sub_agent_tasks", scope: "session", select: ["id", "rootTaskId", "sessionId", "turnId", "parentTaskId", "role", "taskType", "depth", "attemptCount", "status", "leaseOwner", "leaseExpiresAt", "interruptRequestedAt", "closedAt", "completedAt", "nextAttemptAt", "failureReason", "result", "allowedActions", "budgetSnapshot", "expectedOutputSchema", "context"], update: ["status", "leaseOwner", "leaseExpiresAt", "updatedAt", "result", "failureReason", "completedAt"] },
  { table: "agent_steps", scope: "session", select: ["id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "finishReason", "errorCode", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "inputTokens", "outputTokens", "estimatedCostUsd", "startedAt", "completedAt", "providerResponseId", "providerConversationId", "parentStepId", "inputSnapshotId"], insert: ["id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "startedAt"], update: ["status", "finishReason", "errorCode", "inputTokens", "outputTokens", "estimatedCostUsd", "completedAt"] },
  { table: "agent_items", scope: "session", select: ["id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "phase", "revision", "content", "createdAt", "completedAt"], insert: ["id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "phase", "revision", "content", "startedAt", "completedAt", "updatedAt"], update: ["id"], lockOnly: true },
  { table: "agent_events", scope: "session", select: ["id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload", "createdAt"], insert: ["id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"], update: ["id"], lockOnly: true },
  { table: "agent_inputs", scope: "owner", select: ["id", "sessionId", "targetTurnId", "userId", "clientMessageId", "content", "delivery", "status", "acceptedSequence", "consumedByStepId", "consumedAt", "cancelledAt"] },
  { table: "agent_outbox", scope: "outbox", select: ["id", "topic", "aggregateId", "idempotencyKey", "payload", "createdAt", "publishedAt", "attemptCount", "lastError"], insert: ["id", "topic", "aggregateId", "idempotencyKey", "payload"], update: ["publishedAt", "attemptCount", "lastError"] },
  { table: "agent_approvals", scope: "owner", select: ["id", "sessionId", "taskId", "userId", "turnId", "toolCallId", "jobId", "type", "status", "title", "body", "impact", "payload", "resourceHash", "materialHash", "answersHash", "scopeHash", "nonceHash", "revision", "expiresAt", "decidedAt", "consumedAt", "createdAt"], update: ["id"], lockOnly: true },
  { table: "agent_wait_conditions", scope: "owner", select: ["id", "userId", "sessionId", "consumedAt"] },
  { table: "application_tasks", scope: "owner", select: ["id", "userId", "jobId", "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId", "workerTaskId", "status", "checkpoint", "completedAt", "error", "question", "resumeId", "coverLetterId", "confirmedAnswers"], update: ["status", "checkpoint", "error", "completedAt", "updatedAt"] },
  { table: "application_task_events", scope: "task", select: ["id", "taskId", "type", "actor", "body", "data", "createdAt"], insert: ["id", "taskId", "type", "actor", "body", "data", "createdAt"], update: ["id"], lockOnly: true },
  { table: "Job", scope: "owner", select: ["id", "userId", "company", "role", "location", "status", "score", "url", "source", "salary", "description", "keywords", "createdAt", "updatedAt", "workflowState", "appliedAt"], update: ["workflowState", "updatedAt"] },
  { table: "User", scope: "owner", select: ["id", "accountStatus"], update: ["id"], lockOnly: true },
  // UPDATE(id) permits row locks; the restrictive UPDATE check rejects mutations.
  { table: "submission_attempt", scope: "owner", select: ["id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state", "responseRef", "errorCode", "createdAt", "updatedAt"], update: ["id"], lockOnly: true },
  { table: "agent_artifact", scope: "owner", select: ["id", "userId", "jobId", "artifactType", "lifecycle", "content", "hash", "baseId", "baseHash", "previousHash", "version", "constraintHash", "provenanceRefs", "evidenceRefs"] },
  ...PARKED_SETTLED_SOURCE_GRANTS,
]
const NOMINATION: readonly Grant[] = [
  { table: "agent_sessions", scope: "owner", select: ["id", "userId"] },
  { table: "agent_outbox", scope: "outbox", select: ["id", "aggregateId", "topic", "publishedAt"] },
]
const FIXTURE_RLS_TABLES = new Set([...WORKER, ...NOMINATION].filter(grant => grant.scope).map(grant => grant.table))

export function shouldEnableParkedSettledFillRls(tableName: string, active: unknown): boolean {
  if (!FIXTURE_RLS_TABLES.has(tableName) || (active !== true && active !== false)) throw new Error(INVALID)
  return active === false
}

export function parkedSettledFillRoleGrants(userId: string) {
  if (!ID.test(userId) || userId.trim() !== userId) throw new Error(INVALID)
  return { worker: WORKER.map(grant => ({ ...grant, predicate: predicate(grant, userId) })),
    nomination: NOMINATION.map(grant => ({ ...grant, predicate: predicate(grant, userId) })) }
}

export function parkedSettledFillUpdatePolicy(grant: Readonly<{ predicate?: string; lockOnly?: boolean }>) {
  if (!grant.predicate) throw new Error(INVALID)
  return { using: grant.predicate, check: grant.lockOnly ? "false" : grant.predicate }
}

type EvidenceState = "not_checked" | "missing" | "missing_root" | "wrong_shape" | "other_status" | "queued" | "running"
  | "in_progress" | "filling" | "filled_for_user_review" | "waiting" | "waiting_for_user" | "waiting_for_dependency"
  | "waiting_for_approval" | "waiting_for_tool" | "leased" | "interrupted" | "completed" | "failed" | "cancelled"
  | "closed" | "retry_scheduled" | "terminal_projection" | "parked"
  | "ambiguous" | "different_child" | "wrong_attempt" | "wrong_type" | "incomplete" | "unavailable"
export type ParkedSettledFillTimeoutEvidence = Readonly<{ turn: EvidenceState; root: EvidenceState; filler: EvidenceState }>
const EVIDENCE_STATES: readonly EvidenceState[] = ["not_checked", "missing", "missing_root", "wrong_shape", "other_status", "queued",
  "running", "in_progress", "filling", "filled_for_user_review", "waiting", "waiting_for_user", "waiting_for_dependency",
  "waiting_for_approval", "waiting_for_tool", "leased", "interrupted", "completed", "failed", "cancelled", "closed",
  "retry_scheduled", "terminal_projection", "parked", "ambiguous", "different_child", "wrong_attempt", "wrong_type", "incomplete", "unavailable"]

export function sanitizeParkedSettledFillTimeoutEvidence(value: unknown): ParkedSettledFillTimeoutEvidence {
  const row = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const safe = (key: string): EvidenceState => typeof row[key] === "string" && EVIDENCE_STATES.includes(row[key] as EvidenceState)
    ? row[key] as EvidenceState : "unavailable"
  return { turn: safe("turn"), root: safe("root"), filler: safe("filler") }
}

function predicate(grant: Grant, userId: string): string | undefined {
  const owner = `NULLIF(current_setting('app.user_id', true), '') = '${userId}'`
  if (!grant.scope) return undefined
  if (grant.scope === "owner") return `"${grant.table}"."${grant.table === "User" ? "id" : "userId"}" = '${userId}' AND ${owner}`
  if (grant.scope === "session") return `EXISTS (SELECT 1 FROM public."agent_sessions" AS s WHERE s."id" = "${grant.table}"."sessionId" AND s."userId" = '${userId}') AND ${owner}`
  if (grant.scope === "outbox") return `EXISTS (SELECT 1 FROM public."agent_sessions" AS s WHERE s."id" = "agent_outbox"."aggregateId" AND s."userId" = '${userId}') AND ${owner}`
  return `EXISTS (SELECT 1 FROM public."application_tasks" AS t WHERE t."id" = "application_task_events"."taskId" AND t."userId" = '${userId}') AND ${owner}`
}

const quote = (value: string) => `"${value.replaceAll('"', '""')}"`
const table = (name: string) => `public.${quote(name)}`
const columnList = (values: readonly string[]) => ` (${values.map(quote).join(", ")})`
type Policy = { table: string; name: string }
async function addPolicies(tx: Tx, grant: Grant & { predicate?: string }, role: string, policies: Policy[]) {
  if (!grant.predicate) return
  const rel = table(grant.table), name = () => `${role}_p${policies.length}`
  const add = async (mode: string, command: string, using: string, check?: string) => {
    const policy = name()
    const clauses = command === "INSERT" ? ` WITH CHECK (${check})`
      : check ? ` USING (${using}) WITH CHECK (${check})` : ` USING (${using})`
    await tx.$executeRawUnsafe(`CREATE POLICY ${quote(policy)} ON ${rel} AS ${mode} FOR ${command} TO ${quote(role)}${clauses}`)
    policies.push({ table: rel, name: policy })
  }
  await add("PERMISSIVE", "SELECT", grant.predicate)
  await add("RESTRICTIVE", "SELECT", grant.predicate)
  if (grant.insert) {
    await add("PERMISSIVE", "INSERT", "true", grant.predicate)
    await add("RESTRICTIVE", "INSERT", "true", grant.predicate)
  }
  if (grant.update) {
    const policy = parkedSettledFillUpdatePolicy(grant)
    await add("PERMISSIVE", "UPDATE", policy.using, grant.predicate)
    await add("RESTRICTIVE", "UPDATE", policy.using, policy.check)
  }
}

async function grantRole(tx: Tx, grant: Grant, role: string) {
  await tx.$executeRawUnsafe(`GRANT SELECT${columnList(grant.select)} ON ${table(grant.table)} TO ${quote(role)}`)
  if (grant.insert) await tx.$executeRawUnsafe(`GRANT INSERT${columnList(grant.insert)} ON ${table(grant.table)} TO ${quote(role)}`)
  if (grant.update) await tx.$executeRawUnsafe(`GRANT UPDATE${columnList(grant.update)} ON ${table(grant.table)} TO ${quote(role)}`)
}

async function assertDatabase(tx: Tx) {
    const rows = await tx.$queryRawUnsafe<{ valid: boolean }[]>(
    "SELECT (current_database() = $1 AND current_user = 'postgres' AND session_user = 'postgres' AND inet_server_port() = 5432) AS valid", DATABASE)
  if (rows.length !== 1 || rows[0]?.valid !== true) throw new Error(INVALID)
}

export async function provisionParkedSettledFillRoles(admin: PrismaClient, databaseUrl: string | null, scope: Scope) {
  assertWorkbenchRestartRoleTarget(databaseUrl, process.env)
  if (!databaseUrl) throw new Error(INVALID)
  const grants = parkedSettledFillRoleGrants(scope.userId)
  const suffix = randomBytes(9).toString("hex")
  const workerRole = `parked_fill_worker_${suffix}`, nominationRole = `parked_fill_nom_${suffix}`
  const roles = [{ name: workerRole, grants: grants.worker, password: randomBytes(24).toString("hex") },
    { name: nominationRole, grants: grants.nomination, password: randomBytes(24).toString("hex") }]
  const policies: Policy[] = [], enabled: string[] = []
  try {
    await admin.$transaction(async tx => {
      await assertDatabase(tx)
      for (const role of roles) await tx.$executeRawUnsafe(`CREATE ROLE ${quote(role.name)} LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${role.password}'`)
      for (const role of roles) {
        const name = quote(role.name)
        await tx.$executeRawUnsafe(`GRANT CONNECT ON DATABASE ${quote(DATABASE)} TO ${name}`)
        await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${name}`)
        await tx.$executeRawUnsafe(`ALTER ROLE ${name} IN DATABASE ${quote(DATABASE)} SET app.user_id TO '${scope.userId}'`)
        for (const grant of role.grants) {
          if (grant.scope) {
            const rel = table(grant.table)
            const state = await tx.$queryRawUnsafe<{ active: boolean }[]>(`SELECT relrowsecurity AS active FROM pg_catalog.pg_class WHERE oid = $1::regclass`, rel)
            if (state.length !== 1) throw new Error(INVALID)
            if (shouldEnableParkedSettledFillRls(grant.table, state[0]?.active)) {
              await tx.$executeRawUnsafe(`ALTER TABLE ${rel} ENABLE ROW LEVEL SECURITY`)
              enabled.push(rel)
            }
            await addPolicies(tx, grant as Grant & { predicate?: string }, role.name, policies)
          }
          await grantRole(tx, grant, role.name)
        }
      }
    }, { timeout: 20_000 })
  } catch { throw new Error(INVALID) }
  const roleUrl = (role: string) => { const value = new URL(databaseUrl); value.username = role; value.password = roles.find(entry => entry.name === role)!.password; return value.toString() }
  return { workerRole, workerPgUrl: roleUrl(workerRole), nominationRole, nominationPgUrl: roleUrl(nominationRole),
    async assertWorkerTransaction(tx: Tx, input: WorkerLockScope) {
      await assertRoleTransaction(tx, workerRole, scope.userId, grants.worker)
      return assertWorkerLocks(tx, scope.userId, input)
    },
    assertNominationTransaction(tx: Tx, input: Readonly<{ sessionId: string; outboxId: string; outsideOwner: string }>) {
      return assertNominationTransaction(tx, nominationRole, scope.userId, grants.nomination, input)
    },
    async close() {
      await admin.$transaction(async tx => {
        for (const policy of policies) await tx.$executeRawUnsafe(`DROP POLICY ${quote(policy.name)} ON ${policy.table}`)
        for (const rel of enabled) await tx.$executeRawUnsafe(`ALTER TABLE ${rel} DISABLE ROW LEVEL SECURITY`)
        for (const role of roles) { await tx.$executeRawUnsafe(`DROP OWNED BY ${quote(role.name)}`); await tx.$executeRawUnsafe(`DROP ROLE ${quote(role.name)}`) }
      }, { timeout: 20_000 }).catch(() => { throw new Error("parked_settled_fill_test_roles_cleanup_failed") })
    } }
}

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`

async function assertRoleTransaction(tx: Tx, role: string, userId: string, grants: readonly Grant[]) {
  const checks = grants.flatMap(grant => [
    ...grant.select.map(column => `has_column_privilege(${literal(table(grant.table))}::regclass, ${literal(column)}, 'SELECT')`),
    ...(grant.insert ?? []).map(column => `has_column_privilege(${literal(table(grant.table))}::regclass, ${literal(column)}, 'INSERT')`),
    ...(grant.update ?? []).map(column => `has_column_privilege(${literal(table(grant.table))}::regclass, ${literal(column)}, 'UPDATE')`),
  ])
  const rls = grants.filter(grant => grant.scope).map(grant => `row_security_active(${literal(table(grant.table))}::regclass)`)
  const rows = await tx.$queryRawUnsafe<{ valid: boolean }[]>(`SELECT
    (current_user::text=$1 AND session_user::text=$1 AND current_setting('app.user_id', true)=$2
      AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND ${[...checks, ...rls].join(" AND ")}) AS valid
    FROM pg_catalog.pg_roles WHERE rolname=current_user`, role, userId)
  if (rows.length !== 1 || rows[0]?.valid !== true) throw new Error("parked_settled_fill_worker_role_unconfirmed")
}

async function assertWorkerLocks(tx: Tx, userId: string, input: WorkerLockScope) {
  if (![input.sessionId, input.fillTurnId, input.rootTaskId, input.applicationTaskId, input.approvalId].every(value => RECORD_ID.test(value))
    || input.outsideOwner === userId || (input.outsideOwner !== "" && !ID.test(input.outsideOwner))) throw new Error("parked_settled_fill_worker_scope_invalid")
  const waitId = `agent-wait:approval:${input.approvalId}`
  const probes = [
    { sql: `SELECT "id" FROM public."agent_sessions" WHERE "id"=$1 AND "userId"=$2 FOR UPDATE`, values: [input.sessionId, userId], id: input.sessionId },
    { sql: `SELECT "id" FROM public."agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE`, values: [input.fillTurnId, input.sessionId, userId], id: input.fillTurnId },
    { sql: `SELECT "id" FROM public."sub_agent_tasks" WHERE "id"=$1 AND "rootTaskId"=$1 AND "sessionId"=$2 AND "turnId"=$3 FOR UPDATE`, values: [input.rootTaskId, input.sessionId, input.fillTurnId], id: input.rootTaskId },
    { sql: `SELECT "id" FROM public."application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "fillTurnId"=$4 FOR UPDATE`, values: [input.applicationTaskId, userId, input.sessionId, input.fillTurnId], id: input.applicationTaskId },
    { sql: `SELECT "id" FROM public."agent_approvals" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "turnId"=$4 FOR UPDATE`, values: [input.approvalId, userId, input.sessionId, input.fillTurnId], id: input.approvalId },
    { sql: `SELECT "id" FROM public."agent_items" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "type"='approval_request' AND "taskId" IS NULL FOR UPDATE`, values: [waitId, input.sessionId, input.fillTurnId], id: waitId },
    { sql: `SELECT "id" FROM public."agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 ORDER BY "sequence" LIMIT 1 FOR UPDATE`, values: [input.sessionId, input.fillTurnId] },
    { sql: `SELECT "id" FROM public."application_task_events" WHERE "taskId"=$1 ORDER BY "createdAt","id" LIMIT 1 FOR UPDATE`, values: [input.applicationTaskId] },
  ]
  for (const probe of probes) {
    const rows = await tx.$queryRawUnsafe<{ id: string }[]>(probe.sql, ...probe.values)
    if (rows.length !== 1 || (probe.id !== undefined && rows[0]?.id !== probe.id)) throw new Error("parked_settled_fill_worker_owned_lock_unconfirmed")
  }
  await tx.$queryRawUnsafe("SELECT set_config('app.user_id', $1, true)", input.outsideOwner)
  try {
    for (const probe of probes) {
      const rows = await tx.$queryRawUnsafe<{ id: string }[]>(probe.sql, ...probe.values)
      if (rows.length !== 0) throw new Error("parked_settled_fill_worker_other_owner_visible")
    }
  } finally { await tx.$queryRawUnsafe("SELECT set_config('app.user_id', $1, true)", userId) }
}

async function assertNominationTransaction(tx: Tx, role: string, userId: string, grants: readonly Grant[], input: Readonly<{
  sessionId: string; outboxId: string; outsideOwner: string
}>) {
  if (!RECORD_ID.test(input.sessionId) || !RECORD_ID.test(input.outboxId) || input.outsideOwner === userId
    || (input.outsideOwner !== "" && !ID.test(input.outsideOwner))) throw new Error("parked_settled_fill_nomination_scope_invalid")
  const checks = grants.flatMap(grant => grant.select.map(column =>
    `has_column_privilege(${literal(table(grant.table))}::regclass, ${literal(column)}, 'SELECT')`))
  const rows = await tx.$queryRawUnsafe<{ valid: boolean }[]>(`SELECT
    (current_user::text=$1 AND session_user::text=$1 AND current_setting('app.user_id', true)=$2
      AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND ${[...checks,
      `NOT has_column_privilege('public."agent_outbox"'::regclass, 'payload', 'SELECT')`,
      `NOT has_column_privilege('public."agent_outbox"'::regclass, 'idempotencyKey', 'SELECT')`,
      `NOT has_any_column_privilege('public."agent_outbox"'::regclass, 'INSERT, UPDATE')`,
      `NOT has_table_privilege('public."agent_outbox"'::regclass, 'DELETE')`,
      `row_security_active('public."agent_sessions"'::regclass)`, `row_security_active('public."agent_outbox"'::regclass)`].join(" AND ")}) AS valid
    FROM pg_catalog.pg_roles WHERE rolname=current_user`, role, userId)
  if (rows.length !== 1 || rows[0]?.valid !== true) throw new Error("parked_settled_fill_nomination_role_unconfirmed")
  const visible = await tx.$queryRawUnsafe<{ sessionVisible: boolean; outboxVisible: boolean }[]>(`SELECT
    EXISTS (SELECT 1 FROM public."agent_sessions" WHERE "id"=$1 AND "userId"=$2) AS "sessionVisible",
    EXISTS (SELECT 1 FROM public."agent_outbox" WHERE "id"=$3 AND "aggregateId"=$1) AS "outboxVisible"`, input.sessionId, userId, input.outboxId)
  if (visible.length !== 1 || visible[0]?.sessionVisible !== true || visible[0]?.outboxVisible !== true)
    throw new Error("parked_settled_fill_nomination_owner_read_unconfirmed")
  await tx.$queryRawUnsafe("SELECT set_config('app.user_id', $1, true)", input.outsideOwner)
  const hidden = await tx.$queryRawUnsafe<{ sessionVisible: boolean; outboxVisible: boolean }[]>(`SELECT
    EXISTS (SELECT 1 FROM public."agent_sessions" WHERE "id"=$1) AS "sessionVisible",
    EXISTS (SELECT 1 FROM public."agent_outbox" WHERE "id"=$2) AS "outboxVisible"`, input.sessionId, input.outboxId)
  await tx.$queryRawUnsafe("SELECT set_config('app.user_id', $1, true)", userId)
  if (hidden.length !== 1 || hidden[0]?.sessionVisible !== false || hidden[0]?.outboxVisible !== false)
    throw new Error("parked_settled_fill_nomination_other_owner_visible")
}

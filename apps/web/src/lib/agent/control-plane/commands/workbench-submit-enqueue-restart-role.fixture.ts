import { randomBytes } from "node:crypto"
import type { Prisma, PrismaClient } from "@prisma/client"
import { artifactReadColumns } from "../../approval/workbench-submit-enqueue-role.fixture"
import { WORKBENCH_SUBMIT_ENQUEUE_HANDOFF_TOPIC } from "../../approval/workbench-submit-enqueue-handoff"

type Scope = { userId: string; sessionId: string; jobId: string; applicationTaskId: string; approvalId: string }
type Tx = Prisma.TransactionClient
type Grant = {
  table: string; select: readonly string[] | true; predicate?: string; insert?: readonly string[]; update?: readonly string[]
  lockOnly?: boolean; updatePredicate?: string
}

const LOOPBACK = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const DB_NAME = "applymate_agent_brain_ci"
const SAFE_ID = /^[a-zA-Z0-9_:-]{1,256}$/
const INVALID = "workbench_submit_recovery_role_scope_unavailable"
const ident = (value: string) => '"' + value.replaceAll('"', '""') + '"'
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const relation = (table: string) => "public." + ident(table)
const eq = (column: string, value: string) => ident(column) + " = " + literal(value)
const columns = (values: readonly string[]) => " (" + values.map(ident).join(", ") + ")"

export function workbenchRestartRoleGrants(scope: Scope) {
  const { userId, sessionId, jobId, applicationTaskId, approvalId } = scope
  if (![userId, sessionId, jobId, applicationTaskId, approvalId].every(value => typeof value === "string" && SAFE_ID.test(value))
    || !/^[a-zA-Z0-9_-]{1,128}$/.test(userId)) throw new Error(INVALID)
  const tenant = "NULLIF(current_setting('app.user_id', true), '') = " + literal(userId)
  const owner = eq("userId", userId)
  const session = eq("sessionId", sessionId)
  const fromSession = 'EXISTS (SELECT 1 FROM public."agent_sessions" AS s WHERE s."id" = "aggregateId" AND s.' + owner + ')'
  const handoffTopic = eq("topic", WORKBENCH_SUBMIT_ENQUEUE_HANDOFF_TOPIC)
  const sessionGrant = { table: "agent_sessions", predicate: owner + " AND " + eq("id", sessionId) }
  const ownerTable = (table: string, select: readonly string[], ownerColumn = "userId"): Grant =>
    ({ table, select, predicate: eq(ownerColumn, userId) })
  const artifacts: Grant[] = Object.entries(artifactReadColumns).map(([table, select]) => ({
    table, select, predicate: owner + " AND " + eq("jobId", jobId),
  }))
  const web: Grant[] = [
    { ...sessionGrant, select: ["id", "userId", "status"], update: ["id"], lockOnly: true },
    { table: "agent_turns", select: ["id", "sessionId", "userId", "status", "source", "input", "rootTaskId", "executionMode", "revision"],
      predicate: owner + " AND " + session, update: ["id"], lockOnly: true },
    { table: "application_tasks", select: ["id", "userId", "sessionId", "jobId", "fillTurnId", "fillTurnUserId",
      "fillTurnSessionId", "status", "checkpoint", "workerTaskId", "resumeId", "coverLetterId", "confirmedAnswers", "question"],
      predicate: owner + " AND " + session + " AND " + eq("id", applicationTaskId),
      update: ["status", "checkpoint", "question", "workerTaskId", "startedAt", "updatedAt"] },
    { table: "Job", select: ["id", "userId", "status", "workflowState", "appliedAt", "url", "company", "description", "source", "role",
      "location", "salary", "keywords", "score", "createdAt", "updatedAt"],
      predicate: owner + " AND " + eq("id", jobId), update: ["workflowState", "analysisNote", "updatedAt"] },
    { table: "agent_approvals", select: true, predicate: owner + " AND " + session + " AND " + eq("id", approvalId),
      update: ["id"], lockOnly: true },
    { table: "agent_items", select: ["id", "sessionId", "turnId", "taskId", "stepId", "type", "phase", "status", "revision", "completedAt", "content"], predicate: session },
    { table: "agent_events", select: true, predicate: session },
    { table: "sub_agent_tasks", select: ["id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "role", "taskType", "status", "depth",
      "leaseOwner", "leaseExpiresAt", "interruptRequestedAt", "completedAt", "attemptCount"], predicate: session },
    // Prisma materializes the timestamp and outbox counter defaults in these inserts.
    { table: "application_task_events", select: true, predicate: eq("taskId", applicationTaskId),
      insert: ["id", "taskId", "type", "actor", "body", "data", "createdAt"] },
    { table: "agent_outbox", select: true, predicate: fromSession + " AND (" + handoffTopic + " OR " + eq("topic", "application.submit.dispatch") + ")",
      insert: ["id", "aggregateId", "idempotencyKey", "topic", "payload", "attemptCount", "createdAt"], update: ["publishedAt"], updatePredicate: handoffTopic },
    { table: "Activity", select: true, predicate: owner + " AND " + eq("jobId", jobId),
      insert: ["id", "userId", "jobId", "type", "text", "color", "createdAt"] },
    ownerTable("Resume", ["id", "userId", "targetJobId", "kind", "isDefault", "name", "origin", "content", "createdAt", "updatedAt"]),
    ownerTable("CoverLetter", ["id", "userId", "jobId", "resumeId"]),
    ownerTable("persona_facts", ["userId", "id", "key", "category", "value", "source", "source_ref", "confidence", "allowedUses", "status", "expires_at", "updated_at"]),
    ownerTable("User", ["id", "accountStatus", "plan"], "id"),
    ownerTable("user_plan_subscriptions", ["id", "user_id", "status", "trial_ends_at", "current_period_end"], "user_id"),
    // Prisma includes the model id in the entitlement query's SQL projection.
    ownerTable("user_feature_overrides", ["id", "userId", "featureKey", "enabled", "limit", "expiresAt"]),
    ownerTable("ai_budgets", ["user_id", "month", "used", "limit"], "user_id"),
    { table: "plan_catalogue", select: true },
    // The Prisma runtime flag lookup also projects the model id.
    { table: "PlatformFeatureFlag", select: ["id", "key", "environment", "enabled", "rolloutPercent", "targetPlans", "targetUserIds", "status", "rollbackAt"] },
    ...artifacts,
  ]
  const publisher: Grant[] = [
    { ...sessionGrant, select: ["id", "userId"] },
    { table: "agent_outbox", select: ["id", "aggregateId", "topic", "publishedAt"], predicate: fromSession + " AND " + handoffTopic },
  ]
  const applyTenant = (grant: Grant) => ({ ...grant,
    predicate: grant.predicate ? tenant + " AND (" + grant.predicate + ")" : undefined })
  return { web: web.map(applyTenant), publisher: publisher.map(applyTenant) }
}

export function assertWorkbenchRestartRoleTarget(databaseUrl: string | null, env: Readonly<Record<string, string | undefined>>, platform = process.platform) {
  if (platform !== "linux" || databaseUrl !== LOOPBACK || env.DATABASE_URL !== databaseUrl || env.AGENT_RUNTIME_PG_TEST_URL !== databaseUrl
    || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
    || env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true" || env.CI !== "true") throw new Error(INVALID)
}

async function setupPolicy(tx: Tx, grant: Grant, role: string, policies: Array<{ table: string; name: string }>) {
  if (!grant.predicate) return
  const table = relation(grant.table)
  const add = async (suffix: string, clause: string) => {
    const name = role + suffix
    await tx.$executeRawUnsafe("CREATE POLICY " + ident(name) + " ON " + table + " " + clause)
    policies.push({ table, name })
  }
  for (const [mode, suffix] of [["PERMISSIVE", "_scope"], ["RESTRICTIVE", "_restrict"]] as const) {
    await add(suffix, "AS " + mode + " FOR SELECT TO " + ident(role) + " USING (" + grant.predicate + ")")
  }
  if (grant.insert) await add("_insert", "FOR INSERT TO " + ident(role) + " WITH CHECK (" + grant.predicate + ")")
  if (grant.update) {
    const predicate = grant.updatePredicate ? "(" + grant.predicate + ") AND " + grant.updatePredicate : grant.predicate
    await add("_update", "FOR UPDATE TO " + ident(role) + " USING (" + predicate + ") WITH CHECK (" + (grant.lockOnly ? "false" : predicate) + ")")
  }
}

async function grantPrivileges(tx: Tx, grant: Grant, role: string) {
  const privileges = ["SELECT" + (grant.select === true ? "" : columns(grant.select))]
  if (grant.update) privileges.push("UPDATE" + columns(grant.update))
  if (grant.insert) privileges.push("INSERT" + columns(grant.insert))
  await tx.$executeRawUnsafe("GRANT " + privileges.join(", ") + " ON " + relation(grant.table) + " TO " + ident(role))
}

async function assertWebTransaction(tx: Tx, role: string, owner: string, grants: Grant[]) {
  const checks = grants.flatMap(grant => {
    const table = literal(relation(grant.table)) + "::regclass"
    const privileges = [["SELECT", grant.select], ["UPDATE", grant.update], ["INSERT", grant.insert]] as const
    return privileges.flatMap(([permission, cols]) => cols === true
      ? ["has_table_privilege(" + table + ", 'SELECT')"]
      : (cols ?? []).map(col => "has_column_privilege(" + [table, literal(col), literal(permission)].join(", ") + ")"))
  })
  const rowSecurity = grants.filter(grant => grant.predicate).map(grant =>
    "pg_catalog.row_security_active(" + literal(relation(grant.table)) + "::regclass)")
  const withoutUnusedArtifact = Object.keys(artifactReadColumns).flatMap(table => {
    const name = literal(relation(table)) + "::regclass"
    return ["NOT has_column_privilege(" + name + ", 'createdAt', 'SELECT')",
      "NOT has_any_column_privilege(" + name + ", 'INSERT, UPDATE')"]
  })
  withoutUnusedArtifact.push("NOT has_column_privilege('public.agent_artifact'::regclass, 'updatedAt', 'SELECT')")
  const rows = await tx.$queryRawUnsafe<{ valid: boolean }[]>(
    "SELECT (CURRENT_USER::text = $1 AND SESSION_USER::text = $1 AND current_setting('app.user_id', true) = $2"
    + " AND NOT rolsuper AND NOT rolbypassrls AND rolcanlogin AND " + [...checks, ...rowSecurity, ...withoutUnusedArtifact].join(" AND ")
    + ") AS valid FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER", role, owner)
  if (rows.length !== 1 || rows[0]?.valid !== true) throw new Error("workbench_submit_recovery_web_role_unconfirmed")
}

export async function provisionWorkbenchRestartRoles(admin: PrismaClient, databaseUrl: string | null, scope: Scope) {
  assertWorkbenchRestartRoleTarget(databaseUrl, process.env)
  const grants = workbenchRestartRoleGrants(scope)
  const suffix = randomBytes(9).toString("hex")
  const webRole = "wb_recovery_web_" + suffix, publisherRole = "wb_recovery_pub_" + suffix
  const passwords = [randomBytes(24).toString("hex"), randomBytes(24).toString("hex")]
  const roles = [
    { name: webRole, grants: grants.web, password: passwords[0]! },
    { name: publisherRole, grants: grants.publisher, password: passwords[1]! },
  ]
  const enabled: string[] = [], policies: Array<{ table: string; name: string }> = []

  try {
    await admin.$transaction(async tx => {
      // The protected runner publishes a container port through the guarded loopback client URL.
      const current = await tx.$queryRawUnsafe<{ valid: boolean }[]>(
        "SELECT (current_database() = $1 AND current_user = 'postgres' AND session_user = 'postgres'"
        + " AND inet_server_port() = 5432) AS valid", DB_NAME)
      if (current.length !== 1 || current[0]?.valid !== true) throw new Error(INVALID)
      for (const role of roles) {
        const name = ident(role.name)
        await tx.$executeRawUnsafe("CREATE ROLE " + name
          + " LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD " + literal(role.password))
        await tx.$executeRawUnsafe("GRANT CONNECT ON DATABASE " + ident(DB_NAME) + " TO " + name)
        await tx.$executeRawUnsafe("GRANT USAGE ON SCHEMA public TO " + name)
        // The raw budget preflight also uses this isolated login and is scoped to the same owner.
        if (role.name === webRole) await tx.$executeRawUnsafe("ALTER ROLE " + name + " IN DATABASE " + ident(DB_NAME)
          + " SET app.user_id TO " + literal(scope.userId))
        for (const grant of role.grants) {
          if (grant.predicate) {
            const table = relation(grant.table)
            const rows = await tx.$queryRawUnsafe<{ active: boolean }[]>(
              "SELECT relrowsecurity AS active FROM pg_catalog.pg_class WHERE oid = $1::regclass", table)
            if (rows.length !== 1) throw new Error(INVALID)
            if (rows[0]?.active === false) {
              await tx.$executeRawUnsafe("ALTER TABLE " + table + " ENABLE ROW LEVEL SECURITY")
              enabled.push(table)
            }
            await setupPolicy(tx, grant, role.name, policies)
          }
          await grantPrivileges(tx, grant, role.name)
        }
      }
    }, { timeout: 20_000 })
  } catch {
    throw new Error("workbench_submit_recovery_test_roles_unavailable")
  }

  function url(username: string, password: string): string {
    const target = new URL(LOOPBACK)
    target.username = username
    target.password = password
    return target.toString()
  }
  return {
    webRole, webPgUrl: url(webRole, passwords[0]!), publisherPgUrl: url(publisherRole, passwords[1]!),
    assertWebTransaction(tx: Tx) { return assertWebTransaction(tx, webRole, scope.userId, grants.web) },
    async close() {
      try {
        await admin.$transaction(async tx => {
          for (const policy of policies) await tx.$executeRawUnsafe("DROP POLICY " + ident(policy.name) + " ON " + policy.table)
          for (const table of enabled) await tx.$executeRawUnsafe("ALTER TABLE " + table + " DISABLE ROW LEVEL SECURITY")
          for (const { name } of roles) {
            // These newly created fixture roles own no objects. Remove only their test privileges.
            await tx.$executeRawUnsafe("DROP OWNED BY " + ident(name))
            await tx.$executeRawUnsafe("DROP ROLE " + ident(name))
          }
        }, { timeout: 20_000 })
      } catch {
        throw new Error("workbench_submit_recovery_test_roles_cleanup_failed")
      }
    },
  }
}
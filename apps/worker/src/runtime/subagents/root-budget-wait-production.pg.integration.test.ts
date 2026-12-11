import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { AGENT_STREAM_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"

import { Pool, type PoolClient } from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { resolveRootBudgetWait } from "./root-budget-wait-resolver.js"
import { reconcileRootBudgetWaits } from "./root-budget-wait-resolver-scheduler.js"
import type { RootBudgetWaitPool } from "./root-budget-wait-db.js"
import { appendTaskGraphReceiptWithIdentity, writeTaskGraphSnapshot } from "./task-graph-pg-events.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_ITEM_TYPE, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphFingerprint,
  taskGraphItemId, taskGraphProposalKey } from "./task-graph-snapshot.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { ROOT_BUDGET_WAIT_PROTOCOL_V1 } from "./root-budget-wait-protocol.js"
import { postgresRootBudgetWaitDiscovery } from "./root-budget-wait-discovery-capability.js"
import { CAPABILITY_SQL } from "./root-budget-wait-discovery-capability-sql.js"
import type { RootBudgetWaitDiscovery } from "./root-budget-wait-discovery-capability.js"
import type { RootBudgetWaitDiscoveredCandidate } from "./root-budget-wait-discovery-candidate.js"

const DATABASE = "applymate_agent_brain_ci"
const SCANNER_ROLE = "applymate_root_wait_discovery_login"
const DEFINER_ROLE = "applymate_root_wait_discovery_owner"
function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL, required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Root Wait discovery needs its named disposable PostgreSQL service")
    return null
  }
  const url = new URL(value)
  if (value !== process.env.DATABASE_URL || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE}` || url.search || url.hash) {
    throw new Error("Root Wait discovery accepts only the exact loopback disposable database")
  }
  return value
}
type Seed = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; targetTaskId: string; stepId: string; waitId: string; discoverySequence: string }>
const url = disposableUrl(), describePg = url ? describe : describe.skip
let pool: Pool | undefined, scannerPool: Pool | undefined, secondScannerPool: Pool | undefined, candidatePool: Pool | undefined
let discovery: RootBudgetWaitDiscovery
let scannerPassword: string | undefined
const seedScopes: Array<Pick<Seed, "userId" | "sessionId">> = []
const quoteIdent = (value: string) => `"${value.replaceAll('"', '""')}"`

async function seed(owner: "one" | "two" | "z", status: "waiting" | "ready" = "waiting", waitIdOverride?: string): Promise<Seed> {
  const suffix = randomUUID(), prefix = `root-budget-discovery-${owner}-${suffix}`
  const now = new Date(), deadlineAt = new Date(now.getTime() + 5 * 60_000)
  const value = { userId: `discovery-user-${suffix}`, sessionId: `${prefix}-session`, turnId: `${prefix}-turn`,
    rootTaskId: `${prefix}-root`, targetTaskId: `${prefix}-target`, stepId: `${prefix}-wait-step` }
  await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, clock_timestamp())`,
    [value.userId, `${value.userId}@example.invalid`])
  seedScopes.push({ userId: value.userId, sessionId: value.sessionId })
  await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'restricted root wait discovery witness', 'running', 'test', clock_timestamp())`, [value.sessionId, value.userId])
  const workerOwner = `${prefix}-worker`
  await pool!.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot",
    "toolPolicySnapshot", "budgetSnapshot", "leaseOwnerId", "leaseVersion", "leaseStartedAt", "leaseExpiresAt", "updatedAt")
    VALUES ($1, $2, $3, 'in_progress', 'system', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, $4, 1,
      clock_timestamp(), clock_timestamp() + INTERVAL '1 hour', clock_timestamp())`, [value.turnId, value.sessionId, value.userId, workerOwner])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth",
    "role", "taskType", "status", "goal", "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema",
    "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt",
    "leaseSegmentStartedAt", "startedAt", "updatedAt")
    VALUES ($1, $2, $3, NULL, NULL, '/' || $1, 0, 'orchestrator', 'root', 'running', 'restricted root wait discovery witness',
      '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      1, 2, $4, clock_timestamp() + INTERVAL '1 hour', clock_timestamp(), clock_timestamp(), clock_timestamp())`,
  [value.rootTaskId, value.sessionId, value.turnId, workerOwner])
  await pool!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = "id" WHERE "id" = $1`, [value.rootTaskId])
  await pool!.query(`UPDATE "agent_turns" SET "rootTaskId" = $2 WHERE "id" = $1 AND "sessionId" = $3`,
    [value.turnId, value.rootTaskId, value.sessionId])
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth",
    "role", "taskType", "status", "goal", "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema",
    "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt",
    "startedAt", "completedAt", "result", "updatedAt")
    VALUES ($1, $2, $3, $4, $4, $5, 1, 'scout', 'job_discovery',
      CASE WHEN $6 = 'ready' THEN 'completed' ELSE 'queued' END, 'restricted root wait discovery target',
      '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      CASE WHEN $6 = 'ready' THEN 1 ELSE 0 END, 2, NULL, NULL, CASE WHEN $6 = 'ready' THEN $7::timestamp(3) ELSE NULL END,
      CASE WHEN $6 = 'ready' THEN $7::timestamp(3) ELSE NULL END, $8::jsonb, $7::timestamp(3))`,
  [value.targetTaskId, value.sessionId, value.turnId, value.rootTaskId, `/${value.rootTaskId}/${value.targetTaskId}`, status, now,
    status === "ready" ? JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates: [], evidence: [],
      summary: "Fixture child completed." }) : null])
  const anchorStep = `${prefix}-anchor-step`
  await pool!.query(`INSERT INTO "agent_steps" ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status",
    "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot") VALUES ($1, $2, $3, $4, 0, 1, 'completed', 0, '[]'::jsonb, '{}'::jsonb),
    ($5, $2, $3, $4, 1, 1, 'waiting_for_dependency', 0, '[]'::jsonb, '{}'::jsonb)`,
  [anchorStep, value.sessionId, value.turnId, value.rootTaskId, value.stepId])
  const graphScope = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
    rootTaskId: value.rootTaskId, parentTaskId: value.rootTaskId, stepId: anchorStep }
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{ key: "target", templateId: "scout",
    goal: "Discover jobs for the Root Wait fixture", successCriteria: ["Persist relevant results"], dependsOn: [], depth: 1, taskId: value.targetTaskId }] })
  const graphItemId = taskGraphItemId(value.rootTaskId)
  const proposal = { expectedRevision: 0, nodes: [{ key: "target", templateId: "scout", goal: "Discover jobs for the Root Wait fixture",
    successCriteria: ["Persist relevant results"], dependsOn: [] }] }
  const itemReceipt = { schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: graphItemId, sessionId: value.sessionId, turnId: value.turnId,
    stepId: anchorStep, taskId: value.rootTaskId, type: TASK_GRAPH_ITEM_TYPE, status: "streaming", phase: null, revision: 1,
    content: snapshot, startedAt: now.toISOString(), completedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString() }
  const receiptEvent = await (async () => {
    const client = await pool!.connect()
    try {
      await client.query("BEGIN")
      const item = await writeTaskGraphSnapshot(client, graphScope, snapshot, 0, now)
      if (item.itemId !== graphItemId || item.revision !== 1) throw new Error("Root Wait fixture TaskGraph item was not persisted")
      const event = await appendTaskGraphReceiptWithIdentity(client, { scope: graphScope, itemId: graphItemId, taskId: value.rootTaskId,
        type: "item.started", idempotencyKey: taskGraphProposalKey(value.rootTaskId, 0), causationId: anchorStep, outbox: true,
        payload: { kind: "proposal", fingerprint: taskGraphFingerprint(proposal), revision: 1,
          receipt: { status: "accepted", revision: 1, nodes: [{ key: "target", taskId: value.targetTaskId, status: "queued" }],
            readyTaskIds: [value.targetTaskId] }, item: itemReceipt } })
      await client.query("COMMIT")
      return event
    } catch (error: unknown) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  })()
  const waitStepStartKey = `turn:${value.turnId}:event:step-started:${value.stepId}`
  const waitStepStartPayload = JSON.stringify({ stepId: value.stepId, ordinal: 1, taskId: value.rootTaskId })
  await pool!.query(`WITH next_event AS (
      UPDATE "agent_sessions" SET "eventSequence" = "eventSequence" + 1
      WHERE "id" = $1 AND "userId" = $2 RETURNING "eventSequence"
    ), inserted_event AS (
      INSERT INTO "agent_events" ("id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId",
        "causationId", "idempotencyKey", "payload")
      SELECT $3, $1, $4, NULL, $5, next_event."eventSequence", 'step.started', 'orchestrator', $6, $7, $3, $8::jsonb
        FROM next_event
      RETURNING "id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId", "causationId",
        "idempotencyKey", "payload"
    )
    INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
    SELECT 'agent-outbox-' || event."id", 'agent.events', event."sessionId", 'agent-event:' || event."id",
      jsonb_build_object('eventId', event."id", 'sessionId', event."sessionId", 'turnId', event."turnId", 'itemId', event."itemId",
        'taskId', event."taskId", 'sequence', event."sequence"::text, 'type', event."type", 'actor', event."actor",
        'correlationId', event."correlationId", 'causationId', event."causationId", 'idempotencyKey', event."idempotencyKey",
        'payload', event."payload")
    FROM inserted_event AS event`,
  [value.sessionId, value.userId, waitStepStartKey, value.turnId, value.rootTaskId, value.stepId, receiptEvent.id, waitStepStartPayload])
  const waitId = waitIdOverride ?? `root-budget-wait:${createHash("sha256").update(`${value.rootTaskId}\0${value.stepId}\0${receiptEvent.id}`, "utf8").digest("hex")}`
  const waitResult = status === "ready" ? { protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId, status, errorCode: null,
    deadlineAt: deadlineAt.toISOString(), targetTaskIds: [value.targetTaskId], matchedTaskIds: [value.targetTaskId],
    tasks: [{ taskId: value.targetTaskId, status: "completed", role: "scout", subtreeComplete: true, pendingDescendantCount: 0,
      resultSummary: null, failureReason: null }] } : null
  await pool!.query(`INSERT INTO "agent_root_budget_waits" ("id", "userId", "sessionId", "turnId", "rootTaskId", "stepId",
    "idempotencyKey", "protocolVersion", "anchorKind", "anchorReceiptEventId", "anchorStepId", "anchorStepOrdinal", "anchorRevision",
    "targetTaskIds", "matchedTaskIds", "status", "errorCode", "deadlineAt", "result", "createdAt", "updatedAt", "resolvedAt")
    VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'task_graph', $8, $9, 0, 1, $10::jsonb, $11::jsonb, $12, NULL,
      $13::timestamp(3), $14::jsonb, $15::timestamp(3), $15::timestamp(3),
      CASE WHEN $12 = 'ready' THEN $15::timestamp(3) ELSE NULL END)`,
  [waitId, value.userId, value.sessionId, value.turnId, value.rootTaskId, value.stepId, waitId, receiptEvent.id, anchorStep,
    JSON.stringify([value.targetTaskId]), JSON.stringify(status === "ready" ? [value.targetTaskId] : []), status, deadlineAt,
    waitResult === null ? null : JSON.stringify(waitResult), now])
  const identity = await pool!.query<{ discoverySequence: string }>(`SELECT discovery_sequence::text AS "discoverySequence"
    FROM root_wait_discovery.wait_sequences WHERE wait_id = $1`, [waitId])
  if (identity.rows.length !== 1 || typeof identity.rows[0]?.discoverySequence !== "string") throw new Error("Wait sequence fixture missing")
  const fixture = { ...value, waitId, discoverySequence: identity.rows[0].discoverySequence }
  return fixture
}

async function resetCursor(): Promise<void> {
  await pool!.query("DELETE FROM root_wait_discovery.pending_candidates")
  await pool!.query("DELETE FROM root_wait_discovery.retry_queue")
  await pool!.query(`UPDATE root_wait_discovery.scan_state SET after_sequence = NULL, cycle_max_sequence = NULL,
    pending_sequence = NULL, pending_cycle_max_sequence = NULL, pending_page_id = NULL,
    pending_capacity_limited = FALSE,
    lease_token = NULL, lease_expires_at = NULL WHERE id`)
}

async function clearFixtureRows(): Promise<void> {
  for (const fixture of seedScopes) {
    await pool!.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [fixture.sessionId])
    await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [fixture.userId])
  }
  seedScopes.length = 0
  await resetCursor()
}

async function candidateConnection(work: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await candidatePool!.connect()
  try { await client.query("SET ROLE applymate_candidate"); await work(client) }
  finally { await client.query("RESET ROLE"); client.release() }
}

async function resolveAsCandidate(input: Parameters<typeof resolveRootBudgetWait>[0]): Promise<Awaited<ReturnType<typeof resolveRootBudgetWait>>> {
  const scopedPool = new Pool({ connectionString: url!, max: 1,
    options: `-c role=applymate_candidate -c app.user_id=${input.userId}` })
  try { return await resolveRootBudgetWait({ ...input, pool: scopedPool }) }
  finally { await scopedPool.end() }
}

const candidateResolverTables = ["agent_sessions", "agent_turns", "agent_steps", "agent_items", "agent_events", "agent_outbox", "sub_agent_tasks"] as const
const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../")

function exactSourceStatement(source: string, pattern: RegExp, label: string): string {
  const matches = [...source.matchAll(pattern)].map(match => match[0])
  if (matches.length !== 1) throw new Error(`Expected exactly one reviewed ${label}; found ${matches.length}`)
  return matches[0]!
}

function candidateResolverFixtureStatements(): string[] {
  const roleGrants = readFileSync(resolve(workspaceRoot, "apps/web/prisma/rls/role-grants.sql"), "utf8")
  const enableRls = readFileSync(resolve(workspaceRoot, "apps/web/prisma/rls/enable.sql"), "utf8")
  const waitMigration = readFileSync(resolve(workspaceRoot,
    "apps/web/prisma/migrations/20261207120000_agent_root_budget_waits/migration.sql"), "utf8")
  const broadAgentGrant = exactSourceStatement(roleGrants,
    /^GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE[\s\S]*?^TO applymate_candidate;$/gm, "candidate agent table grant")
  for (const table of candidateResolverTables) {
    if (!broadAgentGrant.includes(`"${table}"`)) throw new Error(`Reviewed candidate grant omits ${table}`)
  }
  const policies = [
    ["agent_sessions", "candidate_agent_session_isolation", ["\"userId\" = app_current_user_id()"]],
    ["agent_turns", "candidate_agent_turn_isolation", ["\"userId\" = app_current_user_id()", "EXISTS (SELECT 1 FROM \"agent_sessions\""]],
    ["agent_steps", "candidate_agent_step_isolation", ["EXISTS (SELECT 1 FROM \"agent_sessions\""]],
    ["agent_items", "candidate_agent_item_isolation", ["EXISTS (SELECT 1 FROM \"agent_sessions\"", "session.\"userId\" = app_current_user_id()"]],
    ["agent_events", "candidate_agent_event_isolation", ["EXISTS (SELECT 1 FROM \"agent_sessions\"", "session.\"userId\" = app_current_user_id()"]],
    ["agent_outbox", "candidate_agent_outbox_isolation", ["EXISTS (SELECT 1 FROM \"agent_sessions\"", "session.\"id\" = \"aggregateId\"",
      "session.\"userId\" = app_current_user_id()"]],
    ["sub_agent_tasks", "candidate_sub_agent_task_isolation", ["EXISTS (SELECT 1 FROM \"agent_sessions\""]],
  ] as const
  const privileges = /^GRANT ([A-Z, ]+) ON TABLE/m.exec(broadAgentGrant)?.[1]
  if (!privileges) throw new Error("Reviewed candidate table grant has no fixed privilege list")
  const statements = [
    exactSourceStatement(roleGrants, /^GRANT USAGE ON SCHEMA public TO applymate_candidate;$/gm, "candidate schema usage grant"),
    exactSourceStatement(roleGrants, /^GRANT EXECUTE ON FUNCTION app_current_user_id\(\) TO applymate_candidate;$/gm,
      "candidate owner-function grant"),
    `GRANT ${privileges} ON TABLE ${candidateResolverTables.map(table => `"${table}"`).join(", ")} TO applymate_candidate;`,
    exactSourceStatement(waitMigration,
      /^[ \t]*GRANT SELECT, INSERT ON TABLE "agent_root_budget_wait_bindings" TO applymate_candidate;$/gm,
      "candidate Wait binding select/insert grant"),
  ]
  for (const [table, policy, expectedFragments] of policies) {
    statements.push(exactSourceStatement(enableRls, new RegExp(
      `^ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;$`, "gm"), `${table} RLS enable statement`))
    const policyStatement = exactSourceStatement(enableRls, new RegExp(
      `^DROP POLICY IF EXISTS ${policy} ON "${table}";\\r?\\nCREATE POLICY ${policy} ON "${table}"[\\s\\S]*?;`, "gm"),
    `${table} owner-isolation policy`)
    if (expectedFragments.some(fragment => !policyStatement.includes(fragment)) || /\bOR\s+TRUE\b/i.test(policyStatement)) {
      throw new Error(`Reviewed ${table} candidate policy does not preserve owner scoping`)
    }
    statements.push(policyStatement)
  }
  statements.push(exactSourceStatement(waitMigration,
    /^ALTER TABLE "agent_root_budget_wait_bindings" ENABLE ROW LEVEL SECURITY;$/gm,
    "candidate Wait binding RLS enable statement"))
  statements.push(`DROP POLICY IF EXISTS "agent_root_budget_wait_bindings_user_isolation" ON "agent_root_budget_wait_bindings";`)
  const bindingPolicy = exactSourceStatement(waitMigration,
    /^CREATE POLICY "agent_root_budget_wait_bindings_user_isolation"[\s\S]*?;$/gm,
    "candidate Wait binding owner-isolation policy")
  if (!bindingPolicy.includes("\"userId\" = NULLIF(current_setting('app.user_id', true), '')")
    || /\bOR\s+TRUE\b/i.test(bindingPolicy)) {
    throw new Error("Reviewed Wait binding candidate policy does not preserve owner scoping")
  }
  statements.push(bindingPolicy)
  return statements
}

function waitAclRestoreStatements(): string[] {
  const baseMigration = readFileSync(resolve(workspaceRoot,
    "apps/web/prisma/migrations/20261207120000_agent_root_budget_waits/migration.sql"), "utf8")
  const discoveryMigration = readFileSync(resolve(workspaceRoot,
    "apps/web/prisma/migrations/20261207190000_agent_root_budget_wait_discovery/migration.sql"), "utf8")
  const retryMigration = readFileSync(resolve(workspaceRoot,
    "apps/web/prisma/migrations/20261207200000_agent_root_budget_wait_discovery_retries/migration.sql"), "utf8")
  return [
    exactSourceStatement(baseMigration,
      /^\s*REVOKE UPDATE, DELETE ON TABLE "agent_root_budget_waits" FROM applymate_candidate;$/gm,
      "candidate Wait table-wide write revoke"),
    exactSourceStatement(baseMigration,
      /^\s*GRANT SELECT, INSERT ON TABLE "agent_root_budget_waits" TO applymate_candidate;$/gm,
      "candidate Wait select/insert grant"),
    exactSourceStatement(baseMigration,
      /^\s*GRANT UPDATE \("matchedTaskIds", "status", "errorCode", "result", "updatedAt", "resolvedAt", "suspendedAt", "consumedAt"\)\s+ON TABLE "agent_root_budget_waits" TO applymate_candidate;$/gm,
      "candidate Wait update-column grant"),
    exactSourceStatement(discoveryMigration,
      /^GRANT SELECT \("id", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "status", "suspendedAt", "consumedAt"\)\s+ON public\.agent_root_budget_waits TO applymate_root_wait_discovery_owner;$/gm,
      "discovery definer Wait identity-column grant"),
    exactSourceStatement(retryMigration,
      /^GRANT SELECT \("protocolVersion"\) ON public\.agent_root_budget_waits TO applymate_root_wait_discovery_owner;$/gm,
      "discovery definer Wait protocol-column grant"),
    exactSourceStatement(retryMigration,
      /^REVOKE TRIGGER ON public\.agent_root_budget_waits FROM applymate_root_wait_discovery_owner;$/gm,
      "discovery definer Wait trigger revoke"),
  ]
}

async function restoreWaitTableAcl(): Promise<void> {
  const client = await pool!.connect()
  let transactionStarted = false
  try {
    await client.query("BEGIN")
    transactionStarted = true
    for (const statement of waitAclRestoreStatements()) await client.query(statement)
    await client.query("COMMIT")
    transactionStarted = false
  } catch (error: unknown) {
    if (transactionStarted) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function restoreWaitTableOwnerAndAcl(ownerName: string, extraStatements: readonly string[]): Promise<void> {
  const failures: string[] = []
  const restore = async (stage: string, operation: () => Promise<unknown>) => {
    try { await operation() }
    catch { failures.push(stage) }
  }
  await restore("owner_restore", () => pool!.query(`ALTER TABLE public.agent_root_budget_waits OWNER TO ${quoteIdent(ownerName)}`))
  for (const statement of extraStatements) await restore("schema_acl_restore", () => pool!.query(statement))
  await restore("wait_acl_restore", () => restoreWaitTableAcl())
  await restore("owner_catalog_check", async () => {
    const owner = await pool!.query<{ name: string }>(`SELECT pg_catalog.pg_get_userbyid(relation.relowner) AS name
      FROM pg_catalog.pg_class AS relation WHERE relation.oid = 'public.agent_root_budget_waits'::regclass`)
    if (owner.rows.length !== 1 || owner.rows[0]?.name !== ownerName) {
      throw new Error("owner mismatch")
    }
  })
  try {
    if (await discovery!.verify() !== true) {
      const probe = await scannerPool!.query<Record<string, unknown>>(CAPABILITY_SQL)
      const row = probe.rows[0]
      const flags = ["scannerRoleSafe", "definerRoleSafe", "candidateRoleSafe", "roleGraphIsolated", "schemaAclExact",
        "functionShapeExact", "functionAclExact", "scannerCanExecute", "privateTablesExact", "privateAclExact", "privatePoliciesExact",
        "waitRlsAndOwnerExact", "definerPublicSchemaExact", "waitPolicyExact", "waitSequenceExact", "waitTriggerExact",
        "definerWaitAclExact", "candidateWaitAclExact", "scannerHasNoTableAccess"] as const
      const failedFlags = row ? flags.filter(flag => row[flag] !== true) : []
      failures.push(...(failedFlags.length > 0 ? failedFlags : ["server_database_identity_check"]))
    }
  } catch {
    failures.push("capability_probe")
  }
  if (failures.length > 0) {
    const stages = [...new Set(failures)]
    throw new AggregateError(stages.map(stage => new Error(stage)), `Root Wait owner/ACL fixture restoration failed: ${stages.join(", ")}`)
  }
}

async function installCandidateResolverFixture(client: PoolClient): Promise<void> {
  await client.query("BEGIN")
  try {
    for (const statement of candidateResolverFixtureStatements()) await client.query(statement)
    await client.query("COMMIT")
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  }
}

describePg("restricted Root Wait discovery on disposable PostgreSQL", () => {
  beforeAll(async () => {
    const fixtureUrl = new URL(url!)
    fixtureUrl.searchParams.set("application_name", "root_wait_discovery_fixture")
    pool = new Pool({ connectionString: fixtureUrl.toString(), max: 5 })
    const authorizationClient = await pool.connect()
    try { await installCandidateResolverFixture(authorizationClient) }
    finally { authorizationClient.release() }
    scannerPassword = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "")
    await pool.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} PASSWORD '${scannerPassword}'`)
    const scannerUrl = new URL(url!)
    scannerUrl.username = SCANNER_ROLE
    scannerUrl.password = scannerPassword
    scannerUrl.searchParams.set("application_name", "root_wait_discovery_scanner_primary")
    scannerPool = new Pool({ connectionString: scannerUrl.toString(), max: 1 })
    const secondScannerUrl = new URL(scannerUrl)
    secondScannerUrl.searchParams.set("application_name", "root_wait_discovery_scanner_secondary")
    secondScannerPool = new Pool({ connectionString: secondScannerUrl.toString(), max: 1 })
    candidatePool = new Pool({ connectionString: url!, max: 2 })
    discovery = postgresRootBudgetWaitDiscovery(scannerPool, candidatePool)
    expect(await discovery.verify()).toBe(true)
  })

  beforeEach(async () => { await clearFixtureRows() })

  afterAll(async () => {
    await pool?.query("DELETE FROM root_wait_discovery.pending_candidates").catch(() => undefined)
    await pool?.query("DELETE FROM root_wait_discovery.retry_queue").catch(() => undefined)
    await pool?.query(`UPDATE root_wait_discovery.scan_state SET after_sequence = NULL, cycle_max_sequence = NULL,
      pending_sequence = NULL, pending_cycle_max_sequence = NULL, pending_page_id = NULL,
      pending_capacity_limited = FALSE,
      lease_token = NULL, lease_expires_at = NULL WHERE id`).catch(() => undefined)
    for (const fixture of seedScopes) {
      await pool?.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [fixture.sessionId]).catch(() => undefined)
      await pool?.query(`DELETE FROM "User" WHERE "id" = $1`, [fixture.userId]).catch(() => undefined)
    }
    await scannerPool?.end()
    await secondScannerPool?.end()
    await candidatePool?.end()
    await pool?.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD NULL`).catch(() => undefined)
    await pool?.end()
  })

  it("discovers two owners through the fixed function despite a forged scanner GUC and denies direct table reads", async () => {
    const first = await seed("one"), second = await seed("two")
    await resetCursor()
    const scanner = await scannerPool!.connect()
    try {
      await scanner.query("SELECT set_config('app.user_id', $1, false)", [first.userId])
      await expect(scanner.query(`SELECT "id", "userId" FROM public.agent_root_budget_waits WHERE "id" = $1`, [first.waitId]))
        .rejects.toMatchObject({ code: "42501" })
      await expect(scanner.query(`SELECT protocol_version FROM root_wait_discovery.scan_state`)).rejects.toMatchObject({ code: "42501" })
      await expect(scanner.query(`SELECT wait_id FROM root_wait_discovery.pending_candidates`)).rejects.toMatchObject({ code: "42501" })
      await expect(scanner.query(`SELECT wait_id FROM root_wait_discovery.retry_queue`)).rejects.toMatchObject({ code: "42501" })
      await expect(scanner.query(`SELECT wait_id FROM root_wait_discovery.wait_sequences`)).rejects.toMatchObject({ code: "42501" })
    } finally { scanner.release() }

    await candidateConnection(async client => {
      await client.query("BEGIN")
      try {
        await client.query("SELECT set_config('app.user_id', $1, true)", [first.userId])
        const mapping = await client.query(`SELECT wait_id, user_id FROM root_wait_discovery.wait_sequences
          WHERE wait_id = ANY($1::text[]) ORDER BY wait_id`, [[first.waitId, second.waitId]])
        expect(mapping.rows).toEqual([{ wait_id: first.waitId, user_id: first.userId }])
      } finally { await client.query("ROLLBACK") }
      await expect(client.query(`UPDATE root_wait_discovery.wait_sequences SET user_id = $1 WHERE wait_id = $2`,
        [first.userId, second.waitId])).rejects.toMatchObject({ code: "42501" })
      await expect(client.query(`INSERT INTO root_wait_discovery.wait_sequences (wait_id, user_id, discovery_sequence)
        VALUES ($1, $2, 9223372036854775807)`, [second.waitId, first.userId])).rejects.toMatchObject({ code: "42501" })
    })

    const eligible = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.agent_root_budget_waits
      WHERE "consumedAt" IS NULL AND "suspendedAt" IS NULL AND "status" IN ('waiting','ready','timed_out','interrupted','closed','scope_conflict')`)
    const pageLimit = Math.ceil(Number(eligible.rows[0]?.count ?? 0) / 100) + 2
    const seen = new Map<string, RootBudgetWaitDiscoveredCandidate>()
    for (let index = 0; index < pageLimit && (seen.size < 2 || !seen.has(first.waitId) || !seen.has(second.waitId)); index += 1) {
      const page = await discovery.claimPage(100)
      expect(page).not.toBeNull()
      expect(page!.status).not.toBe("busy")
      expect(page!.leaseToken).toMatch(/^[0-9a-f-]{36}$/i)
      expect(page!.candidates.length).toBeLessThanOrEqual(100)
      for (const value of page!.candidates) {
        expect(Object.keys(value).sort()).toEqual(["delivery", "discoverySequence", "protocolVersion", "rootTaskId", "sessionId", "stepId", "turnId", "userId", "waitId"])
        seen.set(value.waitId, value)
        expect(await discovery.completeCandidate(page!.leaseToken!, value)).toBe(true)
      }
      expect(await discovery.acknowledgePage(page!.leaseToken!)).toBe(true)
    }
    expect(seen.get(first.waitId)).toEqual({ delivery: "fresh", discoverySequence: first.discoverySequence, protocolVersion: 1, waitId: first.waitId, userId: first.userId,
      sessionId: first.sessionId, turnId: first.turnId, rootTaskId: first.rootTaskId, stepId: first.stepId })
    expect(seen.get(second.waitId)).toEqual({ delivery: "fresh", discoverySequence: second.discoverySequence, protocolVersion: 1, waitId: second.waitId, userId: second.userId,
      sessionId: second.sessionId, turnId: second.turnId, rootTaskId: second.rootTaskId, stepId: second.stepId })
  })

  it("denies non-scanner function execution and rejects a GUC-only owner mismatch in tenant revalidation", async () => {
    const first = await seed("one"), second = await seed("two"), positive = await seed("z", "ready")
    await pool!.query(`UPDATE public.agent_root_budget_waits SET "status" = 'waiting', "matchedTaskIds" = '[]'::jsonb,
      "errorCode" = NULL, "result" = NULL, "resolvedAt" = NULL WHERE "id" = $1`, [positive.waitId])
    await candidateConnection(async client => {
      await expect(client.query("SELECT * FROM root_wait_discovery.claim_page(1)")).rejects.toMatchObject({ code: "42501" })
      await expect(client.query("SELECT * FROM root_wait_discovery.complete_candidate(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)"))
        .rejects.toMatchObject({ code: "42501" })
      await expect(client.query("SELECT * FROM root_wait_discovery.defer_candidate(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)"))
        .rejects.toMatchObject({ code: "42501" })
      await client.query("BEGIN")
      try {
        await client.query("SELECT set_config('app.user_id', $1, true)", [first.userId])
        const rows = await client.query(`SELECT "id", "userId" FROM public.agent_root_budget_waits WHERE "id" = ANY($1::text[])`,
          [[first.waitId, second.waitId]])
        expect(rows.rows).toEqual([{ id: first.waitId, userId: first.userId }])
        await client.query("ROLLBACK")
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined)
        throw error
      }
    })

    const positivePool: RootBudgetWaitPool = { async connect() {
      const client = await candidatePool!.connect()
      await client.query("SET ROLE applymate_candidate")
      await client.query("SELECT set_config('app.user_id', $1, false)", [positive.userId])
      return client
    } }
    const positiveCandidate: RootBudgetWaitDiscoveredCandidate = { delivery: "fresh", protocolVersion: 1,
      waitId: positive.waitId, discoverySequence: positive.discoverySequence, userId: positive.userId, sessionId: positive.sessionId,
      turnId: positive.turnId, rootTaskId: positive.rootTaskId, stepId: positive.stepId }
    await expect(resolveRootBudgetWait({ pool: positivePool, userId: positive.userId, sessionId: positive.sessionId,
      waitId: positive.waitId, expectedCandidate: positiveCandidate, now: new Date() })).resolves.toMatchObject({ status: "ready", dispatched: false })
    const resolved = await pool!.query<{ status: string; matchedTaskIds: unknown }>(`SELECT "status", "matchedTaskIds"
      FROM public.agent_root_budget_waits WHERE "id" = $1`, [positive.waitId])
    expect(resolved.rows).toEqual([{ status: "ready", matchedTaskIds: [positive.targetTaskId] }])

    await candidateConnection(async client => {
      await client.query("SELECT set_config('app.user_id', $1, false)", [positive.userId])
      await expect(client.query(`UPDATE public.agent_root_budget_waits SET "protocolVersion" = 2 WHERE "id" = $1`, [positive.waitId]))
        .rejects.toMatchObject({ code: "42501" })
      const crossTenant = await client.query(`UPDATE public.agent_root_budget_waits SET "suspendedAt" = clock_timestamp()
        WHERE "id" = $1 RETURNING "id"`, [first.waitId])
      expect(crossTenant.rows).toEqual([])
    })

    const scopedPool: RootBudgetWaitPool = { async connect() {
      const client = await candidatePool!.connect()
      await client.query("SET ROLE applymate_candidate")
      await client.query("SELECT set_config('app.user_id', $1, false)", [second.userId])
      return client
    } }
    const mismatched = { delivery: "fresh" as const, discoverySequence: first.discoverySequence, protocolVersion: 1, waitId: first.waitId, userId: second.userId,
      sessionId: first.sessionId, turnId: first.turnId, rootTaskId: first.rootTaskId, stepId: first.stepId }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(resolveRootBudgetWait({ pool: scopedPool, userId: first.userId, sessionId: first.sessionId, waitId: first.waitId,
        expectedCandidate: mismatched, now: new Date() })).rejects.toMatchObject({ code: "wait_invalid" })
    }
    const state = await pool!.query<{ status: string }>(`SELECT "status" FROM public.agent_root_budget_waits WHERE "id" = $1`, [first.waitId])
    expect(state.rows).toEqual([{ status: "waiting" }])
  })

  it("rejects unsafe role attributes, membership paths, and direct table grants", async () => {
    const bridge = `root_wait_probe_${randomUUID().replaceAll("-", "")}`
    const leaf = `${bridge}_leaf`
    await pool!.query(`CREATE ROLE ${quoteIdent(bridge)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    await pool!.query(`CREATE ROLE ${quoteIdent(leaf)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    try {
      await pool!.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} BYPASSRLS`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} NOBYPASSRLS`)

      await pool!.query(`ALTER ROLE applymate_candidate LOGIN`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`ALTER ROLE applymate_candidate NOLOGIN`)

      await pool!.query(`GRANT ${quoteIdent(bridge)} TO ${quoteIdent(SCANNER_ROLE)} WITH ADMIN OPTION`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`REVOKE ${quoteIdent(bridge)} FROM ${quoteIdent(SCANNER_ROLE)}`)

      await pool!.query(`GRANT ${quoteIdent(bridge)} TO ${quoteIdent(SCANNER_ROLE)}`)
      await pool!.query(`GRANT ${quoteIdent(leaf)} TO ${quoteIdent(bridge)}`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`REVOKE ${quoteIdent(leaf)} FROM ${quoteIdent(bridge)}`)
      await pool!.query(`REVOKE ${quoteIdent(bridge)} FROM ${quoteIdent(SCANNER_ROLE)}`)

      await pool!.query(`GRANT ${quoteIdent(bridge)} TO applymate_candidate`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`REVOKE ${quoteIdent(bridge)} FROM applymate_candidate`)

      await pool!.query(`GRANT SELECT ON public.agent_root_budget_waits TO ${quoteIdent(SCANNER_ROLE)}`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`REVOKE SELECT ON public.agent_root_budget_waits FROM ${quoteIdent(SCANNER_ROLE)}`)

      await pool!.query(`GRANT CREATE ON SCHEMA public TO ${quoteIdent(SCANNER_ROLE)}`)
      expect(await discovery.verify()).toBe(false)
      await pool!.query(`REVOKE CREATE ON SCHEMA public FROM ${quoteIdent(SCANNER_ROLE)}`)
      expect(await discovery.verify()).toBe(true)
    } finally {
      await pool!.query(`REVOKE ${quoteIdent(bridge)} FROM ${quoteIdent(SCANNER_ROLE)}`).catch(() => undefined)
      await pool!.query(`REVOKE ${quoteIdent(leaf)} FROM ${quoteIdent(bridge)}`).catch(() => undefined)
      await pool!.query(`DROP ROLE IF EXISTS ${quoteIdent(leaf)}`).catch(() => undefined)
      await pool!.query(`DROP ROLE IF EXISTS ${quoteIdent(bridge)}`).catch(() => undefined)
      await pool!.query(`ALTER ROLE ${quoteIdent(SCANNER_ROLE)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`).catch(() => undefined)
      await pool!.query(`REVOKE SELECT ON public.agent_root_budget_waits FROM ${quoteIdent(SCANNER_ROLE)}`).catch(() => undefined)
    }
  })

  it("fails closed on candidate policy/ACL, function, trigger, and Wait-table ownership drift", async () => {
    const fixture = await seed("one"), foreign = await seed("two")
    const restoreUserIsolationPolicy = () => pool!.query(`ALTER POLICY agent_root_budget_waits_user_isolation
      ON public.agent_root_budget_waits USING ("userId" = NULLIF(current_setting('app.user_id', true), ''))
      WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), ''))`)
    const claim = "root_wait_discovery.claim_page(integer)"
    await pool!.query(`ALTER FUNCTION ${claim} SET search_path = public, pg_catalog`)
    try { expect(await discovery.verify()).toBe(false) }
    // The verifier requires the original function-local proconfig; RESET would erase it.
    finally { await pool!.query(`ALTER FUNCTION ${claim} SET search_path = pg_catalog`) }

    const renewDefinition = await pool!.query<{ definition: string }>(`SELECT pg_catalog.pg_get_functiondef(
      'root_wait_discovery.renew_page(uuid)'::regprocedure) AS definition`)
    await pool!.query(`CREATE OR REPLACE FUNCTION root_wait_discovery.renew_page(p_token UUID) RETURNS BOOLEAN
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
      BEGIN EXECUTE 'SELECT 1'; RETURN FALSE; END;
      $function$`)
    try { expect(await discovery.verify()).toBe(false) }
    finally { await pool!.query(renewDefinition.rows[0]!.definition) }

    await pool!.query(`REVOKE EXECUTE ON FUNCTION ${claim} FROM ${quoteIdent(SCANNER_ROLE)}`)
    expect(await discovery.verify()).toBe(false)
    await pool!.query(`GRANT EXECUTE ON FUNCTION ${claim} TO ${quoteIdent(SCANNER_ROLE)}`)

    await pool!.query(`ALTER POLICY agent_root_budget_wait_discovery_select ON public.agent_root_budget_waits TO PUBLIC`)
    expect(await discovery.verify()).toBe(false)
    await pool!.query(`ALTER POLICY agent_root_budget_wait_discovery_select ON public.agent_root_budget_waits TO ${quoteIdent(DEFINER_ROLE)}`)

    await candidateConnection(async client => {
      await client.query("BEGIN")
      try {
        await client.query("SELECT set_config('app.user_id', '', true)")
        const rows = await client.query(`SELECT "id" FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
        expect(rows.rows).toEqual([])
        await client.query("ROLLBACK")
      } catch (error: unknown) {
        await client.query("ROLLBACK").catch(() => undefined)
        throw error
      }
    })

    await pool!.query(`ALTER POLICY agent_root_budget_waits_user_isolation ON public.agent_root_budget_waits
      USING (("userId" = NULLIF(current_setting('app.user_id', true), '')) OR TRUE)
      WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), ''))`)
    try {
      expect(await discovery.verify()).toBe(false)
      await candidateConnection(async client => {
        await client.query("BEGIN")
        try {
          await client.query("SELECT set_config('app.user_id', $1, true)", [fixture.userId])
          const visible = await client.query<{ id: string }>(`SELECT "id" FROM public.agent_root_budget_waits
            WHERE "id" = ANY($1::text[]) ORDER BY "id"`, [[fixture.waitId, foreign.waitId]])
          expect(visible.rows.map(row => row.id)).toEqual([fixture.waitId, foreign.waitId].sort())
          await client.query("ROLLBACK")
        } catch (error: unknown) {
          await client.query("ROLLBACK").catch(() => undefined)
          throw error
        }
      })
    } finally { await restoreUserIsolationPolicy() }

    await pool!.query(`ALTER POLICY agent_root_budget_waits_user_isolation ON public.agent_root_budget_waits
      USING ("userId" = current_setting('app.user_id', true)) WITH CHECK ("userId" = current_setting('app.user_id', true))`)
    try { expect(await discovery.verify()).toBe(false) }
    finally { await restoreUserIsolationPolicy() }

    await pool!.query(`CREATE POLICY root_wait_discovery_candidate_permissive ON public.agent_root_budget_waits
      FOR SELECT TO applymate_candidate USING (TRUE)`)
    try { expect(await discovery.verify()).toBe(false) }
    finally { await pool!.query(`DROP POLICY root_wait_discovery_candidate_permissive ON public.agent_root_budget_waits`) }

    const unexpectedReader = `root_wait_policy_reader_${randomUUID().replaceAll("-", "")}`
    const unexpectedPolicy = `root_wait_discovery_unexpected_${randomUUID().replaceAll("-", "")}`
    await pool!.query(`CREATE ROLE ${quoteIdent(unexpectedReader)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    try {
      await pool!.query(`GRANT SELECT ON public.agent_root_budget_waits TO ${quoteIdent(unexpectedReader)}`)
      await pool!.query(`CREATE POLICY ${quoteIdent(unexpectedPolicy)} ON public.agent_root_budget_waits
      FOR SELECT TO ${quoteIdent(unexpectedReader)} USING (TRUE)`)
      expect(await discovery.verify()).toBe(false)
    }
    finally {
      await pool!.query(`DROP POLICY IF EXISTS ${quoteIdent(unexpectedPolicy)} ON public.agent_root_budget_waits`)
      await pool!.query(`REVOKE SELECT ON public.agent_root_budget_waits FROM ${quoteIdent(unexpectedReader)}`)
      await pool!.query(`DROP ROLE IF EXISTS ${quoteIdent(unexpectedReader)}`)
    }

    await pool!.query(`GRANT UPDATE ("id") ON public.agent_root_budget_waits TO applymate_candidate`)
    try { expect(await discovery.verify()).toBe(false) }
    finally { await pool!.query(`REVOKE UPDATE ("id") ON public.agent_root_budget_waits FROM applymate_candidate`) }

    await pool!.query(`ALTER TABLE public.agent_root_budget_waits DISABLE TRIGGER root_wait_discovery_wait_sequence`)
    try { expect(await discovery.verify()).toBe(false) }
    finally { await pool!.query(`ALTER TABLE public.agent_root_budget_waits ENABLE TRIGGER root_wait_discovery_wait_sequence`) }

    await pool!.query(`ALTER SEQUENCE root_wait_discovery.wait_discovery_sequence CACHE 2`)
    try { expect(await discovery.verify()).toBe(false) }
    finally { await pool!.query(`ALTER SEQUENCE root_wait_discovery.wait_discovery_sequence CACHE 1`) }

    const owner = await pool!.query<{ name: string }>(`SELECT pg_catalog.pg_get_userbyid(relowner) AS name
      FROM pg_catalog.pg_class WHERE oid = 'public.agent_root_budget_waits'::regclass`)
    const candidateCreate = await pool!.query<{ granted: boolean }>(`SELECT EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(COALESCE(schema.nspacl, pg_catalog.acldefault('n', schema.nspowner))) AS acl
      WHERE acl.grantee = 'applymate_candidate'::regrole AND acl.privilege_type = 'CREATE') AS granted
      FROM pg_catalog.pg_namespace AS schema WHERE schema.nspname = 'public'`)
    await pool!.query(`GRANT CREATE ON SCHEMA public TO ${quoteIdent(DEFINER_ROLE)}`)
    try {
      await pool!.query(`ALTER TABLE public.agent_root_budget_waits OWNER TO ${quoteIdent(DEFINER_ROLE)}`)
      expect(await discovery.verify()).toBe(false)
    } finally {
      await restoreWaitTableOwnerAndAcl(owner.rows[0]!.name, [
        `REVOKE CREATE ON SCHEMA public FROM ${quoteIdent(DEFINER_ROLE)}`,
      ])
    }
    await pool!.query(`GRANT CREATE ON SCHEMA public TO applymate_candidate`)
    try {
      await pool!.query(`ALTER TABLE public.agent_root_budget_waits OWNER TO applymate_candidate`)
      expect(await discovery.verify()).toBe(false)
    } finally {
      await restoreWaitTableOwnerAndAcl(owner.rows[0]!.name, candidateCreate.rows[0]?.granted === true ? [] : [
        "REVOKE CREATE ON SCHEMA public FROM applymate_candidate",
      ])
    }
    expect(await discovery.verify()).toBe(true)
  })

  it("keeps Session-to-Wait resolution, scanner acknowledgement, and Wait deletion deadlock-free", async () => {
    const resolverStatements = candidateResolverFixtureStatements()
    expect(resolverStatements).toContain(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${candidateResolverTables.map(table => `"${table}"`).join(", ")} TO applymate_candidate;`)
    expect(resolverStatements.some(statement => statement.trim()
      === `GRANT SELECT, INSERT ON TABLE "agent_root_budget_wait_bindings" TO applymate_candidate;`)).toBe(true)
    for (const table of ["agent_events", "agent_outbox", "agent_root_budget_wait_bindings"]) {
      expect(resolverStatements).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`)
    }
    expect(resolverStatements.some(statement => statement.includes("candidate_agent_event_isolation"))).toBe(true)
    expect(resolverStatements.some(statement => statement.includes("candidate_agent_outbox_isolation"))).toBe(true)
    expect(resolverStatements.some(statement => statement.includes("agent_root_budget_wait_bindings_user_isolation"))).toBe(true)
    const fixture = await seed("one")
    let enterMapping!: () => void, releaseMapping!: () => void, resolverPid = 0, deleted = false
    const atMapping = new Promise<void>(resolve => { enterMapping = resolve })
    const mappingBarrier = new Promise<void>(resolve => { releaseMapping = resolve })
    const lockOrderPool = {
      async connect() {
        const client = await candidatePool!.connect()
        await client.query("SET ROLE applymate_candidate")
        await client.query("SELECT set_config('app.user_id', $1, false)", [fixture.userId])
        resolverPid = Number((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid)
        return {
          async query(sql: string, values?: unknown[]) {
            if (sql.includes("FROM root_wait_discovery.wait_sequences")) { enterMapping(); await mappingBarrier }
            return client.query(sql, values as never)
          },
          release: () => client.release(),
        }
      },
    } as unknown as RootBudgetWaitPool
    const expectedCandidate: RootBudgetWaitDiscoveredCandidate = { delivery: "fresh", protocolVersion: 1,
      waitId: fixture.waitId, discoverySequence: fixture.discoverySequence, userId: fixture.userId, sessionId: fixture.sessionId,
      turnId: fixture.turnId, rootTaskId: fixture.rootTaskId, stepId: fixture.stepId }
    const resolution = resolveRootBudgetWait({ pool: lockOrderPool, userId: fixture.userId, sessionId: fixture.sessionId,
      waitId: fixture.waitId, expectedCandidate, now: new Date() })
    let deletion: Promise<unknown> | undefined
    try {
      await vi.waitFor(async () => expect(resolverPid).toBeGreaterThan(0), { timeout: 5000, interval: 20 })
      await atMapping
      deletion = pool!.query(`DELETE FROM public.agent_root_budget_waits WHERE "id" = $1 AND "userId" = $2`,
        [fixture.waitId, fixture.userId]).then(result => { deleted = result.rowCount === 1; return result })
      await vi.waitFor(async () => {
        const waiting = await pool!.query<{ pid: number; blockers: number[] }>(`SELECT activity.pid, pg_catalog.pg_blocking_pids(activity.pid) AS blockers
          FROM pg_catalog.pg_stat_activity AS activity WHERE activity.application_name = 'root_wait_discovery_fixture'
            AND activity.state = 'active' AND activity.wait_event_type = 'Lock'
            AND activity.query ILIKE '%DELETE FROM public.agent_root_budget_waits%'`)
        expect(waiting.rows).toHaveLength(1)
        expect(waiting.rows[0]?.blockers).toContain(resolverPid)
      }, { timeout: 5000, interval: 20 })

      const page = await discovery.claimPage(2)
      expect(page?.candidates).toHaveLength(1)
      expect(page?.candidates[0]).toMatchObject({ waitId: fixture.waitId, discoverySequence: fixture.discoverySequence })
      expect(await discovery.completeCandidate(page!.leaseToken!, page!.candidates[0]!)).toBe(true)
      expect(await discovery.acknowledgePage(page!.leaseToken!)).toBe(true)
      expect(deleted).toBe(false)
      releaseMapping()
      await expect(resolution).resolves.toMatchObject({ status: "waiting" })
      await deletion
      expect(deleted).toBe(true)
      const remaining = await pool!.query(`SELECT count(*)::text AS count FROM root_wait_discovery.wait_sequences WHERE wait_id = $1`, [fixture.waitId])
      expect(remaining.rows).toEqual([{ count: "0" }])
    } finally {
      releaseMapping()
      await resolution.catch(() => undefined)
      await deletion?.catch(() => undefined)
    }
  })

  it("rotates fair pages, serializes scanner claims, reclaims expired leases, and rejects stale tokens", async () => {
    type FairPagePhase = "seed" | "initial_reset" | "eligible_count" | "fair_claim" | "fair_complete" | "fair_ack"
      | "concurrency_reset" | "holder_connect" | "holder_begin" | "holder_claim" | "contender_start" | "observe_lock"
      | "holder_commit" | "contender_result" | "holder_release" | "holder_complete" | "holder_ack" | "holder_cleanup"
      | "abandoned_claim" | "stale_ack" | "expire_lease" | "read_constraint" | "drop_constraint"
      | "write_malformed_cursor" | "verify_malformed_cursor" | "restore_constraint" | "reclaimed_claim"
      | "reclaimed_complete" | "reclaimed_ack" | "invalid_limit" | "invalid_page_limit" | "invalid_sql_limit"
    let phase: FairPagePhase = "seed"
    let diagnosticPromise: Promise<void> | undefined
    const phaseTimer = setTimeout(() => {
      const observedPhase = phase
      const pools = {
        fixture: { total: pool?.totalCount ?? 0, idle: pool?.idleCount ?? 0, waiting: pool?.waitingCount ?? 0 },
        scannerPrimary: { total: scannerPool?.totalCount ?? 0, idle: scannerPool?.idleCount ?? 0, waiting: scannerPool?.waitingCount ?? 0 },
        scannerSecondary: { total: secondScannerPool?.totalCount ?? 0, idle: secondScannerPool?.idleCount ?? 0, waiting: secondScannerPool?.waitingCount ?? 0 },
        candidate: { total: candidatePool?.totalCount ?? 0, idle: candidatePool?.idleCount ?? 0, waiting: candidatePool?.waitingCount ?? 0 },
      }
      const report = async () => {
        let activity: Record<string, unknown> = { status: "pool_busy" }
        if (pool && pool.idleCount > 0 && pool.waitingCount === 0) {
          let client: PoolClient | undefined
          try {
            client = await pool.connect()
            await client.query("BEGIN READ ONLY")
            await client.query("SET LOCAL statement_timeout = '750ms'")
            const result = await client.query<{ fixtureIdleTransaction: number; fixtureLockWait: number; primaryIdleTransaction: number;
              primaryLockWait: number; secondaryIdleTransaction: number; secondaryLockWait: number }>(`SELECT
              count(*) FILTER (WHERE application_name = 'root_wait_discovery_fixture' AND state = 'idle in transaction')::integer AS "fixtureIdleTransaction",
              count(*) FILTER (WHERE application_name = 'root_wait_discovery_fixture' AND wait_event_type = 'Lock')::integer AS "fixtureLockWait",
              count(*) FILTER (WHERE application_name = 'root_wait_discovery_scanner_primary' AND state = 'idle in transaction')::integer AS "primaryIdleTransaction",
              count(*) FILTER (WHERE application_name = 'root_wait_discovery_scanner_primary' AND wait_event_type = 'Lock')::integer AS "primaryLockWait",
              count(*) FILTER (WHERE application_name = 'root_wait_discovery_scanner_secondary' AND state = 'idle in transaction')::integer AS "secondaryIdleTransaction",
              count(*) FILTER (WHERE application_name = 'root_wait_discovery_scanner_secondary' AND wait_event_type = 'Lock')::integer AS "secondaryLockWait"
              FROM pg_catalog.pg_stat_activity WHERE application_name IN ('root_wait_discovery_fixture',
                'root_wait_discovery_scanner_primary', 'root_wait_discovery_scanner_secondary')`)
            activity = { status: "observed", ...result.rows[0] }
            await client.query("ROLLBACK")
          } catch {
            await client?.query("ROLLBACK").catch(() => undefined)
            activity = { status: "unavailable" }
          } finally { client?.release() }
        }
        console.error("ROOT_WAIT_FAIR_PAGE_DIAGNOSTIC", JSON.stringify({ phase: observedPhase, pools, activity }))
      }
      diagnosticPromise = report()
    }, 3500)
    try {
    phase = "seed"
    const first = await seed("one"), second = await seed("two")
    phase = "initial_reset"
    await resetCursor()
    phase = "eligible_count"
    const eligible = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.agent_root_budget_waits
      WHERE "consumedAt" IS NULL AND "suspendedAt" IS NULL AND "status" IN ('waiting','ready','timed_out','interrupted','closed','scope_conflict')`)
    const maximum = Number(eligible.rows[0]?.count ?? 0) + 3
    const seen = new Set<string>()
    let wrapped = false
    for (let index = 0; index < maximum; index += 1) {
      phase = "fair_claim"
      const page = await discovery.claimPage(2)
      expect(page).not.toBeNull()
      expect(page!.status).not.toBe("busy")
      expect(page!.leaseToken).toBeTruthy()
      let repeated = false
      for (const candidate of page!.candidates) {
        if (seen.has(candidate.waitId)) repeated = true
        seen.add(candidate.waitId)
        phase = "fair_complete"
        expect(await discovery.completeCandidate(page!.leaseToken!, candidate)).toBe(true)
      }
      phase = "fair_ack"
      expect(await discovery.acknowledgePage(page!.leaseToken!)).toBe(true)
      if (repeated) { wrapped = true; break }
    }
    expect(seen.has(first.waitId)).toBe(true)
    expect(seen.has(second.waitId)).toBe(true)
    expect(wrapped).toBe(true)

    phase = "concurrency_reset"
    await resetCursor()
    const secondScanner = postgresRootBudgetWaitDiscovery(secondScannerPool!, candidatePool!)
    phase = "holder_connect"
    const holder = await scannerPool!.connect()
    let contender: Promise<Awaited<ReturnType<typeof secondScanner.claimPage>>> | undefined
    let holderToken: string | null = null
    let holderReleased = false
    const releaseHolder = () => {
      if (holderReleased) return
      holderReleased = true
      holder.release()
    }
    try {
      phase = "holder_begin"
      await holder.query("BEGIN")
      const holderPid = Number((await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid)
      phase = "holder_claim"
      const held = await holder.query<{ status: string; leaseToken: string }>("SELECT * FROM root_wait_discovery.claim_page($1::integer)", [2])
      expect(held.rows[0]?.status).toBe("claimed")
      holderToken = held.rows[0]?.leaseToken ?? null
      expect(holderToken).toBeTruthy()
      phase = "contender_start"
      contender = secondScanner.claimPage(2)
      phase = "observe_lock"
      await vi.waitFor(async () => {
        const waiting = await pool!.query<{ pid: number; blockers: number[] }>(`SELECT activity.pid, pg_catalog.pg_blocking_pids(activity.pid) AS blockers
          FROM pg_catalog.pg_stat_activity AS activity WHERE activity.application_name = 'root_wait_discovery_scanner_secondary'
            AND activity.state = 'active' AND activity.wait_event_type = 'Lock'`)
        expect(waiting.rows).toHaveLength(1)
        expect(waiting.rows[0]?.pid).not.toBe(holderPid)
        expect(waiting.rows[0]?.blockers).toContain(holderPid)
      }, { timeout: 5000, interval: 20 })
      phase = "holder_commit"
      await holder.query("COMMIT")
      phase = "contender_result"
      expect(await contender).toMatchObject({ status: "busy" })
      phase = "holder_release"
      releaseHolder()
      expect(scannerPool!.idleCount).toBe(1)
      phase = "holder_complete"
      for (const fixture of [first, second]) expect(await discovery.completeCandidate(holderToken!, {
        delivery: "fresh", protocolVersion: 1, waitId: fixture.waitId, discoverySequence: fixture.discoverySequence,
        userId: fixture.userId, sessionId: fixture.sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId, stepId: fixture.stepId,
      })).toBe(true)
      phase = "holder_ack"
      expect(await discovery.acknowledgePage(holderToken!)).toBe(true)
    } finally {
      phase = "holder_cleanup"
      if (!holderReleased) {
        await holder.query("ROLLBACK").catch(() => undefined)
        releaseHolder()
      }
      await contender?.catch(() => null)
    }

    await resetCursor()
    phase = "abandoned_claim"
    const abandoned = await discovery.claimPage(2)
    expect(abandoned?.status).toBe("claimed")
    const abandonedToken = abandoned!.leaseToken!
    phase = "stale_ack"
    expect(await discovery.acknowledgePage(abandonedToken)).toBe(false)
    const firstCandidate = abandoned!.candidates[0]!
    expect(await discovery.completeCandidate(abandonedToken, { ...firstCandidate, userId: "forged-owner" })).toBe(false)
    expect(await discovery.acknowledgePage(abandonedToken)).toBe(false)
    const before = await pool!.query(`SELECT after_sequence, cycle_max_sequence FROM root_wait_discovery.scan_state WHERE id`)
    expect(await discovery.acknowledgePage("123e4567-e89b-42d3-a456-426614174000")).toBe(false)
    expect(await pool!.query(`SELECT after_sequence, cycle_max_sequence FROM root_wait_discovery.scan_state WHERE id`)).toEqual(before)
    phase = "expire_lease"
    await pool!.query(`UPDATE root_wait_discovery.scan_state SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id`)
    expect(await discovery.renewPage(abandonedToken)).toBe(false)
    phase = "read_constraint"
    const malformedConstraint = await pool!.query<{ definition: string }>(`SELECT pg_catalog.pg_get_constraintdef(oid) AS definition
      FROM pg_catalog.pg_constraint WHERE conrelid = 'root_wait_discovery.scan_state'::regclass
        AND conname = 'root_wait_discovery_cursor_cycle_check'`)
    expect(malformedConstraint.rows).toHaveLength(1)
    phase = "drop_constraint"
    await pool!.query(`ALTER TABLE root_wait_discovery.scan_state DROP CONSTRAINT root_wait_discovery_cursor_cycle_check`)
    try {
      phase = "write_malformed_cursor"
      await pool!.query(`UPDATE root_wait_discovery.scan_state SET after_sequence = 2, cycle_max_sequence = 1 WHERE id`)
      const malformedBefore = await pool!.query(`SELECT after_sequence, cycle_max_sequence FROM root_wait_discovery.scan_state WHERE id`)
      phase = "verify_malformed_cursor"
      expect(await discovery.claimPage(2)).toBeNull()
      expect(await pool!.query(`SELECT after_sequence, cycle_max_sequence FROM root_wait_discovery.scan_state WHERE id`)).toEqual(malformedBefore)
    } finally {
      phase = "restore_constraint"
      await pool!.query(`UPDATE root_wait_discovery.scan_state SET after_sequence = NULL, cycle_max_sequence = NULL WHERE id`)
      await pool!.query(`ALTER TABLE root_wait_discovery.scan_state ADD CONSTRAINT root_wait_discovery_cursor_cycle_check ${malformedConstraint.rows[0]!.definition}`)
    }

    const restarted = postgresRootBudgetWaitDiscovery(scannerPool!, candidatePool!)
    phase = "reclaimed_claim"
    const reclaimed = await restarted.claimPage(2)
    expect(reclaimed?.status).toBe("claimed")
    expect(reclaimed?.candidates).toEqual(abandoned?.candidates)
    phase = "reclaimed_complete"
    for (const candidate of reclaimed!.candidates) expect(await restarted.completeCandidate(reclaimed!.leaseToken!, candidate)).toBe(true)
    expect(await restarted.acknowledgePage(abandonedToken)).toBe(false)
    phase = "reclaimed_ack"
    expect(await restarted.acknowledgePage(reclaimed!.leaseToken!)).toBe(true)
    expect(await restarted.acknowledgePage(reclaimed!.leaseToken!)).toBe(false)

    phase = "invalid_limit"
    expect(await discovery.claimPage(101)).toBeNull()
    phase = "invalid_page_limit"
    expect(await discovery.claimPage(1)).toBeNull()
    phase = "invalid_sql_limit"
    const scanner = await scannerPool!.connect()
    try { await expect(scanner.query(`SELECT * FROM root_wait_discovery.claim_page($1::integer)`, [0])).rejects.toMatchObject({ code: "22023" }) }
    finally { scanner.release() }
    } finally {
      clearTimeout(phaseTimer)
      await diagnosticPromise
    }
  })

  it("durably defers a poison candidate before cursor acknowledgement and removes only a later successful retry", async () => {
    const first = await seed("one"), second = await seed("two")
    const attempts: string[] = []
    const resolve = async (input: { waitId: string }) => {
      attempts.push(input.waitId)
      if (input.waitId === first.waitId && attempts.filter(id => id === first.waitId).length === 1) throw new Error("private resolver failure")
      return { waitId: input.waitId, status: "waiting" as const, outcome: null, dispatched: false }
    }
    const run = () => reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
    const firstRun = await run()
    expect(firstRun).toMatchObject({ status: "scanned", scanned: 2, failed: 1 })
    expect(attempts.slice(0, 2)).toEqual([first.waitId, second.waitId])
    const deferred = await pool!.query<{ wait_id: string; discovery_sequence: string; user_id: string; protocol_version: number; failure_category: string;
      attempt_count: number; last_deferred_page_id: string }>(`SELECT wait_id, user_id, protocol_version, failure_category,
      discovery_sequence::text, attempt_count, last_deferred_page_id FROM root_wait_discovery.retry_queue`)
    expect(deferred.rows).toEqual([{ wait_id: first.waitId, discovery_sequence: first.discoverySequence, user_id: first.userId, protocol_version: 1,
      failure_category: "resolver_uncertain", attempt_count: 1, last_deferred_page_id: expect.any(String) }])
    const cursor = await pool!.query<{ after_sequence: string; pending_page_id: string | null }>(
      `SELECT after_sequence::text, pending_page_id FROM root_wait_discovery.scan_state WHERE id`)
    expect(cursor.rows).toEqual([{ after_sequence: second.discoverySequence, pending_page_id: null }])

    await pool!.query(`DELETE FROM public.agent_root_budget_waits WHERE "id" = $1 AND "userId" = $2`, [first.waitId, first.userId])
    await pool!.query(`UPDATE root_wait_discovery.retry_queue SET next_attempt_at = clock_timestamp() - INTERVAL '1 second'`)
    const scopedResolverPool = new Pool({ connectionString: url!, max: 1,
      options: `-c role=applymate_candidate -c app.user_id=${first.userId}` })
    let secondRun
    try {
      secondRun = await reconcileRootBudgetWaits(scopedResolverPool as unknown as RootBudgetWaitPool,
        { enabled: true, batchSize: 2, discovery, resolve: resolveRootBudgetWait })
    } finally { await scopedResolverPool.end() }
    expect(secondRun).toMatchObject({ status: "scanned", scanned: 1, failed: 1 })
    const cleaned = await pool!.query(`SELECT wait_id FROM root_wait_discovery.retry_queue`)
    expect(cleaned.rows).toEqual([])
  })

  it("keeps low-key arrivals outside the frozen sequence cycle until the next rotation", async () => {
    const first = await seed("one"), second = await seed("two"), third = await seed("z")
    const holder = await scannerPool!.connect()
    let arrivingPromise: Promise<Seed> | undefined
    let token: string | null = null
    try {
      await holder.query("BEGIN")
      const holderPid = Number((await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid)
      const page = await holder.query<{ status: string; leaseToken: string }>("SELECT * FROM root_wait_discovery.claim_page($1::integer)", [2])
      expect(page.rows).toHaveLength(2)
      expect(page.rows.map(row => row.status)).toEqual(["claimed", "claimed"])
      token = page.rows[0]?.leaseToken ?? null
      expect(token).toBeTruthy()

      arrivingPromise = seed("z", "waiting", `000-late-${randomUUID()}`)
      await vi.waitFor(async () => {
        const waiting = await pool!.query<{ pid: number; blockers: number[] }>(`SELECT activity.pid, pg_catalog.pg_blocking_pids(activity.pid) AS blockers
          FROM pg_catalog.pg_stat_activity AS activity WHERE activity.application_name = 'root_wait_discovery_fixture'
            AND activity.state = 'active' AND activity.wait_event_type = 'Lock'
            AND activity.query ILIKE '%INSERT INTO "agent_root_budget_waits"%'`)
        expect(waiting.rows).toHaveLength(1)
        expect(waiting.rows[0]?.pid).not.toBe(holderPid)
        expect(waiting.rows[0]?.blockers).toContain(holderPid)
      }, { timeout: 5000, interval: 20 })
      await holder.query("COMMIT")
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined)
      holder.release()
    }
    const arriving = await arrivingPromise!
    expect(arriving.waitId < first.waitId).toBe(true)
    expect(BigInt(arriving.discoverySequence)).toBeGreaterThan(BigInt(third.discoverySequence))
    for (const fixture of [first, second]) expect(await discovery.completeCandidate(token!, {
      delivery: "fresh", protocolVersion: 1, waitId: fixture.waitId, discoverySequence: fixture.discoverySequence,
      userId: fixture.userId, sessionId: fixture.sessionId, turnId: fixture.turnId, rootTaskId: fixture.rootTaskId, stepId: fixture.stepId,
    })).toBe(true)
    expect(await discovery.acknowledgePage(token!)).toBe(true)

    const lastFrozenMember = await discovery.claimPage(2)
    expect(lastFrozenMember?.candidates.map(candidate => candidate.waitId)).toEqual([third.waitId])
    for (const candidate of lastFrozenMember!.candidates) expect(await discovery.completeCandidate(lastFrozenMember!.leaseToken!, candidate)).toBe(true)
    expect(await discovery.acknowledgePage(lastFrozenMember!.leaseToken!)).toBe(true)
    const endOfCycle = await discovery.claimPage(2)
    expect(endOfCycle).toMatchObject({ status: "empty", candidates: [] })
    expect(await discovery.acknowledgePage(endOfCycle!.leaseToken!)).toBe(true)
    const nextCycle = await discovery.claimPage(100)
    expect(nextCycle?.candidates.map(candidate => candidate.waitId)).toEqual([first.waitId, second.waitId, third.waitId, arriving.waitId])
    for (const candidate of nextCycle!.candidates) expect(await discovery.completeCandidate(nextCycle!.leaseToken!, candidate)).toBe(true)
    expect(await discovery.acknowledgePage(nextCycle!.leaseToken!)).toBe(true)
  })

  it("keeps delete rollback and recreated Wait retries bound to non-reused sequences", async () => {
    const fixture = await seed("one"), originalSequence = BigInt(fixture.discoverySequence)
    const probe = await pool!.connect()
    let rolledBackSequence = originalSequence
    try {
      await probe.query("BEGIN")
      await probe.query(`CREATE TEMP TABLE root_wait_sequence_snapshot ON COMMIT DROP AS
        SELECT * FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
      await probe.query(`DELETE FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
      expect((await probe.query(`SELECT count(*)::text AS count FROM root_wait_discovery.wait_sequences WHERE wait_id = $1`,
        [fixture.waitId])).rows).toEqual([{ count: "0" }])
      await probe.query(`INSERT INTO public.agent_root_budget_waits SELECT * FROM root_wait_sequence_snapshot`)
      const tentative = await probe.query<{ discoverySequence: string }>(`SELECT discovery_sequence::text AS "discoverySequence"
        FROM root_wait_discovery.wait_sequences WHERE wait_id = $1`, [fixture.waitId])
      rolledBackSequence = BigInt(tentative.rows[0]!.discoverySequence)
      expect(rolledBackSequence).toBeGreaterThan(originalSequence)
      await probe.query("ROLLBACK")
    } finally { await probe.query("ROLLBACK").catch(() => undefined); probe.release() }
    const restored = await pool!.query<{ discoverySequence: string }>(`SELECT discovery_sequence::text AS "discoverySequence"
      FROM root_wait_discovery.wait_sequences WHERE wait_id = $1`, [fixture.waitId])
    expect(restored.rows).toEqual([{ discoverySequence: fixture.discoverySequence }])

    const recreate = await pool!.connect()
    try {
      await recreate.query("BEGIN")
      await recreate.query(`CREATE TEMP TABLE root_wait_sequence_snapshot ON COMMIT DROP AS
        SELECT * FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
      await recreate.query(`DELETE FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
      await recreate.query(`INSERT INTO public.agent_root_budget_waits SELECT * FROM root_wait_sequence_snapshot`)
      await recreate.query("COMMIT")
    } finally { await recreate.query("ROLLBACK").catch(() => undefined); recreate.release() }
    const current = await pool!.query<{ discoverySequence: string }>(`SELECT discovery_sequence::text AS "discoverySequence"
      FROM root_wait_discovery.wait_sequences WHERE wait_id = $1`, [fixture.waitId])
    expect(current.rows).toHaveLength(1)
    const currentSequence = BigInt(current.rows[0]!.discoverySequence)
    expect(currentSequence).toBeGreaterThan(rolledBackSequence)

    await resetCursor()
    await pool!.query(`INSERT INTO root_wait_discovery.retry_queue
      (wait_id, discovery_sequence, user_id, session_id, turn_id, root_task_id, step_id, protocol_version, failure_category,
        attempt_count, created_at, next_attempt_at, last_deferred_page_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'resolver_uncertain', 1, clock_timestamp(), clock_timestamp(), pg_catalog.gen_random_uuid())`,
    [fixture.waitId, fixture.discoverySequence, fixture.userId, fixture.sessionId, fixture.turnId, fixture.rootTaskId, fixture.stepId])
    const observedPages: Array<Awaited<ReturnType<RootBudgetWaitDiscovery["claimPage"]>>> = []
    const observedDiscovery: RootBudgetWaitDiscovery = { ...discovery,
      claimPage: async limit => {
        const page = await discovery.claimPage(limit)
        observedPages.push(page)
        return page
      },
    }
    const scopedResolverPool = new Pool({ connectionString: url!, max: 1,
      options: `-c role=applymate_candidate -c app.user_id=${fixture.userId}` })
    try {
      const resolve: typeof resolveRootBudgetWait = input => resolveRootBudgetWait({ ...input, pool: scopedResolverPool })
      const result = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
        { enabled: true, batchSize: 2, discovery: observedDiscovery, resolve })
      expect(observedPages).toHaveLength(1)
      expect(observedPages[0]?.candidates.map(candidate => [candidate.delivery, candidate.discoverySequence])).toEqual([
        ["retry", fixture.discoverySequence], ["fresh", currentSequence.toString()],
      ])
      expect(result).toMatchObject({ status: "scanned", scanned: 2, failed: 1 })
    } finally { await scopedResolverPool.end() }
    const retry = await pool!.query(`SELECT wait_id, discovery_sequence::text FROM root_wait_discovery.retry_queue`)
    expect(retry.rows).toEqual([])
    const liveMapping = await pool!.query<{ discoverySequence: string }>(`SELECT discovery_sequence::text AS "discoverySequence"
      FROM root_wait_discovery.wait_sequences WHERE wait_id = $1`, [fixture.waitId])
    expect(liveMapping.rows).toEqual([{ discoverySequence: currentSequence.toString() }])
  })

  it("replays a durably deferred page after an uncertain handoff acknowledgement and cleans up on success", async () => {
    const fixture = await seed("one")
    const attempts: string[] = []
    const resolve = async (input: { waitId: string }) => {
      attempts.push(input.waitId)
      if (attempts.length === 1) throw new Error("private transient error")
      return { waitId: input.waitId, status: "waiting" as const, outcome: null, dispatched: false }
    }
    let originalToken: string | null = null
    const uncertainDiscovery: RootBudgetWaitDiscovery = { ...discovery,
      claimPage: async limit => {
        const page = await discovery.claimPage(limit)
        originalToken = page?.leaseToken ?? null
        return page
      },
      deferCandidate: async (token, candidate, category) => {
        await discovery.deferCandidate(token, candidate, category)
        return false
      },
    }
    const first = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery: uncertainDiscovery, resolve: resolve as never })
    expect(first).toMatchObject({ status: "unavailable", errorCode: "root_budget_wait_scan_retry_handoff_unavailable", failed: 1 })
    const beforeRestart = await pool!.query<{ disposition: string }>(`SELECT disposition FROM root_wait_discovery.pending_candidates
      WHERE wait_id = $1`, [fixture.waitId])
    expect(beforeRestart.rows).toEqual([{ disposition: "deferred" }])
    await pool!.query(`UPDATE root_wait_discovery.scan_state SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id`)

    const restarted = postgresRootBudgetWaitDiscovery(scannerPool!, candidatePool!)
    const replay = await restarted.claimPage(2)
    expect(replay).toMatchObject({ status: "claimed", candidates: [] })
    expect(await restarted.acknowledgePage(replay!.leaseToken!)).toBe(true)
    expect(await discovery.acknowledgePage(originalToken!)).toBe(false)
    await pool!.query(`UPDATE root_wait_discovery.retry_queue SET next_attempt_at = clock_timestamp() - INTERVAL '1 second' WHERE wait_id = $1`,
      [fixture.waitId])

    const completed = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery: restarted, resolve: resolve as never })
    expect(completed).toMatchObject({ status: "scanned", scanned: 1, failed: 0 })
    expect(attempts).toEqual([fixture.waitId, fixture.waitId])
    const retryRows = await pool!.query(`SELECT wait_id FROM root_wait_discovery.retry_queue`)
    expect(retryRows.rows).toEqual([])
  })

  it("terminalizes closed and interrupted Waits once, replays a pending page, then scans only resumable work", async () => {
    const interrupted = await seed("one"), closed = await seed("two"), waiting = await seed("z")
    await pool!.query(`UPDATE "agent_turns" SET "status" = 'interrupted', "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL,
      "leaseStartedAt" = NULL, "completedAt" = clock_timestamp(), "updatedAt" = clock_timestamp() WHERE "id" = $1 AND "sessionId" = $2`,
    [interrupted.turnId, interrupted.sessionId])
    await pool!.query(`UPDATE "sub_agent_tasks" SET "status" = 'interrupted', "interruptRequestedAt" = clock_timestamp(),
      "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "completedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
      WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3`, [interrupted.rootTaskId, interrupted.sessionId, interrupted.turnId])
    await pool!.query(`UPDATE "agent_sessions" SET "status" = 'archived', "updatedAt" = clock_timestamp()
      WHERE "id" = $1 AND "userId" = $2`, [closed.sessionId, closed.userId])

    const firstPage = await discovery.claimPage(100)
    expect(new Set(firstPage?.candidates.map(candidate => candidate.waitId))).toEqual(new Set([interrupted.waitId, closed.waitId, waiting.waitId]))
    const byWaitId = new Map(firstPage!.candidates.map(candidate => [candidate.waitId, candidate]))
    const interruptedResult = await resolveAsCandidate({ pool: pool as unknown as RootBudgetWaitPool,
      userId: interrupted.userId, sessionId: interrupted.sessionId, waitId: interrupted.waitId, now: new Date(),
      expectedCandidate: byWaitId.get(interrupted.waitId)! })
    const closedResult = await resolveAsCandidate({ pool: pool as unknown as RootBudgetWaitPool,
      userId: closed.userId, sessionId: closed.sessionId, waitId: closed.waitId, now: new Date(),
      expectedCandidate: byWaitId.get(closed.waitId)! })
    expect(interruptedResult).toMatchObject({ status: "interrupted", dispatched: false, outcome: { status: "interrupted" } })
    expect(closedResult).toMatchObject({ status: "closed", dispatched: false, outcome: { status: "closed" } })

    const lateChildResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates: [], evidence: [],
      summary: "Late child completion after the parent Wait closed." }
    await pool!.query(`UPDATE "sub_agent_tasks" SET "status" = 'completed', "attemptCount" = 1,
      "startedAt" = clock_timestamp(), "completedAt" = clock_timestamp(), "result" = $1::jsonb, "updatedAt" = clock_timestamp()
      WHERE "id" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "status" = 'queued'`,
    [JSON.stringify(lateChildResult), closed.targetTaskId, closed.sessionId, closed.turnId])
    const lateReplay = await resolveAsCandidate({ pool: pool as unknown as RootBudgetWaitPool,
      userId: closed.userId, sessionId: closed.sessionId, waitId: closed.waitId, now: new Date(),
      expectedCandidate: byWaitId.get(closed.waitId)! })
    expect(lateReplay).toMatchObject({ status: "closed", dispatched: false, outcome: closedResult.outcome })

    await pool!.query(`UPDATE root_wait_discovery.scan_state SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id`)
    const restarted = postgresRootBudgetWaitDiscovery(scannerPool!, candidatePool!)
    let replayPage: Awaited<ReturnType<typeof restarted.claimPage>> | undefined
    const observingRestarted: RootBudgetWaitDiscovery = {
      ...restarted,
      async claimPage(limit) {
        replayPage = await restarted.claimPage(limit)
        return replayPage
      },
    }
    const replayed = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 100, discovery: observingRestarted, resolve: resolveAsCandidate })
    expect(replayPage?.status).toBe("claimed")
    expect(replayPage?.candidates).toEqual(firstPage!.candidates)
    expect(replayed).toMatchObject({ status: "scanned", scanned: 3, resolved: 2, dispatched: 0, failed: 0 })

    const waits = await pool!.query<{ id: string; status: string; resultStatus: string; consumedAt: Date | null; suspendedAt: Date | null }>(
      `SELECT "id", "status", "result"->>'status' AS "resultStatus", "consumedAt", "suspendedAt"
        FROM "agent_root_budget_waits" WHERE "id" = ANY($1::text[]) ORDER BY "id"`,
      [[interrupted.waitId, closed.waitId, waiting.waitId]])
    expect(new Map(waits.rows.map(row => [row.id, row]))).toEqual(new Map([
      { id: closed.waitId, status: "closed", resultStatus: "closed", consumedAt: null, suspendedAt: null },
      { id: interrupted.waitId, status: "interrupted", resultStatus: "interrupted", consumedAt: null, suspendedAt: null },
      { id: waiting.waitId, status: "waiting", resultStatus: null, consumedAt: null, suspendedAt: null },
    ].map(row => [row.id, row])))
    const steps = await pool!.query<{ id: string; status: string; errorCode: string | null }>(
      `SELECT "id", "status", "errorCode" FROM "agent_steps" WHERE "id" = ANY($1::text[]) ORDER BY "id"`,
      [[interrupted.stepId, closed.stepId]])
    expect(new Map(steps.rows.map(row => [row.id, row]))).toEqual(new Map([
      { id: closed.stepId, status: "interrupted", errorCode: "root_budget_wait_closed" },
      { id: interrupted.stepId, status: "interrupted", errorCode: "root_budget_wait_interrupted" },
    ].map(row => [row.id, row])))
    const completionEvents = await pool!.query<{ idempotencyKey: string; status: string; errorCode: string }>(
      `SELECT "idempotencyKey", "payload"->>'status' AS "status", "payload"->>'errorCode' AS "errorCode"
        FROM "agent_events" WHERE "idempotencyKey" = ANY($1::text[]) ORDER BY "idempotencyKey"`,
      [[`turn:${closed.turnId}:event:step-completed:${closed.stepId}`, `turn:${interrupted.turnId}:event:step-completed:${interrupted.stepId}`]])
    expect(new Map(completionEvents.rows.map(row => [row.idempotencyKey, row]))).toEqual(new Map([
      { idempotencyKey: `turn:${closed.turnId}:event:step-completed:${closed.stepId}`, status: "interrupted", errorCode: "root_budget_wait_closed" },
      { idempotencyKey: `turn:${interrupted.turnId}:event:step-completed:${interrupted.stepId}`, status: "interrupted", errorCode: "root_budget_wait_interrupted" },
    ].map(row => [row.idempotencyKey, row])))
    const resumeEvents = await pool!.query(`SELECT "id" FROM "agent_events" WHERE "idempotencyKey" = ANY($1::text[])`,
      [[`root-budget-wait:${closed.waitId}:resumed`, `root-budget-wait:${interrupted.waitId}:resumed`]])
    const dispatchRows = await pool!.query(`SELECT "id" FROM "agent_outbox" WHERE "idempotencyKey" = ANY($1::text[])`,
      [[`turn-dispatch:${closed.turnId}`, `turn-dispatch:${interrupted.turnId}`]])
    expect(resumeEvents.rows).toEqual([])
    expect(dispatchRows.rows).toEqual([])
    const storedClosed = await pool!.query<{ childStatus: string }>(
      `SELECT "result"->'tasks'->0->>'status' AS "childStatus" FROM "agent_root_budget_waits" WHERE "id" = $1`, [closed.waitId])
    expect(storedClosed.rows).toEqual([{ childStatus: "queued" }])

    const endOfCycle = await restarted.claimPage(100)
    expect(endOfCycle).toMatchObject({ status: "empty", candidates: [] })
    expect(await restarted.acknowledgePage(endOfCycle!.leaseToken!)).toBe(true)
    const nextCycle = await restarted.claimPage(100)
    expect(nextCycle?.candidates.map(candidate => candidate.waitId)).toEqual([waiting.waitId])
    const stillWaiting = await resolveAsCandidate({ pool: pool as unknown as RootBudgetWaitPool,
      userId: waiting.userId, sessionId: waiting.sessionId, waitId: waiting.waitId, now: new Date(),
      expectedCandidate: nextCycle!.candidates[0] })
    expect(stillWaiting).toMatchObject({ status: "waiting", dispatched: false, outcome: null })
    expect(await restarted.completeCandidate(nextCycle!.leaseToken!, nextCycle!.candidates[0]!)).toBe(true)
    expect(await restarted.acknowledgePage(nextCycle!.leaseToken!)).toBe(true)
  })

  it("keeps waiting, ready, timed-out, and scope-conflict v1 Waits eligible on fresh pages", async () => {
    const waiting = await seed("one"), ready = await seed("two", "ready"), timedOut = await seed("z"), conflict = await seed("one")
    for (const [fixture, status, errorCode] of [[timedOut, "timed_out", null], [conflict, "scope_conflict", "root_budget_wait_scope_changed"]] as const) {
      const outcome = { protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId: fixture.waitId, status, errorCode,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(), targetTaskIds: [fixture.targetTaskId], matchedTaskIds: [],
        tasks: [{ taskId: fixture.targetTaskId, status: "queued", role: "scout", subtreeComplete: false,
          pendingDescendantCount: 1, resultSummary: null, failureReason: null }] }
      await pool!.query(`UPDATE "agent_root_budget_waits" SET "status" = $1, "errorCode" = $2, "resolvedAt" = clock_timestamp(),
        "result" = $3::jsonb, "updatedAt" = clock_timestamp() WHERE "id" = $4`,
      [status, errorCode, JSON.stringify(outcome), fixture.waitId])
    }
    const page = await discovery.claimPage(100)
    expect(new Set(page?.candidates.map(candidate => candidate.waitId))).toEqual(new Set([waiting.waitId, ready.waitId, timedOut.waitId, conflict.waitId]))
    expect(page?.candidates.every(candidate => candidate.delivery === "fresh" && candidate.protocolVersion === 1)).toBe(true)
    for (const candidate of page!.candidates) expect(await discovery.completeCandidate(page!.leaseToken!, candidate)).toBe(true)
    expect(await discovery.acknowledgePage(page!.leaseToken!)).toBe(true)
  })

  it("retains an unknown terminal protocol in the durable retry queue without calling the v1 resolver", async () => {
    const fixture = await seed("one")
    const constraint = await pool!.query<{ definition: string }>(`SELECT pg_catalog.pg_get_constraintdef(oid) AS definition
      FROM pg_catalog.pg_constraint WHERE conrelid = 'public.agent_root_budget_waits'::regclass
        AND conname = 'agent_root_budget_waits_protocol_check'`)
    expect(constraint.rows).toHaveLength(1)
    await pool!.query(`ALTER TABLE public.agent_root_budget_waits DROP CONSTRAINT "agent_root_budget_waits_protocol_check"`)
    try {
      await pool!.query(`UPDATE public.agent_root_budget_waits SET "protocolVersion" = 2, "status" = 'closed',
        "resolvedAt" = clock_timestamp(), "result" = jsonb_build_object('status', 'closed'), "updatedAt" = clock_timestamp()
        WHERE "id" = $1`, [fixture.waitId])
      const resolve = vi.fn(async () => ({ waitId: fixture.waitId, status: "ready" as const, outcome: null, dispatched: false }))
      const result = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
        { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
      expect(result).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_unsupported_protocol", scanned: 1, failed: 1 })
      expect(resolve).not.toHaveBeenCalled()
      const stored = await pool!.query<{ protocol_version: number; failure_category: string }>(
        `SELECT protocol_version, failure_category FROM root_wait_discovery.retry_queue WHERE wait_id = $1`, [fixture.waitId])
      expect(stored.rows).toEqual([{ protocol_version: 2, failure_category: "unsupported_protocol" }])
    } finally {
      await pool!.query(`UPDATE public.agent_root_budget_waits SET "protocolVersion" = 1, "status" = 'waiting', "resolvedAt" = NULL,
        "result" = NULL, "matchedTaskIds" = '[]'::jsonb, "errorCode" = NULL WHERE "id" = $1`, [fixture.waitId])
      await pool!.query(`ALTER TABLE public.agent_root_budget_waits ADD CONSTRAINT "agent_root_budget_waits_protocol_check" ${constraint.rows[0]!.definition}`)
    }
    const retained = await pool!.query(`SELECT protocol_version FROM root_wait_discovery.retry_queue WHERE wait_id = $1`, [fixture.waitId])
    expect(retained.rows).toEqual([{ protocol_version: 2 }])
  })

  it("reports retry-capacity pressure without leaving an unacknowledgeable fresh page", async () => {
    const fixture = await seed("one")
    await pool!.query(`INSERT INTO root_wait_discovery.retry_queue
      (wait_id, discovery_sequence, user_id, session_id, turn_id, root_task_id, step_id, protocol_version, failure_category, attempt_count,
        created_at, next_attempt_at, last_deferred_page_id)
      SELECT 'capacity-' || value, value::bigint, 'synthetic-user', 'synthetic-session', 'synthetic-turn-' || value, 'synthetic-root',
        'synthetic-step-' || value, 1, 'resolver_error', 1, clock_timestamp(), clock_timestamp(), pg_catalog.gen_random_uuid()
      FROM generate_series(1, 10000) AS value`)
    const resolve = async ({ waitId }: { waitId: string }) => {
      if (waitId.startsWith("capacity-")) throw new Error("synthetic retry failure")
      throw new Error("unexpected fresh candidate")
    }
    const result = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
    expect(result).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_retry_capacity_exhausted", scanned: 1, failed: 1 })
    const state = await pool!.query<{ after_sequence: string | null; pending_page_id: string | null }>(
      `SELECT after_sequence::text, pending_page_id FROM root_wait_discovery.scan_state WHERE id`)
    expect(state.rows).toEqual([{ after_sequence: null, pending_page_id: null }])
    const pending = await pool!.query<{ wait_id: string }>(`SELECT wait_id FROM root_wait_discovery.pending_candidates
      WHERE wait_id = $1`, [fixture.waitId])
    expect(pending.rows).toEqual([])
    const freshStillEligible = await pool!.query<{ id: string }>(`SELECT "id" FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
    expect(freshStillEligible.rows).toEqual([{ id: fixture.waitId }])
    const count = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM root_wait_discovery.retry_queue`)
    expect(count.rows).toEqual([{ count: "10000" }])
    const second = await reconcileRootBudgetWaits(pool as unknown as RootBudgetWaitPool,
      { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
    expect(second).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_retry_capacity_exhausted" })
    const stillEligible = await pool!.query<{ id: string }>(`SELECT "id" FROM public.agent_root_budget_waits WHERE "id" = $1`, [fixture.waitId])
    expect(stillEligible.rows).toEqual([{ id: fixture.waitId }])
  })

  it("reserves capacity for all fresh identities in a persisted lease across scanner reclaim", async () => {
    const fixtures = [await seed("one"), await seed("two"), await seed("z")]
    await pool!.query(`INSERT INTO root_wait_discovery.retry_queue
      (wait_id, discovery_sequence, user_id, session_id, turn_id, root_task_id, step_id, protocol_version, failure_category, attempt_count,
        created_at, next_attempt_at, last_deferred_page_id)
      SELECT 'reserved-capacity-' || value, value::bigint, 'synthetic-user', 'synthetic-session', 'synthetic-turn-' || value, 'synthetic-root',
        'synthetic-step-' || value, 1, 'resolver_error', 1, clock_timestamp() - INTERVAL '1 day', clock_timestamp(), pg_catalog.gen_random_uuid()
      FROM generate_series(1, 9999) AS value`)

    const first = await discovery.claimPage(4)
    expect(first?.status).toBe("claimed")
    expect(first?.capacityLimited).toBe(true)
    expect(first?.candidates).toHaveLength(2)
    const retry = first!.candidates.find(candidate => candidate.delivery === "retry")!
    const fresh = first!.candidates.find(candidate => candidate.delivery === "fresh")!
    expect(fresh.waitId).toBe(fixtures[0]!.waitId)
    expect(first!.candidates.filter(candidate => candidate.delivery === "fresh")).toHaveLength(1)
    expect(await discovery.deferCandidate(first!.leaseToken!, retry, "resolver_uncertain")).toBe(true)

    await pool!.query(`UPDATE root_wait_discovery.scan_state SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id`)
    const restarted = postgresRootBudgetWaitDiscovery(scannerPool!, candidatePool!)
    const reclaimed = await restarted.claimPage(4)
    expect(reclaimed).toMatchObject({ status: "claimed", capacityLimited: true, candidates: [fresh] })
    expect(await discovery.acknowledgePage(first!.leaseToken!)).toBe(false)
    expect(await restarted.deferCandidate(reclaimed!.leaseToken!, fresh, "resolver_uncertain")).toBe(true)
    expect(await restarted.acknowledgePage(reclaimed!.leaseToken!)).toBe(true)

    const count = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM root_wait_discovery.retry_queue`)
    expect(count.rows).toEqual([{ count: "10000" }])
    const pending = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM root_wait_discovery.pending_candidates`)
    expect(pending.rows).toEqual([{ count: "0" }])
    const laterFresh = await pool!.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.agent_root_budget_waits AS wait
      WHERE wait."id" = ANY($1::text[]) AND wait."id" <> $2
        AND NOT EXISTS (SELECT 1 FROM root_wait_discovery.retry_queue AS retry WHERE retry.wait_id = wait."id")`,
    [fixtures.map(fixture => fixture.waitId), fresh.waitId])
    expect(laterFresh.rows).toEqual([{ count: "2" }])

    const next = await restarted.claimPage(4)
    expect(next?.capacityLimited).toBe(true)
    expect(next?.candidates.length).toBeGreaterThan(0)
    expect(next?.candidates.every(candidate => candidate.delivery === "retry")).toBe(true)
    for (const candidate of next!.candidates) expect(await restarted.deferCandidate(next!.leaseToken!, candidate, "resolver_uncertain")).toBe(true)
    expect(await restarted.acknowledgePage(next!.leaseToken!)).toBe(true)
  })
})

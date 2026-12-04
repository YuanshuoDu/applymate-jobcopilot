import type pg from "pg"

type Client = Pick<pg.PoolClient, "query">
export type CanonicalRuntimeRoleScope = Readonly<{ workerRole: string; ownerRole: string; userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type Grant = Readonly<{ table: string; predicate: string; writePredicate?: string; select?: readonly string[]; insert?: readonly string[]; update?: readonly string[]; lockOnly?: boolean; owner?: boolean }>
const fixedUrl = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const q = (name: string) => `"${name}"`
const columns = (values: readonly string[]) => values.map(q).join(", ")
function guard(scope: CanonicalRuntimeRoleScope): void {
  if (process.env.AGENT_RUNTIME_PG_TEST_URL !== fixedUrl || process.env.DATABASE_URL !== fixedUrl
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") throw new Error("canonical_runtime_role_guard")
  const match = /^oefcw_([a-z0-9]{1,24})$/.exec(scope.workerRole), ids = [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId]
  if (!match || scope.ownerRole !== `oefco_${match[1]}` || new Set(ids).size !== 4
    || ids.some(id => !/^[A-Za-z0-9._:-]{1,96}$/.test(id) || !id.startsWith(`oefc-${match[1]}-`) || id.length <= `oefc-${match[1]}-`.length)) throw new Error("canonical_runtime_role_scope")
}
function grants(scope: CanonicalRuntimeRoleScope): Grant[] {
  const { userId: u, sessionId: s, turnId: t, rootTaskId: r } = scope
  const tenant = `NULLIF(current_setting('app.user_id', true), '') = '${u}'`
  const session = `"sessionId"='${s}' AND "turnId"='${t}' AND ${tenant}`
  const owner = `"userId"='${u}' AND ${tenant}`
  return [
    { table: "agent_sessions", select: ["id","userId","status","eventSequence"], predicate: `"id"='${s}' AND ${owner}`, update: ["eventSequence"], owner: true },
    { table: "agent_turns", select: ["id","sessionId","userId","rootTaskId","source","executionMode","input","status","leaseOwnerId","leaseVersion","leaseStartedAt","leaseExpiresAt"], predicate: `"id"='${t}' AND "sessionId"='${s}' AND ${owner}`, update: ["id"], lockOnly: true, owner: true },
    { table: "sub_agent_tasks", predicate: `"sessionId"='${s}' AND "turnId"='${t}' AND "rootTaskId"='${r}' AND ${tenant}`, update: ["id"], lockOnly: true, owner: true },
    { table: "agent_steps", select: ["id","sessionId","turnId","taskId","ordinal","attempt","status","finishReason","errorCode","inputThroughSequence","consumedInputIds","modelProfileSnapshot","inputTokens","outputTokens","estimatedCostUsd","startedAt","completedAt","providerResponseId","providerConversationId"], predicate: `${session} AND ("taskId"='${r}' OR "taskId" IS NULL)`, writePredicate: `${session} AND "taskId"='${r}'`, insert: ["id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence","consumedInputIds","modelProfileSnapshot","startedAt"], update: ["inputThroughSequence","consumedInputIds"], owner: true },
    { table: "agent_items", select: ["id","sessionId","turnId","stepId","taskId","type","status","phase","revision","content","createdAt","completedAt"], predicate: session },
    { table: "agent_inputs", select: ["id","sessionId","targetTurnId","userId","clientMessageId","delivery","status","content","acceptedSequence","consumedByStepId","consumedAt","cancelledAt","createdAt"], predicate: `"sessionId"='${s}' AND "targetTurnId"='${t}' AND ${owner}`, update: ["status","consumedByStepId","consumedAt"] },
    { table: "agent_events", select: ["id","sessionId","turnId","itemId","taskId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload","createdAt"], predicate: session, insert: ["id","sessionId","turnId","itemId","taskId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload"], update: ["id"], lockOnly: true, owner: true },
    { table: "agent_outbox", select: ["id","topic","aggregateId","idempotencyKey","payload"], predicate: `"aggregateId"='${s}' AND ${tenant}`, insert: ["id","topic","aggregateId","idempotencyKey","payload"], update: ["id"], lockOnly: true, owner: true },
    { table: "agent_wait_conditions", select: ["id","userId","sessionId","turnId","parentTaskId","stepId","status","consumedAt"], predicate: `"sessionId"='${s}' AND ${owner}` },
    { table: "agent_approvals", select: ["id","sessionId","turnId","userId","status","taskId","consumedAt"], predicate: `"sessionId"='${s}' AND ${owner}` },
  ]
}
async function verifyAdmin(client: Client): Promise<void> {
  const result = await client.query<{ valid: boolean }>(`SELECT current_database()='applymate_agent_brain_ci' AND current_user='postgres'
    AND session_user='postgres' AND inet_server_port()=5432 AND inet_server_addr()='127.0.0.1'::inet AS valid`)
  if (result.rows.length !== 1 || result.rows[0]?.valid !== true) throw new Error("canonical_runtime_role_database")
}
/** Test-only scoped role installation; caller owns a guarded disposable admin client. */
export async function installCanonicalRuntimeRole(client: Client, scope: CanonicalRuntimeRoleScope) {
  guard(scope)
  const list = grants(scope), enabled: string[] = [], originals: Array<{ table: string; forced: boolean; names: string[] }> = [], policies: Array<{ table: string; name: string }> = []
  const roles = [scope.workerRole, scope.ownerRole], suffix = scope.workerRole.slice("oefcw_".length)
  await client.query("BEGIN"); let sent = false
  try {
    await verifyAdmin(client)
    for (const grant of list) {
      const rel = `public.${q(grant.table)}`
      const state = await client.query<{ active: boolean; forced: boolean; names: string[] }>(`SELECT relrowsecurity AS active, relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid=pg_class.oid ORDER BY polname) AS names FROM pg_class WHERE oid=$1::regclass`, [rel])
      if (state.rows.length !== 1 || typeof state.rows[0]?.active !== "boolean" || typeof state.rows[0]?.forced !== "boolean" || !Array.isArray(state.rows[0]?.names)) throw new Error("canonical_runtime_role_rls_state")
      if (!state.rows[0].active && (state.rows[0].forced || state.rows[0].names.length !== 0)) throw new Error("canonical_runtime_role_dormant_policy")
      originals.push({ table: rel, forced: state.rows[0].forced, names: state.rows[0].names })
      if (!state.rows[0].active) { await client.query(`ALTER TABLE ${rel} ENABLE ROW LEVEL SECURITY`); enabled.push(rel) }
      for (const role of roles) {
        if (role === scope.ownerRole && !grant.owner) continue
        const worker = role === scope.workerRole
        if (worker) {
          await client.query(`GRANT SELECT${grant.select ? ` (${columns(grant.select)})` : ""} ON ${rel} TO ${q(role)}`)
          if (grant.insert) await client.query(`GRANT INSERT (${columns(grant.insert)}) ON ${rel} TO ${q(role)}`)
          if (grant.update) await client.query(`GRANT UPDATE (${columns(grant.update)}) ON ${rel} TO ${q(role)}`)
        }
        const add = async (command: string, mode: string, check?: string) => {
          const name = `oefcr_${suffix}_${policies.length}`
          const clauses = command === "INSERT" ? `WITH CHECK (${grant.writePredicate ?? grant.predicate})` : `USING (${grant.predicate})${check === undefined ? "" : ` WITH CHECK (${check})`}`
          await client.query(`CREATE POLICY ${q(name)} ON ${rel} AS ${mode} FOR ${command} TO ${q(role)} ${clauses}`)
          policies.push({ table: rel, name })
        }
        for (const mode of ["PERMISSIVE", "RESTRICTIVE"]) await add("SELECT", mode)
        if (worker && grant.insert) for (const mode of ["PERMISSIVE", "RESTRICTIVE"]) await add("INSERT", mode)
        if ((!worker && grant.owner) || (worker && grant.update)) {
          for (const mode of ["PERMISSIVE", "RESTRICTIVE"]) await add("UPDATE", mode, !worker || grant.lockOnly ? "false" : (grant.writePredicate ?? grant.predicate))
        }
      }
    }
    sent = true; if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("canonical_runtime_role_commit_unconfirmed")
  } catch (error: unknown) { if (!sent) await client.query("ROLLBACK").catch(() => undefined); throw error }
  return Object.freeze({ async dispose(admin: Client) {
    guard(scope); await admin.query("BEGIN"); let commitSent = false
    try {
      await verifyAdmin(admin)
      for (const original of originals) {
        await admin.query(`LOCK TABLE ${original.table} IN ACCESS EXCLUSIVE MODE`)
        const state = await admin.query<{ active: boolean; forced: boolean; names: string[] }>(`SELECT relrowsecurity AS active, relforcerowsecurity AS forced,
          ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid=pg_class.oid ORDER BY polname) AS names FROM pg_class WHERE oid=$1::regclass`, [original.table])
        const names = [...original.names, ...policies.filter(policy => policy.table === original.table).map(policy => policy.name)].sort()
        if (state.rows.length !== 1 || state.rows[0]?.active !== true || state.rows[0]?.forced !== original.forced
          || !Array.isArray(state.rows[0]?.names) || JSON.stringify(state.rows[0].names) !== JSON.stringify(names)) throw new Error("canonical_runtime_role_rls_drift")
      }
      for (const policy of [...policies].reverse()) await admin.query(`DROP POLICY ${q(policy.name)} ON ${policy.table}`)
      for (const rel of [...enabled].reverse()) await admin.query(`ALTER TABLE ${rel} DISABLE ROW LEVEL SECURITY`)
      for (const grant of [...list].reverse()) {
        const rel = `public.${q(grant.table)}`
        if (grant.update) await admin.query(`REVOKE UPDATE (${columns(grant.update)}) ON ${rel} FROM ${q(scope.workerRole)}`)
        if (grant.insert) await admin.query(`REVOKE INSERT (${columns(grant.insert)}) ON ${rel} FROM ${q(scope.workerRole)}`)
        await admin.query(`REVOKE SELECT${grant.select ? ` (${columns(grant.select)})` : ""} ON ${rel} FROM ${q(scope.workerRole)}`)
      }
      commitSent = true; if ((await admin.query("COMMIT")).command !== "COMMIT") throw new Error("canonical_runtime_role_cleanup_unconfirmed")
    } catch (error: unknown) { if (!commitSent) await admin.query("ROLLBACK").catch(() => undefined); throw error }
  } })
}

/** Check the actual borrowed transaction, not merely the role name supplied by the fixture. */
export async function assertCanonicalRuntimeRole(client: Client, scope: CanonicalRuntimeRoleScope, role: "worker" | "owner" = "worker"): Promise<void> {
  guard(scope)
  const tables = grants(scope).filter(g => role === "worker" || g.owner).map(g => `public.${q(g.table)}`)
  const result = await client.query<{ valid: boolean }>(`SELECT current_user::text=$1 AND current_role::text=$1 AND current_setting('app.user_id',true)=$2
    AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper AND NOT rolbypassrls)
    AND (SELECT bool_and(row_security_active(rel::regclass)) FROM unnest($3::text[]) AS rel) AS valid`, [role === "worker" ? scope.workerRole : scope.ownerRole, scope.userId, tables])
  if (result.rows.length !== 1 || result.rows[0]?.valid !== true) throw new Error("canonical_runtime_role_unconfirmed")
}

import type pg from "pg"
import { installCanonicalEffectSql } from "./turn-orphan-model-effect-canonical-sql.pg.fixture.js"

type Client = Pick<pg.PoolClient, "query">
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; secret: string }>
const FIXED_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
function requireDisposable(): void {
  if (process.env.AGENT_RUNTIME_PG_TEST_URL !== FIXED_URL || process.env.DATABASE_URL !== FIXED_URL
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") {
    throw new Error("canonical_effect_fixture_requires_disposable_database")
  }
}
function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && /^[A-Za-z0-9._:-]+$/.test(value)
}
export function canonicalEffectAuthorityNames(suffix: string) {
  if (!/^[a-z0-9]{1,24}$/.test(suffix)) throw new Error("canonical_effect_fixture_suffix_invalid")
  return Object.freeze({ schema: `oefc_${suffix}`, ownerRole: `oefco_${suffix}`, workerRole: `oefcw_${suffix}`,
    webRole: `oefca_${suffix}`, trigger: `oefct_${suffix}`, outboxTrigger: `oefcoxt_${suffix}` })
}
/** Test-only: requires the exact disposable CI database guard; it never creates canonical rows. */
export async function createCanonicalEffectAuthorityFixture(client: Client, suffix: string, scope: Scope) {
  const n = canonicalEffectAuthorityNames(suffix)
  if (!scope || ![scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId].every(value => validId(value)
    && value.startsWith(`oefc-${suffix}-`) && value.length > `oefc-${suffix}-`.length)
    || new Set([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId]).size !== 4
    || typeof scope.secret !== "string" || !/^[a-f0-9]{64}$/.test(scope.secret)) throw new Error("canonical_effect_fixture_scope_invalid")
  requireDisposable()
  const schema = `"${n.schema}"`, owner = `"${n.ownerRole}"`, worker = `"${n.workerRole}"`, web = `"${n.webRole}"`
  const trigger = `"${n.trigger}"`, outboxTrigger = `"${n.outboxTrigger}"`, f = (name: string) => `${schema}."${name}"`
  await client.query("BEGIN")
  let commitSent = false
  try {
    await client.query(`CREATE ROLE ${owner} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE ${worker} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE ${web} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
      CREATE SCHEMA ${schema} AUTHORIZATION ${owner}`)
    await client.query(`CREATE TABLE ${f("config")} (user_id text NOT NULL, session_id text NOT NULL, turn_id text NOT NULL, root_id text NOT NULL);
      CREATE TABLE ${f("secret")} (secret text NOT NULL);
      CREATE TABLE ${f("witness")} (event_id text PRIMARY KEY, xid text NOT NULL);
      CREATE TABLE ${f("outbox_witness")} (outbox_id text PRIMARY KEY, xid text NOT NULL);
      CREATE TABLE ${f("proof")} (step_id text PRIMARY KEY, start_id text UNIQUE NOT NULL, user_id text NOT NULL,
        session_id text NOT NULL, turn_id text NOT NULL, root_id text NOT NULL, lease_owner text NOT NULL,
        lease_version integer NOT NULL CHECK(lease_version > 0), lease_started_at timestamptz NOT NULL,
        state text NOT NULL CHECK(state IN ('eligible','effect_seen')))`)
    await client.query(`INSERT INTO ${f("config")} (user_id,session_id,turn_id,root_id) VALUES ($1,$2,$3,$4)`,
      [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId])
    await client.query(`INSERT INTO ${f("secret")} (secret) VALUES ($1)`, [scope.secret])
    await client.query(`GRANT USAGE ON SCHEMA public TO ${owner};
      GRANT SELECT ON public."agent_sessions", public."agent_turns", public."sub_agent_tasks", public."agent_steps",
        public."agent_events", public."agent_outbox" TO ${owner};
      GRANT UPDATE ("id") ON public."agent_sessions", public."agent_turns", public."sub_agent_tasks", public."agent_steps",
        public."agent_events", public."agent_outbox" TO ${owner}`)
    await client.query(`CREATE FUNCTION ${f("record_insert")}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, ${schema} AS $body$
      BEGIN
        IF NEW."type"='model.started' AND NEW."actor"='orchestrator' AND NEW."itemId" IS NULL
          AND NEW."correlationId" IS NOT NULL AND NEW."idempotencyKey" = 'turn:' || NEW."turnId" || ':event:model-started:' || NEW."correlationId"
          AND EXISTS (SELECT 1 FROM ${f("config")} AS cfg
            JOIN public."agent_sessions" AS session ON session."id"=cfg.session_id AND session."userId"=cfg.user_id
            JOIN public."agent_turns" AS turn ON turn."id"=cfg.turn_id AND turn."sessionId"=session."id"
              AND turn."userId"=cfg.user_id AND turn."rootTaskId"=cfg.root_id
            WHERE cfg.user_id=current_setting('app.user_id',true) AND NEW."sessionId"=cfg.session_id
              AND NEW."turnId"=cfg.turn_id AND NEW."taskId"=cfg.root_id)
        THEN INSERT INTO ${f("witness")} (event_id,xid) VALUES (NEW."id",pg_current_xact_id()::text) ON CONFLICT DO NOTHING; END IF;
        RETURN NEW;
      END $body$;
      ALTER FUNCTION ${f("record_insert")}() OWNER TO ${owner};
      CREATE TRIGGER ${trigger} AFTER INSERT ON public."agent_events" FOR EACH ROW EXECUTE FUNCTION ${f("record_insert")}()`)
    await client.query(`CREATE FUNCTION ${f("record_outbox_insert")}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, ${schema} AS $body$
      BEGIN
        IF NEW."topic"='agent.turn.orphan_model_start' AND
          (CASE WHEN jsonb_typeof(NEW."payload")='object' THEN
            (SELECT count(*)=12 FROM jsonb_object_keys(NEW."payload")) AND NEW."payload" ?& ARRAY[
              'schemaVersion','userId','sessionId','turnId','rootTaskId','rootAttempt','stepId','modelStartedEventId',
              'leaseOwnerId','leaseVersion','leaseStartedAt','mac'] ELSE false END)
          AND EXISTS (SELECT 1 FROM ${f("config")} AS cfg
            WHERE cfg.user_id=current_setting('app.user_id',true) AND NEW."aggregateId"=cfg.session_id
              AND NEW."payload"->>'userId'=cfg.user_id AND NEW."payload"->>'sessionId'=cfg.session_id
              AND NEW."payload"->>'turnId'=cfg.turn_id AND NEW."payload"->>'rootTaskId'=cfg.root_id)
        THEN INSERT INTO ${f("outbox_witness")} (outbox_id,xid) VALUES (NEW."id",pg_current_xact_id()::text) ON CONFLICT DO NOTHING; END IF;
        RETURN NEW;
      END $body$;
      ALTER FUNCTION ${f("record_outbox_insert")}() OWNER TO ${owner};
      CREATE TRIGGER ${outboxTrigger} AFTER INSERT ON public."agent_outbox" FOR EACH ROW EXECUTE FUNCTION ${f("record_outbox_insert")}()`)
    for (const table of ["config", "secret", "witness", "outbox_witness", "proof"]) await client.query(`ALTER TABLE ${f(table)} OWNER TO ${owner}`)
    await installCanonicalEffectSql(client, { schema: n.schema, ownerRole: n.ownerRole, workerRole: n.workerRole,
      userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId })
    await client.query(`REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC;
      REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM PUBLIC, ${worker}, ${web};
      REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${schema} FROM PUBLIC, ${worker}, ${web};
      GRANT USAGE ON SCHEMA ${schema} TO ${worker};
      GRANT EXECUTE ON FUNCTION ${f("register")}(text,text,text,text,text,text,text,integer,timestamptz,bytea),
        ${f("close")}(text,text,text,text,text,text,text,integer,timestamptz,bytea) TO ${worker}`)
    commitSent = true
    const result = await client.query("COMMIT")
    if (result.command !== "COMMIT") throw new Error("canonical_effect_fixture_commit_unconfirmed")
  } catch (error: unknown) {
    if (!commitSent) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  }
  return Object.freeze({ ...n, async dispose(admin: Client) {
    requireDisposable()
    await admin.query("BEGIN")
    let sent = false
    try {
      await admin.query(`DROP TRIGGER ${trigger} ON public."agent_events"`)
      await admin.query(`DROP TRIGGER ${outboxTrigger} ON public."agent_outbox"`)
      await admin.query(`DROP SCHEMA ${schema} CASCADE`)
      for (const role of [web, worker, owner]) { await admin.query(`DROP OWNED BY ${role}`); await admin.query(`DROP ROLE ${role}`) }
      sent = true
      const result = await admin.query("COMMIT")
      if (result.command !== "COMMIT") throw new Error("canonical_effect_fixture_cleanup_unconfirmed")
    } catch (error: unknown) { if (!sent) await admin.query("ROLLBACK").catch(() => undefined); throw error }
  } })
}

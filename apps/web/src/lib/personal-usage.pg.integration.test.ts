import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PrismaClient } from '@prisma/client'
import { readPersonalUsage } from './personal-usage'

vi.mock('@/lib/entitlements', () => ({ getEffectiveEntitlements: vi.fn(async () => ({ limits: { ai_credits: null } })) }))
import { admitAiUsage, settleAiUsage, startAiUsage, type UsageAdmissionInput, type UsageBrokerDatabase, type UsageBrokerQuery } from './agent/control-plane/usage-broker'

function disposableUrl(): string | null {
  const value = process.env.PERSONAL_USAGE_PG_TEST_URL
  if (!value) {
    if (process.env.PERSONAL_USAGE_PG_TEST_REQUIRED === 'true') throw new Error('A disposable PostgreSQL instance is required')
    return null
  }
  const url = new URL(value)
  if (process.env.PERSONAL_USAGE_PG_TEST_DISPOSABLE !== 'true' ||
    url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' ||
    url.username !== 'postgres' || url.pathname !== '/personal_usage_disposable' ||
    url.search || url.hash) throw new Error('Only the designated loopback disposable database is allowed')
  return value
}

const databaseUrl = disposableUrl()
const describePg = databaseUrl ? describe : describe.skip
const role = 'usage_reader_' + randomUUID().replaceAll('-', '')
let db: PrismaClient
let candidateCreated = false

function sqlStatements(sql: string): string[] {
  const withoutLineComments = sql.replace(/--[^\r\n]*/g, "")
  return withoutLineComments.match(/\s*DO\s+\$\$[\s\S]*?\$\$;|\s*[^;]+;/g)?.map(statement => statement.trim()).filter(Boolean) ?? []
}

describe('migration fixture SQL statements', () => {
  it('ignores semicolons inside line comments', () => {
    expect(sqlStatements('-- migration comment; still a comment\nALTER TABLE example ADD COLUMN value text;'))
      .toEqual(['ALTER TABLE example ADD COLUMN value text;'])
  })

  it('keeps the observation migration DDL intact after stripping comments', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261205183000_agent_model_usage_observation/migration.sql'), 'utf8')
    const statements = sqlStatements(sql)
    expect(statements).toHaveLength(2)
    expect(statements[0]).toMatch(/^ALTER TABLE "ai_usage_events"/)
    expect(statements[1]).toMatch(/^DO \$\$/)
    expect(statements.join('\n')).not.toContain('legacy aggregates treat numeric zero as known')
  })
})

describePg('personal usage with disposable PostgreSQL', () => {
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: databaseUrl! } } })
    await db.$connect()
    await db.$executeRawUnsafe('CREATE ROLE "' + role + '" NOLOGIN')
    const candidate = await db.$queryRawUnsafe<Array<{ exists: boolean }>>("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') AS exists")
    if (!candidate[0].exists) { await db.$executeRawUnsafe('CREATE ROLE applymate_candidate NOLOGIN'); candidateCreated = true }
  })
  afterAll(async () => {
    if (!db) return
    await db.$executeRawUnsafe('DROP ROLE IF EXISTS "' + role + '"')
    if (candidateCreated) await db.$executeRawUnsafe('DROP ROLE applymate_candidate')
    await db.$disconnect()
  })

  it('reconciles 7/30 UTC day buckets, owner filtering, RLS and excluded records in a non-UTC session', async () => {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'Asia/Tokyo'")
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE ai_usage_events (
        id text primary key, user_id text, feature_key text not null, provider text not null, model text not null,
        runtime text not null, status text not null, input_tokens integer not null, output_tokens integer not null,
        created_at timestamp(3) not null
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`INSERT INTO ai_usage_events VALUES
        ('start', 'owner-a', 'coverLetter', 'openai', 'shared', 'web', 'success', 100, 20, '2026-10-22 00:00:00'),
        ('inside', 'owner-a', 'autoApply', 'other', 'shared', 'worker', 'error', 50, 5, '2026-10-28 11:59:59'),
        ('before', 'owner-a', 'embedding', 'openai', 'embed', 'web', 'success', 3, 0, '2026-10-21 23:59:59'),
        ('end', 'owner-a', 'coverLetter', 'openai', 'shared', 'web', 'success', 9, 9, '2026-10-28 12:00:00'),
        ('other-user', 'owner-b', 'coverLetter', 'openai', 'shared', 'web', 'success', 999, 999, '2026-10-24 00:00:00'),
        ('reserved', 'owner-a', 'autoApply', 'other', 'shared', 'worker', 'reserved', 99, 99, '2026-10-24 00:00:00'),
        ('released', 'owner-a', 'autoApply', 'other', 'shared', 'worker', 'released', 99, 99, '2026-10-24 00:00:00'),
        ('admin', 'owner-a', 'providerTest', 'openai', 'models-catalog', 'admin', 'success', 0, 0, '2026-10-24 00:00:00'),
        ('admin-model', 'owner-a', 'agent', 'openai', 'admin-model', 'admin', 'success', 7, 3, '2026-10-24 00:00:00'),
        ('legacy-probe', 'owner-a', 'providerTest', 'openai', 'models-catalog', 'unknown', 'error', 0, 0, '2026-10-24 00:00:00')
      `)
      await tx.$executeRawUnsafe('ALTER TABLE ai_usage_events ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe("CREATE POLICY usage_owner ON ai_usage_events USING (user_id = current_setting('app.user_id', true))")
      await tx.$executeRawUnsafe('GRANT SELECT ON ai_usage_events TO "' + role + '"')
      await tx.$executeRawUnsafe('SET LOCAL ROLE "' + role + '"')
      await tx.$executeRawUnsafe("SELECT set_config('app.user_id', 'owner-a', true)")
      const now = new Date('2026-10-28T12:00:00.000Z')
      const week = await readPersonalUsage(tx, 'owner-a', 7, now)
      expect(week.summary).toEqual({ calls: 3, inputTokens: 157, outputTokens: 28, totalTokens: 185 })
      expect(week.daily).toHaveLength(7)
      expect(week.daily[0]).toMatchObject({ date: '2026-10-22', calls: 1, totalTokens: 120 })
      expect(week.daily[6]).toMatchObject({ date: '2026-10-28', calls: 1, totalTokens: 55 })
      expect(week.models).toHaveLength(3)
      expect((await readPersonalUsage(tx, 'owner-b', 7, now)).summary.calls).toBe(0)
      const month = await readPersonalUsage(tx, 'owner-a', 30, now)
      expect(month.summary).toEqual({ calls: 4, inputTokens: 160, outputTokens: 28, totalTokens: 188 })
    }, { timeout: 30_000 })
  })
  it('applies the actual tenant migration without exposing or modifying another owner', async () => {
    const migration = readFileSync(join(process.cwd(), 'prisma/migrations/20261028220000_secure_personal_ai_usage/migration.sql'), 'utf8')
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE ai_usage_events (
        id text primary key, user_id text, feature_key text not null, provider text not null, model text not null,
        runtime text not null, status text not null, input_tokens integer not null, output_tokens integer not null,
        created_at timestamp(3) not null
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe('ALTER TABLE ai_usage_events ADD COLUMN estimated_cost_usd double precision NOT NULL DEFAULT 0, ADD COLUMN error_code text')
      await tx.$executeRawUnsafe(migration)
      await tx.$executeRawUnsafe(`INSERT INTO ai_usage_events VALUES
        ('a','owner-a','agent','x','m','web','success',1,2,CURRENT_TIMESTAMP),
        ('b','owner-b','agent','x','m','worker','success',3,4,CURRENT_TIMESTAMP),
        ('system',NULL,'agent','x','m','admin','success',0,0,CURRENT_TIMESTAMP)`)
      // Owner bypass remains available to trusted workers and admin operations.
      expect((await tx.$queryRawUnsafe<Array<{count: bigint}>>('SELECT count(*) AS count FROM ai_usage_events'))[0].count).toBe(BigInt(3))
      await tx.$executeRawUnsafe('SET LOCAL ROLE applymate_candidate')
      expect((await tx.$queryRawUnsafe<Array<{count: bigint}>>('SELECT count(*) AS count FROM ai_usage_events'))[0].count).toBe(BigInt(0))
      await tx.$executeRawUnsafe("SELECT set_config('app.user_id','owner-a',true)")
      expect((await tx.$queryRawUnsafe<Array<{id: string}>>('SELECT id FROM ai_usage_events')).map(row => row.id)).toEqual(['a'])
      await tx.$executeRawUnsafe("INSERT INTO ai_usage_events VALUES ('a2','owner-a','agent','x','m','web','success',1,2,CURRENT_TIMESTAMP)")
      expect(await tx.$executeRawUnsafe("UPDATE ai_usage_events SET status='error' WHERE id='a2'")).toBe(1)
      expect(await tx.$executeRawUnsafe("UPDATE ai_usage_events SET status='error' WHERE id='b'")).toBe(0)
      for (const sql of [
        "INSERT INTO ai_usage_events VALUES ('b2','owner-b','agent','x','m','web','success',0,0,CURRENT_TIMESTAMP)",
        "INSERT INTO ai_usage_events VALUES ('null2',NULL,'agent','x','m','web','success',0,0,CURRENT_TIMESTAMP)",
        "UPDATE ai_usage_events SET user_id='owner-b' WHERE id='a2'",
        "DELETE FROM ai_usage_events WHERE id='a2'",
      ]) {
        await tx.$executeRawUnsafe('SAVEPOINT rejected')
        await expect(tx.$executeRawUnsafe(sql)).rejects.toThrow()
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT rejected')
      }
      await tx.$executeRawUnsafe('RESET ROLE')
      expect((await tx.$queryRawUnsafe<Array<{status:string}>>("SELECT status FROM ai_usage_events WHERE id='b'"))[0].status).toBe('success')
    }, { timeout: 30_000 })
  }, 40_000)

  it('adds nullable observations while keeping legacy numeric columns required and distinct from JSON null', async () => {
    const usageMigration = readFileSync(join(process.cwd(), 'prisma/migrations/20261205183000_agent_model_usage_observation/migration.sql'), 'utf8')
    const stepMigration = readFileSync(join(process.cwd(), 'prisma/migrations/20261206001000_agent_step_usage_observation/migration.sql'), 'utf8')
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE ai_usage_events (
        id text primary key, input_tokens integer NOT NULL DEFAULT 0,
        output_tokens integer NOT NULL DEFAULT 0, estimated_cost_usd double precision NOT NULL DEFAULT 0
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_steps (
        id text primary key, "inputTokens" integer NOT NULL DEFAULT 0,
        "outputTokens" integer NOT NULL DEFAULT 0, "estimatedCostUsd" numeric NOT NULL DEFAULT 0
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe("INSERT INTO ai_usage_events (id) VALUES ('legacy-default')")
      await tx.$executeRawUnsafe("INSERT INTO ai_usage_events VALUES ('legacy-known',11,4,0)")
      await tx.$executeRawUnsafe("INSERT INTO agent_steps (id) VALUES ('legacy-step')")
      for (const statement of sqlStatements(usageMigration)) await tx.$executeRawUnsafe(statement)
      for (const statement of sqlStatements(stepMigration)) await tx.$executeRawUnsafe(statement)

      const version = 'agent-harness.v2.model-usage-observation.v1'
      const partialObservation = JSON.stringify({
        schemaVersion: version,
        inputTokens: { kind: 'known', value: 11 },
        outputTokens: { kind: 'known', value: 4 },
        cost: { kind: 'unknown', reason: 'provider_omitted' },
      })
      const knownZeroObservation = JSON.stringify({
        schemaVersion: version,
        inputTokens: { kind: 'known', value: 0 },
        outputTokens: { kind: 'known', value: 0 },
        cost: { kind: 'known', value: 0, source: 'adapter_estimate' },
      })
      // The numeric zero is a legacy compatibility value only. Readers that do not
      // understand this observation would misreport the unknown cost as zero.
      await tx.$executeRawUnsafe(`INSERT INTO ai_usage_events
        (id,input_tokens,output_tokens,estimated_cost_usd,usage_observation_schema_version,usage_observation)
        VALUES ('partial',11,4,0,$1,$2::jsonb)`, version, partialObservation)
      await tx.$executeRawUnsafe(`INSERT INTO ai_usage_events
        (id,input_tokens,output_tokens,estimated_cost_usd,usage_observation_schema_version,usage_observation)
        VALUES ('known-zero',0,0,0,$1,$2::jsonb)`, version, knownZeroObservation)
      await tx.$executeRawUnsafe("INSERT INTO ai_usage_events (id,usage_observation) VALUES ('json-null','null'::jsonb)")
      await tx.$executeRawUnsafe("INSERT INTO ai_usage_events (id) VALUES ('legacy-after-migration')")
      await tx.$executeRawUnsafe("INSERT INTO agent_steps (id) VALUES ('json-null-step')")
      await tx.$executeRawUnsafe("UPDATE agent_steps SET \"usageObservation\"='null'::jsonb WHERE id='json-null-step'")
      await tx.$executeRawUnsafe('SAVEPOINT before_nullable_numeric_probe')
      await expect(tx.$executeRawUnsafe(`INSERT INTO ai_usage_events
        (id,input_tokens,output_tokens,estimated_cost_usd) VALUES ('null-numeric',11,4,NULL)`)).rejects.toThrow()
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT before_nullable_numeric_probe')

      const rows = await tx.$queryRawUnsafe<Array<{
        id: string; input_tokens: number; output_tokens: number; estimated_cost_usd: number;
        usage_observation_schema_version: string | null; observation_is_sql_null: boolean;
        observation_json_type: string | null; cost_kind: string | null; cost_reason: string | null; cost_value: string | null;
      }>>(`SELECT id,input_tokens,output_tokens,estimated_cost_usd,usage_observation_schema_version,
        usage_observation IS NULL AS observation_is_sql_null,jsonb_typeof(usage_observation) AS observation_json_type,
        usage_observation #>> '{cost,kind}' AS cost_kind,usage_observation #>> '{cost,reason}' AS cost_reason,
        usage_observation #>> '{cost,value}' AS cost_value FROM ai_usage_events ORDER BY id`)
      const byId = Object.fromEntries(rows.map(row => [row.id, row]))
      expect(byId['legacy-default']).toMatchObject({ input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, usage_observation_schema_version: null, observation_is_sql_null: true })
      expect(byId['legacy-known']).toMatchObject({ input_tokens: 11, output_tokens: 4, estimated_cost_usd: 0, usage_observation_schema_version: null, observation_is_sql_null: true })
      expect(byId['legacy-after-migration']).toMatchObject({ input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, usage_observation_schema_version: null, observation_is_sql_null: true })
      expect(byId.partial).toMatchObject({ input_tokens: 11, output_tokens: 4, estimated_cost_usd: 0, usage_observation_schema_version: version, observation_is_sql_null: false, observation_json_type: 'object', cost_kind: 'unknown', cost_reason: 'provider_omitted', cost_value: null })
      expect(byId['known-zero']).toMatchObject({ input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, usage_observation_schema_version: version, observation_is_sql_null: false, observation_json_type: 'object', cost_kind: 'known', cost_value: '0' })
      expect(byId['json-null']).toMatchObject({ usage_observation_schema_version: null, observation_is_sql_null: false, observation_json_type: 'null' })

      const stepRows = await tx.$queryRawUnsafe<Array<{
        id: string; inputTokens: number; outputTokens: number; estimatedCostUsd: number;
        observation_is_sql_null: boolean; observation_json_type: string | null;
      }>>(`SELECT id,"inputTokens","outputTokens","estimatedCostUsd"::float8 AS "estimatedCostUsd",
        "usageObservation" IS NULL AS observation_is_sql_null,jsonb_typeof("usageObservation") AS observation_json_type
        FROM agent_steps ORDER BY id`)
      const stepById = Object.fromEntries(stepRows.map(row => [row.id, row]))
      expect(stepById['legacy-step']).toMatchObject({ inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, observation_is_sql_null: true, observation_json_type: null })
      expect(stepById['json-null-step']).toMatchObject({ observation_is_sql_null: false, observation_json_type: 'null' })

      const columnNullability = await tx.$queryRawUnsafe<Array<{ attname: string; attnotnull: boolean }>>(`
        SELECT attname,attnotnull FROM pg_attribute
        WHERE (attrelid='pg_temp.ai_usage_events'::regclass AND attname IN ('input_tokens','output_tokens','estimated_cost_usd','usage_observation_schema_version','usage_observation'))
          OR (attrelid='pg_temp.agent_steps'::regclass AND attname='usageObservation')`)
      expect(columnNullability).toHaveLength(6)
      const byColumn = Object.fromEntries(columnNullability.map(column => [column.attname, column.attnotnull]))
      expect(byColumn).toMatchObject({
        input_tokens: true, output_tokens: true, estimated_cost_usd: true,
        usage_observation_schema_version: false, usage_observation: false, usageObservation: false,
      })
    }, { timeout: 30_000 })
  }, 40_000)

  it.each(['role-first', 'migration-first'] as const)('withholds direct observation writes in %s rollout order', async order => {
    const roleName = 'usage_order_' + randomUUID().replaceAll('-', '')
    const schemaName = 'usage_fn_' + randomUUID().replaceAll('-', '')
    const readSql = (file: string) => readFileSync(join(process.cwd(), file), 'utf8').replace(/--[^\r\n]*/g, '').replaceAll('applymate_candidate', roleName)
    const grants = readSql('prisma/rls/role-grants.sql')
    const baseMigration = readSql('prisma/migrations/20261028220000_secure_personal_ai_usage/migration.sql')
    const usageMigration = readSql('prisma/migrations/20261205183000_agent_model_usage_observation/migration.sql')
    const stepMigration = readSql('prisma/migrations/20261206001000_agent_step_usage_observation/migration.sql')
    const statements = (sql: string) => sql.match(/\s*DO\s+\$\$[\s\S]*?\$\$;|\s*[^;]+;/g) ?? []
    const tableNames = [...new Set([...grants.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)].map(match => match[1]))]
    const aiLegacyColumns = [
      'id', 'user_id', 'feature_key', 'provider', 'model', 'credential_source', 'runtime', 'input_tokens',
      'output_tokens', 'estimated_cost_usd', 'latency_ms', 'status', 'error_code', 'output_reservation_required',
      'provider_started_at', 'usage_start_protocol_version', 'created_at',
    ]
    const stepLegacyColumns = [
      'id', 'sessionId', 'turnId', 'taskId', 'parentStepId', 'ordinal', 'attempt', 'status', 'inputSnapshotId',
      'inputThroughSequence', 'consumedInputIds', 'modelProfileSnapshot', 'providerResponseId', 'providerConversationId',
      'finishReason', 'errorCode', 'inputTokens', 'outputTokens', 'estimatedCostUsd', 'durationMs', 'startedAt',
      'completedAt', 'createdAt',
    ]
    const anyColumnPrivilege = (table: string, columns: string[], privilege: string) =>
      columns.map(column => `has_column_privilege($1, 'pg_temp.${table}', '${column}', '${privilege}')`).join(' OR ')

    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`CREATE SCHEMA "${schemaName}"`)
      await tx.$executeRawUnsafe(`CREATE FUNCTION "${schemaName}".app_current_user_id() RETURNS text LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.user_id', true), '') $$`)
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO pg_temp, "${schemaName}", public`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE ai_usage_events (
        id text primary key, user_id text, feature_key text, provider text, model text, credential_source text,
        runtime text, status text, input_tokens integer, output_tokens integer, estimated_cost_usd double precision,
        latency_ms integer, error_code text, output_reservation_required boolean, provider_started_at timestamp(3),
        usage_start_protocol_version integer, created_at timestamp(3)
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_sessions (id text primary key, "userId" text not null) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_steps (
        id text primary key, "sessionId" text not null, "turnId" text, "taskId" text, "parentStepId" text,
        ordinal integer, attempt integer, status text, "inputSnapshotId" text, "inputThroughSequence" bigint,
        "consumedInputIds" jsonb, "modelProfileSnapshot" jsonb, "providerResponseId" text,
        "providerConversationId" text, "finishReason" text, "errorCode" text, "inputTokens" integer,
        "outputTokens" integer, "estimatedCostUsd" numeric, "durationMs" integer, "startedAt" timestamp(3),
        "completedAt" timestamp(3), "createdAt" timestamp(3)
      ) ON COMMIT DROP`)
      for (const name of tableNames.filter(name => !['ai_usage_events', 'agent_sessions', 'agent_steps'].includes(name))) {
        await tx.$executeRawUnsafe(`CREATE TEMP TABLE "${name}" (id integer) ON COMMIT DROP`)
      }
      await tx.$executeRawUnsafe('ALTER TABLE agent_sessions ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY candidate_session_isolation ON agent_sessions
        USING ("userId" = current_setting('app.user_id', true)) WITH CHECK ("userId" = current_setting('app.user_id', true))`)
      await tx.$executeRawUnsafe('ALTER TABLE agent_steps ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY candidate_agent_step_isolation ON agent_steps
        USING (EXISTS (SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = app_current_user_id()))
        WITH CHECK (EXISTS (SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = app_current_user_id()))`)
      await tx.$executeRawUnsafe(`INSERT INTO agent_sessions VALUES ('session-a','owner-a'),('session-b','owner-b')`)
      await tx.$executeRawUnsafe(`INSERT INTO ai_usage_events (id,user_id,feature_key,provider,model,credential_source,runtime,status,input_tokens,output_tokens,estimated_cost_usd,latency_ms,created_at)
        VALUES ('event-a','owner-a','agent','test','m','platform','worker','success',0,0,0,0,CURRENT_TIMESTAMP),
        ('event-b','owner-b','agent','test','m','platform','worker','success',0,0,0,0,CURRENT_TIMESTAMP)`)
      await tx.$executeRawUnsafe(`INSERT INTO agent_steps (id,"sessionId","turnId",status) VALUES ('step-a','session-a','turn-a','running'),('step-b','session-b','turn-b','running')`)
      const execute = async (sql: string) => { for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement) }
      if (order === 'role-first') {
        await execute(grants)
        await execute(baseMigration)
        // Simulate old broad table rights plus an explicit grantable legacy column.
        await tx.$executeRawUnsafe(`GRANT UPDATE ON ai_usage_events TO "${roleName}"`)
        await tx.$executeRawUnsafe(`GRANT UPDATE (provider) ON ai_usage_events TO "${roleName}" WITH GRANT OPTION`)
        await tx.$executeRawUnsafe(`GRANT UPDATE ("parentStepId") ON agent_steps TO "${roleName}" WITH GRANT OPTION`)
        await execute(usageMigration)
        await execute(stepMigration)
      } else {
        await execute(baseMigration)
        await execute(usageMigration)
        await execute(stepMigration)
        await execute(grants)
      }
      const check = async (legacyGrantOption = false) => {
        const rows = await tx.$queryRawUnsafe<Array<{
          ai_read: boolean; ai_table_insert: boolean; ai_table_update: boolean; ai_delete: boolean;
          ai_all_old_insert: boolean; ai_insert_observation: boolean; ai_update_status: boolean;
          ai_update_owner: boolean; ai_update_provider: boolean; ai_provider_update_grantable: boolean; ai_update_version: boolean; ai_update_observation: boolean;
          step_table_insert: boolean; step_table_update: boolean; step_delete: boolean; step_all_old_insert: boolean;
          step_all_old_update: boolean; step_parent_update_grantable: boolean; step_insert_observation: boolean; step_update_observation: boolean;
        }>>(`SELECT
          has_table_privilege($1, 'pg_temp.ai_usage_events', 'SELECT') AS ai_read,
          has_table_privilege($1, 'pg_temp.ai_usage_events', 'INSERT') AS ai_table_insert,
          has_table_privilege($1, 'pg_temp.ai_usage_events', 'UPDATE') AS ai_table_update,
          has_table_privilege($1, 'pg_temp.ai_usage_events', 'DELETE') AS ai_delete,
          (${anyColumnPrivilege('ai_usage_events', aiLegacyColumns, 'INSERT')}) AS ai_all_old_insert,
          has_column_privilege($1, 'pg_temp.ai_usage_events', 'usage_observation', 'INSERT') AS ai_insert_observation,
          has_column_privilege($1, 'pg_temp.ai_usage_events', 'status', 'UPDATE') AS ai_update_status,
          has_column_privilege($1, 'pg_temp.ai_usage_events', 'user_id', 'UPDATE') AS ai_update_owner,
          has_column_privilege($1, 'pg_temp.ai_usage_events', 'provider', 'UPDATE') AS ai_update_provider,
          has_column_privilege($1, 'pg_temp.ai_usage_events', 'provider', 'UPDATE WITH GRANT OPTION') AS ai_provider_update_grantable,
          has_column_privilege($1, 'pg_temp.ai_usage_events', 'usage_observation_schema_version', 'UPDATE') AS ai_update_version,
          has_column_privilege($1, 'pg_temp.ai_usage_events', 'usage_observation', 'UPDATE') AS ai_update_observation,
          has_table_privilege($1, 'pg_temp.agent_steps', 'INSERT') AS step_table_insert,
          has_table_privilege($1, 'pg_temp.agent_steps', 'UPDATE') AS step_table_update,
          has_table_privilege($1, 'pg_temp.agent_steps', 'DELETE') AS step_delete,
          (${anyColumnPrivilege('agent_steps', stepLegacyColumns, 'INSERT')}) AS step_all_old_insert,
          (${anyColumnPrivilege('agent_steps', stepLegacyColumns, 'UPDATE')}) AS step_all_old_update,
          has_column_privilege($1, 'pg_temp.agent_steps', 'parentStepId', 'UPDATE WITH GRANT OPTION') AS step_parent_update_grantable,
          has_column_privilege($1, 'pg_temp.agent_steps', 'usageObservation', 'INSERT') AS step_insert_observation,
          has_column_privilege($1, 'pg_temp.agent_steps', 'usageObservation', 'UPDATE') AS step_update_observation`, roleName)
        expect(rows[0]).toEqual({
          ai_read: true, ai_table_insert: false, ai_table_update: false, ai_delete: false,
          ai_all_old_insert: true, ai_insert_observation: false, ai_update_status: true,
          ai_update_owner: false, ai_update_provider: legacyGrantOption, ai_provider_update_grantable: legacyGrantOption, ai_update_version: false, ai_update_observation: false,
          step_table_insert: false, step_table_update: false, step_delete: true, step_all_old_insert: true,
          step_all_old_update: true, step_parent_update_grantable: legacyGrantOption, step_insert_observation: false, step_update_observation: false,
        })
      }
      await check(order === 'role-first')
      // Reapplication narrows back to the explicit supported legacy grants.
      await execute(grants)
      await check()
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "${roleName}"`)
      await tx.$executeRawUnsafe("SELECT set_config('app.user_id','owner-a',true)")
      expect((await tx.$queryRawUnsafe<Array<{id:string}>>("SELECT id FROM ai_usage_events ORDER BY id")).map(row => row.id)).toEqual(['event-a'])
      expect((await tx.$queryRawUnsafe<Array<{id:string}>>('SELECT id FROM agent_steps ORDER BY id')).map(row => row.id)).toEqual(['step-a'])
      expect(await tx.$executeRawUnsafe(`INSERT INTO ai_usage_events (id,user_id,status) VALUES ('legacy-ai','owner-a','success')`)).toBe(1)
      expect(await tx.$executeRawUnsafe(`UPDATE ai_usage_events SET status='updated' WHERE id='legacy-ai'`)).toBe(1)
      expect(await tx.$executeRawUnsafe(`INSERT INTO agent_steps (id,"sessionId",status) VALUES ('legacy-step','session-a','running')`)).toBe(1)
      expect(await tx.$executeRawUnsafe(`UPDATE agent_steps SET status='completed' WHERE id='legacy-step'`)).toBe(1)
      const rejectWrite = async (sql: string) => {
        await tx.$executeRawUnsafe('SAVEPOINT reject_observation_or_foreign_write')
        await expect(tx.$executeRawUnsafe(sql)).rejects.toThrow()
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT reject_observation_or_foreign_write')
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT reject_observation_or_foreign_write')
      }
      await rejectWrite(`INSERT INTO ai_usage_events (id,user_id,status,usage_observation) VALUES ('denied-ai','owner-a','success','{}'::jsonb)`)
      await rejectWrite(`UPDATE ai_usage_events SET usage_observation_schema_version='v1' WHERE id='legacy-ai'`)
      await rejectWrite(`INSERT INTO agent_steps (id,"sessionId","usageObservation") VALUES ('denied-step','session-a','{}'::jsonb)`)
      await rejectWrite(`UPDATE agent_steps SET "usageObservation"='{}'::jsonb WHERE id='legacy-step'`)
      await rejectWrite(`INSERT INTO ai_usage_events (id,user_id,status) VALUES ('foreign-ai','owner-b','success')`)
      await rejectWrite(`INSERT INTO agent_steps (id,"sessionId",status) VALUES ('foreign-step','session-b','running')`)
      await tx.$executeRawUnsafe('RESET ROLE')
      throw new Error('ROLLBACK_USAGE_ORDER_FIXTURE')
    }, { timeout: 30_000 }).catch(error => { if (!(error instanceof Error) || error.message !== 'ROLLBACK_USAGE_ORDER_FIXTURE') throw error })
  }, 40_000)

  it.each(['no-write', 'limited-columns'] as const)('does not expand legacy writes for a pre-existing %s role', async grantShape => {
    const roleName = 'usage_existing_' + randomUUID().replaceAll('-', '')
    const schemaName = 'usage_existing_fn_' + randomUUID().replaceAll('-', '')
    const readSql = (file: string) => readFileSync(join(process.cwd(), file), 'utf8').replace(/--[^\r\n]*/g, '').replaceAll('applymate_candidate', roleName)
    const statements = (sql: string) => sql.match(/\s*DO\s+\$\$[\s\S]*?\$\$;|\s*[^;]+;/g) ?? []
    const baseMigration = readSql('prisma/migrations/20261028220000_secure_personal_ai_usage/migration.sql')
    const usageMigration = readSql('prisma/migrations/20261205183000_agent_model_usage_observation/migration.sql')
    const stepMigration = readSql('prisma/migrations/20261206001000_agent_step_usage_observation/migration.sql')
    const aiColumns = ['id','user_id','feature_key','provider','model','credential_source','runtime','input_tokens','output_tokens','estimated_cost_usd','latency_ms','status','error_code','output_reservation_required','provider_started_at','usage_start_protocol_version','created_at']
    const stepColumns = ['id','sessionId','turnId','taskId','parentStepId','ordinal','attempt','status','inputSnapshotId','inputThroughSequence','consumedInputIds','modelProfileSnapshot','providerResponseId','providerConversationId','finishReason','errorCode','inputTokens','outputTokens','estimatedCostUsd','durationMs','startedAt','completedAt','createdAt']
    const anyPrivilege = (table: string, columns: string[], privilege: string) =>
      columns.map(column => `has_column_privilege($1, 'pg_temp.${table}', '${column}', '${privilege}')`).join(' OR ')

    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(`CREATE SCHEMA "${schemaName}"`)
      await tx.$executeRawUnsafe(`CREATE FUNCTION "${schemaName}".app_current_user_id() RETURNS text LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.user_id', true), '') $$`)
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO pg_temp, "${schemaName}", public`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE ai_usage_events (
        id text primary key, user_id text, feature_key text, provider text, model text, credential_source text,
        runtime text, status text, input_tokens integer, output_tokens integer, estimated_cost_usd double precision,
        latency_ms integer, error_code text, output_reservation_required boolean, provider_started_at timestamp(3),
        usage_start_protocol_version integer, created_at timestamp(3)
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_sessions (id text primary key, "userId" text not null) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_steps (
        id text primary key, "sessionId" text not null, "turnId" text, "taskId" text, "parentStepId" text,
        ordinal integer, attempt integer, status text, "inputSnapshotId" text, "inputThroughSequence" bigint,
        "consumedInputIds" jsonb, "modelProfileSnapshot" jsonb, "providerResponseId" text,
        "providerConversationId" text, "finishReason" text, "errorCode" text, "inputTokens" integer,
        "outputTokens" integer, "estimatedCostUsd" numeric, "durationMs" integer, "startedAt" timestamp(3),
        "completedAt" timestamp(3), "createdAt" timestamp(3)
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe('ALTER TABLE agent_sessions ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY candidate_session_isolation ON agent_sessions
        USING ("userId" = current_setting('app.user_id', true)) WITH CHECK ("userId" = current_setting('app.user_id', true))`)
      await tx.$executeRawUnsafe('ALTER TABLE agent_steps ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY candidate_agent_step_isolation ON agent_steps
        USING (EXISTS (SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = app_current_user_id()))
        WITH CHECK (EXISTS (SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = app_current_user_id()))`)
      await tx.$executeRawUnsafe(`INSERT INTO agent_sessions VALUES ('session-a','owner-a'),('session-b','owner-b')`)
      for (const statement of statements(baseMigration)) await tx.$executeRawUnsafe(statement)

      // The additive migrations must respect an already-existing role's exact ACL.
      await tx.$executeRawUnsafe(`CREATE ROLE "${roleName}" NOLOGIN`)
      await tx.$executeRawUnsafe(`GRANT SELECT ON ai_usage_events, agent_steps, agent_sessions TO "${roleName}"`)
      if (grantShape === 'limited-columns') {
        await tx.$executeRawUnsafe(`GRANT INSERT (id, user_id, status), UPDATE (status) ON ai_usage_events TO "${roleName}"`)
        await tx.$executeRawUnsafe(`GRANT INSERT (id, "sessionId", status), UPDATE (status) ON agent_steps TO "${roleName}"`)
      }
      for (const statement of statements(usageMigration)) await tx.$executeRawUnsafe(statement)
      for (const statement of statements(stepMigration)) await tx.$executeRawUnsafe(statement)

      const rows = await tx.$queryRawUnsafe<Array<{
        ai_table_insert: boolean; ai_table_update: boolean; ai_old_insert: boolean; ai_any_update: boolean;
        ai_update_status: boolean; ai_update_user: boolean; ai_update_tokens: boolean;
        ai_insert_version: boolean; ai_insert_observation: boolean; ai_update_version: boolean; ai_update_observation: boolean;
        step_table_insert: boolean; step_table_update: boolean; step_old_insert: boolean; step_any_update: boolean;
        step_update_status: boolean; step_update_model: boolean; step_insert_observation: boolean; step_update_observation: boolean;
      }>>(`SELECT
        has_table_privilege($1, 'pg_temp.ai_usage_events', 'INSERT') AS ai_table_insert,
        has_table_privilege($1, 'pg_temp.ai_usage_events', 'UPDATE') AS ai_table_update,
        (${anyPrivilege('ai_usage_events', aiColumns, 'INSERT')}) AS ai_old_insert,
        (${anyPrivilege('ai_usage_events', aiColumns, 'UPDATE')}) AS ai_any_update,
        has_column_privilege($1, 'pg_temp.ai_usage_events', 'status', 'UPDATE') AS ai_update_status,
        has_column_privilege($1, 'pg_temp.ai_usage_events', 'user_id', 'UPDATE') AS ai_update_user,
        has_column_privilege($1, 'pg_temp.ai_usage_events', 'input_tokens', 'UPDATE') AS ai_update_tokens,
        has_column_privilege($1, 'pg_temp.ai_usage_events', 'usage_observation_schema_version', 'INSERT') AS ai_insert_version,
        has_column_privilege($1, 'pg_temp.ai_usage_events', 'usage_observation', 'INSERT') AS ai_insert_observation,
        has_column_privilege($1, 'pg_temp.ai_usage_events', 'usage_observation_schema_version', 'UPDATE') AS ai_update_version,
        has_column_privilege($1, 'pg_temp.ai_usage_events', 'usage_observation', 'UPDATE') AS ai_update_observation,
        has_table_privilege($1, 'pg_temp.agent_steps', 'INSERT') AS step_table_insert,
        has_table_privilege($1, 'pg_temp.agent_steps', 'UPDATE') AS step_table_update,
        (${anyPrivilege('agent_steps', stepColumns, 'INSERT')}) AS step_old_insert,
        (${anyPrivilege('agent_steps', stepColumns, 'UPDATE')}) AS step_any_update,
        has_column_privilege($1, 'pg_temp.agent_steps', 'status', 'UPDATE') AS step_update_status,
        has_column_privilege($1, 'pg_temp.agent_steps', 'modelProfileSnapshot', 'UPDATE') AS step_update_model,
        has_column_privilege($1, 'pg_temp.agent_steps', 'usageObservation', 'INSERT') AS step_insert_observation,
        has_column_privilege($1, 'pg_temp.agent_steps', 'usageObservation', 'UPDATE') AS step_update_observation`, roleName)
      const limited = grantShape === 'limited-columns'
      expect(rows[0]).toEqual({
        ai_table_insert: false, ai_table_update: false, ai_old_insert: limited, ai_any_update: limited,
        ai_update_status: limited, ai_update_user: false, ai_update_tokens: false,
        ai_insert_version: false, ai_insert_observation: false, ai_update_version: false, ai_update_observation: false,
        step_table_insert: false, step_table_update: false, step_old_insert: limited, step_any_update: limited,
        step_update_status: limited, step_update_model: false, step_insert_observation: false, step_update_observation: false,
      })

      await tx.$executeRawUnsafe(`SET LOCAL ROLE "${roleName}"`)
      await tx.$executeRawUnsafe("SELECT set_config('app.user_id', 'owner-a', true)")
      const rejectWrite = async (sql: string) => {
        await tx.$executeRawUnsafe('SAVEPOINT reject_existing_role_write')
        await expect(tx.$executeRawUnsafe(sql)).rejects.toThrow()
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT reject_existing_role_write')
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT reject_existing_role_write')
      }
      if (limited) {
        expect(await tx.$executeRawUnsafe(`INSERT INTO ai_usage_events (id,user_id,status) VALUES ('limited-ai','owner-a','success')`)).toBe(1)
        expect(await tx.$executeRawUnsafe(`UPDATE ai_usage_events SET status='updated' WHERE id='limited-ai'`)).toBe(1)
        expect(await tx.$executeRawUnsafe(`INSERT INTO agent_steps (id,"sessionId",status) VALUES ('limited-step','session-a','running')`)).toBe(1)
        expect(await tx.$executeRawUnsafe(`UPDATE agent_steps SET status='completed' WHERE id='limited-step'`)).toBe(1)
        await rejectWrite(`INSERT INTO ai_usage_events (id,user_id,status,provider) VALUES ('denied-ai','owner-a','success','test')`)
        await rejectWrite(`UPDATE agent_steps SET "modelProfileSnapshot"='{}'::jsonb WHERE id='limited-step'`)
      } else {
        await rejectWrite(`INSERT INTO ai_usage_events (id,user_id,status) VALUES ('denied-ai','owner-a','success')`)
        await rejectWrite(`INSERT INTO agent_steps (id,"sessionId",status) VALUES ('denied-step','session-a','running')`)
      }
      await rejectWrite(`INSERT INTO ai_usage_events (id,user_id,status,usage_observation) VALUES ('denied-observation','owner-a','success','{}'::jsonb)`)
      await rejectWrite(`INSERT INTO agent_steps (id,"sessionId","usageObservation") VALUES ('denied-step-observation','session-a','{}'::jsonb)`)
      await rejectWrite(`INSERT INTO ai_usage_events (id,user_id,status) VALUES ('foreign-ai','owner-b','success')`)
      await rejectWrite(`INSERT INTO agent_steps (id,"sessionId",status) VALUES ('foreign-step','session-b','running')`)
      await tx.$executeRawUnsafe('RESET ROLE')
      throw new Error('ROLLBACK_EXISTING_ROLE_FIXTURE')
    }, { timeout: 30_000 }).catch(error => { if (!(error instanceof Error) || error.message !== 'ROLLBACK_EXISTING_ROLE_FIXTURE') throw error })
  }, 40_000)
  it('uses UTC for future default and explicit writer timestamps in a non-UTC database session', async () => {
    const migration = readFileSync(join(process.cwd(), 'prisma/migrations/20261028143000_ai_usage_created_at_utc/migration.sql'), 'utf8')
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'Asia/Tokyo'")
      await tx.$executeRawUnsafe('CREATE TEMP TABLE ai_usage_events (source text, user_id text, created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP) ON COMMIT DROP')
      for (const statement of migration.split(';').map(part => part.trim()).filter(Boolean)) await tx.$executeRawUnsafe(statement)
      await tx.$executeRawUnsafe("INSERT INTO ai_usage_events (source) VALUES ('default')")
      await tx.$executeRawUnsafe("INSERT INTO ai_usage_events (source, created_at) VALUES ('broker-admit', CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), ('broker-release', CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), ('shared-writer', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')")
      const rows = await tx.$queryRawUnsafe<Array<{ source: string; offset: number }>>("SELECT source, ABS(EXTRACT(EPOCH FROM (created_at - (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))))::float8 AS offset FROM ai_usage_events ORDER BY source")
      expect(rows.map(row => row.source)).toEqual(['broker-admit', 'broker-release', 'default', 'shared-writer'])
      for (const row of rows) expect(row.offset).toBeLessThan(0.01)
    })
  })

  it('runs real broker admit, settlement and both release paths in a non-UTC PostgreSQL session', async () => {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'Asia/Tokyo'")
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE ai_usage_events (
        id text primary key, user_id text, feature_key text not null, provider text not null, model text not null,
        credential_source text not null, runtime text not null, status text not null, error_code text,
        input_tokens integer not null, output_tokens integer not null, estimated_cost_usd double precision not null,
        latency_ms integer not null, output_reservation_required boolean not null default false,
        provider_started_at timestamp(3), usage_start_protocol_version integer not null default 0,
        created_at timestamp(3) not null,
        check (usage_start_protocol_version in (0, 1)),
        check (provider_started_at is null or usage_start_protocol_version = 1)
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_sessions (
        id text primary key, "userId" text not null, status text not null
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_turns (
        id text primary key, "sessionId" text not null, "userId" text not null, "rootTaskId" text not null, status text not null,
        "leaseOwnerId" text not null, "leaseVersion" integer not null, "leaseExpiresAt" timestamptz not null
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_steps (
        id text primary key, "turnId" text not null, "sessionId" text not null, "taskId" text,
        attempt integer not null, status text not null
      ) ON COMMIT DROP`)
      // SQL planning requires the root-task table even though this root step has taskId NULL.
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE sub_agent_tasks (
        id text primary key, "sessionId" text not null, "turnId" text not null, "rootTaskId" text not null,
        "budgetSnapshot" jsonb not null, "outputTokenReservationVersion" integer, status text not null,
        "interruptRequestedAt" timestamptz, "attemptCount" integer not null, "leaseOwner" text,
        "leaseExpiresAt" timestamptz
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE agent_root_usage_reservations (
        id text primary key, "userId" text not null, "sessionId" text not null, "turnId" text not null,
        "rootTaskId" text not null, "taskId" text not null, "stepId" text not null,
        "executionOwnerKind" text not null, "executionOwnerId" text not null, "executionOwnerVersion" integer not null,
        attempt integer not null, "attemptId" text not null, provider text not null, model text not null,
        "outputReservationRequired" boolean not null, "reservedOutputTokens" integer not null,
        "actualOutputTokens" integer, status text not null default 'reserved', "outcomeStatus" text,
        "errorCode" text, "idempotencyKey" text not null, "createdAt" timestamp(3) not null default current_timestamp,
        "updatedAt" timestamp(3) not null default current_timestamp, "startedAt" timestamp(3),
        "settledAt" timestamp(3), "releasedAt" timestamp(3),
        unique ("sessionId", "idempotencyKey"),
        check (("executionOwnerKind" = 'turn' and "executionOwnerVersion" >= 0)
          or ("executionOwnerKind" = 'task' and "executionOwnerVersion" >= 1)),
        check (attempt >= 1),
        check ("reservedOutputTokens" between 0 and 2147483647
          and "outputReservationRequired" = ("reservedOutputTokens" > 0)
          and ("actualOutputTokens" is null or "actualOutputTokens" between 0 and 2147483647)),
        check ((status = 'reserved' and "startedAt" is null and "settledAt" is null and "releasedAt" is null and "actualOutputTokens" is null and "outcomeStatus" is null and "errorCode" is null)
          or (status = 'started' and "startedAt" is not null and "settledAt" is null and "releasedAt" is null and "actualOutputTokens" is null and ("outcomeStatus" is null or "outcomeStatus" in ('success', 'error')))
          or (status = 'settled' and "startedAt" is not null and "settledAt" is not null and "releasedAt" is null and "actualOutputTokens" is not null and "outcomeStatus" in ('success', 'error'))
          or (status = 'released' and "startedAt" is null and "settledAt" is null and "releasedAt" is not null and "actualOutputTokens" is null and "outcomeStatus" is null and "errorCode" is null))
      ) ON COMMIT DROP`)
      await tx.$executeRawUnsafe(`INSERT INTO agent_sessions VALUES ('session-1', 'broker-owner', 'active')`)
      await tx.$executeRawUnsafe(`INSERT INTO agent_turns VALUES
        ('turn-1', 'session-1', 'broker-owner', 'root-1', 'in_progress', 'worker-1', 4, CURRENT_TIMESTAMP + INTERVAL '1 hour')`)
      await tx.$executeRawUnsafe(`INSERT INTO agent_steps VALUES
        ('step-1', 'turn-1', 'session-1', NULL, 1, 'streaming')`)
      await tx.$executeRawUnsafe(`INSERT INTO sub_agent_tasks VALUES
        ('root-1', 'session-1', 'turn-1', 'root-1', '{}'::jsonb, NULL, 'running', NULL, 1, 'worker-1', CURRENT_TIMESTAMP + INTERVAL '1 hour')`)

      await tx.$executeRawUnsafe('ALTER TABLE agent_sessions ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY broker_session_isolation ON agent_sessions
        USING ("userId" = current_setting('app.user_id', true))
        WITH CHECK ("userId" = current_setting('app.user_id', true))`)
      await tx.$executeRawUnsafe('ALTER TABLE agent_turns ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY broker_turn_isolation ON agent_turns
        USING ("userId" = current_setting('app.user_id', true) AND EXISTS (
          SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = current_setting('app.user_id', true)))
        WITH CHECK ("userId" = current_setting('app.user_id', true) AND EXISTS (
          SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = current_setting('app.user_id', true)))`)
      await tx.$executeRawUnsafe('ALTER TABLE agent_steps ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY broker_step_isolation ON agent_steps
        USING (EXISTS (SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = current_setting('app.user_id', true)))
        WITH CHECK (EXISTS (SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = current_setting('app.user_id', true)))`)
      await tx.$executeRawUnsafe('ALTER TABLE sub_agent_tasks ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY broker_task_isolation ON sub_agent_tasks
        USING (EXISTS (SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = current_setting('app.user_id', true)))
        WITH CHECK (EXISTS (SELECT 1 FROM agent_sessions session WHERE session.id = "sessionId" AND session."userId" = current_setting('app.user_id', true)))`)
      await tx.$executeRawUnsafe('ALTER TABLE agent_root_usage_reservations ENABLE ROW LEVEL SECURITY')
      await tx.$executeRawUnsafe(`CREATE POLICY broker_reservation_isolation ON agent_root_usage_reservations
        USING ("userId" = NULLIF(current_setting('app.user_id', true), ''))
        WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), ''))`)

      const migration = readFileSync(join(process.cwd(), 'prisma/migrations/20261028220000_secure_personal_ai_usage/migration.sql'), 'utf8')
      await tx.$executeRawUnsafe(migration)
      await tx.$executeRawUnsafe('GRANT UPDATE (provider_started_at) ON ai_usage_events TO applymate_candidate')
      await tx.$executeRawUnsafe('GRANT SELECT, UPDATE ON agent_sessions, agent_turns, agent_steps, sub_agent_tasks TO applymate_candidate')
      await tx.$executeRawUnsafe('GRANT SELECT, INSERT ON agent_root_usage_reservations TO applymate_candidate')
      await tx.$executeRawUnsafe('GRANT UPDATE (status, "actualOutputTokens", "outcomeStatus", "errorCode", "updatedAt", "startedAt", "settledAt", "releasedAt") ON agent_root_usage_reservations TO applymate_candidate')
      await tx.$executeRawUnsafe('SET LOCAL ROLE applymate_candidate')
      // Execute broker SQL on the real transaction; this adapter does not claim independent/concurrent transactions.
      const broker: UsageBrokerDatabase = { $transaction: async <T,>(work: (query: UsageBrokerQuery) => Promise<T>) => work(tx) }
      const input: UsageAdmissionInput = {
        userId: 'broker-owner', sessionId: 'session-1', turnId: 'turn-1', stepId: 'step-1',
        leaseOwnerId: 'worker-1', leaseVersion: 4, featureKey: 'agent', provider: 'minimax', model: 'MiniMax-M3',
        attemptId: 'completed', credentialSource: 'platform', startProtocolVersion: 1,
      }
      const completed = await admitAiUsage(broker, input)
      await expect(startAiUsage(broker, { ...input, operationId: completed.operationId, startProtocolVersion: 1 }))
        .resolves.toEqual({ startProtocolVersion: 1, outputReservationRequired: false, maxOutputTokens: null })
      await settleAiUsage(broker, { operationId: completed.operationId, userId: input.userId,
        provider: input.provider, model: input.model, status: 'success', inputTokens: 10, outputTokens: 4, estimatedCostUsd: 0 })
      const released = { ...input, attemptId: 'released' }
      await admitAiUsage(broker, released)
      await settleAiUsage(broker, { ...released, status: 'released' })
      await settleAiUsage(broker, { ...input, attemptId: 'tombstone', status: 'released' })
      await expect(admitAiUsage(broker, { ...input, attemptId: 'bad-fence', leaseOwnerId: 'other-worker' }))
        .rejects.toMatchObject({ code: 'usage_fence_rejected' })

      const rows = await tx.$queryRawUnsafe<Array<{ status: string; delta: number }>>(`
        SELECT status, ABS(EXTRACT(EPOCH FROM (created_at - (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))))::float8 AS delta
        FROM ai_usage_events ORDER BY status, id`)
      expect(rows.map(row => row.status)).toEqual(['released', 'released', 'success'])
      for (const row of rows) expect(row.delta).toBeLessThan(0.01)
      const result = await readPersonalUsage(tx, input.userId, 7)
      expect(result.summary).toEqual({ calls: 1, inputTokens: 10, outputTokens: 4, totalTokens: 14 })
      expect(result.models).toEqual([expect.objectContaining({ provider: input.provider, model: input.model, calls: 1 })])
    }, { timeout: 30_000 })
  }, 40_000)

})

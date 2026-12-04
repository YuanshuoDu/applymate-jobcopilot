import type pg from "pg"

type Client = Pick<pg.PoolClient, "query">
export type CanonicalEffectSqlScope = Readonly<{ schema: string; ownerRole: string; workerRole: string;
  userId: string; sessionId: string; turnId: string; rootTaskId: string }>

/** Test-only SQL, installed solely inside a previously guarded disposable database. */
export async function installCanonicalEffectSql(client: Client, scope: CanonicalEffectSqlScope): Promise<void> {
  for (const value of [scope.schema, scope.ownerRole, scope.workerRole]) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(value)) throw new Error("canonical_effect_identifier_invalid")
  }
  if ([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId].some(value => !value || value !== value.trim()))
    throw new Error("canonical_effect_scope_invalid")
  const extension = await client.query<{ namespace: string }>(`SELECT n.nspname AS namespace FROM pg_extension e
    JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pgcrypto'`)
  const namespace = extension.rows[0]?.namespace
  if (extension.rows.length !== 1 || !namespace || !/^[a-z][a-z0-9_]{0,62}$/.test(namespace)) throw new Error("canonical_effect_pgcrypto_unavailable")
  const schema = `"${scope.schema}"`, owner = `"${scope.ownerRole}"`, worker = `"${scope.workerRole}"`, crypto = `"${namespace}"`
  const args = "text,text,text,text,text,text,text,integer,timestamptz,bytea"
  const domain = "applymate.orphan-model-start-binding.v1"
  await client.query(`CREATE FUNCTION ${schema}."validate"(${args}) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ${schema} AS $body$
    DECLARE secret_value text; compact jsonb; outbox_row record; locator text; expected_mac text;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM ${schema}."config" WHERE user_id=$1 AND session_id=$2 AND turn_id=$3 AND root_id=$4)
        OR current_setting('app.user_id',true) IS DISTINCT FROM $1
        OR $5 IS NULL OR char_length($5) NOT BETWEEN 1 AND 256 OR ($5 COLLATE "C") !~ '^[A-Za-z0-9._:-]+$'
        OR $6 IS NULL OR char_length($6) NOT BETWEEN 1 AND 256 OR ($6 COLLATE "C") !~ '^[A-Za-z0-9._:-]+$'
        OR $7 IS NULL OR char_length($7) NOT BETWEEN 1 AND 256 OR ($7 COLLATE "C") !~ '^[A-Za-z0-9._:-]+$'
        OR $8 IS NULL OR $8<1 OR $9 IS NULL OR NOT isfinite($9) OR $10 IS NULL THEN RETURN false; END IF;
      SELECT secret INTO STRICT secret_value FROM ${schema}."secret";
      compact := convert_from($10,'UTF8')::jsonb;
      IF compact IS DISTINCT FROM jsonb_build_array('${domain}',$1,$2,$3,$4,1,$5,$6,$7,$8,
        to_char($9 AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) THEN RETURN false; END IF;
      PERFORM 1 FROM public."agent_sessions" s WHERE s."id"=$2 AND s."userId"=$1 AND s."status"='running' FOR UPDATE;
      IF NOT FOUND THEN RETURN false; END IF;
      PERFORM 1 FROM public."agent_turns" t WHERE t."id"=$3 AND t."sessionId"=$2 AND t."userId"=$1 AND t."rootTaskId"=$4
        AND t."source"='user' AND t."executionMode"='canonical_task_graph' AND t."status"='in_progress'
        AND t."leaseOwnerId"=$7 AND t."leaseVersion"=$8 AND t."leaseStartedAt"=$9 FOR UPDATE;
      IF NOT FOUND THEN RETURN false; END IF;
      IF EXISTS (SELECT 1 FROM public."agent_events" p WHERE p."sessionId"=$2 AND p."turnId"=$3 AND p."type"='session.pause_requested'
        AND NOT EXISTS (SELECT 1 FROM public."agent_events" r WHERE r."sessionId"=$2 AND r."turnId"=$3
          AND r."type"='session.resume_requested' AND r."sequence">p."sequence")) THEN RETURN false; END IF;
      PERFORM 1 FROM public."sub_agent_tasks" root WHERE root."id"=$4 AND root."sessionId"=$2 AND root."turnId"=$3
        AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL AND root."status"='running'
        AND root."attemptCount"=1 AND root."leaseOwner"=$7 AND root."interruptRequestedAt" IS NULL FOR UPDATE;
      IF NOT FOUND THEN RETURN false; END IF;
      PERFORM 1 FROM public."agent_steps" s WHERE s."id"=$5 AND s."sessionId"=$2 AND s."turnId"=$3
        AND s."taskId"=$4 AND s."status"='streaming' AND s."attempt"=1 FOR UPDATE;
      IF NOT FOUND THEN RETURN false; END IF;
      PERFORM 1 FROM public."agent_events" e WHERE e."id"=$6 AND e."sessionId"=$2 AND e."turnId"=$3
        AND e."taskId"=$4 AND e."type"='model.started' AND e."actor"='orchestrator' AND e."itemId" IS NULL
        AND e."correlationId"=$5 AND e."idempotencyKey"='turn:'||$3||':event:model-started:'||$5 FOR SHARE;
      IF NOT FOUND THEN RETURN false; END IF;
      locator := encode(${crypto}.hmac(convert_to('${domain}:identity','UTF8') || decode('00','hex') ||
        convert_to('[' || array_to_string(ARRAY[to_json($1)::text,to_json($2)::text,to_json($3)::text,
          to_json($4)::text,to_json($5)::text,to_json($8)::text],',') || ']','UTF8'),convert_to(secret_value,'UTF8'),'sha256'),'hex');
      SELECT o.* INTO STRICT outbox_row FROM public."agent_outbox" o WHERE o."id"='agent-orphan-model-start-'||locator
        OR o."idempotencyKey"='orphan-model-start:'||locator FOR SHARE;
      expected_mac := encode(${crypto}.hmac(convert_to('${domain}:mac','UTF8') || decode('00','hex') || $10,
        convert_to(secret_value,'UTF8'),'sha256'),'hex');
      IF outbox_row."id" IS DISTINCT FROM 'agent-orphan-model-start-'||locator
        OR outbox_row."idempotencyKey" IS DISTINCT FROM 'orphan-model-start:'||locator
        OR outbox_row."topic" IS DISTINCT FROM 'agent.turn.orphan_model_start' OR outbox_row."aggregateId" IS DISTINCT FROM $2
        OR jsonb_typeof(outbox_row."payload") IS DISTINCT FROM 'object'
        OR (SELECT count(*) FROM jsonb_object_keys(outbox_row."payload"))<>12
        OR outbox_row."payload" IS DISTINCT FROM jsonb_build_object('schemaVersion','${domain}','userId',$1,'sessionId',$2,
          'turnId',$3,'rootTaskId',$4,'rootAttempt',1,'stepId',$5,'modelStartedEventId',$6,
          'leaseOwnerId',$7,'leaseVersion',$8,'leaseStartedAt',compact->>10,'mac',expected_mac) THEN RETURN false; END IF;
      RETURN EXISTS (SELECT 1 FROM public."agent_turns" t JOIN public."sub_agent_tasks" root ON root."id"=t."rootTaskId"
        WHERE t."id"=$3 AND t."sessionId"=$2 AND t."userId"=$1 AND t."leaseOwnerId"=$7 AND t."leaseVersion"=$8
          AND t."leaseStartedAt"=$9 AND t."leaseExpiresAt">clock_timestamp() AND root."leaseOwner"=$7
          AND root."leaseExpiresAt">clock_timestamp() AND root."interruptRequestedAt" IS NULL);
    EXCEPTION WHEN no_data_found OR too_many_rows THEN RETURN false; END $body$`)
  await client.query(`CREATE FUNCTION ${schema}."register"(${args}) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ${schema} AS $body$
    DECLARE actual_outbox_id text;
    BEGIN
      IF NOT ${schema}."validate"($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) THEN RETURN false; END IF;
      IF NOT EXISTS (SELECT 1 FROM ${schema}."witness" WHERE event_id=$6 AND xid=pg_current_xact_id()::text FOR SHARE) THEN RETURN false; END IF;
      SELECT o."id" INTO STRICT actual_outbox_id FROM public."agent_outbox" o
        WHERE o."aggregateId"=$2 AND o."topic"='agent.turn.orphan_model_start'
          AND o."payload"->>'userId'=$1 AND o."payload"->>'sessionId'=$2 AND o."payload"->>'turnId'=$3
          AND o."payload"->>'rootTaskId'=$4 AND o."payload"->>'stepId'=$5 AND o."payload"->>'modelStartedEventId'=$6 FOR SHARE;
      IF NOT EXISTS (SELECT 1 FROM ${schema}."outbox_witness" WHERE outbox_id=actual_outbox_id
        AND xid=pg_current_xact_id()::text FOR SHARE) THEN RETURN false; END IF;
      INSERT INTO ${schema}."proof"(step_id,start_id,user_id,session_id,turn_id,root_id,lease_owner,lease_version,lease_started_at,state)
        VALUES ($5,$6,$1,$2,$3,$4,$7,$8,$9,'eligible') ON CONFLICT DO NOTHING;
      IF NOT FOUND THEN RETURN false; END IF;
      IF NOT ${schema}."validate"($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) THEN RAISE EXCEPTION 'canonical_effect_registration_fenced'; END IF;
      RETURN true;
    EXCEPTION WHEN no_data_found OR too_many_rows THEN RETURN false; END $body$;
    CREATE FUNCTION ${schema}."close"(${args}) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ${schema} AS $body$
    BEGIN
      IF NOT ${schema}."validate"($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) THEN RETURN false; END IF;
      UPDATE ${schema}."proof" SET state='effect_seen' WHERE step_id=$5 AND start_id=$6 AND user_id=$1
        AND session_id=$2 AND turn_id=$3 AND root_id=$4 AND lease_owner=$7 AND lease_version=$8
        AND lease_started_at=$9 AND state='eligible';
      IF NOT FOUND THEN RETURN false; END IF;
      IF NOT ${schema}."validate"($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) THEN RAISE EXCEPTION 'canonical_effect_close_fenced'; END IF;
      RETURN true;
    END $body$`)
  for (const name of ["validate", "register", "close"]) {
    await client.query(`ALTER FUNCTION ${schema}."${name}"(${args}) OWNER TO ${owner}`)
    await client.query(`REVOKE ALL ON FUNCTION ${schema}."${name}"(${args}) FROM PUBLIC, ${worker}`)
  }
  await client.query(`GRANT EXECUTE ON FUNCTION ${schema}."register"(${args}), ${schema}."close"(${args}) TO ${worker}`)
}

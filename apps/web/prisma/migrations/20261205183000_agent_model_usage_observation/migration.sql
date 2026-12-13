-- Keep legacy numeric nullability, values and defaults unchanged for old Prisma clients and readers.
-- Unknown dimensions live only in the versioned observation; legacy aggregates treat numeric zero as known.
-- Do not enable partial-observation writers until every reader uses this observation contract.
ALTER TABLE "ai_usage_events"
  ADD COLUMN "usage_observation_schema_version" TEXT,
  ADD COLUMN "usage_observation" JSONB;

DO $$
DECLARE
  candidate_oid oid;
  usage_table_oid oid := to_regclass('ai_usage_events');
  had_table_insert boolean := false;
  had_table_update boolean := false;
  old_insert_columns text;
  old_insert_grantable_columns text;
  old_update_columns text;
  old_update_grantable_columns text;
BEGIN
  SELECT oid INTO candidate_oid FROM pg_roles WHERE rolname = 'applymate_candidate';
  IF candidate_oid IS NOT NULL AND usage_table_oid IS NOT NULL THEN
    -- Only convert direct table ACLs. If a role had no broad table grant, leave
    -- its existing narrow legacy column ACLs untouched and add no legacy grants.
    -- Inherited and PUBLIC rights are never copied into direct candidate grants.
    SELECT EXISTS (
      SELECT 1
      FROM pg_class relation
      CROSS JOIN LATERAL aclexplode(relation.relacl) grant_entry
      WHERE relation.oid = usage_table_oid
        AND relation.relowner <> candidate_oid
        AND grant_entry.grantee = candidate_oid
        AND grant_entry.privilege_type = 'INSERT'
    ) INTO had_table_insert;
    SELECT EXISTS (
      SELECT 1
      FROM pg_class relation
      CROSS JOIN LATERAL aclexplode(relation.relacl) grant_entry
      WHERE relation.oid = usage_table_oid
        AND relation.relowner <> candidate_oid
        AND grant_entry.grantee = candidate_oid
        AND grant_entry.privilege_type = 'UPDATE'
    ) INTO had_table_update;

    IF had_table_insert OR had_table_update THEN
      SELECT
        string_agg(format('%I', column_acl.attname), ', ' ORDER BY column_acl.attnum)
          FILTER (WHERE column_acl.privilege_type = 'INSERT' AND NOT column_acl.is_grantable),
        string_agg(format('%I', column_acl.attname), ', ' ORDER BY column_acl.attnum)
          FILTER (WHERE column_acl.privilege_type = 'INSERT' AND column_acl.is_grantable),
        string_agg(format('%I', column_acl.attname), ', ' ORDER BY column_acl.attnum)
          FILTER (WHERE column_acl.privilege_type = 'UPDATE' AND NOT column_acl.is_grantable),
        string_agg(format('%I', column_acl.attname), ', ' ORDER BY column_acl.attnum)
          FILTER (WHERE column_acl.privilege_type = 'UPDATE' AND column_acl.is_grantable)
      INTO old_insert_columns, old_insert_grantable_columns,
        old_update_columns, old_update_grantable_columns
      FROM (
        SELECT attribute.attname, attribute.attnum, grant_entry.privilege_type,
          bool_or(grant_entry.is_grantable) AS is_grantable
        FROM pg_attribute attribute
        CROSS JOIN LATERAL aclexplode(attribute.attacl) grant_entry
        WHERE attribute.attrelid = usage_table_oid
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND attribute.attname NOT IN ('usage_observation_schema_version', 'usage_observation')
          AND grant_entry.grantee = candidate_oid
          AND grant_entry.privilege_type IN ('INSERT', 'UPDATE')
        GROUP BY attribute.attname, attribute.attnum, grant_entry.privilege_type
      ) column_acl;
    END IF;

    REVOKE DELETE ON TABLE "ai_usage_events" FROM applymate_candidate;
    IF had_table_insert THEN
      REVOKE INSERT ON TABLE "ai_usage_events" FROM applymate_candidate;
      GRANT INSERT (
        id, user_id, feature_key, provider, model, credential_source, runtime,
        input_tokens, output_tokens, estimated_cost_usd, latency_ms, status,
        error_code, output_reservation_required, provider_started_at,
        usage_start_protocol_version, created_at
      ) ON TABLE "ai_usage_events" TO applymate_candidate;
    END IF;
    IF had_table_update THEN
      REVOKE UPDATE ON TABLE "ai_usage_events" FROM applymate_candidate;
      -- Match the existing narrow broker settlement columns, even if an old
      -- table-level UPDATE was broader than the currently supported writer.
      GRANT UPDATE (status, input_tokens, output_tokens, estimated_cost_usd, error_code)
        ON TABLE "ai_usage_events" TO applymate_candidate;
    END IF;

    -- Table REVOKE also clears prior column ACLs in PostgreSQL. Restore only
    -- the exact old direct column grants that existed before that conversion.
    IF had_table_insert AND old_insert_columns IS NOT NULL THEN
      EXECUTE format('GRANT INSERT (%s) ON TABLE "ai_usage_events" TO applymate_candidate', old_insert_columns);
    END IF;
    IF had_table_insert AND old_insert_grantable_columns IS NOT NULL THEN
      EXECUTE format('GRANT INSERT (%s) ON TABLE "ai_usage_events" TO applymate_candidate WITH GRANT OPTION', old_insert_grantable_columns);
    END IF;
    IF had_table_update AND old_update_columns IS NOT NULL THEN
      EXECUTE format('GRANT UPDATE (%s) ON TABLE "ai_usage_events" TO applymate_candidate', old_update_columns);
    END IF;
    IF had_table_update AND old_update_grantable_columns IS NOT NULL THEN
      EXECUTE format('GRANT UPDATE (%s) ON TABLE "ai_usage_events" TO applymate_candidate WITH GRANT OPTION', old_update_grantable_columns);
    END IF;

    REVOKE INSERT (usage_observation_schema_version, usage_observation)
      ON TABLE "ai_usage_events" FROM applymate_candidate;
    REVOKE UPDATE (usage_observation_schema_version, usage_observation)
      ON TABLE "ai_usage_events" FROM applymate_candidate;
  END IF;
END
$$;

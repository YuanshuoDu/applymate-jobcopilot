-- Existing AgentStep numeric defaults are compatibility values, not v1 observations.
-- This schema change does not enable v1 writers or readers.
ALTER TABLE "agent_steps"
  ADD COLUMN "usageObservation" JSONB;

DO $$
DECLARE
  candidate_oid oid;
  step_table_oid oid := to_regclass('agent_steps');
  had_table_insert boolean := false;
  had_table_update boolean := false;
  old_insert_columns text;
  old_insert_grantable_columns text;
  old_update_columns text;
  old_update_grantable_columns text;
BEGIN
  SELECT oid INTO candidate_oid FROM pg_roles WHERE rolname = 'applymate_candidate';
  IF candidate_oid IS NOT NULL AND step_table_oid IS NOT NULL THEN
    -- Only convert direct table ACLs. If a role had no broad table grant, leave
    -- its existing narrow legacy column ACLs untouched and add no legacy grants.
    -- Inherited and PUBLIC rights are never copied into direct candidate grants.
    SELECT EXISTS (
      SELECT 1
      FROM pg_class relation
      CROSS JOIN LATERAL aclexplode(relation.relacl) grant_entry
      WHERE relation.oid = step_table_oid
        AND relation.relowner <> candidate_oid
        AND grant_entry.grantee = candidate_oid
        AND grant_entry.privilege_type = 'INSERT'
    ) INTO had_table_insert;
    SELECT EXISTS (
      SELECT 1
      FROM pg_class relation
      CROSS JOIN LATERAL aclexplode(relation.relacl) grant_entry
      WHERE relation.oid = step_table_oid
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
        WHERE attribute.attrelid = step_table_oid
          AND attribute.attnum > 0
          AND NOT attribute.attisdropped
          AND attribute.attname <> 'usageObservation'
          AND grant_entry.grantee = candidate_oid
          AND grant_entry.privilege_type IN ('INSERT', 'UPDATE')
        GROUP BY attribute.attname, attribute.attnum, grant_entry.privilege_type
      ) column_acl;
    END IF;

    IF had_table_insert THEN
      REVOKE INSERT ON TABLE "agent_steps" FROM applymate_candidate;
      GRANT INSERT (
        "id", "sessionId", "turnId", "taskId", "parentStepId", "ordinal",
        "attempt", "status", "inputSnapshotId", "inputThroughSequence",
        "consumedInputIds", "modelProfileSnapshot", "providerResponseId",
        "providerConversationId", "finishReason", "errorCode", "inputTokens",
        "outputTokens", "estimatedCostUsd", "durationMs", "startedAt",
        "completedAt", "createdAt"
      ) ON TABLE "agent_steps" TO applymate_candidate;
    END IF;
    IF had_table_update THEN
      REVOKE UPDATE ON TABLE "agent_steps" FROM applymate_candidate;
      GRANT UPDATE (
        "id", "sessionId", "turnId", "taskId", "parentStepId", "ordinal",
        "attempt", "status", "inputSnapshotId", "inputThroughSequence",
        "consumedInputIds", "modelProfileSnapshot", "providerResponseId",
        "providerConversationId", "finishReason", "errorCode", "inputTokens",
        "outputTokens", "estimatedCostUsd", "durationMs", "startedAt",
        "completedAt", "createdAt"
      ) ON TABLE "agent_steps" TO applymate_candidate;
    END IF;

    -- Table REVOKE also clears prior column ACLs in PostgreSQL. Restore only
    -- the exact old direct column grants that existed before that conversion.
    IF had_table_insert AND old_insert_columns IS NOT NULL THEN
      EXECUTE format('GRANT INSERT (%s) ON TABLE "agent_steps" TO applymate_candidate', old_insert_columns);
    END IF;
    IF had_table_insert AND old_insert_grantable_columns IS NOT NULL THEN
      EXECUTE format('GRANT INSERT (%s) ON TABLE "agent_steps" TO applymate_candidate WITH GRANT OPTION', old_insert_grantable_columns);
    END IF;
    IF had_table_update AND old_update_columns IS NOT NULL THEN
      EXECUTE format('GRANT UPDATE (%s) ON TABLE "agent_steps" TO applymate_candidate', old_update_columns);
    END IF;
    IF had_table_update AND old_update_grantable_columns IS NOT NULL THEN
      EXECUTE format('GRANT UPDATE (%s) ON TABLE "agent_steps" TO applymate_candidate WITH GRANT OPTION', old_update_grantable_columns);
    END IF;

    REVOKE INSERT ("usageObservation") ON TABLE "agent_steps" FROM applymate_candidate;
    REVOKE UPDATE ("usageObservation") ON TABLE "agent_steps" FROM applymate_candidate;
  END IF;
END
$$;

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const rlsRoot = fileURLToPath(new URL('../../prisma/rls/', import.meta.url))

describe('candidate RLS rollout SQL', () => {
  it('rejects missing or unexpected activation values and unprivileged migration logins', () => {
    const enable = readFileSync(`${rlsRoot}enable.sql`, 'utf8')
    const proof = readFileSync(`${rlsRoot}tenant-context-proof.sql`, 'utf8')
    expect(enable).toContain("current_setting('app.applymate_enable_rls', true) IS DISTINCT FROM 'on'")
    const identityGuard = proof.indexOf('rolname = session_user AND rolsuper')
    const roleCreation = proof.indexOf('CREATE ROLE applymate_tenant_proof_owner')
    expect(identityGuard).toBeGreaterThanOrEqual(0)
    expect(roleCreation).toBeGreaterThan(identityGuard)
    expect(proof).toContain('tenant proof setup requires the audited superuser migration login')
  })

  it('keeps activation deployment-gated and covers tenant child tables', () => {
    const enable = readFileSync(`${rlsRoot}enable.sql`, 'utf8')
    const proof = readFileSync(`${rlsRoot}tenant-context-proof.sql`, 'utf8')
    const sql = enable.replace('\\ir tenant-context-proof.sql', () => proof)
    expect(enable).toContain('\\ir tenant-context-proof.sql')
    expect(sql).toContain('DO $$')
    expect(sql).toContain('END $$;')
    expect(sql).toContain("current_setting('app.applymate_enable_rls', true) IS DISTINCT FROM 'on'")
    expect(sql).toContain("set_config('app.applymate_enable_rls_xid', txid_current()::text, true)")
    expect(sql).toContain("rolname = session_user AND rolsuper")
    expect(sql).toContain('tenant proof setup requires the audited superuser migration login')
    expect(sql).toContain('tenant proof setup requires one surrounding transaction')
    expect(sql).toContain('tenant proof setup requires the direct migration login')
    expect(sql).toContain('REVOKE applymate_tenant_proof_owner FROM CURRENT_USER')
    for (const table of ['"User"', '"application_tasks"', '"application_task_events"', '"apply_results"', '"form_patterns"', '"ai_budgets"', '"job_api_usage_events"', '"discovery_optimization_events"', '"ai_usage_events"', '"external_api_usage_events"', '"ai_budget_adjustments"', '"agent_sessions"', '"agent_turns"', '"agent_steps"', '"agent_inputs"', '"agent_items"', '"agent_events"', '"agent_outbox"', '"sub_agent_tasks"', '"agent_mailbox_messages"', '"agent_action_reservations"', '"support_cases"', '"support_case_messages"']) {
      expect(sql).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`)
    }
    expect(sql).toContain('candidate_application_task_event_isolation')
    expect(sql).toContain('candidate_form_pattern_isolation')
    expect(sql).toContain('candidate_ai_usage_event_isolation')
    expect(sql).toContain('candidate_job_api_usage_event_isolation')
    expect(sql).toContain('candidate_discovery_optimization_event_isolation')
    expect(sql).toContain('candidate_agent_session_isolation')
    expect(sql).toContain('candidate_agent_turn_isolation')
    expect(sql).toContain('candidate_agent_step_isolation')
    expect(sql).toContain('candidate_sub_agent_task_isolation')
    expect(sql).toContain('candidate_agent_input_isolation')
    expect(sql).toContain('candidate_agent_item_isolation')
    expect(sql).toContain('candidate_agent_event_isolation')
    expect(sql).toContain('candidate_agent_outbox_isolation')
    expect(sql).toContain('candidate_agent_mailbox_message_isolation')
    expect(sql).toContain('candidate_agent_action_reservation_isolation')
    expect(sql).toContain('candidate_support_case_message_isolation')
  })

  it('defines a non-login, non-bypass candidate role and keeps waits out of broad table grants', () => {
    const sql = readFileSync(`${rlsRoot}role-grants.sql`, 'utf8')
    expect(sql).toContain('CREATE ROLE applymate_candidate NOLOGIN NOSUPERUSER')
    expect(sql).toContain('NOBYPASSRLS')
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE')
    expect(sql).toContain('"form_patterns"')
    expect(sql).toContain('"ai_usage_events"')
    expect(sql).toContain('"job_api_usage_events"')
    expect(sql).toContain('"discovery_optimization_events"')
    for (const table of ['"agent_sessions"', '"agent_turns"', '"agent_steps"', '"sub_agent_tasks"', '"agent_inputs"', '"agent_items"', '"agent_events"', '"agent_outbox"', '"agent_action_reservations"']) {
      expect(sql).toContain(table)
    }
    expect(sql).toContain('GRANT SELECT ON TABLE "agent_wait_conditions" TO applymate_candidate')
    const broadGrantStart = sql.indexOf('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE')
    const broadGrantEnd = sql.indexOf('\nTO applymate_candidate;', broadGrantStart)
    expect(broadGrantStart).toBeGreaterThanOrEqual(0)
    expect(broadGrantEnd).toBeGreaterThan(broadGrantStart)
    expect(sql.slice(broadGrantStart, broadGrantEnd)).not.toContain('"agent_wait_conditions"')
    expect(sql.split(/\r?\n/).filter(line => line.includes('"agent_wait_conditions"'))).toEqual([
      'GRANT SELECT ON TABLE "agent_wait_conditions" TO applymate_candidate;',
    ])
    expect(sql).not.toContain('GRANT ALL PRIVILEGES ON ALL TABLES')
  })

  it('grants only the signed reviewed-version reader without artifact table access', () => {
    const sql = readFileSync(`${rlsRoot}role-grants.sql`, 'utf8')
    expect(sql).toContain('REVOKE ALL ON SCHEMA app_private FROM PUBLIC, applymate_candidate')
    expect(sql).toContain('GRANT USAGE ON SCHEMA app_private TO applymate_candidate')
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION app_private\.app_read_owned_reviewed_cover_letter_version\(text,\s*text,\s*text,\s*text,\s*integer,\s*text,\s*text,\s*text,\s*text,\s*text,\s*text\) TO applymate_candidate/)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION app_private\.app_read_owned_reviewed_cover_letter_version\(text,\s*text,\s*text,\s*text,\s*integer,\s*text,\s*text,\s*text,\s*text,\s*text,\s*text\) FROM PUBLIC, applymate_candidate/)
    expect(sql).not.toContain('agent_artifact_version')
    expect(sql).not.toContain('agent_artifact_review')
  })

  it('keeps agent wait visibility scoped to the current tenant', () => {
    const migration = readFileSync(fileURLToPath(new URL('../../prisma/migrations/20260908030000_add_agent_tool_result_references/migration.sql', import.meta.url)), 'utf8')
    expect(migration).toContain('ALTER TABLE "agent_wait_conditions" ENABLE ROW LEVEL SECURITY')
    expect(migration).toContain('CREATE POLICY agent_wait_condition_user_isolation')
    expect(migration).toContain('USING ("userId" = NULLIF(current_setting(\'app.user_id\', true), \'\'))')
    expect(migration).toContain('WITH CHECK ("userId" = NULLIF(current_setting(\'app.user_id\', true), \'\'))')
  })

  it('keeps exact source proofs private, tenant-scoped, and append-only', () => {
    const migration = readFileSync(fileURLToPath(new URL('../../prisma/migrations/20261130160000_agent_tool_source_proofs/migration.sql', import.meta.url)), 'utf8')
    expect(migration).toContain('ALTER TABLE "agent_tool_source_proofs" ENABLE ROW LEVEL SECURITY')
    expect(migration).toContain('CREATE POLICY agent_tool_source_proof_tenant_select')
    expect(migration).toContain('FOR SELECT')
    expect(migration).toContain('CREATE POLICY agent_tool_source_proof_tenant_insert')
    expect(migration).toContain('FOR INSERT')
    expect(migration).toContain('USING ("userId" = NULLIF(current_setting(\'app.user_id\', true), \'\'))')
    expect(migration).toContain('WITH CHECK ("userId" = NULLIF(current_setting(\'app.user_id\', true), \'\'))')
    expect(migration).toContain('"resultItemRevision" INTEGER NOT NULL')
    expect(migration).toContain('"resultItemRevision" >= 0')
    expect(migration).toContain('agent_tool_source_proofs_resultItemId_fkey')
    expect(migration).toContain('"proofSchemaVersion" = \'agent-harness.v2.scout-job-source-proof.v1\'')
    expect(migration).toContain('"materialDigest" ~ \'^[0-9a-f]{64}$\'')
    expect(migration).not.toMatch(/FOREIGN KEY \([^)]*resultItemRevision/)
    expect(migration).not.toContain('octet_length')
    expect(migration).not.toContain('ON UPDATE CASCADE')
    expect(migration).not.toContain('FOR UPDATE')
    expect(migration).not.toContain('FOR DELETE')
    expect(migration).not.toContain('GRANT ')
    expect(migration).not.toContain('CREATE VIEW')
    expect(migration).not.toContain('sanitizedJson')
  })
})

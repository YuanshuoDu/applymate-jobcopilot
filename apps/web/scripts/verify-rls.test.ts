import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('RLS deployment verifier contract', () => {
  it('keeps the production SQL deployment-gated and transaction-scoped', () => {
    const enable = readFileSync(new URL('../prisma/rls/enable.sql', import.meta.url), 'utf8')
    const proof = readFileSync(new URL('../prisma/rls/tenant-context-proof.sql', import.meta.url), 'utf8')
    const handoffProof = readFileSync(new URL('../prisma/rls/reviewed-fill-handoff-proof.sql', import.meta.url), 'utf8')
    const readme = readFileSync(new URL('../prisma/rls/README.md', import.meta.url), 'utf8')
    const sql = enable.replace('\\ir tenant-context-proof.sql', () => proof)
      .replace('\\ir reviewed-fill-handoff-proof.sql', () => handoffProof)
    expect(sql).toContain("current_setting('app.applymate_enable_rls', true) IS DISTINCT FROM 'on'")
    expect(sql).toContain('tenant proof setup requires the audited superuser migration login')
    expect(readme).toContain('direct, audited PostgreSQL superuser migration connection')
    expect(readme).toContain('psql --single-transaction --set ON_ERROR_STOP=1')
    expect(sql).toContain('tenant proof setup requires the audited superuser migration login')
    expect(sql).toContain("current_setting('app.user_id', true)")
    expect(sql).toContain('WITH CHECK ("userId" = app_current_user_id())')
    expect(sql).toContain("agent_turns")
    expect(sql).toContain('resolve_reviewed_fill_handoff_owner')
    expect(sql).toContain('reviewed_fill_handoff_owners')
    const verifier = readFileSync(new URL('./verify-rls.ts', import.meta.url), 'utf8')
    expect(verifier).toContain("has_table_privilege(current_user, expected.name, 'SELECT')")
  })
})

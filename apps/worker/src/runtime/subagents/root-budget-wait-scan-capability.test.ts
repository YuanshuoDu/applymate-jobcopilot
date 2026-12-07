import { describe, expect, it, vi } from "vitest"

import { postgresRootBudgetWaitScanCapability } from "./root-budget-wait-scan-capability.js"

type Row = Record<string, unknown>
const complete = { superuser: false, bypassRls: false, ownsAllGlobalTables: true, accessComplete: true,
  publicSchemaUsage: true, globalRlsActive: false, waitRlsEnabled: true, waitConstraintFunctions: true, bindingLockCapability: true }
function client(row: Row = complete) {
  const query = vi.fn(async (..._args: unknown[]) => ({ rows: [row], rowCount: 1 }))
  return { query }
}

describe("root budget wait scan capability", () => {
  it("accepts the complete resolver/handoff permission matrix for the actual connection role", async () => {
    const db = client()
    await expect(postgresRootBudgetWaitScanCapability.verify(db as never)).resolves.toBe(true)
    expect(db.query).toHaveBeenCalledOnce()
    const sql = String(db.query.mock.calls[0]?.[0])
    expect(sql).toContain("current_user")
    expect(sql).toContain("'public.agent_root_budget_waits', 'status', 'UPDATE'")
    expect(sql).toContain("'public.agent_root_budget_waits', 'matchedTaskIds', 'UPDATE'")
    expect(sql).toContain("'public.agent_turns', 'leaseOwnerId', 'UPDATE'")
    expect(sql).toContain("'public.agent_outbox', 'payload', 'UPDATE'")
    expect(sql).toContain("'public.agent_events', 'idempotencyKey', 'INSERT'")
    expect(sql).toContain("'public.agent_outbox', 'publishedAt', 'INSERT'")
    expect(sql).toContain("has_schema_privilege(current_user, 'public', 'USAGE')")
    expect(sql).toContain("agent_root_budget_wait_matched_ids_valid(jsonb,jsonb)")
    expect(sql).toContain("agent_internal.lock_agent_root_budget_wait_binding(text,text,text,text,text,text)")
    expect(sql).toContain("has_column_privilege(locker_role.rolname, 'public.agent_root_budget_wait_bindings', 'contextDigest', 'UPDATE')")
    expect(sql).toContain("pg_auth_members AS membership")
    expect(sql).toContain("pg_has_role(login.oid, reachable.oid, 'MEMBER')")
    expect(sql).toContain("pg_has_role(SESSION_USER, 'applymate_candidate', 'MEMBER')")
    expect(sql).toContain("pg_has_role(login.oid, candidate_role.oid, 'MEMBER')")
    expect(sql).not.toContain("has_any_column_privilege(current_user, 'public.agent_root_budget_wait_bindings', 'UPDATE')")
  })

  it("fails closed when globally visible SELECT rights exist but a required Wait write is missing", async () => {
    const db = client({ ...complete, accessComplete: false })
    await expect(postgresRootBudgetWaitScanCapability.verify(db as never)).resolves.toBe(false)
    const sql = String(db.query.mock.calls[0]?.[0])
    expect(sql).toContain("'public.agent_root_budget_waits', 'status', 'UPDATE'")
    expect(sql).toContain("'public.agent_root_budget_waits', 'result', 'UPDATE'")
  })

  it("fails closed when globally visible SELECT rights exist but required Turn or outbox writes are missing", async () => {
    for (const target of ["'public.agent_turns', 'revision', 'UPDATE'", "'public.agent_outbox', 'attemptCount', 'UPDATE'"]) {
      const db = client({ ...complete, accessComplete: false })
      await expect(postgresRootBudgetWaitScanCapability.verify(db as never)).resolves.toBe(false)
      expect(String(db.query.mock.calls[0]?.[0])).toContain(target)
    }
  })

  it("allows complete column-level grants while checking every write target and row-lock privilege", async () => {
    const db = client()
    await expect(postgresRootBudgetWaitScanCapability.verify(db as never)).resolves.toBe(true)
    const sql = String(db.query.mock.calls[0]?.[0])
    expect(sql).toContain("has_any_column_privilege(current_user, 'public.agent_items', 'UPDATE')")
    expect(sql).toContain("has_any_column_privilege(current_user, 'public.agent_events', 'UPDATE')")
    expect(sql).toContain("has_any_column_privilege('applymate_candidate', 'public.agent_root_budget_wait_bindings', 'UPDATE')")
    expect(sql).toContain("has_column_privilege(locker_role.rolname, 'public.agent_root_budget_wait_bindings', 'contextDigest', 'UPDATE')")
    expect(sql).toContain("has_column_privilege(current_user, 'public.agent_steps', 'status', 'UPDATE')")
  })

  it("rejects missing Wait RLS, active global RLS, missing schema/function rights, and query uncertainty", async () => {
    await expect(postgresRootBudgetWaitScanCapability.verify(client({ ...complete, waitRlsEnabled: false }) as never)).resolves.toBe(false)
    await expect(postgresRootBudgetWaitScanCapability.verify(client({ ...complete, globalRlsActive: true }) as never)).resolves.toBe(false)
    await expect(postgresRootBudgetWaitScanCapability.verify(client({ ...complete, publicSchemaUsage: false }) as never)).resolves.toBe(false)
    await expect(postgresRootBudgetWaitScanCapability.verify(client({ ...complete, waitConstraintFunctions: false }) as never)).resolves.toBe(false)
    await expect(postgresRootBudgetWaitScanCapability.verify(client({ ...complete, bindingLockCapability: false }) as never)).resolves.toBe(false)
    const failed = { query: vi.fn(async () => { throw new Error("catalog unavailable") }) }
    await expect(postgresRootBudgetWaitScanCapability.verify(failed as never)).resolves.toBe(false)
  })
})

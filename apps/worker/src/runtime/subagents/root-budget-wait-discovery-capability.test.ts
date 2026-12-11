import { describe, expect, it, vi } from "vitest"

import { CAPABILITY_SQL } from "./root-budget-wait-discovery-capability-sql.js"
import { postgresRootBudgetWaitDiscovery } from "./root-budget-wait-discovery-capability.js"

const token = "123e4567-e89b-42d3-a456-426614174000"
const identity = { database: "agent_test", databaseOid: "16384", serverAddress: "127.0.0.1", serverPort: 5432, serverVersion: "160006" }
const safe = { sessionUser: "applymate_root_wait_discovery_login", currentUser: "applymate_root_wait_discovery_login",
  ...identity, scannerRoleSafe: true, definerRoleSafe: true, candidateRoleSafe: true, roleGraphIsolated: true, schemaAclExact: true,
  functionShapeExact: true, functionAclExact: true, scannerCanExecute: true, waitRlsAndOwnerExact: true,
  definerPublicSchemaExact: true, waitPolicyExact: true, waitSequenceExact: true, waitTriggerExact: true,
  definerWaitAclExact: true, candidateWaitAclExact: true, privateTablesExact: true,
  privateAclExact: true, privatePoliciesExact: true, scannerHasNoTableAccess: true }
const ok = (rows: Record<string, unknown>[]) => ({ rows, rowCount: rows.length })

function pools(options: { scanner?: Record<string, unknown>; candidate?: Record<string, unknown>; queryError?: boolean } = {}) {
  const calls: Array<{ pool: "scanner" | "candidate"; sql: string; values: unknown[] }> = []
  const make = (name: "scanner" | "candidate", row: Record<string, unknown>) => ({
    async connect() {
      return {
        async query(sqlValue: unknown, valuesValue?: unknown[]) {
          const sql = String(sqlValue), values = valuesValue ?? []
          calls.push({ pool: name, sql, values })
          if (options.queryError) throw new Error("private query detail")
          if (sql.startsWith("SELECT current_database() AS \"database\"")) return ok([name === "scanner" ? row : options.candidate ?? identity])
          if (sql.startsWith("SELECT * FROM root_wait_discovery.claim_page")) return ok([{
            status: "claimed", capacityLimited: false, leaseToken: token, delivery: "fresh", protocolVersion: 1, waitId: "wait-a", discoverySequence: "1", userId: "user-a",
            sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", stepId: "step-a",
          }])
          if (sql.startsWith("SELECT root_wait_discovery.renew_page") || sql.startsWith("SELECT root_wait_discovery.ack_page")
            || sql.startsWith("SELECT root_wait_discovery.complete_candidate") || sql.startsWith("SELECT root_wait_discovery.defer_candidate"))
            return ok([{ accepted: values[0] === token }])
          return ok([row])
        },
        release: vi.fn(),
      }
    },
  })
  return { calls, scanner: make("scanner", options.scanner ?? safe), candidate: make("candidate", options.candidate ?? identity) }
}

describe("Root budget Wait restricted discovery capability", () => {
  it("keeps the catalog capability SQL syntactically complete", () => {
    expect(CAPABILITY_SQL).not.toMatch(/\bAS\s+column\b/i)
    expect(CAPABILITY_SQL).toContain("SELECT relation.oid, relation.relowner, relation.relrowsecurity, relation.relacl, relation.relkind")
    expect(CAPABILITY_SQL).toContain("has_any_column_privilege((SELECT oid FROM scanner), relation.oid, 'REFERENCES')))\n")
  })

  it("validates the actual private login, role graph, exact ACL, RLS policy, and same database server", async () => {
    const f = pools(), discovery = postgresRootBudgetWaitDiscovery(f.scanner as never, f.candidate as never)
    await expect(discovery.verify()).resolves.toBe(true)
    expect(f.calls).toHaveLength(2)
    const sql = f.calls.find(call => call.pool === "scanner")!.sql
    for (const required of ["session_user", "current_user", "pg_auth_members", "rolbypassrls", "rolinherit", "prosecdef",
      "search_path=pg_catalog", "aclexplode", "agent_root_budget_wait_discovery_select", "pg_get_expr",
      "agent_root_budget_waits", "agent_root_budget_waits_user_isolation", "applymate_candidate", "wait_sequences",
      "assign_wait_discovery_sequence", "candidateWaitAclExact", "has_any_column_privilege"]) expect(sql).toContain(required)
    expect(sql).toContain("pending_candidates")
    expect(sql).toContain("retry_queue")
    expect(sql).toContain('"definerPublicSchemaExact"')
  })

  it("rejects unsafe role/ACL state, SET ROLE identity, or a different database server", async () => {
    for (const patch of [{ currentUser: "applymate_candidate" }, { sessionUser: "postgres" }, { roleGraphIsolated: false },
      { candidateRoleSafe: false }, { candidateWaitAclExact: false }, { waitSequenceExact: false }, { waitTriggerExact: false },
      { definerRoleSafe: false }, { schemaAclExact: false }, { functionAclExact: false }, { waitPolicyExact: false },
      { definerWaitAclExact: false }, { privateTablesExact: false }, { privateAclExact: false }, { privatePoliciesExact: false },
      { scannerHasNoTableAccess: false }]) {
      const f = pools({ scanner: { ...safe, ...patch } })
      await expect(postgresRootBudgetWaitDiscovery(f.scanner as never, f.candidate as never).verify()).resolves.toBe(false)
    }
    const f = pools({ candidate: { ...identity, databaseOid: "16385" } })
    await expect(postgresRootBudgetWaitDiscovery(f.scanner as never, f.candidate as never).verify()).resolves.toBe(false)
  })

  it("uses only fixed, parameterized discovery functions and rejects malformed pages", async () => {
    const f = pools(), discovery = postgresRootBudgetWaitDiscovery(f.scanner as never, f.candidate as never)
    await expect(discovery.claimPage(25)).resolves.toMatchObject({ status: "claimed", candidates: [{ waitId: "wait-a" }] })
    expect(f.calls[0]?.sql).toContain("root_wait_discovery.claim_page($1)")
    expect(f.calls[0]?.values).toEqual([25])
    await expect(discovery.claimPage(1)).resolves.toBeNull()
    await expect(discovery.claimPage(101)).resolves.toBeNull()
    await expect(discovery.renewPage("forged-token")).resolves.toBe(false)
    const candidate = { delivery: "fresh" as const, protocolVersion: 1 as const, waitId: "wait-a", discoverySequence: "1", userId: "user-a",
      sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", stepId: "step-a" }
    await expect(discovery.completeCandidate(token, candidate)).resolves.toBe(true)
    await expect(discovery.deferCandidate(token, candidate, "unsupported_protocol")).resolves.toBe(true)
    await expect(discovery.acknowledgePage(token)).resolves.toBe(true)
    expect(f.calls.some(call => call.sql.includes('FROM "agent_root_budget_waits"'))).toBe(false)
  })

  it("treats connection and catalog uncertainty as unavailable without raw errors", async () => {
    const f = pools({ queryError: true }), discovery = postgresRootBudgetWaitDiscovery(f.scanner as never, f.candidate as never)
    await expect(discovery.verify()).resolves.toBe(false)
    await expect(discovery.claimPage(2)).resolves.toBeNull()
  })
})

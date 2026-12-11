import { describe, expect, it } from "vitest"

import { CAPABILITY_SQL } from "./root-budget-wait-discovery-capability-sql.js"

describe("Root Wait discovery catalog capability query", () => {
  it("keeps the query fixed and verifies every serving role and durable sequence object", () => {
    expect(CAPABILITY_SQL).toMatch(/^WITH scanner AS/)
    for (const required of ["session_user", "current_user", "applymate_root_wait_discovery_login", "applymate_root_wait_discovery_owner",
      "applymate_candidate", "pg_auth_members", "candidateWaitAclExact", "waitSequenceExact", "waitTriggerExact",
      "search_path=pg_catalog", "aclexplode", "pg_get_expr", "pg_catalog.strpos(pg_catalog.upper(function.prosrc), 'EXECUTE') = 0"])
      expect(CAPABILITY_SQL).toContain(required)
    expect(CAPABILITY_SQL).not.toContain("EXECUTE ")
    expect(CAPABILITY_SQL).not.toContain("format(")
  })

  it("requires the definer read policy plus the exact tenant policy as a closed policy set", () => {
    expect(CAPABILITY_SQL).toContain("count(*) = 2 AND pg_catalog.bool_and(policy.polpermissive")
    expect(CAPABILITY_SQL).toContain("AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS extra")
    expect(CAPABILITY_SQL).toContain("agent_root_budget_wait_discovery_select")
    expect(CAPABILITY_SQL).toContain("agent_root_budget_waits_user_isolation")
    expect(CAPABILITY_SQL).toContain("ARRAY[0::oid]")
    expect(CAPABILITY_SQL).toContain("root_wait_discovery_wait_sequence_candidate_read")
    expect(CAPABILITY_SQL).toContain("relation.relkind = 'r'")
    expect(CAPABILITY_SQL).toContain("relation.relowner NOT IN ((SELECT oid FROM definer), (SELECT oid FROM scanner), (SELECT oid FROM candidate))")
    expect(CAPABILITY_SQL).toContain("pg_catalog.pg_inherits AS inheritance")
    expect(CAPABILITY_SQL).toContain("SELECT count(*) = 1 FROM pg_catalog.pg_class AS only_sequence")
    expect(CAPABILITY_SQL).toContain("sequence.seqcache = 1 AND NOT sequence.seqcycle")
    expect(CAPABILITY_SQL).toContain("has_schema_privilege((SELECT oid FROM scanner), schema.oid, 'CREATE')")
  })
})

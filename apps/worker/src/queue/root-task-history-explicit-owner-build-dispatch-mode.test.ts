import { describe, expect, it, vi } from "vitest"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME,
  ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE,
} from "./root-task-history-eligible-owner-build-job.js"
import {
  hasExplicitOwnerBuildNominationCapability, ownerBuildDispatchQueueName, ownerBuildNominationSql,
} from "./root-task-history-explicit-owner-build-dispatch-mode.js"

describe("explicit owner build nomination capability", () => {
  it("uses the distinct Queue and four-column selector for the explicit mode", () => {
    expect(ownerBuildDispatchQueueName()).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME)
    expect(ownerBuildDispatchQueueName(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE)).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME)
    expect(ownerBuildDispatchQueueName("unknown" as never)).toBeUndefined()
    expect(ownerBuildNominationSql(undefined)).toContain("public.nominate_agent_owner_history_builds(")
    const sql = ownerBuildNominationSql(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE)
    expect(sql).toContain("public.nominate_agent_owner_history_builds_v3(")
    expect(sql).not.toContain("public.nominate_agent_owner_history_builds(")
    expect(sql.match(/AS "(?:userId|jobId|createdAt|id)"/g)).toHaveLength(4)
    expect(() => ownerBuildNominationSql("unknown" as never)).toThrow("owner_history_nomination_resource_invalid")
  })

  it("attests the exact effective role and restricted routine on the same connection", async () => {
    const query = vi.fn().mockResolvedValue({ command: "SELECT", rowCount: 1, rows: [{ allowed: true }] })
    await expect(hasExplicitOwnerBuildNominationCapability({ query } as never)).resolves.toBe(true)
    const [[sql, bindings]] = query.mock.calls
    expect(sql).toContain("role.rolname = CURRENT_USER")
    expect(sql).toContain("routine.prosecdef")
    expect(sql).toContain("pg_catalog.has_any_column_privilege")
    expect(sql).toContain("pg_catalog.aclexplode")
    expect(bindings).toEqual([
      "applymate_owner_history_build_v3_nominator", "public.nominate_agent_owner_history_builds_v3(timestamptz,text,integer)",
      "public.nominate_agent_owner_history_builds(timestamptz,text,integer)", "applymate_owner_history_build_nominator",
    ])
  })

  it.each([
    { command: "SELECT", rowCount: 0, rows: [] },
    { command: "SELECT", rowCount: 1, rows: [{ allowed: false }] },
    { command: "SELECT", rowCount: 1, rows: [{ allowed: "true" }] },
    { command: "SELECT", rowCount: 1, rows: [{ allowed: true }, { allowed: true }] },
    { command: "UPDATE", rowCount: 1, rows: [{ allowed: true }] },
  ])("rejects an absent or unconfirmed role attestation %#", async result => {
    const query = vi.fn().mockResolvedValue(result)
    await expect(hasExplicitOwnerBuildNominationCapability({ query } as never)).resolves.toBe(false)
  })
})

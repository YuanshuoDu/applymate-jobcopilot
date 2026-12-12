import { describe, expect, it } from "vitest"
import { rootTaskHistoryEligibleSql } from "./root-task-history-eligible-window-sql.js"

describe("eligible history seek SQL", () => {
  it.each(["first", "after"] as const)("keeps %s scoped and limited to one index position", kind => {
    const sql = rootTaskHistoryEligibleSql(kind)
    expect(sql).toContain('candidate."userId" = $1 AND candidate."semanticsVersion" = $2')
    expect(sql).toContain('candidate."sourceGeneration" = $3::bigint AND candidate."scopeKey" = $4')
    expect(sql).toContain(kind === "first" ? 'candidate."terminalWitnessXid8" < $5::xid8'
      : '< ($5::xid8, $6::text COLLATE "C", $7::text COLLATE "C", $8::text COLLATE "C")')
    expect(sql).toMatch(/LIMIT 1$/)
  })

  it("binds a nearest Session run and its primary-key endpoints without widening either seek", () => {
    const sql = rootTaskHistoryEligibleSql("run")
    expect(sql).toContain('run."scopeKey" = $4 AND run."sessionId" = $5')
    expect(sql).toContain('newest."candidateId" = run."newestCandidateId" LIMIT 1')
    expect(sql).toContain('oldest."candidateId" = run."oldestCandidateId" LIMIT 1')
    expect(sql.match(/LIMIT 1/g)).toHaveLength(3)
  })
})

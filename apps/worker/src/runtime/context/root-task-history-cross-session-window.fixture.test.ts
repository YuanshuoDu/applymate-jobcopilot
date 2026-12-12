import { describe, expect, it } from "vitest"
import { projectRootTaskHistoryExplainPlan } from "./root-task-history-cross-session-window.fixture.js"

describe("cross-session Root history EXPLAIN projection", () => {
  it("keeps bounded pre-LIMIT counters and discards plan identifiers", () => {
    const projection = projectRootTaskHistoryExplainPlan([{ Plan: {
      "Node Type": "Limit", "Actual Rows": 64, "Actual Loops": 1,
      Plans: [{ "Node Type": "WindowAgg", "Actual Rows": 80, "Actual Loops": 1,
        "Shared Hit Blocks": 11, Plans: [{ "Node Type": "Seq Scan", "Relation Name": "private_fixture_table",
          "Actual Rows": 80, "Actual Loops": 1 }] }],
    } }])

    expect(projection?.limitRows).toBe(64)
    expect(projection?.preLimitMaxActualRows).toBe(80)
    expect(projection?.nodes.map(node => node.nodeType).join(",")).toBe("Limit,WindowAgg,Seq Scan")
    expect(projection?.nodes.some(node => node.beforeLimit && node.nodeType === "WindowAgg")).toBe(true)
    expect(JSON.stringify(projection).includes("private_fixture_table")).toBe(false)
  })

  it("rejects malformed or unbounded plan envelopes", () => {
    expect(projectRootTaskHistoryExplainPlan("not-json")).toBeUndefined()
    expect(projectRootTaskHistoryExplainPlan([{ Plan: { "Node Type": "Seq Scan" } }])).toBeUndefined()
    const wide = { "Node Type": "Limit", "Actual Rows": 1,
      Plans: Array.from({ length: 48 }, () => ({ "Node Type": "Other Private Node", "Actual Rows": 1 })) }
    const bounded = projectRootTaskHistoryExplainPlan([{ Plan: wide }])
    expect(bounded?.nodes.length).toBe(32)
  })
})

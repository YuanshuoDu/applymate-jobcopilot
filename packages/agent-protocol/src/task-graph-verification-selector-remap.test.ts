import { describe, expect, it } from "vitest"
import { remapTaskGraphVerificationCheckSelectors } from "./task-graph-verification-selector-remap.js"

describe("typed verification selector remap", () => {
  it("remaps only recognized dependency fields and keeps authored order", () => {
    const mapping = new Map([["old-z", "new-z"], ["old-a", "new-a"]])
    const checks = [
      { kind: "findings_from_scout_dependency", dependencyNodeKey: "old-z" },
      { kind: "findings_cover_scout_candidates_gte", dependencyNodeKey: "old-a", minimumPercent: 50 },
      { kind: "findings_from_scout_union", dependencyNodeKeys: ["old-z", "external", "old-a"] },
      { kind: "findings_cover_scout_candidate_union_gte", dependencyNodeKeys: ["old-a", "old-z"], minimumPercent: 50 },
      { kind: "findings_cover_each_scout_candidates_gte", dependencyNodeKeys: ["old-z", "old-a"], minimumPercent: 75 },
    ]
    expect(checks.map(check => remapTaskGraphVerificationCheckSelectors(check, mapping))).toEqual([
      { ...checks[0], dependencyNodeKey: "new-z" }, { ...checks[1], dependencyNodeKey: "new-a" },
      { ...checks[2], dependencyNodeKeys: ["new-z", "external", "new-a"] },
      { ...checks[3], dependencyNodeKeys: ["new-a", "new-z"] }, { ...checks[4], dependencyNodeKeys: ["new-z", "new-a"] },
    ])
  })

  it("leaves unrelated kinds and malformed selector checks untouched", () => {
    const mapping = new Map([["old", "new"]])
    for (const check of [
      { kind: "finding_count_gte", dependencyNodeKey: "old", minimum: 1 },
      { kind: "findings_from_scout_union", dependencyNodeKeys: ["old", 5] },
      { kind: "findings_from_scout_dependency", dependencyNodeKeys: ["old"] },
    ]) expect(remapTaskGraphVerificationCheckSelectors(check, mapping)).toBe(check)
  })
})

import { describe, expect, it } from "vitest"
import type { TaskGraphProposal } from "../planning/task-graph.js"
import { projectTaskGraphRepairDependentIndexes } from "./task-graph-repair-dependents.js"

const block = (nodeIndex: number, criterionIndexes = [0]) => ({ nodeIndex, criterionIndexes })
const node = (key: string, dependsOn: readonly string[] = []) => ({ key, templateId: "analyst", goal: key,
  successCriteria: ["Complete the bounded work"], dependsOn: [...dependsOn] })
const repair = (key: string, dependsOn: readonly string[] = [], criterionIds: readonly string[] = ["failed"], target = key) => ({
  ...node(key, dependsOn), repairOf: { graphRootTaskId: "root-1", nodeKey: `target-${target}`, taskId: `${target}-task`, criterionIds: [...criterionIds] },
  verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst",
    criteria: criterionIds.map(id => ({ id, check: { kind: "finding_count_gte", minimum: 1 } })) },
})
const proposal = (nodes: readonly unknown[]) => ({ expectedRevision: 7, nodes }) as TaskGraphProposal

describe("TaskGraph repair dependent projection", () => {
  it("projects forward references, fan-in, independent blocked seeds, and unrelated work in source order", () => {
    const value = proposal([
      node("join", ["left", "right"]), repair("repair-a"), repair("repair-b", [], ["failed"], "b"),
      node("left", ["repair-a"]), node("right", ["repair-b"]), node("downstream", ["join"]),
      node("independent"), node("external-only", ["persisted-node"]),
    ])
    expect(projectTaskGraphRepairDependentIndexes(value, [block(1), block(2)])).toEqual([0, 3, 4, 5])
  })

  it("projects one blocked seed through both sides of a true diamond", () => {
    const value = proposal([node("join", ["left", "right"]), repair("repair"), node("left", ["repair"]),
      node("right", ["repair"]), node("after-join", ["join"])])
    expect(projectTaskGraphRepairDependentIndexes(value, [block(1)])).toEqual([0, 2, 3, 4])
  })

  it("keeps nested blocked seeds excluded while deferring their other descendants", () => {
    const value = proposal([repair("repair-a"), repair("repair-b", ["repair-a"], ["failed"], "b"),
      node("downstream", ["repair-b"])])
    expect(projectTaskGraphRepairDependentIndexes(value, [block(0), block(1)])).toEqual([2])
  })

  it("treats a partial-criterion repair as a blocked node and ignores external graph dependencies", () => {
    const value = proposal([repair("repair", [], ["passed", "failed"]), node("downstream", ["repair"]),
      node("external-dependent", ["persisted-node"])])
    expect(projectTaskGraphRepairDependentIndexes(value, [block(0, [1])])).toEqual([1])
  })

  it("preserves the single-node case and returns an empty list when no in-batch work depends on it", () => {
    expect(projectTaskGraphRepairDependentIndexes(proposal([repair("repair")]), [block(0)])).toEqual([])
    expect(projectTaskGraphRepairDependentIndexes(proposal([repair("repair"), node("other")]), [block(0)])).toEqual([])
  })

  it.each([
    ["duplicate keys", [repair("same"), node("same")], [block(0)]],
    ["duplicate dependency edges", [repair("repair", ["external", "external"])], [block(0)]],
    ["self dependency", [repair("repair", ["repair"])], [block(0)]],
    ["cycle", [repair("repair", ["other"]), node("other", ["repair"])], [block(0)]],
    ["empty key", [repair("  ")], [block(0)]],
    ["invalid repair position", [repair("repair")], [block(3)]],
    ["invalid criterion position", [repair("repair")], [block(0, [1])]],
  ])("fails closed for %s", (_name, nodes, blocks) => {
    expect(projectTaskGraphRepairDependentIndexes(proposal(nodes as readonly unknown[]), blocks)).toBeUndefined()
  })

  it("fails closed for accessor and sparse dependency arrays without invoking accessors", () => {
    let reads = 0
    const accessor = { ...repair("repair") }
    Object.defineProperty(accessor, "dependsOn", { enumerable: true, get: () => { reads += 1; return [] } })
    expect(projectTaskGraphRepairDependentIndexes(proposal([accessor]), [block(0)])).toBeUndefined()
    expect(reads).toBe(0)
    const sparseNode = { ...repair("repair"), dependsOn: new Array(1) }
    expect(projectTaskGraphRepairDependentIndexes(proposal([sparseNode]), [block(0)])).toBeUndefined()
  })

  it("fails closed for sparse node lists and malformed positional block arrays", () => {
    const nodes = new Array(1)
    expect(projectTaskGraphRepairDependentIndexes(proposal(nodes), [block(0)])).toBeUndefined()
    const blocks = new Array(1)
    expect(projectTaskGraphRepairDependentIndexes(proposal([repair("repair")]), blocks)).toBeUndefined()
  })

  it("uses raw key equality and accepts ordinary padded nonblank graph text", () => {
    const value = proposal([repair(" repair "), node(" consumer ", [" repair "])])
    expect(projectTaskGraphRepairDependentIndexes(value, [block(0)])).toEqual([1])
  })
})

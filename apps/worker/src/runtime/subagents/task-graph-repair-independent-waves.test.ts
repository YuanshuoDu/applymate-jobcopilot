import { describe, expect, it } from "vitest"
import type { TaskGraphNodeProposal, TaskGraphProposal } from "../planning/task-graph.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { projectTaskGraphRepairIndependentWaves } from "./task-graph-repair-independent-waves.js"

const scout = (key: string, dependsOn: string[] = []): TaskGraphNodeProposal => ({ key, templateId: "scout", goal: `Find ${key}`,
  successCriteria: ["Find candidates"], dependsOn, verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
    role: "scout", criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
const analyst = (key: string, dependsOn: string[] = [], sources = dependsOn): TaskGraphNodeProposal => ({ key, templateId: "analyst",
  goal: `Review ${key}`, successCriteria: ["Review findings"], dependsOn, verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
    role: "analyst", criteria: sources.length > 1 ? [{ id: "sources", check: { kind: "findings_from_scout_union", dependencyNodeKeys: sources } }]
      : sources.length === 1 ? [{ id: "source", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: sources[0]! } }]
        : [{ id: "count", check: { kind: "finding_count_gte", minimum: 1 } }] } })
const repair = (key = "repair"): TaskGraphNodeProposal => ({ key, templateId: "scout", goal: "Retry one criterion",
  successCriteria: ["Find candidates"], dependsOn: [], repairOf: { graphRootTaskId: "root-1", nodeKey: "original", taskId: "task-1", criterionIds: ["count"] },
  verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
    criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
const proposal = (nodes: readonly TaskGraphNodeProposal[]): TaskGraphProposal => ({ expectedRevision: 7, nodes })
const block = [{ nodeIndex: 0, criterionIndexes: [0] }] as const

describe("TaskGraph repair independent waves", () => {
  it("keeps independent typed work and its prerequisites while excluding repairs and their descendants", () => {
    const graph = proposal([repair(), { key: "repair-child", templateId: "prepare", goal: "Prepare", successCriteria: ["Prepare"], dependsOn: ["repair"] },
      scout("source-a"), analyst("review-a", ["source-a"]),
      { key: "unsupported", templateId: "execute", goal: "Execute", successCriteria: ["Execute"], dependsOn: ["source-a"] },
      analyst("blocked-descendant", ["repair-child", "unsupported"]), scout("source-b")])
    expect(projectTaskGraphRepairIndependentWaves(graph, block)).toEqual([[2, 6], [3]])
  })

  it("orders forward references, fan-in, and independent components by earliest dependency level", () => {
    const graph = proposal([analyst("join", ["right", "left"], ["right", "left"]), scout("left"), scout("right"), scout("solo"), repair()])
    expect(projectTaskGraphRepairIndependentWaves(graph, [{ nodeIndex: 4, criterionIndexes: [0] }])).toEqual([[1, 2, 3], [0]])
  })

  it("preserves a diamond dependency in its original three levels", () => {
    const graph = proposal([repair(), scout("root"), scout("left", ["root"]), scout("right", ["root"]),
      analyst("join", ["left", "right"], ["left", "right"])])
    expect(projectTaskGraphRepairIndependentWaves(graph, block)).toEqual([[1], [2, 3], [4]])
  })

  it("excludes nodes with external dependencies and all their descendants without dropping independent work", () => {
    const graph = proposal([repair(), scout("independent"), scout("external-child", ["older-node"]),
      analyst("downstream", ["external-child"]), analyst("safe-review", ["independent"])])
    expect(projectTaskGraphRepairIndependentWaves(graph, block)).toEqual([[1], [4]])
  })

  it("excludes a typed node whose verification source is not an explicit prerequisite", () => {
    const graph = proposal([repair(), scout("kept"), analyst("wrong-edge", [], ["older-scout"]), analyst("descendant", ["wrong-edge"])])
    expect(projectTaskGraphRepairIndependentWaves(graph, block)).toEqual([[1]])
  })

  it("omits an empty hint when no independent typed node survives", () => {
    const graph = proposal([repair(), { key: "prepare", templateId: "prepare", goal: "Prepare", successCriteria: ["Prepare"], dependsOn: [] }])
    expect(projectTaskGraphRepairIndependentWaves(graph, block)).toBeUndefined()
  })

  it("excludes non-exhausted repairs and their descendants", () => {
    const otherRepair = { ...repair("other-repair"), repairOf: { ...repair().repairOf!, nodeKey: "other-target", taskId: "task-2" } }
    const graph = proposal([repair(), otherRepair, { key: "other-child", templateId: "prepare", goal: "Prepare",
      successCriteria: ["Prepare"], dependsOn: ["other-repair"] }, scout("independent")])
    expect(projectTaskGraphRepairIndependentWaves(graph, block)).toEqual([[3]])
  })

  it.each([
    ["cycle", [repair(), scout("a", ["b"]), scout("b", ["a"])]],
    ["duplicate key", [repair(), scout("same"), scout("same")]],
    ["duplicate edge", [repair(), scout("source"), analyst("review", ["source", "source"]) ]],
    ["malformed typed verification", [repair(), { ...scout("bad"), verification: { role: "scout" } }]],
  ])("fails closed for %s", (_label, nodes) => {
    expect(projectTaskGraphRepairIndependentWaves(proposal(nodes as TaskGraphNodeProposal[]), block)).toBeUndefined()
  })

  it("rejects sparse arrays and accessor-backed node fields without invoking getters", () => {
    let reads = 0
    const accessor = Object.defineProperty({ ...scout("bad") }, "dependsOn", { enumerable: true, get: () => { reads += 1; return [] } })
    const sparse = [repair()] as TaskGraphNodeProposal[]
    sparse.length = 3
    sparse[2] = scout("valid")
    expect(projectTaskGraphRepairIndependentWaves(proposal([repair(), accessor as TaskGraphNodeProposal]), block)).toBeUndefined()
    expect(projectTaskGraphRepairIndependentWaves(proposal(sparse), block)).toBeUndefined()
    expect(reads).toBe(0)
  })
})

import { describe, expect, it } from "vitest"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import type { TaskGraphProposal } from "../planning/task-graph.js"
import {
  createRepairRepetitionRecoveryFingerprint,
  sealRepairRepetitionPrior,
  takeRepairRepetitionPrior,
} from "./task-graph-repair-restart.js"

const scope = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a" }
const verification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout" as const,
  criteria: [{ id: "count", check: { kind: "candidate_count_gte" as const, minimum: 2 } }] }
function proposal(overrides: Record<string, unknown> = {}): TaskGraphProposal {
  return { expectedRevision: 7, nodes: [{ key: "repair-a", templateId: "scout", goal: "Try again", successCriteria: ["Find roles"],
    dependsOn: [], verification, repairOf: { graphRootTaskId: "root-a", nodeKey: "target", taskId: "target-task", criterionIds: ["count"] }, ...overrides }] }
}
const blocks = [{ nodeIndex: 0, criterionIndexes: [0] }] as const
function fingerprint(input: Partial<Parameters<typeof createRepairRepetitionRecoveryFingerprint>[0]> = {}) {
  return createRepairRepetitionRecoveryFingerprint({ scope, inputThroughSequence: 11n, graphRevision: 7, proposal: proposal(), blocks, ...input })
}
function seal(overrides: Partial<Parameters<typeof sealRepairRepetitionPrior>[0]> = {}) {
  return sealRepairRepetitionPrior({ scope, stepId: "prior-step", inputThroughSequence: 11n, proposal: proposal(), blocks, ...overrides })
}

describe("repair repetition restart handoff", () => {
  it("seals only an opaque one-use handle with no serialized private evidence", () => {
    const prior = seal()
    expect(prior).toBeDefined()
    expect(Object.keys(prior!)).toEqual([])
    expect(JSON.stringify(prior)).toBe("{}")
    expect(takeRepairRepetitionPrior(prior)).toMatchObject({ stepId: "prior-step", recoveryFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(takeRepairRepetitionPrior(prior)).toBeUndefined()
  })

  it("ignores only the new proposal key and explanatory wording", () => {
    const changed = proposal({ key: "renamed", goal: "Another explanation", successCriteria: ["Different words"] })
    expect(fingerprint({ proposal: changed })).toBe(fingerprint())
  })

  it.each([
    ["user", { scope: { ...scope, userId: "other" } }],
    ["session", { scope: { ...scope, sessionId: "other" } }],
    ["turn", { scope: { ...scope, turnId: "other" } }],
    ["root", { scope: { ...scope, rootTaskId: "other" } }],
    ["revision", { graphRevision: 8, proposal: { ...proposal(), expectedRevision: 8 } }],
    ["input cursor", { inputThroughSequence: 12n }],
    ["target task", { proposal: proposal({ repairOf: { graphRootTaskId: "root-a", nodeKey: "target", taskId: "other", criterionIds: ["count"] } }) }],
    ["criterion", { proposal: proposal({
      verification: { ...verification, criteria: [{ id: "amount", check: { kind: "candidate_count_gte" as const, minimum: 2 } }] },
      repairOf: { graphRootTaskId: "root-a", nodeKey: "target", taskId: "target-task", criterionIds: ["amount"] },
    }) }],
    ["template", { proposal: proposal({ templateId: "analyst" }) }],
    ["dependency", { proposal: proposal({ dependsOn: ["other"] }) }],
    ["typed checks", { proposal: proposal({ verification: { ...verification, criteria: [
      { id: "count", check: { kind: "candidate_count_gte" as const, minimum: 3 } },
    ] } }) }],
  ])("changes the stable key when %s changes", (_name, change) => {
    expect(fingerprint(change as Partial<Parameters<typeof createRepairRepetitionRecoveryFingerprint>[0]>))
      .not.toBe(fingerprint())
  })

  it("compares a valid changed exhausted subset", () => {
    const checks = { ...verification, criteria: [...verification.criteria,
      { id: "evidence", check: { kind: "evidence_count_gte" as const, minimum: 1 } }] }
    const twoCriteria = proposal({ verification: checks,
      repairOf: { graphRootTaskId: "root-a", nodeKey: "target", taskId: "target-task", criterionIds: ["count", "evidence"] } })
    const first = fingerprint({ proposal: twoCriteria, blocks: [{ nodeIndex: 0, criterionIndexes: [0] }] })
    const changed = fingerprint({ proposal: twoCriteria, blocks: [{ nodeIndex: 0, criterionIndexes: [1] }] })
    expect(first).toBeDefined()
    expect(changed).toBeDefined()
    expect(changed).not.toBe(first)
  })

  it("rejects mixed, malformed, missing, and graph-root-mismatched prior evidence without throwing", () => {
    expect(seal({ proposal: { expectedRevision: 7, nodes: [] } })).toBeUndefined()
    expect(seal({ proposal: { expectedRevision: 7, nodes: [proposal().nodes[0]!, proposal().nodes[0]!] } })).toBeUndefined()
    expect(seal({ blocks: [{ nodeIndex: 1, criterionIndexes: [0] }] })).toBeUndefined()
    expect(seal({ blocks: [{ nodeIndex: 0, criterionIndexes: [1] }] })).toBeUndefined()
    expect(seal({ blocks: [{ nodeIndex: 0, criterionIndexes: [0, 0] }] })).toBeUndefined()
    expect(seal({ inputThroughSequence: -1n })).toBeUndefined()
    expect(seal({ proposal: proposal({ repairOf: { nodeKey: "target", taskId: "target-task", criterionIds: ["count"] } }) })).toBeUndefined()
    expect(() => seal({ proposal: null as unknown as TaskGraphProposal })).not.toThrow()
    expect(seal({ proposal: null as unknown as TaskGraphProposal })).toBeUndefined()
    expect(seal({ proposal: proposal({ repairOf: { graphRootTaskId: "foreign-root", nodeKey: "target", taskId: "target-task", criterionIds: ["count"] } }) })).toBeUndefined()
  })

  it("does not bind extra live lease fields into the recovered identity", () => {
    const liveScope = { ...scope, turnLeaseOwner: "old-worker", turnLeaseVersion: 4, parentAttemptCount: 1, stepId: "old-step" }
    expect(fingerprint({ scope: liveScope })).toBe(fingerprint({ scope }))
  })
})

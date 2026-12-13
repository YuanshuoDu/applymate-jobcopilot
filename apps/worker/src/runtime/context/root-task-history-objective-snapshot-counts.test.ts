import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { toRepositoryJson } from "../turns/turn-engine-output.js"
import {
  createRootTaskHistoryObjectiveCountsPayload, readRetainedRootTaskHistoryObjectiveCounts,
  readRootTaskHistoryObjectiveCounts, rootTaskHistoryObjectiveCountsKey,
} from "./root-task-history-objective-snapshot-counts.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"

type Outcome = ValidatedRootTaskHistoryOutcome
type Node = Outcome["taskGraph"]["nodes"][number]

function source(): Outcome {
  const projection = {
    schemaVersion: "agent-harness.v2.task-graph.result-projection", trust: "untrusted", availability: "available",
    role: "scout", status: "completed", candidateCount: 0, evidenceCount: 0, candidates: [],
  }
  return {
    sourceTurnId: "source-turn", sourceRootTaskId: "source-root", sourceSessionDiffers: true,
    terminalSequence: 4n, terminalXid8: "10", terminalWitnessEventId: "source-witness",
    sourceNodeOrdinals: [2, 1],
    taskGraph: { revision: 1, nodes: [
      { templateId: "scout", status: "completed", resultProjection: projection },
      { templateId: "scout", status: "completed", resultProjection: { ...projection, candidateCount: 1,
        candidates: [{ jobId: "private-source-job", source: "other", evidenceKinds: [] }] } },
    ] as readonly unknown[] as readonly Node[] },
  }
}

function snapshot() {
  const raw = source()
  const retained: Outcome = {
    ...raw, sourceNodeOrdinals: [2],
    taskGraph: { revision: 1, nodes: [{ templateId: "scout", status: "completed" } as Node] },
  }
  const base = { id: "v2-event", payload: { sessionId: "session", identity: { owner: "owner", version: 3 } } }
  const payload = createRootTaskHistoryObjectiveCountsPayload(base, [retained], [raw])!
  return { base, payload, retained, raw }
}

describe("Objective snapshot reported counts", () => {
  it("binds a closed zero count to the exact retained source node and canonical JSONB", () => {
    const { base, payload, retained } = snapshot()
    expect(payload.entries).toEqual([{ outcomePosition: 1, nodeOrdinal: 2, role: "scout", count: 0, resultStatus: "completed" }])
    expect(JSON.stringify(payload)).not.toContain("private-source-job")
    expect(rootTaskHistoryObjectiveCountsKey(base.id)).toMatch(/^root-task-history-objective-reported-counts:[0-9a-f]{64}:v1$/)
    const reordered = { ...base, payload: { identity: { version: 3, owner: "owner" }, sessionId: "session" } }
    const selected = readRootTaskHistoryObjectiveCounts(reordered, [retained], payload)
    expect(selected?.payload).toEqual(payload)
    expect(readRetainedRootTaskHistoryObjectiveCounts(retained)).toBeUndefined()
    const [bound] = selected!.attach()
    expect(bound).toEqual(retained)
    expect(readRetainedRootTaskHistoryObjectiveCounts(bound)).toEqual([{ role: "scout", candidateCount: 0, resultStatus: "completed" }])
    expect(readRetainedRootTaskHistoryObjectiveCounts({ ...bound })).toBeUndefined()
    expect(Object.isFrozen(bound?.taskGraph.nodes[0])).toBe(true)
  })

  it("omits unverified, ambiguous, or nonretained source observations", () => {
    const { base, retained, raw } = snapshot()
    for (const captured of [
      [raw, raw],
      [{ ...raw, terminalWitnessEventId: "foreign-witness" }],
      [{ ...raw, sourceSessionDiffers: false }],
      [{ ...raw, taskGraph: { ...raw.taskGraph, revision: 2 } }],
      [{ ...raw, taskGraph: { ...raw.taskGraph, nodes: [{ ...raw.taskGraph.nodes[0]!, resultProjection: undefined }, raw.taskGraph.nodes[1]!] } }],
    ]) {
      expect(createRootTaskHistoryObjectiveCountsPayload(base, [retained], captured)).toBeUndefined()
    }
  })

  it("fails closed on malformed role, position, value, duplicate, or changed base", () => {
    const { base, payload, retained } = snapshot()
    const [entry] = payload.entries
    for (const invalid of [
      { ...payload, schemaVersion: "unknown" },
      { ...payload, snapshotEventId: "another-event" },
      { ...payload, snapshotDigest: "0".repeat(64) },
      { ...payload, entries: [entry, entry] },
      { ...payload, entries: [undefined, entry] },
      { ...payload, entries: [{ ...entry, outcomePosition: 2 }] },
      { ...payload, entries: [{ ...entry, nodeOrdinal: 1 }] },
      { ...payload, entries: [{ ...entry, role: "analyst" }] },
      { ...payload, entries: [{ ...entry, count: -1 }] },
      { ...payload, entries: [{ ...entry, count: Number.POSITIVE_INFINITY }] },
      { ...payload, entries: [{ ...entry, count: Number.MAX_SAFE_INTEGER }] },
      { ...payload, entries: [{ ...entry, resultStatus: "failed" }] },
      { ...payload, entries: [{ ...entry, evidence: ["unexpected"] }] },
    ]) {
      expect(readRootTaskHistoryObjectiveCounts(base, [retained], invalid)).toBeUndefined()
    }
    const changed = { ...base, payload: { ...base.payload, sessionId: "foreign-session" } }
    expect(readRootTaskHistoryObjectiveCounts(changed, [retained], payload)).toBeUndefined()
    expect(readRetainedRootTaskHistoryObjectiveCounts(retained)).toBeUndefined()
  })

  it("drops the entire enrichment before exceeding the combined 8 KiB budget", () => {
    const { base, retained, raw, payload } = snapshot()
    const fullBase = { ...base, payload: { ...base.payload, pad: "x".repeat(8100) } }
    expect(createRootTaskHistoryObjectiveCountsPayload(fullBase, [retained], [raw])).toBeUndefined()
    const exactDigest = createHash("sha256").update(JSON.stringify(toRepositoryJson(fullBase.payload))).digest("hex")
    expect(readRootTaskHistoryObjectiveCounts(fullBase, [retained], { ...payload, snapshotDigest: exactDigest })).toBeUndefined()
  })
})

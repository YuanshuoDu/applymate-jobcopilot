import { describe, expect, it } from "vitest"
import type { NativeVerificationControlTask } from "./native-verification-pg-request.js"
import type { LoadedGraph } from "./task-graph-pg-state.js"
import { filterProvenStaleSponsorshipControls } from "./task-graph-final-sponsorship-control-current.js"

describe("final sponsorship current-control filter", () => {
  it("filters older root and exact current-task attempts but keeps the current receipt", () => {
    const controls = [control("root-old", 1, "scout-1", 2), control("scout-old", 2, "scout-1", 1), control("current", 2, "scout-1", 2)]
    expect(filterProvenStaleSponsorshipControls(controls, scope(graph("scout-1", 2), 2, ["scout-1"])))
      .toEqual([controls[2]])
  })

  it("filters a non-applicable Scout only when its exact graph task and attempt are known", () => {
    const stale = control("retired", 2, "scout-old", 1)
    const unprovable = control("missing", 2, "scout-missing", 1)
    const loaded = graph("scout-old", 2)
    expect(filterProvenStaleSponsorshipControls([stale, unprovable], scope(loaded, 2, []))).toEqual([unprovable])
  })

  it("retains future root and future Scout attempts for fail-closed verification", () => {
    const futureRoot = control("future-root", 3, "scout-1", 1)
    const futureScout = control("future-scout", 2, "scout-1", 2)
    const loaded = graph("scout-1", 1)
    expect(filterProvenStaleSponsorshipControls([futureRoot], scope(loaded, 2, ["scout-1"]))).toEqual([futureRoot])
    expect(filterProvenStaleSponsorshipControls([futureScout], scope(loaded, 2, ["scout-1"]))).toEqual([futureScout])
  })

  it("does not filter ambiguous graph identity or malformed current scope", () => {
    const controlWithDuplicateNode = control("duplicate", 2, "scout-1", 1)
    const duplicated = graph("scout-1", 2, 2)
    expect(filterProvenStaleSponsorshipControls([controlWithDuplicateNode], scope(duplicated, 2, ["scout-1"])))
      .toEqual([controlWithDuplicateNode])
    expect(filterProvenStaleSponsorshipControls([controlWithDuplicateNode], scope(duplicated, 0, ["scout-1"])))
      .toEqual([controlWithDuplicateNode])
  })
})

function control(taskId: string, rootAttemptCount: number, scoutTaskId: string, scoutAttempt: number): NativeVerificationControlTask {
  return { taskId, status: "completed", attemptCount: 1, failureReason: null, control: { target: {
    kind: "sponsorship_source", jobId: "job-1", scoutTaskId, scoutAttempt, scoutResultDigest: "sha256:unused",
    sourceReceiptDigest: "sha256:unused", materialDigest: "sha256:unused", roleDigest: "sha256:unused",
    targetCountryCode: "IE", rootAttemptCount, sourceBindingDigest: "sha256:unused",
  } } } as unknown as NativeVerificationControlTask
}

function graph(taskId: string, attemptCount: number, nodeCopies = 1): LoadedGraph {
  const task = { id: taskId, role: "scout", taskType: "job_discovery", attemptCount }
  return { rootTaskId: "root-1", snapshot: { nodes: Array.from({ length: nodeCopies }, (_, index) => ({
    taskId, templateId: "scout", key: `${taskId}-${index}`,
  })) }, tasks: new Map([[taskId, task]]) } as unknown as LoadedGraph
}

function scope(loaded: LoadedGraph, rootAttemptCount: number, applicableTaskIds: readonly string[]) {
  return { loaded, rootAttemptCount, applicableTaskIds: new Set(applicableTaskIds) }
}

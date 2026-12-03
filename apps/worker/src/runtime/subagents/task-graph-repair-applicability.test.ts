import { describe, expect, it } from "vitest"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { projectDurableWaitOutcome } from "./durable-wait-dependency-revalidation.js"
import { mergeRevalidatedWaitProjections, omitUnavailableTaskGraphWaitResults } from "./task-graph-repair-applicability.js"

const output = {
  waitId: "wait-1", status: "ready", matchedTaskIds: ["repair-task", "other-task"], targetTaskIds: ["repair-task", "other-task"],
  tasks: [
    { taskId: "repair-task", status: "completed", result: { findings: ["old-finding"] }, failureReason: null,
      verificationReport: { status: "passed" }, repairReceipt: { evidenceDigest: "old-digest" } },
    { taskId: "other-task", status: "completed", result: { findings: ["unaffected"] }, failureReason: null },
  ] as RepositoryJsonValue[],
  aggregate: { findings: ["old-finding", "unaffected"] },
}

describe("current applicability of historical TaskGraph Wait results", () => {
  it("omits a superseded target and derived aggregate but preserves the rest of the settled Wait", () => {
    const recorded = structuredClone(output)
    const view = omitUnavailableTaskGraphWaitResults(output, new Set(["repair-task"]))
    expect(view).toEqual({ waitId: output.waitId, status: output.status, matchedTaskIds: output.matchedTaskIds,
      targetTaskIds: output.targetTaskIds, tasks: [
        { taskId: "repair-task", status: "completed", result: null, failureReason: null }, output.tasks[1],
      ] })
    expect(output).toEqual(recorded)
    expect(omitUnavailableTaskGraphWaitResults(output, new Set(["different-task"]))).toBe(output)
  })

  it("replaces only the exact cached or restored Wait whose latest projection removed historical evidence", () => {
    const prepared = { value: output, taskIds: output.targetTaskIds, mode: "all" as const }
    const archived = projectDurableWaitOutcome("wait-1", prepared)
    const refreshed = projectDurableWaitOutcome("wait-1", prepared, new Set(["repair-task"]))
    const ordinary = projectDurableWaitOutcome("wait-2", prepared)
    const cachedOrdinary = { ...ordinary, content: "unchanged" }
    expect(mergeRevalidatedWaitProjections([archived, cachedOrdinary], [], [refreshed, ordinary],
      new Set([archived.id, ordinary.id]))).toEqual([cachedOrdinary, refreshed])
    expect(mergeRevalidatedWaitProjections([], [archived], [refreshed], new Set())).toEqual([refreshed])
    expect(mergeRevalidatedWaitProjections([archived], [], [{ ...refreshed }], new Set([archived.id]))).toEqual([archived])
  })
})

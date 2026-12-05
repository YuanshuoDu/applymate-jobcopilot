import { describe, expect, it } from "vitest"
import { projectNoProgressScoutResponse } from "./turn-engine-no-progress-partial-response.js"

const callerFinal = {
  completed: false,
  terminalReason: "no_progress",
  goal: "private model text",
  response: "caller response with job-id",
  summary: "caller summary with task-id",
  evidenceRefs: ["private source reference"],
}

const fallback = {
  response: JSON.stringify(callerFinal),
  final: callerFinal,
  denial: {
    stepId: "step-3",
    finalItemId: "final-3",
    finalContent: { text: callerFinal.response, final: callerFinal },
    stepCount: 3,
    toolCallCount: 2,
    usage: { inputTokens: 12, outputTokens: 4, estimatedCostUsd: 0.001 },
    inputThroughSequence: 8n,
    consumedInputIds: ["input-8"],
    reasonCode: "repeated_signature",
    signature: "task_graph_terminal_denial",
    stateFingerprint: "task_graph_terminal_denial",
  },
}

describe("Scout budget partial-progress final response", () => {
  it("keeps the original terminal payload when progress is unavailable", () => {
    expect(projectNoProgressScoutResponse(undefined, fallback)).toBe(fallback)
  })

  it.each([
    [{ verifiedScoutCount: 1, budgetStoppedScoutCount: 2 }, "1 Scout task passed verification. 2 Scout tasks stopped"],
    [{ verifiedScoutCount: 2, budgetStoppedScoutCount: 1 }, "2 Scout tasks passed verification. 1 Scout task stopped"],
  ] as const)("formats Scout task counts and keeps the failed terminal envelope %#", (progress, counts) => {
    const projected = projectNoProgressScoutResponse(progress, fallback)
    const text = `The search did not finish. ${counts} because the shared output budget available at the time was insufficient. That search scope remains unverified. To try only the unverified scope, send a new message describing what remains to be searched. Retry starts a new Turn with the original goal; it does not resume unfinished tasks.`
    expect(projected.final).toEqual({
      schemaVersion: "agent-harness.v2.final",
      goal: "Complete the search",
      completed: false,
      completedTasks: [],
      notCompleted: ["Complete the search"],
      blocker: "The available shared output budget stopped part of the search.",
      next: [],
      evidenceRefs: [],
      response: text,
      usage: fallback.denial.usage,
      stepCount: fallback.denial.stepCount,
      toolCallCount: fallback.denial.toolCallCount,
      terminalReason: "no_progress",
      summary: "Search incomplete.",
    })
    expect(JSON.parse(projected.response)).toEqual(projected.final)
    expect(projected.denial).toEqual({ ...fallback.denial, finalContent: { text, final: projected.final } })
  })
})

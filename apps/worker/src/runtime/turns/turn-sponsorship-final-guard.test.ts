import { describe, expect, it, vi } from "vitest"
import { SPONSORSHIP_FINAL_ANSWER_SCHEMA, SPONSORSHIP_FINAL_ANSWER_TERMINAL_GUARD } from "../subagents/sponsorship-final-answer-contract.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "../subagents/task-graph-final-summary-binding.js"
import { rejectSponsorshipFinalAnswerCandidate, sponsorshipFinalAnswerCandidateMatches, sponsorshipFinalAnswerTerminalCommitAllowed,
  sponsorshipRootTerminalOwnerAvailable } from "./turn-sponsorship-final-guard.js"

const answer = { schemaVersion: SPONSORSHIP_FINAL_ANSWER_SCHEMA, rootTaskId: "root-1", rootAttemptCount: 2,
  candidateStepId: "step-4", targetCountryCode: "IE", outcomes: [] }
const turnInput = { intent: { kind: "objective_task_graph_execution", version: 1 },
  sponsorshipTargetCountry: { schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1", countryCode: "IE" } }
const options = { identity: { rootTaskId: "root-1" }, sponsorshipFinalAnswerRequired: true,
  sponsorshipTargetCountryCode: "IE", sponsorshipRootAttemptCount: 2 }

describe("sponsorship final answer guard", () => {
  it("matches only the exact candidate root, step, country, and attempt", () => {
    expect(sponsorshipFinalAnswerCandidateMatches(options, "step-4", { sponsorshipFinalAnswer: answer })).toBe(true)
    expect(sponsorshipFinalAnswerCandidateMatches({ ...options, identity: { rootTaskId: "other-root" } }, "step-4",
      { sponsorshipFinalAnswer: answer })).toBe(false)
    expect(sponsorshipFinalAnswerCandidateMatches(options, "other-step", { sponsorshipFinalAnswer: answer })).toBe(false)
    expect(sponsorshipFinalAnswerCandidateMatches({ ...options, sponsorshipTargetCountryCode: "US" }, "step-4",
      { sponsorshipFinalAnswer: answer })).toBe(false)
    expect(sponsorshipFinalAnswerCandidateMatches({ ...options, sponsorshipRootAttemptCount: 3 }, "step-4",
      { sponsorshipFinalAnswer: answer })).toBe(false)
    expect(sponsorshipFinalAnswerCandidateMatches(options, "step-4")).toBe(false)
    expect(sponsorshipFinalAnswerCandidateMatches({ ...options, sponsorshipFinalAnswerRequired: false }, "step-4")).toBe(true)
  })

  it("keeps ordinary Turns compatible and requires a branded exact terminal binding for sponsorship", () => {
    const brandedGuard = () => undefined
    Object.defineProperty(brandedGuard, SPONSORSHIP_FINAL_ANSWER_TERMINAL_GUARD, { value: true })
    expect(sponsorshipFinalAnswerTerminalCommitAllowed({ turnInput: { goal: "ordinary" },
      terminalInput: {}, terminalGuard: undefined })).toBe(true)
    expect(sponsorshipFinalAnswerTerminalCommitAllowed({ turnInput, terminalInput: {},
      terminalGuard: brandedGuard })).toBe(false)
    expect(sponsorshipFinalAnswerTerminalCommitAllowed({ turnInput,
      terminalInput: { [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { sponsorshipFinalAnswer: { ...answer, targetCountryCode: "US" } } }, terminalGuard: brandedGuard })).toBe(false)
    expect(sponsorshipFinalAnswerTerminalCommitAllowed({ turnInput,
      terminalInput: { [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { sponsorshipFinalAnswer: answer } },
      terminalGuard: () => undefined })).toBe(false)
    expect(sponsorshipFinalAnswerTerminalCommitAllowed({ turnInput,
      terminalInput: { [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { sponsorshipFinalAnswer: answer } },
      terminalGuard: brandedGuard })).toBe(true)
    expect(sponsorshipFinalAnswerTerminalCommitAllowed({ turnInput: { ...turnInput,
      sponsorshipTargetCountry: { countryCode: "IE" } }, terminalInput: { [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { sponsorshipFinalAnswer: answer } }, terminalGuard: brandedGuard })).toBe(false)
  })

  it("writes the stable rejection before closing the failed candidate step", async () => {
    const calls: string[] = []
    const append = vi.fn(async (_type: string, _correlationId: string, _itemId: string | null, _payload: unknown, _key: string) => {
      calls.push("event")
      return "event-1"
    })
    const closeStep = vi.fn(async () => { calls.push("step"); return undefined })
    const result = await rejectSponsorshipFinalAnswerCandidate({
      writer: { append }, stepId: "step-4", taskId: "root-1", closeStep,
    })

    expect(result).toEqual({ kind: "replan", feedback: "A current source-bound sponsorship result is required before completing this answer." })
    expect(append).toHaveBeenCalledWith("final.rejected", "step-4", null, {
      code: "business_precondition_failed", blocker: "task_graph_verification_unverified",
      feedback: result.feedback, taskId: "root-1",
    }, "final-rejected:step-4:sponsorship-binding-required")
    expect(calls).toEqual(["event", "step"])
    expect(closeStep).toHaveBeenCalledOnce()
  })

  it("only admits an exact root Turn terminal owner", () => {
    expect(sponsorshipRootTerminalOwnerAvailable({ kind: "turn", taskId: "root-1", rootTaskId: "root-1" })).toBe(true)
    expect(sponsorshipRootTerminalOwnerAvailable({ kind: "task", taskId: "root-1", rootTaskId: "root-1" })).toBe(false)
    expect(sponsorshipRootTerminalOwnerAvailable({ kind: "turn", taskId: "child-1", rootTaskId: "root-1" })).toBe(false)
    expect(sponsorshipRootTerminalOwnerAvailable(null)).toBe(false)
  })
})

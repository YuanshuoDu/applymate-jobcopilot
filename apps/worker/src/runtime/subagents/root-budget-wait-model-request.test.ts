import { describe, expect, it } from "vitest"
import type { HarnessModelRequest, ModelMessage } from "@jobcopilot/agent-model"
import { contextToModelMessages } from "../turns/turn-engine-messages.js"
import type { StepContext } from "../context/step-context-builder.js"
import { projectRootBudgetWaitOutcome, rootBudgetWaitOutcomeDigest } from "./root-budget-wait-protocol.js"
import { rootBudgetWaitContextBlock, rootBudgetWaitContextMatchesRequest, rootBudgetWaitModelRequestDigest } from "./root-budget-wait-model-request.js"

const outcome = {
  protocol: "agent.root-budget-wait.v1", waitId: "wait-a", status: "timed_out", errorCode: null,
  deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"], matchedTaskIds: [],
  tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
    pendingDescendantCount: 0, resultSummary: "private summary", failureReason: "private failure" }],
} as const
const projection = projectRootBudgetWaitOutcome(outcome)!
const expected = { waitId: "wait-a", outcomeDigest: rootBudgetWaitOutcomeDigest(outcome)!, projection }

function context(blocks = [rootBudgetWaitContextBlock(expected)!]): StepContext {
  return { schemaVersion: "agent-harness.v2", sessionId: "session-a", turnId: "turn-a", stepId: "step-a",
    inputThroughSequence: 4n, consumedInputIds: ["real-input-a"], blocks, canonicalJson: "{}" }
}

function request(messages: readonly ModelMessage[] = contextToModelMessages(context())): HarnessModelRequest {
  return {
    schemaVersion: "agent-harness.v2", provider: "fixture", model: "model-a", messages, tools: [{ name: "agent.plan", parameters: { type: "object" } }],
    capabilities: { nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false },
    signal: new AbortController().signal,
    metadata: { sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "root-a", userId: "user-a", traceId: "trace-a" },
  }
}

describe("Root budget wait model request", () => {
  it("creates one redacted, untrusted typed block and recognizes only its exact request message", () => {
    const block = rootBudgetWaitContextBlock(expected)
    expect(block).toMatchObject({ id: "observation:root-budget-wait:wait-a", layer: "tool_observation", role: "data",
      trust: "external_untrusted", source: "root_budget_wait", content: { schemaVersion: "agent.root-budget-wait.context.v1" } })
    expect(JSON.stringify(block)).not.toContain("private summary")
    expect(JSON.stringify(block)).not.toContain("private failure")
    expect(rootBudgetWaitContextMatchesRequest(context(), request(), expected)).toBe(true)
  })

  it("keeps the fixed budget code visible to the Root while redacting the failure text", () => {
    const persisted = { ...outcome, status: "ready", matchedTaskIds: ["child-a"], tasks: [{ ...outcome.tasks[0],
      status: "failed", subtreeComplete: true, failureCode: "budget_exhausted" }] }
    const safeProjection = projectRootBudgetWaitOutcome(persisted)
    const block = rootBudgetWaitContextBlock({ waitId: "wait-a", outcomeDigest: rootBudgetWaitOutcomeDigest(persisted)!,
      projection: safeProjection! })

    expect(JSON.stringify(block)).toContain("budget_exhausted")
    expect(JSON.stringify(block)).not.toContain("private failure")
    expect(JSON.stringify(block)).not.toContain("private summary")
  })

  it.each(["missing", "duplicate", "changed"] as const)("rejects a %s wait context before provider admission", kind => {
    const block = rootBudgetWaitContextBlock(expected)!
    const changed = { ...block, id: "observation:root-budget-wait:other-wait" }
    const blocks = kind === "missing" ? [] : kind === "duplicate" ? [block, block] : [changed]
    const modelContext = context(blocks)
    const messages = contextToModelMessages(modelContext)
    const modelRequest = request(messages)
    expect(rootBudgetWaitContextMatchesRequest(modelContext, modelRequest, expected)).toBe(false)
  })

  it("rejects a replaced safe projection even when the caller retains the original outcome digest", () => {
    const changedOutcome = { ...outcome, tasks: [{ ...outcome.tasks[0], role: "analyst" }] }
    const changedProjection = projectRootBudgetWaitOutcome(changedOutcome)!
    const changedBlock = rootBudgetWaitContextBlock({ ...expected, projection: changedProjection })!
    const changedContext = context([changedBlock])
    const changedRequest = request(contextToModelMessages(changedContext))
    expect(rootBudgetWaitContextMatchesRequest(changedContext, changedRequest, expected)).toBe(false)
  })

  it("hashes only deterministic semantic request fields and excludes transport metadata", () => {
    const first = request()
    const second = { ...first, signal: new AbortController().signal,
      metadata: { ...first.metadata, traceId: "other-trace", userId: "other-user" } }
    expect(rootBudgetWaitModelRequestDigest(first)).toMatch(/^[0-9a-f]{64}$/)
    expect(rootBudgetWaitModelRequestDigest(second)).toBe(rootBudgetWaitModelRequestDigest(first))
    expect(rootBudgetWaitModelRequestDigest({ ...first, model: "other-model" })).not.toBe(rootBudgetWaitModelRequestDigest(first))
    expect(rootBudgetWaitModelRequestDigest({ ...first, messages: [...first.messages, { role: "user", content: [{ type: "text", text: "changed" }] }] })).not.toBe(rootBudgetWaitModelRequestDigest(first))
    expect(rootBudgetWaitModelRequestDigest({ ...first, continuation: { cursor: "opaque-cursor" } })).not.toBe(rootBudgetWaitModelRequestDigest(first))
  })

  it("fails closed when semantic request data is not canonical JSON", () => {
    const malformed = { ...request(), tools: [new Date("2026-09-01T00:00:00.000Z")] }
    expect(rootBudgetWaitModelRequestDigest(malformed)).toBeNull()
  })
})

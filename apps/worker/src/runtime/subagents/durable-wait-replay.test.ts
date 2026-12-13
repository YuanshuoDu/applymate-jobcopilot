import { describe, expect, it } from "vitest"

import { durableWaitReplayMatches } from "./durable-wait-replay.js"
import type { DurableWaitInvocation } from "../tools/coordination-types.js"

const input: DurableWaitInvocation = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "root-a", rootTaskId: "root-a",
  targetTaskIds: ["child-a", "child-b"], mode: "all", timeoutMs: 30_000, idempotencyKey: "wait-key-a" }
const row = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", targetTaskIds: ["child-a", "child-b"], mode: "all",
  createdAt: new Date("2026-12-11T10:00:00.000Z"), deadlineAt: new Date("2026-12-11T10:00:30.000Z"), result: { request: { targetTaskIds: ["child-a", "child-b"], mode: "all", timeoutMs: 30_000 } } }

describe("durable Wait replay identity", () => {
  it("accepts an exact request regardless of target ordering", () => {
    expect(durableWaitReplayMatches(row, input, ["child-b", "child-a"])).toBe(true)
  })
  it.each(["userId", "sessionId", "turnId", "stepId"] as const)("rejects a conflicting %s", key => {
    expect(durableWaitReplayMatches({ ...row, [key]: "foreign" }, input, input.targetTaskIds)).toBe(false)
  })
  it("rejects a conflicting mode in the persisted request", () => {
    expect(durableWaitReplayMatches({ ...row, result: { request: { ...row.result.request, mode: "any" } } }, input, input.targetTaskIds)).toBe(false)
  })
  it("rejects timeout and target changes", () => {
    expect(durableWaitReplayMatches(row, { ...input, timeoutMs: 31_000 }, input.targetTaskIds)).toBe(false)
    expect(durableWaitReplayMatches(row, input, ["child-a"])).toBe(false)
  })
  it("keeps generic replay separate from a valid or malformed Scheduled Gate marker", () => {
    expect(durableWaitReplayMatches({ ...row, result: { request: { ...row.result.request,
      scheduledGate: { gateTaskId: "gate-a", requestAttemptCount: 2 } } } }, input, input.targetTaskIds)).toBe(false)
    expect(durableWaitReplayMatches({ ...row, result: { request: { ...row.result.request, scheduledGate: { gateTaskId: "gate-a" } } } }, input, input.targetTaskIds)).toBe(false)
    expect(durableWaitReplayMatches(row, input, input.targetTaskIds, { gateTaskId: "gate-a", requestAttemptCount: 2 })).toBe(false)
    const gate = { ...row, result: { request: { ...row.result.request, scheduledGate: { gateTaskId: "gate-a", requestAttemptCount: 2 } } } }
    expect(durableWaitReplayMatches(gate, input, input.targetTaskIds, { gateTaskId: "gate-a", requestAttemptCount: 2 })).toBe(true)
    expect(durableWaitReplayMatches(gate, input, input.targetTaskIds, { gateTaskId: "gate-b", requestAttemptCount: 2 })).toBe(false)
  })
})

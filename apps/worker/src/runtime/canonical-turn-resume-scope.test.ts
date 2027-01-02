import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { prepareCanonicalTurnResumeState, resolveCanonicalTurnResumeScopes } from "./canonical-turn-resume-scope.js"

const lease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1", leaseVersion: 1,
  leaseStartedAt: new Date("2026-09-09T00:00:00Z"), leaseExpiresAt: new Date("2026-09-10T00:00:00Z") }
const common = { source: "user", rootTaskId: "root-1", lease, now: new Date("2026-09-09T12:00:00Z"),
  consumeWaitOutcomes: true, featureEnabled: true }
const content = [{ type: "text", text: "Find the matching roles" }]
const genericInput = { goal: "Find the matching roles", content, clientMessageId: "message-1" }
const sponsorshipTargetCountry = { schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1", countryCode: "IE" }

describe("canonical Turn resume scope classification", () => {
  it("keeps an exact ordinary Objective scope separate and eligible for the gated Root Wait proof", () => {
    const result = resolveCanonicalTurnResumeScopes({ ...common, executionMode: "canonical_task_graph",
      turnInput: { ...genericInput, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } })
    expect(result.ordinaryEnvelope).toBe(true)
    expect(result.ordinaryObjective).toEqual({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: "root-1" })
    expect(result.rootBudgetWaitScope).toEqual(result.ordinaryObjective)
    expect(result.rootBudgetWaitResume).toMatchObject({ lease, now: common.now })
  })

  it("admits only a generic flat user envelope to Root Wait scope", () => {
    const result = resolveCanonicalTurnResumeScopes({ ...common, executionMode: null, turnInput: genericInput })
    expect(result.ordinaryEnvelope).toBe(false)
    expect(result.ordinaryObjective).toBeUndefined()
    expect(result.rootBudgetWaitScope?.rootTaskId).toBe("root-1")
  })

  it.each([
    { name: "absent", value: undefined, expected: true },
    { name: "valid", value: sponsorshipTargetCountry, expected: true },
    { name: "unsupported country", value: { ...sponsorshipTargetCountry, countryCode: "XK" }, expected: false },
    { name: "unknown version", value: { ...sponsorshipTargetCountry, schemaVersion: "v2" }, expected: false },
    { name: "extra country field", value: { ...sponsorshipTargetCountry, extra: true }, expected: false },
  ])("retains only absent or validated sponsorship country in the ordinary resume scope ($name)", ({ value, expected }) => {
    const turnInput = { ...genericInput, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      ...(value === undefined ? {} : { sponsorshipTargetCountry: value }) }
    const result = resolveCanonicalTurnResumeScopes({ ...common, executionMode: "canonical_task_graph", turnInput })
    expect(result.ordinaryEnvelope).toBe(expected)
    expect(result.ordinaryObjective !== undefined).toBe(expected)
  })

  it("rejects accessor-backed sponsorship country before granting an ordinary resume scope", () => {
    const turnInput = { ...genericInput, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
    Object.defineProperty(turnInput, "sponsorshipTargetCountry", { enumerable: true, get: () => sponsorshipTargetCountry })
    const result = resolveCanonicalTurnResumeScopes({ ...common, executionMode: "canonical_task_graph", turnInput })
    expect(result.ordinaryEnvelope).toBe(false)
    expect(result.ordinaryObjective).toBeUndefined()
    expect(result.rootBudgetWaitScope).toBeUndefined()
  })

  it.each([
    { source: "automation" },
    { turnInput: { ...genericInput, extra: true } },
    { executionMode: "legacy_pipeline" },
    { consumeWaitOutcomes: false },
    { featureEnabled: false },
  ])("fails closed outside the explicit supported Root Wait scope", patch => {
    const result = resolveCanonicalTurnResumeScopes({ ...common, executionMode: null, turnInput: genericInput, ...patch })
    expect(result.rootBudgetWaitScope).toBeUndefined()
    expect(result.rootBudgetWaitResume).toBeUndefined()
  })

  it("rebuilds resume counters from the locked Turn's persisted physical ordinal", async () => {
    const step = { id: "step-3", taskId: "root-1", ordinal: 3, attempt: 1, status: "completed", errorCode: null,
      inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, finishReason: "stop" }
    const client = { query: vi.fn(async () => ({ rows: [{ maxOrdinal: "3" }], rowCount: 1 })) }
    const result = await prepareCanonicalTurnResumeState({
      client: client as unknown as Parameters<typeof prepareCanonicalTurnResumeState>[0]["client"],
      lease, rootTaskId: "root-1", last: step, steps: [step], items: [], events: [],
    })
    expect(result.resume?.nextOrdinal).toBe(4)
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('MAX("ordinal")'), [lease.turnId, lease.sessionId])
  })
})

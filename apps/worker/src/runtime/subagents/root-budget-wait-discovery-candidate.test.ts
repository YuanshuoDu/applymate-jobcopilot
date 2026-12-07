import { describe, expect, it } from "vitest"

import { parseRootBudgetWaitDiscoveryPage, validRootBudgetWaitDiscoveryLeaseToken } from "./root-budget-wait-discovery-candidate.js"

const token = "123e4567-e89b-42d3-a456-426614174000"
const row = (overrides: Record<string, unknown> = {}) => ({ status: "claimed", leaseToken: token, waitId: "wait-a", userId: "user-a",
  sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", stepId: "step-a", ...overrides })

describe("Root budget Wait discovery candidate parser", () => {
  it("accepts bounded exact candidate identities and empty/busy envelopes", () => {
    expect(parseRootBudgetWaitDiscoveryPage([row()], 10)).toMatchObject({ status: "claimed", leaseToken: token,
      candidates: [{ waitId: "wait-a", userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", stepId: "step-a" }] })
    const empty = { ...row({ status: "empty" }), waitId: null, userId: null, sessionId: null, turnId: null, rootTaskId: null, stepId: null }
    expect(parseRootBudgetWaitDiscoveryPage([empty], 10)).toMatchObject({ status: "empty", leaseToken: token, candidates: [] })
    const busy = { ...empty, status: "busy", leaseToken: null }
    expect(parseRootBudgetWaitDiscoveryPage([busy], 10)).toMatchObject({ status: "busy", leaseToken: null, candidates: [] })
  })

  it("rejects malformed, duplicate, over-limit, cursor-like, or mixed rows", () => {
    expect(parseRootBudgetWaitDiscoveryPage([{ ...row(), result: "secret" }], 10)).toBeNull()
    expect(parseRootBudgetWaitDiscoveryPage([row({ userId: " user-a" })], 10)).toBeNull()
    expect(parseRootBudgetWaitDiscoveryPage([row({ leaseToken: "not-a-uuid" })], 10)).toBeNull()
    expect(parseRootBudgetWaitDiscoveryPage([row(), row()], 10)).toBeNull()
    expect(parseRootBudgetWaitDiscoveryPage([row(), row({ waitId: "wait-b", status: "empty" })], 10)).toBeNull()
    expect(parseRootBudgetWaitDiscoveryPage(Array.from({ length: 2 }, (_, index) => row({ waitId: `wait-${index}` })), 1)).toBeNull()
    expect(parseRootBudgetWaitDiscoveryPage([row()], 0)).toBeNull()
  })

  it("recognizes only canonical UUID lease tokens", () => {
    expect(validRootBudgetWaitDiscoveryLeaseToken(token)).toBe(true)
    expect(validRootBudgetWaitDiscoveryLeaseToken("forged-token")).toBe(false)
  })
})

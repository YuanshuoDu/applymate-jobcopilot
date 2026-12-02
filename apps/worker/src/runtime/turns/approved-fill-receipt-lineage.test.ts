import { describe, expect, it } from "vitest"
import { matchesApprovedFillReceiptLineage, type ApprovedFillReceiptLineageExpected } from "./approved-fill-receipt-lineage.js"

const originalHash = "a".repeat(64), rotatedHash = "b".repeat(64), laterHash = "c".repeat(64)
const expected: ApprovedFillReceiptLineageExpected = {
  sessionId: "session-a", turnId: "turn-a", applicationTaskId: "application-a", approvalId: "application-fill:application-a:turn-a",
  waitItemId: "agent-wait:approval:application-fill:application-a:turn-a", toolCallId: "application-submit:application-a",
  currentRevision: 7, currentScopeHash: originalHash, nextTurnRevision: 9,
}

function issued(overrides: Record<string, unknown> = {}) {
  return { id: "event-issued", sessionId: expected.sessionId, turnId: expected.turnId, itemId: null,
    taskId: expected.applicationTaskId, sequence: "10", type: "approval.requested", actor: "orchestrator",
    correlationId: expected.approvalId, causationId: null, idempotencyKey: "approval:" + expected.approvalId + ":requested",
    payload: { approvalId: expected.approvalId, action: "submit_application", scopeHash: originalHash, revision: 7 }, ...overrides }
}
function rotation(hash: string, sequence: string, overrides: Record<string, unknown> = {}) {
  return { id: "event-rotation-" + sequence, sessionId: expected.sessionId, turnId: expected.turnId, itemId: expected.waitItemId,
    taskId: expected.applicationTaskId, sequence, type: "approval.receipt_rotated", actor: "system",
    correlationId: expected.approvalId, causationId: null,
    idempotencyKey: "approval:" + expected.approvalId + ":receipt-rotated:" + hash,
    payload: { approvalId: "[REDACTED]", scopeHash: hash, revision: 7 }, ...overrides }
}
function resolved(overrides: Record<string, unknown> = {}) {
  return { id: "event-resolved", sessionId: expected.sessionId, turnId: expected.turnId, itemId: expected.waitItemId,
    taskId: expected.applicationTaskId, sequence: "20", type: "approval.resolved", actor: "user",
    correlationId: expected.approvalId, causationId: expected.waitItemId,
    idempotencyKey: "agent-wait-command:decision-a",
    payload: { waitKind: "approval", waitId: expected.approvalId, itemId: expected.waitItemId, turnId: expected.turnId,
      toolCallId: expected.toolCallId, status: "approved", nextTurnRevision: expected.nextTurnRevision, answerAvailable: false },
    ...overrides }
}
function verify(input: {
  expected?: ApprovedFillReceiptLineageExpected
  issued?: readonly unknown[]
  rotations?: readonly unknown[]
  resolved?: readonly unknown[]
} = {}) {
  return matchesApprovedFillReceiptLineage({ initialCandidates: input.issued ?? [issued()],
    latestRotationCandidates: input.rotations ?? [], resolvedCandidates: input.resolved ?? [resolved()], expected: input.expected ?? expected })
}

describe("approved Fill receipt rotation lineage", () => {
  it("accepts the exact original unrotated receipt", () => expect(verify()).toBe(true))

  it("accepts one exact rotation while preserving the original issuance hash", () => {
    expect(verify({ rotations: [rotation(rotatedHash, "15")], expected: { ...expected, currentScopeHash: rotatedHash } })).toBe(true)
  })

  it("accepts a later canonical rotation at the unchanged receipt revision", () => {
    expect(verify({ rotations: [rotation(laterHash, "18")], expected: { ...expected, currentScopeHash: laterHash } })).toBe(true)
  })

  it.each([
    ["changed current hash without rotation", { expected: { ...expected, currentScopeHash: rotatedHash } }],
    ["stale rotation hash", { rotations: [rotation(rotatedHash, "15")], expected: { ...expected, currentScopeHash: laterHash } }],
    ["rotation after decision", { rotations: [rotation(rotatedHash, "21")], expected: { ...expected, currentScopeHash: rotatedHash } }],
    ["wrong rotation actor", { rotations: [rotation(rotatedHash, "15", { actor: "user" })], expected: { ...expected, currentScopeHash: rotatedHash } }],
    ["wrong rotation idempotency key", { rotations: [rotation(rotatedHash, "15", { idempotencyKey: "wrong" })], expected: { ...expected, currentScopeHash: rotatedHash } }],
    ["wrong rotation item", { rotations: [rotation(rotatedHash, "15", { itemId: "other-wait" })], expected: { ...expected, currentScopeHash: rotatedHash } }],
    ["wrong rotation revision", { rotations: [rotation(rotatedHash, "15", { payload: { approvalId: "[REDACTED]", scopeHash: rotatedHash, revision: 8 } })], expected: { ...expected, currentScopeHash: rotatedHash } }],
    ["unredacted rotation payload", { rotations: [rotation(rotatedHash, "15", { payload: { approvalId: expected.approvalId, scopeHash: rotatedHash, revision: 7 } })], expected: { ...expected, currentScopeHash: rotatedHash } }],
    ["malformed latest rotation row", { rotations: [null], expected: { ...expected, currentScopeHash: rotatedHash } }],
    ["wrong tool call", { resolved: [resolved({ payload: { ...resolved().payload, toolCallId: "other-call" } })] }],
    ["cross-approval issuance", { issued: [issued({ correlationId: "other-approval" })] }],
    ["wrong Session", { issued: [issued({ sessionId: "other-session" })] }],
    ["duplicate initial issuance", { issued: [issued(), issued({ id: "duplicate" })] }],
    ["ambiguous latest rotation", { rotations: [rotation(rotatedHash, "15"), rotation(laterHash, "18")], expected: { ...expected, currentScopeHash: laterHash } }],
    ["missing resolution", { resolved: [] }],
  ] as const)("rejects %s", (_label, input) => expect(verify(input)).toBe(false))
})

import { beforeEach, describe, expect, it, vi } from "vitest"
import { attachNativeVerificationReport } from "./native-verification-report.js"
import { digestNativeVerificationValue, NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA, type NativeVerificationControl, type NativeVerificationPacket } from "./native-verification-contract.js"
import type { NativeVerificationControlProof } from "./native-verification-pg-readback.js"
import { readNativeVerificationTerminalReceipts } from "./native-verification-pg-terminal-receipt.js"

const proofsMock = vi.hoisted(() => vi.fn())
vi.mock("./native-verification-pg-readback.js", () => ({ readNativeVerificationControlProofs: proofsMock }))

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
  turnLeaseOwner: "turn-owner-1", turnLeaseVersion: 1, parentLeaseOwner: "root-owner-1", parentAttemptCount: 1 }
const sourceResult = { fact: "owned" }, resultDigest = digestNativeVerificationValue(sourceResult)
const baseControl: NativeVerificationControl = {
  schemaVersion: "agent-harness.v2.native-verifier-control.v1", controlOperationId: "operation-1", controlTaskId: "auditor-1",
  owner: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId, parentTaskId: scope.rootTaskId },
  target: { kind: "child", nodeId: "node-1", nativeOperationId: "native-op-1", fingerprint: "a".repeat(64), taskId: "source-1", attempt: 2, resultDigest },
  goalDigest: "", criteriaDigest: "", evidencePacketDigest: "",
}
const basePacket: NativeVerificationPacket = {
  schemaVersion: "agent-harness.v2.native-verifier-packet.v1", controlOperationId: baseControl.controlOperationId,
  controlTaskId: baseControl.controlTaskId, goal: "Verify the owned source result",
  criteria: [{ criterionId: "criterion-1", requirement: "Use the owned result" }],
  target: { kind: "child", taskId: "source-1", attempt: 2, resultDigest, referenceId: "target-1", resultText: JSON.stringify(sourceResult) },
  evidence: [{ referenceId: "evidence-1", kind: "tool_result", summary: "Owned tool result was observed." }],
}
const control: NativeVerificationControl = { ...baseControl, goalDigest: digestNativeVerificationValue(basePacket.goal),
  criteriaDigest: digestNativeVerificationValue(basePacket.criteria), evidencePacketDigest: digestNativeVerificationValue(basePacket) }
const packet: NativeVerificationPacket = { ...basePacket, controlOperationId: control.controlOperationId, controlTaskId: control.controlTaskId }
const report = attachNativeVerificationReport(control, 1, { schemaVersion: NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA,
  criteria: [{ criterionId: "criterion-1", disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: [packet.target.referenceId] }] })!
function proof(overrides: Partial<NativeVerificationControlProof> = {}): NativeVerificationControlProof {
  const task = { taskId: control.controlTaskId, status: "completed", attemptCount: 1, failureReason: null,
    control, packet, result: { nativeVerificationReport: report } }
  return { task, report, reportDigest: digestNativeVerificationValue(report), disposition: "passed", ...overrides }
}
const request = { schemaVersion: "agent-harness.v2.native-verification-request.v1", controlOperationId: control.controlOperationId,
  controlTaskId: control.controlTaskId, ownerDigest: digestNativeVerificationValue(control.owner),
  targetDigest: digestNativeVerificationValue(control.target), goalDigest: control.goalDigest, criteriaDigest: control.criteriaDigest,
  evidencePacketDigest: control.evidencePacketDigest }
const event = { id: "123e4567-e89b-12d3-a456-426614174001", sessionId: scope.sessionId, turnId: scope.turnId, itemId: null, taskId: control.controlTaskId,
  sequence: "33", type: "native_verification.requested", actor: "orchestrator", correlationId: scope.turnId,
  causationId: "step-1", idempotencyKey: `native-verification-request:${control.controlOperationId}`, payload: request }
const envelope = { eventId: event.id, sessionId: scope.sessionId, turnId: scope.turnId, itemId: null, taskId: control.controlTaskId,
  sequence: event.sequence, type: event.type, actor: event.actor, correlationId: event.correlationId,
  causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: event.payload }
const dispatch = { id: "subagent-dispatch-123e4567-e89b-12d3-a456-426614174000", topic: "agent.subagent.dispatch", aggregateId: scope.sessionId,
  idempotencyKey: `subagent-dispatch:${control.controlTaskId}`, payload: { taskId: control.controlTaskId, sessionId: scope.sessionId,
    rootTaskId: scope.rootTaskId, ownerId: "coordination-123e4567-e89b-12d3-a456-426614174000" } }
const eventOutbox = { id: `agent-outbox-${event.id}`, topic: "agent.session.event", aggregateId: scope.sessionId,
  idempotencyKey: `agent-event:${event.id}`, payload: envelope }
function client(overrides: { eventRows?: unknown[]; outboxRows?: unknown[]; stepRows?: unknown[] } = {}) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('FROM "agent_events" AS event')) return { rows: overrides.eventRows ?? [event] }
    if (sql.includes('FROM "agent_steps" AS step')) return { rows: overrides.stepRows ?? [{ id: "step-1", status: "completed", attempt: 1,
      taskId: scope.rootTaskId, attemptCount: 1 }] }
    if (sql.includes('FROM "agent_outbox"')) return { rows: overrides.outboxRows ?? [dispatch, eventOutbox] }
    throw new Error("unexpected_native_receipt_query")
  })
  return { query }
}
const ids = ["graph-1", control.controlTaskId]

beforeEach(() => proofsMock.mockReset().mockResolvedValue([proof()]))

describe("native verification terminal request receipts", () => {
  it("accepts one exact issued control and projects only bounded digests", async () => {
    const result = await readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"])
    expect(result).toEqual([{ schemaVersion: "agent-harness.v2.native-verification-terminal-receipt.v1",
      taskId: control.controlTaskId, status: "completed", disposition: "passed",
      requestReceiptDigest: digestNativeVerificationValue(request), evidencePacketDigest: control.evidencePacketDigest,
      reportDigest: digestNativeVerificationValue(report) }])
    expect(JSON.stringify(result)).not.toContain(packet.goal)
    expect(JSON.stringify(result)).not.toContain(report.criteria[0]?.criterionId)
  })

  it("fails closed when the direct set has an unissued or duplicate classification", async () => {
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ["graph-1", "extra-1"], ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1", control.controlTaskId]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([])
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("rejects duplicate or mismatched issuance events and missing causal Root Step", async () => {
    await expect(readNativeVerificationTerminalReceipts(client({ eventRows: [event, event] }) as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(readNativeVerificationTerminalReceipts(client({ eventRows: [{ ...event, actor: "subagent" }] }) as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(readNativeVerificationTerminalReceipts(client({ stepRows: [] }) as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("rejects wrong owner/task/target bindings, packet digest drift, and malformed terminal reports", async () => {
    const original = proof()
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"]))
      .resolves.toHaveLength(1)
    proofsMock.mockResolvedValue([proof({ task: { ...original.task, control: { ...control,
      owner: { ...control.owner, userId: "foreign-user" } } } })])
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...original.task, taskId: "other-task" } })])
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...original.task, control: { ...control, evidencePacketDigest: "f".repeat(64) } } })])
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...original.task, result: { nativeVerificationReport: { malformed: true } } } })])
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("rejects missing or unexpected dispatch/event outbox records", async () => {
    await expect(readNativeVerificationTerminalReceipts(client({ outboxRows: [dispatch] }) as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(readNativeVerificationTerminalReceipts(client({ outboxRows: [dispatch, eventOutbox, dispatch] }) as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(readNativeVerificationTerminalReceipts(client({ outboxRows: [dispatch, { ...eventOutbox, aggregateId: "foreign-session" }] }) as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("requires a current parsed report for completed controls and rejects leaked reports on other terminals", async () => {
    proofsMock.mockResolvedValue([proof({ task: { ...proof().task, attemptCount: 2 } })])
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...proof().task, status: "failed", result: { nativeVerificationReport: report } }, report: null, reportDigest: null, disposition: "uncertain" })])
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...proof().task, status: "failed", result: null }, report: null, reportDigest: null, disposition: "uncertain" })])
    await expect(readNativeVerificationTerminalReceipts(client() as never, scope, ids, ["graph-1"])).resolves.toMatchObject([
      { taskId: control.controlTaskId, status: "failed", disposition: "uncertain", reportDigest: null },
    ])
  })
})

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
function rootGoalProof(markerBindingDigest: string, packetBindingDigests: readonly string[] = [markerBindingDigest],
  status = "completed", attemptCount = 1): NativeVerificationControlProof {
  const candidateText = "The bounded final response"
  const candidateDigest = digestNativeVerificationValue(candidateText)
  const controlOperationId = "root-operation-1"
  const goal = "Verify the final response against the current child set"
  const criteria = [{ criterionId: "criterion-1", requirement: "Use the current child set" }]
  const packet: NativeVerificationPacket = {
    schemaVersion: "agent-harness.v2.native-verifier-packet.v1", controlOperationId,
    controlTaskId: control.controlTaskId, goal, criteria,
    target: { kind: "root_goal", candidateDigest, referenceId: "candidate-1", candidateText },
    evidence: packetBindingDigests.map((digest, index) => ({ referenceId: `binding-${index + 1}`, kind: "child_binding_set",
      summary: JSON.stringify({ kind: "current_child_binding_set", digest }) })),
  }
  const rootControl: NativeVerificationControl = {
    ...control, controlOperationId, target: { kind: "root_goal", candidateDigest, childBindingSetDigest: markerBindingDigest },
    goalDigest: digestNativeVerificationValue(goal), criteriaDigest: digestNativeVerificationValue(criteria),
    evidencePacketDigest: digestNativeVerificationValue(packet),
  }
  const rootReport = status === "completed" ? attachNativeVerificationReport(rootControl, attemptCount, { schemaVersion: NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA,
    criteria: [{ criterionId: "criterion-1", disposition: "passed", reasonCode: "meets_criterion", evidenceReferenceIds: ["candidate-1"] }] }) : null
  return { task: { taskId: rootControl.controlTaskId, status, attemptCount, failureReason: null,
    control: rootControl, packet, result: rootReport ? { nativeVerificationReport: rootReport } : null }, report: rootReport,
  reportDigest: rootReport ? digestNativeVerificationValue(rootReport) : null, disposition: rootReport?.disposition ?? "uncertain" }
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
const familyIds = [scope.rootTaskId, "graph-1", control.controlTaskId, "nested-scout-1"]
const candidateRow = { id: control.controlTaskId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
  parentTaskId: scope.rootTaskId, role: "auditor", taskType: "native_verification", userId: scope.userId, turnUserId: scope.userId,
  turnRootTaskId: scope.rootTaskId, expectedOutputSchema: control, context: { nativeVerificationPacket: packet } }
function client(overrides: { eventRows?: unknown[]; requestTaskRows?: unknown[]; candidateRows?: unknown[]; outboxRows?: unknown[]; stepRows?: unknown[] } = {}) {
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql.includes('SELECT event."taskId"')) return { rows: overrides.requestTaskRows ?? [{ taskId: control.controlTaskId }] }
    if (sql.includes('FROM "sub_agent_tasks" AS task')) return { rows: overrides.candidateRows ?? [candidateRow] }
    if (sql.includes('FROM "agent_events" AS event')) return { rows: overrides.eventRows ?? [event] }
    if (sql.includes('FROM "agent_steps" AS step')) return { rows: overrides.stepRows ?? [{ id: "step-1", status: "completed", attempt: 1,
      taskId: scope.rootTaskId, attemptCount: 1 }] }
    if (sql.includes('FROM "agent_outbox"')) return { rows: overrides.outboxRows ?? [dispatch, eventOutbox] }
    throw new Error("unexpected_native_receipt_query")
  })
  return { query }
}
const ids = ["graph-1", control.controlTaskId]
function read(source: ReturnType<typeof client>, directIds = ids, graphIds = ["graph-1"], allFamilyIds = familyIds) {
  return readNativeVerificationTerminalReceipts(source as never, scope, directIds, graphIds, allFamilyIds)
}
function rootGoalClient(value: NativeVerificationControlProof): ReturnType<typeof client> {
  const rootRequest = { schemaVersion: "agent-harness.v2.native-verification-request.v1",
    controlOperationId: value.task.control.controlOperationId, controlTaskId: value.task.taskId,
    ownerDigest: digestNativeVerificationValue(value.task.control.owner), targetDigest: digestNativeVerificationValue(value.task.control.target),
    goalDigest: value.task.control.goalDigest, criteriaDigest: value.task.control.criteriaDigest,
    evidencePacketDigest: value.task.control.evidencePacketDigest }
  const rootEvent = { ...event, id: "123e4567-e89b-12d3-a456-426614174002", taskId: value.task.taskId,
    idempotencyKey: `native-verification-request:${value.task.control.controlOperationId}`, payload: rootRequest }
  const rootEnvelope = { ...envelope, eventId: rootEvent.id, taskId: value.task.taskId,
    idempotencyKey: rootEvent.idempotencyKey, payload: rootRequest }
  const rootDispatch = { ...dispatch, payload: { ...dispatch.payload, taskId: value.task.taskId } }
  const rootEventOutbox = { ...eventOutbox, id: `agent-outbox-${rootEvent.id}`, idempotencyKey: `agent-event:${rootEvent.id}`, payload: rootEnvelope }
  const rootCandidate = { ...candidateRow, expectedOutputSchema: value.task.control,
    context: { nativeVerificationPacket: value.task.packet } }
  return client({ requestTaskRows: [{ taskId: value.task.taskId }], eventRows: [rootEvent],
    candidateRows: [rootCandidate], outboxRows: [rootDispatch, rootEventOutbox] })
}

beforeEach(() => proofsMock.mockReset().mockResolvedValue([proof()]))

describe("native verification terminal request receipts", () => {
  it("accepts one exact issued control and projects only bounded digests", async () => {
    const result = await read(client())
    expect(result).toEqual([{ schemaVersion: "agent-harness.v2.native-verification-terminal-receipt.v1",
      taskId: control.controlTaskId, status: "completed", disposition: "passed",
      requestReceiptDigest: digestNativeVerificationValue(request), evidencePacketDigest: control.evidencePacketDigest,
      reportDigest: digestNativeVerificationValue(report) }])
    expect(JSON.stringify(result)).not.toContain(packet.goal)
    expect(JSON.stringify(result)).not.toContain(report.criteria[0]?.criterionId)
  })

  it("fails closed when the direct set has an unissued or duplicate classification", async () => {
    await expect(read(client(), ["graph-1", "extra-1"]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(read(client(), ids, ["graph-1", control.controlTaskId]))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([])
    await expect(read(client()))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("rejects duplicate or mismatched issuance events and missing causal Root Step", async () => {
    await expect(read(client({ requestTaskRows: [{ taskId: control.controlTaskId }, { taskId: control.controlTaskId }] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(read(client({ eventRows: [{ ...event, actor: "subagent" }] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(read(client({ stepRows: [] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("rejects control candidates nested under a graph child, foreign-root candidates, or missing issuance markers", async () => {
    await expect(read(client({ candidateRows: [{ ...candidateRow, parentTaskId: "graph-1" }] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(read(client({ candidateRows: [{ ...candidateRow, rootTaskId: "foreign-root", parentTaskId: "foreign-root" }] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([])
    await expect(read(client({ candidateRows: [{ ...candidateRow, role: "scout", taskType: "job_discovery",
      expectedOutputSchema: {}, context: { nativeVerificationPacket: packet } }] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([])
    await expect(read(client({ candidateRows: [], requestTaskRows: [{ taskId: control.controlTaskId }] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("allows an ordinary nested Scout in the same terminal family without treating its role as a control", async () => {
    const db = client()
    await expect(read(db, ids, ["graph-1"], familyIds)).resolves.toHaveLength(1)
    const candidateQuery = db.query.mock.calls.find(([sql]) => sql.includes('FROM "sub_agent_tasks" AS task'))
    expect(candidateQuery?.[1]?.[0]).toEqual(familyIds)
  })

  it("rejects wrong owner/task/target bindings, packet digest drift, and malformed terminal reports", async () => {
    const original = proof()
    await expect(read(client()))
      .resolves.toHaveLength(1)
    proofsMock.mockResolvedValue([proof({ task: { ...original.task, control: { ...control,
      owner: { ...control.owner, userId: "foreign-user" } } } })])
    await expect(read(client()))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...original.task, taskId: "other-task" } })])
    await expect(read(client()))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...original.task, control: { ...control, evidencePacketDigest: "f".repeat(64) } } })])
    await expect(read(client()))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...original.task, result: { nativeVerificationReport: { malformed: true } } } })])
    await expect(read(client()))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("rejects missing or unexpected dispatch/event outbox records", async () => {
    await expect(read(client({ outboxRows: [dispatch] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(read(client({ outboxRows: [dispatch, eventOutbox, dispatch] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    await expect(read(client({ outboxRows: [dispatch, { ...eventOutbox, aggregateId: "foreign-session" }] })))
      .rejects.toThrow("root_terminal_native_control_unavailable")
  })

  it("requires a current parsed report for completed controls and rejects leaked reports on other terminals", async () => {
    proofsMock.mockResolvedValue([proof({ task: { ...proof().task, attemptCount: 2 } })])
    await expect(read(client()))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...proof().task, attemptCount: 0 } })])
    await expect(read(client()))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...proof().task, status: "failed", result: { nativeVerificationReport: report } }, report: null, reportDigest: null, disposition: "uncertain" })])
    await expect(read(client()))
      .rejects.toThrow("root_terminal_native_control_unavailable")
    proofsMock.mockResolvedValue([proof({ task: { ...proof().task, status: "failed", result: null }, report: null, reportDigest: null, disposition: "uncertain" })])
    await expect(read(client())).resolves.toMatchObject([
      { taskId: control.controlTaskId, status: "failed", disposition: "uncertain", reportDigest: null },
    ])
  })

  it("binds a root-goal marker child-set digest to its unique packet evidence", async () => {
    const bindingDigest = digestNativeVerificationValue({ currentChildSet: "current" })
    const matching = rootGoalProof(bindingDigest)
    proofsMock.mockResolvedValue([matching])
    await expect(read(rootGoalClient(matching))).resolves.toMatchObject([
      { taskId: matching.task.taskId, status: "completed", disposition: "passed" },
    ])

    const mismatched = rootGoalProof(bindingDigest, [digestNativeVerificationValue({ currentChildSet: "other" })])
    proofsMock.mockResolvedValue([mismatched])
    await expect(read(rootGoalClient(mismatched))).rejects.toThrow("root_terminal_native_control_unavailable")

    for (const packetDigests of [[], [bindingDigest, bindingDigest]]) {
      const ambiguous = rootGoalProof(bindingDigest, packetDigests)
      proofsMock.mockResolvedValue([ambiguous])
      await expect(read(rootGoalClient(ambiguous))).rejects.toThrow("root_terminal_native_control_unavailable")
    }
  })

  it.each(["failed", "interrupted", "cancelled", "closed"] as const)(
    "keeps a bound root-goal %s control at attempt zero as uncertain",
    async status => {
      const bindingDigest = digestNativeVerificationValue({ currentChildSet: "current" })
      const value = rootGoalProof(bindingDigest, [bindingDigest], status, 0)
      proofsMock.mockResolvedValue([value])
      await expect(read(rootGoalClient(value))).resolves.toMatchObject([{
        taskId: value.task.taskId, status, disposition: "uncertain", reportDigest: null,
      }])
    },
  )

  it.each(["failed", "interrupted", "cancelled", "closed"] as const)(
    "projects a pre-claim %s control as uncertain at attempt zero without a report",
    async status => {
      proofsMock.mockResolvedValue([proof({
        task: { ...proof().task, status, attemptCount: 0, result: null },
        report: null, reportDigest: null, disposition: "uncertain",
      })])
      const result = await read(client())
      expect(result).toMatchObject([{
        taskId: control.controlTaskId, status, disposition: "uncertain", reportDigest: null,
      }])
      expect(JSON.stringify(result)).not.toContain(packet.goal)
      expect(JSON.stringify(result)).not.toContain(report.criteria[0]?.criterionId)
    },
  )

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid non-success attempt count (%s)",
    async attemptCount => {
      proofsMock.mockResolvedValue([proof({
        task: { ...proof().task, status: "failed", attemptCount, result: null },
        report: null, reportDigest: null, disposition: "uncertain",
      })])
      await expect(read(client())).rejects.toThrow("root_terminal_native_control_unavailable")
    },
  )
})

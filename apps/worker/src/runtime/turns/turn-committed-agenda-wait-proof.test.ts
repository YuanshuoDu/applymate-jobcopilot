import { describe, expect, it } from "vitest"
import {
  TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION,
  TASK_GRAPH_VERIFIER_VERSION,
} from "../subagents/task-graph-command-port.js"
import { readCommittedAgendaWaitProof } from "./turn-committed-agenda-wait-proof.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const stepId = "step-1"
const createdAt = new Date("2026-12-01T00:00:00.000Z")
const deadlineAt = new Date("2026-12-01T00:00:30.000Z")
const outcome = {
  waitId: "wait-1",
  status: "ready",
  targetTaskIds: ["scout-a"],
  matchedTaskIds: ["scout-a"],
  tasks: [{ taskId: "scout-a", status: "completed", role: "scout", result: { truncated: true }, failureReason: null }],
}
const row = {
  id: "wait-1", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
  parentTaskId: scope.rootTaskId, stepId, idempotencyKey: "root-wait-call", targetTaskIds: ["scout-a"],
  mode: "all", status: "ready", createdAt, deadlineAt, matchedTaskIds: ["scout-a"],
  result: { request: { targetTaskIds: ["scout-a"], mode: "all", timeoutMs: 30_000 }, outcome },
  suspendedAt: createdAt, resolvedAt: new Date("2026-12-01T00:00:10.000Z"), consumedAt: new Date("2026-12-01T00:00:11.000Z"),
}

describe("canonical committed agenda Wait proof", () => {
  it("accepts the actual durable consumer outcome and binds request timeout to row timestamps", () => {
    const proof = readCommittedAgendaWaitProof(row, scope, stepId)
    expect(proof?.id).toBe(row.id)
    const receipt = JSON.parse(proof!.receipt) as Record<string, unknown>
    expect(receipt).toMatchObject({ id: row.id, idempotencyKey: row.idempotencyKey,
      createdAt: createdAt.toISOString(), deadlineAt: deadlineAt.toISOString() })
    expect(receipt.outcome).toEqual(outcome)
  })

  it("rejects an absent consumer role and bounds failure reasons by encoded bytes", () => {
    const nullableRole = { ...row, result: { ...row.result, outcome: { ...outcome,
      tasks: [{ ...outcome.tasks[0], role: null }] } } }
    expect(readCommittedAgendaWaitProof(nullableRole, scope, stepId)).toBeNull()
    const failed = { ...outcome.tasks[0], status: "failed", result: null, failureReason: "x".repeat(500) }
    const failedOutcome = { ...outcome, matchedTaskIds: ["scout-a"], tasks: [failed] }
    expect(readCommittedAgendaWaitProof({ ...row, result: { ...row.result, outcome: failedOutcome } }, scope, stepId)?.id).toBe(row.id)
    const oversized = { ...failedOutcome, tasks: [{ ...failed, failureReason: "é".repeat(251) }] }
    expect(readCommittedAgendaWaitProof({ ...row, result: { ...row.result, outcome: oversized } }, scope, stepId)).toBeNull()
  })

  it("accepts canonical optional verification and repair receipts", () => {
    const verificationReport = {
      verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
      status: "passed",
      reasonCode: "criteria_met",
      criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }],
      evidenceDigest: "a".repeat(64),
      resultDigest: "b".repeat(64),
    }
    const repairReceipt = {
      schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION,
      graphRootTaskId: scope.rootTaskId,
      targetNodeKey: "original-scout",
      targetTaskId: "scout-original",
      criterionIds: ["candidate-count"],
      repairNodeKey: "repair-scout",
      repairTaskId: "scout-a",
      verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
      evidenceDigest: verificationReport.evidenceDigest,
    }
    const reportRow = { ...row, result: { ...row.result, outcome: { ...outcome, tasks: [{ ...outcome.tasks[0],
      verificationReport, repairReceipt }] } } }
    expect(readCommittedAgendaWaitProof(reportRow, scope, stepId)?.id).toBe(row.id)
    expect(readCommittedAgendaWaitProof({ ...reportRow, result: { ...reportRow.result, outcome: { ...reportRow.result.outcome,
      tasks: [{ ...reportRow.result.outcome.tasks[0], repairReceipt: { ...repairReceipt, graphRootTaskId: "foreign-root" } }] } } }, scope, stepId)).toBeNull()
  })

  it("accepts an initially ready Wait without resolvedAt after suspension and consumption", () => {
    const immediateReady = { ...row, resolvedAt: null }
    const proof = readCommittedAgendaWaitProof(immediateReady, scope, stepId)
    expect(proof?.id).toBe(row.id)
    expect(JSON.parse(proof!.receipt)).toMatchObject({ resolvedAt: null })
    expect(readCommittedAgendaWaitProof({ ...row, resolvedAt: undefined }, scope, stepId)).toBeNull()
  })

  it("accepts a timely ready resolution followed by a late handoff", () => {
    const resolvedFirst = { ...row,
      resolvedAt: new Date("2026-12-01T00:00:29.999Z"),
      suspendedAt: new Date("2026-12-01T00:00:30.001Z"),
      consumedAt: new Date("2026-12-01T00:00:30.002Z"),
    }
    expect(readCommittedAgendaWaitProof(resolvedFirst, scope, stepId)?.id).toBe(row.id)
  })

  it("rejects an initially ready Wait handed off after deadline without a timely resolution receipt", () => {
    const lateWithoutResolution = { ...row, resolvedAt: null,
      suspendedAt: new Date("2026-12-01T00:00:30.001Z"),
      consumedAt: new Date("2026-12-01T00:00:30.002Z"),
    }
    expect(readCommittedAgendaWaitProof(lateWithoutResolution, scope, stepId)).toBeNull()
  })

  it("rejects a ready outcome that no longer proves a matched terminal task", () => {
    const incompleteOutcome = { ...row, resolvedAt: null,
      suspendedAt: deadlineAt,
      consumedAt: new Date("2026-12-01T00:00:30.001Z"),
      result: { ...row.result, outcome: { ...outcome,
        tasks: [{ ...outcome.tasks[0], status: "running", result: null }] } },
    }
    expect(readCommittedAgendaWaitProof(incompleteOutcome, scope, stepId)).toBeNull()
  })

  it("accepts later terminal targets in a ready any-mode outcome without rewriting matched targets", () => {
    const anyMode = { ...row, mode: "any", targetTaskIds: ["scout-a", "scout-b"], matchedTaskIds: ["scout-a"],
      result: { request: { targetTaskIds: ["scout-a", "scout-b"], mode: "any", timeoutMs: 30_000 }, outcome: {
        waitId: row.id, status: "ready", targetTaskIds: ["scout-a", "scout-b"], matchedTaskIds: ["scout-a"],
        tasks: ["scout-a", "scout-b"].map(taskId => ({ taskId, status: "completed", role: "scout", result: { truncated: true }, failureReason: null })),
      } },
    }
    expect(readCommittedAgendaWaitProof(anyMode, scope, stepId)?.id).toBe(row.id)
    const wrongMatchedStatus = { ...anyMode, result: { ...anyMode.result, outcome: { ...anyMode.result.outcome,
      tasks: [{ ...anyMode.result.outcome.tasks[0], status: "running", result: null }, anyMode.result.outcome.tasks[1]] } } }
    expect(readCommittedAgendaWaitProof(wrongMatchedStatus, scope, stepId)).toBeNull()
  })

  it.each([
    ["foreign owner", { userId: "another-user" }],
    ["foreign session", { sessionId: "another-session" }],
    ["foreign turn", { turnId: "another-turn" }],
    ["foreign root", { parentTaskId: "another-root" }],
    ["foreign step", { stepId: "another-step" }],
    ["missing creation time", { createdAt: null }],
    ["row deadline drift", { deadlineAt: new Date(deadlineAt.getTime() + 1) }],
    ["suspension before creation", { suspendedAt: new Date("2026-11-30T23:59:59.999Z") }],
    ["resolution before creation", { resolvedAt: new Date("2026-11-30T23:59:59.999Z") }],
    ["resolution at deadline", { resolvedAt: deadlineAt }],
    ["resolution after deadline", { resolvedAt: new Date("2026-12-01T00:00:30.001Z") }],
    ["consumption before resolution", { consumedAt: new Date("2026-12-01T00:00:09.000Z") }],
    ["wrong mode", { mode: "any" }],
  ] as const)("rejects %s", (_label, patch) => {
    expect(readCommittedAgendaWaitProof({ ...row, ...patch }, scope, stepId)).toBeNull()
  })

  it("rejects legacy outcome fields and mismatched or ambiguous canonical receipts", () => {
    const legacy = { waitId: row.id, status: "ready", taskIds: ["scout-a"], deadlineAt: deadlineAt.toISOString(),
      matchedTaskIds: ["scout-a"], tasks: outcome.tasks }
    const withOutcome = (value: unknown) => ({ ...row, result: { ...row.result, outcome: value } })
    expect(readCommittedAgendaWaitProof(withOutcome(legacy), scope, stepId)).toBeNull()
    expect(readCommittedAgendaWaitProof({ ...row, result: { ...row.result, request: { ...row.result.request, timeoutMs: 29_999 } } }, scope, stepId)).toBeNull()
    expect(readCommittedAgendaWaitProof(withOutcome({ ...outcome, unexpected: true }), scope, stepId)).toBeNull()
    expect(readCommittedAgendaWaitProof(withOutcome({ ...outcome, targetTaskIds: ["another-scout"] }), scope, stepId)).toBeNull()
    expect(readCommittedAgendaWaitProof(withOutcome({ ...outcome, matchedTaskIds: [] }), scope, stepId)).toBeNull()
    expect(readCommittedAgendaWaitProof(withOutcome({ ...outcome, tasks: [outcome.tasks[0], outcome.tasks[0]] }), scope, stepId)).toBeNull()
  })

  it("changes the private receipt when the accepted Wait lifecycle or idempotency identity drifts", () => {
    const original = readCommittedAgendaWaitProof(row, scope, stepId)
    const consumedAgain = readCommittedAgendaWaitProof({ ...row, consumedAt: new Date("2026-12-01T00:00:12.000Z") }, scope, stepId)
    const differentCall = readCommittedAgendaWaitProof({ ...row, idempotencyKey: "another-call" }, scope, stepId)
    expect(consumedAgain?.receipt).not.toBe(original?.receipt)
    expect(differentCall?.receipt).not.toBe(original?.receipt)
  })

  it("rejects malformed or status-inconsistent task receipts", () => {
    const withTask = (task: Record<string, unknown>) => ({ ...row, result: { ...row.result, outcome: { ...outcome, tasks: [task] } } })
    expect(readCommittedAgendaWaitProof(withTask({ ...outcome.tasks[0], status: "running" }), scope, stepId)).toBeNull()
    expect(readCommittedAgendaWaitProof(withTask({ ...outcome.tasks[0], result: undefined }), scope, stepId)).toBeNull()
    expect(readCommittedAgendaWaitProof(withTask({ ...outcome.tasks[0], verificationReport: { status: "passed" } }), scope, stepId)).toBeNull()
    expect(readCommittedAgendaWaitProof({ ...row, deadlineAt: new Date("2026-12-01T00:00:31.000Z") }, scope, stepId)).toBeNull()
  })
})

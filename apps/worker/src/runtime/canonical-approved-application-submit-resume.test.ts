import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Pool } from "pg"
import { APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, buildAgentSourceMaterialFenceKey } from "@jobcopilot/shared"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "./canonical-approved-application-submit-resume-proof.js"
import { prepareApprovedApplicationFillTerminal } from "./canonical-approved-application-submit-resume.js"
import type { CanonicalTurnState } from "./canonical-turn-state.js"
import * as gates from "./session-gate.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "./subagents/task-graph-final-summary-binding.js"
import { reduceTaskGraphFinalSummary } from "./subagents/task-graph-final-summary.js"
import { taskGraphItemId } from "./subagents/task-graph-snapshot.js"
import type { TurnLease } from "./turns/lease.js"

const { readProof, readClaim, readTerminalOnly, revalidateReceipt, ackReceipt } = vi.hoisted(() => ({
  readProof: vi.fn(), readClaim: vi.fn(), readTerminalOnly: vi.fn(), revalidateReceipt: vi.fn(), ackReceipt: vi.fn(),
}))
vi.mock("./canonical-approved-application-submit-resume-proof.js", async importOriginal => ({
  ...await importOriginal<typeof import("./canonical-approved-application-submit-resume-proof.js")>(),
  readCanonicalApprovedApplicationSubmitResumeProof: readProof,
}))
vi.mock("./turns/approved-fill-terminal-claim.js", () => ({
  getApprovedFillTerminalClaim: readClaim, getApplicationFillTerminalOnlyClaim: readTerminalOnly,
}))
vi.mock("./wakeup/application-fill-terminal-only-receipt.js", () => ({
  revalidateApplicationFillTerminalOnlyClaim: revalidateReceipt, acknowledgeApplicationFillTerminalOnlyReceipt: ackReceipt,
}))

const rootTaskId = "root-fill"
const lease: TurnLease = {
  turnId: "fill-turn", sessionId: "session-1", userId: "user-1", ownerId: "worker-1", leaseVersion: 3,
  leaseStartedAt: new Date("2026-11-22T10:00:00Z"), leaseExpiresAt: new Date("2026-11-22T10:05:00Z"),
}
const now = () => new Date("2026-11-22T10:01:00Z")
const proof: CanonicalApprovedApplicationSubmitResumeProof = {
  userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId, turnOwnerId: lease.ownerId,
  turnLeaseVersion: lease.leaseVersion, turnRevision: 7, applicationTaskId: "app-task", jobId: "job-1",
  fillerTaskId: "filler-1", fillerAttemptCount: 1, graphRevision: 4, graphFingerprint: "a".repeat(64),
  approvalId: "approval-1", waitItemId: "wait-1", approvalRevision: 3, resourceHash: "b".repeat(64),
  materialHash: "c".repeat(64), answersHash: "d".repeat(64), approvalScopeHash: "e".repeat(64),
  state: "form_filled", workerTaskId: null, outboxId: null,
}
const privateProof = { ...proof, approvalId: `application-fill:${proof.applicationTaskId}:${proof.turnId}`,
  waitItemId: `agent-wait:approval:application-fill:${proof.applicationTaskId}:${proof.turnId}` }
const terminalOnly = { dispatchGeneration: 2, receipt: {
  schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, userId: proof.userId, sessionId: proof.sessionId, fillTurnId: proof.turnId,
  rootTaskId, applicationTaskId: proof.applicationTaskId, jobId: proof.jobId, approvalId: privateProof.approvalId,
  fillerTaskId: proof.fillerTaskId, fillerAttemptCount: 1, priorLeaseVersion: 2, constraintHash: proof.approvalScopeHash,
  approvedTurnRevision: 5, decisionEventId: "decision", wakeEventId: "wake", wakeOutboxId: "wake-outbox",
  dispatchId: "dispatch", dispatchGeneration: 2,
} }
const state: CanonicalTurnState = {
  scope: { userId: lease.userId }, source: "user", goal: "Fill the approved application form", rootTaskId,
  modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {},
  snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
  resume: { nextOrdinal: 2, stepCount: 2, toolCallCount: 1, inputThroughSequence: 8n, consumedInputIds: ["input-1"],
    usage: { inputTokens: 23, outputTokens: 11, estimatedCostUsd: 0.003 } },
}
const binding: TaskGraphFinalSummaryBinding = {
  rootTaskId, graphItemId: taskGraphItemId(rootTaskId), graphRevision: 4,
  members: [{ nodeIndex: 0, nodeKey: "application-fill", templateId: "application_filler", taskId: proof.fillerTaskId,
    role: "application_filler", taskType: "application_fill_for_review", taskStatus: "completed", kind: "business" }],
  summary: reduceTaskGraphFinalSummary({ graphRevision: 4, nodes: [{ kind: "business", taskId: proof.fillerTaskId,
    role: "application_filler", taskStatus: "completed" }] }),
}
const completedGraph = { ok: true as const, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }

function harness(options: {
  waitingSession?: boolean; derivedAdmissionAtCommit?: boolean; reviewed?: boolean; missingStepEvent?: boolean; mismatchedStep?: boolean
  durableClaim?: boolean
} = {}) {
  const statements: Array<{ sql: string; args: readonly unknown[] }> = []
  const insertFailure = new Error("offline final Item write interrupted")
  const inputMarker = options.reviewed ? { reviewedApplicationMaterialSource: {
    schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: "source-1",
  } } : {}
  const readClient = {
    query: vi.fn(async (sql: string, args: readonly unknown[] = []) => {
      if (sql.includes('SELECT turn."input"')) {
        expect(sql).toContain(options.durableClaim ? `session."status" IN ('running','waiting_for_user')` : `session."status"='running'`)
        expect(args).toEqual([lease.turnId, lease.sessionId, lease.userId, rootTaskId, lease.ownerId, lease.leaseVersion, now()])
        return { rows: options.waitingSession ? [] : [{ input: inputMarker }] }
      }
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [] }
      throw new Error("unexpected preparation SQL")
    }),
    release: vi.fn(),
  }
  const terminalClient = {
    query: vi.fn(async (sql: string, args: readonly unknown[] = []) => {
      statements.push({ sql, args })
      if (sql.includes("AS transaction_id")) return { rows: [{ transaction_id: "177" }] }
      if (options.durableClaim && sql.includes(`current_setting('app.user_id', true) AS "userId"`)) throw insertFailure
      if (sql.includes("AS \"xid8\"")) return { rows: [{ xid8: "177" }] }
      if (sql.includes("pg_advisory_xact_lock") || sql.includes("set_config") || sql.startsWith("BEGIN") || sql === "ROLLBACK") return { rows: [] }
      if (options.derivedAdmissionAtCommit && sql.includes(`session."status" = 'running'`)) return { rows: [] }
      if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: lease.sessionId }] }
      if (sql.includes('FROM "agent_turns" AS turn')) return { rows: [{
        id: lease.turnId, status: "in_progress", finalResponse: null, source: "user", executionMode: "canonical_task_graph", input: inputMarker,
      }] }
      if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{
        id: rootTaskId, status: "running", leaseOwner: lease.ownerId, attemptCount: 1, result: null, interruptRequestedAt: null, allowedActions: [],
      }] }
      if (sql.includes('FROM "agent_inputs"')) return { rows: [] }
      if (sql.includes('SELECT step."id" FROM "agent_steps"')) return { rows: [{ id: options.mismatchedStep ? "foreign-step" : args[0] }] }
      if (sql.includes('FROM "agent_events"')) return { rows: options.missingStepEvent ? [] : [{ id: "completed-step-event" }] }
      if (sql.startsWith('INSERT INTO "agent_items"')) throw insertFailure
      throw new Error("unexpected terminal SQL")
    }),
    release: vi.fn(),
  }
  const connect = vi.fn().mockResolvedValueOnce(readClient).mockResolvedValue(terminalClient)
  const rootTasks = { checkCompletion: vi.fn(async () => completedGraph) }
  const controller = new AbortController()
  const input = { pool: { connect } as unknown as Pick<Pool, "connect">, lease, state,
    proof: options.durableClaim ? privateProof : proof, rootTasks, signal: controller.signal, now }
  return { input, controller, rootTasks, connect, terminalClient, readClient, statements, insertFailure }
}

beforeEach(() => {
  readProof.mockReset().mockResolvedValue(proof)
  readClaim.mockReset()
  readTerminalOnly.mockReset()
  revalidateReceipt.mockReset().mockResolvedValue(true)
  ackReceipt.mockReset().mockResolvedValue(true)
})
afterEach(() => vi.restoreAllMocks())

describe("private approved application Fill terminal continuation", () => {
  function durableHarness() {
    readProof.mockResolvedValue(privateProof)
    readClaim.mockReturnValue(privateProof)
    readTerminalOnly.mockReturnValue(terminalOnly)
    vi.spyOn(gates, "rebindApprovedFillRootForTerminalAdmission").mockResolvedValue({} as gates.SessionTerminalAdmission)
    vi.spyOn(gates, "sessionTerminalAdmissionKindFor").mockResolvedValue("approved_fill")
    return harness({ reviewed: true, durableClaim: true })
  }

  it("rejects a durable pre-intent claim that has advanced at preparation", async () => {
    const test = durableHarness()
    readProof.mockResolvedValueOnce({ ...privateProof, state: "submission_authorized", workerTaskId: "worker", outboxId: "submit-outbox" })
    await expect(prepareApprovedApplicationFillTerminal(test.input)).rejects.toThrow("approved_application_fill_resume_not_admitted")
    expect(ackReceipt).not.toHaveBeenCalled()
    expect(test.rootTasks.checkCompletion).not.toHaveBeenCalled()
  })

  it("reruns the durable no-intent and dispatch proof on the terminal transaction", async () => {
    const test = durableHarness()
    const terminal = await prepareApprovedApplicationFillTerminal(test.input)
    revalidateReceipt.mockResolvedValueOnce(false)
    await expect(terminal.commit()).rejects.toThrow("approved_application_fill_resume_unverified")
    expect(revalidateReceipt).toHaveBeenCalledWith(test.terminalClient, lease, terminalOnly, privateProof)
    expect(ackReceipt).not.toHaveBeenCalled()
    expect(test.statements.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("rolls back the private acknowledgement if the canonical terminal write fails", async () => {
    const test = durableHarness()
    const terminal = await prepareApprovedApplicationFillTerminal(test.input)
    await expect(terminal.commit()).rejects.toBe(test.insertFailure)
    expect(ackReceipt).toHaveBeenCalledExactlyOnceWith(test.terminalClient, terminalOnly.receipt, lease, 2, 7)
    expect(test.statements.at(-1)?.sql).toBe("ROLLBACK")
    expect(test.statements.some(({ sql }) => sql === "COMMIT")).toBe(false)
  })

  it("prepares exact stable Step coordinates without writing or starting a model", async () => {
    const first = harness(), second = harness()
    const terminal = await prepareApprovedApplicationFillTerminal(first.input)
    const repeated = await prepareApprovedApplicationFillTerminal(second.input)
    expect(terminal.step).toEqual(repeated.step)
    expect(terminal.step).toMatchObject({ ordinal: 2, inputThroughSequence: 8n })
    expect(readProof).toHaveBeenCalledWith(first.readClient, { lease, rootTaskId, now: now() })
    expect(first.readClient.query.mock.calls.every(([sql]) => !/\b(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(true)
    expect(first.terminalClient.query).not.toHaveBeenCalled()
  })

  it("cannot turn a proof into work admission for a waiting Session", async () => {
    const test = harness({ waitingSession: true })
    await expect(prepareApprovedApplicationFillTerminal(test.input)).rejects.toThrow("approved_application_fill_resume_not_admitted")
    expect(readProof).not.toHaveBeenCalled()
    expect(test.rootTasks.checkCompletion).not.toHaveBeenCalled()
    expect(test.terminalClient.query).not.toHaveBeenCalled()
  })

  it("rejects copied proof and lease objects as completion-only claims", async () => {
    readClaim.mockImplementation(candidate => candidate === lease ? proof : undefined)
    const test = harness({ waitingSession: true })
    await expect(prepareApprovedApplicationFillTerminal({ ...test.input, proof: { ...proof } }))
      .rejects.toThrow("approved_application_fill_resume_claim_mismatch")
    expect(test.connect).not.toHaveBeenCalled()

    await expect(prepareApprovedApplicationFillTerminal({ ...test.input, lease: { ...lease } }))
      .rejects.toThrow("approved_application_fill_resume_not_admitted")
    expect(readProof).not.toHaveBeenCalled()
    expect(test.rootTasks.checkCompletion).not.toHaveBeenCalled()
  })

  it("requires a restored scope and ordinal before reading the proof", async () => {
    const test = harness()
    await expect(prepareApprovedApplicationFillTerminal({ ...test.input, state: { ...state, resume: undefined } }))
      .rejects.toThrow("approved_application_fill_resume_count_invalid")
    expect(test.connect).not.toHaveBeenCalled()
  })

  it("requires the graph binding to identify the exact completed Filler", async () => {
    const test = harness()
    test.rootTasks.checkCompletion.mockResolvedValueOnce({ ok: true, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { ...binding, members: undefined } })
    await expect(prepareApprovedApplicationFillTerminal(test.input)).rejects.toThrow("approved_application_fill_resume_graph_unverified")
    expect(test.terminalClient.query).not.toHaveBeenCalled()
  })

  it("revalidates reviewed Fill under the exact owner source fence before the canonical writer writes", async () => {
    const test = harness({ reviewed: true })
    const terminal = await prepareApprovedApplicationFillTerminal(test.input)
    expect(test.readClient.query.mock.calls.some(([sql]) => sql.includes("pg_advisory_xact_lock"))).toBe(false)
    readProof.mockImplementationOnce(async () => {
      expect(test.statements.slice(0, 9)).toEqual([
        { sql: "BEGIN ISOLATION LEVEL READ COMMITTED", args: [] },
        { sql: "SELECT set_config($1, $2, true)", args: ["app.user_id", lease.userId] },
        { sql: expect.stringContaining("AS lock_acquired"), args: [buildAgentSourceMaterialFenceKey(lease.userId)] },
        { sql: "SELECT pg_current_xact_id()::text AS transaction_id", args: [] },
        { sql: expect.stringContaining("pg_advisory_xact_lock"), args: ["applymate:root-task-history-chronology:", lease.userId] },
        { sql: 'SELECT pg_current_xact_id()::text AS "xid8"', args: [] },
        { sql: expect.stringMatching(/FROM "agent_sessions" .*FOR UPDATE/), args: [lease.sessionId, lease.userId] },
        { sql: expect.stringMatching(/FROM "agent_turns" AS turn[\s\S]*FOR UPDATE/), args: [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, rootTaskId] },
        { sql: expect.stringMatching(/FROM "sub_agent_tasks"[\s\S]*FOR UPDATE/), args: [rootTaskId, lease.sessionId, lease.turnId] },
      ])
      expect(test.statements.some(({ sql }) => sql.startsWith("INSERT"))).toBe(false)
      return proof
    })
    await expect(terminal.commit()).rejects.toBe(test.insertFailure)
    expect(readProof).toHaveBeenLastCalledWith(test.terminalClient, { lease, rootTaskId, now: now() })
    expect(test.rootTasks.checkCompletion).toHaveBeenLastCalledWith(expect.objectContaining({ client: test.terminalClient, terminalAdmission: expect.any(Object) }))
    expect(test.statements.at(-1)?.sql).toBe("ROLLBACK")
  })

  it("does not reuse the writer's existing submission-uncertainty admission", async () => {
    const test = harness({ derivedAdmissionAtCommit: true })
    const terminal = await prepareApprovedApplicationFillTerminal(test.input)
    await expect(terminal.commit()).rejects.toThrow("approved_application_fill_resume_unverified")
    expect(test.statements.some(({ sql }) => sql.includes(`fill_task."checkpoint" = 'submission_uncertain'`))).toBe(true)
    expect(readProof).toHaveBeenCalledTimes(1)
    expect(test.terminalClient.query).toHaveBeenCalledWith("ROLLBACK")
    expect(test.statements.some(({ sql }) => sql.startsWith("INSERT"))).toBe(false)
  })

  it("leaves all terminal writes to the canonical writer and rejects a missing completed Step event", async () => {
    const test = harness({ missingStepEvent: true })
    const terminal = await prepareApprovedApplicationFillTerminal(test.input)
    await expect(terminal.commit()).rejects.toThrow("completed step event")
    expect(test.terminalClient.query).toHaveBeenCalledWith("ROLLBACK")
    expect(readProof).toHaveBeenCalledTimes(1)
    expect(test.statements.some(({ sql }) => sql.startsWith("INSERT"))).toBe(false)
  })

  it.each(["approval changed", "reviewed material no longer verifies", "step changed", "graph changed"] as const)("rolls back before writing when the %s", async reason => {
    const test = harness({ reviewed: reason === "reviewed material no longer verifies", mismatchedStep: reason === "step changed" })
    const terminal = await prepareApprovedApplicationFillTerminal(test.input)
    if (reason === "approval changed") readProof.mockResolvedValueOnce({ ...proof, approvalScopeHash: "f".repeat(64) })
    if (reason === "reviewed material no longer verifies") readProof.mockResolvedValueOnce(null)
    if (reason === "graph changed") test.rootTasks.checkCompletion.mockResolvedValueOnce({
      ok: true, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { ...binding, graphRevision: binding.graphRevision + 1 },
    })
    await expect(terminal.commit()).rejects.toThrow("approved_application_fill_resume_unverified")
    expect(readProof).toHaveBeenLastCalledWith(test.terminalClient, { lease, rootTaskId, now: now() })
    expect(test.terminalClient.query).toHaveBeenCalledWith("ROLLBACK")
    expect(test.statements.some(({ sql }) => sql.startsWith("INSERT"))).toBe(false)
  })

  it("revalidates the forward phase and exact Step inside the real writer, and propagates its write failure", async () => {
    const test = harness()
    const terminal = await prepareApprovedApplicationFillTerminal(test.input)
    readProof.mockResolvedValueOnce({ ...proof, state: "submission_authorized", workerTaskId: "worker-2", outboxId: "submit-outbox" })
    await expect(terminal.commit()).rejects.toBe(test.insertFailure)
    expect(readProof).toHaveBeenLastCalledWith(test.terminalClient, { lease, rootTaskId, now: now() })
    expect(test.rootTasks.checkCompletion).toHaveBeenLastCalledWith(expect.objectContaining({ lease, rootTaskId,
      client: test.terminalClient, terminalAdmission: expect.any(Object), requireTaskGraph: true }))
    const stepProof = test.statements.find(({ sql }) => sql.includes('SELECT step."id" FROM "agent_steps"'))
    expect(stepProof?.args).toEqual([terminal.step.id, lease.sessionId, lease.turnId, rootTaskId, 2, "8",
      `turn:${lease.turnId}:event:step-completed:${terminal.step.id}`])
    const insert = test.statements.find(({ sql }) => sql.startsWith('INSERT INTO "agent_items"'))
    expect(insert?.args.slice(1, 5)).toEqual([lease.sessionId, lease.turnId, terminal.step.id, rootTaskId])
    expect(test.statements.some(({ sql }) => sql.includes("AS lock_acquired"))).toBe(false)
    const final = JSON.parse(String(insert?.args[5])) as { text: string }
    expect(final.text).toContain("do not confirm that an application was submitted")
    expect(test.terminalClient.query).toHaveBeenCalledWith("ROLLBACK")
    expect(test.terminalClient.query).not.toHaveBeenCalledWith("COMMIT")
  })
})

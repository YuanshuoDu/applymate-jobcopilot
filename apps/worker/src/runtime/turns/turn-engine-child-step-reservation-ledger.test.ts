import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { TASK_GRAPH_SNAPSHOT_VERSION, parseTaskGraphSnapshot, taskGraphItemId, taskGraphProposalKey } from "../subagents/task-graph-snapshot.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification-contract.js"
import { templatesForInteractiveScoutDelegation } from "../subagents/nested-scout-profile.js"
import {
  CHILD_STEP_RESERVATION_LIMIT, CHILD_STEP_RESERVATION_POLICY, childStepReservationRequired,
  finishChildStepAttempt, holdExpiredChildStepAttempt, markChildStepAttemptClaimed, recordInitialChildStepReservations,
  readChildStepReservationProjection, taskGraphChildStepReservationPolicy,
} from "./turn-engine-child-step-reservation-ledger.js"

type Queryable = Pick<pg.PoolClient, "query">
const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const task = { rootTaskId: scope.rootTaskId, parentTaskId: scope.rootTaskId, role: "scout", taskType: "job_discovery",
  allowedActions: [...TASK_GRAPH_TEMPLATES.scout.allowedActions] }
const interactiveScout = templatesForInteractiveScoutDelegation(TASK_GRAPH_TEMPLATES, TASK_GRAPH_TEMPLATES)!.scout!
function client(results: readonly Record<string, unknown>[]) {
  let index = 0
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => results[index++] ?? { rows: [], rowCount: 0 })
  return { queryable: { query } as unknown as Queryable, query }
}
function initialReceiptContent(overrides: { verification?: unknown; disposition?: string; envelope?: unknown } = {}) {
  const node: Record<string, unknown> = {
    key: "scout-node", taskId: "child-1", templateId: "scout", goal: "Find a job", successCriteria: ["Return a verified candidate"], dependsOn: [], depth: 1,
    verificationDisposition: overrides.disposition ?? "typed",
    verification: Object.hasOwn(overrides, "verification") ? overrides.verification : { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout", criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] },
    registeredScoutEnvelope: Object.hasOwn(overrides, "envelope") ? overrides.envelope : { role: "scout", taskType: TASK_GRAPH_TEMPLATES.scout.taskType,
      expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, allowedActions: [...TASK_GRAPH_TEMPLATES.scout.allowedActions] },
  }
  if (overrides.disposition === "legacy") { delete node.verificationDisposition; delete node.verification; delete node.registeredScoutEnvelope }
  return { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [node] }
}
function initialReceiptClient(content: unknown, taskIds = ["child-1"], receiptNodes?: readonly Record<string, unknown>[], badDispatchTaskId?: string,
  allowedActions: readonly string[] = TASK_GRAPH_TEMPLATES.scout.allowedActions) {
  const eventId = "plan-receipt", stepId = "plan-step", itemId = taskGraphItemId(scope.rootTaskId), fingerprint = "a".repeat(64)
  const graphNodes = (content as { nodes?: readonly Record<string, unknown>[] }).nodes ?? []
  const results: Record<string, unknown>[] = [
    { rows: [{ eventId, eventSequence: "1", eventType: "item.started", eventActor: "orchestrator", eventItemId: itemId,
      eventTaskId: scope.rootTaskId, eventCausationId: stepId, eventKey: taskGraphProposalKey(scope.rootTaskId, 0),
      receiptPayload: { kind: "proposal", fingerprint, revision: 1, item: { id: itemId, revision: 1, content },
        receipt: { status: "accepted", revision: 1, nodes: receiptNodes ?? graphNodes.map(node => ({ key: node.key, taskId: node.taskId, status: "queued" })) } },
      graphItemId: itemId, graphRevision: 1, planStepId: stepId, stepTaskId: scope.rootTaskId, stepAttempt: 1, receiptCount: "1", eventOutboxCount: "1" }], rowCount: 1 },
  ]
  for (const taskId of taskIds) {
    results.push({ rows: [{ id: taskId, status: "queued", attemptCount: 0, role: "scout", taskType: "job_discovery",
      allowedActions: [...allowedActions], parentTaskId: scope.rootTaskId, rootTaskId: scope.rootTaskId, turnId: scope.turnId }], rowCount: 1 })
    results.push({ rows: [{ id: `dispatch-${taskId}`, payload: { taskId: badDispatchTaskId === taskId ? "foreign-task" : taskId, sessionId: scope.sessionId, rootTaskId: scope.rootTaskId } }], rowCount: 1 })
  }
  for (const _taskId of taskIds) results.push({ rows: [], rowCount: 1 })
  return client(results)
}

describe("TaskGraph child Step reservation policy", () => {
  it("requires the direct Scout contract even when its action list is missing or changed", () => {
    expect(childStepReservationRequired("scout", "job_discovery", [])).toBe(true)
    expect(childStepReservationRequired("scout", "job_discovery", ["jobs.get"])).toBe(true)
    expect(childStepReservationRequired("analyst", TASK_GRAPH_TEMPLATES.analyst.taskType, TASK_GRAPH_TEMPLATES.analyst.allowedActions)).toBe(false)
    expect(taskGraphChildStepReservationPolicy("analyst", TASK_GRAPH_TEMPLATES.analyst)).toBeNull()
  })

  it("issues only the versioned policy for the exact server Scout template", () => {
    const verifiedNode = parseTaskGraphSnapshot(initialReceiptContent()).nodes[0]!
    expect(taskGraphChildStepReservationPolicy("scout", TASK_GRAPH_TEMPLATES.scout, verifiedNode)).toBe(CHILD_STEP_RESERVATION_POLICY)
    expect(taskGraphChildStepReservationPolicy("scout", TASK_GRAPH_TEMPLATES.scout)).toBeNull()
    expect(taskGraphChildStepReservationPolicy("scout", { ...TASK_GRAPH_TEMPLATES.scout, allowedActions: ["jobs.search", "jobs.get"] }, verifiedNode)).toBeNull()
    const legacyNode = parseTaskGraphSnapshot(initialReceiptContent({ disposition: "legacy" })).nodes[0]!
    expect(taskGraphChildStepReservationPolicy("scout", TASK_GRAPH_TEMPLATES.scout, legacyNode)).toBeNull()
    expect(CHILD_STEP_RESERVATION_LIMIT).toBe(2)
  })
})

describe("durable child attempt reservations", () => {
  it("records the initial reservation only from a persisted typed Scout contract and registered server envelope", async () => {
    const content = initialReceiptContent()
    expect(parseTaskGraphSnapshot(content).nodes[0]?.verificationDisposition).toBe("typed")
    const f = initialReceiptClient(content)
    await expect(recordInitialChildStepReservations(f.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64),
      [{ taskId: "child-1", nodeKey: "scout-node", policy: CHILD_STEP_RESERVATION_POLICY }])).resolves.toBeUndefined()
    expect(f.query).toHaveBeenCalledTimes(4)
    expect(f.query.mock.calls[0]?.[0]).toContain(`graphItem."content" = event."payload"->'item'->'content'`)
    expect(f.query.mock.calls[0]?.[0]).toContain(`event."sequence" = $6::bigint`)
    expect(f.query.mock.calls[0]?.[1]?.[5]).toBe("1")
    expect(f.query.mock.calls[3]?.[0]).toContain('INSERT INTO "agent_child_step_reservations"')
  })

  it("records the exact server-generated interactive Scout profile and rejects a task/receipt profile mismatch", async () => {
    const envelope = { role: "scout", taskType: interactiveScout.taskType,
      expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, allowedActions: [...interactiveScout.allowedActions] }
    const content = initialReceiptContent({ envelope })
    const matching = initialReceiptClient(content, ["child-1"], undefined, undefined, interactiveScout.allowedActions)
    await expect(recordInitialChildStepReservations(matching.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64), [
      { taskId: "child-1", nodeKey: "scout-node", policy: CHILD_STEP_RESERVATION_POLICY },
    ])).resolves.toBeUndefined()
    expect(matching.query.mock.calls.at(-1)?.[0]).toContain('INSERT INTO "agent_child_step_reservations"')

    const mismatched = initialReceiptClient(content)
    await expect(recordInitialChildStepReservations(mismatched.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64), [
      { taskId: "child-1", nodeKey: "scout-node", policy: CHILD_STEP_RESERVATION_POLICY },
    ])).rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(mismatched.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_child_step_reservations"'))).toBe(false)
  })

  it.each(["0", "01", "9223372036854775808", "18446744073709551615"])("rejects unsafe receipt event sequence %s before the proof query", async sequence => {
    const f = initialReceiptClient(initialReceiptContent())
    await expect(recordInitialChildStepReservations(f.queryable, scope, { id: "plan-receipt", sequence }, "plan-step", "a".repeat(64), [
      { taskId: "child-1", nodeKey: "scout-node", policy: CHILD_STEP_RESERVATION_POLICY },
    ])).rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).not.toHaveBeenCalled()
  })

  it("rejects a valid bigint sequence that differs from the durable plan event", async () => {
    const f = initialReceiptClient(initialReceiptContent())
    await expect(recordInitialChildStepReservations(f.queryable, scope, { id: "plan-receipt", sequence: "2" }, "plan-step", "a".repeat(64), [
      { taskId: "child-1", nodeKey: "scout-node", policy: CHILD_STEP_RESERVATION_POLICY },
    ])).rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query.mock.calls[0]?.[0]).toContain(`event."sequence" = $6::bigint`)
    expect(f.query.mock.calls[0]?.[1]?.[5]).toBe("2")
    expect(f.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_child_step_reservations"'))).toBe(false)
  })

  it.each([
    ["legacy unverified", initialReceiptContent({ disposition: "legacy" })],
    ["missing typed verification", initialReceiptContent({ verification: undefined, disposition: "typed" })],
    ["invalid verification", initialReceiptContent({ verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [] } })],
    ["mixed registered envelope", initialReceiptContent({ envelope: { role: "scout", taskType: "job_analysis",
      expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, allowedActions: [...TASK_GRAPH_TEMPLATES.scout.allowedActions] } })],
    ["unsupported old verification version", initialReceiptContent({ verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v0",
      role: "scout", criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })],
  ])("rejects %s before creating a reservation", async (_label, content) => {
    const f = initialReceiptClient(content)
    await expect(recordInitialChildStepReservations(f.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64),
      [{ taskId: "child-1", nodeKey: "scout-node", policy: CHILD_STEP_RESERVATION_POLICY }]))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).toHaveBeenCalledTimes(1)
    expect(f.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_child_step_reservations"'))).toBe(false)
  })

  it("validates an empty binding set and refuses to omit a Scout reservation", async () => {
    const scout = initialReceiptClient(initialReceiptContent())
    await expect(recordInitialChildStepReservations(scout.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64), []))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(scout.query).toHaveBeenCalledTimes(1)

    const analyst = initialReceiptContent({ disposition: "legacy" })
    const node = (analyst.nodes as Record<string, unknown>[])[0]!
    node.templateId = "analyst"
    const validNoScout = initialReceiptClient(analyst)
    await expect(recordInitialChildStepReservations(validNoScout.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64), []))
      .resolves.toBeUndefined()
    expect(validNoScout.query).toHaveBeenCalledTimes(1)

    const malformedContent = { ...analyst, schemaVersion: "agent-harness.v1.task-graph" }
    const malformed = initialReceiptClient(malformedContent)
    await expect(recordInitialChildStepReservations(malformed.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64), []))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(malformed.query).toHaveBeenCalledTimes(1)
  })

  it("preflights every mixed binding before inserting any reservation", async () => {
    const f = initialReceiptClient(initialReceiptContent(), ["child-1", "child-2"])
    await expect(recordInitialChildStepReservations(f.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64), [
      { taskId: "child-1", nodeKey: "scout-node", policy: CHILD_STEP_RESERVATION_POLICY },
      { taskId: "child-2", nodeKey: "foreign-node", policy: CHILD_STEP_RESERVATION_POLICY },
    ])).rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).toHaveBeenCalledTimes(1)
    expect(f.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_child_step_reservations"'))).toBe(false)
  })

  it("rejects an invalid later dispatch before inserting the earlier valid reservation", async () => {
    const first = (initialReceiptContent().nodes as Record<string, unknown>[])[0]!
    const second = { ...first, key: "scout-node-2", taskId: "child-2" }
    const content = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [first, second] }
    const f = initialReceiptClient(content, ["child-1", "child-2"], undefined, "child-2")
    await expect(recordInitialChildStepReservations(f.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64), [
      { taskId: "child-1", nodeKey: "scout-node", policy: CHILD_STEP_RESERVATION_POLICY },
      { taskId: "child-2", nodeKey: "scout-node-2", policy: CHILD_STEP_RESERVATION_POLICY },
    ])).rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).toHaveBeenCalledTimes(5)
    expect(f.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_child_step_reservations"'))).toBe(false)
  })

  it.each([
    ["missing node", []],
    ["duplicate node", [{ key: "scout-node", taskId: "child-1", status: "queued" }, { key: "scout-node", taskId: "child-1", status: "queued" }]],
    ["wrong node status", [{ key: "scout-node", taskId: "child-1", status: "completed" }]],
  ])("rejects an empty binding receipt with %s persisted mapping", async (_label, receiptNodes) => {
    const content = initialReceiptContent({ disposition: "legacy" })
    ;(content.nodes as Record<string, unknown>[])[0]!.templateId = "analyst"
    const f = initialReceiptClient(content, ["child-1"], receiptNodes)
    await expect(recordInitialChildStepReservations(f.queryable, scope, { id: "plan-receipt", sequence: "1" }, "plan-step", "a".repeat(64), []))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).toHaveBeenCalledTimes(1)
    expect(f.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_child_step_reservations"'))).toBe(false)
  })

  it("claims a fresh reservation only for the exact running attempt", async () => {
    const f = client([
      { rows: [{ state: "reserved", claimedAt: null, attemptCount: 1, status: "running", ...task }], rowCount: 1 },
      { rows: [], rowCount: 1 },
    ])
    await expect(markChildStepAttemptClaimed(f.queryable, scope, "child-1", 1, false)).resolves.toBe(true)
    expect(f.query).toHaveBeenCalledTimes(2)
    expect(f.query.mock.calls[1]?.[0]).toContain('"claimedAt" IS NULL')
  })

  it("keeps a durable same-attempt resume on its claimed reservation", async () => {
    const f = client([{ rows: [{ state: "reserved", claimedAt: new Date(), attemptCount: 2, status: "running", ...task }], rowCount: 1 }])
    await expect(markChildStepAttemptClaimed(f.queryable, scope, "child-1", 2, true)).resolves.toBe(true)
    expect(f.query).toHaveBeenCalledTimes(1)
  })

  it("rolls back a mismatched claim before mutating the reservation", async () => {
    const f = client([{ rows: [{ state: "reserved", claimedAt: null, attemptCount: 2, status: "running", ...task }], rowCount: 1 }])
    await expect(markChildStepAttemptClaimed(f.queryable, scope, "child-1", 1, false))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).toHaveBeenCalledTimes(1)
  })

  it("accepts a failed queued retry without reserving the future attempt early", async () => {
    const itemId = taskGraphItemId(scope.rootTaskId), fingerprint = "a".repeat(64), content = initialReceiptContent()
    const row = {
      userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId, taskId: "child-1",
      attempt: "1", policyVersion: 1, policy: CHILD_STEP_RESERVATION_POLICY, reservedSteps: CHILD_STEP_RESERVATION_LIMIT,
      state: "terminal", claimedAt: new Date(), terminalAt: new Date(), terminalStatus: "failed", heldAt: null, heldReason: null,
      nodeKey: "scout-node", receiptEventId: "plan-receipt", receiptSequence: "1", graphItemId: itemId, graphRevision: 1,
      planStepId: "plan-step", planFingerprint: fingerprint, eventId: "plan-receipt", eventSequence: "1", eventType: "item.started",
      eventActor: "orchestrator", eventItemId: itemId, eventTaskId: scope.rootTaskId, eventCausationId: "plan-step",
      eventKey: taskGraphProposalKey(scope.rootTaskId, 0), receiptPayload: { kind: "proposal", fingerprint, revision: 1,
        item: { id: itemId, revision: 1, content }, receipt: { status: "accepted", revision: 1,
          nodes: [{ key: "scout-node", taskId: "child-1", status: "queued" }] } },
      stepId: "plan-step", stepTaskId: scope.rootTaskId, stepAttempt: 1, parentTaskId: scope.rootTaskId,
      role: "scout", taskType: "job_discovery", allowedActions: [...TASK_GRAPH_TEMPLATES.scout.allowedActions],
      taskAttempt: "1", taskMaxAttempts: "3", taskStatus: "queued", completedAt: null, leaseOwner: null, leaseExpiresAt: null, physicalSteps: "1",
    }
    const f = client([{ rows: [row], rowCount: 1 }, { rows: [], rowCount: 0 }])
    await expect(readChildStepReservationProjection(f.queryable, scope)).resolves.toMatchObject({
      reservedSteps: 0, currentAttemptReservedSteps: 0, currentAttemptPolicy: null, ledgerTaskIds: ["child-1"],
    })
  })

  it("requires a terminal result before release and never inserts a future attempt on finish", async () => {
    const empty = client([])
    await expect(finishChildStepAttempt(empty.queryable, scope, "child-1", 1, "running"))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(empty.query).not.toHaveBeenCalled()

    const retry = client([{ rows: [], rowCount: 1 }])
    await expect(finishChildStepAttempt(retry.queryable, scope, "child-1", 1, "failed")).resolves.toBeUndefined()
    expect(retry.query).toHaveBeenCalledTimes(1)
    expect(retry.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "agent_child_step_reservations"'))).toBe(false)
  })

  it("holds an expired claimed attempt instead of refunding its unused Steps", async () => {
    const f = client([{ rows: [], rowCount: 1 }])
    await expect(holdExpiredChildStepAttempt(f.queryable, scope, "child-1", 3)).resolves.toBeUndefined()
    expect(f.query.mock.calls[0]?.[0]).toContain('"claimedAt" IS NOT NULL')
    expect(f.query.mock.calls[0]?.[0]).toContain("\"state\" = 'reserved'")
  })

  it("fails closed when an active direct Scout has no trusted TaskGraph reservation", async () => {
    const f = client([{ rows: [], rowCount: 0 }, { rows: [{ id: "child-1" }], rowCount: 1 }])
    await expect(readChildStepReservationProjection(f.queryable, scope))
      .rejects.toThrow("root_child_step_reservation_history_invalid")
    expect(f.query).toHaveBeenCalledTimes(2)
  })
})

import { AGENT_STREAM_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { describe, expect, it, vi } from "vitest"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"

vi.mock("../subagents/root-budget-wait-db.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../subagents/root-budget-wait-db.js")>()),
  lockRootBudgetWaitScope: async (client: unknown, scope: { userId: string; sessionId: string; waitId: string }) => {
    const lockedWait = client && typeof client === "object"
      ? (client as { lockedWait?: unknown }).lockedWait : undefined
    if (!lockedWait || typeof lockedWait !== "object" || Array.isArray(lockedWait)) throw new Error("wait_invalid")
    const wait = lockedWait as Record<string, unknown>
    if (wait.id !== scope.waitId || wait.userId !== scope.userId || wait.sessionId !== scope.sessionId
      || wait.turnId !== rootOwner.turnId || wait.rootTaskId !== rootOwner.rootTaskId
      || wait.idempotencyKey !== wait.id || wait.stepId !== wait.waitStepId || wait.protocolVersion !== 1) throw new Error("wait_invalid")
    return {
      session: { id: scope.sessionId, userId: scope.userId, status: "running" },
      turn: { id: wait.turnId, userId: scope.userId, sessionId: scope.sessionId, rootTaskId: wait.rootTaskId,
        status: "waiting_for_dependency" },
      root: { id: wait.rootTaskId, sessionId: scope.sessionId, turnId: wait.turnId, rootTaskId: wait.rootTaskId,
        parentTaskId: null, role: "orchestrator", taskType: "root", status: "waiting", attemptCount: 1 },
      wait,
    }
  },
  validateRootBudgetWaitAnchor: async () => true,
  hasExactRootBudgetWaitBinding: async () => true,
  outcomeFromRootBudgetWaitRow: () => ({}),
}))
import { TASK_GRAPH_NATIVE_METADATA_VERSION } from "../subagents/task-graph-native-state.js"
import { TASK_GRAPH_SNAPSHOT_VERSION } from "../subagents/task-graph-snapshot.js"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, readRootStepReservations } from "./turn-engine-root-step-reservations.js"

const rootOwner = { kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1" }
const snapshot = { schemaVersion: "agent-harness.v2.task-graph", nodes: [] }

function client(options: {
  budgetSnapshot?: unknown; turnBudgetSnapshot?: unknown; invalidSteps?: string; invalidTasks?: string
  invalidTerminalFenceRows?: string; usedSteps?: string; childReservations?: string
  currentTaskRows?: string; currentReservation?: string; item?: unknown; event?: unknown; previousEvent?: unknown; stepsAfterPlan?: string
  activeTaskRows?: string; totalTaskRows?: string; wait?: unknown
  waitableTargetRoots?: string
} = {}) {
  const itemId = taskGraphItemId(rootOwner.rootTaskId)
  const waitRow = options.wait && typeof options.wait === "object" && !Array.isArray(options.wait)
    ? options.wait as Record<string, unknown> : null
  const rootBudgetSnapshot = options.budgetSnapshot ?? { limits: { maxSteps: 4 } }
  const turnBudgetSnapshot = options.turnBudgetSnapshot ?? options.budgetSnapshot ?? { limits: { maxSteps: 4 } }
  const planPayload = {
    kind: "proposal", fingerprint: "a".repeat(64), revision: 1,
    receipt: { status: "accepted", revision: 1, nodes: [], readyTaskIds: [] },
    item: { schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: itemId, sessionId: rootOwner.sessionId,
      turnId: rootOwner.turnId, stepId: "root-step-1", taskId: rootOwner.rootTaskId, type: "task_graph", revision: 1, content: snapshot },
  }
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql.includes("current_setting('transaction_isolation')")) return { rows: [{ isolation: "read committed" }] }
    if (sql.includes('root."budgetSnapshot"')) return { rows: [{ id: rootOwner.rootTaskId, rootTaskId: rootOwner.rootTaskId,
      parentTaskId: null, turnRootTaskId: rootOwner.rootTaskId,
      rootBudgetSnapshot, turnBudgetSnapshot }] }
    if (sql.includes('AS "invalidRows"') && sql.includes('FROM "agent_steps"')) return { rows: [{ invalidRows: options.invalidSteps ?? "0" }] }
    if (sql.includes('AS "invalidRows"') && sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ invalidRows: options.invalidTasks ?? "0" }] }
    if (sql.includes('AS "usedSteps"')) return { rows: [{ usedSteps: options.usedSteps ?? "2" }] }
    if (sql.includes('AS "reservations"')) return { rows: [{ reservations: options.childReservations ?? "0",
      currentTaskRows: options.currentTaskRows ?? "0", currentReservation: options.currentReservation ?? "0",
      invalidStatusRows: "0", invalidAttemptRows: "0", invalidParentRows: "0", invalidPausedRows: "0",
      invalidTerminalFenceRows: options.invalidTerminalFenceRows ?? "0", activeTaskRows: options.activeTaskRows ?? "0",
      totalTaskRows: options.totalTaskRows ?? "0" }] }
    if (sql.includes('WITH RECURSIVE "waitableTree"')) return { rows: [{ waitableTargetRoots: options.waitableTargetRoots ?? "0" }] }
    if (sql.includes('FROM "agent_items" AS item')) return { rows: options.item === undefined ? [] : [options.item] }
    if (sql.includes('FROM "agent_events" AS event')) return { rows: [options.event, options.previousEvent].filter(value => value !== undefined) }
    if (sql.includes('FROM "agent_root_budget_waits" AS wait')) {
      if (!values || values.length !== 9) throw new Error("unexpected Root Wait query parameters")
      const exact = waitRow && values[0] === waitRow.userId && values[1] === waitRow.sessionId
        && values[2] === waitRow.turnId && values[3] === waitRow.rootTaskId && values[4] === waitRow.anchorKind
        && values[5] === waitRow.anchorReceiptEventId && values[6] === waitRow.anchorStepId
        && values[7] === waitRow.anchorStepOrdinal && values[8] === waitRow.anchorRevision
      return { rows: exact ? [options.wait] : [] }
    }
    if (sql.includes('FROM "agent_steps"') && sql.includes("FOR SHARE")) {
      if (!values || values.length !== 3 || !waitRow || values[0] !== waitRow.stepId
        || values[1] !== waitRow.sessionId || values[2] !== waitRow.turnId)
        throw new Error("unexpected Root Wait Step lock query")
      return { rows: [{ id: waitRow.waitStepId, taskId: waitRow.waitStepTaskId, attempt: waitRow.waitStepAttempt,
        ordinal: waitRow.waitStepOrdinal, status: waitRow.waitStepStatus }] }
    }
    if (sql.includes('FROM "agent_root_budget_wait_bindings"')) {
      if (!values || values.length !== 5 || !waitRow || values[0] !== waitRow.id || values[1] !== waitRow.userId || values[2] !== waitRow.sessionId
        || values[3] !== waitRow.turnId || values[4] !== waitRow.rootTaskId) throw new Error("unexpected Root Wait binding query")
      return { rows: [] }
    }
    if (sql.includes('FROM "agent_steps"') && String(values?.[0]).startsWith("root-budget-evaluate:")) return { rows: [] }
    if (sql.includes('FROM "agent_steps"') && String(values?.[0]).startsWith("root-budget-wake:")) {
      const candidateId = waitRow && typeof waitRow.id === "string" ? rootBudgetWaitCandidateStepId(waitRow.id) : null
      if (!values || values.length !== 3 || !waitRow || values[0] !== candidateId
        || values[1] !== waitRow.sessionId || values[2] !== waitRow.turnId)
        throw new Error("unexpected Root Wait candidate query")
      return { rows: [] }
    }
    if (sql.includes('AS "stepsAfterPlan"')) return { rows: [{ stepsAfterPlan: options.stepsAfterPlan ?? "0" }] }
    throw new Error(`unexpected SQL: ${sql}`)
  })
  const event = {
    id: "plan-event-1", sequence: "1", itemId, taskId: rootOwner.rootTaskId, type: "item.started", actor: "orchestrator",
    causationId: "root-step-1", idempotencyKey: "plan-key-1", payload: planPayload,
    anchorStepId: "root-step-1", anchorTaskId: rootOwner.rootTaskId, anchorAttempt: 1, anchorOrdinal: 0,
  }
  const currentItem = { id: itemId, taskId: rootOwner.rootTaskId, type: "task_graph", revision: 1, content: snapshot }
  return { query, event, currentItem, lockedWait: options.wait }
}

function nativeEvent(sequence: string, revision = 1, previousNodes: readonly Record<string, unknown>[] = []) {
  const itemId = taskGraphItemId(rootOwner.rootTaskId), childTaskId = `child-${revision}`
  const fingerprint = String(revision).repeat(64), operationId = `native-${String(revision).repeat(48)}`
  const nodeKey = `native-node-${revision}`, metadata = {
    schemaVersion: TASK_GRAPH_NATIVE_METADATA_VERSION, operationKind: "spawn", operationId,
    requestFingerprint: fingerprint, callerTaskId: rootOwner.rootTaskId, role: "scout", taskType: "research",
    contextDigest: "e".repeat(64), contextBytes: 0,
  }
  const node = { key: nodeKey, templateId: "native", goal: "Find jobs", successCriteria: ["Return matching jobs"],
    dependsOn: [], depth: 1, taskId: childTaskId, verificationDisposition: "legacy_unverified", nativeDelegation: metadata }
  const content = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [...previousNodes, node] }
  const item = { schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: itemId, sessionId: rootOwner.sessionId,
    turnId: rootOwner.turnId, stepId: "root-step-1", taskId: rootOwner.rootTaskId, type: "task_graph", revision, content }
  const event = {
    id: `native-event-${sequence}`, sequence, itemId, taskId: rootOwner.rootTaskId,
    type: revision === 1 ? "item.started" : "item.delta", actor: "orchestrator", causationId: "root-step-1",
    idempotencyKey: `${itemId}:native:${"c".repeat(64)}`,
    payload: { kind: "native_command", requestFingerprint: fingerprint, revision, content,
      receipt: { status: "accepted", replay: false, operationId, requestFingerprint: fingerprint, graphRevision: revision,
        nodeKey, dispatchDisposition: "pending", child: { taskId: childTaskId, rootTaskId: rootOwner.rootTaskId,
          parentTaskId: rootOwner.rootTaskId, path: `/${rootOwner.rootTaskId}/${childTaskId}`, depth: 1,
          role: "scout", taskType: "research", status: "queued" } }, item },
    anchorStepId: "root-step-1", anchorTaskId: rootOwner.rootTaskId, anchorAttempt: 1, anchorOrdinal: 0,
  }
  return { event, item: { id: itemId, taskId: rootOwner.rootTaskId, type: "task_graph", revision, content }, node }
}

describe("shared Root and child Step reservation projection", () => {
  it("keeps exact family usage separate from root-local ordinal and defaults only an absent limit", async () => {
    const db = client({ budgetSnapshot: {}, usedSteps: "3" })
    const result = await readRootStepReservations(db as never, rootOwner)
    expect(result).toEqual({ stepLimit: 32, usedSteps: 3, childFirstSteps: 0, rootWaitableTargetRoots: 0, currentChildFirstStep: false,
      rootContinuations: 0, rootContinuationPhase: "none", rootRemaining: 29 })
    expect(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV).toBe("AGENT_ROOT_CHILD_SHARED_STEP_BUDGET_ENABLED")
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes('COUNT(*)::text AS "usedSteps"'))).toBe(true)
  })

  it("reserves the next child first Step and resets only from a valid Plan receipt anchor", async () => {
    const db = client({ childReservations: "2", currentTaskRows: "1", currentReservation: "1", totalTaskRows: "2",
      activeTaskRows: "2", waitableTargetRoots: "2", item: client().currentItem, event: client().event, stepsAfterPlan: "1" })
    const result = await readRootStepReservations(db as never, { ...rootOwner, kind: "task", taskId: "child-1" })
    expect(result).toEqual({ stepLimit: 4, usedSteps: 2, childFirstSteps: 2, rootWaitableTargetRoots: 2, currentChildFirstStep: true,
      rootContinuations: 2, rootContinuationPhase: "wait_and_wake", rootRemaining: 0,
      continuationAnchor: { kind: "task_graph", receiptEventId: "plan-event-1", stepId: "root-step-1", stepOrdinal: 0, revision: 1 } })
  })

  it("keeps the wait-and-wake pair through arbitrary Root steps and spends one only on a durable Wait Step", async () => {
    const first = nativeEvent("1"), latest = nativeEvent("2", 2, [first.node])
    const db = client({ item: latest.item, event: latest.event, previousEvent: first.event, usedSteps: "1", childReservations: "1",
      totalTaskRows: "1", activeTaskRows: "1", waitableTargetRoots: "1" })
    const admitted = await readRootStepReservations(db as never, rootOwner)
    expect(admitted).toMatchObject({ usedSteps: 1, childFirstSteps: 1, rootContinuations: 2, rootRemaining: 2 })
    const nativeQuery = String(db.query.mock.calls.find(([sql]) => String(sql).includes('FROM "agent_events" AS event'))?.[0])
    expect(nativeQuery).toContain("ORDER BY event.\"sequence\" DESC LIMIT 2")
    expect(nativeQuery).toContain('anchor."id" = event."causationId"')

    const arbitraryStep = client({ item: latest.item, event: latest.event, usedSteps: "2", childReservations: "1",
      totalTaskRows: "1", activeTaskRows: "1", waitableTargetRoots: "1" })
    await expect(readRootStepReservations(arbitraryStep as never, rootOwner)).resolves.toMatchObject({
      usedSteps: 2, rootContinuations: 2, rootRemaining: 1, rootContinuationPhase: "wait_and_wake",
    })
    const wait = { id: "wait-native", userId: rootOwner.userId, sessionId: rootOwner.sessionId, turnId: rootOwner.turnId,
      rootTaskId: rootOwner.rootTaskId, stepId: "root-step-2", idempotencyKey: "wait-native", protocolVersion: 1,
      anchorKind: "native_command", anchorReceiptEventId: "native-event-2", anchorStepId: "root-step-1",
      anchorStepOrdinal: 0, anchorRevision: null, targetTaskIds: ["child-2"], status: "waiting", consumedAt: null,
      waitStepId: "root-step-2", waitStepTaskId: rootOwner.rootTaskId, waitStepAttempt: 1,
      waitStepOrdinal: 1, waitStepStatus: "waiting_for_dependency" }
    const afterWaitStep = client({ item: latest.item, event: latest.event, usedSteps: "2", childReservations: "1",
      totalTaskRows: "1", activeTaskRows: "1", waitableTargetRoots: "1", wait })
    await expect(readRootStepReservations(afterWaitStep as never, rootOwner)).resolves.toMatchObject({
      usedSteps: 2, rootContinuations: 1, rootRemaining: 1, rootContinuationPhase: "wait_pending", rootContinuationWaitId: "wait-native",
    })
  })

  it("requires Turn and Root snapshots to resolve the same step ceiling", async () => {
    const equal = client({ budgetSnapshot: { limits: { maxSteps: 6 } }, turnBudgetSnapshot: { limits: { maxSteps: 6 } } })
    await expect(readRootStepReservations(equal as never, rootOwner)).resolves.toMatchObject({ stepLimit: 6 })
    const legacy = client({ budgetSnapshot: {}, turnBudgetSnapshot: {} })
    await expect(readRootStepReservations(legacy as never, rootOwner)).resolves.toMatchObject({ stepLimit: 32 })
    const mismatch = client({ budgetSnapshot: { limits: { maxSteps: 6 } }, turnBudgetSnapshot: { limits: { maxSteps: 7 } } })
    await expect(readRootStepReservations(mismatch as never, rootOwner)).rejects.toThrow("root_step_budget_history_invalid")
  })

  it("fails closed when a zero-Step terminal child lacks the durable no-retry fence", async () => {
    const db = client({ invalidTerminalFenceRows: "1" })
    await expect(readRootStepReservations(db as never, rootOwner)).rejects.toThrow("root_step_budget_history_invalid")
    const childQuery = String(db.query.mock.calls.find(([sql]) => String(sql).includes('AS "reservations"'))?.[0])
    expect(childQuery).toContain('task."completedAt" IS NULL')
    expect(childQuery).toContain('task."leaseOwner" IS NOT NULL')
    expect(childQuery).toContain('task."nextAttemptAt" IS NOT NULL')
  })

  it("rejects nullable foreign Task root lineage instead of letting SQL NULL bypass the family fence", async () => {
    const db = client({ invalidTasks: "1" })
    await expect(readRootStepReservations(db as never, rootOwner)).rejects.toThrow("root_step_budget_history_invalid")
    const lineageQuery = String(db.query.mock.calls.find(([sql]) => String(sql).includes('FROM "sub_agent_tasks" AS task'))?.[0])
    expect(lineageQuery).toContain('task."rootTaskId" IS DISTINCT FROM $3')
  })

  it("rejects a Turn owner whose supplied Root identity differs from its task identity", async () => {
    const db = client()
    await expect(readRootStepReservations(db as never, { ...rootOwner, rootTaskId: "foreign-root" }))
      .rejects.toThrow("root_step_budget_history_invalid")
    expect(db.query).toHaveBeenCalledTimes(1)
  })

  it("rejects a stale repeatable-read projection rather than treating it as current budget state", async () => {
    const db = client()
    db.query.mockImplementation(async (sql: string) => sql.includes("current_setting('transaction_isolation')")
      ? { rows: [{ isolation: "repeatable read" }] } : { rows: [] })
    await expect(readRootStepReservations(db as never, rootOwner)).rejects.toThrow("root_step_budget_history_invalid")
    expect(db.query).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: "orphan or foreign Step row", options: { invalidSteps: "1" } },
    { label: "ambiguous Task parent", options: { invalidTasks: "1" } },
    { label: "explicit malformed maxSteps", options: { budgetSnapshot: { limits: { maxSteps: "4" } } } },
    { label: "mismatched malformed Turn maxSteps", options: { turnBudgetSnapshot: { limits: { maxSteps: "4" } } } },
  ])("fails closed for $label", async ({ options }) => {
    await expect(readRootStepReservations(client(options) as never, rootOwner)).rejects.toThrow("root_step_budget_history_invalid")
  })

  it("fails closed when a TaskGraph item has no valid persisted proposal receipt", async () => {
    const db = client({ item: client().currentItem })
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    try { await expect(readRootStepReservations(db as never, rootOwner)).rejects.toThrow("root_step_budget_history_invalid") }
    finally { vi.unstubAllEnvs() }
  })

  it.each([
    { label: "active legacy child", totalTaskRows: "1", activeTaskRows: "1", waitableTargetRoots: "1" },
    { label: "terminal legacy child", totalTaskRows: "1", activeTaskRows: "0", waitableTargetRoots: "0" },
  ])("fails closed when $label history has no Root TaskGraph/native receipt", async childRows => {
    vi.stubEnv(ROOT_CHILD_STEP_BUDGET_ENABLED_ENV, "true")
    try {
      const db = client(childRows)
      await expect(readRootStepReservations(db as never, rootOwner)).rejects.toThrow("root_step_budget_history_invalid")
      const receiptQuery = String(db.query.mock.calls.find(([sql]) => String(sql).includes('FROM "agent_events" AS event'))?.[0])
      expect(receiptQuery).toContain('event."sessionId" = $1 AND event."turnId" = $2')
      expect(receiptQuery).toContain('event."itemId" = $3 AND event."taskId" = $4')
    } finally { vi.unstubAllEnvs() }
  })

  it("keeps a genuinely empty Root graph on the no-continuation path", async () => {
    const db = client({ totalTaskRows: "0", activeTaskRows: "0", waitableTargetRoots: "0" })
    await expect(readRootStepReservations(db as never, rootOwner)).resolves.toMatchObject({
      rootContinuations: 0, rootContinuationPhase: "none", rootRemaining: 2,
    })
  })

  it("fails closed when a native receipt cannot prove the accepted child and cause scope", async () => {
    const malformed = nativeEvent("1")
    malformed.event.payload.receipt.status = "completed"
    await expect(readRootStepReservations(client({ item: malformed.item, event: malformed.event }) as never, rootOwner))
      .rejects.toThrow("root_step_budget_history_invalid")
  })
})

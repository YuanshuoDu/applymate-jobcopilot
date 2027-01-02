import type pg from "pg"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { readRootTaskHistoryFence, rootTaskHistoryIndexKeys, rootTaskHistoryObjectiveDigest, rootTaskHistoryOrigin, type RootTaskHistoryFenceInput } from "./root-task-history-fence.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { rootBudgetWaitContextInputFromOutcome } from "../subagents/root-budget-wait-model-request.js"

const { readWitness } = vi.hoisted(() => ({ readWitness: vi.fn(async () => ({ eventId: "start-marker", xid8: "50" })) }))
vi.mock("./root-task-history-chronology-witness.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./root-task-history-chronology-witness.js")>()),
  readRootTaskHistoryChronologyWitness: readWitness,
}))

type Row = Record<string, unknown>
type Options = Readonly<{
  turnInput?: unknown
  turnSource?: string
  turnExecutionMode?: string
  rootGoal?: string
  rootCriteria?: readonly string[]
  stepAttempt?: number
  rootAttemptCount?: number
  stepId?: string
  rootWakeRow?: Row
  startRows?: readonly Row[]
  rootStatus?: string
}>

function start(sequence = "20"): Row {
  return {
    id: "start-parent",
    sessionId: "session-1", turnId: "turn-current", taskId: "root-current", itemId: null, sequence,
    type: "turn.started", actor: "orchestrator", correlationId: "turn-current",
    idempotencyKey: "turn:turn-current:event:turn-started", payload: { taskId: "root-current", rootTaskId: "root-current" },
    createdAt: new Date("2026-10-07T12:00:00.000Z"), startEventCount: 1,
  }
}

function fixture(options: Options = {}) {
  const queries: string[] = []
  const client = {
    async query(sql: string) {
      queries.push(sql)
      if (sql.includes('SELECT "id" FROM "agent_sessions"')) return { rows: [{ id: "session-1" }] }
      if (sql.includes('SELECT "id" FROM "agent_turns"')) return { rows: [{ id: "turn-current" }] }
      if (sql.includes("FOR UPDATE OF task")) return { rows: [{
        id: "root-current", userId: "user-1", sessionId: "session-1", turnId: "turn-current", rootTaskId: "root-current",
        parentTaskId: null, role: "orchestrator", taskType: "root", status: options.rootStatus ?? "running",
        leaseOwner: "worker", attemptCount: options.rootAttemptCount ?? 2, interruptRequestedAt: null,
        goal: options.rootGoal ?? "Plan a role", successCriteria: options.rootCriteria ?? ["Compare roles"],
      }] }
      if (sql.includes('FROM "agent_root_budget_waits" AS wait')) return { rows: options.rootWakeRow ? [options.rootWakeRow] : [] }
      if (sql.includes('SELECT "id" FROM "agent_steps"')) return { rows: options.stepAttempt === 2 ? [] : [{ id: options.stepId ?? "step-current" }] }
      if (sql.includes("WITH wall_clock")) return { rows: [{ turnLeaseValid: true, parentLeaseValid: true }] }
      if (sql.includes('SELECT "id", "sessionId", "turnId", "taskId", "attempt", "status"')) return { rows: [{
        id: options.stepId ?? "step-current", sessionId: "session-1", turnId: "turn-current", taskId: "root-current",
        attempt: options.stepAttempt ?? 1, status: "streaming",
      }] }
      if (sql.includes('SELECT "id", "sessionId", "userId", "rootTaskId", "status", "source", "input"')) return { rows: [{
        id: "turn-current", sessionId: "session-1", userId: "user-1", rootTaskId: "root-current", status: "in_progress",
        source: options.turnSource ?? "user", executionMode: options.turnExecutionMode,
        input: options.turnInput ?? { goal: " Plan a role " },
      }] }
      if (sql.includes("event.\"type\" = 'turn.started'")) return { rows: options.startRows ?? [start()] }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
  const input: RootTaskHistoryFenceInput = {
    lease: { turnId: "turn-current", sessionId: "session-1", ownerId: "worker", userId: "user-1", leaseVersion: 3,
      leaseStartedAt: new Date(1), leaseExpiresAt: new Date(10_000) },
    rootTaskId: "root-current", rootAttemptCount: options.rootAttemptCount ?? 2, stepId: options.stepId ?? "step-current", now: new Date(2_000),
  }
  return { client: client as unknown as pg.PoolClient, input, queries }
}

describe("root task history current fence", () => {
  it("accepts only the exact queued Root wake candidate with its durable Wait proof", async () => {
    const outcome = { protocol: "agent.root-budget-wait.v1", waitId: "wait-a", status: "timed_out", errorCode: null,
      deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"], matchedTaskIds: [],
      tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
        pendingDescendantCount: 0, resultSummary: null, failureReason: null }] }
    const rootBudgetWait = rootBudgetWaitContextInputFromOutcome(outcome)!, candidateId = rootBudgetWaitCandidateStepId(rootBudgetWait.waitId)!
    const test = fixture({ stepAttempt: 2, rootAttemptCount: 1, stepId: candidateId, rootWakeRow: { id: rootBudgetWait.waitId,
      userId: "user-1", sessionId: "session-1", turnId: "turn-current", rootTaskId: "root-current", stepId: "wait-step",
      protocolVersion: 1, status: "timed_out", errorCode: null, deadlineAt: new Date(outcome.deadlineAt),
      targetTaskIds: outcome.targetTaskIds, matchedTaskIds: outcome.matchedTaskIds, result: outcome,
      resolvedAt: new Date("2026-09-01T17:00:02.000Z"), suspendedAt: new Date("2026-09-01T16:59:59.000Z"), consumedAt: null,
      waitStepRowId: "wait-step", waitStepTaskId: "root-current", waitStepAttempt: 1, waitStepOrdinal: 2,
      waitStepStatus: "waiting_for_dependency", candidateId, candidateTaskId: "root-current", candidateAttempt: 1,
      candidateOrdinal: 4, candidateStatus: "queued" } })

    await expect(readRootTaskHistoryFence(test.client, { ...test.input, rootBudgetWait })).resolves.toMatchObject({
      currentStartSequence: 20n, objectiveDigest: expect.any(String),
    })
    expect(test.queries.some(sql => sql.includes('FROM "agent_root_budget_waits" AS wait')
      && sql.includes('FOR UPDATE OF wait, wait_step, candidate'))).toBe(true)
  })

  it("locks the live ordinary Root and binds its persisted Turn objective to one canonical start", async () => {
    const test = fixture()

    await expect(readRootTaskHistoryFence(test.client, test.input)).resolves.toEqual({
      currentStartSequence: 20n,
      objectiveDigest: rootTaskHistoryObjectiveDigest({ goal: "Plan a role" }, { goal: "Plan a role", successCriteria: ["Compare roles"] }),
    })
    const index = (part: string) => test.queries.findIndex(sql => sql.includes(part))
    expect(index('SELECT "id" FROM "agent_sessions"')).toBeLessThan(index('SELECT "id" FROM "agent_turns"'))
    expect(index('SELECT "id" FROM "agent_turns"')).toBeLessThan(index("FOR UPDATE OF task"))
    expect(index("FOR UPDATE OF task")).toBeLessThan(index('AND "status"=\'streaming\' FOR UPDATE'))
    expect(index('AND "status"=\'streaming\' FOR UPDATE')).toBeLessThan(index('SELECT "id", "sessionId", "userId", "rootTaskId", "status", "source", "input", "executionMode"'))
    expect(test.queries[test.queries.length - 1]).toContain("turn.started")
  })

  it("does not read history receipts when the persisted Turn and Root objectives conflict", async () => {
    const test = fixture({ turnInput: { goal: "Different objective" } })

    await expect(readRootTaskHistoryFence(test.client, test.input)).resolves.toBeUndefined()
    expect(test.queries.some(sql => sql.includes("turn.started"))).toBe(false)
  })

  it("rejects a current objective whose valid fallback requirement exceeds 2,000 UTF-8 bytes", async () => {
    const goal = `${"€".repeat(833)}a`
    expect(Buffer.byteLength(goal, "utf8")).toBe(2_500)
    const test = fixture({ turnInput: { goal, successCriteria: [] }, rootGoal: goal, rootCriteria: [] })

    await expect(readRootTaskHistoryFence(test.client, test.input)).resolves.toBeUndefined()
    expect(test.queries.some(sql => sql.includes("turn.started"))).toBe(false)
  })

  it("rejects selected-job context when the selection field is present at either input level", async () => {
    for (const turnInput of [
      { goal: "Plan a role", selectedJobPreparation: null },
      { input: { goal: "Plan a role", selectedJobPreparation: "malformed" } },
    ]) {
      const test = fixture({ turnInput })
      await expect(readRootTaskHistoryFence(test.client, test.input)).resolves.toBeUndefined()
      expect(test.queries.some(sql => sql.includes("turn.started"))).toBe(false)
    }
  })

  it("records validated scheduled criteria on the current fence", async () => {
    const test = fixture({
      turnSource: "automation",
      turnInput: { goal: "Plan a role", automationRunMode: "scheduled", scheduledAutomationSnapshot: {
        schemaVersion: "agent-harness.v2.scheduled-automation-snapshot.v1",
        targetRoles: [" Engineer "], targetLocations: ["Dublin"], minScore: 70,
        dailyCap: 10, requireApproval: true, autoApply: false,
      } },
    })

    await expect(readRootTaskHistoryFence(test.client, test.input)).resolves.toMatchObject({
      scheduledAutomationCriteria: { targetRoles: ["Engineer"], targetLocations: ["Dublin"], minScore: 70 },
    })
  })

  it("returns no history fence for a scheduled Turn with a malformed snapshot", async () => {
    const test = fixture({
      turnSource: "automation",
      turnInput: { goal: "Plan a role", automationRunMode: "scheduled", scheduledAutomationSnapshot: {
        schemaVersion: "agent-harness.v2.scheduled-automation-snapshot.v1",
        targetRoles: ["Engineer"], targetLocations: ["Dublin"], minScore: 70,
        dailyCap: 10, requireApproval: true, autoApply: "false",
      } },
    })

    await expect(readRootTaskHistoryFence(test.client, test.input)).resolves.toBeUndefined()
    expect(test.queries.some(sql => sql.includes("turn.started"))).toBe(false)
  })

  it("keeps manual automation history ordinary even if a scheduled snapshot is malformed", async () => {
    const test = fixture({
      turnSource: "automation",
      turnInput: { goal: "Plan a role", automationRunMode: "manual", scheduledAutomationSnapshot: { schemaVersion: "wrong" } },
    })

    const result = await readRootTaskHistoryFence(test.client, test.input)

    expect(result?.scheduledAutomationCriteria).toBeUndefined()
    expect(result?.objectiveDigest).toBe(rootTaskHistoryObjectiveDigest(
      { goal: "Plan a role", automationRunMode: "manual", scheduledAutomationSnapshot: { schemaVersion: "wrong" } },
      { goal: "Plan a role", successCriteria: ["Compare roles"] },
    ))
  })

  it("requires one canonical current Root start receipt", async () => {
    for (const startRows of [[], [start(), { ...start("21"), startEventCount: 2 }], [{ ...start(), actor: "system" }]]) {
      const test = fixture({ startRows })
      await expect(readRootTaskHistoryFence(test.client, test.input)).resolves.toBeUndefined()
    }
  })

  it("rejects a noncanonical current Step attempt or Root status", async () => {
    const retry = fixture({ stepAttempt: 2 })
    await expect(readRootTaskHistoryFence(retry.client, retry.input)).rejects.toMatchObject({ code: "lease_lost" })

    const nonrunning = fixture({ rootStatus: "completed" })
    await expect(readRootTaskHistoryFence(nonrunning.client, nonrunning.input)).rejects.toThrow("root_task_history_current_root_fenced")
  })

  it("derives the cross-session origin and validated start witness from the persisted Turn and receipt", async () => {
    const test = fixture({ turnInput: { goal: " Plan a role ", intent: { kind: "interactive_discovery_shortlist", version: 1 } } })

    await expect(readRootTaskHistoryFence(test.client, { ...test.input, crossSessionRootTaskHistoryEnabled: true })).resolves.toMatchObject({
      currentStartSequence: 20n, currentStartWitness: { eventId: "start-marker", xid8: "50" },
      currentOrigin: JSON.stringify(["user", "interactive_discovery_shortlist", 1]), objectiveDigest: expect.any(String),
    })
    expect(rootTaskHistoryOrigin("user", { goal: "x" })).toBe(JSON.stringify(["user", "none"]))
    expect(rootTaskHistoryOrigin("user", { goal: "x", intent: { kind: "interactive_discovery_shortlist", version: 1, extra: true } })).toBeUndefined()
    const supported = { kind: "interactive_discovery_shortlist", version: 1 }
    expect(rootTaskHistoryOrigin("user", { intent: supported, input: { goal: "x", intent: supported } }))
      .toBe(JSON.stringify(["user", "interactive_discovery_shortlist", 1]))
    expect(rootTaskHistoryOrigin("user", { intent: { kind: "unknown", version: 1 }, input: { goal: "x" } })).toBeUndefined()
    expect(rootTaskHistoryOrigin("user", { intent: supported, input: { goal: "x", intent: { kind: "unknown", version: 1 } } })).toBeUndefined()
  })

  it("derives the explicit Objective origin and index key from the locked canonical Turn", async () => {
    const turnInput = { goal: "Plan a role", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
    const test = fixture({ turnInput, turnExecutionMode: "canonical_task_graph" })
    const fenced = await readRootTaskHistoryFence(test.client, { ...test.input,
      crossSessionRootTaskHistoryEnabled: true, explicitObjectiveHistoryEnabled: true, objectiveHistoryIndexEnabled: true })
    expect(fenced).toMatchObject({ currentStartWitness: { eventId: "start-marker", xid8: "50" },
      currentOrigin: '["user","objective_task_graph_execution",1]', objectiveHistoryIndexCanonicalOriginDigest: expect.any(String) })
    expect(test.queries.find(sql => sql.includes('SELECT "id", "sessionId", "userId", "rootTaskId"'))).toContain('"executionMode"')
    const legacy = fixture({ turnInput, turnExecutionMode: "legacy" })
    await expect(readRootTaskHistoryFence(legacy.client, { ...legacy.input, crossSessionRootTaskHistoryEnabled: true, explicitObjectiveHistoryEnabled: true }))
      .resolves.not.toHaveProperty("currentOrigin")
    await expect(readRootTaskHistoryFence(test.client, { ...test.input, crossSessionRootTaskHistoryEnabled: true }))
      .resolves.not.toHaveProperty("currentOrigin")
  })

  it("derives a separate footprint target origin only for explicit user objective intent v1", async () => {
    const input = { goal: " Plan a role ", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
    const test = fixture({ turnInput: input })
    const fence = await readRootTaskHistoryFence(test.client, {
      ...test.input, crossSessionRootTaskHistoryEnabled: true, searchFootprintReadAllowed: true,
    })
    expect(fence).toMatchObject({
      currentStartSequence: 20n,
      searchFootprintOrigin: '["user","objective_task_graph_execution",1]',
      searchFootprintStartWitness: { eventId: "start-marker", xid8: "50" },
      objectiveDigest: expect.any(String),
    })
    expect(fence).not.toHaveProperty("currentOrigin")
    expect(fence).not.toHaveProperty("currentStartWitness")
    expect(rootTaskHistoryOrigin("user", input)).toBeUndefined()

    const noConsent = await readRootTaskHistoryFence(test.client, { ...test.input, crossSessionRootTaskHistoryEnabled: true })
    expect(noConsent).not.toHaveProperty("searchFootprintOrigin")
    expect(noConsent).not.toHaveProperty("searchFootprintStartWitness")
  })

  it.each([
    ["automation source", "automation", { goal: "Plan a role", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }],
    ["wrong version", "user", { goal: "Plan a role", intent: { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, version: 2 } }],
    ["extra intent field", "user", { goal: "Plan a role", intent: { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, extra: true } }],
    ["mismatched nested copy", "user", { goal: "Plan a role", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      input: { goal: "Plan a role", intent: { kind: "interactive_discovery_shortlist", version: 1 } } }],
  ])("does not create a footprint target for %s", async (_label, turnSource, turnInput) => {
    const test = fixture({ turnSource, turnInput })
    const fence = await readRootTaskHistoryFence(test.client, {
      ...test.input, crossSessionRootTaskHistoryEnabled: true, searchFootprintReadAllowed: true,
    })
    expect(fence).not.toHaveProperty("searchFootprintOrigin")
    expect(fence).not.toHaveProperty("searchFootprintStartWitness")
  })

  it("uses one canonical typed-aware identity for history fences and projection lookup keys", async () => {
    const turnInput = {
      goal: " Plan a role ", intent: { kind: "interactive_discovery_shortlist", version: 1 },
      verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
        requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 3 } }] },
    }
    const test = fixture({ turnInput })
    const legacy = await readRootTaskHistoryFence(test.client, test.input)
    const sameSession = await readRootTaskHistoryFence(test.client, { ...test.input, objectiveHistoryIndexEnabled: true })
    const crossSession = await readRootTaskHistoryFence(test.client, {
      ...test.input, crossSessionRootTaskHistoryEnabled: true, objectiveHistoryIndexEnabled: true,
    })
    const root = { goal: "Plan a role", successCriteria: ["Compare roles"] }
    const objectiveDigest = rootTaskHistoryObjectiveDigest(turnInput, root)
    const canonicalOrigin = rootTaskHistoryOrigin("user", turnInput)
    const expectedCanonicalDigest = createHash("sha256")
      .update(JSON.stringify({ objectiveDigest, canonicalOrigin })).digest("hex")

    expect(legacy?.objectiveDigest).toBe(objectiveDigest)
    expect(sameSession?.objectiveDigest).toBe(objectiveDigest)
    expect(sameSession?.objectiveHistoryIndexObjectiveDigest).toBe(objectiveDigest)
    expect(sameSession?.objectiveHistoryIndexCanonicalOriginDigest).toBeUndefined()
    expect(crossSession?.objectiveDigest).toBe(objectiveDigest)
    expect(crossSession?.objectiveHistoryIndexObjectiveDigest).toBe(objectiveDigest)
    expect(crossSession?.objectiveHistoryIndexCanonicalOriginDigest).toBe(expectedCanonicalDigest)
    expect(rootTaskHistoryIndexKeys("user", turnInput, root, true)?.canonicalOriginDigest).toBe(expectedCanonicalDigest)
  })

  it("makes typed requirement changes part of the identity independent of history mode", async () => {
    const requirement = (minimum: number) => ({ schemaVersion: "agent-harness.v2.objective-requirements.v1", requirements: [
      { id: "candidate-count", check: { kind: "candidate_count_gte", minimum } },
      { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } },
    ] })
    const root = { goal: "Plan a role", successCriteria: ["Compare roles"] }
    const inputFor = (value: unknown) => ({ input: { goal: root.goal, verificationRequirements: value } })
    const full = requirement(3), reordered = { ...full, requirements: [...full.requirements].reverse() }
    const fullDigest = rootTaskHistoryObjectiveDigest(inputFor(full), root)
    expect(rootTaskHistoryObjectiveDigest(inputFor(reordered), root)).toBe(fullDigest)
    expect(rootTaskHistoryObjectiveDigest(inputFor(requirement(4)), root)).not.toBe(fullDigest)
    expect(rootTaskHistoryObjectiveDigest(inputFor({ ...full, requirements: [full.requirements[0]] }), root)).not.toBe(fullDigest)
    expect(rootTaskHistoryObjectiveDigest({ input: { goal: root.goal } }, root)).not.toBe(fullDigest)
    expect(rootTaskHistoryObjectiveDigest(inputFor({ schemaVersion: "bad", requirements: [] }), root)).toBeUndefined()
  })

  it("binds the complete normalized location allowlist into history identity", () => {
    const root = { goal: "Plan a role", successCriteria: ["Compare roles"] }
    const inputFor = (locations: readonly string[]) => ({ input: { goal: root.goal, verificationRequirements: {
      schemaVersion: "agent-harness.v2.objective-requirements.v2",
      requirements: [{ id: "candidate-location", check: { kind: "candidate_location_in", locations } }],
    } } })
    const fullDigest = rootTaskHistoryObjectiveDigest(inputFor(["Dublin", "Berlin"]), root)
    expect(rootTaskHistoryObjectiveDigest(inputFor(["berlin", "dublin"]), root)).toBe(fullDigest)
    expect(rootTaskHistoryObjectiveDigest(inputFor(["Berlin"]), root)).not.toBe(fullDigest)
  })

  it("keeps same-session fencing when cross-session origin or start witness is unavailable", async () => {
    const unknownIntent = fixture({ turnInput: { goal: " Plan a role ", intent: { kind: "unknown", version: 1 } } })
    const unknownFence = await readRootTaskHistoryFence(unknownIntent.client, { ...unknownIntent.input, crossSessionRootTaskHistoryEnabled: true })
    expect(unknownFence).toMatchObject({ currentStartSequence: 20n })
    expect(unknownFence).not.toHaveProperty("currentStartWitness")
    expect(unknownFence).not.toHaveProperty("currentOrigin")

    const malformedTime = fixture({ startRows: [{ ...start(), createdAt: "not-a-date" }] })
    await expect(readRootTaskHistoryFence(malformedTime.client, { ...malformedTime.input, crossSessionRootTaskHistoryEnabled: true }))
      .resolves.toMatchObject({ currentStartWitness: { xid8: "50" } })

    const invalidRequirements = fixture({ turnInput: { goal: " Plan a role ", verificationRequirements: { schemaVersion: "bad", requirements: [] } } })
    await expect(readRootTaskHistoryFence(invalidRequirements.client, { ...invalidRequirements.input, crossSessionRootTaskHistoryEnabled: true })).resolves.toBeUndefined()
    await expect(readRootTaskHistoryFence(invalidRequirements.client, invalidRequirements.input)).resolves.toBeUndefined()
    expect(invalidRequirements.queries.some(sql => sql.includes("turn.started"))).toBe(false)
  })
  it("keeps selected sponsorship country inside exact objective history identity", () => {
    const root = { goal: "Plan a role", successCriteria: ["Compare roles"] }
    const base = { goal: root.goal, successCriteria: root.successCriteria, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
    const target = (countryCode: string) => ({
      schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1",
      countryCode,
    })
    const absent = rootTaskHistoryObjectiveDigest(base, root)
    const ireland = rootTaskHistoryObjectiveDigest({ ...base, sponsorshipTargetCountry: target("IE") }, root)
    const unitedStates = rootTaskHistoryObjectiveDigest({ ...base, sponsorshipTargetCountry: target("US") }, root)
    expect(absent).toBeDefined()
    expect(ireland).not.toBe(absent)
    expect(unitedStates).not.toBe(ireland)
    expect(rootTaskHistoryObjectiveDigest({ ...base, sponsorshipTargetCountry: target("XK") }, root)).toBeUndefined()
  })

})

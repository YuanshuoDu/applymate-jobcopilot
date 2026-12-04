import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import { buildCognitiveAgendaReceipt, COGNITIVE_AGENDA_EVENT_TYPE, COGNITIVE_AGENDA_RECEIPT_SCHEMA_VERSION, COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION,
  cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import type { ContextBlock, StepContext } from "../context/step-context-builder.js"
import { TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID, TASK_GRAPH_OBJECTIVE_PROGRESS_SCHEMA_VERSION } from "../context/task-graph-objective-progress.js"
import { committedAgendaHasNoActiveWork, committedAgendaReceipt, committedModelStart,
  readCommittedAgenda, readInputBoundStepAgenda, readStoredInputBoundStepAgenda, recheckCommittedAgenda } from "./turn-committed-agenda-resume.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const step = { id: "step-b", ordinal: 1, cursor: 9n, inputIds: ["steer-1"] }
const goalDigest = "ab".repeat(32)
const context = { schemaVersion: "agent-harness.v2" as const, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
  stepId: step.id, inputThroughSequence: step.cursor, consumedInputIds: step.inputIds, blocks: [], canonicalJson: "{}", taskGraphRevision: 4 }
function receiptInputAt(goal = goalDigest, planRevision = context.taskGraphRevision, blocks: StepContext["blocks"] = []) {
  const view = { ...context, taskGraphRevision: planRevision, blocks }
  return { scope: context, rootTaskId: scope.rootTaskId, context: view,
    agenda: buildCognitiveActionAgenda(view), objectiveProgressGoalRevision: () => goal,
    inputThroughSequence: step.cursor, consumedInputIds: step.inputIds }
}
function receiptAt(goal = goalDigest) {
  const receipt = buildCognitiveAgendaStepReceipt(receiptInputAt(goal))
  if (!receipt) throw new Error("Committed agenda test receipt unavailable")
  return receipt
}
function progressBlock(requirementCount: number, status: "active" | "failed" = "active"): ContextBlock {
  return { id: `observation:${TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID}`, layer: "tool_observation",
    role: "data", trust: "external_untrusted", source: "tool_or_subagent", content: {
      schemaVersion: TASK_GRAPH_OBJECTIVE_PROGRESS_SCHEMA_VERSION, advisory: true, revision: 4,
      requirements: Array.from({ length: requirementCount }, (_, index) => ({
        id: `location-${index}`, kind: "candidate_location_in", status,
        locations: Array.from({ length: 8 }, (_, location) => `city-${index}-${location}-${"x".repeat(35)}`),
      })),
    } }
}
const receipt = receiptAt()
const agenda = { ...scope, id: "agenda-b", type: COGNITIVE_AGENDA_EVENT_TYPE, taskId: scope.rootTaskId,
  actor: "orchestrator", itemId: null, correlationId: step.id, causationId: "start-b", sequence: "10",
  idempotencyKey: "turn:turn:event:" + cognitiveAgendaReceiptIdempotencyKey(step.id), payload: receipt }
const modelStart = { ...agenda, id: "model-start-b", type: "model.started", causationId: agenda.id, sequence: "11",
  idempotencyKey: "turn:turn:event:model-started:" + step.id, payload: { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId } }

function fakeRows(rows: readonly unknown[]) {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("private committed Root agenda evidence", () => {
  it("rebinds the exact stored agenda and rejects a different committed content or causal event", async () => {
    const saved = readCommittedAgenda([agenda], scope, step)!
    expect(saved).toMatchObject({ eventId: agenda.id, startEventId: agenda.causationId, sequence: 10n })
    const { client, query } = fakeRows([agenda])
    await expect(recheckCommittedAgenda(client, scope, step, saved)).resolves.toBe(true)
    expect(query.mock.calls[0]?.[0]).toContain("LIMIT 2")
    expect(query.mock.calls[0]?.[1]).toEqual([scope.sessionId, scope.turnId, scope.userId, step.id, agenda.idempotencyKey])
    expect(query.mock.calls[0]?.[0]).not.toMatch(/event\."taskId"\s+(?:IS|=)/)
    expect(query.mock.calls[0]?.[0]).toContain(`event."payload"->>'stepId' = $4`)
    expect(query.mock.calls[0]?.[0]).toContain(`event."payload"->'payload'->>'stepId' = $4`)
    await expect(recheckCommittedAgenda(fakeRows([{ ...agenda, payload: receiptAt("cd".repeat(32)) }]).client, scope, step, saved)).resolves.toBe(false)
    await expect(recheckCommittedAgenda(fakeRows([{ ...agenda, causationId: "wrong-cause" }]).client, scope, step, saved)).resolves.toBe(false)
    await expect(recheckCommittedAgenda(fakeRows([{ ...agenda, taskId: "wrong-root" }]).client, scope, step, saved)).resolves.toBe(false)
    await expect(recheckCommittedAgenda(fakeRows([agenda, { ...agenda, id: "competing", taskId: "wrong-root" }]).client, scope, step, saved)).resolves.toBe(false)
    await expect(recheckCommittedAgenda(fakeRows([agenda, { ...agenda, id: "competing", correlationId: "other",
      idempotencyKey: "other", payload: { stepId: step.id, payload: { stepId: "other" } } }]).client, scope, step, saved)).resolves.toBe(false)
  })

  it("only lets the input-bound reader admit a v1 receipt with the exact Step cursor and input IDs", async () => {
    const legacy = buildCognitiveAgendaReceipt({ ...context, agenda: buildCognitiveActionAgenda(context),
      inputThroughSequence: step.cursor, consumedInputIds: step.inputIds })
    expect(legacy?.schemaVersion).toBe("agent-harness.cognitive-agenda-receipt.v1")
    const event = { ...agenda, payload: legacy }
    const { client } = fakeRows([event])
    expect(readCommittedAgenda([event], scope, step)).toBeNull()
    const bound = await readStoredInputBoundStepAgenda(client, scope, step)
    expect(bound).toMatchObject({ eventId: event.id, startEventId: event.causationId })
    await expect(recheckCommittedAgenda(client, scope, step, bound!)).resolves.toBe(true)
    const noFence = buildCognitiveAgendaReceipt({ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId: step.id,
      agenda: buildCognitiveActionAgenda(context) })
    expect(readInputBoundStepAgenda([{ ...event, payload: noFence }], scope, step)).toBeNull()
    expect(readInputBoundStepAgenda([event], scope, { ...step, cursor: 8n })).toBeNull()
    expect(readInputBoundStepAgenda([event], scope, { ...step, inputIds: ["wrong"] })).toBeNull()
    expect(readInputBoundStepAgenda([event, { ...event, id: "duplicate" }], scope, step)).toBeNull()
  })

  it.each([
    [{ ...agenda, actor: "user" }],
    [{ ...agenda, userId: "foreign-owner" }],
    [{ ...agenda, causationId: null }],
    [{ ...agenda, payload: { ...receipt, resumeFence: { inputThroughSequence: "8", consumedInputIds: step.inputIds } } }],
    [{ ...agenda, taskId: "another-root" }],
    [agenda, { ...agenda, id: "competing-agenda", correlationId: "another-step" }],
  ])("rejects malformed, foreign or ambiguous agenda evidence", (...events) => {
    expect(readCommittedAgenda(events, scope, step)).toBeNull()
  })

  it("distinguishes actual model admission from a conflicting admission-shaped row", () => {
    expect(committedModelStart([agenda], scope, step.id)).toBe("absent")
    expect(committedModelStart([agenda, modelStart], scope, step.id)).toBe("started")
    expect(committedModelStart([modelStart, { ...modelStart, id: "second-start" }], scope, step.id)).toBe("conflict")
    expect(committedModelStart([{ ...modelStart, correlationId: "wrong-step" }], scope, step.id)).toBe("conflict")
    expect(committedModelStart([{ ...modelStart, payload: { ...modelStart.payload, taskId: "wrong-root" } }], scope, step.id)).toBe("conflict")
    expect(committedModelStart([{ ...modelStart, correlationId: "wrong", idempotencyKey: "wrong",
      payload: { stepId: step.id } }], scope, step.id)).toBe("conflict")
    expect(committedModelStart([{ ...modelStart, correlationId: "wrong", idempotencyKey: "wrong",
      payload: { payload: { stepId: step.id } } }], scope, step.id)).toBe("conflict")
  })

  it("returns the stored receipt only while the rebuilt context matches the goal and plan", () => {
    const saved = readCommittedAgenda([agenda], scope, step)!
    expect(committedAgendaReceipt(saved, receiptInputAt())).toEqual(receipt)
    expect(committedAgendaReceipt(saved, receiptInputAt("cd".repeat(32)))).toBeNull()
    expect(committedAgendaReceipt(saved, receiptInputAt(goalDigest, 5))).toBeNull()
  })

  it.each([1, 8])("recovers the exact historical v2 receipt when the current packet has %s requirements", requirementCount => {
    const saved = readCommittedAgenda([agenda], scope, step)!
    const input = receiptInputAt(goalDigest, 4, [progressBlock(requirementCount)])
    expect(buildCognitiveAgendaStepReceipt(input)?.schemaVersion).toBe(requirementCount === 1
      ? COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION : COGNITIVE_AGENDA_RECEIPT_SCHEMA_VERSION)
    expect(committedAgendaReceipt(saved, input)).toEqual(receipt)
  })

  it("preserves an exact historical first Step with no plan and unknown progress", () => {
    const { taskGraphRevision: _revision, ...withoutPlan } = context
    const input = {
      ...receiptInputAt(),
      context: { ...withoutPlan, blocks: [{ ...progressBlock(1), content: {
        schemaVersion: TASK_GRAPH_OBJECTIVE_PROGRESS_SCHEMA_VERSION, advisory: true, revision: null,
        requirements: [{ id: "location-0", kind: "candidate_location_in", locations: ["berlin"], status: "unknown" }],
      } }] },
      agenda: buildCognitiveActionAgenda(withoutPlan),
    }
    const historical = buildCognitiveAgendaStepReceipt({ ...input, context: withoutPlan })
    expect(historical).toMatchObject({ schemaVersion: COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION,
      planRevision: null, objectiveProgressSnapshot: null })
    const saved = readCommittedAgenda([{ ...agenda, payload: historical }], scope, step)!
    expect(committedAgendaReceipt(saved, input)).toEqual(historical)
  })

  it.each(["malformed", "duplicate", "foreign source", "rewound checkpoint", "changed context inputs", "unavailable graph"] as const)(
    "rejects a historical v2 receipt when current evidence is %s", condition => {
      const saved = readCommittedAgenda([agenda], scope, step)!
      const block = progressBlock(1)
      const blocks = condition === "malformed" ? [{ ...block, content: { invalid: true } }]
        : condition === "duplicate" ? [block, block]
          : condition === "foreign source" ? [{ ...block, source: "user_input" }]
            : condition === "unavailable graph" ? [{ ...block, content: {
              schemaVersion: TASK_GRAPH_OBJECTIVE_PROGRESS_SCHEMA_VERSION, advisory: true, revision: null,
              requirements: [{ id: "location-0", kind: "candidate_location_in", locations: ["berlin"], status: "unknown" }],
            } }] : [block]
      const original = receiptInputAt(goalDigest, 4, blocks)
      const input = condition === "rewound checkpoint" ? {
        ...original, context: { ...original.context, inputThroughSequence: 8n },
      } : condition === "changed context inputs" ? {
        ...original, context: { ...original.context, consumedInputIds: ["other-input"] },
      } : original
      expect(committedAgendaReceipt(saved, input)).toBeNull()
    },
  )

  it("rejects a changed historical Goal, input checkpoint, base agenda, or current progress evidence", () => {
    const saved = readCommittedAgenda([agenda], scope, step)!
    const input = receiptInputAt(goalDigest, 4, [progressBlock(1)])
    expect(committedAgendaReceipt(saved, { ...input, objectiveProgressGoalRevision: () => "cd".repeat(32) })).toBeNull()
    expect(committedAgendaReceipt(saved, { ...input, inputThroughSequence: 10n })).toBeNull()
    expect(committedAgendaReceipt(saved, { ...input, consumedInputIds: ["other-input"] })).toBeNull()
    const changedAgenda = { ...input.agenda, signals: { ...input.agenda.signals, unresolved: { count: 1, ids: ["other-task"] } } }
    expect(committedAgendaReceipt(saved, { ...input, agenda: changedAgenda })).toBeNull()
    const stale = receiptInputAt(goalDigest, 3, input.context.blocks)
    expect(buildCognitiveAgendaStepReceipt(stale)).toBeNull()
    expect(committedAgendaReceipt(saved, stale)).toBeNull()
    expect(committedAgendaReceipt({ ...saved, receiptJson: "{" }, input)).toBeNull()
  })

  it("rejects a current receipt if any canonical committed field differs", () => {
    const input = receiptInputAt(goalDigest, 4, [progressBlock(1)])
    const current = buildCognitiveAgendaStepReceipt(input)!
    const altered = { ...current, nextAction: current.nextAction === "await_children" ? "continue_turn" : "await_children" }
    const saved = readCommittedAgenda([{ ...agenda, payload: altered }], scope, step)
    expect(saved).not.toBeNull()
    expect(committedAgendaReceipt(saved!, input)).toBeNull()
  })

  it("matches an exact current progress receipt and rejects changed or missing private progress", () => {
    const input = receiptInputAt(goalDigest, 4, [progressBlock(1)])
    const current = buildCognitiveAgendaStepReceipt(input)
    expect(current).toMatchObject({ schemaVersion: COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION,
      objectiveProgressSnapshot: { requirements: [{ status: "active" }] } })
    const saved = readCommittedAgenda([{ ...agenda, payload: current }], scope, step)!
    expect(committedAgendaReceipt(saved, input)).toEqual(current)
    expect(committedAgendaReceipt(saved, receiptInputAt(goalDigest, 4, [progressBlock(1, "failed")]))).toBeNull()
    expect(committedAgendaReceipt(saved, receiptInputAt())).toBeNull()
  })

  it.each([
    { rows: [{ pendingApproval: false, pendingWait: false }], expected: true },
    { rows: [{ pendingApproval: true, pendingWait: false }], expected: false },
    { rows: [{ pendingApproval: false, pendingWait: true }], expected: false },
    { rows: [{ pendingApproval: "false", pendingWait: false }], expected: false },
    { rows: [], expected: false },
  ])("requires the exact closed pending approval and Wait projection", async ({ rows, expected }) => {
    const { client, query } = fakeRows(rows)
    await expect(committedAgendaHasNoActiveWork(client, scope)).resolves.toBe(expected)
    expect(query.mock.calls[0]?.[1]).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId])
  })

})

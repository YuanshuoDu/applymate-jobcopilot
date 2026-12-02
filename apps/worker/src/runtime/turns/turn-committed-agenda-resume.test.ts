import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import { buildCognitiveAgendaReceipt, COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import { committedAgendaHasNoActiveWork, committedAgendaReceipt, committedModelStart,
  readCommittedAgenda, readInputBoundStepAgenda, readStoredInputBoundStepAgenda, recheckCommittedAgenda } from "./turn-committed-agenda-resume.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const step = { id: "step-b", ordinal: 1, cursor: 9n, inputIds: ["steer-1"] }
const goalDigest = "ab".repeat(32)
const context = { schemaVersion: "agent-harness.v2" as const, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
  stepId: step.id, inputThroughSequence: step.cursor, consumedInputIds: step.inputIds, blocks: [], canonicalJson: "{}", taskGraphRevision: 4 }
function receiptAt(goal = goalDigest, planRevision = context.taskGraphRevision) {
  const view = { ...context, taskGraphRevision: planRevision }
  const receipt = buildCognitiveAgendaStepReceipt({ scope: context, rootTaskId: scope.rootTaskId, context: view,
    agenda: buildCognitiveActionAgenda(view), objectiveProgressGoalRevision: () => goal,
    inputThroughSequence: step.cursor, consumedInputIds: step.inputIds })
  if (!receipt) throw new Error("Committed agenda test receipt unavailable")
  return receipt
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
    expect(query.mock.calls[0]?.[1]).toEqual([scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, step.id, agenda.idempotencyKey])
    await expect(recheckCommittedAgenda(fakeRows([{ ...agenda, payload: receiptAt("cd".repeat(32)) }]).client, scope, step, saved)).resolves.toBe(false)
    await expect(recheckCommittedAgenda(fakeRows([{ ...agenda, causationId: "wrong-cause" }]).client, scope, step, saved)).resolves.toBe(false)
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
  })

  it("returns the stored receipt only while the rebuilt context matches the goal and plan", () => {
    const saved = readCommittedAgenda([agenda], scope, step)!
    expect(committedAgendaReceipt(saved, receipt, context)).toEqual(receipt)
    expect(committedAgendaReceipt(saved, receiptAt("cd".repeat(32)), context)).toBeNull()
    expect(committedAgendaReceipt(saved, receiptAt(goalDigest, 5), context)).toBeNull()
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

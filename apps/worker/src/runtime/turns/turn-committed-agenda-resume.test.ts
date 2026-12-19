import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import { buildCognitiveAgendaReceipt, COGNITIVE_AGENDA_EVENT_TYPE, COGNITIVE_AGENDA_RECEIPT_SCHEMA_VERSION, COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION,
  cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import type { ContextBlock, StepContext } from "../context/step-context-builder.js"
import { TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID, TASK_GRAPH_OBJECTIVE_PROGRESS_SCHEMA_VERSION } from "../context/task-graph-objective-progress.js"
import { admitCommittedAgendaModelStart, admitPreAgendaStep, prepareCommittedAgendaStep, committedAgendaHasNoActiveWork, committedAgendaReceipt, committedModelStart,
  readCommittedAgenda, readInputBoundStepAgenda, readStoredInputBoundStepAgenda, recheckCommittedAgenda,
  resolveCommittedAgendaRetirement, revokeCommittedAgendaProof } from "./turn-committed-agenda-resume.js"

const graphScopeLockMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({})))
vi.mock("../subagents/task-graph-pg-state.js", () => ({ lockTaskGraphScope: graphScopeLockMock }))
const predecessorMock = vi.hoisted(() => vi.fn())
vi.mock("./turn-committed-agenda-supersession.js", async importOriginal => ({
  ...await importOriginal<typeof import("./turn-committed-agenda-supersession.js")>(), readStoredAgendaPredecessor: predecessorMock,
}))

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

describe("committed agenda private reopening proof", () => {
  const owner = { kind: "turn" as const, ...scope, taskId: scope.rootTaskId, ownerId: "worker", leaseVersion: 4, leaseExpiresAt: new Date(500000) }
  const resumeScope = { ...scope, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion, clientMessageId: "objective-start" }
  const profile = { provider: "fixture", model: "fixture-model" }
  const stepRow = { ...step, taskId: scope.rootTaskId, status: "streaming", attempt: 1,
    inputThroughSequence: step.cursor.toString(), consumedInputIds: step.inputIds }
  const started = { ...agenda, id: "start-b", type: "step.started", sequence: "8",
    idempotencyKey: `turn:${scope.turnId}:event:step-started:${step.id}`,
    payload: { stepId: step.id, taskId: scope.rootTaskId, ordinal: step.ordinal }, modelProfileSnapshot: profile }
  const input = { id: step.inputIds[0], userId: scope.userId, sessionId: scope.sessionId, targetTurnId: scope.turnId,
    delivery: "follow_up", status: "consumed", consumedByStepId: step.id, liveConsumption: true, cancelledAt: null,
    acceptedSequence: step.cursor.toString(), clientMessageId: resumeScope.clientMessageId, acceptedUserMessage: true,
    originalContentMatches: true, acceptedPayload: { clientMessageId: resumeScope.clientMessageId, delivery: "follow_up",
      disposition: "started", inputId: step.inputIds[0], source: "user" } }
  function acceptedSteer(id: string, eventId = `${id}-event`, itemId = `${id}-item`, sequence = "10") {
    const clientMessageId = `${id}-command`
    return { ...input, id, delivery: "steer", status: "accepted", consumedByStepId: null, consumedAt: null,
      liveConsumption: false, acceptedSequence: sequence, clientMessageId, acceptedEventId: eventId, acceptedItemId: itemId,
      acceptedPayload: { clientMessageId, delivery: "steer", disposition: "steered", inputId: id, source: "user" } }
  }
  function clientWithModel(modelRows: readonly unknown[] = [], consumedInput: Record<string, unknown> = input, steerRows: readonly unknown[] = []) {
    const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
      if (sql.includes("event.\"type\" = 'model.started'")) return { rows: modelRows }
      if (sql.includes('event."type" = \'cognitive.agenda\'')) return { rows: [agenda] }
      if (sql.includes('FROM "agent_steps" AS step JOIN "agent_events" AS started'))
        return { rows: values?.[15] === null ? [started] : [] }
      if (sql.includes('FROM "agent_approvals"')) return { rows: [{ pendingApproval: false, pendingWait: false }] }
      if (sql.includes('FROM "agent_inputs" AS input')) return { rows: sql.includes("input.\"delivery\" = 'steer'") ? steerRows : [consumedInput] }
      throw new Error("unexpected proof query")
    })
    return { client: { query } as unknown as Pick<pg.PoolClient, "query">, query }
  }
  it("reports a closed reason when the latest persisted Step cannot form a recovery proof", async () => {
    const report = vi.fn()
    await expect(prepareCommittedAgendaStep(clientWithModel().client, resumeScope, [], receipt, report)).resolves.toBeNull()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith("step_snapshot_invalid")
  })
  it("keeps proof unusable until activation and makes both handoffs one-shot", async () => {
    graphScopeLockMock.mockClear()
    const { client } = clientWithModel()
    const staged = await prepareCommittedAgendaStep(client, resumeScope, [stepRow], receipt)
    expect(staged).not.toBeNull()
    expect(graphScopeLockMock.mock.calls.map(call => call[3])).toEqual([
      { allowExpiredPriorRootLease: true }, { allowExpiredPriorRootLease: true },
    ])
    expect(await admitPreAgendaStep(client, staged!.proof, owner, profile)).toBe(false)
    staged!.afterCommit()
    const admitted = await admitPreAgendaStep(client, staged!.proof, owner, profile)
    expect(admitted).not.toBe(false)
    expect(graphScopeLockMock.mock.calls.at(-1)?.[3]).toBeUndefined()
    expect(await admitPreAgendaStep(client, staged!.proof, owner, profile)).toBe(false)
    const event = { owner, id: "event", type: "model.started", itemId: null, correlationId: step.id,
      causationId: agenda.id, idempotencyKey: modelStart.idempotencyKey, payload: modelStart.payload }
    await expect(admitCommittedAgendaModelStart(client, staged!.proof, event)).rejects.toThrow()
    if (admitted) admitted.afterCommit()
    await expect(admitCommittedAgendaModelStart(client, staged!.proof, event)).resolves.toBeUndefined()
    if (admitted) admitted.afterCommit()
    await expect(admitCommittedAgendaModelStart(client, staged!.proof, event)).rejects.toThrow()
  })
  it("captures a pre-reopen steer for retirement without admitting the old model request", async () => {
    const steer = acceptedSteer("early-steer", "early-event", "early-item")
    const { client, query } = clientWithModel([], input, [steer])
    const staged = await prepareCommittedAgendaStep(client, resumeScope, [stepRow], receipt)
    expect(staged).not.toBeNull()
    const successorCalls = query.mock.calls.filter(([sql]) => sql.includes('FROM "agent_steps" AS step JOIN "agent_events" AS started'))
    expect(successorCalls.length).toBeGreaterThanOrEqual(2)
    expect(successorCalls.every(([, values]) => values?.[15] === null)).toBe(true)
    expect(await resolveCommittedAgendaRetirement(client, staged!.proof, owner)).toBeNull()
    staged!.afterCommit()
    expect(await admitPreAgendaStep(client, staged!.proof, owner, profile)).toBe(false)
    await expect(resolveCommittedAgendaRetirement(client, staged!.proof, owner)).resolves.toMatchObject({
      step: { id: step.id }, agenda: { eventId: agenda.id },
      steer: { id: steer.id, eventId: steer.acceptedEventId, itemId: steer.acceptedItemId, sequence: 10n },
    })
  })
  it.each(["removed", "replaced", "changed event", "invalidated"] as const)(
    "does not redirect a retirement-only proof when its captured steer is %s", async change => {
      const original = acceptedSteer("original-steer", "original-event", "original-item")
      const steers: Array<ReturnType<typeof acceptedSteer>> = [original]
      const { client } = clientWithModel([], input, steers)
      const staged = await prepareCommittedAgendaStep(client, resumeScope, [stepRow], receipt)
      expect(staged).not.toBeNull()
      staged!.afterCommit()
      expect(await admitPreAgendaStep(client, staged!.proof, owner, profile)).toBe(false)
      if (change === "removed") steers.splice(0, 1)
      if (change === "replaced") steers[0] = acceptedSteer("replacement-steer", "replacement-event", "replacement-item")
      if (change === "changed event") steers[0] = { ...original, acceptedEventId: "changed-event" }
      if (change === "invalidated") steers[0] = { ...original, acceptedUserMessage: false }
      await expect(resolveCommittedAgendaRetirement(client, staged!.proof, owner)).resolves.toBeNull()
    })
  it("does not retire after a model start appears behind the captured steer", async () => {
    const modelRows: unknown[] = []
    const { client } = clientWithModel(modelRows, input, [acceptedSteer("early-steer")])
    const staged = await prepareCommittedAgendaStep(client, resumeScope, [stepRow], receipt)
    expect(staged).not.toBeNull()
    staged!.afterCommit()
    modelRows.push({ id: "model-started" })
    await expect(resolveCommittedAgendaRetirement(client, staged!.proof, owner)).resolves.toBeNull()
  })
  it("rejects ambiguous same-sequence steers before exposing a retirement proof", async () => {
    const { client } = clientWithModel([], input, [acceptedSteer("first"), acceptedSteer("second")])
    await expect(prepareCommittedAgendaStep(client, resumeScope, [stepRow], receipt)).resolves.toBeNull()
  })
  it.each(["before reopening", "after reopening"] as const)("rechecks a fresh steer %s using the committed owner proof", async timing => {
    const steers: unknown[] = [], modelRows: unknown[] = []
    const { client } = clientWithModel(modelRows, input, steers)
    const staged = await prepareCommittedAgendaStep(client, resumeScope, [stepRow], receipt)
    expect(staged).not.toBeNull()
    expect(await resolveCommittedAgendaRetirement(client, staged!.proof, owner)).toBeNull()
    staged!.afterCommit()
    if (timing === "after reopening") {
      const admitted = await admitPreAgendaStep(client, staged!.proof, owner, profile)
      expect(admitted).not.toBe(false)
      if (admitted) admitted.afterCommit()
    }
    steers.push({ ...input, id: "fresh-steer", clientMessageId: "fresh-command", delivery: "steer", status: "accepted",
      consumedByStepId: null, consumedAt: null, acceptedSequence: "10", acceptedEventId: "fresh-event", acceptedItemId: "fresh-item",
      acceptedPayload: { clientMessageId: "fresh-command", delivery: "steer", disposition: "steered", inputId: "fresh-steer", source: "user" } })
    expect(await resolveCommittedAgendaRetirement(client, { ...staged!.proof }, owner)).toBeNull()
    for (const foreign of [{ ...owner, userId: "foreign" }, { ...owner, rootTaskId: "foreign" },
      { ...owner, ownerId: "different-worker" }, { ...owner, leaseVersion: owner.leaseVersion + 1 }]) {
      expect(await resolveCommittedAgendaRetirement(client, staged!.proof, foreign)).toBeNull()
    }
    if (timing === "before reopening") expect(await admitPreAgendaStep(client, staged!.proof, owner, profile)).toBe(false)
    const nomination = await resolveCommittedAgendaRetirement(client, staged!.proof, owner)
    expect(nomination?.steer).toEqual({ id: "fresh-steer", eventId: "fresh-event", itemId: "fresh-item", sequence: 10n })
    modelRows.push({ id: "model-started" })
    expect(await resolveCommittedAgendaRetirement(client, staged!.proof, owner)).toBeNull()
    modelRows.pop(); revokeCommittedAgendaProof(staged!.proof)
    expect(await resolveCommittedAgendaRetirement(client, staged!.proof, owner)).toBeNull()
  })
  it("refuses an ambiguous model-start candidate without task prefiltering", async () => {
    const { client, query } = clientWithModel([{ id: "ambiguous" }])
    await expect(prepareCommittedAgendaStep(client, resumeScope, [stepRow], receipt)).resolves.toBeNull()
    const modelSql = query.mock.calls.map(call => call[0]).find(sql => sql.includes("event.\"type\" = 'model.started'"))!
    expect(modelSql).not.toContain('event."taskId"')
    expect(modelSql).toContain("event.\"payload\"->'payload'->>'stepId' = $4")
  })
  it.each([{ ...modelStart.payload, model: "other" }, { ...modelStart.payload, provider: "other" },
    { ...modelStart.payload, taskId: "other" }, { ...modelStart.payload, extra: true }])(
    "consumes and rejects a model-start event whose closed payload differs from the original profile", async payload => {
      const { client } = clientWithModel()
      const staged = await prepareCommittedAgendaStep(client, resumeScope, [stepRow], receipt)
      expect(staged).not.toBeNull()
      staged!.afterCommit()
      const admitted = await admitPreAgendaStep(client, staged!.proof, owner, profile)
      expect(admitted).not.toBe(false)
      if (admitted) admitted.afterCommit()
      const event = { owner, id: "event", type: "model.started", itemId: null, correlationId: step.id,
        causationId: agenda.id, idempotencyKey: modelStart.idempotencyKey, payload }
      await expect(admitCommittedAgendaModelStart(client, staged!.proof, event)).rejects.toThrow("committed_agenda_model_start_invalid")
      await expect(admitCommittedAgendaModelStart(client, staged!.proof, { ...event, payload: modelStart.payload })).rejects.toThrow()
    },
  )
  it("rejects predecessor steer not consumed by the exact successor", async () => {
    const previous = { id: "step-a", ordinal: 0, cursor: 3n, inputIds: ["original"] }
    predecessorMock.mockResolvedValueOnce({ step: previous, closure: { agendaId: "previous-agenda", closeId: "close",
      agendaSequence: 4n, closedSequence: 5n, receipt: "{}", steer: { id: "other-steer", eventId: "steer-event", itemId: "item", sequence: 6n } } })
    const priorRow = { ...previous, taskId: scope.rootTaskId, status: "completed", attempt: 1,
      inputThroughSequence: previous.cursor.toString(), consumedInputIds: previous.inputIds }
    await expect(prepareCommittedAgendaStep(clientWithModel().client, resumeScope, [priorRow, stepRow], receipt)).resolves.toBeNull()
  })
  it("retains the validated immutable predecessor receipt when its steer was consumed", async () => {
    const previous = { id: "step-a", ordinal: 0, cursor: 3n, inputIds: ["original"] }
    const priorContext = { ...context, stepId: previous.id, inputThroughSequence: previous.cursor, consumedInputIds: previous.inputIds }
    const prior = buildCognitiveAgendaStepReceipt({ ...receiptInputAt(), scope: priorContext, context: priorContext,
      agenda: buildCognitiveActionAgenda(priorContext), inputThroughSequence: previous.cursor, consumedInputIds: previous.inputIds })!
    predecessorMock.mockResolvedValue({ step: previous, closure: { agendaId: "previous-agenda", closeId: "close",
      agendaSequence: 4n, closedSequence: 5n, receipt: JSON.stringify(prior),
      steer: { id: step.inputIds[0], eventId: "steer-event", itemId: "item", sequence: 6n } } })
    const priorRow = { ...previous, taskId: scope.rootTaskId, status: "completed", attempt: 1,
      inputThroughSequence: previous.cursor.toString(), consumedInputIds: previous.inputIds }
    const steer = { ...input, delivery: "steer", acceptedPayload: { ...input.acceptedPayload, delivery: "steer", disposition: "steered" } }
    try {
      const staged = await prepareCommittedAgendaStep(clientWithModel([], steer).client, resumeScope, [priorRow, stepRow], receipt)
      expect(staged?.proof.previousReceipt).toEqual(prior)
      expect(staged?.proof.committedAgenda.previousGoalRevision).toBe(prior.goalRevision)
      expect(Object.isFrozen(staged?.proof.previousReceipt)).toBe(true)
    } finally { predecessorMock.mockReset() }
  })
  it("rejects a pre-model proof when the consumed ready-wait receipt drifts on recheck", async () => {
    const previous = { id: "step-a", ordinal: 0, cursor: 3n, inputIds: ["original"] }
    const priorContext = { ...context, stepId: previous.id, inputThroughSequence: previous.cursor, consumedInputIds: previous.inputIds }
    const prior = buildCognitiveAgendaStepReceipt({ ...receiptInputAt(), scope: priorContext, context: priorContext,
      agenda: buildCognitiveActionAgenda(priorContext), inputThroughSequence: previous.cursor, consumedInputIds: previous.inputIds })!
    const closure = (waitReceipt: string) => ({ agendaId: "previous-agenda", closeId: "wait-close",
      agendaSequence: 4n, closedSequence: 5n, receipt: JSON.stringify(prior), wait: { id: "wait-1", receipt: waitReceipt } })
    predecessorMock.mockResolvedValueOnce({ step: previous, closure: closure("first" as string) })
      .mockResolvedValueOnce({ step: previous, closure: closure("changed" as string) })
    const priorRow = { ...previous, taskId: scope.rootTaskId, status: "waiting_for_tool", errorCode: null,
      finishReason: "tool_calls", attempt: 1, inputThroughSequence: previous.cursor.toString(), consumedInputIds: previous.inputIds }
    try {
      await expect(prepareCommittedAgendaStep(clientWithModel().client, resumeScope, [priorRow, stepRow], receipt)).resolves.toBeNull()
    } finally { predecessorMock.mockReset() }
  })
})

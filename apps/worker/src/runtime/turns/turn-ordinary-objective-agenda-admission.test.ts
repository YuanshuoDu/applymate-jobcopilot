import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT } from "@jobcopilot/agent-protocol"
import { admitFreshObjectiveAgendaModelStart, ordinaryObjectiveScope, prepareFreshObjectiveAgendaAdmission } from "./turn-ordinary-objective-agenda-admission.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "owner", sessionId: "session", turnId: "turn",
  rootTaskId: "root", taskId: "root", ownerId: "worker", leaseVersion: 4, leaseExpiresAt: new Date("2026-09-01T10:00:00Z") }
const input = { goal: "Review these options", content: [{ type: "text", text: "Review these options" }],
  clientMessageId: "objective-start", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }
const turn = { source: "user", executionMode: "canonical_task_graph", rootTaskId: owner.rootTaskId, input }
const allocation = { stepId: "step", ordinal: 1, initialCursor: 6n, profile: { provider: "fixture", model: "fixture-model" } }
const modelStart: TurnEngineEventInput = { owner, id: "model-start", itemId: null, type: "model.started",
  correlationId: allocation.stepId, causationId: "agenda", idempotencyKey: "turn:turn:event:model-started:step", payload: { ...allocation.profile, taskId: owner.taskId } }

function fakeRows(rows: readonly unknown[]) {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("fresh ordinary Objective model admission", () => {
  it("uses the same closed persisted scope as canonical restart", () => {
    expect(ordinaryObjectiveScope(turn, owner)).toEqual({ userId: "owner", sessionId: "session", turnId: "turn",
      rootTaskId: "root", clientMessageId: "objective-start", ownerId: "worker", leaseVersion: 4 })
  })

  it.each([
    { ...turn, source: "automation" },
    { ...turn, executionMode: "legacy" },
    { ...turn, rootTaskId: null },
    { ...turn, input: { ...input, intent: { ...input.intent, widened: true } } },
    { ...turn, input: { ...input, intent: SELECTED_JOB_BATCH_PREPARATION_INTENT } },
    { ...turn, input: { ...input, selectedJobPreparation: { jobId: "selected" } } },
    { ...turn, input: { ...input, verifiedShortlistSelection: { shortlistId: "selection" } } },
    { ...turn, input: { ...input, applicationTaskId: "application" } },
  ])("excludes other persisted domains from this private admission", async row => {
    const { client } = fakeRows([row])
    await expect(prepareFreshObjectiveAgendaAdmission(client, owner, allocation)).resolves.toBeUndefined()
  })

  it("leaves child allocation on the existing path without reading a Root envelope", async () => {
    const { client, query } = fakeRows([])
    const { leaseVersion: _, ...coordinates } = owner
    await expect(prepareFreshObjectiveAgendaAdmission(client, { ...coordinates, kind: "task", taskId: "child", attemptCount: 1 },
      allocation)).resolves.toBeUndefined()
    expect(query).not.toHaveBeenCalled()
  })

  it("requires the actual privately issued allocation, exact owner and exact model-start key", async () => {
    const { client, query } = fakeRows([turn])
    const afterCommit = await prepareFreshObjectiveAgendaAdmission(client, owner, allocation)
    const proof = afterCommit!()
    expect(Object.isFrozen(proof)).toBe(true)
    expect(query.mock.calls[0]?.[1]).toEqual([owner.sessionId, owner.turnId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion])
    const observations: string[] = []
    await expect(admitFreshObjectiveAgendaModelStart(client, { ...proof }, modelStart, value => observations.push(value)))
      .rejects.toMatchObject({ code: "persistence_conflict", message: "Fresh Objective agenda admission is inconsistent" })
    expect(observations).toEqual(["proof_event_mismatch"])
    await expect(admitFreshObjectiveAgendaModelStart(client, proof, { ...modelStart, owner: { ...owner, leaseVersion: 5 } })).rejects.toMatchObject({ code: "persistence_conflict" })
    await expect(admitFreshObjectiveAgendaModelStart(client, proof, { ...modelStart, idempotencyKey: "forged" })).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("keeps allocation rejection public while exposing only the fixed private reason", async () => {
    const { client } = fakeRows([turn])
    const observations: string[] = []
    await expect(prepareFreshObjectiveAgendaAdmission(client, owner, { ...allocation, profile: { provider: "fixture" } },
      value => observations.push(value))).rejects.toMatchObject({
      code: "persistence_conflict", message: "Fresh Objective agenda admission is inconsistent",
    })
    expect(observations).toEqual(["allocation_profile_invalid"])
  })
})

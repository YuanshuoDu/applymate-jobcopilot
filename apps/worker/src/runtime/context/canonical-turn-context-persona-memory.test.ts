import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { projectObjectivePlanningPersonaSnapshot } from "@jobcopilot/shared"
import { TurnLeaseError } from "../turns/lease.js"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { loadCanonicalDiscoveryPersonaMemory, prepareCanonicalTurnPersonaMemory } from "./canonical-turn-context-persona-memory.js"
import { rootBudgetWaitContextInputFromOutcome, type RootBudgetWaitContextInput } from "../subagents/root-budget-wait-model-request.js"

const pool = { connect: vi.fn() } as unknown as Pick<pg.Pool, "connect">
const objective = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock("./objective-planning-persona-memory-pg.js", () => ({ loadOrCreateObjectivePlanningPersonaSnapshot: objective.load }))
const projection = { schemaVersion: "applymate.discovery-persona-projection.v1" as const, purpose: "discovery" as const, facts: [] }
const input = { scope: { userId: "user-a" }, lease: { userId: "user-a", sessionId: "session-a", turnId: "turn-a",
  ownerId: "owner-a", leaseVersion: 3, leaseStartedAt: new Date(1), leaseExpiresAt: new Date(60_000) },
  rootTaskId: "root-a", rootAttemptCount: 2, stepId: "step-a" }

describe("canonical discovery Persona context memory", () => {
  it("passes the exact Root Wait proof to its transactional snapshot reader", async () => {
    const rootBudgetWait = rootBudgetWaitContextInputFromOutcome({ protocol: "agent.root-budget-wait.v1", waitId: "wait-a",
      status: "timed_out", errorCode: null, deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"],
      matchedTaskIds: [], tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
        pendingDescendantCount: 0, resultSummary: null, failureReason: null }] })!
    const reader = vi.fn(async (_pool: Pick<pg.Pool, "connect">, _input: typeof input & { rootBudgetWait?: RootBudgetWaitContextInput }) => ({ kind: "accepted" as const, projection }))

    await expect(loadCanonicalDiscoveryPersonaMemory(pool, { ...input, rootBudgetWait }, reader))
      .resolves.toEqual({ kind: "accepted", projection })
    expect(reader).toHaveBeenCalledWith(pool, { ...input, rootBudgetWait })
  })

  it("preserves ownership and typed persistence failures", async () => {
    const leaseError = new TurnLeaseError("lease_lost", "lost")
    await expect(loadCanonicalDiscoveryPersonaMemory(pool, input, async () => { throw leaseError })).rejects.toBe(leaseError)
    const persistenceError = new TurnEngineError("persistence_conflict", "conflict")
    await expect(loadCanonicalDiscoveryPersonaMemory(pool, input, async () => { throw persistenceError })).rejects.toBe(persistenceError)
    await expect(loadCanonicalDiscoveryPersonaMemory(pool, input, async () => { throw new Error("private detail") }))
      .rejects.toMatchObject({ code: "persistence_conflict", message: "Discovery memory could not be verified; start a new Turn." })
  })

  it("keeps overflow fail-closed with the existing public category", async () => {
    await expect(loadCanonicalDiscoveryPersonaMemory(pool, input, async () => ({ kind: "overflow", reason: "fact_limit",
      observedFactCount: 33, canonicalUtf8Bytes: null }))).rejects.toMatchObject({ code: "discovery_memory_overflow" })
  })

  it("forwards the Root Wait proof into objective memory and preserves the built context", async () => {
    const rootBudgetWait = rootBudgetWaitContextInputFromOutcome({ protocol: "agent.root-budget-wait.v1", waitId: "wait-a",
      status: "timed_out", errorCode: null, deadlineAt: "2026-09-01T17:00:00.000Z", targetTaskIds: ["child-a"],
      matchedTaskIds: [], tasks: [{ taskId: "child-a", status: "running", role: "scout", subtreeComplete: false,
        pendingDescendantCount: 0, resultSummary: null, failureReason: null }] })!
    const objectiveProjection = projectObjectivePlanningPersonaSnapshot([])
    if (objectiveProjection.kind !== "accepted") throw new Error("Expected valid empty objective projection")
    objective.load.mockResolvedValue({ kind: "accepted", projection: objectiveProjection.payload.projection })
    const context = { schemaVersion: "agent-harness.v2" as const, sessionId: "session-a", turnId: "turn-a", stepId: "step-a",
      inputThroughSequence: 0n, consumedInputIds: [], blocks: [], canonicalJson: "{}" }
    const objectiveInput = { pool, scope: input.scope, lease: input.lease, rootTaskId: input.rootTaskId,
      rootAttemptCount: input.rootAttemptCount, stepId: input.stepId, rootBudgetWait }

    const result = await prepareCanonicalTurnPersonaMemory({ context, objectiveEnabled: true, discoveryEnabled: false,
      objectiveInput, discoveryInput: { pool, input: { ...input, rootBudgetWait } } })

    expect(objective.load).toHaveBeenCalledWith(pool, { scope: objectiveInput.scope, lease: objectiveInput.lease,
      rootTaskId: objectiveInput.rootTaskId, rootAttemptCount: objectiveInput.rootAttemptCount,
      stepId: objectiveInput.stepId, rootBudgetWait })
    expect(result.context.stepId).toBe(context.stepId)
    expect(result.additionalBlocks).toEqual([])
  })
})

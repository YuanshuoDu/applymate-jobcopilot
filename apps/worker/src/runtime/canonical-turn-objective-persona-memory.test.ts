import { beforeEach, describe, expect, it, vi } from "vitest"
import { TurnEngineError } from "./turns/turn-engine-output.js"
import { TurnLeaseError } from "./turns/lease.js"
import { objectivePlanningPersonaContextBlocks } from "./context/objective-planning-persona-memory.js"

const memory = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock("./context/objective-planning-persona-memory-pg.js", () => ({ loadOrCreateObjectivePlanningPersonaSnapshot: memory.load }))

import {
  appendCanonicalPersonaContextBlocks, ObjectivePlanningPersonaOverflowError, objectivePlanningPersonaBlocksForStep, preflightObjectivePlanningPersonaReplay,
  shouldLoadObjectivePlanningPersonaMemory,
} from "./canonical-turn-objective-persona-memory.js"

const projection = {
  schemaVersion: "applymate.objective-planning-persona-projection.v1" as const, purpose: "objective_planning" as const,
  facts: [{ factId: "fact-1", key: "target_location", label: "Target location", category: "preferences", source: "manual",
    value: "PRIVATE_OBJECTIVE_PREFERENCE_SENTINEL", normalizedValue: "private_objective_preference_sentinel", updatedAt: "2026-10-24T12:00:00.000Z" }],
}
const scope = { userId: "user-1" }
const lease = { turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1", userId: "user-1", leaseVersion: 3,
  leaseStartedAt: new Date("2026-10-24T12:00:00.000Z"), leaseExpiresAt: new Date("2026-10-24T12:01:00.000Z") }
const input = { pool: { connect: vi.fn() } as never, scope, lease, rootTaskId: "root-1", rootAttemptCount: 2 }

describe("canonical objective-planning Persona memory", () => {
  beforeEach(() => {
    memory.load.mockReset().mockResolvedValue({ kind: "accepted", projection })
  })

  it("allows only a bound, user-owned ordinary Objective planning Turn", () => {
    const eligible = { ordinaryObjectiveContextBinding: true, source: "user", automationRunMode: undefined,
      taskGraphPlanningEnabled: true, objectiveTaskGraphMode: true, interactiveDiscoveryMode: false,
      selectedJobMode: false, scheduledDraftMode: false }
    expect(shouldLoadObjectivePlanningPersonaMemory(eligible)).toBe(true)
    for (const change of [
      { ordinaryObjectiveContextBinding: false }, { source: "automation" }, { automationRunMode: "scheduled" },
      { taskGraphPlanningEnabled: false }, { objectiveTaskGraphMode: false }, { interactiveDiscoveryMode: true },
      { selectedJobMode: true }, { scheduledDraftMode: true },
    ]) expect(shouldLoadObjectivePlanningPersonaMemory({ ...eligible, ...change })).toBe(false)
  })

  it("loads the immutable authorized projection and returns only advisory context blocks", async () => {
    const blocks = await objectivePlanningPersonaBlocksForStep({ ...input, stepId: "step-1" })
    expect(memory.load).toHaveBeenCalledWith(input.pool, { scope, lease, rootTaskId: "root-1", rootAttemptCount: 2, stepId: "step-1" })
    expect(blocks).toEqual(objectivePlanningPersonaContextBlocks(projection))
    expect(blocks[0]).toMatchObject({ trust: "system", role: "instruction" })
    expect(blocks[1]).toMatchObject({ trust: "external_untrusted", role: "data" })
    expect(JSON.stringify(blocks)).toContain("PRIVATE_OBJECTIVE_PREFERENCE_SENTINEL")
  })

  it("places objective facts before pending input and canonicalizes them without changing the source context", () => {
    const base = { schemaVersion: "agent-harness.v2" as const, sessionId: "session-1", turnId: "turn-1", stepId: "step-1",
      inputThroughSequence: 4n, consumedInputIds: ["input-1"], blocks: [{ id: "goal", layer: "goal" as const, role: "data" as const,
        trust: "external_untrusted" as const, source: "turn_goal", content: "Current goal" }, { id: "steer", layer: "pending_input" as const,
        role: "data" as const, trust: "external_untrusted" as const, source: "user_input", content: "Current steer" }], canonicalJson: "base-only" }
    const blocks = objectivePlanningPersonaContextBlocks(projection)
    const built = appendCanonicalPersonaContextBlocks(base, blocks, "safe context failure", "before_pending_input")
    expect(base.canonicalJson).toBe("base-only")
    expect(base.blocks).toHaveLength(2)
    expect(built.blocks.map(block => block.id)).toEqual(["goal", ...blocks.map(block => block.id), "steer"])
    expect(built.canonicalJson).toContain("PRIVATE_OBJECTIVE_PREFERENCE_SENTINEL")
    expect(built.canonicalJson).toContain("Current goal")
  })

  it("keeps an accepted empty snapshot empty and fails closed on overflow without exposing facts", async () => {
    const empty = { ...projection, facts: [] }
    memory.load.mockResolvedValueOnce({ kind: "accepted", projection: empty })
    await expect(objectivePlanningPersonaBlocksForStep({ ...input, stepId: "step-empty" })).resolves.toEqual(objectivePlanningPersonaContextBlocks(empty))
    memory.load.mockResolvedValueOnce({ kind: "overflow", reason: "byte_limit", observedFactCount: 1, canonicalUtf8Bytes: 9000 })
    const error = await objectivePlanningPersonaBlocksForStep({ ...input, stepId: "step-overflow" }).then(() => null, value => value)
    expect(error).toBeInstanceOf(ObjectivePlanningPersonaOverflowError)
    expect(error).toMatchObject({ code: "persistence_conflict",
      message: "Selected objective-planning Persona facts exceed the memory limit. Reduce selected facts, then start a new Turn." })
    expect(JSON.stringify(error)).not.toContain("PRIVATE_OBJECTIVE_PREFERENCE_SENTINEL")
  })

  it("annotates only trusted overflow failures so persisted replay Steps are closed before replay", async () => {
    memory.load.mockResolvedValue({ kind: "overflow", reason: "fact_limit", observedFactCount: 33, canonicalUtf8Bytes: null })
    const error = await preflightObjectivePlanningPersonaReplay(input, ["step-a", "step-b", "step-a"]).then(() => null, value => value)
    expect(error).toBeInstanceOf(ObjectivePlanningPersonaOverflowError)
    expect(error).toMatchObject({ discoveryReplayStepIds: ["step-a", "step-b"] })
    expect(memory.load).toHaveBeenCalledTimes(1)
    expect(memory.load).toHaveBeenCalledWith(input.pool, { scope, lease, rootTaskId: "root-1", rootAttemptCount: 2, stepId: "step-a" })
    expect(JSON.stringify(error)).not.toContain("PRIVATE_OBJECTIVE_PREFERENCE_SENTINEL")
  })

  it("preserves lease and persistence errors and maps unknown failures to a safe error", async () => {
    const leaseError = new TurnLeaseError("lease_lost", "owner changed")
    memory.load.mockRejectedValueOnce(leaseError)
    await expect(objectivePlanningPersonaBlocksForStep({ ...input, stepId: "step-1" })).rejects.toBe(leaseError)
    const persistenceError = new TurnEngineError("persistence_conflict", "durable snapshot malformed")
    memory.load.mockRejectedValueOnce(persistenceError)
    await expect(objectivePlanningPersonaBlocksForStep({ ...input, stepId: "step-2" })).rejects.toBe(persistenceError)
    memory.load.mockRejectedValueOnce(new Error("PRIVATE_OBJECTIVE_PREFERENCE_SENTINEL"))
    await expect(objectivePlanningPersonaBlocksForStep({ ...input, stepId: "step-3" })).rejects.toMatchObject({
      code: "persistence_conflict", message: "Objective-planning Persona memory could not be verified; start a new Turn.",
    })
  })
})

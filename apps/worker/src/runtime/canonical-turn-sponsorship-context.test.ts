import { beforeEach, describe, expect, it, vi } from "vitest"

import type { StepContextRequest, StepContextSnapshot } from "./context/step-context-builder.js"
import { SPONSORSHIP_OBSERVATION_SCHEMA } from "./subagents/sponsorship-observation-contract.js"
import type { PrivateSponsorshipContextEntry } from "./subagents/sponsorship-private-context-reader.js"
import { readCanonicalTurnSponsorshipContext } from "./canonical-turn-sponsorship-context.js"

const { readPrivate } = vi.hoisted(() => ({ readPrivate: vi.fn() }))
vi.mock("./subagents/sponsorship-private-context-reader.js", () => ({ readPrivateSponsorshipContext: readPrivate }))

const pool = { connect: vi.fn() } as unknown as Parameters<typeof readCanonicalTurnSponsorshipContext>[0]["pool"]
const input = {
  pool, planningEnabled: true, selectedJobMode: false, rootTaskId: "root-1", rootAttemptCount: 2,
  lease: { turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1", userId: "user-1", leaseVersion: 7,
    leaseStartedAt: new Date("2026-11-27T12:00:00Z"), leaseExpiresAt: new Date("2026-11-27T12:01:00Z") },
}
const request: Pick<StepContextRequest, "scope" | "sessionId" | "turnId" | "stepId" | "taskId"> = {
  scope: { userId: "user-1" }, sessionId: "session-1", turnId: "turn-1", stepId: "step-2", taskId: "root-1",
}
function snapshot(waitHint = true): StepContextSnapshot {
  return { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: waitHint ? [{
    id: "wait-result:wait-1", content: { toolCallId: "wait:wait-1", toolName: "agent.wait", status: "completed", errorCode: null,
      output: { waitId: "wait-1", status: "ready", targetTaskIds: ["child-1"], matchedTaskIds: ["child-1"],
        tasks: [{ taskId: "child-1", role: "scout", status: "completed" }] } },
  }] : [] }
}
const entries: readonly PrivateSponsorshipContextEntry[] = [{ jobId: "job-1", observation: {
  schemaVersion: SPONSORSHIP_OBSERVATION_SCHEMA, status: "not_checked", reason: "not_performed",
} }]

describe("canonical Turn sponsorship context adapter", () => {
  beforeEach(() => vi.clearAllMocks())

  it("rechecks only wait-result projections under the request owner and current lease", async () => {
    readPrivate.mockResolvedValue(entries)
    const source = snapshot()
    const blocks = await readCanonicalTurnSponsorshipContext(input, request, source)

    expect(readPrivate).toHaveBeenCalledWith(pool, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
      rootAttemptCount: 2, turnLeaseOwner: "worker-1", turnLeaseVersion: 7, stepId: "step-2",
    }, source.toolObservations)
    expect(blocks.map(block => block.id)).toEqual(["sponsorship-private-guidance", "sponsorship-private-source-0"])
    expect(blocks[1]).toMatchObject({ layer: "business", trust: "external_untrusted", content: { jobId: "job-1" } })
  })

  it("skips non-planning, selected-job, and no-hint contexts without opening a reader", async () => {
    expect(await readCanonicalTurnSponsorshipContext({ ...input, planningEnabled: false }, request, snapshot())).toEqual([])
    expect(await readCanonicalTurnSponsorshipContext({ ...input, selectedJobMode: true }, request, snapshot())).toEqual([])
    expect(await readCanonicalTurnSponsorshipContext(input, request, snapshot(false))).toEqual([])
    expect(readPrivate).not.toHaveBeenCalled()
  })

  it("keeps optional enrichment failures from blocking ordinary Root planning", async () => {
    readPrivate.mockRejectedValue(new Error("source lookup unavailable"))
    await expect(readCanonicalTurnSponsorshipContext(input, request, snapshot())).resolves.toEqual([])
  })
})

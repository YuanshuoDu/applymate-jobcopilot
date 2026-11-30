import { beforeEach, describe, expect, it, vi } from "vitest"

const { read } = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock("./sponsorship-observation-binder.js", () => ({ readSponsorshipWaitObservationsWithClient: read }))

import {
  persistSponsorshipWaitObservations,
  persistSponsorshipWaitOutcome,
  readDurableSponsorshipWaitObservations,
  readMatchedDurableSponsorshipWaitObservations,
  rehydratePersistedSponsorshipWaitResult,
  stripSponsorshipWaitObservations,
} from "./sponsorship-durable-wait.js"
import { SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA } from "./sponsorship-observation-contract.js"
import { redactDurableWaitOutput } from "../tools/durable-wait-output-redaction.js"

const jobId = "11111111-1111-4111-8111-111111111111"
const guidance = "Use owner-scoped jobs.get for this Job. Sponsorship interpretation remains unverified without an independent same-role, same-country review bound to the exact source." as const
const observation = { schemaVersion: SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA, status: "not_checked", reason: "not_performed" } as const
const frame = { jobId, sourceRef: "saved_job_listing", observation, guidance } as const
const task = {
  id: "subagent-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
  path: "root/scout", depth: 1, role: "scout", taskType: "job_discovery", status: "completed", goal: "Find jobs", attemptCount: 1,
  maxAttempts: 3, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null,
  context: {}, result: { structuredResult: { candidates: [{ jobId }] } }, failureReason: null,
} as const

describe("durable sponsorship wait projection", () => {
  beforeEach(() => read.mockReset())

  it("uses the caller-owned client and accepts only closed non-explicit frames", async () => {
    const client = { query: vi.fn() }
    read.mockResolvedValue([frame])
    await expect(readDurableSponsorshipWaitObservations(client as never, task)).resolves.toEqual([frame])
    expect(read).toHaveBeenCalledWith(client, task)

    read.mockResolvedValue([{ ...frame, observation: { ...observation, extra: "forged" } }])
    await expect(readDurableSponsorshipWaitObservations(client as never, task)).resolves.toBeUndefined()
  })

  it("reads matched Scout targets sequentially and skips unmatched or non-Scout tasks", async () => {
    let active = 0, maximum = 0
    read.mockImplementation(async () => {
      active += 1; maximum = Math.max(maximum, active)
      await new Promise(resolve => setTimeout(resolve, 0))
      active -= 1
      return [frame]
    })
    const rows = [
      { ...task, id: "child-1" }, { ...task, id: "child-2" }, { ...task, id: "child-3", role: "writer" },
    ]
    const result = await readMatchedDurableSponsorshipWaitObservations({ query: vi.fn() } as never, rows, ["child-1", "child-2", "child-3"])
    expect(result.map(item => item.taskId)).toEqual(["child-1", "child-2"])
    expect(maximum).toBe(1)
  })

  it("strips task-provided status metadata at every depth", () => {
    const stripped = stripSponsorshipWaitObservations({ safe: true, sponsorshipObservations: [frame], nested: { SponsorshipObservations: [frame] } })
    expect(stripped).toEqual({ safe: true, nested: {} })
  })

  it("persists and rehydrates a bounded frame while preserving a numeric UUID Job ID", () => {
    const persisted = persistSponsorshipWaitObservations({ safe: true, sponsorshipObservations: [{ ...frame, jobId: "forged" }] }, [frame])
    expect(persisted).toMatchObject({ safe: true, sponsorshipObservations: [frame] })
    const replayed = rehydratePersistedSponsorshipWaitResult(persisted)
    expect(replayed).toMatchObject({ sponsorshipObservations: [{ jobId }] })
    expect(rehydratePersistedSponsorshipWaitResult({ safe: true })).toBeUndefined()
    expect(persistSponsorshipWaitObservations({ safe: true }, [frame], 64)).toBeUndefined()
  })

  it("uses the protected public wait redactor to preserve numeric UUID Job IDs", () => {
    const persisted = persistSponsorshipWaitObservations({ safe: true }, [frame])!
    const taskId = "subagent-00000000-0000-4000-8000-000000000001"
    const projected = redactDurableWaitOutput({ waitId: "wait-00000000-0000-4000-8000-000000000001", status: "ready",
      taskIds: [taskId], deadlineAt: "2026-11-27T00:00:00.000Z", matchedTaskIds: [taskId], tasks: [{
        taskId, status: "completed", role: "scout", result: persisted, failureReason: null,
      }] }, "agent.wait", "turn") as Record<string, unknown>
    const projectedTask = (projected.tasks as Array<Record<string, unknown>>)[0]!
    const observations = ((projectedTask.result as Record<string, unknown>).sponsorshipObservations as Array<Record<string, unknown>>)
    expect(observations[0]?.jobId).toBe(jobId)
  })

  it("does not persist explicit claims, malformed frames, duplicate IDs, or an oversized outcome", () => {
    expect(persistSponsorshipWaitObservations({}, [{ ...frame, observation: {
      schemaVersion: SPONSORSHIP_OBSERVATION_PUBLIC_SCHEMA, status: "explicit", claim: { kind: "work_visa_sponsorship" },
    } as never }])).toBeUndefined()
    expect(persistSponsorshipWaitObservations({}, [frame, frame])).toBeUndefined()
    const outcome = { request: {}, outcome: { tasks: [{ taskId: task.id, result: { safe: true } }] } }
    expect(persistSponsorshipWaitOutcome(outcome, [{ taskId: task.id, observations: [frame] }], 8)).toBeUndefined()
  })

  it("adds observations only to the matching wait task and keeps the total byte cap", () => {
    const outcome = { waitId: "wait-1", tasks: [
      { taskId: task.id, result: { safe: true } }, { taskId: "subagent-2", result: { safe: true } },
    ] }
    expect(persistSponsorshipWaitOutcome(outcome, [{ taskId: task.id, observations: [frame] }])).toMatchObject({
      tasks: [{ result: { sponsorshipObservations: [{ jobId }] } }, { result: { safe: true } }],
    })
    expect(persistSponsorshipWaitOutcome(outcome, [{ taskId: task.id, observations: [frame] }], 8)).toBeUndefined()
  })
})

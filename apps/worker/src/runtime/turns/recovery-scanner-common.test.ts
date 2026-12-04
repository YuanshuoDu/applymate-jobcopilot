import { describe, expect, it, vi } from "vitest"

import { attachTurnDispatchStateProbe, probeTurnDispatchJobPresence, turnDispatchKey, turnJobId, withTransaction, type TurnDispatchQueue } from "./recovery-scanner-common.js"
import type { LeasePool } from "./lease.js"

describe("recovery scanner shared helpers", () => {
  it("only treats the BullMQ undefined lookup result as a confirmed missing job", async () => {
    const getState = vi.fn().mockResolvedValue("active")
    const getJob = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({ id: "job-1", getState })
      .mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "other", getState }).mockResolvedValueOnce({ id: "job-1" })
      .mockRejectedValueOnce(new Error("unavailable"))
    const source = { add: vi.fn(), getJob }
    const queue = attachTurnDispatchStateProbe(source)
    await expect(probeTurnDispatchJobPresence(queue, "job-1")).resolves.toBe("missing")
    await expect(probeTurnDispatchJobPresence(queue, "job-1")).resolves.toBe("present")
    for (let i = 0; i < 4; i++) await expect(probeTurnDispatchJobPresence(queue, "job-1")).resolves.toBe("unavailable")
    expect(getState).not.toHaveBeenCalled()
  })

  it("keeps existing state probes and rejects missing, malformed, or failing presence capabilities", async () => {
    const getJobState = vi.fn().mockResolvedValue("unknown")
    const source = { add: vi.fn(), getJobState, getJob: vi.fn().mockResolvedValue(undefined) }
    const queue = attachTurnDispatchStateProbe(source)
    expect(queue.getJobState).toBe(getJobState)
    await expect(probeTurnDispatchJobPresence(queue, "job-1")).resolves.toBe("missing")
    await expect(probeTurnDispatchJobPresence({ add: vi.fn() }, "job-1")).resolves.toBe("unavailable")
    await expect(probeTurnDispatchJobPresence({ add: vi.fn(), getJobPresence: vi.fn().mockResolvedValue("unknown") }, "job-1")).resolves.toBe("unavailable")
    await expect(probeTurnDispatchJobPresence({ add: vi.fn(), getJobPresence: vi.fn().mockRejectedValue(new Error("unavailable")) }, "job-1")).resolves.toBe("unavailable")
    await expect(probeTurnDispatchJobPresence(queue, " job-1 ")).resolves.toBe("unavailable")
  })

  it("preserves the prior unknown state result for missing and unrecognized job states", async () => {
    const source = { add: vi.fn(), getJob: vi.fn().mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ id: "job-1", getState: vi.fn().mockResolvedValue("other") }) }
    const queue: TurnDispatchQueue = attachTurnDispatchStateProbe(source)
    await expect(queue.getJobState!("job-1")).resolves.toBe("unknown")
    await expect(queue.getJobState!("job-1")).resolves.toBe("unknown")
  })
  it("creates stable dispatch keys and colon-free queue job IDs", () => {
    expect(turnDispatchKey("turn_1")).toBe("turn-dispatch:turn_1")
    expect(turnJobId("turn:one", 2)).toBe(`agent-turn-${Buffer.from("turn:one").toString("base64url")}-2`)
    expect(() => turnJobId("turn_1", -1)).toThrow(RangeError)
  })

  it("commits successful work and rolls back failures while releasing the client", async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
    await expect(withTransaction(pool, async () => "done")).resolves.toBe("done")
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "COMMIT"])
    expect(client.release).toHaveBeenCalledOnce()

    client.query.mockClear()
    client.query.mockImplementation(async (sql: string) => {
      if (sql === "COMMIT") throw new Error("commit failed")
      return { rows: [], rowCount: 1 }
    })
    await expect(withTransaction(pool, async () => "done")).rejects.toThrow("commit failed")
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "COMMIT", "ROLLBACK"])
    expect(client.release).toHaveBeenCalledTimes(2)
  })
})

import { describe, expect, it, vi } from "vitest"
import type { TaskGraphScheduleInput } from "./task-graph-command-port.js"
import type { TaskGraphSourceCheckpoint } from "./task-graph-pg-source-provenance.js"
import type { Queryable } from "./pg-store-persistence.js"
import { hasConsumedTaskGraphRepairInput } from "./task-graph-repair-retry-input.js"

const input = { scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
  parentTaskId: "root-1", stepId: "step-1", turnLeaseOwner: "turn-owner", turnLeaseVersion: 4,
  parentLeaseOwner: "root-owner", parentAttemptCount: 2 } } as TaskGraphScheduleInput
const checkpoint = (sequence: bigint): TaskGraphSourceCheckpoint => ({ inputThroughSequence: sequence })

describe("TaskGraph repair consumed input proof", () => {
  it("requires exact current Root, Turn lease, session owner, and consumed input identity", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [{ hasProgress: true }], rowCount: 1 }))
    await expect(hasConsumedTaskGraphRepairInput({ query } as unknown as Queryable, input, checkpoint(9n), [checkpoint(3n), checkpoint(5n)])).resolves.toBe(true)
    const [sql, values] = query.mock.calls[0]!
    for (const fragment of ['step."id" = $1', 'turn."leaseVersion" = $7', 'root."leaseOwner" = $10',
      'input."status" = \'consumed\'', 'input."cancelledAt" IS NULL', 'consumed."consumedInputIds" @> jsonb_build_array(input."id")']) {
      expect(sql).toContain(fragment)
    }
    expect(values).toEqual(["step-1", "session-1", "turn-1", "root-1", "user-1", "turn-owner", 4, "9", "5", "root-owner", 2])
  })

  it("avoids a query when the current checkpoint is not strictly newer than history", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [{ hasProgress: true }], rowCount: 1 }))
    await expect(hasConsumedTaskGraphRepairInput({ query } as unknown as Queryable, input, checkpoint(5n), [checkpoint(3n), checkpoint(5n)])).resolves.toBe(false)
    expect(query).not.toHaveBeenCalled()
  })

  it("treats a single boolean false row as a trusted no-match", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [{ hasProgress: false }], rowCount: 1 }))
    await expect(hasConsumedTaskGraphRepairInput({ query } as unknown as Queryable, input, checkpoint(9n), [checkpoint(5n)]))
      .resolves.toBe(false)
  })

  it("returns indeterminate for absent, duplicate, or non-boolean query rows", async () => {
    for (const rows of [[], [{ hasProgress: false }, { hasProgress: false }], [{ hasProgress: "false" }]]) {
      const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows, rowCount: rows.length }))
      await expect(hasConsumedTaskGraphRepairInput({ query } as unknown as Queryable, input, checkpoint(9n), [checkpoint(3n)]))
        .resolves.toBeNull()
    }
  })
})

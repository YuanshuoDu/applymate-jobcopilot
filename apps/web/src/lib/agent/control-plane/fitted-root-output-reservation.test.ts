import { describe, expect, it, vi } from "vitest"
import {
  fittedOutputReservationKey, fittedOutputStartPredicate, requireFittedOutputCeiling, requireFittedRootOutputScope,
} from "./fitted-root-output-reservation"
import type { RootUsageQuery, RootUsageScope } from "./agent-root-usage-reservations"

const scope: RootUsageScope = {
  userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", stepId: "step", taskId: "root",
  attempt: 1, executionOwnerKind: "turn", executionOwnerId: "worker", executionOwnerVersion: 3,
  outputTokenReservationVersion: 1, budgetSnapshot: {},
}
const route = { provider: "minimax", model: "MiniMax-M3", attemptId: "route-1" }

function proofQuery() {
  const query = vi.fn<(sql: Parameters<RootUsageQuery["$queryRaw"]>[0]) => Promise<unknown>>()
  const tx: RootUsageQuery = { $queryRaw: <T>(sql: Parameters<RootUsageQuery["$queryRaw"]>[0]) => query(sql) as Promise<T> }
  return { query, tx }
}

describe("fitted Root reservation proof", () => {
  it("binds the persisted key and the start predicate to the exact operation, mode, and requested number", () => {
    expect(fittedOutputReservationKey("operation", 1407)).toBe("fitted-output:2:operation:1407")
    const fitted = fittedOutputStartPredicate("operation", 1407)
    expect(fitted.values).toEqual(["fitted-output:2:operation:1407", 1407])
    expect(fitted.text).toContain('"idempotencyKey" =')
    expect(fitted.text).toContain('"reservedOutputTokens" BETWEEN 1 AND')
    expect(fittedOutputStartPredicate("operation").text).toContain('NOT starts_with("idempotencyKey"')
  })

  it.each([undefined, 0, -1, 0.5, 2_147_483_648])("denies fitted ceiling %s", requestedOutputTokens => {
    expect(() => requireFittedOutputCeiling({ ...route, featureKey: "autoApply", requestedOutputTokens }))
      .toThrow(expect.objectContaining({ code: "output_reservation_unknown" }))
  })

  it.each([
    { executionOwnerKind: "task" as const },
    { taskId: "child" },
    { attempt: 2 },
    { outputTokenReservationVersion: null },
  ])("rejects a noncanonical scope before reading history", async override => {
    const { query, tx } = proofQuery()
    await expect(requireFittedRootOutputScope(tx, { ...scope, ...override }, route))
      .rejects.toMatchObject({ code: "usage_fence_rejected" })
    expect(query).not.toHaveBeenCalled()
  })

  it("requires the scoped existing Step closure and current model-start proofs", async () => {
    const { query, tx } = proofQuery()
    query.mockResolvedValueOnce([{ eligible: false }]).mockResolvedValueOnce([{ eligible: true }])
    await expect(requireFittedRootOutputScope(tx, scope, route)).rejects.toMatchObject({ code: "usage_fence_rejected" })
    await expect(requireFittedRootOutputScope(tx, scope, route)).resolves.toBeUndefined()
    const sql = query.mock.calls[0]![0]
    expect(sql.values).toEqual(expect.arrayContaining([
      "owner", "session", "turn", "root", "step", "worker", 3, "minimax", "MiniMax-M3",
      "turn:turn:event:model-failed:", "turn:turn:event:step-failed:", "turn:turn:event:model-started:step", "model_settings_version_conflict",
    ]))
    expect(sql.text).toContain('closed."causationId" = failed."id"')
    expect(sql.text).toContain('previous."completedAt" >= turn."leaseStartedAt"')
    expect(sql.text).toContain('r."stepId" = previous."id"')
  })
})

import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { parseTaskGraphFinalAnalystFreshPlanProofPositions } from "@jobcopilot/agent-protocol"
import type { SteeringReconciliationState } from "./steering-reconciliation-contract.js"
import type { GraphTaskRow, LoadedGraph } from "./task-graph-pg-state.js"
import {
  readTaskGraphTerminalAnalystFreshPlan,
  taskGraphTerminalAnalystFreshPlan,
  validTaskGraphTerminalAnalystFreshPlanHistory,
} from "./task-graph-terminal-analyst-fresh-plan.js"

const positions = {
  originalNodeIndex: 2,
  repairNodeIndex: 3,
  replacementNodeIndex: 6,
  scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4 }, { originalNodeIndex: 1, freshNodeIndex: 5 }],
  admissionDigest: "a".repeat(64),
}

describe("fresh-plan terminal proof boundaries", () => {
  it("parses only the exact bounded V6 positions and remap", () => {
    expect(parseTaskGraphFinalAnalystFreshPlanProofPositions(positions)).toEqual(positions)
    expect(parseTaskGraphFinalAnalystFreshPlanProofPositions({ ...positions, factsDigest: "b".repeat(64) })).toBeNull()
    expect(parseTaskGraphFinalAnalystFreshPlanProofPositions({ ...positions,
      scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4 }, { originalNodeIndex: 1, freshNodeIndex: 4 }] })).toBeNull()
    expect(parseTaskGraphFinalAnalystFreshPlanProofPositions({ ...positions, admissionDigest: "invalid" })).toBeNull()
  })

  it("does not query or mint a proof when the owner-scoped graph is incomplete", async () => {
    const loaded: LoadedGraph = { rootTaskId: "root", snapshot: null, item: null, state: null, tasks: new Map<string, GraphTaskRow>() }
    const query = vi.fn()
    const client = { query } as unknown as pg.PoolClient
    const result = await readTaskGraphTerminalAnalystFreshPlan(client, {
      scope: { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root",
        turnLeaseOwner: "worker", turnLeaseVersion: 1, parentLeaseOwner: "worker", parentAttemptCount: 1 },
      loaded,
      reconciliation: {} as SteeringReconciliationState,
    })
    expect(result).toEqual({ kind: "absent" })
    expect(query).not.toHaveBeenCalled()
    expect(taskGraphTerminalAnalystFreshPlan(loaded)).toBeUndefined()
  })

  it("rejects a serialized or locally forged history member", () => {
    const member = {
      kind: "historical", nodeIndex: 2, nodeKey: "old", templateId: "analyst", taskId: "old-task",
      role: "analyst", taskType: "job_analysis", taskStatus: "failed",
      historicalFreshPlan: { ...positions, digest: "b".repeat(64) },
    }
    expect(validTaskGraphTerminalAnalystFreshPlanHistory({ rootTaskId: "root", graphItemId: "graph",
      graphRevision: 7, members: [member, {}, member, {}, {}, {}, {}] }, member)).toBe(false)
  })
})

import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { redactAgentEvent, redactSensitiveText } from "@jobcopilot/shared"
import { describe, expect, it, vi } from "vitest"
import { proveInheritedCoverageRepairRootInput } from "./task-graph-analyst-coverage-root-input.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root" }
const anchor = { rootInputId: "objective-command", acceptedEventId: "accepted-event", acceptedSequence: "3", originStepId: "first" }
const anchorRow = { ...anchor, clientMessageId: "start-objective", acceptedClientMessageId: "start-objective" }
const first = { stepId: "first", ordinal: 0, consumedInputIds: [anchor.rootInputId] }
const later = { stepId: "later", ordinal: 2, consumedInputIds: [] }

function reader(rows: readonly unknown[] = [anchorRow]) {
  const query = vi.fn(async (_sql: string, _values: readonly unknown[]) => ({ rows }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("owned ObjectiveStart follow-up inheritance", () => {
  it("uses the original consumed input and exact user acceptance within the Root frontier", async () => {
    const { client, query } = reader()
    expect(await proveInheritedCoverageRepairRootInput(client, scope, 3n, [later, first, first])).toEqual(anchor)
    expect(query).toHaveBeenCalledOnce()
    const [sql, values] = query.mock.calls[0]!
    expect(values).toEqual([anchor.rootInputId, scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, "3",
      JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), anchor.rootInputId])
    for (const predicate of [
      'input."id" = $1 AND input."userId" = $2 AND input."sessionId" = $3 AND input."targetTurnId" = $4',
      'session."userId" = input."userId"',
      'turn."userId" = input."userId"',
      'turn."rootTaskId" = $5',
      `input."clientMessageId" = turn."input"->>'clientMessageId' AND input."content" = turn."input"->'content'`,
      `input."delivery" = 'follow_up' AND input."status" = 'consumed' AND input."consumedAt" IS NOT NULL AND input."cancelledAt" IS NULL`,
      'accepted."sequence" = input."acceptedSequence"',
      `accepted."type" = 'input.accepted' AND accepted."actor" = 'user'`,
      "'delivery', 'follow_up', 'source', 'user', 'disposition', 'started'",
      'origin."id" = input."consumedByStepId"',
      'origin."taskId" = turn."rootTaskId"',
      'origin."ordinal" = 0 AND origin."attempt" = 1',
      'origin."inputThroughSequence" BETWEEN input."acceptedSequence" AND $6::bigint',
    ]) expect(sql).toContain(predicate)
    expect(sql).not.toMatch(/FOR (?:UPDATE|SHARE)/)
  })

  it("binds the raw root UUID while preserving the exact accepted client-message projection", async () => {
    const rootInputId = "88776655-3322-4111-9999-887766554433", clientMessageId = "objective-start-4155550100"
    const event = redactAgentEvent({ type: "input.accepted", body: "", data: { inputId: rootInputId, clientMessageId,
      delivery: "follow_up", source: "user", disposition: "started" },
    routing: { sessionId: "70463535-1444-4bba-ae3b-b80578d2dd0b", turnId: "70463535-1444-4bba-ae3b-b80578d2dd0c",
      itemId: "45678901-4567-4def-8def-456789012345", taskId: null,
      correlationId: "70463535-1444-4bba-ae3b-b80578d2dd0c", causationId: null, actor: "user", outboxTopic: "agent.session.event" } })
    const accepted = event.data as { inputId: string; clientMessageId: string }
    expect(accepted.inputId).toBe(rootInputId)
    expect(accepted.clientMessageId).toBe(redactSensitiveText(clientMessageId))
    const { client, query } = reader([{ ...anchorRow, rootInputId, clientMessageId, acceptedClientMessageId: accepted.clientMessageId }])
    expect(await proveInheritedCoverageRepairRootInput(client, scope, 3n, [{ ...first, consumedInputIds: [rootInputId] }, later]))
      .toEqual({ ...anchor, rootInputId })
    expect(query.mock.calls[0]?.[1].at(-1)).toBe(rootInputId)
    expect(query.mock.calls[0]?.[1][0]).toBe(rootInputId)
  })

  it.each([
    ["no matching durable acceptance", []],
    ["ambiguous proof", [anchorRow, anchorRow]],
    ["different ID", [{ ...anchorRow, rootInputId: "other-input" }]],
    ["different origin Step", [{ ...anchorRow, originStepId: "other-first" }]],
    ["post-checkpoint acceptance", [{ ...anchorRow, acceptedSequence: "4" }]],
    ["missing accepted receipt", [{ ...anchorRow, acceptedEventId: null }]],
    ["wrong accepted command", [{ ...anchorRow, acceptedClientMessageId: "another-command" }]],
  ] as const)("rejects %s", async (_name, rows) => {
    const { client } = reader(rows)
    expect(await proveInheritedCoverageRepairRootInput(client, scope, 3n, [first, later])).toBeUndefined()
  })

  it("does not interpret absent IDs, arbitrary substitutions or an invalid Step as inheritance", async () => {
    const { client, query } = reader()
    expect(await proveInheritedCoverageRepairRootInput(client, scope, 3n, [later, later])).toBeUndefined()
    expect(await proveInheritedCoverageRepairRootInput(client, scope, 3n, [first, { ...later, consumedInputIds: ["another-input"] }])).toBeUndefined()
    expect(await proveInheritedCoverageRepairRootInput(client, scope, 3n, [first, { ...later, ordinal: undefined }])).toBeUndefined()
    expect(query).not.toHaveBeenCalled()
    expect(await proveInheritedCoverageRepairRootInput(client, scope, 3n, [first, { ...later, ordinal: 0 }])).toBeUndefined()
  })
})

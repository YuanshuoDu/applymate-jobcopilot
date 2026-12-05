import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { readSelectedJobBatchToolReceipt } from "./selected-job-batch-reviewed-tool-receipt.js"

const scope = { sessionId: "session-1", sourceTurnId: "turn-1" }
const taskId = "task-1", toolCallId = "call-1"
const ref = { artifactId: "artifact-1", version: 2, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}` }
type Role = "writer" | "passed" | "needs_revision"
type Fixture = ReturnType<typeof fixture>

function fixture(role: Role) {
  const toolName = role === "writer" ? "cover_letter.draft" : "artifact.review"
  const input = role === "writer" ? { baseArtifactId: "base-1", baseHash: `sha256:${"c".repeat(64)}` }
    : { artifactRef: { ...ref }, decision: role, findings: [] }
  const call = { id: "item-call", stepId: "step-1", type: "tool_call", status: "completed", revision: 1,
    content: { toolCallId, toolName, toolVersion: "1", input, status: "completed", errorCode: null } }
  const result = { id: "item-result", stepId: "step-1", type: "tool_result", status: "completed", revision: 1,
    content: { toolCallId, output: { artifactRef: { ...ref } }, errorCode: null } }
  const event = { id: "event-1", sessionId: scope.sessionId, turnId: scope.sourceTurnId, taskId,
    actor: "subagent", itemId: call.id, type: "tool_call.completed", correlationId: toolCallId,
    payload: { toolCallId, toolName, taskId, status: "completed", errorCode: null } }
  return { call, result, event, items: [call, result] as Array<typeof call | typeof result>, events: [event] }
}

function clientFor(value: Fixture) {
  const query = vi.fn(async (sql: string, _params: unknown[]) => ({ rows: sql.includes('FROM "agent_items"') ? value.items : value.events }))
  return { query, client: { query } as unknown as Pick<PoolClient, "query"> }
}

describe("selected Job batch reviewed tool receipt", () => {
  it.each(["writer", "passed", "needs_revision"] as const)("accepts an exact completed %s call, result and event", async role => {
    const state = fixture(role), { client, query } = clientFor(state)
    await expect(readSelectedJobBatchToolReceipt(client, scope, taskId, toolCallId, role, ref)).resolves.toBe(true)
    expect(query).toHaveBeenCalledTimes(2)
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('"sessionId"=$1')
      expect(sql).toContain('"turnId"=$2')
      expect(sql).toContain('"taskId"=$3')
      expect(params).toEqual([scope.sessionId, scope.sourceTurnId, taskId, toolCallId])
    }
  })

  it.each([
    ["missing call", (f: Fixture) => { f.items = [f.result] }],
    ["missing result", (f: Fixture) => { f.items = [f.call] }],
    ["duplicate call", (f: Fixture) => { f.items.push(f.call) }],
    ["duplicate result", (f: Fixture) => { f.items.push(f.result) }],
    ["missing event", (f: Fixture) => { f.events = [] }],
    ["duplicate event", (f: Fixture) => { f.events.push(f.event) }],
    ["foreign session", (f: Fixture) => { f.event.sessionId = "other" }],
    ["foreign turn", (f: Fixture) => { f.event.turnId = "other" }],
    ["foreign task", (f: Fixture) => { f.event.taskId = "other" }],
    ["wrong actor", (f: Fixture) => { f.event.actor = "user" }],
    ["wrong correlation", (f: Fixture) => { f.event.correlationId = "other" }],
    ["wrong item", (f: Fixture) => { f.event.itemId = "other" }],
    ["different step", (f: Fixture) => { f.result.stepId = "other" }],
    ["nonterminal result", (f: Fixture) => { f.result.status = "started" }],
    ["wrong output artifact", (f: Fixture) => { f.result.content.output.artifactRef.artifactId = "other" }],
    ["wrong event tool", (f: Fixture) => { f.event.payload.toolName = "other" }],
  ])("rejects %s", async (_label, mutate) => {
    const state = fixture("passed")
    mutate(state)
    const { client } = clientFor(state)
    await expect(readSelectedJobBatchToolReceipt(client, scope, taskId, toolCallId, "passed", ref)).resolves.toBe(false)
  })

  it("rejects a Reviewer decision or input reference that differs from the requested proof", async () => {
    for (const mutate of [
      (f: Fixture) => { if ("decision" in f.call.content.input) f.call.content.input.decision = "needs_revision" },
      (f: Fixture) => { if ("artifactRef" in f.call.content.input && f.call.content.input.artifactRef) f.call.content.input.artifactRef.version = 1 },
    ]) {
      const state = fixture("passed")
      mutate(state)
      await expect(readSelectedJobBatchToolReceipt(clientFor(state).client, scope, taskId, toolCallId, "passed", ref)).resolves.toBe(false)
    }
  })

  it("rejects an unbound Writer base or a tool call with extra input", async () => {
    const state = fixture("writer")
    if ("baseHash" in state.call.content.input) state.call.content.input.baseHash = "bad"
    await expect(readSelectedJobBatchToolReceipt(clientFor(state).client, scope, taskId, toolCallId, "writer", ref)).resolves.toBe(false)
  })
})

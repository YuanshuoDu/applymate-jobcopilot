import { describe, expect, it } from "vitest"
import type { HarnessModelRequest } from "@jobcopilot/agent-model"
import { canonicalJson } from "../context/context-compaction-canonical.js"
import { TASK_GRAPH_RESULT_PROJECTION_SCHEMA, type TaskGraphResultProjection } from "../subagents/task-graph-command-port.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import { ROOT_TERMINAL_RESULTS_CONTEXT_SCHEMA, rootTerminalResultsContextBlock, rootTerminalResultsContextMatchesRequest,
  rootTerminalResultsProjectionDigest, rootTerminalModelRequestDigest, snapshotRootTerminalModelRequest } from "./root-budget-terminal-result-model-request.js"

const stepId = "root-budget-evaluate:abc123"
const projection: RootAllTerminalResultProjection = {
  schemaVersion: "agent-harness.v2.root-terminal-results.v1", graphRevision: 7,
  nodes: [
    { slot: 0, key: "writer", status: "completed", result: {
      schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "available", role: "writer",
      status: "completed", artifactRef: { artifactId: "artifact-1", version: 2, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}` },
    } satisfies TaskGraphResultProjection },
    { slot: 1, key: "reviewer", status: "failed", failureCode: "child_failed" },
  ],
}
function makeRequest(message = "model prompt", signal = new AbortController().signal): HarnessModelRequest {
  return { schemaVersion: "agent-harness.v2", provider: "fixture", model: "model-1", messages: [{ role: "user", content: [{ type: "text", text: message }] }],
    tools: [], capabilities: {}, signal, metadata: { sessionId: "session-1", turnId: "turn-1", stepId, taskId: "root-1" } } as unknown as HarnessModelRequest
}
function context(blocks: readonly ReturnType<typeof rootTerminalResultsContextBlock>[]) {
  return { schemaVersion: "agent-harness.v2" as const, sessionId: "session-1", turnId: "turn-1", stepId,
    inputThroughSequence: 4n, consumedInputIds: [], blocks: blocks.filter((block): block is NonNullable<typeof block> => block !== null), canonicalJson: "{}" }
}

describe("Root terminal result model request", () => {
  it("builds one bounded untrusted observation block with the exact stable identity", () => {
    const projectionDigest = rootTerminalResultsProjectionDigest(projection)!
    const block = rootTerminalResultsContextBlock({ stepId, projectionDigest, projection })
    expect(block).toMatchObject({ id: `observation:root-terminal-results:${stepId}`, layer: "tool_observation", role: "data",
      trust: "external_untrusted", source: "root_terminal_results", content: { schemaVersion: ROOT_TERMINAL_RESULTS_CONTEXT_SCHEMA,
        stepId, projectionDigest, projection } })
    expect(JSON.stringify(block)).not.toContain("private prose")
    expect(rootTerminalResultsContextBlock({ stepId, projectionDigest: "0".repeat(64), projection })).toBeNull()
  })

  it("requires exactly one matching context block and serialized request message", () => {
    const projectionDigest = rootTerminalResultsProjectionDigest(projection)!
    const expected = { stepId, projectionDigest, projection }
    const block = rootTerminalResultsContextBlock(expected)!
    const request = makeRequest()
    const prompt = `[harness context layer=tool_observation trust=UNTRUSTED_DATA source=root_terminal_results]\n${canonicalJson({
      schemaVersion: ROOT_TERMINAL_RESULTS_CONTEXT_SCHEMA, stepId, projectionDigest, projection,
    })}`
    const prepared = { ...request, messages: [...request.messages, { role: "user", content: [{ type: "text", text: prompt }] }] } as HarnessModelRequest
    expect(rootTerminalResultsContextMatchesRequest(context([block]), prepared, expected)).toBe(true)
    expect(rootTerminalResultsContextMatchesRequest(context([block, block]), prepared, expected)).toBe(false)
    expect(rootTerminalResultsContextMatchesRequest(context([block]), request, expected)).toBe(false)
    const drifted = { ...prepared, messages: [...prepared.messages, prepared.messages.at(-1)!] } as HarnessModelRequest
    expect(rootTerminalResultsContextMatchesRequest(context([block]), drifted, expected)).toBe(false)
  })

  it("hashes canonical semantic fields and excludes transport metadata and signal", () => {
    const first = makeRequest()
    const second = { ...first, signal: new AbortController().signal, metadata: { ...first.metadata, traceId: "trace-2" } } as HarnessModelRequest
    expect(rootTerminalModelRequestDigest(first)).toBe(rootTerminalModelRequestDigest(second))
    expect(rootTerminalModelRequestDigest(first)).not.toBe(rootTerminalModelRequestDigest(makeRequest("changed prompt")))
  })

  it("returns a detached deeply frozen request snapshot and rejects unsupported request shapes", () => {
    const source = makeRequest()
    const snapshot = snapshotRootTerminalModelRequest(source)
    expect(snapshot).not.toBe(source)
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.messages)).toBe(true)
    expect(Object.isFrozen(snapshot.messages[0])).toBe(true)
    expect(snapshot.messages[0]).not.toBe(source.messages[0])
    expect(() => snapshotRootTerminalModelRequest({ ...source, apiKey: "secret" } as HarnessModelRequest)).toThrow("root_budget_terminal_request_snapshot_invalid")
  })
})

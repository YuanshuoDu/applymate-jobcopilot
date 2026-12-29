import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { Pool } from "pg"
import { describe, expect, it, vi } from "vitest"
import { redactSensitiveText } from "@jobcopilot/shared"
import { parseWorkerRouteSettingsVersion } from "@jobcopilot/shared/llm"
import { BYOK_FIXTURE_SETTINGS_VERSION, createByokUsageFixtureHandler, createPgByokUsageDatabase, isByokRecoveredTarget, readRestoredByokSearch } from "./task-graph-byok-usage-restart.fixture.js"
import { buildChildResumeObservations } from "./child-resume-observations.js"
import { contextToModelMessages } from "../turns/turn-engine-messages.js"
import type { StepContext } from "../context/step-context-builder.js"
import type { SubagentLease } from "./types.js"

function incoming(method: string, url: string, body: string, headers: Record<string, string> = {}): IncomingMessage {
  return Object.assign(Readable.from([body]), { method, url, headers }) as IncomingMessage
}
function outgoing() {
  const result = { status: 0, body: "", headersSent: false }
  const response = {
    get headersSent() { return result.headersSent },
    writeHead(status: number) { result.status = status; result.headersSent = true; return response },
    end(body?: Buffer) { result.body = body?.toString() ?? ""; return response },
  }
  return { response: response as unknown as ServerResponse, result }
}

describe("BYOK fixture settings version", () => {
  it("uses a version accepted by the shared strict parser", () => {
    expect(parseWorkerRouteSettingsVersion(BYOK_FIXTURE_SETTINGS_VERSION)).toBe(BYOK_FIXTURE_SETTINGS_VERSION)
  })
})

describe("bounded BYOK usage HTTP adapter", () => {
  it("forwards the exact route, body and authentication to the supplied real handler", async () => {
    const post = vi.fn(async (request: Request) => {
      expect(request.headers.get("x-agent-worker-secret")).toBe("synthetic-secret")
      expect(await request.json()).toEqual({ operation: "start" })
      return Response.json({ status: "started" })
    })
    const { response, result } = outgoing()
    await createByokUsageFixtureHandler(post)(incoming("POST", "/api/internal/agent-runtime/usage", '{"operation":"start"}', {
      "x-agent-worker-secret": "synthetic-secret", "content-type": "application/json",
    }), response)
    expect(post).toHaveBeenCalledTimes(1)
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body)).toEqual({ status: "started" })
  })

  it("rejects other paths, methods, oversized declared and streamed bodies before the handler", async () => {
    const post = vi.fn(async () => Response.json({}))
    for (const [method, path, body, headers, expected] of [
      ["GET", "/api/internal/agent-runtime/usage", "", {}, 404],
      ["POST", "/api/internal/agent-runtime/usage?x=1", "", {}, 404],
      ["POST", "/api/internal/agent-runtime/usage", "", { "content-length": "16385" }, 413],
      ["POST", "/api/internal/agent-runtime/usage", "x".repeat(16_385), {}, 413],
    ] as const) {
      const { response, result } = outgoing()
      await createByokUsageFixtureHandler(post)(incoming(method, path, body, headers), response)
      expect(result.status).toBe(expected)
    }
    expect(post).not.toHaveBeenCalled()
  })

  it("returns only a fixed unavailable response if the handler throws", async () => {
    const { response, result } = outgoing()
    await createByokUsageFixtureHandler(async () => { throw new Error("private-value") })(
      incoming("POST", "/api/internal/agent-runtime/usage", "{}"), response,
    )
    expect(result).toMatchObject({ status: 503, body: "" })
  })
})

describe("BYOK usage PG transaction adapter", () => {
  it("keeps parameterized statements and commit on one client", async () => {
    const query = vi.fn(async (text: string) => text === "COMMIT" ? { command: "COMMIT", rows: [] } : { rows: [{ value: 5 }] })
    const release = vi.fn()
    const pool = { connect: async () => ({ query, release }) } as unknown as Pick<Pool, "connect">
    const db = createPgByokUsageDatabase(pool)
    const rows = await db.$transaction(tx => tx.$queryRaw({ text: "SELECT $1", values: [5] }))
    expect(rows).toEqual([{ value: 5 }])
    expect(query.mock.calls).toEqual([["BEGIN"], ["SELECT $1", [5]], ["COMMIT"]])
    expect(release).toHaveBeenCalledWith(false)
  })

  it("rolls back failures and discards a connection if commit is not acknowledged", async () => {
    const query = vi.fn(async (text: string) => ({ command: text === "COMMIT" ? "ROLLBACK" : text, rows: [] }))
    const release = vi.fn()
    const db = createPgByokUsageDatabase({ connect: async () => ({ query, release }) } as unknown as Pick<Pool, "connect">)
    await expect(db.$transaction(async () => 1)).rejects.toThrow("usage_fixture_commit_failed")
    expect(query.mock.calls).toEqual([["BEGIN"], ["COMMIT"], ["ROLLBACK"]])
    expect(release).toHaveBeenCalledWith(true)
  })
})

describe("restored BYOK search", () => {
  const lease = { id: "child-a", userId: "owner-a", sessionId: "session-a", turnId: "turn-a",
    rootTaskId: "root-a", attemptCount: 2 } as SubagentLease
  const input = { target: "Software Engineer", location: "Dublin", limit: 10 }
  const output = { jobs: [{ id: "00000000-0000-4000-8000-000000000000", source: "greenhouse" }] }
  const scope = { sessionId: lease.sessionId, turnId: lease.turnId, taskId: lease.id, rootTaskId: lease.rootTaskId,
    stepId: "step-a", attempt: 1, ordinal: 1 }
  const call = { ...scope, id: "call-item-a", revision: 1, type: "tool_call", status: "completed",
    content: { toolCallId: "search-call-a", toolName: "jobs.search", input } }
  const result = { ...scope, id: "result-item-a", revision: 2, type: "tool_result", status: "completed",
    content: { toolCallId: "search-call-a", output, errorCode: null } }

  function request(rows: Record<string, unknown>[]) {
    const restored = buildChildResumeObservations(rows, lease)
    const blocks: StepContext["blocks"] = restored.observations.map(item => ({
      id: `observation:${item.id}`, layer: "tool_observation", role: "data", trust: "external_untrusted",
      source: "tool_or_subagent", content: item.content as StepContext["blocks"][number]["content"],
    }))
    return { messages: contextToModelMessages({ schemaVersion: "agent-harness.v2", sessionId: lease.sessionId,
      turnId: lease.turnId!, stepId: "step-b", inputThroughSequence: 0n, consumedInputIds: [], blocks, canonicalJson: "{}" }) }
  }

  it("reads one exact completed prior-attempt result from the actual projected tool messages", () => {
    const restored = request([call, result])
    expect(restored.messages).toEqual([
      { role: "assistant", content: [{ type: "tool_use", id: "search-call-a", name: "jobs.search", input }] },
      { role: "tool", content: [{ type: "tool_result", toolUseId: "search-call-a", content: expect.any(String) }] },
    ])
    const parsed = readRestoredByokSearch(restored, input)
    expect(parsed).toEqual({ result: { jobs: [{ id: redactSensitiveText(output.jobs[0]!.id), source: "greenhouse" }] } })
    expect(JSON.stringify(parsed)).toContain("[REDACTED_PHONE]")
    expect(JSON.stringify(parsed)).not.toContain(output.jobs[0]!.id)
  })

  it("rejects different input, missing results, failed results and ambiguous pairs", () => {
    const restored = request([call, result])
    expect(readRestoredByokSearch(restored, { ...input, location: "Berlin" })).toBeNull()
    expect(readRestoredByokSearch(request([call]), input)).toBeNull()
    expect(readRestoredByokSearch(request([call, { ...result, content: { ...result.content, errorCode: "tool_failed" } }]), input)).toBeNull()
    expect(readRestoredByokSearch({ messages: [...restored.messages, ...restored.messages] }, input)).toBeNull()
    expect(() => request([call, result, { ...result, id: "duplicate-result" }])).toThrow("child_resume_tool_result_conflict")
    expect(() => request([call, { ...result, rootTaskId: "foreign-root" }])).toThrow("child_resume_item_lineage")
  })

  it("rejects reordered, conflicting, wrong-role and malformed model messages", () => {
    const restored = request([call, result])
    const use = restored.messages[0]!, toolResult = restored.messages[1]!
    expect(readRestoredByokSearch({ messages: [toolResult, use] }, input)).toBeNull()
    expect(readRestoredByokSearch({ messages: [use, {
      role: "assistant", content: [{ type: "tool_use", id: "search-call-a", name: "jobs.search", input: { ...input, limit: 9 } }],
    }, toolResult] }, input)).toBeNull()
    expect(readRestoredByokSearch({ messages: [use, { ...toolResult, role: "user" }] }, input)).toBeNull()
    expect(readRestoredByokSearch({ messages: [use, { role: "tool", content: [{
      type: "tool_result", toolUseId: "search-call-a", content: "{broken-json",
    }] }] }, input)).toBeNull()
    const invalidUse = { role: "assistant", content: [{ type: "tool_use", id: null, name: "jobs.search", input }] } as unknown as typeof use
    expect(readRestoredByokSearch({ messages: [invalidUse, toolResult] }, input)).toBeNull()
  })
})

describe("BYOK recovered target", () => {
  const recovered = { enabled: true, mode: "resume-successive-replan", taskId: "child-a", expectedTaskId: "child-a",
    attempt: 3, previousAttempt: 2 }

  it("accepts only a newer attempt of the exact selected task in the enabled recovery mode", () => {
    expect(isByokRecoveredTarget(recovered)).toBe(true)
    for (const changed of [
      { attempt: 2 }, { attempt: 1 }, { taskId: "other-child" }, { mode: "park-successive-replan" },
      { enabled: false }, { previousAttempt: 0 }, { previousAttempt: -1 }, { previousAttempt: 1.5 },
      { previousAttempt: "2" }, { previousAttempt: NaN }, { previousAttempt: Infinity },
    ]) expect(isByokRecoveredTarget({ ...recovered, ...changed })).toBe(false)
  })
})

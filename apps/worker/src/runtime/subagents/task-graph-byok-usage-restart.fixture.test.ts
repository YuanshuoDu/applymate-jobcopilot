import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { Pool } from "pg"
import { describe, expect, it, vi } from "vitest"
import { createByokUsageFixtureHandler, createPgByokUsageDatabase } from "./task-graph-byok-usage-restart.fixture.js"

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

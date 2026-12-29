import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import type { Pool } from "pg"
import { isDeepStrictEqual } from "node:util"
import type { ModelMessage } from "@jobcopilot/agent-model"

export const BYOK_FIXTURE_SETTINGS_VERSION = "1"

export function isByokRecoveredTarget(input: {
  enabled: unknown; mode: unknown; taskId: unknown; expectedTaskId: unknown; attempt: unknown; previousAttempt: unknown
}): boolean {
  return input.enabled === true && input.mode === "resume-successive-replan"
    && typeof input.taskId === "string" && input.taskId.length > 0 && input.taskId === input.expectedTaskId
    && typeof input.attempt === "number" && Number.isSafeInteger(input.attempt)
    && typeof input.previousAttempt === "number" && Number.isSafeInteger(input.previousAttempt)
    && input.previousAttempt >= 1 && input.attempt > input.previousAttempt
}

export function readRestoredByokSearch(request: { readonly messages: readonly ModelMessage[] }, expectedInput: unknown): { result: unknown } | null {
  const uses: { id: unknown; position: number }[] = []
  let position = 0
  for (const message of request.messages) for (const part of message.content) {
    if (message.role === "assistant" && part.type === "tool_use" && part.name === "jobs.search"
      && isDeepStrictEqual(part.input, expectedInput)) uses.push({ id: part.id, position })
    position++
  }
  if (uses.length !== 1 || typeof uses[0]!.id !== "string" || !uses[0]!.id.trim()) return null
  const match = uses[0]!
  let useCount = 0, resultCount = 0, resultPosition = -1, resultContent: string | null = null
  position = 0
  for (const message of request.messages) for (const part of message.content) {
    if (message.role === "assistant" && part.type === "tool_use" && part.id === match.id) useCount++
    if (part.type === "tool_result" && part.toolUseId === match.id) {
      resultCount++
      if (message.role === "tool" && part.isError !== true && typeof part.content === "string") {
        resultPosition = position
        resultContent = part.content
      }
    }
    position++
  }
  if (useCount !== 1 || resultCount !== 1 || resultPosition <= match.position || resultContent === null) return null
  try { return { result: JSON.parse(resultContent) as unknown } } catch { return null }
}

const USAGE_PATH = "/api/internal/agent-runtime/usage"
const MAX_BODY_BYTES = 16_384
const CLOSE_TIMEOUT_MS = 5_000
type UsagePost = (request: Request) => Promise<Response>

/** Forward only the internal usage endpoint; never retain or log the request. */
export function createByokUsageFixtureHandler(post: UsagePost) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method !== "POST" || request.url !== USAGE_PATH) {
      response.writeHead(404).end()
      request.resume()
      return
    }
    const declared = request.headers["content-length"]
    if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
      response.writeHead(413).end()
      request.resume()
      return
    }
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        if (size > MAX_BODY_BYTES) {
          response.writeHead(413).end()
          request.resume()
          return
        }
        chunks.push(bytes)
      }
      const headers = new Headers()
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string") headers.set(name, value)
        else if (value) for (const item of value) headers.append(name, item)
      }
      const result = await post(new Request(`http://127.0.0.1${USAGE_PATH}`, {
        method: "POST", headers, body: Buffer.concat(chunks),
      }))
      response.writeHead(result.status, { "content-type": result.headers.get("content-type") ?? "application/json" })
      response.end(Buffer.from(await result.arrayBuffer()))
    } catch {
      if (!response.headersSent) response.writeHead(503)
      response.end()
    }
  }
}

/** Test-only server: loopback ephemeral port, with bounded shutdown and no request logging. */
export async function startByokUsageFixtureServer(post: UsagePost): Promise<{ endpointUrl: string; close(): Promise<void> }> {
  const handler = createByokUsageFixtureHandler(post)
  const pending = new Set<Promise<void>>()
  const server = createServer((request, response) => {
    const operation = handler(request, response)
    pending.add(operation)
    void operation.finally(() => pending.delete(operation))
  })
  const sockets = new Set<Socket>()
  server.on("connection", socket => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve() })
  })
  const address = server.address()
  if (!address || typeof address === "string") {
    server.close()
    throw new Error("usage_fixture_listen_failed")
  }
  let closing: Promise<void> | undefined
  return {
    endpointUrl: `http://127.0.0.1:${address.port}${USAGE_PATH}`,
    close() {
      return closing ??= new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          for (const socket of sockets) socket.destroy()
          reject(new Error("usage_fixture_close_timeout"))
        }, CLOSE_TIMEOUT_MS)
        server.close(async error => {
          if (error) { clearTimeout(timeout); reject(new Error("usage_fixture_close_failed")); return }
          await Promise.all([...pending])
          clearTimeout(timeout)
          resolve()
        })
        server.closeIdleConnections()
      })
    },
  }
}

type PrismaSql = { readonly text: string; readonly values: readonly unknown[] }
function prismaSql(value: unknown): PrismaSql {
  if (!value || typeof value !== "object") throw new TypeError("usage_fixture_invalid_sql")
  const sql = value as { text?: unknown; values?: unknown }
  if (typeof sql.text !== "string" || !Array.isArray(sql.values)) throw new TypeError("usage_fixture_invalid_sql")
  return { text: sql.text, values: sql.values }
}

/** Use the caller's isolated pool; broker applies the owner fence in this same transaction. */
export function createPgByokUsageDatabase(pool: Pick<Pool, "connect">) {
  return {
    async $transaction<T>(work: (tx: { $queryRaw<Row>(sql: unknown): Promise<Row> }) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      let discard = false
      try {
        await client.query("BEGIN")
        const result = await work({
          async $queryRaw<Row>(value: unknown): Promise<Row> {
            const sql = prismaSql(value)
            return (await client.query(sql.text, sql.values as never)).rows as Row
          },
        })
        const committed = await client.query("COMMIT")
        if (committed.command !== "COMMIT") { discard = true; throw new Error("usage_fixture_commit_failed") }
        return result
      } catch (error) {
        try { await client.query("ROLLBACK") } catch { discard = true }
        throw error
      } finally {
        client.release(discard)
      }
    },
  }
}

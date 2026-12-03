import { randomBytes, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import type { APIResponse, Browser, Page, Response } from "@playwright/test"
import type { Pool } from "pg"

const origin = "http://127.0.0.1:3100"
const deadline = 8_000
const jsonLimit = 16 * 1024
const streamLimit = 4 * 1024 * 1024
const sourceKey = /^src_[A-Za-z0-9_-]{43}$/
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))
type Scope = { userId: string; sessionId: string; turnId: string; rootTaskId: string }
type Check = { kind: string; minimum?: number; minimumPercent?: number; minimumItems?: number }
type Source = { nodeIndex: number; role: "scout" | "analyst"; goal: string; checks: readonly Check[] }
type Final = { finalItemId: string; text: string; graphRevision: number; historicalIndices: readonly number[]
  historicalKeys: readonly string[]; sources: readonly Source[]; privateValues: readonly string[] }
type Stream = { connected: boolean; items: { id: string; data: string }[]; terminal?: string; invalid?: boolean }
type ObservedWindow = Window & { reviewedFinalStream?: Stream }
type Http = Pick<Response | APIResponse, "status" | "headers" | "body">

export function requireReviewedFinalWorkbench(
  databaseUrl: string | null, redisUrl: string | null, env = process.env,
): boolean {
  if (env.AGENT_REVIEWED_FINAL_WORKBENCH_ORIGIN === undefined) return false
  assert(env.AGENT_REVIEWED_FINAL_WORKBENCH_ORIGIN === origin && env.AGENT_REVIEWED_FINAL_WORKBENCH_V5_ONLY === "true"
    && env.CI === "true"
    && env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true" && env.AGENT_RUNTIME_PG_TEST_DISPOSABLE === "true"
    && env.AGENT_TURN_REDIS_TEST_DISPOSABLE === "true" && databaseUrl && redisUrl
    && databaseUrl === env.DATABASE_URL && databaseUrl === env.DIRECT_URL && redisUrl === env.REDIS_URL
    && env.PLATFORM_ENV === "development" && env.RLS_RUNTIME_MODE === "off" && !env.AGENT_PREVIEW_FIXTURE
    && env.AUTH_URL === origin && env.NEXTAUTH_URL === origin, "guard")
  return true
}

class ProofError extends Error {}
function assert(condition: unknown, stage: string): asserts condition {
  if (!condition) throw new ProofError("reviewed_final_workbench_" + stage)
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function readPublicJson(text: string, privateValues: readonly string[]) {
  assert(Buffer.byteLength(text) <= jsonLimit, "public_bytes")
  assert(!/"(?:analystReplacement|proof)"\s*:/.test(text)
    && !/agent-harness\.v2\.task-graph-sources\.v5/.test(text)
    && !privateValues.some(value => value && text.includes(value)), "private_projection")
  try { return record(JSON.parse(text)) } catch { throw new ProofError("reviewed_final_workbench_json") }
}

export function reviewedFinalSourceKeys(stream: Stream, scope: Scope, final: Final): string[] {
  assert(stream.connected && !stream.invalid && stream.terminal, "sse_terminal")
  const owned = (value: Record<string, unknown> | undefined, type: string) => value?.type === type
    && value.sessionId === scope.sessionId && value.turnId === scope.turnId && value.taskId === scope.rootTaskId
    && value.itemId === final.finalItemId && typeof value.sequence === "string" && /^[1-9]\d{0,19}$/.test(value.sequence)
  const turn = readPublicJson(stream.terminal, final.privateValues)
  const items = stream.items.filter(item => item.id === final.finalItemId).map(item => readPublicJson(item.data, final.privateValues))
  const item = items[0], payload = record(item?.payload), turnPayload = record(turn?.payload)
  assert(items.length === 1 && owned(item, "item.completed") && owned(turn, "turn.completed")
    && BigInt(String(item?.sequence)) < BigInt(String(turn?.sequence))
    && payload?.itemId === final.finalItemId && payload.status === "completed" && turnPayload?.turnId === scope.turnId
    && turnPayload.taskId === scope.rootTaskId && turnPayload.finalItemId === final.finalItemId, "sse_binding")
  const content = record(payload.content), manifest = record(content?.taskGraphSources)
  const sources: unknown = manifest?.sources
  assert(content?.text === final.text && manifest?.schemaVersion === "agent-harness.v2.task-graph-sources.v2" && manifest.graphRevision === final.graphRevision
    && Object.keys(manifest).length === 4
    && JSON.stringify(manifest.historicalNodeIndices) === JSON.stringify(final.historicalIndices)
    && Array.isArray(sources) && sources.length === final.sources.length, "sse_manifest")
  const keys = sources.map((value, index) => {
    const source = record(value), expected = final.sources[index]
    assert(source?.nodeIndex === expected.nodeIndex && Object.keys(source).length === 6 && source.role === expected.role && source.taskStatus === "completed"
      && source.resultState === "valid" && source.roleResultStatus === "completed" && typeof source.sourceKey === "string"
      && sourceKey.test(source.sourceKey) && !final.historicalKeys.includes(source.sourceKey), "sse_source")
    return source.sourceKey
  })
  assert(new Set(keys).size === keys.length, "sse_duplicate")
  return keys
}

export async function assertReviewedFinalSourceHttp(response: Http, expected: Source | null, privateValues: readonly string[]) {
  assert(response.status() === (expected ? 200 : 404) && /^application\/json\b/i.test(response.headers()["content-type"] ?? ""), "http_status")
  const body = await response.body()
  assert(body.byteLength <= jsonLimit, "public_bytes")
  const value = readPublicJson(body.toString("utf8"), privateValues)
  assert(value && Object.keys(value).length === 1, "http_projection")
  if (!expected) {
    const error = record(value.error)
    assert(error?.code === "task_graph_source_unavailable" && Object.keys(error).length === 3
      && error.message === "Related task details are unavailable." && JSON.stringify(error.details) === "{}", "http_unavailable")
    return
  }
  const task = record(value?.task), verification = record(task?.verification)
  assert(response.headers()["cache-control"] === "private, no-store" && task?.goal === expected.goal && Object.keys(task).length === 6 && task.role === expected.role
    && task.taskStatus === "completed" && task.resultState === "valid" && task.roleResultStatus === "completed"
    && verification?.status === "passed", "http_detail")
  const checks: unknown = verification.checks
  assert(Array.isArray(checks) && checks.length === expected.checks.length && expected.checks.every(expectedCheck => checks.some(value => {
    const check = record(value)
    return check?.status === "passed" && Object.entries(expectedCheck).every(([key, value]) => check[key] === value)
  })), "http_checks")
}

// Serialized into the page. Consume a bounded clone of the Workbench's response without replacing it.
export function observeReviewedFinalWorkbenchStream(input: { path: string; scope: Scope; limit: number; frameLimit: number }) {
  const state: Stream = { connected: false, items: [] }
  ;(window as ObservedWindow).reviewedFinalStream = state
  const read = async (body: ReadableStream<Uint8Array>) => {
    const reader = body.getReader(), decoder = new TextDecoder()
    let tail = "", bytes = 0
    try {
      while (!state.terminal) {
        const { done, value } = await reader.read()
        if (done || (bytes += value.byteLength) > input.limit) throw new Error("sse_bounds")
        tail += decoder.decode(value, { stream: true })
        const frames = tail.split("\n\n")
        tail = frames.pop() ?? ""
        for (const frame of frames) {
          if (!frame.startsWith("event: item.completed\n") && !frame.startsWith("event: turn.completed\n")) continue
          const data = frame.split("\n").find(line => line.startsWith("data: "))?.slice(6)
          if (!data) throw new Error("sse_data")
          const row = JSON.parse(data)
          if (row.sessionId !== input.scope.sessionId || row.turnId !== input.scope.turnId || row.taskId !== input.scope.rootTaskId) continue
          if (new TextEncoder().encode(data).byteLength > input.frameLimit) throw new Error("sse_frame")
          if (row.type === "turn.completed") { state.terminal = data; break }
          if (row.type === "item.completed" && typeof row.itemId === "string" && typeof row.payload?.content?.text === "string") {
            if (state.items.length === 16) throw new Error("sse_items")
            state.items.push({ id: row.itemId, data })
          }
        }
      }
    } finally { void reader.cancel().catch(() => undefined); reader.releaseLock() }
  }
  const fetcher = window.fetch
  window.fetch = async (...args) => {
    const response = await fetcher.apply(window, args)
    const url = new URL(response.url, location.href)
    if (!state.connected && url.origin === location.origin && url.pathname === input.path && response.status === 200
      && response.headers.get("content-type")?.startsWith("text/event-stream")) {
      const body = response.clone().body
      if (body) { state.connected = true; void read(body).catch(() => { state.invalid = true }) }
    }
    return response
  }
}

async function login(browser: Browser, id: string, password: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: origin, serviceWorkers: "block", viewport: { width: 1440, height: 900 } })
  await context.routeWebSocket("**/*", socket => socket.close())
  await context.route("**/*", route => {
    const request = route.request(), url = new URL(request.url()), method = request.method()
    return url.origin === origin && (method === "GET" || method === "HEAD"
      || method === "POST" && url.pathname === "/api/auth/callback/credentials") ? route.continue() : route.abort()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(deadline)
  page.setDefaultNavigationTimeout(deadline)
  await page.goto("/login")
  await page.getByPlaceholder("you@example.com").fill(id + "@example.invalid")
  await page.locator('input[type="password"]').fill(password)
  await page.getByRole("button", { name: /^(Sign in|Log in)$/ }).click()
  await page.waitForURL(url => url.origin === origin && url.pathname === "/")
  const session = await page.request.get("/api/auth/session", { maxRedirects: 0, timeout: deadline })
  assert(session.ok() && record(record(await session.json())?.user)?.id === id, "login")
  return page
}

async function prepareLogin(database: Pool, scope: Scope, credentials: { password: string; foreign: string; flag: string }) {
  const bcrypt = webRequire("bcryptjs") as { hash(password: string, cost: number): Promise<string> }
  const hash = await bcrypt.hash(credentials.password, 10)
  const { userId, sessionId, turnId, rootTaskId } = scope
  const { foreign, flag } = credentials
  const inserted = await database.query(`WITH owner AS (
    UPDATE "User" u SET "password" = $6, "onboardedAt" = NOW()
    FROM "agent_sessions" s JOIN "agent_turns" t ON t."sessionId" = s."id" AND t."userId" = s."userId"
    WHERE current_database() = 'applymate_agent_brain_ci' AND u."id" = $1 AND u."email" = $1 || '@example.invalid'
      AND u."password" IS NULL AND u."onboardedAt" IS NULL AND s."userId" = u."id" AND s."id" = $2
      AND s."source" = 'test' AND t."id" = $3 AND t."rootTaskId" = $4 RETURNING u."id"
  ), foreign_user AS (
    INSERT INTO "User" ("id", "email", "password", "onboardedAt", "updatedAt")
    SELECT $5, $5 || '@example.invalid', $6, NOW(), NOW() FROM owner RETURNING "id"
  ) INSERT INTO "PlatformFeatureFlag"
    ("id", "key", "environment", "enabled", "rolloutPercent", "targetPlans", "targetUserIds", "status", "version", "createdById", "updatedById", "createdAt", "updatedAt")
    SELECT $7, 'AGENT_EVENT_SSE_V2', 'development', true, 0, ARRAY[]::"Plan"[], ARRAY[owner."id"], 'active', 1, owner."id", owner."id", NOW(), NOW()
    FROM owner CROSS JOIN foreign_user`, [userId, sessionId, turnId, rootTaskId, foreign, hash, flag])
  assert(inserted.rowCount === 1, "login_scope")
  return async () => {
    await database.query(`WITH flag AS (DELETE FROM "PlatformFeatureFlag" WHERE "id" = $1 AND "targetUserIds" = ARRAY[$2]::text[]),
      foreign_user AS (DELETE FROM "User" WHERE "id" = $3 AND "password" = $4)
      UPDATE "User" SET "password" = NULL, "onboardedAt" = NULL WHERE "id" = $2 AND "password" = $4`, [flag, userId, foreign, hash])
  }
}

export async function openReviewedFinalWorkbench(database: Pool, scope: Scope) {
  let browser: Browser | undefined, disposeLogin: (() => Promise<void>) | undefined
  const close = async () => {
    try { try { await browser?.close() } finally { await disposeLogin?.() } }
    catch { throw new ProofError("reviewed_final_workbench_cleanup") }
  }
  try {
    assert(/^p3-task-graph-resume-user-[0-9a-f-]{36}$/.test(scope.userId), "login_scope")
    const password = randomBytes(24).toString("base64url"), foreign = "reviewed-final-foreign-" + randomUUID()
    disposeLogin = await prepareLogin(database, scope, { password, foreign, flag: randomUUID() })
    const { chromium } = await import("@playwright/test")
    browser = await chromium.launch({ timeout: deadline, args: [
      "--proxy-server=http://egress-disabled.invalid:9", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-bypass-list=<-loopback>;127.0.0.1:3100",
    ] })
    const [page, foreignPage] = await Promise.all([login(browser, scope.userId, password), login(browser, foreign, password)])
    const sessionPath = "/api/agent/sessions/" + encodeURIComponent(scope.sessionId)
    await page.addInitScript(observeReviewedFinalWorkbenchStream, { path: sessionPath + "/events", scope, limit: streamLimit, frameLimit: jsonLimit })
    await page.goto("/?page=agent&sessionId=" + encodeURIComponent(scope.sessionId))
    await page.waitForFunction(() => (window as ObservedWindow).reviewedFinalStream?.connected)
    const verify = async (final: Final) => {
      try {
        await page.waitForFunction(() => {
          const stream = (window as ObservedWindow).reviewedFinalStream
          return stream?.terminal || stream?.invalid
        })
        const stream = await page.evaluate(() => (window as ObservedWindow).reviewedFinalStream)
        assert(stream, "sse_missing")
        const keys = reviewedFinalSourceKeys(stream, scope, final)
        const path = (key: string) => sessionPath + "/final-items/" + encodeURIComponent(final.finalItemId) + "/task-graph-sources/" + key
        const selector = await page.evaluate(id => CSS.escape(id), final.finalItemId)
        const sources = page.locator(`[data-agent-harness-item="${selector}"] [data-agent-related-task-sources="true"]`)
        await sources.waitFor()
        const buttons = sources.getByRole("button")
        assert(await buttons.count() === keys.length, "card_sources")
        for (const [index, key] of keys.entries()) {
          const expected = final.sources[index]
          const [response] = await Promise.all([page.waitForResponse(response => response.url() === origin + path(key)
            && response.request().method() === "GET"), buttons.nth(index).click()])
          await assertReviewedFinalSourceHttp(response, expected, final.privateValues)
          const detail = sources.locator('[data-task-graph-source-detail="true"]')
          const report = detail.locator('[data-task-graph-verification="passed"]')
          await report.waitFor()
          assert((await detail.innerText()).includes(expected.goal) && await report.locator("li").count() === expected.checks.length, "card_detail")
          await buttons.nth(index).click()
        }
        await Promise.all([...final.historicalKeys.map(key => ({ key, page })), ...keys.map(key => ({ key, page: foreignPage }))]
          .map(async target => assertReviewedFinalSourceHttp(await target.page.request.get(path(target.key),
            { maxRedirects: 0, timeout: deadline }), null, final.privateValues)))
      } catch (error) { throw error instanceof ProofError ? error : new ProofError("reviewed_final_workbench_readback") }
    }
    return { verify, close }
  } catch (error) {
    try { await close() } catch { throw new ProofError("reviewed_final_workbench_cleanup") }
    throw error instanceof ProofError ? error : new ProofError("reviewed_final_workbench_setup")
  }
}

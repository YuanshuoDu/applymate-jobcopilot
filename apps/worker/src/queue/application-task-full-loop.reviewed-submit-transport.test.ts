import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
// @ts-expect-error This fixture is JavaScript and is exercised through its runtime contract.
import { provisionReviewedSubmitTransport, REVIEWED_MULTIPART_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

const token = "00000000-0000-4000-8000-000000000000"
const boundary = "fixture-boundary"
const cleanup: string[] = []

afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

function makePage() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const frame = {}
  return {
    page: {
      url: () => REVIEWED_MULTIPART_URL,
      mainFrame: () => frame,
      on: (event: string, listener: (...args: unknown[]) => void) => listeners.set(event, [...(listeners.get(event) ?? []), listener]),
      once: (event: string, listener: (...args: unknown[]) => void) => listeners.set(event, [...(listeners.get(event) ?? []), listener]),
      off: (event: string, listener: (...args: unknown[]) => void) => listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== listener)),
    },
    emit(event: string, value: unknown) { for (const listener of listeners.get(event) ?? []) listener(value) },
    frame,
  }
}

function makeRequest(body: Buffer | null | (() => Buffer | null), frame: object) {
  return {
    method: () => "POST",
    url: () => REVIEWED_MULTIPART_URL,
    redirectedFrom: () => null,
    isNavigationRequest: () => true,
    frame: () => frame,
    postDataBuffer: () => typeof body === "function" ? body() : body,
    headersArray: async () => [{ name: "content-type", value: `multipart/form-data; boundary=${boundary}` }],
  }
}

async function observe(body: Buffer | null | (() => Buffer | null)) {
  const dir = await mkdtemp(join(tmpdir(), "reviewed-submit-transport-"))
  cleanup.push(dir)
  const resumePath = join(dir, "approved.pdf")
  await writeFile(resumePath, Buffer.from("%PDF-fixture"))
  const reports: string[] = []
  const harness = makePage()
  const transport = await provisionReviewedSubmitTransport({
    socketPath: "unused-synthetic-socket", ca: "unused-synthetic-ca", resumePath,
    expectedFirstName: "Fixture", report: (marker: string) => reports.push(marker),
  })(harness.page as never, { method: "POST", url: REVIEWED_MULTIPART_URL }, token)
  expect(transport).not.toBeNull()
  harness.emit("request", makeRequest(body, harness.frame))
  await vi.waitFor(() => expect(reports).toHaveLength(2))
  return reports
}

describe("reviewed synthetic multipart capture diagnostics", () => {
  it.each([
    ["missing", null],
    ["empty", Buffer.alloc(0)],
    ["oversized", Buffer.alloc(5 * 1024 * 1024 + 256 * 1024 + 1)],
  ])("keeps body %s unavailable under the existing outcome", async (_label, body) => {
    await expect(observe(body as Buffer | null)).resolves.toEqual([
      "REVIEWED_MULTIPART_CAPTURE attachment_unavailable",
      "REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC request_body_unavailable",
    ])
  })

  it("distinguishes a rejected multipart attachment without exposing data", async () => {
    const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name=first_name\r\n\r\nFixture\r\n--${boundary}--\r\n`)
    await expect(observe(body)).resolves.toEqual([
      "REVIEWED_MULTIPART_CAPTURE attachment_unavailable",
      "REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC multipart_attachment_rejected",
    ])
  })

  it("classifies a thrown request observation without including its error", async () => {
    await expect(observe(() => { throw new Error("private request detail") })).resolves.toEqual([
      "REVIEWED_MULTIPART_CAPTURE attachment_unavailable",
      "REVIEWED_MULTIPART_CAPTURE_DIAGNOSTIC capture_observation_failed",
    ])
  })
})

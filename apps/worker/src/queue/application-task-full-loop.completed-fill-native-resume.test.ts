import { beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
// @ts-expect-error The fixture-only ESM module is loaded directly by Vitest.
import { prepareFixtureApprovedResume } from "./application-task-full-loop.completed-fill-native-resume.fixture.mjs"

const files = vi.hoisted(() => ({ stat: vi.fn(), readFile: vi.fn() }))
vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(), stat: files.stat, readFile: files.readFile,
}))

const expectedUrl = "https://boards.greenhouse.io/example-reviewed-native/jobs/1"
const resumePath = "/fixture/approved-resume.pdf"
const approved = Buffer.from("%PDF-1.0\r\nsynthetic-only\r\n", "ascii")
const metadata = { name: "approved-resume.pdf", type: "application/pdf", size: approved.length }
type FileMetadata = typeof metadata
type Prepared = { approvedAttachment: Buffer; placeApprovedResume?(signal: AbortSignal): Promise<boolean> }

function fixture(nativeResume: boolean | "path-attested" | undefined = true) {
  const count = vi.fn(async () => 1)
  const evaluate = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValueOnce([]).mockResolvedValueOnce([metadata])
  const setInputFiles = vi.fn(async (..._args: unknown[]) => undefined)
  const pathSetInputFiles = vi.fn(async (_filePath: string) => undefined)
  const elementHandle = vi.fn(async () => ({ evaluate, setInputFiles }))
  type Locator = { count: typeof count; elementHandle: typeof elementHandle; first(): Locator; isVisible(): Promise<boolean>; setInputFiles: typeof pathSetInputFiles }
  const locator: Locator = { count, elementHandle, first: () => locator, isVisible: async () => true, setInputFiles: pathSetInputFiles }
  const page = { url: vi.fn(() => expectedUrl), locator: vi.fn(() => locator) }
  const options = { page, intent: { url: expectedUrl, method: "POST" }, expectedUrl, resumePath, maxBytes: 512, nativeResume }
  return { page, options, count, evaluate, elementHandle, setInputFiles, pathSetInputFiles,
    prepare: (): Promise<Prepared | null> => prepareFixtureApprovedResume(options) }
}

beforeEach(() => {
  files.stat.mockReset().mockResolvedValue({ isFile: () => true, size: approved.length })
  files.readFile.mockReset().mockImplementation(async () => Buffer.from(approved))
})

describe("fixture-approved native resume", () => {
  it("uses the same approved bytes, base filename and PDF MIME once in the exact input", async () => {
    const test = fixture(), signal = new AbortController().signal
    const prepared = (await test.prepare())!
    expect(files.stat).toHaveBeenCalledExactlyOnceWith(resumePath)
    expect(files.readFile).toHaveBeenCalledExactlyOnceWith(resumePath)
    expect(prepared.approvedAttachment).toEqual(approved)
    expect(test.page.locator).not.toHaveBeenCalled()

    await expect(prepared.placeApprovedResume?.(signal)).resolves.toBe(true)
    await expect(prepared.placeApprovedResume?.(signal)).resolves.toBe(false)
    expect(test.page.locator).toHaveBeenCalledExactlyOnceWith("#resume")
    expect(test.elementHandle).toHaveBeenCalledExactlyOnceWith({ timeout: 1_000 })
    expect(test.evaluate).toHaveBeenCalledTimes(2)
    expect(test.evaluate).toHaveBeenCalledWith(expect.any(Function), expectedUrl)
    expect(test.setInputFiles).toHaveBeenCalledExactlyOnceWith(
      { name: metadata.name, mimeType: metadata.type, buffer: approved }, { timeout: 1_000 },
    )
    expect(test.setInputFiles.mock.calls).toHaveLength(1)
    expect(files.readFile).toHaveBeenCalledOnce()
  })

  it("uploads the real path then materializes only its digest-matching DOM bytes", async () => {
    const test = fixture("path-attested"), signal = new AbortController().signal
    const digest = createHash("sha256").update(approved).digest("hex")
    const prepared = (await test.prepare())!
    test.evaluate.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce({ ...metadata, sha256: digest, base64: approved.toString("base64") })
      .mockResolvedValueOnce({ ...metadata, sha256: digest })

    await expect(prepared.placeApprovedResume?.(signal)).resolves.toBe(true)
    expect(test.pathSetInputFiles).toHaveBeenCalledExactlyOnceWith(resumePath)
    expect(test.setInputFiles).toHaveBeenCalledExactlyOnceWith(
      { name: metadata.name, mimeType: metadata.type, buffer: approved }, { timeout: 1_000 },
    )
    expect(test.evaluate).toHaveBeenCalledTimes(3)
  })

  it.each(["filename", "MIME", "size", "digest"] as const)("rejects a path-backed DOM file with a changed %s", async fault => {
    const test = fixture("path-attested"), digest = createHash("sha256").update(approved).digest("hex")
    const uploaded = { ...metadata, sha256: digest, base64: approved.toString("base64") }
    if (fault === "filename") uploaded.name = "different.pdf"
    if (fault === "MIME") uploaded.type = "text/plain"
    if (fault === "size") uploaded.size += 1
    if (fault === "digest") uploaded.sha256 = "0".repeat(64)
    const prepared = (await test.prepare())!
    test.evaluate.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce(uploaded)

    await expect(prepared.placeApprovedResume?.(new AbortController().signal)).resolves.toBe(false)
    expect(test.pathSetInputFiles).toHaveBeenCalledExactlyOnceWith(resumePath)
    expect(test.setInputFiles).not.toHaveBeenCalled()
  })

  it("does not materialize if the approved signal aborts during DOM byte readback", async () => {
    const test = fixture("path-attested"), controller = new AbortController()
    const digest = createHash("sha256").update(approved).digest("hex"), prepared = (await test.prepare())!
    test.evaluate.mockReset().mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      controller.abort()
      return { ...metadata, sha256: digest, base64: approved.toString("base64") }
    })

    await expect(prepared.placeApprovedResume?.(controller.signal)).resolves.toBe(false)
    expect(test.pathSetInputFiles).toHaveBeenCalledExactlyOnceWith(resumePath)
    expect(test.setInputFiles).not.toHaveBeenCalled()
  })

  it("does not report success if the signal aborts during final locator recheck", async () => {
    const test = fixture("path-attested"), controller = new AbortController()
    const digest = createHash("sha256").update(approved).digest("hex"), prepared = (await test.prepare())!
    test.evaluate.mockReset().mockResolvedValueOnce([])
      .mockResolvedValueOnce({ ...metadata, sha256: digest, base64: approved.toString("base64") })
      .mockResolvedValueOnce({ ...metadata, sha256: digest })
    test.count.mockReset().mockResolvedValueOnce(1).mockResolvedValueOnce(1)
      .mockImplementationOnce(async () => { controller.abort(); return 1 })

    await expect(prepared.placeApprovedResume?.(controller.signal)).resolves.toBe(false)
    expect(test.pathSetInputFiles).toHaveBeenCalledExactlyOnceWith(resumePath)
    expect(test.setInputFiles).toHaveBeenCalledOnce()
  })

  it("rejects a changed file after in-memory materialization", async () => {
    const test = fixture("path-attested"), digest = createHash("sha256").update(approved).digest("hex")
    const prepared = (await test.prepare())!
    test.evaluate.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce({ ...metadata, sha256: digest, base64: approved.toString("base64") })
      .mockResolvedValueOnce({ ...metadata, sha256: "0".repeat(64) })

    await expect(prepared.placeApprovedResume?.(new AbortController().signal)).resolves.toBe(false)
    expect(test.pathSetInputFiles).toHaveBeenCalledExactlyOnceWith(resumePath)
    expect(test.setInputFiles).toHaveBeenCalledOnce()
  })

  it("keeps the existing snapshot-only path when the guarded mode is absent", async () => {
    const test = fixture()
    const prepared = await prepareFixtureApprovedResume({ ...test.options, nativeResume: undefined })
    expect(prepared).toEqual({ approvedAttachment: approved })
    expect(test.page.url).not.toHaveBeenCalled()
  })

  it.each(["wrong page", "wrong intent", "not a PDF", "changed size", "above limit"] as const)(
    "declines to bind an upload with %s", async fault => {
      const test = fixture()
      if (fault === "wrong page") test.page.url.mockReturnValueOnce("https://fixture.invalid/wrong")
      if (fault === "wrong intent") test.options.intent.method = "GET"
      if (fault === "not a PDF") files.readFile.mockResolvedValueOnce(Buffer.alloc(approved.length))
      if (fault === "changed size") files.readFile.mockResolvedValueOnce(Buffer.alloc(approved.length + 1))
      if (fault === "above limit") test.options.maxBytes = approved.length - 1
      await expect(test.prepare()).resolves.toBeNull()
      expect(test.page.locator).not.toHaveBeenCalled()
      if (fault === "wrong page" || fault === "wrong intent") expect(files.readFile).not.toHaveBeenCalled()
    },
  )

  it.each(["ambiguous input", "wrong form", "occupied input", "navigation", "abort"] as const)(
    "does not place bytes after %s", async fault => {
      const test = fixture(), controller = new AbortController()
      const prepared = (await test.prepare())!
      if (fault === "ambiguous input") test.count.mockResolvedValueOnce(2)
      if (fault === "wrong form") test.evaluate.mockReset().mockResolvedValueOnce(null)
      if (fault === "occupied input") test.evaluate.mockReset().mockResolvedValueOnce([metadata])
      if (fault === "navigation") test.page.url.mockReturnValueOnce("https://fixture.invalid/wrong")
      if (fault === "abort") test.evaluate.mockReset().mockImplementationOnce(async () => { controller.abort(); return [] })
      await expect(prepared.placeApprovedResume?.(controller.signal)).resolves.toBe(false)
      expect(test.setInputFiles).not.toHaveBeenCalled()
      await expect(prepared.placeApprovedResume?.(new AbortController().signal)).resolves.toBe(false)
    },
  )

  it("requires the same file metadata after attachment and fails closed on cancellation during placement", async () => {
    const badMetadata = fixture()
    const first = (await badMetadata.prepare())!
    badMetadata.evaluate.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...metadata, type: "text/plain" }])
    await expect(first.placeApprovedResume?.(new AbortController().signal)).resolves.toBe(false)

    const cancelled = fixture(), controller = new AbortController()
    const second = (await cancelled.prepare())!
    cancelled.setInputFiles.mockImplementationOnce(async () => { controller.abort() })
    await expect(second.placeApprovedResume?.(controller.signal)).resolves.toBe(false)
    expect(cancelled.setInputFiles).toHaveBeenCalledOnce()
  })
})

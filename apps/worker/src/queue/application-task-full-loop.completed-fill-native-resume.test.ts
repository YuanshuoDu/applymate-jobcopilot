import { beforeEach, describe, expect, it, vi } from "vitest"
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

function fixture(nativeResume: boolean | undefined = true) {
  const count = vi.fn(async () => 1)
  const evaluate = vi.fn<() => Promise<FileMetadata[] | null>>().mockResolvedValueOnce([]).mockResolvedValueOnce([metadata])
  const setInputFiles = vi.fn(async () => undefined)
  const elementHandle = vi.fn(async () => ({ evaluate, setInputFiles }))
  const page = { url: vi.fn(() => expectedUrl), locator: vi.fn(() => ({ count, elementHandle })) }
  const options = { page, intent: { url: expectedUrl, method: "POST" }, expectedUrl, resumePath, maxBytes: 512, nativeResume }
  return { page, options, count, evaluate, elementHandle, setInputFiles,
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

import { createHash, webcrypto } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { bindReviewedMultipartBody, parseReviewedMultipartReceiverAttachment, reviewedRequestProjectionOutcome
} from "./application-task-full-loop.reviewed-multipart-body.mjs"

const fileName = "approved-resume.pdf"
const coverLetter = "Exact approved cover letter"
const firstName = "Ada"
const approvedAttachment = Buffer.from("%PDF-approved-resume-bytes")
const maxBodyBytes = 1024 * 1024
const attachmentHash = createHash("sha256").update(approvedAttachment).digest("hex")

async function encodedForm(resumeBytes: Uint8Array) {
  const form = new FormData()
  const fileBuffer = new ArrayBuffer(resumeBytes.byteLength)
  new Uint8Array(fileBuffer).set(resumeBytes)
  form.append("resume", new Blob([fileBuffer], { type: "application/pdf" }), fileName)
  form.append("first_name", firstName)
  form.append("cover_letter", coverLetter)
  const request = new Request("https://fixture.invalid/submit", { method: "POST", body: form })
  return { body: Buffer.from(await request.arrayBuffer()), contentType: request.headers.get("content-type") ?? "" }
}

type TestFile = { name: string; type: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }
type TestInput = { files: TestFile[] }
type BrowserBinding = { attachmentHash: string; fileName: string; maxBodyBytes: number }
type BrowserPredicate = () => boolean
type BrowserEvaluation = (binding: BrowserBinding) => Promise<Record<string, boolean>>

function testFile(bytes: Uint8Array, name = fileName, type = "application/pdf", size = bytes.byteLength): TestFile {
  const data = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(data).set(bytes)
  return { name, type, size, arrayBuffer: async () => data }
}

async function inBrowser(input: TestInput, run: () => unknown) {
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const oldCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto")
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelectorAll: () => [input] } })
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto })
  try { return await run() }
  finally {
    if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument)
    else Reflect.deleteProperty(globalThis, "document")
    if (oldCrypto) Object.defineProperty(globalThis, "crypto", oldCrypto)
    else Reflect.deleteProperty(globalThis, "crypto")
  }
}

function pageWithFile(overrides: Record<string, boolean> = {}, throwOnWait = false, driftAfterWait = false) {
  const input: TestInput = { files: [] }
  const readyFile = testFile(approvedAttachment)
  let predicatePolls = 0
  const postWaitFile = overrides.browserFilePresent === false ? undefined
    : testFile(overrides.browserFileBytesMatch === false ? Buffer.from("%PDF-different-resume") : approvedAttachment,
      overrides.browserFileNameMatches === false ? "other.pdf" : fileName,
      overrides.browserFileMimeValid === false ? "text/plain" : "application/pdf",
      overrides.browserFileSizeNonempty === false ? 0 : overrides.browserFileSizeWithinLimit === false ? maxBodyBytes + 1 : approvedAttachment.length)
  const page = {
    waitForFunction: vi.fn(async (operation: unknown, _arg: undefined, options: { timeout: number }) => {
      if (throwOnWait) throw new Error("private fixture detail")
      expect(options.timeout).toBe(45_000)
      if (typeof operation !== "function") throw new Error("Missing readiness predicate")
      const predicate = operation as BrowserPredicate
      await inBrowser(input, () => {
        input.files = []
        expect(predicate()).toBe(false)
        predicatePolls += 1
        input.files = [readyFile]
        expect(predicate()).toBe(true)
        predicatePolls += 1
      })
      return { dispose: vi.fn().mockResolvedValue(undefined) }
    }),
    evaluate: vi.fn(async (operation: unknown, _binding: BrowserBinding) => {
      if (typeof operation !== "function") throw new Error("Missing selected-file evidence read")
      input.files = driftAfterWait || !postWaitFile ? [] : [postWaitFile]
      return inBrowser(input, () => (operation as BrowserEvaluation)(_binding))
    }),
  }
  return { page, predicatePolls: () => predicatePolls }
}

async function capture(body: Buffer, contentType: string, pageState = pageWithFile()) {
  return bindReviewedMultipartBody({ page: pageState.page, body, contentType, approvedAttachment, fileName, expectedFirstName: firstName,
    expectedCoverLetter: coverLetter, maxBodyBytes })
}

describe("reviewed multipart body binding", () => {
  it("validates the complete synthetic receiver attachment with its exact fields", async () => {
    const complete = await encodedForm(approvedAttachment)
    const attachment = await parseReviewedMultipartReceiverAttachment({ body: complete.body, contentType: complete.contentType,
      expectedCoverLetter: coverLetter, maxBodyBytes })
    expect(attachment?.name === fileName && attachment?.bytes.equals(approvedAttachment)).toBe(true)
    const malformed = Buffer.concat([complete.body, Buffer.from("extra")])
    expect(await parseReviewedMultipartReceiverAttachment({ body: malformed, contentType: complete.contentType,
      expectedCoverLetter: coverLetter, maxBodyBytes }) === null).toBe(true)
  })

  it("classifies the production paused-request projection without exposing body values", async () => {
    const projected = await encodedForm(Buffer.alloc(0)), complete = await encodedForm(approvedAttachment)
    const input = { method: "POST", contentType: projected.contentType, body: projected.body, fieldName: "cover_letter", text: coverLetter }
    expect(reviewedRequestProjectionOutcome({ ...input, contentLength: String(complete.body.length) })).toBe("length_mismatch")
    expect(reviewedRequestProjectionOutcome(input)).toBe("accepted")
    expect(reviewedRequestProjectionOutcome({ ...input, text: "different approved text" })).toBe("rejected")
  })

  it("reconstructs only a CDP-empty file part after exact DOM file proof", async () => {
    const projected = await encodedForm(Buffer.alloc(0))
    const pageState = pageWithFile()
    const result = await capture(projected.body, projected.contentType, pageState)

    expect(result.status).toBe("bound")
    expect(result.checks).toMatchObject({ filePartPresent: true, fileSizeNonempty: false, browserFileBytesMatch: true,
      multipartBodyReencoded: true, finalBodyValid: true })
    expect(Object.values(result.checks).every(value => typeof value === "boolean")).toBe(true)
    if (result.status !== "bound") throw new Error("Validated multipart body was unavailable")
    const responseBody = new Uint8Array(result.body.byteLength)
    responseBody.set(result.body)
    const parsed = await new Response(responseBody, { headers: { "content-type": result.contentType } }).formData()
    const received = parsed.get("resume")
    expect(received instanceof Blob).toBe(true)
    if (!(received instanceof Blob)) throw new Error("Synthetic resume was not a file")
    expect(Buffer.from(await received.arrayBuffer()).equals(approvedAttachment)).toBe(true)
    expect(parsed.get("cover_letter")).toBe(coverLetter)
    expect(parsed.get("first_name")).toBe(firstName)
  })

  it("synchronously polls an initially empty input until one exact PDF is ready, then re-reads and hashes it", async () => {
    const projected = await encodedForm(Buffer.alloc(0))
    const pageState = pageWithFile()
    const result = await capture(projected.body, projected.contentType, pageState)

    expect(result.status).toBe("bound")
    expect(result.checks.browserFileBytesMatch).toBe(true)
    expect(pageState.predicatePolls()).toBe(2)
    expect(pageState.page.waitForFunction).toHaveBeenCalledOnce()
    expect(pageState.page.evaluate).toHaveBeenCalledOnce()
  })

  it("fails closed if the exact input changes after readiness and before the digest read", async () => {
    const projected = await encodedForm(Buffer.alloc(0))
    const result = await capture(projected.body, projected.contentType, pageWithFile({}, false, true))

    expect(result.status).toBe("attachment_unavailable")
    expect("body" in result).toBe(false)
  })

  it("preserves a complete captured native body when its file matches the approval", async () => {
    const original = await encodedForm(approvedAttachment)
    const result = await capture(original.body, original.contentType)

    expect(result.status).toBe("bound")
    expect(result.checks).toMatchObject({ fileSizeNonempty: true, attachmentBytesMatch: true, multipartBodyReencoded: false,
      finalBodyValid: true })
    if (result.status !== "bound") throw new Error("Validated multipart body was unavailable")
    expect(result.body.equals(original.body)).toBe(true)
  })

  it("reports only a fixed helper stage when multipart or browser evidence throws", async () => {
    const original = await encodedForm(approvedAttachment)
    const malformed = await capture(original.body, "multipart/form-data")
    expect(malformed.status).toBe("attachment_unavailable")
    if (malformed.status !== "attachment_unavailable") throw new Error("Malformed multipart request was accepted")
    expect(malformed.failureStage).toBe("original_form_parse")

    const browserFailure = await capture(original.body, original.contentType, pageWithFile({}, true))
    expect(browserFailure.status).toBe("attachment_unavailable")
    if (browserFailure.status !== "attachment_unavailable") throw new Error("Browser evidence failure was accepted")
    expect(browserFailure.failureStage).toBe("browser_file_evidence")
    expect(browserFailure.checks.formParsed).toBe(true)
    expect(browserFailure.checks.browserFilePresent).toBe(false)
  })

  it.each([
    ["mismatched DOM attachment", { browserFileBytesMatch: false }],
    ["missing DOM file", { browserFilePresent: false }],
    ["invalid DOM MIME", { browserFileMimeValid: false }],
    ["empty DOM file", { browserFileSizeNonempty: false }],
    ["wrong DOM filename", { browserFileNameMatches: false }],
  ])("fails closed for %s", async (_label, evidence) => {
    const projected = await encodedForm(Buffer.alloc(0))
    const result = await capture(projected.body, projected.contentType, pageWithFile(evidence))
    expect(result.status).toBe("attachment_unavailable")
    expect("body" in result).toBe(false)
  })

  it("rejects extra native fields and nonempty captured file drift", async () => {
    const extra = new FormData()
    extra.append("resume", new Blob([], { type: "application/pdf" }), fileName)
    extra.append("first_name", firstName)
    extra.append("cover_letter", coverLetter)
    extra.append("unexpected", "private")
    const extraRequest = new Request("https://fixture.invalid/submit", { method: "POST", body: extra })
    const extraResult = await capture(Buffer.from(await extraRequest.arrayBuffer()), extraRequest.headers.get("content-type") ?? "")
    expect(extraResult.status).toBe("attachment_unavailable")

    const changed = await encodedForm(Buffer.from("%PDF-other-resume-bytes"))
    const changedResult = await capture(changed.body, changed.contentType)
    expect(changedResult.status).toBe("attachment_unavailable")
    expect(changedResult.checks.attachmentBytesMatch).toBe(false)
  })
})

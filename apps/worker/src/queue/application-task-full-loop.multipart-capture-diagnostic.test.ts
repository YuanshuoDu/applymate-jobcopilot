import { describe, expect, it, vi } from "vitest"

type Attachment = Readonly<{ name: string; bytes: Buffer; firstName: string }>
type Inspection = Readonly<{ kind: "parsed"; attachment: Attachment } |
  { kind: "rejected"; reason: string }>
type Binding = Readonly<{ kind: "bound"; attachment: Attachment } | { kind: "rejected"; reason: string }>
type PreflightInput = Readonly<{
  method: string; intentUrl: string; page: Readonly<{ url(): string }>; expectedUrl: string; token: unknown
  isExactToken(value: unknown): boolean; resumePath?: string; expectedFirstName?: string; maxBytes: number
  statFile(path: string): Promise<Readonly<{ isFile(): boolean; size: number }>>
  readFile(path: string): Promise<Buffer>; report(value: string): void
}>
type Preflight = Readonly<{ kind: "ready"; approvedAttachment: Buffer } |
  { kind: "rejected"; stage: string } | { kind: "thrown"; stage: string; error: unknown }>
type Subject = Readonly<{
  inspectReviewedMultipartBody(body: unknown, contentType: string, coverLetter: string): Promise<Inspection>
  bindReviewedMultipartAttachment(attachment: Attachment, expected: Readonly<{ fileName: string; approvedBytes: Buffer; firstName: string }>): Binding
  inspectReviewedSubmitPreflight(input: PreflightInput): Promise<Preflight>
}>

async function loadSubject(): Promise<Subject> {
  const modulePath: string = "./application-task-full-loop.multipart-capture-diagnostic.mjs"
  return await import(modulePath) as unknown as Subject
}

const boundary = "fixture-boundary"
const resume = Buffer.from("%PDF-1.4 fixture")
const approved = Buffer.from(resume)
const multipart = (parts: string[]) => Buffer.from(`--${boundary}\r\n${parts.join(`\r\n--${boundary}\r\n`)}\r\n--${boundary}--`)
const filePart = (name = "resume", fileName = "resume.pdf", type = "application/pdf", bytes = resume) =>
  `Content-Disposition: form-data; name="${name}"; filename="${fileName}"\r\nContent-Type: ${type}\r\n\r\n${bytes.toString("binary")}`
const fieldPart = (name: string, value: string) => `Content-Disposition: form-data; name="${name}"\r\n\r\n${value}`
const validBody = multipart([filePart(), fieldPart("first_name", "Mira"), fieldPart("cover_letter", "Reviewed fixture letter")])
const privateResumePath = "C:\\private\\resume.pdf"
const privateFailureText = "private file metadata detail"

function preflightInput(overrides: Partial<PreflightInput> = {}) {
  return {
    method: "POST",
    intentUrl: "https://boards.greenhouse.io/example-reviewed-native/jobs/1",
    page: { url: () => "https://boards.greenhouse.io/example-reviewed-native/jobs/1" },
    expectedUrl: "https://boards.greenhouse.io/example-reviewed-native/jobs/1",
    token: "token-private",
    isExactToken: (value: unknown) => value === "token-private",
    resumePath: privateResumePath,
    expectedFirstName: "Private Person",
    maxBytes: 1024,
    statFile: vi.fn(async () => ({ isFile: () => true, size: resume.length })),
    readFile: vi.fn(async () => resume),
    report: vi.fn(),
    ...overrides,
  }
}

describe("parked multipart capture diagnostic", () => {
  it("returns only the exact bound attachment needed by the unchanged submit guard", async () => {
    const subject = await loadSubject()
    const inspected = await subject.inspectReviewedMultipartBody(validBody,
      `multipart/form-data; boundary=${boundary}`, "Reviewed fixture letter")
    expect(inspected.kind).toBe("parsed")
    if (inspected.kind !== "parsed") throw new Error("fixture_attachment_not_parsed")
    const bound = subject.bindReviewedMultipartAttachment(inspected.attachment,
      { fileName: "resume.pdf", approvedBytes: approved, firstName: "Mira" })
    expect(bound.kind).toBe("bound")
    if (bound.kind !== "bound") throw new Error("fixture_attachment_not_bound")
    expect(bound.attachment.name).toBe("resume.pdf")
    expect(bound.attachment.firstName).toBe("Mira")
    expect(bound.attachment.bytes.equals(approved)).toBe(true)
  })

  it.each([
    { name: "missing body", body: undefined, reason: "wire_body_missing" },
    { name: "empty body", body: Buffer.alloc(0), reason: "wire_body_empty" },
    { name: "oversized body", body: Buffer.alloc(5 * 1024 * 1024 + 256 * 1024 + 1), reason: "wire_body_oversized" },
    { name: "malformed multipart", body: Buffer.from("not multipart"), reason: "multipart_structure_rejected" },
  ])("classifies a closed wire or multipart failure ($name)", async ({ body, reason }) => {
    const subject = await loadSubject()
    const inspected = await subject.inspectReviewedMultipartBody(body,
      `multipart/form-data; boundary=${boundary}`, "Reviewed fixture letter")
    expect(inspected).toEqual({ kind: "rejected", reason })
    expect(JSON.stringify(inspected)).not.toContain("Reviewed fixture letter")
  })

  it.each([
    { name: "missing file", body: multipart([fieldPart("first_name", "Mira"), fieldPart("cover_letter", "Reviewed fixture letter")]),
      reason: "attachment_part_missing" },
    { name: "duplicate files", body: multipart([filePart(), filePart(), fieldPart("first_name", "Mira"),
      fieldPart("cover_letter", "Reviewed fixture letter")]), reason: "attachment_part_ambiguous" },
    { name: "invalid file type", body: multipart([filePart("resume", "resume.txt", "text/plain"), fieldPart("first_name", "Mira"),
      fieldPart("cover_letter", "Reviewed fixture letter")]), reason: "attachment_part_invalid" },
    { name: "invalid PDF prefix", body: multipart([filePart("resume", "resume.pdf", "application/pdf", Buffer.from("not a PDF")),
      fieldPart("first_name", "Mira"), fieldPart("cover_letter", "Reviewed fixture letter")]), reason: "attachment_part_invalid" },
    { name: "unapproved bytes", body: multipart([filePart("resume", "resume.pdf", "application/pdf", Buffer.from("%PDF-1.4 other")),
      fieldPart("first_name", "Mira"), fieldPart("cover_letter", "Reviewed fixture letter")]), reason: "attachment_binding_mismatch" },
    { name: "wrong reviewed field", body: multipart([filePart(), fieldPart("first_name", "Mira"),
      fieldPart("cover_letter", "Different fixture letter")]), reason: "multipart_structure_rejected" },
  ])("classifies form, expected-part, and byte-binding failures ($name)", async ({ body, reason }) => {
    const subject = await loadSubject()
    const inspected = await subject.inspectReviewedMultipartBody(body,
      `multipart/form-data; boundary=${boundary}`, "Reviewed fixture letter")
    if (inspected.kind === "rejected") {
      expect(inspected).toEqual({ kind: "rejected", reason })
      return
    }
    const bound = subject.bindReviewedMultipartAttachment(inspected.attachment,
      { fileName: "resume.pdf", approvedBytes: approved, firstName: "Mira" })
    expect(bound).toEqual({ kind: "rejected", reason })
    expect(JSON.stringify(bound)).not.toContain("resume.pdf")
    expect(JSON.stringify(bound)).not.toContain("Reviewed fixture letter")
  })

  it("rejects a first-name binding without exposing the parsed value", async () => {
    const subject = await loadSubject()
    const inspected = await subject.inspectReviewedMultipartBody(validBody,
      `multipart/form-data; boundary=${boundary}`, "Reviewed fixture letter")
    if (inspected.kind !== "parsed") throw new Error("fixture_attachment_not_parsed")
    const bound = subject.bindReviewedMultipartAttachment(inspected.attachment,
      { fileName: "resume.pdf", approvedBytes: approved, firstName: "Different" })
    expect(bound).toEqual({ kind: "rejected", reason: "first_name_mismatch" })
    expect(JSON.stringify(bound)).not.toContain("Mira")
  })
})

describe("active multipart guarded preflight diagnostic", () => {
  it.each([
    { stage: "method", overrides: { method: "GET" } },
    { stage: "origin", overrides: { intentUrl: "https://private-origin.invalid/path" } },
    { stage: "page", overrides: { page: { url: () => "https://private-page.invalid/path" } } },
    { stage: "token", overrides: { isExactToken: () => false } },
    { stage: "file_metadata", overrides: { resumePath: undefined } },
  ])("reports only a closed stage for rejected preflight ($stage)", async ({ stage, overrides }) => {
    const subject = await loadSubject()
    const report = vi.fn()
    const statFile = vi.fn(async () => ({ isFile: () => true, size: resume.length }))
    const input = preflightInput({ ...overrides, report, statFile })
    const result = await subject.inspectReviewedSubmitPreflight(input)
    expect(result).toEqual({ kind: "rejected", stage })
    expect(report).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledWith(`REVIEWED_MULTIPART_PREFLIGHT_FAILURE ${stage}`)
    expect(statFile).not.toHaveBeenCalled()
    expect(JSON.stringify(report.mock.calls)).not.toContain("private")
  })

  it("preserves stat and read failures while reporting only their fixed stage", async () => {
    const subject = await loadSubject()
    const statFailure = new Error(privateFailureText)
    const statReport = vi.fn()
    const statInput = preflightInput({ statFile: vi.fn(async () => { throw statFailure }), report: statReport })
    const statResult = await subject.inspectReviewedSubmitPreflight(statInput)
    expect(statResult).toEqual({ kind: "thrown", stage: "file_metadata", error: statFailure })
    expect(statReport).toHaveBeenCalledWith("REVIEWED_MULTIPART_PREFLIGHT_FAILURE file_metadata")

    const readFailure = new Error(privateFailureText)
    const readReport = vi.fn()
    const readInput = preflightInput({ readFile: vi.fn(async () => { throw readFailure }), report: readReport })
    const readResult = await subject.inspectReviewedSubmitPreflight(readInput)
    expect(readResult).toEqual({ kind: "thrown", stage: "file_read", error: readFailure })
    expect(readReport).toHaveBeenCalledWith("REVIEWED_MULTIPART_PREFLIGHT_FAILURE file_read")
    expect(JSON.stringify([...statReport.mock.calls, ...readReport.mock.calls])).not.toContain("private")
    expect(JSON.stringify([...statReport.mock.calls, ...readReport.mock.calls])).not.toContain(privateFailureText)
  })

  it("reports invalid file metadata and size without exposing the source path", async () => {
    const subject = await loadSubject()
    const metadataReport = vi.fn()
    const input = preflightInput({ statFile: vi.fn(async () => ({ isFile: () => false, size: 0 })), report: metadataReport })
    expect(await subject.inspectReviewedSubmitPreflight(input)).toEqual({ kind: "rejected", stage: "file_metadata" })
    expect(metadataReport).toHaveBeenCalledWith("REVIEWED_MULTIPART_PREFLIGHT_FAILURE file_metadata")

    const readReport = vi.fn()
    const mismatch = preflightInput({ readFile: vi.fn(async () => Buffer.from("different size")), report: readReport })
    expect(await subject.inspectReviewedSubmitPreflight(mismatch)).toEqual({ kind: "rejected", stage: "file_read" })
    const markers = JSON.stringify([...metadataReport.mock.calls, ...readReport.mock.calls])
    expect(markers).not.toContain(privateResumePath)
    expect(markers).not.toContain("different size")
  })

  it("returns the approved bytes on success and ignores diagnostic callback errors", async () => {
    const subject = await loadSubject()
    const markers: string[] = []
    const input = preflightInput({ report: value => { markers.push(value); throw new Error(privateFailureText) } })
    const result = await subject.inspectReviewedSubmitPreflight(input)
    expect(result).toEqual({ kind: "ready", approvedAttachment: resume })
    expect(markers).toEqual([])
  })
})

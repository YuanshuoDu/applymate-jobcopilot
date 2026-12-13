import { describe, expect, it } from "vitest"

type Attachment = Readonly<{ name: string; bytes: Buffer; firstName: string }>
type Inspection = Readonly<{ kind: "parsed"; attachment: Attachment } |
  { kind: "rejected"; reason: string }>
type Binding = Readonly<{ kind: "bound"; attachment: Attachment } | { kind: "rejected"; reason: string }>
type Subject = Readonly<{
  inspectReviewedMultipartBody(body: unknown, contentType: string, coverLetter: string): Promise<Inspection>
  bindReviewedMultipartAttachment(attachment: Attachment, expected: Readonly<{ fileName: string; approvedBytes: Buffer; firstName: string }>): Binding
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

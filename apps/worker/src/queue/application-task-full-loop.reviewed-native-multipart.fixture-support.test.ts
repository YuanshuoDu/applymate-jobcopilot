import { describe, expect, it, vi } from "vitest"
// @ts-expect-error This fixture-only JavaScript parser is exercised through its runtime contract.
import { inspectNativeMultipartAttachment } from "./application-task-full-loop.reviewed-native-multipart.fixture-support.mjs"

const boundary = "synthetic-boundary"
const letter = "Synthetic reviewed cover letter"
const pdf = Buffer.from("%PDF-fixture")

function part(name: string, value: string) {
  return Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
}

function filePart(bytes: Buffer, mime = "application/pdf") {
  return Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="resume"; filename="synthetic.pdf"\r\nContent-Type: ${mime}\r\n\r\n`),
    bytes,
    Buffer.from("\r\n"),
  ])
}

function body(parts: Buffer[]) {
  return Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)])
}

function validParts(bytes = pdf, mime = "application/pdf") {
  return [part("first_name", "Synthetic"), part("cover_letter", letter), filePart(bytes, mime)]
}

const contentType = `multipart/form-data; boundary=${boundary}`
const rejectionCases: Array<[string, Buffer, string, number?]> = [
  ["parser", Buffer.from("not a multipart body"), "multipart_parse_rejected"],
  ["structure", body([...validParts(), part("extra", "private extra")]), "multipart_structure_rejected"],
  ["letter", body([part("first_name", "Synthetic"), part("cover_letter", "different"), filePart(pdf)]), "cover_letter_rejected"],
  ["first name", body([part("first_name", ""), part("cover_letter", letter), filePart(pdf)]), "first_name_rejected"],
  ["file presence", body([part("first_name", "Synthetic"), part("cover_letter", letter), part("other", "missing file")]), "resume_part_rejected"],
  ["file MIME", body(validParts(pdf, "text/plain")), "resume_mime_rejected"],
  ["file size", body(validParts(Buffer.alloc(0))), "resume_size_rejected"],
  ["file limit", body(validParts(pdf)), "resume_size_rejected", 4],
  ["PDF signature", body(validParts(Buffer.from("not-pdf"))), "resume_signature_rejected"],
]

describe("reviewed native multipart fixture parser diagnostics", () => {
  it("accepts a complete synthetic PDF form without changing its parsed material", async () => {
    const result = await inspectNativeMultipartAttachment(body(validParts()), contentType, letter, 1024)
    expect(result.kind).toBe("accepted")
    expect(result.kind === "accepted" && result.attachment.name === "synthetic.pdf").toBe(true)
    expect(result.kind === "accepted" && result.attachment.firstName === "Synthetic").toBe(true)
    expect(result.kind === "accepted" && result.attachment.bytes.equals(pdf)).toBe(true)
  })

  it("reports a file read failure without exposing the thrown error", async () => {
    const form = {
      keys: () => ["first_name", "cover_letter", "resume"].values(),
      getAll: (name: string) => name === "first_name" ? ["Synthetic"] : name === "cover_letter" ? [letter]
        : [{ name: "synthetic.pdf", type: "application/pdf", size: 12, arrayBuffer: async () => { throw new Error("private bytes") } }],
    }
    vi.stubGlobal("Response", class { async formData() { return form } })
    try {
      const result = await inspectNativeMultipartAttachment(Buffer.from("ignored"), contentType, letter, 1024)
      expect(result).toEqual({ kind: "rejected", reason: "resume_read_rejected" })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(rejectionCases)("reports only the fixed %s reason", async (_label, payload, expected, limit = 1024) => {
    const result = await inspectNativeMultipartAttachment(payload, contentType, letter, limit)
    expect(result).toEqual({ kind: "rejected", reason: expected })
  })
})

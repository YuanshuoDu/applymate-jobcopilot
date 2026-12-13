import { Buffer } from "node:buffer"
import { describe, expect, it } from "vitest"
import {
  matchesReviewedGreenhouseSubmitRequest,
  type ReviewedGreenhousePausedRequest,
  type ReviewedGreenhouseSubmitFormIntent,
} from "./reviewed-greenhouse-submit-request.js"

const destination = { url: "https://apply.example.invalid/apply", method: "POST" }
const intent: ReviewedGreenhouseSubmitFormIntent = {
  destination, fieldName: "application[cover_letter]", fieldValue: "Café + tea\nsecond line\n",
}
const bodyHeaders = [{ name: "Content-Type", value: "application/x-www-form-urlencoded; charset=UTF-8" }]

function paused(body: Uint8Array, overrides: Partial<ReviewedGreenhousePausedRequest> = {}): ReviewedGreenhousePausedRequest {
  return { url: destination.url, method: "POST", headers: bodyHeaders, body, ...overrides }
}
function urlForm(value = intent.fieldValue, field = intent.fieldName): Buffer {
  return Buffer.from(new URLSearchParams([[field, value.replace(/\n/g, "\r\n")], ["_charset_", "UTF-8"]]).toString())
}

describe("reviewed Greenhouse paused request proof", () => {
  it("matches the exact native URL-encoded field and preserves request bytes", () => {
    const body = urlForm()
    const before = Buffer.from(body)
    expect(matchesReviewedGreenhouseSubmitRequest(paused(body), intent, intent.fieldValue)).toBe(true)
    expect(body).toEqual(before)
  })

  it("allows native CRLF serialization but rejects other text changes", () => {
    for (const changed of [intent.fieldValue.trim(), intent.fieldValue + " ", intent.fieldValue.normalize("NFD"), intent.fieldValue.replace(/\n/g, "\r")]) {
      expect(matchesReviewedGreenhouseSubmitRequest(paused(urlForm(changed)), intent, intent.fieldValue)).toBe(false)
    }
  })

  it("rejects an absent, duplicate, aliased or changed reviewed field", () => {
    const duplicate = new URLSearchParams([[intent.fieldName, intent.fieldValue], [intent.fieldName, intent.fieldValue]])
    const alias = new URLSearchParams([[intent.fieldName, intent.fieldValue], [intent.fieldName.toUpperCase(), intent.fieldValue]])
    for (const body of [urlForm("different"), urlForm(intent.fieldValue, "another"), Buffer.from(duplicate.toString()), Buffer.from(alias.toString())]) {
      expect(matchesReviewedGreenhouseSubmitRequest(paused(body), intent, intent.fieldValue)).toBe(false)
    }
  })

  it("requires the exact destination, POST method and valid closed intent", () => {
    const body = urlForm()
    expect(matchesReviewedGreenhouseSubmitRequest(paused(body, { url: "https://apply.example.invalid/other" }), intent, intent.fieldValue)).toBe(false)
    expect(matchesReviewedGreenhouseSubmitRequest(paused(body, { method: "GET" }), intent, intent.fieldValue)).toBe(false)
    expect(matchesReviewedGreenhouseSubmitRequest(paused(body), { ...intent, extra: true }, intent.fieldValue)).toBe(false)
    expect(matchesReviewedGreenhouseSubmitRequest(paused(body), null, intent.fieldValue)).toBe(false)
    expect(matchesReviewedGreenhouseSubmitRequest(paused(body), intent, null)).toBe(false)
  })

  it("rejects malformed, ambiguous, unsupported and oversized wire data", () => {
    const body = urlForm()
    const invalid: ReviewedGreenhousePausedRequest[] = [
      paused(Buffer.from(`${intent.fieldName}=bad%ZZ`)),
      paused(body, { headers: [...bodyHeaders, { name: "content-type", value: bodyHeaders[0]!.value }] }),
      paused(body, { headers: [{ name: "Content-Type", value: "application/json" }] }),
      paused(body, { headers: [...bodyHeaders, { name: "Content-Length", value: "1" }] }),
      paused(body, { headers: [...bodyHeaders, { name: "Transfer-Encoding", value: "chunked" }] }),
      paused(Buffer.alloc(256 * 1024 + 1)),
      paused(new Uint8Array()),
    ]
    for (const request of invalid) expect(matchesReviewedGreenhouseSubmitRequest(request, intent, intent.fieldValue)).toBe(false)
  })

  it("accepts only the exact approved multipart PDF attachment and letter", () => {
    const boundary = "----ApplyMateBoundary012345"
    const filename = "Candidate CV.pdf"
    const file = Buffer.from("%PDF-1.7\nsynthetic bytes")
    const attachedIntent: ReviewedGreenhouseSubmitFormIntent = {
      ...intent,
      attachment: { fieldName: "resume", filename, mimeType: "application/pdf", bytes: file },
    }
    const part = (headers: string, value: Uint8Array): Buffer => Buffer.concat([
      Buffer.from(`--${boundary}\r\n${headers}\r\n\r\n`), Buffer.from(value), Buffer.from("\r\n"),
    ])
    const makeBody = (fileBytes = file, fileName = filename, fieldName = "resume"): Buffer => Buffer.concat([
      part(`Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: application/pdf`, fileBytes),
      part(`Content-Disposition: form-data; name="${intent.fieldName}"`, Buffer.from(intent.fieldValue.replace(/\n/g, "\r\n"))),
      Buffer.from(`--${boundary}--\r\n`),
    ])
    const request = (bytes: Buffer) => paused(bytes, {
      headers: [{ name: "Content-Type", value: `multipart/form-data; boundary=${boundary}` }],
    })
    expect(matchesReviewedGreenhouseSubmitRequest(request(makeBody()), attachedIntent, intent.fieldValue)).toBe(true)
    expect(matchesReviewedGreenhouseSubmitRequest(request(makeBody(Buffer.from("%PDF-1.7\nchanged"))), attachedIntent, intent.fieldValue)).toBe(false)
    expect(matchesReviewedGreenhouseSubmitRequest(request(makeBody(file, "../Candidate CV.pdf")), attachedIntent, intent.fieldValue)).toBe(false)
    expect(matchesReviewedGreenhouseSubmitRequest(request(makeBody(file, filename, "Resume")), attachedIntent, intent.fieldValue)).toBe(false)
  })

  it("rejects an unbound multipart file, same-name text ambiguity and unsupported framing", () => {
    const boundary = "----ApplyMateBoundary012345"
    const part = (headers: string, value: string) => Buffer.from(`--${boundary}\r\n${headers}\r\n\r\n${value}\r\n`)
    const filePart = part('Content-Disposition: form-data; name="resume"; filename="resume.pdf"\r\nContent-Type: application/pdf', "%PDF-1.7")
    const letterPart = part(`Content-Disposition: form-data; name="${intent.fieldName}"`, intent.fieldValue)
    const end = Buffer.from(`--${boundary}--\r\n`)
    const request = (body: Buffer, contentType = `multipart/form-data; boundary=${boundary}`) => paused(body, {
      headers: [{ name: "Content-Type", value: contentType }],
    })
    expect(matchesReviewedGreenhouseSubmitRequest(request(Buffer.concat([filePart, letterPart, end])), intent, intent.fieldValue)).toBe(false)
    const attachmentIntent = { ...intent, attachment: { fieldName: "resume", filename: "resume.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-1.7") } }
    const sameNameText = part('Content-Disposition: form-data; name="resume"', "not a file")
    expect(matchesReviewedGreenhouseSubmitRequest(request(Buffer.concat([sameNameText, filePart, letterPart, end])), attachmentIntent, intent.fieldValue)).toBe(false)
    expect(matchesReviewedGreenhouseSubmitRequest(request(Buffer.concat([letterPart, end]), "multipart/form-data; boundary=other"), intent, intent.fieldValue)).toBe(false)
  })
})

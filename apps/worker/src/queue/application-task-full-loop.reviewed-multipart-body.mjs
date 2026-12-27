import { createHash } from "node:crypto"
import { matchesReviewedGreenhouseSubmitRequest } from "./reviewed-greenhouse-submit-request.js"

const CHECK_KEYS = ["formParsed", "formFieldsValid", "filePartPresent", "fileMimeValid", "fileSizeNonempty",
  "fileSizeWithinLimit", "fileMetadataValid", "filePdfMagicValid", "attachmentNameMatches", "attachmentBytesMatch",
  "firstNameMatches", "browserFilePresent", "browserFileMimeValid", "browserFileSizeNonempty", "browserFileSizeWithinLimit",
  "browserFileNameMatches", "browserFileBytesMatch", "multipartBodyReencoded", "finalBodyValid"]
const DOM_FILE_EVIDENCE_TIMEOUT_MS = 45_000

const sha256 = value => createHash("sha256").update(value).digest("hex")
const blankChecks = () => Object.fromEntries(CHECK_KEYS.map(key => [key, false]))
const expectedFields = ["cover_letter", "first_name", "resume"]
const uniqueExpectedFields = entries => entries.length === 3 && new Set(entries.map(([name]) => name)).size === 3
  && [...entries.map(([name]) => name)].sort().join(",") === expectedFields.join(",")

export function reviewedRequestProjectionOutcome({ method, contentType, contentEncoding, contentLength, body, fieldName, text }) {
  const accepts = length => matchesReviewedGreenhouseSubmitRequest({ method, contentType, contentEncoding, contentLength: length, body }, { fieldName, text })
  return accepts(contentLength) ? "accepted" : accepts(undefined) ? "length_mismatch" : "rejected"
}

async function selectedFileEvidence(page, expected) {
  const ready = await page.waitForFunction(() => {
    const inputs = globalThis.document.querySelectorAll('input[name="resume"][type="file"]')
    const input = inputs.length === 1 ? inputs[0] : undefined
    const file = input?.files?.length === 1 ? input.files[0] : undefined
    return Boolean(file && Number.isSafeInteger(file.size) && file.size > 0)
  }, undefined, { timeout: DOM_FILE_EVIDENCE_TIMEOUT_MS })
  try { return await page.evaluate(async binding => {
    const empty = { browserFilePresent: false, browserFileMimeValid: false, browserFileSizeNonempty: false,
      browserFileSizeWithinLimit: false, browserFileNameMatches: false, browserFileBytesMatch: false }
    const inputs = globalThis.document.querySelectorAll('input[name="resume"][type="file"]')
    const input = inputs.length === 1 ? inputs[0] : undefined
    const file = input?.files?.length === 1 ? input.files[0] : undefined
    if (!file) return empty
    const fileMimeValid = file.type === "application/pdf"
    const fileSizeNonempty = Number.isSafeInteger(file.size) && file.size > 0
    const fileSizeWithinLimit = fileSizeNonempty && file.size <= binding.maxBodyBytes
    const fileNameMatches = file.name === binding.fileName
    if (!fileMimeValid || !fileSizeWithinLimit || !fileNameMatches) return { browserFilePresent: true,
      browserFileMimeValid: fileMimeValid, browserFileSizeNonempty: fileSizeNonempty, browserFileSizeWithinLimit: fileSizeWithinLimit,
      browserFileNameMatches: fileNameMatches, browserFileBytesMatch: false }
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", await file.arrayBuffer()))
    const fileHash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")
    return { browserFilePresent: true, browserFileMimeValid: fileMimeValid, browserFileSizeNonempty: fileSizeNonempty,
      browserFileSizeWithinLimit: fileSizeWithinLimit, browserFileNameMatches: fileNameMatches,
      browserFileBytesMatch: fileHash === binding.attachmentHash }
  }, expected) } finally { await ready.dispose() }
}

export function startReviewedMultipartFileEvidence(page, approvedAttachment, fileName, maxBodyBytes) {
  return selectedFileEvidence(page, { attachmentHash: sha256(approvedAttachment), fileName, maxBodyBytes })
}

function exactForm(form, expectedCoverLetter, expectedFirstName) {
  const entries = [...form.entries()]
  const letters = form.getAll("cover_letter"), firstNames = form.getAll("first_name"), files = form.getAll("resume")
  const file = files[0]
  const filePresent = files.length === 1 && Boolean(file) && typeof file !== "string"
  return { entries, file, filePresent, fieldsValid: uniqueExpectedFields(entries) && letters.length === 1
    && letters[0] === expectedCoverLetter && firstNames.length === 1 && firstNames[0] === expectedFirstName
    && typeof firstNames[0] === "string" && Boolean(firstNames[0]) }
}

export async function parseReviewedMultipartReceiverAttachment({ body, contentType, expectedCoverLetter, maxBodyBytes }) {
  if (!Buffer.isBuffer(body) || !body.length || body.length > maxBodyBytes || typeof contentType !== "string") return null
  try {
    if (!matchesReviewedGreenhouseSubmitRequest({ method: "POST", contentType, contentLength: String(body.length), body },
      { fieldName: "cover_letter", text: expectedCoverLetter })) return null
    const form = await new Response(body, { headers: { "content-type": contentType } }).formData()
    const names = form.getAll("first_name")
    if (names.length !== 1 || typeof names[0] !== "string" || !names[0]) return null
    const parsed = exactForm(form, expectedCoverLetter, names[0]), file = parsed.file
    if (!parsed.fieldsValid || !parsed.filePresent || file.type !== "application/pdf" || !file.size || file.size > maxBodyBytes) return null
    const bytes = Buffer.from(await file.arrayBuffer())
    return bytes.subarray(0, 5).toString("ascii") === "%PDF-" ? { name: file.name, bytes } : null
  } catch { return null }
}

function rebuildMultipart(entries, approvedAttachment, fileName) {
  const form = new FormData()
  for (const [name, value] of entries) {
    if (name === "resume" && typeof value !== "string") form.append(name, new Blob([approvedAttachment], { type: "application/pdf" }), fileName)
    else if (typeof value === "string") form.append(name, value)
    else return null
  }
  return new Request("https://fixture.invalid/submit", { method: "POST", body: form })
}

export async function bindReviewedMultipartBody({ page, body, contentType, approvedAttachment, fileName,
  expectedFirstName, expectedCoverLetter, maxBodyBytes, browserFileEvidence }) {
  const checks = blankChecks()
  if (!Buffer.isBuffer(body) || body.length === 0 || body.length > maxBodyBytes) return { status: "attachment_unavailable", checks }
  let failureStage = "original_form_parse"
  try {
    const form = await new Response(body, { headers: { "content-type": contentType } }).formData()
    checks.formParsed = true
    failureStage = "form_inspection"
    const parsed = exactForm(form, expectedCoverLetter, expectedFirstName)
    const file = parsed.file
    checks.formFieldsValid = parsed.fieldsValid
    checks.filePartPresent = parsed.filePresent
    checks.fileMimeValid = parsed.filePresent && file.type === "application/pdf"
    checks.fileSizeNonempty = parsed.filePresent && file.size > 0
    checks.fileSizeWithinLimit = parsed.filePresent && file.size <= maxBodyBytes
    checks.fileMetadataValid = checks.filePartPresent && checks.fileMimeValid && checks.fileSizeNonempty && checks.fileSizeWithinLimit
    checks.attachmentNameMatches = parsed.filePresent && file.name === fileName
    checks.firstNameMatches = parsed.fieldsValid
    failureStage = "request_file_read"
    const requestFileBytes = checks.fileSizeNonempty ? Buffer.from(await file.arrayBuffer()) : null
    checks.attachmentBytesMatch = Boolean(requestFileBytes?.equals(approvedAttachment))
    const approvedPdf = approvedAttachment.subarray(0, 5).toString("ascii") === "%PDF-"
    checks.filePdfMagicValid = approvedPdf
    failureStage = "browser_file_evidence"
    const browser = await (browserFileEvidence ?? startReviewedMultipartFileEvidence(page, approvedAttachment, fileName, maxBodyBytes))
    for (const key of ["browserFilePresent", "browserFileMimeValid", "browserFileSizeNonempty", "browserFileSizeWithinLimit",
      "browserFileNameMatches", "browserFileBytesMatch"]) checks[key] = browser[key] === true

    if (!checks.formFieldsValid || !checks.filePartPresent || !checks.fileMimeValid || !checks.fileSizeWithinLimit || !approvedPdf
      || !checks.browserFilePresent || !checks.browserFileMimeValid || !checks.browserFileSizeNonempty
      || !checks.browserFileSizeWithinLimit || !checks.browserFileNameMatches || !checks.browserFileBytesMatch) {
      return { status: "attachment_unavailable", checks }
    }

    let finalBody = body, finalContentType = contentType
    if (checks.fileSizeNonempty) {
      if (!checks.attachmentNameMatches || !checks.attachmentBytesMatch) return { status: "attachment_unavailable", checks }
    } else {
      failureStage = "multipart_rebuild"
      const rebuilt = rebuildMultipart(parsed.entries, approvedAttachment, fileName)
      if (!rebuilt) return { status: "attachment_unavailable", checks }
      finalBody = Buffer.from(await rebuilt.arrayBuffer())
      finalContentType = rebuilt.headers.get("content-type") ?? ""
      checks.multipartBodyReencoded = true
    }

    if (finalBody.length === 0 || finalBody.length > maxBodyBytes || !finalContentType.startsWith("multipart/form-data; boundary=")) {
      return { status: "attachment_unavailable", checks }
    }
    failureStage = "final_form_parse"
    const finalForm = await new Response(finalBody, { headers: { "content-type": finalContentType } }).formData()
    failureStage = "final_form_inspection"
    const final = exactForm(finalForm, expectedCoverLetter, expectedFirstName)
    failureStage = "final_file_read"
    const finalBytes = final.filePresent ? Buffer.from(await final.file.arrayBuffer()) : Buffer.alloc(0)
    checks.finalBodyValid = final.fieldsValid && final.filePresent && final.file.type === "application/pdf"
      && final.file.size > 0 && final.file.size <= maxBodyBytes && final.file.name === fileName && finalBytes.equals(approvedAttachment)
      && finalBytes.subarray(0, 5).toString("ascii") === "%PDF-"
    return checks.finalBodyValid ? { status: "bound", body: finalBody, contentType: finalContentType, checks }
      : { status: "attachment_unavailable", checks }
  } catch {
    return { status: "attachment_unavailable", checks, failureStage }
  }
}

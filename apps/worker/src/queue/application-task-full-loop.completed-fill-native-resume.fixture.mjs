import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { basename } from "node:path"
import { uploadResume } from "../flows/helpers.js"

const FILE_INPUT_TIMEOUT_MS = 1_000

/** Shares the original file snapshot between native upload and the held-request comparison. */
export async function prepareFixtureApprovedResume({ page, intent, expectedUrl, resumePath, maxBytes, nativeResume }) {
  const pathAttested = nativeResume === "path-attested"
  if ((nativeResume === true || pathAttested) && (intent?.method !== "POST" || intent.url !== expectedUrl || page.url() !== expectedUrl)) return null
  const file = await stat(resumePath)
  if (!file.isFile() || !file.size || file.size > maxBytes) return null
  const approvedAttachment = await readFile(resumePath)
  if (approvedAttachment.length !== file.size) return null
  if (nativeResume !== true && !pathAttested) return { approvedAttachment }

  const name = basename(resumePath)
  if (!name || approvedAttachment.subarray(0, 5).toString("ascii") !== "%PDF-") return null
  const approvedDigest = createHash("sha256").update(approvedAttachment).digest("hex")
  const payload = { name, mimeType: "application/pdf", buffer: Buffer.from(approvedAttachment) }
  let used = false
  return { approvedAttachment, async placeApprovedResume(signal) {
    if (used) return false
    used = true
    try {
      const current = () => signal instanceof AbortSignal && !signal.aborted && page.url() === expectedUrl
      if (!current()) return false
      const input = page.locator("#resume")
      if (await input.count() !== 1 || !current()) return false
      const options = { timeout: FILE_INPUT_TIMEOUT_MS }
      const element = await input.elementHandle(options)
      const before = await element.evaluate(readFixtureResumeFiles, expectedUrl)
      if (!before || before.length !== 0 || !current()) return false

      if (pathAttested) {
        if (!await uploadResume(page, ["#resume"], resumePath, []) || !current()) return false
        const uploaded = await element.evaluate(readFixtureResumeContents, { expectedUrl, maxBytes, includeBytes: true })
        if (!uploaded || uploaded.name !== name || uploaded.type !== "application/pdf"
          || uploaded.size !== approvedAttachment.length || uploaded.sha256 !== approvedDigest
          || typeof uploaded.base64 !== "string" || uploaded.base64.length > Math.ceil(maxBytes / 3) * 4) return false
        const bytes = Buffer.from(uploaded.base64, "base64")
        if (!bytes.length || bytes.length > maxBytes || bytes.length !== uploaded.size || !bytes.equals(approvedAttachment)
          || bytes.toString("base64") !== uploaded.base64 || createHash("sha256").update(bytes).digest("hex") !== approvedDigest
          || !current()) return false

        await element.setInputFiles({ name: uploaded.name, mimeType: uploaded.type, buffer: bytes }, options)
        const after = await element.evaluate(readFixtureResumeContents, { expectedUrl, maxBytes, includeBytes: false })
        const afterCount = await input.count()
        return current() && afterCount === 1 && after?.name === name && after.type === "application/pdf"
          && after.size === approvedAttachment.length && after.sha256 === approvedDigest
      }

      await element.setInputFiles(payload, options)
      const after = await element.evaluate(readFixtureResumeFiles, expectedUrl)
      return current() && after?.length === 1 && after[0].name === payload.name
        && after[0].type === payload.mimeType && after[0].size === payload.buffer.length
    } catch {
      return false
    }
  } }
}

function readFixtureResumeFiles(element, expectedUrl) {
  if (!(element instanceof HTMLInputElement) || element.id !== "resume" || element.name !== "resume"
    || element.type !== "file" || !element.isConnected || !element.required || element.multiple
    || element.matches(":disabled") || !element.files || !element.getClientRects().length
    || getComputedStyle(element).visibility !== "visible") return null
  const form = element.form
  const letter = form?.elements.namedItem("cover_letter")
  if (!form || element.ownerDocument.forms.length !== 1 || form.action !== expectedUrl
    || form.method !== "post" || form.enctype !== "multipart/form-data"
    || form.elements.namedItem("resume") !== element || !(letter instanceof HTMLTextAreaElement) || letter.form !== form
    || Array.from(form.elements).filter(input => input instanceof HTMLInputElement && input.type === "file").length !== 1) return null
  return Array.from(element.files, ({ name, type, size }) => ({ name, type, size }))
}

async function readFixtureResumeContents(element, { expectedUrl, maxBytes, includeBytes }) {
  if (!(element instanceof HTMLInputElement) || element.id !== "resume" || element.name !== "resume"
    || element.type !== "file" || !element.isConnected || !element.required || element.multiple
    || element.matches(":disabled") || !element.files || !element.getClientRects().length
    || getComputedStyle(element).visibility !== "visible") return null
  const form = element.form
  const letter = form?.elements.namedItem("cover_letter")
  if (!form || element.ownerDocument.forms.length !== 1 || form.action !== expectedUrl
    || form.method !== "post" || form.enctype !== "multipart/form-data"
    || form.elements.namedItem("resume") !== element || !(letter instanceof HTMLTextAreaElement) || letter.form !== form
    || Array.from(form.elements).filter(input => input instanceof HTMLInputElement && input.type === "file").length !== 1) return null
  const files = Array.from(element.files)
  if (files.length !== 1 || !files[0] || !files[0].size || files[0].size > maxBytes) return null
  const file = files[0]
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  if (bytes.length !== file.size || bytes.length > maxBytes) return null
  const digest = await crypto.subtle.digest("SHA-256", buffer)
  const sha256 = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("")
  const result = { name: file.name, type: file.type, size: file.size, sha256 }
  if (!includeBytes) return result
  let binary = ""
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)))
  }
  return { ...result, base64: btoa(binary) }
}

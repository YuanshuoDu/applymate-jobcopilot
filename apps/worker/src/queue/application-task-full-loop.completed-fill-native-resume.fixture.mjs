import { readFile, stat } from "node:fs/promises"
import { basename } from "node:path"

const FILE_INPUT_TIMEOUT_MS = 1_000

/** Shares the original file snapshot between native upload and the held-request comparison. */
export async function prepareFixtureApprovedResume({ page, intent, expectedUrl, resumePath, maxBytes, nativeResume }) {
  if (nativeResume === true && (intent?.method !== "POST" || intent.url !== expectedUrl || page.url() !== expectedUrl)) return null
  const file = await stat(resumePath)
  if (!file.isFile() || !file.size || file.size > maxBytes) return null
  const approvedAttachment = await readFile(resumePath)
  if (approvedAttachment.length !== file.size) return null
  if (nativeResume !== true) return { approvedAttachment }

  const name = basename(resumePath)
  if (!name || approvedAttachment.subarray(0, 5).toString("ascii") !== "%PDF-") return null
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

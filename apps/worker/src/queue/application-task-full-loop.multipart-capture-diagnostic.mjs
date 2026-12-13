export const MAX_MULTIPART_BODY_BYTES = 5 * 1024 * 1024 + 256 * 1024

const rejected = reason => ({ kind: "rejected", reason })

export function classifyMultipartWireBody(body) {
  if (!Buffer.isBuffer(body)) return rejected("wire_body_missing")
  if (!body.length) return rejected("wire_body_empty")
  if (body.length > MAX_MULTIPART_BODY_BYTES) return rejected("wire_body_oversized")
  return null
}

export async function inspectReviewedMultipartBody(body, contentType, expectedCoverLetter) {
  const wireFailure = classifyMultipartWireBody(body)
  if (wireFailure) return wireFailure

  try {
    const form = await new Response(body, { headers: { "content-type": contentType } }).formData()

    const files = form.getAll("resume")
    if (files.length === 0) return rejected("attachment_part_missing")
    if (files.length !== 1) return rejected("attachment_part_ambiguous")
    const file = files[0]
    if (!file || typeof file === "string") return rejected("attachment_part_invalid")

    const letters = form.getAll("cover_letter"), firstNames = form.getAll("first_name")
    if (letters.length !== 1 || letters[0] !== expectedCoverLetter || firstNames.length !== 1
      || typeof firstNames[0] !== "string" || !firstNames[0] || [...form.keys()].length !== 3) {
      return rejected("multipart_structure_rejected")
    }
    if (file.type !== "application/pdf" || !file.size || file.size > MAX_MULTIPART_BODY_BYTES) {
      return rejected("attachment_part_invalid")
    }
    let bytes
    try { bytes = Buffer.from(await file.arrayBuffer()) }
    catch { return rejected("attachment_part_invalid") }
    if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") return rejected("attachment_part_invalid")
    return { kind: "parsed", attachment: { name: file.name, bytes, firstName: firstNames[0] } }
  } catch { return rejected("multipart_structure_rejected") }
}

export function bindReviewedMultipartAttachment(attachment, expected) {
  if (attachment.name !== expected.fileName || !attachment.bytes.equals(expected.approvedBytes)) {
    return rejected("attachment_binding_mismatch")
  }
  if (attachment.firstName !== expected.firstName) return rejected("first_name_mismatch")
  return { kind: "bound", attachment }
}

const PREFLIGHT_STAGES = new Set(["method", "origin", "page", "token", "file_metadata", "file_read"])

export async function inspectReviewedSubmitPreflight(input) {
  const record = value => { try { if (typeof input.report === "function") input.report(value) } catch {} }
  const rejectedStage = stage => {
    if (PREFLIGHT_STAGES.has(stage)) record("REVIEWED_MULTIPART_PREFLIGHT_FAILURE " + stage)
    return { kind: "rejected", stage }
  }
  const thrownStage = (stage, error) => {
    if (PREFLIGHT_STAGES.has(stage)) record("REVIEWED_MULTIPART_PREFLIGHT_FAILURE " + stage)
    return { kind: "thrown", stage, error }
  }
  if (input.method !== "POST") return rejectedStage("method")
  if (input.intentUrl !== input.expectedUrl) return rejectedStage("origin")
  let pageUrl
  try { pageUrl = input.page.url() } catch (error) { return thrownStage("page", error) }
  if (pageUrl !== input.expectedUrl) return rejectedStage("page")
  if (input.isExactToken(input.token) !== true) return rejectedStage("token")
  if (!input.resumePath || !input.expectedFirstName) return rejectedStage("file_metadata")
  let file
  try { file = await input.statFile(input.resumePath) } catch (error) { return thrownStage("file_metadata", error) }
  try { if (!file.isFile() || !file.size || file.size > input.maxBytes) return rejectedStage("file_metadata") }
  catch (error) { return thrownStage("file_metadata", error) }
  let approvedAttachment
  try { approvedAttachment = await input.readFile(input.resumePath) }
  catch (error) { return thrownStage("file_read", error) }
  try { if (approvedAttachment.length !== file.size) return rejectedStage("file_read") }
  catch (error) { return thrownStage("file_read", error) }
  return { kind: "ready", approvedAttachment }
}

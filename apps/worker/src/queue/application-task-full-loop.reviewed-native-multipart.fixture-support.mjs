export const NATIVE_MULTIPART_REJECTION_REASONS = Object.freeze([
  "multipart_parse_rejected",
  "multipart_structure_rejected",
  "cover_letter_rejected",
  "first_name_rejected",
  "resume_part_rejected",
  "resume_mime_rejected",
  "resume_size_rejected",
  "resume_read_rejected",
  "resume_signature_rejected",
])

const rejected = reason => ({ kind: "rejected", reason })

export async function inspectNativeMultipartAttachment(body, contentType, expectedLetter, maxBytes) {
  let form
  try {
    form = await new Response(body, { headers: { "content-type": contentType } }).formData()
  } catch {
    return rejected("multipart_parse_rejected")
  }
  if ([...form.keys()].length !== 3) return rejected("multipart_structure_rejected")

  const letters = form.getAll("cover_letter")
  if (letters.length !== 1 || letters[0] !== expectedLetter) return rejected("cover_letter_rejected")
  const firstNames = form.getAll("first_name")
  if (firstNames.length !== 1 || typeof firstNames[0] !== "string" || !firstNames[0]) {
    return rejected("first_name_rejected")
  }
  const files = form.getAll("resume")
  const file = files[0]
  if (files.length !== 1 || !file || typeof file === "string") return rejected("resume_part_rejected")
  if (file.type !== "application/pdf") return rejected("resume_mime_rejected")
  if (!file.size || file.size > maxBytes) return rejected("resume_size_rejected")

  let bytes
  try {
    bytes = Buffer.from(await file.arrayBuffer())
  } catch {
    return rejected("resume_read_rejected")
  }
  if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") return rejected("resume_signature_rejected")
  return { kind: "accepted", attachment: { name: file.name, bytes, firstName: firstNames[0] } }
}

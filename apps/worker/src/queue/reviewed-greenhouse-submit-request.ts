import { Buffer } from "node:buffer"
import { URLSearchParams } from "node:url"
import { isValidSubmissionIntent, matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js"

const MAX_REVIEWED_TEXT_LENGTH = 20_000
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
const MAX_FORM_BYTES = 256 * 1024
const MAX_CONTENT_TYPE_LENGTH = 256
const MAX_FIELD_NAME_LENGTH = 256
const URL_ENCODED = /^application\/x-www-form-urlencoded(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i
const URL_ENCODED_PAIR = /^[a-z0-9*_.%+-]+=[a-z0-9*_.%+-]*$/i
const MULTIPART_BOUNDARY = /^multipart\/form-data[ \t]*;[ \t]*boundary[ \t]*=[ \t]*(?:"([a-z0-9'()+_,./:=? -]{1,70})"|([a-z0-9'+_.-]{1,70}))$/i
const DISPOSITION = /^content-disposition:[ \t]*form-data;[ \t]*name="([^"\\\u0000-\u001f\u007f]+)"(?:;[ \t]*filename="([^"\\\u0000-\u001f\u007f]*)")?$/i
const FILE_CONTENT_TYPE = /^content-type:[ \t]*application\/pdf$/i
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const crlf = Buffer.from("\r\n")
const headerEnd = Buffer.from("\r\n\r\n")
const finalMarker = Buffer.from("--")

export type ReviewedGreenhouseSubmitAttachment = Readonly<{
  fieldName: string
  filename: string
  mimeType: "application/pdf"
  bytes: Uint8Array
}>

/** Captured from the exact trusted form whose reviewed field was filled. */
export type ReviewedGreenhouseSubmitFormIntent = Readonly<{
  destination: SubmissionRequestIntent
  fieldName: string
  fieldValue: string
  attachment?: ReviewedGreenhouseSubmitAttachment
}>

export type ReviewedGreenhousePausedRequest = Readonly<{
  url: string
  method: string
  headers: readonly Readonly<{ name: string; value: string }>[]
  body: Uint8Array | null | undefined
}>

/** Validates the exact paused native form bytes without changing or releasing the request. */
export function matchesReviewedGreenhouseSubmitRequest(
  request: ReviewedGreenhousePausedRequest,
  rawIntent: unknown,
  approvedLetter: unknown,
): boolean {
  const intent = parseFormIntent(rawIntent)
  if (!intent || typeof approvedLetter !== "string" || !validText(approvedLetter)
    || !sameTextareaValue(intent.fieldValue, approvedLetter) || !validRequest(request)
    || !matchesSubmissionRequest(intent.destination, { url: () => request.url, method: () => request.method })) return false
  const headers = readRequestHeaders(request.headers)
  if (!headers || request.body.byteLength === 0 || request.body.byteLength > MAX_FORM_BYTES + MAX_ATTACHMENT_BYTES) return false
  const { contentType, contentLength, contentEncoding, transferEncoding } = headers
  if (!contentType || contentType.length > MAX_CONTENT_TYPE_LENGTH || /[^\t\x20-\x7e]/.test(contentType)
    || (contentLength !== undefined && contentLength !== String(request.body.byteLength))
    || (contentEncoding !== undefined && !/^[ \t]{0,8}identity[ \t]{0,8}$/i.test(contentEncoding))
    || transferEncoding !== undefined) return false

  try {
    if (URL_ENCODED.test(contentType.trim())) return !intent.attachment && matchesUrlEncoded(request.body, intent, approvedLetter)
    const boundary = MULTIPART_BOUNDARY.exec(contentType.trim())
    const delimiter = boundary?.[1] ?? boundary?.[2]
    return Boolean(delimiter && !delimiter.endsWith(" ") && matchesMultipart(
      Buffer.from(request.body.buffer, request.body.byteOffset, request.body.byteLength), delimiter, intent, approvedLetter,
    ))
  } catch { return false }
}

function parseFormIntent(value: unknown): ReviewedGreenhouseSubmitFormIntent | null {
  const row = exactRecord(value, ["destination", "fieldName", "fieldValue"], ["attachment"])
  if (!row || !isValidSubmissionIntent(row.destination) || !validName(row.fieldName)
    || row.fieldName.toLowerCase() === "_charset_" || !validText(row.fieldValue)) return null
  let destination: SubmissionRequestIntent
  try {
    const parsed = exactRecord(row.destination, ["url", "method"])
    if (!parsed || typeof parsed.url !== "string" || typeof parsed.method !== "string") return null
    destination = { url: parsed.url, method: parsed.method }
  } catch { return null }
  if (row.attachment === undefined) return { destination, fieldName: row.fieldName, fieldValue: row.fieldValue }
  const attachment = parseAttachment(row.attachment)
  if (!attachment || attachment.fieldName.toLowerCase() === row.fieldName.toLowerCase()) return null
  return { destination, fieldName: row.fieldName, fieldValue: row.fieldValue, attachment }
}

function parseAttachment(value: unknown): ReviewedGreenhouseSubmitAttachment | null {
  const row = exactRecord(value, ["bytes", "fieldName", "filename", "mimeType"])
  if (!row || !validName(row.fieldName) || row.fieldName.toLowerCase() === "_charset_"
    || !validPublicPdfFilename(row.filename) || row.mimeType !== "application/pdf"
    || !(row.bytes instanceof Uint8Array) || row.bytes.byteLength < 5 || row.bytes.byteLength > MAX_ATTACHMENT_BYTES
    || !Buffer.from(row.bytes.buffer, row.bytes.byteOffset, 5).equals(Buffer.from("%PDF-"))) return null
  return { fieldName: row.fieldName, filename: row.filename, mimeType: "application/pdf", bytes: row.bytes }
}

function readRequestHeaders(headers: readonly Readonly<{ name: string; value: string }>[]): {
  contentType: string | null; contentLength?: string; contentEncoding?: string; transferEncoding?: string;
} | null {
  if (!Array.isArray(headers) || headers.length > 100) return null
  const values = new Map<string, string[]>()
  for (const header of headers) {
    if (!header || typeof header.name !== "string" || typeof header.value !== "string"
      || header.name.length > 128 || header.value.length > 8_192 || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(header.name)
      || /[\r\n\u0000]/.test(header.value)) return null
    const key = header.name.toLowerCase()
    const entries = values.get(key) ?? []
    entries.push(header.value)
    values.set(key, entries)
  }
  const one = (name: string): string | undefined | null => {
    const entries = values.get(name)
    return entries === undefined ? undefined : entries.length === 1 ? entries[0] : null
  }
  const contentType = one("content-type")
  const contentLength = one("content-length")
  const contentEncoding = one("content-encoding")
  const transferEncoding = one("transfer-encoding")
  if (contentType === null || contentLength === null || contentEncoding === null || transferEncoding === null
    || contentType === undefined || contentLength !== undefined && (!/^\d{1,10}$/.test(contentLength) || Number(contentLength) > MAX_FORM_BYTES + MAX_ATTACHMENT_BYTES)) return null
  return { contentType, ...(contentLength === undefined ? {} : { contentLength }),
    ...(contentEncoding === undefined ? {} : { contentEncoding }), ...(transferEncoding === undefined ? {} : { transferEncoding }) }
}

function matchesUrlEncoded(body: Uint8Array, intent: ReviewedGreenhouseSubmitFormIntent, approvedLetter: string): boolean {
  if (body.byteLength > MAX_FORM_BYTES) return false
  const encoded = utf8.decode(body)
  if (encoded.split("&").some(pair => !URL_ENCODED_PAIR.test(pair))) return false
  decodeURIComponent(encoded)
  const fields = new URLSearchParams(encoded)
  let found = false
  for (const [name, value] of fields) {
    if (!validName(name) || !validCharsetField(name, value) || ambiguousFieldName(name, intent.fieldName)) return false
    if (name === intent.fieldName) {
      if (found || !matchesNativeText(value, approvedLetter)) return false
      found = true
    }
  }
  return found
}

function matchesMultipart(
  body: Buffer, boundary: string, intent: ReviewedGreenhouseSubmitFormIntent, approvedLetter: string,
): boolean {
  const start = Buffer.from("--" + boundary), delimiter = Buffer.from("\r\n--" + boundary)
  if (!at(body, start, 0)) return false
  let cursor = start.length, attachmentBytes = 0, foundLetter = false, foundAttachment = false
  while (at(body, crlf, cursor)) {
    const headersStart = cursor + crlf.length
    const headersStop = body.indexOf(headerEnd, headersStart)
    if (headersStop === -1 || headersStop - headersStart > MAX_FORM_BYTES) return false
    const headers = utf8.decode(body.subarray(headersStart, headersStop)).split("\r\n")
    const disposition = DISPOSITION.exec(headers[0] ?? "")
    if (!disposition || /%(?:0a|0d|22)/i.test(disposition[1]!)) return false
    const [, name, filename] = disposition
    const isFile = filename !== undefined
    if (!validName(name) || ambiguousFieldName(name, intent.fieldName)
      || Boolean(intent.attachment && ambiguousFieldName(name, intent.attachment.fieldName))
      || Boolean(intent.attachment && !isFile && name === intent.attachment.fieldName) || headers.length !== 1
      && !(filename !== undefined && headers.length === 2 && FILE_CONTENT_TYPE.test(headers[1]!))) return false
    const valueStart = headersStop + headerEnd.length
    const valueStop = body.indexOf(delimiter, valueStart)
    if (valueStop === -1) return false
    const size = valueStop - valueStart
    if (isFile) {
      const attachment = intent.attachment
      if (!attachment || foundAttachment || name !== attachment.fieldName || filename !== attachment.filename
        || headers.length !== 2 || headers[1]!.toLowerCase() !== "content-type: " + attachment.mimeType
        || size !== attachment.bytes.byteLength || size > MAX_ATTACHMENT_BYTES
        || !body.subarray(valueStart, valueStop).equals(Buffer.from(attachment.bytes.buffer, attachment.bytes.byteOffset, attachment.bytes.byteLength))) return false
      foundAttachment = true
      attachmentBytes += size
    } else {
      if (size > MAX_FORM_BYTES) return false
      const value = utf8.decode(body.subarray(valueStart, valueStop))
      if (!validCharsetField(name, value)) return false
      if (name === intent.fieldName) {
        if (foundLetter || !matchesNativeText(value, approvedLetter)) return false
        foundLetter = true
      }
    }
    cursor = valueStop + delimiter.length
    if (cursor - attachmentBytes > MAX_FORM_BYTES) return false
  }
  if (!foundLetter || (intent.attachment && !foundAttachment) || !at(body, finalMarker, cursor)
    || body.byteLength - attachmentBytes > MAX_FORM_BYTES) return false
  const end = cursor + finalMarker.length
  return end === body.length || end + crlf.length === body.length && at(body, crlf, end)
}

function validRequest(request: ReviewedGreenhousePausedRequest): request is ReviewedGreenhousePausedRequest & { body: Uint8Array } {
  return Boolean(request && typeof request.url === "string" && request.url.length <= 8_192
    && request.method === "POST" && request.body instanceof Uint8Array && request.headers)
}
function validText(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= MAX_REVIEWED_TEXT_LENGTH && Boolean(value.trim()) }
function validName(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_NAME_LENGTH && !/[\u0000-\u001f\u007f]/.test(value) }
function validPublicPdfFilename(value: unknown): value is string {
  return typeof value === "string" && value.length > 4 && value.length <= 128 && /\.pdf$/i.test(value)
    && !/[<>:"/\\|?*\u0000-\u001f\u007f]/.test(value) && !/[. ]$/.test(value)
}
function validCharsetField(name: string, value: string): boolean { return name.toLowerCase() !== "_charset_" || value.toLowerCase() === "utf-8" }
function ambiguousFieldName(value: string, expected: string): boolean { return value !== expected && value.toLowerCase() === expected.toLowerCase() }
function sameTextareaValue(left: string, right: string): boolean { return normalizeLineEndings(left) === normalizeLineEndings(right) }
function normalizeLineEndings(value: string): string { return value.replace(/\r\n?|\n/g, "\n") }
function matchesNativeText(actual: string, approved: string): boolean { return actual === approved || actual === approved.replace(/\r\n?|\n/g, "\r\n") }
function at(body: Buffer, expected: Buffer, offset: number): boolean { return body.subarray(offset, offset + expected.length).equals(expected) }

function exactRecord(value: unknown, requiredKeys: readonly string[], optionalKeys: readonly string[] = []): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    const ownKeys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null)
      || ownKeys.some(key => typeof key !== "string" || ![...requiredKeys, ...optionalKeys].includes(key))
      || requiredKeys.some(key => !ownKeys.includes(key)) || ownKeys.length < requiredKeys.length
      || ownKeys.length > requiredKeys.length + optionalKeys.length) return null
    const result: Record<string, unknown> = {}
    for (const key of ownKeys) {
      if (typeof key !== "string") return null
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return null
      result[key] = descriptor.value
    }
    return result
  } catch { return null }
}

import { URLSearchParams } from "node:url";
import type { Request } from "playwright-core";
import type { ReviewedGreenhouseSubmitField } from "../flows/greenhouse-flow.js";
import type { ReviewedSubmissionRelease, SubmissionRequestProtection } from "./application-submission-route-gate.js";

// Keep the verified letter and applicant attachment limits used by the source reader and resume intake.
const MAX_REVIEWED_TEXT_LENGTH = 20_000;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
// Includes percent-encoding expansion for the letter and room for fields and MIME framing.
const MAX_FORM_BYTES = 256 * 1024;
const MAX_CONTENT_TYPE_LENGTH = 256;
const URL_ENCODED = /^application\/x-www-form-urlencoded(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
const URL_ENCODED_PAIR = /^[a-z0-9*_.%+-]+=[a-z0-9*_.%+-]*$/i;
const MULTIPART_BOUNDARY = /^multipart\/form-data[ \t]*;[ \t]*boundary[ \t]*=[ \t]*(?:"([a-z0-9'()+_,./:=? -]{1,70})"|([a-z0-9'+_.-]{1,70}))$/i;
const DISPOSITION = /^content-disposition:[ \t]*form-data;[ \t]*name="([^"\\\u0000-\u001f\u007f]+)"(?:;[ \t]*filename="([^"\\\u0000-\u001f\u007f]*)")?$/i;
const FILE_CONTENT_TYPE = /^content-type:[ \t]*[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const crlf = Buffer.from("\r\n");
const headerEnd = Buffer.from("\r\n\r\n");
const finalMarker = Buffer.from("--");

type PausedRequest = Readonly<{
  method: string;
  contentType: string | null | undefined;
  contentEncoding?: string | null;
  contentLength?: string | null;
  body: Uint8Array | null | undefined;
}>;
export type ReviewedGreenhouseSubmitAttachment = Readonly<{
  fieldName: string; filename: "resume.pdf"; mimeType: "application/pdf"; bytes: Uint8Array;
}>;
export type ReviewedGreenhouseSubmitMaterial = Readonly<{ fieldName: string; text: string; attachment?: ReviewedGreenhouseSubmitAttachment }>;
type BoundReviewedSubmit = ReviewedGreenhouseSubmitField & Readonly<{ text: string; attachment?: ReviewedGreenhouseSubmitAttachment }>;

export function prepareReviewedRequestProtection(
  text: string, release: ReviewedSubmissionRelease, attemptToken: string, afterFenceCommitted: () => void,
): { protection: SubmissionRequestProtection; bind(field: ReviewedGreenhouseSubmitField, attachment?: ReviewedGreenhouseSubmitAttachment): boolean } {
  let bound: BoundReviewedSubmit | null = null;
  return {
    bind(field, attachment) { if (bound) return false; bound = { ...field, text, ...(attachment ? { attachment } : {}) }; return true; },
    protection: { kind: "reviewed-required", release, attemptToken, afterFenceCommitted, verify: async (request: Request) => {
      if (!bound) return false;
      const headers = new Map<string, string>();
      for (const { name, value } of await request.headersArray()) {
        const key = name.toLowerCase();
        if (key !== "content-type" && key !== "content-encoding" && key !== "content-length") continue;
        if (headers.has(key)) return false;
        headers.set(key, value);
      }
      const contentType = headers.get("content-type");
      if (contentType?.split(";", 1)[0]?.trim().toLowerCase() !== bound.encoding) return false;
      return matchesReviewedGreenhouseSubmitRequest({ method: request.method(), contentType, contentEncoding: headers.get("content-encoding"), contentLength: headers.get("content-length"), body: request.postDataBuffer() }, bound);
    } },
  };
}

/** Checks the captured bytes before forwarding a native form. The body and proof stay in the caller's memory. */
export function matchesReviewedGreenhouseSubmitRequest(request: PausedRequest, approved: ReviewedGreenhouseSubmitMaterial): boolean {
  const { method, contentType, contentEncoding, contentLength, body } = request;
  if (method !== "POST" || !(body instanceof Uint8Array) || !body.byteLength || body.byteLength > MAX_FORM_BYTES + MAX_ATTACHMENT_BYTES ||
    typeof contentType !== "string" || contentType.length > MAX_CONTENT_TYPE_LENGTH || /[^\t\x20-\x7e]/.test(contentType) ||
    (contentEncoding != null && (typeof contentEncoding !== "string" || !/^[ \t]{0,8}identity[ \t]{0,8}$/i.test(contentEncoding))) ||
    (contentLength != null && (typeof contentLength !== "string" || contentLength.length > 23 ||
      contentLength.replace(/^[ \t]+|[ \t]+$/g, "") !== String(body.byteLength))) ||
    !validName(approved.fieldName) || typeof approved.text !== "string" ||
    approved.text.length > MAX_REVIEWED_TEXT_LENGTH || !approved.text.trim() ||
    (approved.attachment !== undefined && (!validAttachment(approved.attachment) ||
      approved.attachment.fieldName === approved.fieldName || approved.attachment.fieldName === "_charset_"))) return false;

  const type = contentType.trim();
  try {
    if (URL_ENCODED.test(type)) return !approved.attachment && matchesUrlEncoded(body, approved);
    const boundary = MULTIPART_BOUNDARY.exec(type);
    const delimiter = boundary?.[1] ?? boundary?.[2];
    if (!delimiter || delimiter.endsWith(" ")) return false;
    return matchesMultipart(Buffer.from(body.buffer, body.byteOffset, body.byteLength), delimiter, approved);
  } catch {
    return false;
  }
}

function matchesUrlEncoded(body: Uint8Array, approved: ReviewedGreenhouseSubmitMaterial): boolean {
  if (body.byteLength > MAX_FORM_BYTES) return false;
  const encoded = utf8.decode(body);
  if (encoded.split("&").some(pair => !URL_ENCODED_PAIR.test(pair))) return false;
  // URLSearchParams replaces invalid escapes and invalid UTF-8. Require strict decoding first.
  decodeURIComponent(encoded);
  const fields = new URLSearchParams(encoded);
  for (const [name, value] of fields) if (!validName(name) || !validCharsetField(name, value)) return false;
  const values = fields.getAll(approved.fieldName);
  return values.length === 1 && matchesText(values[0], approved.text);
}

function matchesMultipart(body: Buffer, boundary: string, approved: ReviewedGreenhouseSubmitMaterial): boolean {
  const start = Buffer.from("--" + boundary);
  const delimiter = Buffer.from("\r\n--" + boundary);
  if (!at(body, start, 0)) return false;
  let cursor = start.length;
  let attachmentBytes = 0;
  let found = false;
  let foundAttachment = false;
  // Native HTML emits a quoted disposition, CRLF framing and no transfer encoding or epilogue.
  while (at(body, crlf, cursor)) {
    const headersStart = cursor + crlf.length;
    const headersEnd = body.indexOf(headerEnd, headersStart);
    if (headersEnd === -1 || headersEnd - headersStart > MAX_FORM_BYTES) return false;
    const headers = utf8.decode(body.subarray(headersStart, headersEnd)).split("\r\n");
    const disposition = DISPOSITION.exec(headers[0]);
    if (!disposition || /%(?:0a|0d|22)/i.test(disposition[1])) return false;
    const [, name, filename] = disposition;
    const isFile = filename !== undefined;
    if (headers.length !== 1 && !(isFile && headers.length === 2 && FILE_CONTENT_TYPE.test(headers[1]))) return false;

    const valueStart = headersEnd + headerEnd.length;
    const valueEnd = body.indexOf(delimiter, valueStart);
    if (valueEnd === -1) return false;
    const size = valueEnd - valueStart;
    if (isFile) {
      attachmentBytes += size;
      if (approved.attachment) {
        const attachment = approved.attachment;
        if (foundAttachment || name !== attachment.fieldName || filename !== attachment.filename ||
          headers.length !== 2 || headers[1]!.toLowerCase() !== "content-type: " + attachment.mimeType ||
          size !== attachment.bytes.byteLength || !body.subarray(valueStart, valueEnd).equals(Buffer.from(attachment.bytes))) return false;
        foundAttachment = true;
      } else if (name === approved.fieldName || name === "_charset_" || attachmentBytes > MAX_ATTACHMENT_BYTES) return false;
    } else {
      if (size > MAX_FORM_BYTES) return false;
      const value = utf8.decode(body.subarray(valueStart, valueEnd));
      if (!validCharsetField(name, value)) return false;
      if (approved.attachment && name === approved.attachment.fieldName) return false;
      if (name === approved.fieldName) {
        if (found || !matchesText(value, approved.text)) return false;
        found = true;
      }
    }
    cursor = valueEnd + delimiter.length;
    if (cursor - attachmentBytes > MAX_FORM_BYTES) return false;
  }
  if (!found || (approved.attachment && !foundAttachment) || !at(body, finalMarker, cursor) || body.byteLength - attachmentBytes > MAX_FORM_BYTES) return false;
  const end = cursor + finalMarker.length;
  return end === body.length || (end + crlf.length === body.length && at(body, crlf, end));
}

function validName(name: string): boolean {
  return typeof name === "string" && name.length > 0 && name.length <= MAX_FORM_BYTES && !/[\u0000-\u001f\u007f]/.test(name);
}

function validAttachment(attachment: ReviewedGreenhouseSubmitAttachment): boolean {
  return validName(attachment.fieldName) && attachment.filename === "resume.pdf" && attachment.mimeType === "application/pdf" &&
    attachment.bytes instanceof Uint8Array && attachment.bytes.byteLength >= 5 && attachment.bytes.byteLength <= MAX_ATTACHMENT_BYTES &&
    Buffer.from(attachment.bytes.buffer, attachment.bytes.byteOffset, 5).equals(Buffer.from("%PDF-"));
}

function validCharsetField(name: string, value: string): boolean {
  return name !== "_charset_" || value.toLowerCase() === "utf-8";
}

function matchesText(actual: string, approved: string): boolean {
  // HTML serializes textarea line endings as CRLF.
  return actual === approved || actual === approved.replace(/\r\n?|\n/g, "\r\n");
}

function at(body: Buffer, expected: Buffer, offset: number): boolean {
  return body.subarray(offset, offset + expected.length).equals(expected);
}

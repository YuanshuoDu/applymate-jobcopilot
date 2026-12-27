import type { Buffer } from "node:buffer"

export type ReviewedMultipartBodyChecks = Record<string, boolean>
export type ReviewedMultipartFailureStage = "original_form_parse" | "form_inspection" | "request_file_read"
  | "browser_file_evidence" | "multipart_rebuild" | "final_form_parse" | "final_form_inspection" | "final_file_read"
export type ReviewedRequestProjectionOutcome = "accepted" | "length_mismatch" | "rejected"
export type ReviewedMultipartReceiverAttachment = Readonly<{ name: string; bytes: Buffer }>
export type ReviewedMultipartBrowserFileEvidence = Readonly<{
  browserFilePresent: boolean
  browserFileMimeValid: boolean
  browserFileSizeNonempty: boolean
  browserFileSizeWithinLimit: boolean
  browserFileNameMatches: boolean
  browserFileBytesMatch: boolean
}>

export type ReviewedMultipartBodyResult =
  | { status: "bound"; body: Buffer; contentType: string; checks: ReviewedMultipartBodyChecks }
  | { status: "attachment_unavailable"; checks: ReviewedMultipartBodyChecks; failureStage?: ReviewedMultipartFailureStage }

export declare function bindReviewedMultipartBody(input: {
  page: unknown
  body: Buffer
  contentType: string
  approvedAttachment: Buffer
  fileName: string
  expectedFirstName: string
  expectedCoverLetter: string
  maxBodyBytes: number
  browserFileEvidence?: Promise<ReviewedMultipartBrowserFileEvidence>
}): Promise<ReviewedMultipartBodyResult>

export declare function startReviewedMultipartFileEvidence(
  page: unknown,
  approvedAttachment: Buffer,
  fileName: string,
  maxBodyBytes: number,
): Promise<ReviewedMultipartBrowserFileEvidence>

export declare function reviewedRequestProjectionOutcome(input: {
  method: string
  contentType: string | undefined
  contentEncoding?: string
  contentLength?: string
  body: Buffer
  fieldName: string
  text: string
}): ReviewedRequestProjectionOutcome

export declare function parseReviewedMultipartReceiverAttachment(input: {
  body: Buffer
  contentType: string
  expectedCoverLetter: string
  maxBodyBytes: number
}): Promise<ReviewedMultipartReceiverAttachment | null>

import type { Buffer } from "node:buffer"

export type ReviewedMultipartBodyChecks = Record<string, boolean>
export type ReviewedRequestProjectionOutcome = "accepted" | "length_mismatch" | "rejected"
export type ReviewedMultipartReceiverAttachment = Readonly<{ name: string; bytes: Buffer }>

export type ReviewedMultipartBodyResult =
  | { status: "bound"; body: Buffer; contentType: string; checks: ReviewedMultipartBodyChecks }
  | { status: "attachment_unavailable"; checks: ReviewedMultipartBodyChecks }

export declare function bindReviewedMultipartBody(input: {
  page: unknown
  body: Buffer
  contentType: string
  approvedAttachment: Buffer
  fileName: string
  expectedFirstName: string
  expectedCoverLetter: string
  maxBodyBytes: number
}): Promise<ReviewedMultipartBodyResult>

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

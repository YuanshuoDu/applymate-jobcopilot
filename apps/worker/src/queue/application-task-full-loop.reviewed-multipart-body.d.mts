import type { Buffer } from "node:buffer"

export type ReviewedMultipartBodyChecks = Record<string, boolean>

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

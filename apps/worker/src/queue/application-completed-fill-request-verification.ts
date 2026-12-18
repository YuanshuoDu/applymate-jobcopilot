import type { Request } from "playwright-core"
import type { ReviewedGreenhouseSubmitField } from "../flows/greenhouse-flow.js"
import { matchesReviewedGreenhouseSubmitRequest } from "./reviewed-greenhouse-submit-request.js"

export function prepareReviewedRequestVerification(text: string) {
  let bound: ReviewedGreenhouseSubmitField | null = null
  return {
    bind(field: ReviewedGreenhouseSubmitField) { if (bound) return false; bound = { ...field }; return true },
    async verify(request: Request) {
      if (!bound) return false
      const headers = new Map<string, string>()
      for (const { name, value } of await request.headersArray()) {
        const key = name.toLowerCase()
        if (key !== "content-type" && key !== "content-encoding" && key !== "content-length") continue
        if (headers.has(key)) return false
        headers.set(key, value)
      }
      const contentType = headers.get("content-type")
      if (contentType?.split(";", 1)[0]?.trim().toLowerCase() !== bound.encoding) return false
      return matchesReviewedGreenhouseSubmitRequest({ method: request.method(), contentType, contentEncoding: headers.get("content-encoding"), contentLength: headers.get("content-length"), body: request.postDataBuffer() }, { fieldName: bound.fieldName, text })
    },
  }
}

import type { Request } from "playwright-core"
import { describe, expect, it } from "vitest"
import { prepareReviewedRequestVerification } from "./application-completed-fill-request-verification.js"

const fieldName = "cover_letter"
const encoding = "application/x-www-form-urlencoded" as const
const approved = "Approved synthetic cover letter."

function request(text = approved, headers = [{ name: "Content-Type", value: encoding }] as { name: string; value: string }[]) {
  return {
    method: () => "POST",
    headersArray: async () => headers,
    postDataBuffer: () => Buffer.from(new URLSearchParams({ [fieldName]: text }).toString()),
  } as unknown as Request
}

describe("reviewed request verification", () => {
  it("requires one field binding and retains it for the actual paused request", async () => {
    const verification = prepareReviewedRequestVerification(approved)
    await expect(verification.verify(request())).resolves.toBe(false)
    expect(verification.bind({ fieldName, encoding })).toBe(true)
    expect(verification.bind({ fieldName: "another_field", encoding })).toBe(false)
    await expect(verification.verify(request())).resolves.toBe(true)
    await expect(verification.verify(request("Changed text."))).resolves.toBe(false)
  })

  it("rejects duplicated selected headers or a different form encoding", async () => {
    const verification = prepareReviewedRequestVerification(approved)
    expect(verification.bind({ fieldName, encoding })).toBe(true)
    await expect(verification.verify(request(approved, [
      { name: "Content-Type", value: encoding }, { name: "content-type", value: encoding },
    ]))).resolves.toBe(false)
    await expect(verification.verify(request(approved, [{ name: "Content-Type", value: "text/plain" }])))
      .resolves.toBe(false)
  })
})

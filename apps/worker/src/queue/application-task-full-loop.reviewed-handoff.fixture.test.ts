import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { createReviewedSiteState } from "./application-task-full-loop.reviewed-handoff.fixture.mjs"

function request(method: string, url: string) {
  return Object.assign(new EventEmitter(), { method, url, resume: vi.fn() })
}
function response() {
  return { writeHead: vi.fn().mockReturnThis(), end: vi.fn(), destroy: vi.fn() }
}

describe("isolated reviewed application site", () => {
  it("preserves the original 409 control", () => {
    const site = createReviewedSiteState(), req = request("POST", "/example-reviewed/jobs/1"), res = response()
    expect(site.handle(req, res)).toBe(true)
    expect(req.resume).toHaveBeenCalledOnce()
    expect(res.writeHead).toHaveBeenCalledWith(409)
    expect(site.stats()).toMatchObject({ reviewedSubmitCount: 1, reviewedSuccessSubmitCount: 0 })
  })

  it("records the distinct success only after the actual local request ends", () => {
    const site = createReviewedSiteState(), req = request("POST", "/example-reviewed-success/jobs/1"), res = response()
    expect(site.handle(req, res)).toBe(true)
    expect(req.resume).toHaveBeenCalledOnce()
    expect(site.stats().reviewedSuccessSubmitCount).toBe(0)
    req.emit("data", Buffer.from("synthetic"))
    req.emit("end")
    expect(site.stats()).toMatchObject({ reviewedSubmitCount: 0, reviewedSuccessSubmitCount: 1 })
    expect(res.writeHead).toHaveBeenCalledWith(200, { "content-type": "text/html; charset=utf-8" })
    expect(res.end).toHaveBeenCalledWith("<!doctype html><title>Application received</title>")
  })

  it("rejects an oversized local request without recording success", () => {
    const site = createReviewedSiteState(), req = request("POST", "/example-reviewed-success/jobs/1"), res = response()
    expect(site.handle(req, res)).toBe(true)
    req.emit("data", Buffer.alloc(1_048_577))
    req.emit("end")
    expect(res.writeHead).toHaveBeenCalledWith(413)
    expect(site.stats().reviewedSuccessSubmitCount).toBe(0)
  })
})

import { describe, expect, it, vi } from "vitest"
import { createApplicationSubmissionRouteHandoff } from "./application-submission-route-handoff.js"

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(resolvePromise => {
    resolve = () => resolvePromise()
  })
  return { promise, resolve }
}

describe("application submission route handoff", () => {
  it("waits for delayed exact route work to be observed and settled", async () => {
    const handoff = createApplicationSubmissionRouteHandoff()
    const controller = new AbortController()
    const work = deferred()
    let completed = false
    const waiting = handoff.wait(controller.signal).then(result => { completed = true; return result })

    await Promise.resolve()
    expect(completed).toBe(false)
    handoff.observe(work.promise)
    await Promise.resolve()
    expect(completed).toBe(false)
    work.resolve()

    await expect(waiting).resolves.toBe("route_work_settled")
    expect(completed).toBe(true)
  })

  it("returns the interruption outcome when no route work is observed", async () => {
    const handoff = createApplicationSubmissionRouteHandoff()
    const controller = new AbortController()
    const waiting = handoff.wait(controller.signal)

    controller.abort()

    await expect(waiting).resolves.toBe("aborted_before_route_work")
  })

  it("waits for observed route work even if cancellation arrives afterward", async () => {
    const handoff = createApplicationSubmissionRouteHandoff()
    const controller = new AbortController()
    const work = deferred()
    let completed = false
    handoff.observe(work.promise)
    controller.abort()
    const waiting = handoff.wait(controller.signal).then(result => { completed = true; return result })

    await Promise.resolve()
    expect(completed).toBe(false)
    work.resolve()

    await expect(waiting).resolves.toBe("route_work_settled")
    expect(completed).toBe(true)
  })

  it("keeps the first observed work when a later observation arrives", async () => {
    const handoff = createApplicationSubmissionRouteHandoff()
    const first = deferred()
    const later = Promise.resolve()
    handoff.observe(first.promise)
    handoff.observe(later)
    const waiting = handoff.wait(new AbortController().signal)

    await Promise.resolve()
    let completed = false
    void waiting.then(() => { completed = true })
    await Promise.resolve()
    expect(completed).toBe(false)
    first.resolve()

    await expect(waiting).resolves.toBe("route_work_settled")
  })

  it("propagates failure from the observed route work", async () => {
    const handoff = createApplicationSubmissionRouteHandoff()
    const expected = new Error("route-work-failed")
    handoff.observe(Promise.reject(expected))

    await expect(handoff.wait(new AbortController().signal)).rejects.toBe(expected)
  })

  it("removes the abort listener when route work wins the wait", async () => {
    const handoff = createApplicationSubmissionRouteHandoff()
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, "addEventListener")
    const remove = vi.spyOn(controller.signal, "removeEventListener")
    const work = deferred()
    const waiting = handoff.wait(controller.signal)
    handoff.observe(work.promise)
    work.resolve()

    await expect(waiting).resolves.toBe("route_work_settled")
    expect(add).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledOnce()
    expect(remove.mock.calls[0]?.[0]).toBe("abort")
  })

  it("removes the abort listener when cancellation wins before route work", async () => {
    const handoff = createApplicationSubmissionRouteHandoff()
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, "addEventListener")
    const remove = vi.spyOn(controller.signal, "removeEventListener")
    const waiting = handoff.wait(controller.signal)

    controller.abort()

    await expect(waiting).resolves.toBe("aborted_before_route_work")
    expect(add).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledOnce()
    expect(remove.mock.calls[0]?.[0]).toBe("abort")
  })
})

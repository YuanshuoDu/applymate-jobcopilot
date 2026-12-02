import { describe, expect, it, vi } from "vitest"

import { createWorkbenchSubmitEnqueueRestartWitness, WORKBENCH_SUBMIT_RECOVERY_PATH } from "./workbench-submit-enqueue-restart.fixture"

const actionPath = "/api/agent/sessions/test/actions"
function post(path: string) { return new Request("http://localhost" + path, { method: "POST" }) }

function fixture(status = 200, body: unknown = { status: "enqueued" }) {
  const trace: string[] = []
  const receive = vi.fn(async () => { trace.push("receiver_return"); return Response.json(body, { status }) })
  const witness = createWorkbenchSubmitEnqueueRestartWitness({
    actionPath,
    approve: async () => {
      expect(witness.activeApproval()).toBe(true)
      trace.push("resolver_return")
      await witness.approvalCommitted()
      trace.push("foreground_enqueue")
      return new Response(null, { status: 202 })
    },
    receive,
    observeCommit: async phase => { trace.push(phase + "_verified") },
  })
  return { witness, trace, receive }
}

describe("protected Workbench restart checkpoints", () => {
  it("observes each real-handler return before that connection can be cut and blocks a second call", async () => {
    const { witness, trace, receive } = fixture()
    expect(witness.activeApproval()).toBe(false)
    await witness.dispatch(actionPath, post(actionPath), async () => { trace.push("original_cut") })
    await witness.dispatch(WORKBENCH_SUBMIT_RECOVERY_PATH, post(WORKBENCH_SUBMIT_RECOVERY_PATH), async () => { trace.push("publisher_cut") })
    expect(trace).toEqual(["resolver_return", "approval_verified", "original_cut", "receiver_return", "recovery_verified", "publisher_cut"])
    const cut = vi.fn()
    expect((await witness.dispatch(actionPath, post(actionPath), cut))?.status).toBe(409)
    expect((await witness.dispatch(WORKBENCH_SUBMIT_RECOVERY_PATH, post(WORKBENCH_SUBMIT_RECOVERY_PATH), cut))?.status).toBe(409)
    expect(receive).toHaveBeenCalledOnce()
    expect(cut).not.toHaveBeenCalled()
  })

  it.each([[503, { status: "enqueued" }], [200, { status: "acknowledged" }], [200, { status: "enqueued", extra: true }]])(
    "does not cut when the real receiver response is unproved (%s)",
    async (status, body) => {
      const { witness } = fixture(status, body)
      const cut = vi.fn()
      await witness.dispatch(actionPath, post(actionPath), cut)
      cut.mockClear()
      await expect(witness.dispatch(WORKBENCH_SUBMIT_RECOVERY_PATH, post(WORKBENCH_SUBMIT_RECOVERY_PATH), cut))
        .rejects.toThrow("workbench_submit_recovery_receiver_commit_unconfirmed")
      expect(cut).not.toHaveBeenCalled()
      expect(witness.snapshot().publisherAckDropped).toBe(false)
    },
  )

  it("refuses to cut the original response when the independent commit witness fails", async () => {
    const cut = vi.fn(), receive = vi.fn()
    const witness = createWorkbenchSubmitEnqueueRestartWitness({
      actionPath, receive, approve: (): Promise<Response> => witness.approvalCommitted(),
      observeCommit: async () => { throw new Error("decision unavailable") },
    })
    await expect(witness.dispatch(actionPath, post(actionPath), cut)).rejects.toThrow("decision unavailable")
    expect(cut).not.toHaveBeenCalled()
    expect(witness.snapshot()).toMatchObject({ browserAckDropped: false, publisherAckDropped: false })
  })

  it("does not enter recovery before the original scoped approval and cut", async () => {
    const { witness, receive } = fixture()
    expect((await witness.dispatch(WORKBENCH_SUBMIT_RECOVERY_PATH, post(WORKBENCH_SUBMIT_RECOVERY_PATH), vi.fn()))?.status).toBe(409)
    expect(receive).not.toHaveBeenCalled()
    await expect(witness.approvalCommitted()).rejects.toThrow("workbench_submit_recovery_approval_boundary_missing")
  })
})
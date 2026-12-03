import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { readSettledApprovedFillDependencyPark, reviewedFillDependencyWaitReceipt } from "./settled-approved-fill-dependency-park.js"

const identity = { userId: "owner", sessionId: "session", fillTurnId: "fill", rootTaskId: "root",
  applicationTaskId: "application", jobId: "job", approvalId: "application-fill:application:fill" }
const dependency = { waitId: "wait-dc89ff18-13a3-4ba7-8970-8935b7f9d24a", stepCount: 2, toolCallCount: 2 }
const root = { ...dependency, status: "waiting_for_dependency", finalItemId: null }
const proof = { ...dependency, fillerTaskId: "filler", fillerAttemptCount: 2, waitStepId: "step", waitToolCallId: "wait-call" }
const usedAt = new Date("2026-12-01T10:00:00.001Z")
const receipt = { ...reviewedFillDependencyWaitReceipt(identity, proof, usedAt), createdAt: usedAt }
const wait = { id: dependency.waitId, userId: identity.userId, sessionId: identity.sessionId, consumedAt: usedAt }
const filler = { id: "filler", attemptCount: 2, status: "completed", taskType: "application_fill_for_review", completedAt: usedAt,
  leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, closedAt: null, nextAttemptAt: null, failureReason: null }
function fixture(override: { receipts?: unknown[]; waits?: unknown[]; fillers?: unknown[] } = {}) {
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    if (sql.includes('FROM "application_task_events"')) return { rows: override.receipts ?? [receipt] }
    if (sql.includes('FROM "agent_wait_conditions"')) return { rows: override.waits ?? [wait] }
    if (sql.includes('FROM "sub_agent_tasks" AS filler')) return { rows: override.fillers ?? [filler] }
    throw new Error("unexpected dependency proof query")
  })
  return { query, read: (result: unknown = root) => readSettledApprovedFillDependencyPark({ query } as unknown as PoolClient, identity, result) }
}

describe("private dependency-parked Fill evidence", () => {
  it("binds the reviewed receipt to the exact consumed Wait and unique completed filler using the narrow role read", async () => {
    const test = fixture()
    await expect(test.read()).resolves.toEqual(proof)
    const [[receiptSql, receiptValues], [waitSql, waitValues], [fillerSql, fillerValues]] = test.query.mock.calls
    expect(receiptSql).toContain("LIMIT 2")
    expect(receiptValues).toEqual(["application", receipt.type, receipt.id, "fill", dependency.waitId])
    expect(waitSql).toContain('SELECT "id","userId","sessionId","consumedAt"')
    expect(waitSql).not.toContain('"targetTaskIds"')
    expect(waitValues).toEqual(["owner", "session", dependency.waitId])
    expect(fillerSql).toContain("'turn.interrupt.requested','turn.interrupted'")
    expect(fillerSql).toContain("':event:tool-finished:'")
    expect(fillerSql).toContain('child."status" NOT IN')
    expect(fillerValues).toEqual(["owner", "session", "fill", "root", "step", "wait-call"])
    expect(receipt.data).toMatchObject({ reason: "submit_application_approval", targetTaskIds: ["filler"], matchedTaskIds: ["filler"] })
  })

  it.each([{ ...root, waitId: "" }, { ...root, waitId: "wait-original" }, { ...root, stepCount: "2" }, { ...root, finalItemId: "other" },
    { ...root, status: "waiting_for_approval" }, { ...root, extra: true }, null])("refuses a malformed Root result before querying", async result => {
    const test = fixture()
    await expect(test.read(result)).resolves.toBeNull()
    expect(test.query).not.toHaveBeenCalled()
  })

  it.each([
    { receipts: [] }, { receipts: [receipt, receipt] }, { receipts: [{ ...receipt, actor: "user" }] },
    { receipts: [{ ...receipt, data: { ...receipt.data, userId: "other" } }] },
    { receipts: [{ ...receipt, data: { ...receipt.data, targetTaskIds: ["other"] } }] },
    { receipts: [{ ...receipt, data: { ...receipt.data, matchedTaskIds: ["filler", "other"] } }] },
    { receipts: [{ ...receipt, data: { ...receipt.data, consumedAt: new Date(0).toISOString() } }] },
    { waits: [] }, { waits: [{ ...wait, userId: "other" }] }, { waits: [{ ...wait, consumedAt: null }] },
    { waits: [{ ...wait, consumedAt: new Date(0) }] }, { waits: [wait, { ...wait, id: "wait-12345678-1234-4234-8234-123456789abc", consumedAt: null }] },
    { fillers: [] }, { fillers: [filler, { ...filler, id: "other" }] }, { fillers: [{ ...filler, attemptCount: 3 }] },
    { fillers: [{ ...filler, status: "failed" }] }, { fillers: [{ ...filler, interruptRequestedAt: usedAt }] },
  ])("rejects incomplete or drifted evidence", async evidence => {
    await expect(fixture(evidence).read()).resolves.toBeNull()
  })
})

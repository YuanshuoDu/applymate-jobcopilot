import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import { APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, applicationFillTerminalOnlyReceiptIdentity,
  type ApplicationFillTerminalOnlyReceipt } from "@jobcopilot/shared"
import { acknowledgeApplicationFillTerminalOnlyReceipt, readApplicationFillTerminalOnlyReceipt,
  stageApplicationFillTerminalOnlyReceipt } from "./application-fill-terminal-only-receipt.js"

const receipt: ApplicationFillTerminalOnlyReceipt = {
  schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  userId: "owner", sessionId: "session", fillTurnId: "fill", rootTaskId: "root", applicationTaskId: "application", jobId: "job",
  approvalId: "application-fill:application:fill", fillerTaskId: "filler", fillerAttemptCount: 1, priorLeaseVersion: 1,
  constraintHash: "a".repeat(64), approvedTurnRevision: 7, decisionEventId: "decision", wakeEventId: "wake",
  wakeOutboxId: "wake-outbox", dispatchId: "dispatch", dispatchGeneration: 3,
}
const identity = applicationFillTerminalOnlyReceiptIdentity(receipt)
const pending = { ...identity, payload: receipt, publishedAt: null, attemptCount: 0, lastError: null }

function fakeClient() {
  const query = vi.fn()
  return { query, client: { query } as unknown as Pick<PoolClient, "query"> }
}

describe("private completion-only Fill receipt storage", () => {
  it("distinguishes absence, a valid pending nomination and an unrecoverable present row", async () => {
    const { query, client } = fakeClient()
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [pending] })
      .mockResolvedValueOnce({ rows: [{ ...pending, publishedAt: new Date(), attemptCount: 1 }] })
      .mockResolvedValueOnce({ rows: [{ ...pending, aggregateId: "other-session" }] })
    await expect(readApplicationFillTerminalOnlyReceipt(client, receipt.fillTurnId)).resolves.toBeUndefined()
    await expect(readApplicationFillTerminalOnlyReceipt(client, receipt.fillTurnId)).resolves.toEqual(receipt)
    await expect(readApplicationFillTerminalOnlyReceipt(client, receipt.fillTurnId)).resolves.toBeNull()
    await expect(readApplicationFillTerminalOnlyReceipt(client, receipt.fillTurnId)).resolves.toBeNull()
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('"idempotencyKey"=$1'), [identity.idempotencyKey])
  })

  it("replays only exactly the already written immutable nomination", async () => {
    const { query, client } = fakeClient()
    query.mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rows: [pending] })
      .mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rows: [{ ...pending, payload: { ...receipt, dispatchGeneration: 4 } }] })
    await expect(stageApplicationFillTerminalOnlyReceipt(client, receipt)).resolves.toBe(true)
    await expect(stageApplicationFillTerminalOnlyReceipt(client, receipt)).resolves.toBe(false)
    expect(query.mock.calls[0]).toEqual([expect.stringContaining('ON CONFLICT ("idempotencyKey") DO NOTHING'),
      [identity.id, identity.topic, identity.aggregateId, identity.idempotencyKey, JSON.stringify(receipt)]])
  })

  it("requires the exact pending receipt for the terminal acknowledgement", async () => {
    const { query, client } = fakeClient()
    query.mockResolvedValueOnce({ rows: [], rowCount: 0 }).mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }).mockResolvedValueOnce({ rowCount: 1, rows: [{ id: identity.id }] })
    await expect(acknowledgeApplicationFillTerminalOnlyReceipt(client, receipt)).resolves.toBe(false)
    await expect(acknowledgeApplicationFillTerminalOnlyReceipt(client, receipt)).resolves.toBe(true)
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('"publishedAt" IS NULL AND "attemptCount"=0 AND "lastError" IS NULL'),
      [identity.id, identity.topic, identity.aggregateId, identity.idempotencyKey, JSON.stringify(receipt)])
  })
})

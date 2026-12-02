import type { PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SubmitOutboxIntent, SubmitOutboxQueue } from "./application-submit-outbox-terminal-recovery.js"
import { APPLICATION_SUBMIT_OUTBOX_TOPIC } from "./application-submit-outbox-owner-scope.js"
import { recoverSettledSubmitDispatchAck } from "./application-submit-settled-dispatch-ack.js"
import {
  persistSuccessfulSubmitTerminalObservation, readExactSuccessfulSubmitTerminalObservationId,
} from "./application-submit-success-terminal-observation.js"
import { stageSettledApprovedFillResumeInTransaction } from "./settled-approved-fill-resume-outbox.js"

vi.mock("./application-submit-success-terminal-observation.js", async importOriginal => ({
  ...await importOriginal<typeof import("./application-submit-success-terminal-observation.js")>(),
  persistSuccessfulSubmitTerminalObservation: vi.fn(),
  readExactSuccessfulSubmitTerminalObservationId: vi.fn(),
}))
vi.mock("./settled-approved-fill-resume-outbox.js", () => ({ stageSettledApprovedFillResumeInTransaction: vi.fn() }))

const owner = { userId: "owner", cursors: {} }
const identity = {
  userId: owner.userId, jobId: "job", applicationTaskId: "task", fillTurnId: "fill", sessionId: "session",
  receiptId: "approval", constraintHash: "a".repeat(64),
}
const intent: SubmitOutboxIntent = {
  ...identity, workerTaskId: "exact-worker",
  submitPayload: { ...identity, operation: "submit", applyUrl: "https://synthetic.invalid/apply", resumePath: "", personaId: "server-side" },
}
const row = { id: "original-dispatch", topic: APPLICATION_SUBMIT_OUTBOX_TOPIC,
  aggregateId: intent.sessionId, idempotencyKey: "original-key", payload: intent }

describe("settled Fill dispatch acknowledgement", () => {
  const query = vi.fn()
  const client = { query } as unknown as PoolClient
  const queue = {
    isPaused: vi.fn().mockResolvedValue(false), toKey: (key: string) => key,
    client: Promise.resolve({ get: vi.fn().mockResolvedValue(null) }),
    getJob: vi.fn().mockResolvedValue(undefined), add: vi.fn(),
  } as unknown as SubmitOutboxQueue
  const recover = () => recoverSettledSubmitDispatchAck(client, queue, row, intent, owner)

  beforeEach(() => {
    vi.clearAllMocks()
    query.mockResolvedValue({ rowCount: 1 })
    vi.mocked(persistSuccessfulSubmitTerminalObservation).mockResolvedValue(true)
    vi.mocked(readExactSuccessfulSubmitTerminalObservationId).mockResolvedValue("observation")
    vi.mocked(stageSettledApprovedFillResumeInTransaction).mockResolvedValue("staged")
  })

  it("fails the transaction when an accepted terminal observation ID is unconfirmed", async () => {
    vi.mocked(readExactSuccessfulSubmitTerminalObservationId).mockResolvedValueOnce(null)
    await expect(recover()).rejects.toThrow("settled_fill_dispatch_ack_observation_unconfirmed")
    expect(query).not.toHaveBeenCalled()
    expect(stageSettledApprovedFillResumeInTransaction).not.toHaveBeenCalled()
  })

  it("fails the transaction when the exact original acknowledgement CAS writes zero rows", async () => {
    query.mockResolvedValueOnce({ rowCount: 0 })
    await expect(recover()).rejects.toThrow("application_submit_outbox_ack_missing")
    expect(query.mock.calls).toEqual([[expect.stringContaining('"publishedAt" IS NULL'), [
      row.id, row.aggregateId, row.topic, owner.userId, row.idempotencyKey, JSON.stringify(row.payload),
    ]]])
    expect(stageSettledApprovedFillResumeInTransaction).not.toHaveBeenCalled()
  })
})

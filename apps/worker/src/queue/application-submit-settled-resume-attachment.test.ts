import type { PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  persistSuccessfulSubmitWithResumeAttachment,
  settledFillResumeAttachment,
} from "./application-submit-settled-resume-attachment.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

const mocks = vi.hoisted(() => ({ persist: vi.fn(), eventId: vi.fn(), stage: vi.fn() }))
vi.mock("./application-submit-success-terminal-observation.js", () => ({
  persistSuccessfulSubmitTerminalObservation: mocks.persist,
  readExactSuccessfulSubmitTerminalObservationId: mocks.eventId,
}))
vi.mock("./settled-approved-fill-resume-outbox.js", () => ({
  stageSettledApprovedFillResumeInTransaction: mocks.stage,
}))

const identity = {
  userId: "owner", sessionId: "session", fillTurnId: "fill", applicationTaskId: "application",
  jobId: "job", receiptId: "approval", constraintHash: "a".repeat(64),
}
const intent: SubmitOutboxIntent = { ...identity, workerTaskId: "worker", submitPayload: {
  ...identity, operation: "submit", applyUrl: "https://synthetic.invalid/apply", personaId: "server-side", resumePath: "",
} }
const client = {} as PoolClient
const observation = { terminalState: "completed", attemptsMade: 1, attempts: 3 } as const

beforeEach(() => {
  mocks.persist.mockReset().mockResolvedValue(true)
  mocks.eventId.mockReset().mockResolvedValue("terminal-observed")
  mocks.stage.mockReset().mockResolvedValue("staged")
})

describe("private settled Fill submit attachment", () => {
  it.each([undefined, Symbol("settledFillResumeAttachment") as never])("leaves ordinary observation alone for an unrecognized attachment", async attachment => {
    await expect(persistSuccessfulSubmitWithResumeAttachment(client, intent, observation, attachment)).resolves.toBe(true)
    expect(mocks.persist).toHaveBeenCalledWith(client, intent, observation)
    expect(mocks.eventId).not.toHaveBeenCalled()
    expect(mocks.stage).not.toHaveBeenCalled()
  })

  it.each(["staged", "duplicate", "unavailable"])("keeps a confirmed observation after a %s stage result", async result => {
    mocks.stage.mockResolvedValue(result)
    const callbackIntent = { ...intent.submitPayload, ...intent }

    await expect(persistSuccessfulSubmitWithResumeAttachment(client, callbackIntent, observation, settledFillResumeAttachment)).resolves.toBe(true)
    expect(mocks.eventId).toHaveBeenCalledWith(client, callbackIntent, observation)
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith(client, intent, "terminal-observed")
  })

  it("only requests an ID after the successful observation writer accepts the attempt", async () => {
    mocks.persist.mockResolvedValue(false)
    await expect(persistSuccessfulSubmitWithResumeAttachment(client, intent, observation, settledFillResumeAttachment)).resolves.toBe(false)
    expect(mocks.eventId).not.toHaveBeenCalled()
    expect(mocks.stage).not.toHaveBeenCalled()
  })

  it("leaves unconfirmed observation writes retryable when exact ID readback is missing", async () => {
    mocks.eventId.mockResolvedValue(null)
    await expect(persistSuccessfulSubmitWithResumeAttachment(client, intent, observation, settledFillResumeAttachment))
      .rejects.toThrow("settled_fill_resume_observation_unconfirmed")
    expect(mocks.stage).not.toHaveBeenCalled()
  })

  it("propagates staging errors to the owner of the observation transaction", async () => {
    const failure = new Error("stage write failed")
    mocks.stage.mockRejectedValue(failure)
    await expect(persistSuccessfulSubmitWithResumeAttachment(client, intent, observation, settledFillResumeAttachment)).rejects.toBe(failure)
  })
})

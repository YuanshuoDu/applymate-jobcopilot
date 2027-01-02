import { describe, expect, it, vi } from "vitest"
import { redactSensitiveText } from "@jobcopilot/shared"
import { hasExactConsumedAgendaSteer } from "./canonical-turn-agenda-steer.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const previous = { id: "step-old", ordinal: 1, cursor: 4n, inputIds: [] }
const inputId = "11111111-1111-4111-8111-111111111111"
const latest = { id: "step-new", ordinal: 2, cursor: 5n, inputIds: [inputId] }

function receipt(patch: Record<string, unknown> = {}) {
  const clientMessageId = "message-1"
  return {
    id: inputId, userId: scope.userId, sessionId: scope.sessionId, targetTurnId: scope.turnId,
    delivery: "steer", status: "consumed", consumedByStepId: latest.id, liveConsumption: true,
    acceptedUserMessage: true, acceptedSequence: "5",
    acceptedPayload: {
      clientMessageId: redactSensitiveText(clientMessageId), delivery: "steer", disposition: "continue",
      inputId, source: "user",
    }, clientMessageId, ...patch,
  }
}

async function check(row: Record<string, unknown> | null, extra: Record<string, unknown>[] = []) {
  const client = { query: vi.fn(async () => ({ rows: row ? [row, ...extra] : [], rowCount: row ? 1 + extra.length : 0 })) }
  const accepted = await hasExactConsumedAgendaSteer({
    client: client as unknown as Parameters<typeof hasExactConsumedAgendaSteer>[0]["client"], scope, previous, latest,
  })
  return { accepted, client }
}

describe("canonical consumed agenda steer proof", () => {
  it("accepts one exact consumed input and binds the SQL read to its owner and Step", async () => {
    const { accepted, client } = await check(receipt())
    expect(accepted).toBe(true)
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('input."userId" = $3'), [
      scope.sessionId, scope.turnId, scope.userId, latest.id, latest.inputIds, 2,
    ])
  })

  it.each([
    { userId: "foreign-user" },
    { targetTurnId: "foreign-turn" },
    { consumedByStepId: "foreign-step" },
    { delivery: "follow_up" },
    { acceptedUserMessage: false },
    { liveConsumption: false },
    { acceptedSequence: "4" },
  ])("rejects a consumed input with mismatched owner, lineage, or sequence", async patch => {
    await expect(check(receipt(patch))).resolves.toMatchObject({ accepted: false })
  })

  it("rejects absent or duplicate consumed-input evidence", async () => {
    await expect(check(null)).resolves.toMatchObject({ accepted: false })
    await expect(check(receipt(), [receipt()])).resolves.toMatchObject({ accepted: false })
  })
})

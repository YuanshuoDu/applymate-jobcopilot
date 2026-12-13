import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import * as supersession from "./turn-committed-agenda-supersession.js"
import type { AgendaPredecessor } from "./turn-committed-agenda-supersession.js"
import { readCommittedAgendaRetirementAfterLostAck } from "./turn-committed-agenda-retirement-readback.js"
import type { PreAgendaStepResume } from "./turn-committed-agenda-resume.js"

const owner: ExecutionOwnerFence = { kind: "turn", userId: "user", sessionId: "session", turnId: "turn", taskId: "root",
  rootTaskId: "root", ownerId: "owner", leaseVersion: 4, leaseExpiresAt: new Date("2026-12-01T00:01:00Z") }
const step = { id: "step", ordinal: 2, cursor: 9n, inputIds: ["prior-input"] }
const agenda = { eventId: "agenda", startEventId: "start", sequence: 10n, receiptJson: "{\"receipt\":true}" }
const steer = { id: "steer", eventId: "accepted", itemId: "message", sequence: 11n }
const candidate = { step, agenda, steer }
const proof: PreAgendaStepResume = { stepId: step.id, ordinal: step.ordinal, attempt: 1, inputThroughSequence: step.cursor,
  consumedInputIds: step.inputIds, priorConsumedInputIds: [], startEventId: agenda.startEventId, committedAgenda: agenda }
const retirement = { stepId: step.id, eventId: "closed", agendaEventId: agenda.eventId }
const retiredRow = { id: step.id, taskId: owner.rootTaskId, ordinal: step.ordinal, attempt: 1, status: "interrupted",
  errorCode: "agenda_superseded_by_steer", inputThroughSequence: "9", consumedInputIds: step.inputIds, finishReason: null,
  completedAt: new Date("2026-12-01T00:00:01Z"), inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0,
  providerResponseId: null, providerConversationId: null }

function closure(overrides: Partial<AgendaPredecessor> = {}): AgendaPredecessor {
  return { agendaId: agenda.eventId, closeId: retirement.eventId, agendaSequence: agenda.sequence, closedSequence: 12n,
    receipt: agenda.receiptJson, steer, ...overrides }
}

type ReadbackOptions = { requestOwner?: ExecutionOwnerFence; session?: boolean; turn?: boolean; root?: boolean;
  step?: Record<string, unknown>; leases?: boolean; closure?: ReturnType<typeof closure>; modelStart?: boolean;
  activeWork?: boolean; beginFails?: boolean; rollbackFails?: boolean }

function readbackClient(options: ReadbackOptions = {}) {
  const calls: string[] = []
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    calls.push(sql)
    if (sql === "BEGIN") {
      if (options.beginFails) throw new Error("begin acknowledgement lost")
      return { rows: [], command: "BEGIN" }
    }
    if (sql === "ROLLBACK") {
      if (options.rollbackFails) throw new Error("rollback failed")
      return { rows: [], command: "ROLLBACK" }
    }
    if (sql.includes("set_config")) return { rows: [] }
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return { rows: options.session === false ? [] : [{ id: owner.sessionId }] }
    if (sql.includes('FROM "agent_sessions"') && sql.includes("status")) return { rows: [{ id: owner.sessionId }] }
    if (sql.includes("wall_clock")) return { rows: [{ turnLeaseValid: options.leases !== false, rootLeaseValid: options.leases !== false }] }
    if (sql.includes('FROM "agent_turns" AS turn')) return { rows: options.turn === false ? [] : [{ id: owner.turnId }] }
    if (sql.includes('FROM "sub_agent_tasks" AS root')) return { rows: options.root === false ? [] : [{ id: owner.rootTaskId }] }
    if (sql.includes('FROM "agent_steps"') && sql.includes("FOR UPDATE")) return { rows: [options.step ?? retiredRow] }
    if (sql.includes("FROM \"agent_approvals\"")) return { rows: [{ pendingApproval: options.activeWork === true, pendingWait: false }] }
    if (sql.includes('event."type" = \'model.started\'')) return { rows: options.modelStart ? [{ id: "unexpected" }] : [] }
    return { rows: [] }
  })
  const client = { query, release: vi.fn() }
  return { calls, client, pool: { connect: vi.fn(async () => client) } as unknown as Pick<pg.Pool, "connect"> }
}

describe("committed agenda retirement readback", () => {
  it("revalidates the live owner and exact durable retirement on a fresh locked connection", async () => {
    const fixture = readbackClient()
    const stored = vi.spyOn(supersession, "readStoredAgendaPredecessor").mockResolvedValue({ step, closure: closure() })
    try {
      await expect(readCommittedAgendaRetirementAfterLostAck(fixture.pool, owner, proof, candidate, retirement)).resolves.toEqual(retirement)
      const position = (needle: string) => fixture.calls.findIndex(sql => sql.includes(needle))
      expect(position('FROM "agent_sessions"') < position('FROM "agent_turns" AS turn')).toBe(true)
      expect(position('FROM "agent_turns" AS turn') < position('FROM "sub_agent_tasks" AS root')).toBe(true)
      expect(position('FROM "sub_agent_tasks" AS root') < position('FROM "agent_steps"')).toBe(true)
      expect(fixture.calls.some(sql => sql.includes("clock_timestamp()"))).toBe(true)
      expect(fixture.calls.at(-1)).toBe("ROLLBACK")
      expect(fixture.client.release).toHaveBeenCalledOnce()
      expect(fixture.client.release).toHaveBeenCalledWith(undefined)
      expect(stored).toHaveBeenCalledWith(expect.objectContaining({ query: fixture.client.query }),
        { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }, step.id)
    } finally { stored.mockRestore() }
  })

  it("compares agenda revisions without losing bigint precision or optional revision identity", async () => {
    const wide = BigInt(Number.MAX_SAFE_INTEGER)
    const wideProof = { ...proof, committedAgenda: { ...agenda, sequence: wide } }
    const roundedCandidate = { ...candidate, agenda: { ...agenda, sequence: wide + 1n } }
    const revisionProof = { ...proof, committedAgenda: { ...agenda, previousGoalRevision: "prior-a" } }
    const changedRevision = { ...candidate, agenda: { ...agenda, previousGoalRevision: "prior-b" } }
    const fixture = readbackClient()
    await expect(readCommittedAgendaRetirementAfterLostAck(fixture.pool, owner, wideProof, roundedCandidate, retirement))
      .resolves.toBeUndefined()
    await expect(readCommittedAgendaRetirementAfterLostAck(fixture.pool, owner, revisionProof, changedRevision, retirement))
      .resolves.toBeUndefined()
    expect(fixture.pool.connect).not.toHaveBeenCalled()
  })

  const rejectedCases: readonly [string, ReadbackOptions][] = [
    ["foreign owner", { requestOwner: { ...owner, userId: "foreign" }, session: false }],
    ["closed Session", { session: false }], ["changed Turn lease", { turn: false }], ["stopped Root", { root: false }],
    ["changed Step", { step: { ...retiredRow, inputTokens: 1 } }], ["expired lease", { leases: false }],
    ["different close receipt", { closure: closure({ closeId: "other-close" }) }],
    ["started model", { modelStart: true }], ["active approval or Wait", { activeWork: true }],
  ]
  it.each(rejectedCases)("fails closed for %s", async (_name, options) => {
    const fixture = readbackClient(options)
    const stored = vi.spyOn(supersession, "readStoredAgendaPredecessor").mockResolvedValue({
      step, closure: options.closure ?? closure(),
    })
    try {
      await expect(readCommittedAgendaRetirementAfterLostAck(fixture.pool, options.requestOwner ?? owner, proof, candidate, retirement))
        .resolves.toBeUndefined()
      expect(fixture.pool.connect).toHaveBeenCalledOnce()
      expect(fixture.client.release).toHaveBeenCalledOnce()
      if (_name === "foreign owner") {
        const sessionLock = fixture.client.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
        expect(sessionLock?.[1]).toEqual([owner.sessionId, "foreign"])
      }
    } finally { stored.mockRestore() }
  })

  it("discards the readback connection when its fence transaction cannot roll back", async () => {
    const fixture = readbackClient({ rollbackFails: true })
    const stored = vi.spyOn(supersession, "readStoredAgendaPredecessor").mockResolvedValue({ step, closure: closure() })
    try {
      await expect(readCommittedAgendaRetirementAfterLostAck(fixture.pool, owner, proof, candidate, retirement)).resolves.toBeUndefined()
      expect(fixture.client.release).toHaveBeenCalledWith(expect.any(Error))
    } finally { stored.mockRestore() }
  })

  it("discards a connection when BEGIN acknowledgement is lost and cleanup cannot prove transaction state", async () => {
    const fixture = readbackClient({ beginFails: true, rollbackFails: true })
    await expect(readCommittedAgendaRetirementAfterLostAck(fixture.pool, owner, proof, candidate, retirement)).resolves.toBeUndefined()
    expect(fixture.calls).toContain("ROLLBACK")
    expect(fixture.client.release).toHaveBeenCalledWith(expect.any(Error))
  })
})

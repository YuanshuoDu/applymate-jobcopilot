import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { admitRetiredAgendaSuccessor, inspectRetiredStartedSuccessor, prepareRetiredAgendaResume } from "./turn-retired-agenda-resume.js"

const mocks = vi.hoisted(() => ({ predecessor: vi.fn(), noModel: vi.fn(), noWork: vi.fn(), wait: vi.fn(), lock: vi.fn(),
  started: vi.fn(), consumed: vi.fn(), steer: vi.fn() }))
vi.mock("./turn-committed-agenda-supersession.js", () => ({ readStoredAgendaPredecessor: mocks.predecessor, noCommittedAgendaModelStart: mocks.noModel }))
vi.mock("./turn-committed-agenda-resume.js", () => ({ committedAgendaHasNoActiveWork: mocks.noWork }))
vi.mock("../subagents/task-graph-pg-state.js", () => ({ lockTaskGraphScope: mocks.lock }))
vi.mock("./turn-pre-agenda-resume.js", async original => ({
  ...await original<typeof import("./turn-pre-agenda-resume.js")>(), hasUnconsumedPreAgendaWait: mocks.wait,
  readPreAgendaSuccessor: mocks.started, hasExactConsumedStepInputs: mocks.consumed, readBoundAgendaSteer: mocks.steer,
}))

const scope = { userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", ownerId: "worker", leaseVersion: 2 }
const owner = { kind: "turn" as const, ...scope, taskId: scope.rootTaskId, leaseExpiresAt: new Date(500000) }
const step = { id: "old-step", ordinal: 1, cursor: 9n, inputIds: ["input"] }
const closure = { agendaId: "agenda", closeId: "close", agendaSequence: 10n, closedSequence: 12n, receipt: "{}",
  steer: { id: "steer", eventId: "steer-event", itemId: "message", sequence: 11n } }
const next = { stepId: "new-step", ordinal: 2, inputThroughSequence: 9n, consumedInputIds: [] }

function fixture() {
  mocks.predecessor.mockReset().mockResolvedValue({ step, closure })
  mocks.noModel.mockReset().mockResolvedValue(true); mocks.noWork.mockReset().mockResolvedValue(true)
  mocks.wait.mockReset().mockResolvedValue(false); mocks.lock.mockReset().mockResolvedValue({})
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [{ ordinal: 1, inputThroughSequence: "9" }] }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("retired agenda continuation", () => {
  it("activates only after commit and consumes the exact new lease proof once", async () => {
    const { client, query } = fixture()
    const staged = await prepareRetiredAgendaResume(client, scope, step.id, 2)
    expect(staged).not.toBeNull()
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).toBe(false)
    staged!.afterCommit()
    expect(await admitRetiredAgendaSuccessor(client, { ...staged!.proof }, owner, next)).toBe(false)
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).toBe(true)
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).toBe(false)
    expect(query.mock.calls[0]?.[0]).toContain('turn."leaseExpiresAt" > clock_timestamp()')
    expect(mocks.lock).toHaveBeenCalledOnce()
  })

  it.each(["owner", "lease", "ordinal", "input", "model", "receipt", "step", "wait"] as const)("rejects changed %s", async changed => {
    const { client } = fixture()
    const staged = await prepareRetiredAgendaResume(client, scope, step.id, 2)
    staged!.afterCommit()
    if (changed === "model") mocks.noModel.mockResolvedValue(false)
    if (changed === "receipt") mocks.predecessor.mockResolvedValue({ step, closure: { ...closure, closeId: "other" } })
    if (changed === "step") mocks.predecessor.mockResolvedValue({ step: { ...step, ordinal: 0 }, closure })
    if (changed === "wait") mocks.wait.mockResolvedValue(true)
    const actualOwner = changed === "owner" ? { ...owner, userId: "foreign" } : changed === "lease" ? { ...owner, leaseVersion: 3 } : owner
    const actualNext = changed === "ordinal" ? { ...next, ordinal: 3 } : changed === "input" ? { ...next, consumedInputIds: ["other"] } : next
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, actualOwner, actualNext)).toBe(false)
  })

  it.each(["missing receipt", "started model", "pending work", "pending wait"] as const)("does not stage %s", async missing => {
    const { client } = fixture()
    if (missing === "missing receipt") mocks.predecessor.mockResolvedValue(null)
    if (missing === "started model") mocks.noModel.mockResolvedValue(false)
    if (missing === "pending work") mocks.noWork.mockResolvedValue(false)
    if (missing === "pending wait") mocks.wait.mockResolvedValue(true)
    expect(await prepareRetiredAgendaResume(client, scope, step.id, 2)).toBeNull()
  })

  it.each(["exact", "pending", "new steer", "model", "side effect"] as const)("inspects the started successor with %s evidence", async mode => {
    fixture()
    const previous = { ...step, taskId: "root", attempt: 1, status: "interrupted", errorCode: "agenda_superseded_by_steer",
      inputThroughSequence: "9", consumedInputIds: step.inputIds }
    const successor = { id: "new-step", taskId: "root", ordinal: 2, attempt: 1, status: "streaming", errorCode: null,
      inputThroughSequence: "11", consumedInputIds: mode === "pending" ? [] : ["steer"] }
    mocks.started.mockReset().mockResolvedValue({ eventId: "new-start" })
    mocks.consumed.mockReset().mockResolvedValue(true); mocks.steer.mockReset().mockResolvedValue(mode === "new steer" ? "conflict" : "none")
    if (mode === "model") mocks.noModel.mockResolvedValue(false)
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes('FROM "agent_steps"') ? [previous, successor]
      : sql.includes('FROM "agent_turns"') ? [{ clientMessageId: "objective-start" }]
        : mode === "side effect" ? [{ id: "effect" }] : [] }))
    const result = await inspectRetiredStartedSuccessor({ query } as unknown as Pick<pg.PoolClient, "query">, owner, previous.id, successor.id)
    if (mode === "exact") expect(result).toMatchObject({ startEventId: "new-start", closeEventId: "close" })
    else expect(result).toBeNull()
  })
})

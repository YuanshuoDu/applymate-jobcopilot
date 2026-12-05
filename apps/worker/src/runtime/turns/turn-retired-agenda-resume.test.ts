import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { admitRetiredAgendaModelStart, admitRetiredAgendaSuccessor, inspectRetiredStartedSuccessor, prepareRetiredAgendaResume, prepareRetiredStartedSuccessorResume, settleRetiredAgendaProof } from "./turn-retired-agenda-resume.js"

const mocks = vi.hoisted(() => ({ predecessor: vi.fn(), noModel: vi.fn(), noWork: vi.fn(), wait: vi.fn(), lock: vi.fn(),
  started: vi.fn(), consumed: vi.fn(), steer: vi.fn(), agenda: vi.fn() }))
vi.mock("./turn-committed-agenda-supersession.js", () => ({ readStoredAgendaPredecessor: mocks.predecessor, noCommittedAgendaModelStart: mocks.noModel }))
vi.mock("./turn-committed-agenda-resume.js", () => ({ committedAgendaHasNoActiveWork: mocks.noWork, readStoredInputBoundStepAgenda: mocks.agenda }))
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
const next = { stepId: "new-step", ordinal: 2, inputThroughSequence: 9n, consumedInputIds: [], modelProfileSnapshot: { provider: "fixture", model: "model" } }

function fixture() {
  mocks.predecessor.mockReset().mockResolvedValue({ step, closure })
  mocks.noModel.mockReset().mockResolvedValue(true); mocks.noWork.mockReset().mockResolvedValue(true)
  mocks.wait.mockReset().mockResolvedValue(false); mocks.lock.mockReset().mockResolvedValue({})
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => ({ rows: sql.includes('FROM "agent_events"') ? [] : [{ ordinal: 1, inputThroughSequence: "9" }] }))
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
    const admission = await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)
    expect(admission).not.toBe(false)
    if (admission) admission.afterCommit("new-start")
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).toBe(false)
    expect(query.mock.calls[0]?.[0]).toContain('turn."leaseExpiresAt" > clock_timestamp()')
    expect(mocks.lock).toHaveBeenCalledOnce()
  })

  it("keeps admission exclusive, restores it after confirmed rollback, and revokes an uncertain attempt", async () => {
    const { client } = fixture()
    const staged = await prepareRetiredAgendaResume(client, scope, step.id, 2)
    expect(staged).not.toBeNull()
    staged!.afterCommit()
    const first = await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)
    expect(first).not.toBe(false)
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).toBe(false)
    if (!first) throw new Error("missing admission")
    first.afterRollback()
    const retry = await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)
    expect(retry).not.toBe(false)
    if (!retry) throw new Error("missing retry")
    retry.uncertain()
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).toBe(false)
  })

  it("keeps a failed admission reserved until its transaction reports rollback", async () => {
    const { client } = fixture()
    const staged = await prepareRetiredAgendaResume(client, scope, step.id, 2)
    staged!.afterCommit()
    mocks.lock.mockRejectedValueOnce(new Error("lock failed"))
    await expect(admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).rejects.toThrow("lock failed")
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).toBe(false)
    settleRetiredAgendaProof(staged!.proof, false)
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, next)).not.toBe(false)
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

  it.each(["exact", "pending", "new steer", "model", "side effect", "missing outbox"] as const)("inspects the started successor with %s evidence", async mode => {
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
        : sql.includes('JOIN "agent_outbox"') ? mode === "missing outbox" ? [] : [{ id: "new-start" }]
        : mode === "side effect" ? [{ id: "effect" }] : [] }))
    const result = await inspectRetiredStartedSuccessor({ query } as unknown as Pick<pg.PoolClient, "query">, owner, previous.id, successor.id)
    if (mode === "exact") expect(result).toMatchObject({ startEventId: "new-start", closeEventId: "close" })
    else expect(result).toBeNull()
  })

  it.each(["exact", "missing-step", "missing-start", "missing-outbox", "drift"] as const)("stages an existing successor only for %s evidence", async mode => {
    fixture()
    const previous = { ...step, taskId: "root", attempt: 1, status: "interrupted", errorCode: "agenda_superseded_by_steer",
      inputThroughSequence: "9", consumedInputIds: step.inputIds }
    const successor = { id: "new-step", taskId: "root", ordinal: 2, attempt: 1, status: "streaming", errorCode: null,
      inputThroughSequence: "11", consumedInputIds: ["steer"] }
    mocks.started.mockReset().mockResolvedValue(mode === "missing-start" ? null : { eventId: "new-start", sequence: 13n, profileKey: '{"model":"model","provider":"fixture"}' })
    mocks.consumed.mockReset().mockResolvedValue(true); mocks.steer.mockReset().mockResolvedValue(mode === "drift" ? "conflict" : "none")
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes('FROM "agent_steps"') ? mode === "missing-step" ? [previous] : [previous, successor]
      : sql.includes('FROM "agent_turns"') ? [{ clientMessageId: "objective-start" }]
        : sql.includes('JOIN "agent_outbox"') ? mode === "missing-outbox" ? [] : [{ id: "new-start" }] : [] }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const staged = await prepareRetiredStartedSuccessorResume(client, owner, previous.id, successor.id, 3)
    if (mode !== "exact") { expect(staged).toBeNull(); return }
    expect(staged).not.toBeNull()
    const input = { ...next, inputThroughSequence: 11n, consumedInputIds: ["steer"] }
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, input)).toBe(false)
    staged!.afterCommit()
    const admitted = await admitRetiredAgendaSuccessor(client, staged!.proof, owner, input)
    expect(admitted).not.toBe(false)
    if (admitted) admitted.afterCommit("new-start")
    staged!.afterCommit()
    expect(await admitRetiredAgendaSuccessor(client, staged!.proof, owner, input)).toBe(false)
  })

  it.each(["exact", "missing-agenda", "wrong-cause", "missing-agenda-outbox", "changed-agenda", "foreign-owner"] as const)("binds the persisted successor agenda for %s", async mode => {
    fixture()
    const previous = { ...step, taskId: "root", attempt: 1, status: "interrupted", errorCode: "agenda_superseded_by_steer", inputThroughSequence: "9", consumedInputIds: step.inputIds }
    const successor = { id: "new-step", taskId: "root", ordinal: 2, attempt: 1, status: "streaming", errorCode: null, inputThroughSequence: "11", consumedInputIds: ["steer"] }
    const agenda = { eventId: "new-agenda", startEventId: mode === "wrong-cause" ? "foreign" : "new-start", sequence: 14n, receiptJson: "{}" }
    mocks.started.mockReset().mockResolvedValue({ eventId: "new-start", sequence: 13n, profileKey: '{"model":"model","provider":"fixture"}' })
    mocks.agenda.mockReset().mockResolvedValue(mode === "missing-agenda" ? null : agenda)
    mocks.consumed.mockReset().mockResolvedValue(true); mocks.steer.mockReset().mockResolvedValue("none")
    const query = vi.fn(async (sql: string, values?: readonly unknown[]) => ({ rows: sql.includes('FROM "agent_steps"') ? [previous, successor]
      : sql.includes('FROM "agent_turns"') ? [{ clientMessageId: "objective-start" }]
        : sql.includes('JOIN "agent_outbox"') ? mode === "missing-agenda-outbox" && values?.[0] === "new-agenda" ? [] : [{ id: values?.[0] }] : [] }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const staged = await prepareRetiredStartedSuccessorResume(client, owner, previous.id, successor.id, 3, "new-agenda")
    if (["missing-agenda", "wrong-cause", "missing-agenda-outbox"].includes(mode)) { expect(staged).toBeNull(); return }
    expect(staged?.proof.successor?.committedAgenda).toEqual(agenda)
    staged!.afterCommit()
    if (mode === "changed-agenda") mocks.agenda.mockResolvedValue({ ...agenda, receiptJson: "{\"changed\":true}" })
    const input = { ...next, inputThroughSequence: 11n, consumedInputIds: ["steer"] }
    const admission = await admitRetiredAgendaSuccessor(client, staged!.proof, owner, input)
    if (mode === "changed-agenda") { expect(admission).toBe(false); return }
    expect(admission).not.toBe(false)
    if (!admission) throw new Error("missing admission")
    admission.afterCommit("new-start")
    if (mode === "foreign-owner") {
      query.mockClear(); mocks.lock.mockClear()
      await expect(admitRetiredAgendaModelStart(client, staged!.proof, { owner: { ...owner, userId: "foreign" }, id: "model-start", itemId: null, type: "model.started",
        correlationId: "new-step", causationId: "new-agenda", idempotencyKey: "turn:turn:event:model-started:new-step",
        payload: { provider: "fixture", model: "model", taskId: "root" } })).rejects.toThrow("retired_agenda_model_start_invalid")
      expect(query).not.toHaveBeenCalled(); expect(mocks.lock).not.toHaveBeenCalled()
      return
    }
    const result = await admitRetiredAgendaModelStart(client, staged!.proof, { owner, id: "model-start", itemId: null, type: "model.started",
      correlationId: "new-step", causationId: "new-agenda", idempotencyKey: "turn:turn:event:model-started:new-step",
      payload: { provider: "fixture", model: "model", taskId: "root" } })
    result.afterCommit()
    await expect(admitRetiredAgendaModelStart(client, staged!.proof, { owner, id: "other", itemId: null, type: "model.started",
      correlationId: "new-step", causationId: "new-agenda", idempotencyKey: "turn:turn:event:model-started:new-step",
      payload: { provider: "fixture", model: "model", taskId: "root" } })).rejects.toThrow("retired_agenda_model_start_unavailable")
  })
})

import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { updateRootObjectiveHistoryProjection } from "../context/objective-history-projection.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "../context/root-task-history-origin.js"
import { lockLinkedRootTerminalGraph } from "../context/root-task-history-chronology-locator.js"
import {
  appendRootTaskHistoryChronologyWitness,
  readRootTaskHistoryChronologyWitness,
  type RootTaskHistoryChronologyLock,
} from "../context/root-task-history-chronology-witness.js"
import { insertRootTaskHistoryEligibleCandidate } from "../context/root-task-history-eligible-window-insert.js"
import { prepareRootTaskHistoryEligibleTerminalMaintenance } from "../context/root-task-history-eligible-terminal-maintenance.js"
import {
  prepareExplicitObjectiveTerminalBuildRefresh, stageExplicitObjectiveTerminalBuildRefresh,
} from "./explicit-objective-terminal-build-refresh.js"
import { prepareSuccessfulRootTerminalMaintenance, persistSuccessfulRootTerminalHistory, type TerminalLocatorOptIn } from "./turn-engine-terminal-history.js"

vi.mock("../context/objective-history-projection.js", () => ({ updateRootObjectiveHistoryProjection: vi.fn() }))
vi.mock("../context/root-task-history-chronology-locator.js", () => ({ lockLinkedRootTerminalGraph: vi.fn() }))
vi.mock("../context/root-task-history-eligible-window-insert.js", () => ({ insertRootTaskHistoryEligibleCandidate: vi.fn() }))
vi.mock("../context/root-task-history-eligible-terminal-maintenance.js", () => ({ prepareRootTaskHistoryEligibleTerminalMaintenance: vi.fn() }))
vi.mock("./explicit-objective-terminal-build-refresh.js", () => ({
  prepareExplicitObjectiveTerminalBuildRefresh: vi.fn(), stageExplicitObjectiveTerminalBuildRefresh: vi.fn(),
}))
vi.mock("../context/root-task-history-chronology-witness.js", () => ({
  appendRootTaskHistoryChronologyWitness: vi.fn(),
  readRootTaskHistoryChronologyWitness: vi.fn(),
}))

const client = { query: vi.fn() } as unknown as pg.PoolClient
const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const lock = { userId: scope.userId, xid8: "42" } as RootTaskHistoryChronologyLock
const completed = { id: "terminal-1", type: "turn.completed" }
const chronologyInput = { ...scope, boundary: "root_terminal", boundaryEventId: completed.id }
const optIn = { persistTerminalLocator: true } as const
const dualWriteOptIn = { persistTerminalLocator: true, persistEligibleCandidate: true } as const
const terminalMaintenanceOptIn = { persistTerminalLocator: true, maintainEligibleDirectory: true } as const
const explicitOptIn = { ...terminalMaintenanceOptIn, maintainExplicitObjectiveDirectory: true } as const
const explicitBuildOptIn = { ...explicitOptIn, refreshExplicitObjectiveBuild: true } as const
const project = vi.mocked(updateRootObjectiveHistoryProjection)
const lockGraph = vi.mocked(lockLinkedRootTerminalGraph)
const readWitness = vi.mocked(readRootTaskHistoryChronologyWitness)
const appendWitness = vi.mocked(appendRootTaskHistoryChronologyWitness)
const insertCandidate = vi.mocked(insertRootTaskHistoryEligibleCandidate)
const prepareMaintenance = vi.mocked(prepareRootTaskHistoryEligibleTerminalMaintenance)
const prepareBuildRefresh = vi.mocked(prepareExplicitObjectiveTerminalBuildRefresh)
const stageBuildRefresh = vi.mocked(stageExplicitObjectiveTerminalBuildRefresh)
const maintainTerminal = vi.fn(async () => ({ status: "ineligible" as const }))
const preparedTerminal = { status: "prepared" as const, maintain: maintainTerminal }

beforeEach(() => {
  vi.resetAllMocks()
  project.mockResolvedValue(true)
  insertCandidate.mockResolvedValue({ status: "inserted" })
  prepareMaintenance.mockResolvedValue(preparedTerminal)
  maintainTerminal.mockResolvedValue({ status: "ineligible" })
  prepareBuildRefresh.mockResolvedValue({} as never)
  stageBuildRefresh.mockResolvedValue(true)
})

describe("successful Root terminal history", () => {
  it.each([undefined, { id: "terminal-1", type: "turn.failed" }])("requires a completion event before projecting %j", async event => {
    await expect(persistSuccessfulRootTerminalHistory(client, scope, event, lock, false, optIn)).resolves.toBe(false)
    expect(project).not.toHaveBeenCalled()
    expect(lockGraph).not.toHaveBeenCalled()
    expect(readWitness).not.toHaveBeenCalled()
    expect(appendWitness).not.toHaveBeenCalled()
  })

  it("stops when the existing terminal projection rejects the completion", async () => {
    project.mockResolvedValue(false)
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, optIn)).resolves.toBe(false)
    expect(project).toHaveBeenCalledWith(client, scope, { terminalEventId: completed.id })
    expect(lockGraph).not.toHaveBeenCalled()
    expect(readWitness).not.toHaveBeenCalled()
    expect(appendWitness).not.toHaveBeenCalled()
  })

  it("preserves replay of a legacy completion without a witness", async () => {
    readWitness.mockResolvedValue(undefined)
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, true, dualWriteOptIn)).resolves.toBe(true)
    expect(readWitness).toHaveBeenCalledExactlyOnceWith(client, chronologyInput)
    expect(project.mock.invocationCallOrder[0]).toBeLessThan(readWitness.mock.invocationCallOrder[0]!)
    expect(lockGraph).not.toHaveBeenCalled()
    expect(appendWitness).not.toHaveBeenCalled()
    expect(insertCandidate).not.toHaveBeenCalled()
  })

  it("keeps candidate persistence dormant for default and locator-only callers", async () => {
    lockGraph.mockResolvedValue(true)
    await persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false)
    await persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, optIn)
    expect(insertCandidate).not.toHaveBeenCalled()
  })

  it("prepares only the private maintenance opt-in and rejects candidate dual-writing", async () => {
    await expect(prepareSuccessfulRootTerminalMaintenance(client, scope, lock)).resolves.toBeUndefined()
    await expect(prepareSuccessfulRootTerminalMaintenance(client, scope, lock, optIn)).resolves.toBeUndefined()
    await expect(prepareSuccessfulRootTerminalMaintenance(client, scope, lock, dualWriteOptIn)).resolves.toBeUndefined()
    expect(prepareMaintenance).not.toHaveBeenCalled()

    await expect(prepareSuccessfulRootTerminalMaintenance(client, scope, lock, terminalMaintenanceOptIn)).resolves.toBe(preparedTerminal)
    expect(prepareMaintenance).toHaveBeenCalledExactlyOnceWith(client, scope, lock)
    const invalid = { ...terminalMaintenanceOptIn, persistEligibleCandidate: true } as unknown as TerminalLocatorOptIn
    await expect(prepareSuccessfulRootTerminalMaintenance(client, scope, lock, invalid)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(prepareMaintenance).toHaveBeenCalledOnce()
  })

  it("refreshes only after a fresh successful terminal maintenance invalidates v3 coverage", async () => {
    const refresh = Object.freeze({}) as never
    const maintainV2 = vi.fn(async () => ({ status: "maintained" as const, projection: "exact" as const }))
    const invalidV3 = { status: "invalidated", reason: "coverage_unavailable", generation: "12" } as const
    const maintainV3 = vi.fn(async () => invalidV3)
    prepareBuildRefresh.mockResolvedValueOnce(refresh)
    prepareMaintenance.mockResolvedValueOnce({ status: "prepared", maintain: maintainV2 })
      .mockResolvedValueOnce({ status: "prepared", maintain: maintainV3 })
    const prepared = await prepareSuccessfulRootTerminalMaintenance(client, scope, lock, explicitBuildOptIn, true)
    lockGraph.mockResolvedValue(true)
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, explicitBuildOptIn, prepared)).resolves.toBe(true)

    expect(prepareBuildRefresh).toHaveBeenCalledExactlyOnceWith(client, scope, lock)
    expect(appendWitness.mock.invocationCallOrder[0]).toBeLessThan(maintainV2.mock.invocationCallOrder[0]!)
    expect(maintainV2.mock.invocationCallOrder[0]).toBeLessThan(maintainV3.mock.invocationCallOrder[0]!)
    expect(maintainV3.mock.invocationCallOrder[0]).toBeLessThan(stageBuildRefresh.mock.invocationCallOrder[0]!)
    expect(stageBuildRefresh).toHaveBeenCalledExactlyOnceWith(client, scope, lock, refresh, invalidV3)
  })

  it("keeps reader-only and non-success maintenance out of the refresh path", async () => {
    const prepared = await prepareSuccessfulRootTerminalMaintenance(client, scope, lock, explicitBuildOptIn)
    if (prepared?.status !== "prepared") throw new Error("Missing explicit preparation")
    await prepared.maintain()
    await prepared.maintainWithoutFreshWitness?.("unavailable")
    expect(prepareBuildRefresh).not.toHaveBeenCalled()
    expect(stageBuildRefresh).not.toHaveBeenCalled()

    await prepareSuccessfulRootTerminalMaintenance(client, scope, lock, explicitOptIn, true)
    expect(prepareBuildRefresh).not.toHaveBeenCalled()
  })

  it("preadmits v2 then v3 and joins their writes only after the same-client witness", async () => {
    const maintainExplicit = vi.fn(async () => ({ status: "ineligible" as const }))
    prepareMaintenance.mockResolvedValueOnce(preparedTerminal).mockResolvedValueOnce({ status: "prepared", maintain: maintainExplicit })
    const prepared = await prepareSuccessfulRootTerminalMaintenance(client, scope, lock, explicitOptIn)
    expect(prepareMaintenance).toHaveBeenNthCalledWith(1, client, scope, lock)
    expect(prepareMaintenance).toHaveBeenNthCalledWith(2, client, scope, lock, EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION)
    lockGraph.mockResolvedValue(true)
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, explicitOptIn, prepared)).resolves.toBe(true)
    expect(appendWitness).toHaveBeenCalledExactlyOnceWith(client, chronologyInput, lock, explicitOptIn)
    expect(appendWitness.mock.invocationCallOrder[0]).toBeLessThan(maintainTerminal.mock.invocationCallOrder[0]!)
    expect(maintainTerminal.mock.invocationCallOrder[0]).toBeLessThan(maintainExplicit.mock.invocationCallOrder[0]!)
  })

  it("carries missing or prior witness evidence only to the independently admitted v3 path", async () => {
    const maintainExplicit = vi.fn(async () => ({ status: "ineligible" as const }))
    prepareMaintenance.mockResolvedValueOnce(preparedTerminal).mockResolvedValueOnce({ status: "prepared", maintain: maintainExplicit })
    const prepared = await prepareSuccessfulRootTerminalMaintenance(client, scope, lock, explicitOptIn)
    if (prepared?.status !== "prepared" || !prepared.maintainWithoutFreshWitness) throw new Error("Missing explicit preparation")
    const prior = { terminalEventId: completed.id, eventId: "prior", xid8: "41" }
    await prepared.maintainWithoutFreshWitness("unavailable")
    await prepared.maintainWithoutFreshWitness(prior)
    expect(maintainExplicit.mock.calls).toEqual([["unavailable"], [prior]])
    expect(maintainTerminal).not.toHaveBeenCalled()
  })

  it("retains v2-only preparation when v3 has no generation", async () => {
    prepareMaintenance.mockResolvedValueOnce(preparedTerminal).mockResolvedValueOnce({ status: "dormant" })
    await expect(prepareSuccessfulRootTerminalMaintenance(client, scope, lock, explicitOptIn)).resolves.toBe(preparedTerminal)
  })

  it("runs the independently admitted v3 path when v2 is dormant", async () => {
    const maintainExplicit = vi.fn(async () => ({ status: "ineligible" as const }))
    prepareMaintenance.mockResolvedValueOnce({ status: "dormant" }).mockResolvedValueOnce({ status: "prepared", maintain: maintainExplicit })
    const prepared = await prepareSuccessfulRootTerminalMaintenance(client, scope, lock, explicitOptIn)
    if (prepared?.status !== "prepared") throw new Error("Missing explicit preparation")
    await prepared.maintain()
    expect(maintainExplicit).toHaveBeenCalledOnce()
    expect(maintainTerminal).not.toHaveBeenCalled()
  })

  it("rejects an explicit capability without ordinary directory maintenance", async () => {
    const invalid = { ...optIn, maintainExplicitObjectiveDirectory: true } as unknown as TerminalLocatorOptIn
    await expect(prepareSuccessfulRootTerminalMaintenance(client, scope, lock, invalid)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(prepareMaintenance).not.toHaveBeenCalled()
  })

  it("writes an exact candidate after the terminal witness and locator on the same client", async () => {
    lockGraph.mockResolvedValue(true)
    await persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, dualWriteOptIn)
    expect(appendWitness).toHaveBeenCalledExactlyOnceWith(client, chronologyInput, lock, dualWriteOptIn)
    expect(insertCandidate).toHaveBeenCalledExactlyOnceWith(client, scope, lock)
    expect(appendWitness.mock.invocationCallOrder[0]).toBeLessThan(insertCandidate.mock.invocationCallOrder[0]!)
  })

  it("runs terminal maintenance only after the new witness append returns", async () => {
    lockGraph.mockResolvedValue(true)
    await persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, terminalMaintenanceOptIn, preparedTerminal)
    expect(appendWitness).toHaveBeenCalledExactlyOnceWith(client, chronologyInput, lock, terminalMaintenanceOptIn)
    expect(appendWitness.mock.invocationCallOrder[0]).toBeLessThan(maintainTerminal.mock.invocationCallOrder[0]!)
    expect(maintainTerminal).toHaveBeenCalledOnce()
    expect(insertCandidate).not.toHaveBeenCalled()
  })

  it("does not run maintenance on receipt replay or when the terminal witness is absent", async () => {
    readWitness.mockResolvedValue(undefined)
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, true, terminalMaintenanceOptIn, preparedTerminal)).resolves.toBe(true)
    await expect(persistSuccessfulRootTerminalHistory(client, scope, undefined, lock, false, terminalMaintenanceOptIn, preparedTerminal)).resolves.toBe(false)
    const explicit = await prepareSuccessfulRootTerminalMaintenance(client, scope, lock, explicitBuildOptIn, true)
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, true, explicitBuildOptIn, explicit)).resolves.toBe(true)
    expect(maintainTerminal).not.toHaveBeenCalled()
    expect(appendWitness).not.toHaveBeenCalled()
    expect(stageBuildRefresh).not.toHaveBeenCalled()
  })

  it("propagates maintenance failure so the canonical transaction rolls back", async () => {
    const failure = new Error("terminal maintenance failed")
    maintainTerminal.mockRejectedValueOnce(failure)
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, terminalMaintenanceOptIn, preparedTerminal))
      .rejects.toBe(failure)
  })

  it.each([false, true])("lets the writer classify an ineligible raw source with graph=%s", async graphExists => {
    lockGraph.mockResolvedValue(graphExists)
    insertCandidate.mockResolvedValue({ status: "ineligible" })
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, dualWriteOptIn)).resolves.toBe(true)
    expect(insertCandidate).toHaveBeenCalledExactlyOnceWith(client, scope, lock)
    expect(appendWitness).toHaveBeenCalledExactlyOnceWith(client, chronologyInput, lock, graphExists ? dualWriteOptIn : undefined)
  })

  it("fails closed after the witness when raw candidate evidence is incompatible", async () => {
    lockGraph.mockResolvedValue(false)
    insertCandidate.mockResolvedValue({ status: "incompatible", reason: "locator_mismatch" })
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, dualWriteOptIn))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(appendWitness).toHaveBeenCalledOnce()
    expect(insertCandidate).toHaveBeenCalledOnce()
    expect(appendWitness.mock.invocationCallOrder[0]).toBeLessThan(insertCandidate.mock.invocationCallOrder[0]!)
  })

  it("propagates candidate storage faults so the caller rolls back", async () => {
    insertCandidate.mockRejectedValue(new Error("candidate storage failed"))
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, dualWriteOptIn))
      .rejects.toThrow("candidate storage failed")
  })

  it("retains the original fresh-append conflict when a terminal witness already exists", async () => {
    lockGraph.mockResolvedValue(true)
    readWitness.mockResolvedValue({ eventId: "original-witness", xid8: "41" })
    const conflict = new Error("duplicate chronology witness")
    appendWitness.mockRejectedValue(conflict)

    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, false, optIn)).rejects.toBe(conflict)
    expect(appendWitness).toHaveBeenCalledExactlyOnceWith(client, chronologyInput, lock, undefined)
  })
})

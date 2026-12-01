import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { updateRootObjectiveHistoryProjection } from "../context/objective-history-projection.js"
import { lockLinkedRootTerminalGraph } from "../context/root-task-history-chronology-locator.js"
import {
  appendRootTaskHistoryChronologyWitness,
  readRootTaskHistoryChronologyWitness,
  type RootTaskHistoryChronologyLock,
} from "../context/root-task-history-chronology-witness.js"
import { persistSuccessfulRootTerminalHistory } from "./turn-engine-terminal-history.js"

vi.mock("../context/objective-history-projection.js", () => ({ updateRootObjectiveHistoryProjection: vi.fn() }))
vi.mock("../context/root-task-history-chronology-locator.js", () => ({ lockLinkedRootTerminalGraph: vi.fn() }))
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
const project = vi.mocked(updateRootObjectiveHistoryProjection)
const lockGraph = vi.mocked(lockLinkedRootTerminalGraph)
const readWitness = vi.mocked(readRootTaskHistoryChronologyWitness)
const appendWitness = vi.mocked(appendRootTaskHistoryChronologyWitness)

beforeEach(() => {
  vi.resetAllMocks()
  project.mockResolvedValue(true)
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
    await expect(persistSuccessfulRootTerminalHistory(client, scope, completed, lock, true, optIn)).resolves.toBe(true)
    expect(readWitness).toHaveBeenCalledExactlyOnceWith(client, chronologyInput)
    expect(project.mock.invocationCallOrder[0]).toBeLessThan(readWitness.mock.invocationCallOrder[0]!)
    expect(lockGraph).not.toHaveBeenCalled()
    expect(appendWitness).not.toHaveBeenCalled()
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

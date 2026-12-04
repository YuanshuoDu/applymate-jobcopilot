import type { Pool, PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"

const spies = vi.hoisted(() => ({ inspect: vi.fn(), mark: vi.fn(), record: vi.fn(), hasGrant: vi.fn(), transition: vi.fn(), ledgerGranted: vi.fn() }))
vi.mock("../../db/reviewed-application-submit-request-fence.js", () => ({ inspectApplicationSubmitRequestFence: spies.inspect }))
vi.mock("../../db/application-task-state.js", () => ({ markSubmissionRequestStarted: spies.mark }))
vi.mock("../../db/application-submission-stop-state.js", () => ({
  recordApplicationSubmissionStopStage: spies.record,
  hasExactApplicationSubmissionDispatchGrantWithClient: spies.hasGrant,
}))
vi.mock("../../db/application-completed-fill-execution-ledger.js", async original => ({
  ...await original<typeof import("../../db/application-completed-fill-execution-ledger.js")>(),
  transitionCompletedFillExecutionWithClient: spies.transition,
  isCompletedFillExecutionGrantedWithClient: spies.ledgerGranted,
}))

import { createApplicationSubmissionStartGate, holdExactApplicationSubmissionGrant } from "./application-submission-start-gate.js"
import type { ApplicationSubmissionStartScope } from "../../db/application-task-state.js"

const scope: ApplicationSubmissionStartScope = {
  userId: "owner", sessionId: "session", turnId: "fill-turn", fillTurnId: "fill-turn", applicationTaskId: "application",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "worker-task", executionId: "execution",
}
const proof = {
  kind: "reviewed", sourceTurnId: "source-turn", reservationId: "reservation",
  artifactHash: "b".repeat(64), consumedAt: "2026-01-01T00:00:00.000Z",
} as const
const ledger = { scope, ledgerId: "ledger", sourceTurnId: proof.sourceTurnId, artifactHash: proof.artifactHash,
  generation: 1, dispatchKey: "dispatch", queueLeaseHash: "c".repeat(64) }

function fixture() {
  const calls: string[] = []
  let commits = 0
  let failCommitAt = 0
  let rollbacks = 0
  let failRollbackAt = 0
  let releases = 0
  let failReleaseAt = 0
  const query = vi.fn(async (sql: string) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") calls.push(sql)
    if (sql === "COMMIT" && ++commits === failCommitAt) throw new Error("commit outcome unavailable")
    if (sql === "ROLLBACK" && ++rollbacks === failRollbackAt) throw new Error("rollback failed")
    return { rows: [], rowCount: 1, command: sql }
  })
  const release = vi.fn((_error?: Error | boolean) => {
    if (++releases === failReleaseAt) throw new Error("client disposal failed")
  })
  const client = { query, release } as unknown as PoolClient
  const connect = vi.fn(async () => client)
  const pool = { connect } as unknown as Pool
  return {
    calls, client, pool, query, connect, release,
    failCommitAt: (value: number) => { failCommitAt = value },
    failRollbackAt: (value: number) => { failRollbackAt = value },
    failReleaseAt: (value: number) => { failReleaseAt = value },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  spies.inspect.mockResolvedValue({ kind: "current", proof })
  spies.mark.mockResolvedValue("started")
  spies.record.mockResolvedValue("recorded")
  spies.hasGrant.mockResolvedValue(true)
  spies.transition.mockResolvedValue(true)
  spies.ledgerGranted.mockResolvedValue(true)
})

describe("staged reviewed submission start gate", () => {
  it("moves the exact ledger in each stage and rechecks it inside the held transaction", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope, ledger)
    await expect(gate.arm()).resolves.toBe("armed")
    await expect(gate.grant()).resolves.toBe("granted")
    expect(spies.transition).toHaveBeenNthCalledWith(1, test.client, ledger, "reservation", "armed")
    expect(spies.transition).toHaveBeenNthCalledWith(2, test.client, ledger, "reservation", "granted")
    const held = await gate.holdGranted()
    expect(spies.ledgerGranted).toHaveBeenCalledExactlyOnceWith(test.client, ledger, "reservation")
    if (held.state !== "ready") throw new Error("Missing test hold")
    await expect(held.release(false)).resolves.toBe("rolled_back")
  })

  it.each(["armed", "granted"] as const)("rolls back the %s stage if the exact ledger transition fails", async stage => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope, ledger)
    if (stage === "armed") spies.transition.mockResolvedValueOnce(false)
    if (stage === "granted") spies.transition.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(gate.arm()).resolves.toBe(stage === "armed" ? "inactive" : "armed")
    await expect(gate.grant()).resolves.toBe("inactive")
    expect(test.calls.at(-1)).toBe("ROLLBACK")
    await expect(gate.holdGranted()).resolves.toEqual({ state: "inactive" })
  })

  it("refuses the held boundary when the private ledger is no longer granted", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope, ledger)
    await expect(gate.arm()).resolves.toBe("armed")
    await expect(gate.grant()).resolves.toBe("granted")
    spies.ledgerGranted.mockResolvedValue(false)
    await expect(gate.holdGranted()).resolves.toEqual({ state: "uncertain" })
    expect(test.calls.at(-1)).toBe("ROLLBACK")
  })

  it.each(["owner", "source", "artifact"] as const)("rejects a foreign ledger %s before arming", async field => {
    const test = fixture()
    const wrong = field === "owner" ? { ...ledger, scope: { ...scope, userId: "foreign" } }
      : field === "source" ? { ...ledger, sourceTurnId: "foreign" } : { ...ledger, artifactHash: "d".repeat(64) }
    const gate = createApplicationSubmissionStartGate(test.pool, scope, wrong)
    await expect(gate.arm()).resolves.toBe("inactive")
    expect(spies.transition).not.toHaveBeenCalled()
    if (field === "owner") expect(test.connect).not.toHaveBeenCalled()
    else expect(test.calls.at(-1)).toBe("ROLLBACK")
  })

  it("keeps the original private ledger scope when caller-owned inputs change", async () => {
    const test = fixture(), mutable = { ...ledger, scope: { ...scope } }
    const gate = createApplicationSubmissionStartGate(test.pool, scope, mutable)
    mutable.scope.userId = "foreign"; mutable.queueLeaseHash = "d".repeat(64)
    await expect(gate.arm()).resolves.toBe("armed")
    expect(spies.transition).toHaveBeenCalledWith(test.client, ledger, "reservation", "armed")
  })

  it.each(["arm", "grant", "held"] as const)("discards an unconfirmed BEGIN during %s", async phase => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    const original = test.query.getMockImplementation()!
    let begins = 0
    const target = phase === "arm" ? 1 : phase === "grant" ? 2 : 3
    test.query.mockImplementation(async sql => {
      if (sql === "BEGIN" && ++begins === target) return { rows: [], rowCount: 0, command: "ROLLBACK" }
      return original(sql)
    })
    if (phase === "arm") await expect(gate.arm()).resolves.toBe("uncertain")
    else {
      await expect(gate.arm()).resolves.toBe("armed")
      if (phase === "grant") await expect(gate.grant()).resolves.toBe("uncertain")
      else { await expect(gate.grant()).resolves.toBe("granted"); await expect(gate.holdGranted()).resolves.toEqual({ state: "uncertain" }) }
    }
    if (phase === "arm") await expect(gate.grant()).resolves.toBe("inactive")
    await expect(gate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(test.release.mock.calls.at(-1)?.[0]).toBe(true)
  })

  it.each(["arm", "grant", "held"] as const)("never grants capability when %s COMMIT returns ROLLBACK", async phase => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    const original = test.query.getMockImplementation()!
    let commits = 0
    const target = phase === "arm" ? 1 : phase === "grant" ? 2 : 3
    test.query.mockImplementation(async sql => {
      if (sql === "COMMIT" && ++commits === target) return { rows: [], rowCount: 0, command: "ROLLBACK" }
      return original(sql)
    })
    if (phase === "arm") {
      await expect(gate.arm()).resolves.toBe("uncertain")
      await expect(gate.grant()).resolves.toBe("inactive")
    } else {
      await expect(gate.arm()).resolves.toBe("armed")
      if (phase === "grant") await expect(gate.grant()).resolves.toBe("uncertain")
      else {
        await expect(gate.grant()).resolves.toBe("granted")
        const held = await gate.holdGranted()
        if (held.state !== "ready") throw new Error("Missing test hold")
        await expect(held.release(true)).resolves.toBe("uncertain")
        await expect(held.release(true)).resolves.toBe("uncertain")
      }
    }
    await expect(gate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(test.release.mock.calls.at(-1)?.[0]).toBe(true)
  })

  it.each(["missing", "unexpected"] as const)("does not grant when the COMMIT command is %s", async fault => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    const original = test.query.getMockImplementation()!
    test.query.mockImplementation(async sql => sql === "COMMIT"
      ? { rows: [], rowCount: 0, command: fault === "missing" ? undefined as unknown as string : "OTHER" } : original(sql))
    await expect(gate.arm()).resolves.toBe("uncertain")
    await expect(gate.grant()).resolves.toBe("inactive")
    expect(test.release).toHaveBeenCalledWith(true)
  })

  it("refuses an unconfirmed ROLLBACK and discards the connection", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    spies.inspect.mockResolvedValueOnce({ kind: "inactive" })
    const original = test.query.getMockImplementation()!
    test.query.mockImplementation(async sql => sql === "ROLLBACK" ? { rows: [], rowCount: 0, command: "OTHER" } : original(sql))
    await expect(gate.arm()).resolves.toBe("uncertain")
    await expect(gate.grant()).resolves.toBe("inactive")
    expect(test.release).toHaveBeenCalledWith(true)
  })

  it("keeps a held release uncertain when ROLLBACK returns another command", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    await gate.arm(); await gate.grant()
    const held = await gate.holdGranted()
    if (held.state !== "ready") throw new Error("Missing test hold")
    const original = test.query.getMockImplementation()!
    test.query.mockImplementation(async sql => sql === "ROLLBACK" ? { rows: [], rowCount: 0, command: "OTHER" } : original(sql))
    await expect(held.release(false)).resolves.toBe("uncertain")
    await expect(held.release(true)).resolves.toBe("uncertain")
    expect(test.release.mock.calls.at(-1)?.[0]).toBe(true)
    expect(test.query.mock.calls.filter(([sql]) => sql === "ROLLBACK")).toHaveLength(1)
  })

  it("discards a connection when BEGIN throws", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    test.query.mockImplementation(async sql => { if (sql === "BEGIN") throw new Error("connection lost"); return { rows: [], rowCount: 0, command: sql } })
    await expect(gate.arm()).resolves.toBe("uncertain")
    await expect(gate.grant()).resolves.toBe("inactive")
    expect(test.release).toHaveBeenCalledWith(true)
  })

  it("does not reuse or concurrently issue an arm capability", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    let finish!: (value: unknown) => void
    spies.inspect.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const first = gate.arm()
    await vi.waitFor(() => expect(spies.inspect).toHaveBeenCalledOnce())
    await expect(gate.arm()).resolves.toBe("inactive")
    finish({ kind: "current", proof }); await expect(first).resolves.toBe("armed")
    await expect(gate.grant()).resolves.toBe("granted")
  })

  it("commits the exact marker and armed receipt together, then binds grant to that proof", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    await expect(gate.arm()).resolves.toBe("armed")
    await expect(gate.grant()).resolves.toBe("granted")
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT"])
    expect(spies.inspect).toHaveBeenNthCalledWith(1, test.pool, test.client, scope, { kind: "normal_completed_marker" })
    expect(spies.inspect).toHaveBeenNthCalledWith(2, test.pool, test.client, scope, {
      kind: "normal_completed_grant", marker: proof,
    })
    expect(spies.mark).toHaveBeenCalledWith(test.client, scope)
    expect(spies.record).toHaveBeenNthCalledWith(1, test.pool, test.client, scope, "armed")
    expect(spies.record).toHaveBeenNthCalledWith(2, test.pool, test.client, scope, "dispatch_granted")
  })

  it("opens one separate held boundary only from a freshly committed grant", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    await expect(gate.arm()).resolves.toBe("armed")
    await expect(gate.grant()).resolves.toBe("granted")
    const held = await gate.holdGranted()
    expect(held.state).toBe("ready")
    if (held.state !== "ready") return
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT", "BEGIN"])
    expect(test.connect).toHaveBeenCalledTimes(3)
    expect(spies.inspect).toHaveBeenNthCalledWith(3, test.pool, test.client, scope, {
      kind: "normal_completed_grant", marker: proof,
    })
    expect(spies.hasGrant).toHaveBeenCalledWith(test.client, scope)
    await expect(gate.holdGranted()).resolves.toEqual({ state: "inactive" })
    await expect(held.release(false)).resolves.toBe("rolled_back")
    await expect(held.release(true)).resolves.toBe("rolled_back")
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT", "BEGIN", "ROLLBACK"])
    expect(test.release).toHaveBeenCalledTimes(3)
  })

  it("binds the private hold port to the exact gate and shares its one-use grant", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    await gate.arm()
    await gate.grant()
    expect(Object.isFrozen(gate)).toBe(true)
    expect(Reflect.set(gate, "holdGranted", vi.fn())).toBe(false)
    await expect(holdExactApplicationSubmissionGrant({ ...gate })).resolves.toEqual({ state: "inactive" })
    expect(test.connect).toHaveBeenCalledTimes(2)
    const held = await holdExactApplicationSubmissionGrant(gate)
    expect(held.state).toBe("ready")
    if (held.state !== "ready") throw new Error("Missing exact held grant")
    await expect(gate.holdGranted()).resolves.toEqual({ state: "inactive" })
    await expect(held.release(false)).resolves.toBe("rolled_back")
    expect(test.connect).toHaveBeenCalledTimes(3)
  })

  it("does not create a post-grant ticket for duplicates or ambiguous grant commits", async () => {
    const duplicate = fixture(), duplicateGate = createApplicationSubmissionStartGate(duplicate.pool, scope)
    spies.record.mockResolvedValueOnce("recorded").mockResolvedValueOnce("duplicate")
    await duplicateGate.arm(); await expect(duplicateGate.grant()).resolves.toBe("duplicate")
    await expect(duplicateGate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(duplicate.connect).toHaveBeenCalledTimes(2)
    expect(spies.hasGrant).not.toHaveBeenCalled()

    vi.clearAllMocks()
    spies.inspect.mockResolvedValue({ kind: "current", proof })
    spies.mark.mockResolvedValue("started")
    spies.record.mockResolvedValue("recorded")
    spies.hasGrant.mockResolvedValue(true)
    const uncertain = fixture(), uncertainGate = createApplicationSubmissionStartGate(uncertain.pool, scope)
    uncertain.failCommitAt(2)
    await uncertainGate.arm()
    await expect(uncertainGate.grant()).resolves.toBe("uncertain")
    await expect(uncertainGate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(uncertain.connect).toHaveBeenCalledTimes(2)
    expect(uncertain.release.mock.calls.at(-1)?.[0]).toBe(true)
    expect(spies.hasGrant).not.toHaveBeenCalled()
  })

  it("rolls back stale or incomplete post-grant evidence without returning a holder", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    await gate.arm(); await gate.grant()
    spies.inspect.mockResolvedValueOnce({ kind: "inactive" })
    await expect(gate.holdGranted()).resolves.toEqual({ state: "uncertain" })
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT", "BEGIN", "ROLLBACK"])
    expect(test.release).toHaveBeenCalledTimes(3)
    expect(spies.hasGrant).not.toHaveBeenCalled()

    const missing = fixture(), missingGate = createApplicationSubmissionStartGate(missing.pool, scope)
    await missingGate.arm(); await missingGate.grant()
    spies.hasGrant.mockResolvedValueOnce(false)
    await expect(missingGate.holdGranted()).resolves.toEqual({ state: "uncertain" })
    expect(missing.calls[missing.calls.length - 1]).toBe("ROLLBACK")
    expect(missing.release).toHaveBeenCalledTimes(3)
  })

  it("reports a confirmed holder close once and makes repeated close calls idempotent", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    await gate.arm(); await gate.grant()
    const held = await gate.holdGranted()
    expect(held.state).toBe("ready")
    if (held.state !== "ready") return
    await expect(held.release(true)).resolves.toBe("committed")
    await expect(held.release(false)).resolves.toBe("committed")
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT", "BEGIN", "COMMIT"])
    expect(test.release).toHaveBeenCalledTimes(3)
  })

  it("does not report a committed release or restore the ticket after commit ambiguity", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    await gate.arm(); await gate.grant()
    const held = await gate.holdGranted()
    expect(held.state).toBe("ready")
    if (held.state !== "ready") return
    test.failCommitAt(3)
    await expect(held.release(true)).resolves.toBe("uncertain")
    await expect(gate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT", "BEGIN", "COMMIT", "ROLLBACK"])
    expect(test.release).toHaveBeenCalledTimes(3)
    expect(test.release.mock.calls[2]?.[0]).toBe(true)
  })

  it("discards clients after rollback failure in setup and held cleanup", async () => {
    const setup = fixture(), setupGate = createApplicationSubmissionStartGate(setup.pool, scope)
    spies.inspect.mockResolvedValueOnce({ kind: "inactive" })
    setup.failRollbackAt(1)
    await expect(setupGate.arm()).resolves.toBe("uncertain")
    await expect(setupGate.grant()).resolves.toBe("inactive")
    await expect(setupGate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(setup.release).toHaveBeenCalledTimes(1)
    expect(setup.release.mock.calls[0]?.[0]).toBe(true)

    vi.clearAllMocks()
    spies.inspect.mockResolvedValue({ kind: "current", proof })
    spies.mark.mockResolvedValue("started")
    spies.record.mockResolvedValue("recorded")
    spies.hasGrant.mockResolvedValue(true)
    const heldTest = fixture(), heldGate = createApplicationSubmissionStartGate(heldTest.pool, scope)
    await heldGate.arm(); await heldGate.grant()
    const held = await heldGate.holdGranted()
    expect(held.state).toBe("ready")
    if (held.state !== "ready") return
    heldTest.failRollbackAt(1)
    await expect(held.release(false)).resolves.toBe("uncertain")
    await expect(held.release(true)).resolves.toBe("uncertain")
    await expect(heldGate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(heldTest.release).toHaveBeenCalledTimes(3)
    expect(heldTest.release.mock.calls[2]?.[0]).toBe(true)
  })

  it("does not report confirmed close when client disposal fails", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    await gate.arm()
    test.failReleaseAt(2)
    await expect(gate.grant()).resolves.toBe("uncertain")
    await expect(gate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(test.connect).toHaveBeenCalledTimes(2)

    vi.clearAllMocks()
    spies.inspect.mockResolvedValue({ kind: "current", proof })
    spies.mark.mockResolvedValue("started")
    spies.record.mockResolvedValue("recorded")
    spies.hasGrant.mockResolvedValue(true)
    const heldTest = fixture(), heldGate = createApplicationSubmissionStartGate(heldTest.pool, scope)
    await heldGate.arm(); await heldGate.grant()
    const held = await heldGate.holdGranted()
    expect(held.state).toBe("ready")
    if (held.state !== "ready") return
    heldTest.failReleaseAt(3)
    await expect(held.release(true)).resolves.toBe("uncertain")
    await expect(held.release(true)).resolves.toBe("uncertain")
    await expect(heldGate.holdGranted()).resolves.toEqual({ state: "inactive" })
    expect(heldTest.release).toHaveBeenCalledTimes(3)
  })

  it("rolls the marker back when the armed receipt is fenced and cannot grant", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    spies.record.mockResolvedValue("fenced")
    await expect(gate.arm()).resolves.toBe("inactive")
    await expect(gate.grant()).resolves.toBe("inactive")
    expect(test.calls).toEqual(["BEGIN", "ROLLBACK"])
    expect(spies.mark).toHaveBeenCalledOnce()
    expect(spies.record).toHaveBeenCalledOnce()
  })

  it("does not mark when the canonical completed reviewed proof is unavailable", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    spies.inspect.mockResolvedValue({ kind: "inactive" })
    await expect(gate.arm()).resolves.toBe("inactive")
    expect(test.calls).toEqual(["BEGIN", "ROLLBACK"])
    expect(spies.mark).not.toHaveBeenCalled()
    expect(spies.record).not.toHaveBeenCalled()
  })

  it("keeps a Stop that wins the grant transaction and never commits the grant", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    spies.record.mockResolvedValueOnce("recorded").mockResolvedValueOnce("stopped")
    await expect(gate.arm()).resolves.toBe("armed")
    await expect(gate.grant()).resolves.toBe("stopped")
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "BEGIN", "ROLLBACK"])
    expect(spies.record).toHaveBeenNthCalledWith(2, test.pool, test.client, scope, "dispatch_granted")
  })

  it("does not treat an existing durable grant as a fresh grant or replay", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    spies.record.mockResolvedValueOnce("recorded").mockResolvedValueOnce("duplicate")
    await expect(gate.arm()).resolves.toBe("armed")
    await expect(gate.grant()).resolves.toBe("duplicate")
    await expect(gate.grant()).resolves.toBe("inactive")
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "BEGIN", "ROLLBACK"])
    expect(spies.inspect).toHaveBeenCalledTimes(2)
    expect(spies.record).toHaveBeenCalledTimes(2)
  })

  it("does not retain an arm proof after an ambiguous marker commit", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, scope)
    test.failCommitAt(1)
    await expect(gate.arm()).resolves.toBe("uncertain")
    await expect(gate.grant()).resolves.toBe("inactive")
    expect(test.calls).toEqual(["BEGIN", "COMMIT", "ROLLBACK"])
    expect(spies.inspect).toHaveBeenCalledOnce()
    expect(spies.record).toHaveBeenCalledOnce()
    expect(test.release).toHaveBeenCalledWith(true)
  })

  it("rejects mismatched Turn scope before inspecting request state", async () => {
    const test = fixture(), gate = createApplicationSubmissionStartGate(test.pool, { ...scope, turnId: "foreign-turn" })
    await expect(gate.arm()).resolves.toBe("inactive")
    expect(spies.inspect).not.toHaveBeenCalled()
    expect(spies.mark).not.toHaveBeenCalled()
    expect(spies.record).not.toHaveBeenCalled()
    expect(test.calls).toEqual(["BEGIN", "ROLLBACK"])
  })
})

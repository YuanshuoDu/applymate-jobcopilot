import { describe, expect, it, vi } from "vitest"
import type { LeasePool } from "../turns/lease.js"
import { prepareApplicationFillTerminalOnlyWake, readApplicationFillTerminalOnlyWake,
  selectApplicationFillTerminalOnlyWake } from "./application-fill-terminal-only-wake.js"
import type { ApplicationFillTerminalOnlyWake } from "./types.js"

const pool = { connect: vi.fn() } satisfies LeasePool
const scope = {
  userId: "owner", sessionId: "session", fillTurnId: "turn", rootTaskId: "root", applicationTaskId: "application",
  jobId: "job", approvalId: "application-fill:application:turn", fillerTaskId: "filler", fillerAttemptCount: 1, priorLeaseVersion: 1,
}
const hint = { id: "wake", aggregateId: scope.sessionId, payload: { sessionId: scope.sessionId, turnId: scope.fillTurnId } }

describe("private pre-intent Fill wake nomination", () => {
  it("binds one immutable scope to the same Worker pool", () => {
    const prepared = prepareApplicationFillTerminalOnlyWake(pool, scope.userId)
    expect(selectApplicationFillTerminalOnlyWake(pool, prepared.capability, hint)).toBeUndefined()
    const input = { ...scope }
    expect(prepared.nominate(input)).toBe(true)
    input.rootTaskId = "another-root"
    expect(prepared.nominate(input)).toBe(false)
    expect(readApplicationFillTerminalOnlyWake(pool, prepared.capability)).toEqual({ scope, dispatch: undefined })
    expect(() => readApplicationFillTerminalOnlyWake({ connect: vi.fn() }, prepared.capability)).toThrow("capability_unavailable")
    expect(() => readApplicationFillTerminalOnlyWake(pool, {} as ApplicationFillTerminalOnlyWake)).toThrow("capability_unavailable")
  })

  it.each([{ userId: "other-owner" }, { approvalId: "other-approval" }, { fillerAttemptCount: 0 },
    { priorLeaseVersion: NaN }, { payload: "untrusted" }])("declines a mismatched or malformed scope %#", change => {
    const prepared = prepareApplicationFillTerminalOnlyWake(pool, scope.userId)
    expect(prepared.nominate({ ...scope, ...change })).toBe(false)
    expect(selectApplicationFillTerminalOnlyWake(pool, prepared.capability, hint)).toBeUndefined()
  })

  it("selects only the nominated Session and Turn without deriving authority from the envelope", () => {
    const prepared = prepareApplicationFillTerminalOnlyWake(pool, scope.userId)
    expect(prepared.nominate(scope)).toBe(true)
    expect(selectApplicationFillTerminalOnlyWake(pool, undefined, hint)).toBeUndefined()
    expect(selectApplicationFillTerminalOnlyWake(pool, prepared.capability, { ...hint, aggregateId: "other-session" })).toBeUndefined()
    expect(selectApplicationFillTerminalOnlyWake(pool, prepared.capability, { ...hint, payload: { turnId: "other-turn" } })).toBeUndefined()
    expect(selectApplicationFillTerminalOnlyWake(pool, prepared.capability, hint)).toEqual(scope)
    expect(pool.connect).not.toHaveBeenCalled()
  })
})

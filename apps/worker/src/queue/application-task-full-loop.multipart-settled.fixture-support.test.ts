import { describe, expect, it, vi } from "vitest"
// @ts-expect-error The approved test-only MJS fixture intentionally has no public TypeScript declaration.
import { createSettledMultipartFixtureSupport } from "./application-task-full-loop.multipart-settled.fixture-support.mjs"

const scope = Object.freeze({ userId: "user-a", sessionId: "session-a", fillTurnId: "turn-a", applicationTaskId: "task-a",
  rootTaskId: "root-a", approvalId: "approval-a" })

describe("settled multipart test-only fixture barrier", () => {
  it("arms transport only for the exact closed synthetic scope", () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart {}"])).toBe(false)
    expect(fixture.transportArmed).toBe(false)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])).toBe(true)
    expect(fixture.matchesScope(scope.userId, scope.sessionId, scope.fillTurnId)).toBe(true)
    expect(fixture.matchesScope(scope.userId, "foreign-session", scope.fillTurnId)).toBe(false)
    expect(fixture.matchesScope(scope.userId, scope.sessionId, "foreign-turn")).toBe(false)
    expect(emit).toHaveBeenCalledExactlyOnceWith("REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED")
  })

  it("holds the Worker result only after the runtime returned a committed terminal result", async () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit), result = { status: "completed", finalItemId: "final" }
    fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])
    fixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])
    const execute = vi.fn(async () => result)
    const runtime = await fixture.wrapRuntimeFactory(async () => ({ execute }))({}, {})
    const pending = runtime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId } })
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith("REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD"))
    expect(execute).toHaveBeenCalledOnce()
    let completed = false
    void pending.then(() => { completed = true })
    await Promise.resolve()
    expect(completed).toBe(false)
    expect(fixture.releaseFromCommands(["release-reviewed-settled-terminal"])).toBe(true)
    await expect(pending).resolves.toBe(result)
    expect(emit.mock.calls.map(call => call[0])).toEqual([
      "REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED", "REVIEWED_MULTIPART_TERMINAL_BARRIER_ARMED",
      "REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD", "REVIEWED_MULTIPART_TERMINAL_ACK_RELEASED",
    ])
  })
})

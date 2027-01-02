import { describe, expect, it, vi } from "vitest"
import type { CanonicalExecutionProjection } from "./canonical-execution-projection.js"
import type { CanonicalSessionProjection } from "./canonical-session-projection.js"
import type { RootTaskStore } from "./subagents/root-task-store.js"
import type { TurnLease } from "./turns/lease.js"
import type { TurnEngine } from "./turns/turn-engine.js"
import type { TurnEngineResult } from "./turns/turn-engine-types.js"
import { runAndFinalizeCanonicalTurn } from "./canonical-turn-runtime-finalization.js"

const lease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1" } as TurnLease
const result = (patch: Partial<TurnEngineResult> = {}): TurnEngineResult => ({ status: "completed", stepCount: 1, toolCallCount: 0, ...patch })

function fixture(output = result()) {
  const order: string[] = []
  const engine = { run: vi.fn(async () => { order.push("engine"); return output }) } as unknown as Pick<TurnEngine, "run">
  const rootTasks = { finish: vi.fn(async () => { order.push("root") }) } as unknown as Pick<RootTaskStore, "finish">
  const executionProjection = { finish: vi.fn(async () => { order.push("execution") }) } as Pick<CanonicalExecutionProjection, "finish">
  const sessionProjection = { finish: vi.fn(async () => { order.push("session") }) } as Pick<CanonicalSessionProjection, "finish">
  return { order, engine, rootTasks, executionProjection, sessionProjection }
}

describe("canonical Turn finalization", () => {
  it("runs the engine, finalizes Root before projections, and preserves result projection", async () => {
    const f = fixture(result({ waitId: "wait-1", waitKind: "root_budget", errorCode: "finished" }))
    await expect(runAndFinalizeCanonicalTurn({ ...f, lease, rootTaskId: "root-1", atomicNoProgressCommitted: () => false,
      ordinaryObjectiveContextBinding: false, webOwnsExecution: () => false, now: () => new Date(0),
      discovery: { enabled: false, failureCode: "discovery_runtime_failed" } }))
      .resolves.toEqual({ status: "completed", summary: "finished", waitId: "wait-1", waitKind: "root_budget" })
    expect(f.order).toEqual(["engine", "root", "execution", "session"])
    expect(f.rootTasks.finish).toHaveBeenCalledWith(expect.objectContaining({ lease, rootTaskId: "root-1", now: new Date(0) }))
  })

  it("skips Root only for an atomic no-progress receipt and respects Web ownership", async () => {
    const f = fixture()
    let atomicNoProgressCommitted = false, webOwnsExecution = false
    const engine = { run: vi.fn(async () => { f.order.push("engine"); atomicNoProgressCommitted = true; webOwnsExecution = true; return result({ errorCode: "no_progress" }) }) }
    await runAndFinalizeCanonicalTurn({ ...f, engine: engine as unknown as Pick<TurnEngine, "run">, lease, rootTaskId: "root-1",
      atomicNoProgressCommitted: () => atomicNoProgressCommitted,
      ordinaryObjectiveContextBinding: false, webOwnsExecution: () => webOwnsExecution, now: () => new Date(0),
      discovery: { enabled: false, failureCode: "discovery_runtime_failed" } })
    expect(f.rootTasks.finish).not.toHaveBeenCalled()
    expect(f.executionProjection.finish).not.toHaveBeenCalled()
    expect(f.sessionProjection.finish).toHaveBeenCalledOnce()
    expect(f.order).toEqual(["engine", "session"])
  })

  it("preserves the provider-unknown Root exception only for ordinary objective binding", async () => {
    const ordinary = fixture(result({ status: "failed", errorCode: "provider_result_unknown" }))
    await runAndFinalizeCanonicalTurn({ ...ordinary, lease, rootTaskId: "root-1", atomicNoProgressCommitted: () => false,
      ordinaryObjectiveContextBinding: true, webOwnsExecution: () => false, now: () => new Date(0),
      discovery: { enabled: false, failureCode: "discovery_runtime_failed" } })
    expect(ordinary.rootTasks.finish).not.toHaveBeenCalled()

    const other = fixture(result({ status: "failed", errorCode: "provider_result_unknown" }))
    await runAndFinalizeCanonicalTurn({ ...other, lease, rootTaskId: "root-1", atomicNoProgressCommitted: () => false,
      ordinaryObjectiveContextBinding: false, webOwnsExecution: () => false, now: () => new Date(0),
      discovery: { enabled: false, failureCode: "discovery_runtime_failed" } })
    expect(other.rootTasks.finish).toHaveBeenCalledOnce()
  })
})

import { describe, expect, it, vi } from "vitest"

type Observation = {
  parkedSettledApplyPhaseMarker(value: unknown): string
  readParkedSettledCommand(input: NodeJS.ReadableStream): Promise<string>
  waitForParkedSettledWorker(queue: { applyQueue: { getWorkersCount(): Promise<number> } }): Promise<void>
}

const loadObservation = () => vi.importActual<Observation>("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs")

describe("parked settled Apply phase observation", () => {
  it("emits only closed fixed phase markers", async () => {
    const { parkedSettledApplyPhaseMarker } = await loadObservation()
    expect(parkedSettledApplyPhaseMarker("worker_exact_intent")).toBe("PARKED_SETTLED_APPLY_PHASE worker_exact_intent")
    expect(parkedSettledApplyPhaseMarker("private detail")).toBe("PARKED_SETTLED_APPLY_PHASE unclassified")
    expect(parkedSettledApplyPhaseMarker({ phase: "worker_registration" })).toBe("PARKED_SETTLED_APPLY_PHASE unclassified")
  })

  it("retains the original command and worker-registration barriers", async () => {
    const { readParkedSettledCommand, waitForParkedSettledWorker } = await loadObservation()
    const input = new (await import("node:stream")).PassThrough()
    const command = readParkedSettledCommand(input)
    input.write("run-parked-settled-apply apply-submit-a\n")
    await expect(command).resolves.toBe("run-parked-settled-apply apply-submit-a")
    await expect(waitForParkedSettledWorker({ applyQueue: { getWorkersCount: async () => 1 } })).resolves.toBeUndefined()
  })
})

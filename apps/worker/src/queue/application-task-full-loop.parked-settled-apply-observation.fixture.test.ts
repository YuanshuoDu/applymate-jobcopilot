import { describe, expect, it, vi } from "vitest"

type Observation = {
  parkedSettledApplyPhaseMarker(value: unknown): string
  readParkedSettledCommand(input: NodeJS.ReadableStream): Promise<string>
  waitForParkedSettledWorker(queue: { applyQueue: { getWorkersCount(): Promise<number> } }): Promise<void>
  projectParkedSettledResources(resources: unknown, stdin: unknown): { pipe: number; tcp: number; timer: number;
    immediate: number; process: number; other: number; stdin: string } | null
  observeParkedSettledResources(report: (message: string) => void, input: unknown, getResources?: () => unknown): void
  scheduleParkedSettledResourceSamples(report: (message: string) => void, input: unknown, getResources?: () => unknown): void
}

const loadObservation = () => vi.importActual<Observation>("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs")

describe("parked settled Apply phase observation", () => {
  it("reports only saturated resource categories and fixed stdin states", async () => {
    const { projectParkedSettledResources: project } = await loadObservation()
    const state = { readableEnded: true, destroyed: true }
    expect(project(["PipeWrap", "TTYWrap", "PipeWrap", "TCPWrap", "TCPSocketWrap", "TCPServerWrap", "Timeout", "Immediate", "ProcessWrap", "secret"], state))
      .toEqual({ pipe: 2, tcp: 2, timer: 1, immediate: 1, process: 1, other: 1, stdin: "ended" })
    expect(project([], { readableEnded: false, destroyed: true })?.stdin).toBe("destroyed")
    expect(project([], { readableEnded: false, destroyed: false })?.stdin).toBe("open")
    expect(JSON.stringify(project(["sensitive-private-resource"], state))).not.toContain("sensitive")
  })

  it("fails closed on malformed resource arrays and stdin snapshots", async () => {
    const { projectParkedSettledResources: project } = await loadObservation()
    const sparse = new Array(1), extra = Object.assign(["Timeout"], { extra: "private" })
    const accessor: unknown[] = []
    const symbolExtra = ["Timeout"] as unknown[] & { [key: symbol]: unknown }
    symbolExtra[Symbol("private")] = "private"
    Object.defineProperty(accessor, "0", { enumerable: true, get: () => { throw new Error("must not execute") } })
    for (const resources of [null, "Timeout", [1], sparse, extra, symbolExtra, accessor, new Array(1025).fill("Timeout")]) {
      expect(project(resources, { readableEnded: false, destroyed: false })).toBeNull()
    }
    for (const stdin of [null, {}, { readableEnded: false, destroyed: false, private: "value" },
      { readableEnded: false, destroyed: "false" }, new Proxy({}, { ownKeys: () => { throw new Error("private") } })]) {
      expect(project([], stdin)?.stdin).toBe("unavailable")
    }
  })

  it("reports one safe projection or a fixed unavailable marker without changing shutdown", async () => {
    const { observeParkedSettledResources: observe } = await loadObservation()
    const report = vi.fn()
    observe(report, { readableEnded: true, destroyed: false }, () => ["private-value", "PipeWrap"])
    expect(report).toHaveBeenCalledOnce()
    expect(report.mock.calls[0]?.[0]).toBe('PARKED_SETTLED_RESOURCES {"pipe":1,"tcp":0,"timer":0,"immediate":0,"process":0,"other":1,"stdin":"ended"}')
    report.mockClear()
    observe(report, { get readableEnded() { throw new Error("private") }, destroyed: false }, () => [])
    observe(report, { readableEnded: false, destroyed: false }, () => { throw new Error("private") })
    observe(report, { readableEnded: false, destroyed: false }, () => [null])
    expect(report.mock.calls).toEqual(Array.from({ length: 3 }, () => ["PARKED_SETTLED_RESOURCES unavailable"]))
    expect(() => observe(() => { throw new Error("private") }, { readableEnded: false, destroyed: false }, () => [])).not.toThrow()
  })

  it("schedules three unrefed, closed samples and ignores observation errors", async () => {
    const { scheduleParkedSettledResourceSamples: schedule } = await loadObservation()
    vi.useFakeTimers()
    const timers = vi.spyOn(globalThis, "setTimeout")
    try {
      const report = vi.fn()
      schedule(report, { readableEnded: true, destroyed: false }, () => ["private", "TCPWrap"])
      expect(timers.mock.calls.map(call => call[1])).toEqual([250, 8_000, 9_500])
      expect(timers.mock.results.every(result => result.value.hasRef() === false)).toBe(true)
      vi.advanceTimersByTime(250)
      vi.advanceTimersByTime(7_750)
      vi.advanceTimersByTime(1_500)
      expect(report.mock.calls.map(call => call[0])).toEqual([
        'PARKED_SETTLED_RESOURCE_SAMPLE early {"pipe":0,"tcp":1,"timer":0,"immediate":0,"process":0,"other":1,"stdin":"ended"}',
        'PARKED_SETTLED_RESOURCE_SAMPLE near_deadline {"pipe":0,"tcp":1,"timer":0,"immediate":0,"process":0,"other":1,"stdin":"ended"}',
        'PARKED_SETTLED_RESOURCE_SAMPLE last_chance {"pipe":0,"tcp":1,"timer":0,"immediate":0,"process":0,"other":1,"stdin":"ended"}',
      ])
      schedule(() => { throw new Error("private") }, { readableEnded: false, destroyed: false }, () => { throw new Error("private") })
      expect(() => vi.advanceTimersByTime(8_000)).not.toThrow()
    } finally { timers.mockRestore(); vi.useRealTimers() }
  })

  it("lets an otherwise idle child exit without waiting for either sample", async () => {
    const { spawnSync } = await import("node:child_process")
    const moduleUrl = new URL("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs", import.meta.url).href
    const script = `import { scheduleParkedSettledResourceSamples } from ${JSON.stringify(moduleUrl)};
      scheduleParkedSettledResourceSamples(line => process.stdout.write(line + "\\n"), { readableEnded: true, destroyed: false });
      process.stdout.write("idle_child_exited\\n");`
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("idle_child_exited\n")
    expect(result.stderr).toBe("")
  })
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

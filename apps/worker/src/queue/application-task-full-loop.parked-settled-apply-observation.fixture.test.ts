import { describe, expect, it, vi } from "vitest"

type Observation = {
  parkedSettledApplyPhaseMarker(value: unknown): string
  readParkedSettledCommand(input: NodeJS.ReadableStream): Promise<string>
  waitForParkedSettledWorker(queue: { applyQueue: { getWorkersCount(): Promise<number> } }): Promise<void>
  projectParkedSettledResources(resources: unknown, stdin: unknown): { pipe: number; tcp: number; timer: number;
    immediate: number; process: number; other: number; stdin: string } | null
  projectParkedSettledShutdownResources(resources: unknown, streams: unknown): { pipe: number; tcp: number; timer: number;
    immediate: number; process: number; other: number; stdin: string; stdout: string; stderr: string } | null
  observeParkedSettledResources(report: (message: string) => void, input: unknown, getResources?: () => unknown): void
  observeParkedSettledShutdownStage(report: (message: string) => void, stage: string, action: () => unknown,
    observation?: { getResources?: () => unknown; getStreams?: () => unknown }): Promise<unknown>
  scheduleParkedSettledResourceSamples(report: (message: string) => void, input: unknown, getResources?: () => unknown,
    timeoutObserver?: { snapshot(): unknown; close(): void }): void
  startParkedSettledTimeoutOriginObserver(): { snapshot(stage?: string): { state: string; referenced: number; observed: number;
    origins: Record<string, number>; continuity: string }; close(): void }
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

  it("projects bounded close-stage resources and stdio states without identifiers", async () => {
    const { projectParkedSettledShutdownResources: project } = await loadObservation()
    expect(project(["PipeWrap", "Timeout"], {
      stdin: { readableEnded: true, destroyed: false }, stdout: { writableEnded: false, destroyed: false },
      stderr: { writableEnded: true, destroyed: false },
    })).toEqual({ pipe: 1, tcp: 0, timer: 1, immediate: 0, process: 0, other: 0,
      stdin: "ended", stdout: "open", stderr: "ended" })
    expect(project(["Timeout"], { stdin: { readableEnded: false, destroyed: false },
      stdout: { writableEnded: false, destroyed: false, secret: "private" }, stderr: { writableEnded: false, destroyed: false } }))
      .toEqual({ pipe: 0, tcp: 0, timer: 1, immediate: 0, process: 0, other: 0,
        stdin: "open", stdout: "unavailable", stderr: "open" })
    expect(project(["PipeWrap"], { stdin: { readableEnded: false, destroyed: false }, stdout: { writableEnded: false, destroyed: false } })).toBeNull()
  })

  it("samples synchronously after a close stage without changing its result or failure", async () => {
    const { observeParkedSettledShutdownStage: observe } = await loadObservation()
    const report = vi.fn(), getResources = vi.fn(() => ["PipeWrap"]), getStreams = vi.fn(() => ({
      stdin: { readableEnded: true, destroyed: false }, stdout: { writableEnded: false, destroyed: false },
      stderr: { writableEnded: false, destroyed: false },
    }))
    await expect(observe(report, "queue_close", async () => "closed", { getResources, getStreams })).resolves.toBe("closed")
    expect(getResources).toHaveBeenCalledOnce()
    expect(getStreams).toHaveBeenCalledOnce()
    expect(report.mock.calls.map(call => call[0])).toEqual([
      "PARKED_SETTLED_SHUTDOWN_STAGE queue_close started", "PARKED_SETTLED_SHUTDOWN_STAGE queue_close completed",
      'PARKED_SETTLED_SHUTDOWN_RESOURCES queue_close {"pipe":1,"tcp":0,"timer":0,"immediate":0,"process":0,"other":0,"stdin":"ended","stdout":"open","stderr":"open"}',
    ])
    report.mockClear()
    const error = new Error("private close error")
    await expect(observe(report, "redis_close", async () => { throw error }, { getResources: () => [], getStreams }))
      .rejects.toBe(error)
    expect(report.mock.calls.map(call => call[0])).toEqual([
      "PARKED_SETTLED_SHUTDOWN_STAGE redis_close started", "PARKED_SETTLED_SHUTDOWN_STAGE redis_close failed",
      'PARKED_SETTLED_SHUTDOWN_RESOURCES redis_close {"pipe":0,"tcp":0,"timer":0,"immediate":0,"process":0,"other":0,"stdin":"ended","stdout":"open","stderr":"open"}',
    ])
    expect(JSON.stringify(report.mock.calls)).not.toContain("private")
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

  it("classifies only live referenced timers and never exposes their creation stack", async () => {
    const { spawnSync } = await import("node:child_process")
    const moduleUrl = new URL("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs", import.meta.url).href
    const script = `import { startParkedSettledTimeoutOriginObserver as start } from ${JSON.stringify(moduleUrl)};
      const observer = start(), unrefed = setTimeout(() => undefined, 10000), referenced = setTimeout(() => undefined, 10000);
      unrefed.unref(); process.stdout.write(JSON.stringify(observer.snapshot())); clearTimeout(unrefed); clearTimeout(referenced); observer.close();`
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    const sample = JSON.parse(result.stdout)
    expect(sample).toMatchObject({ state: "exact", referenced: 1, observed: 1, origins: { worker_runtime: 1 }, continuity: "incomplete" })
    expect(Object.keys(sample.origins).sort()).toEqual(["bullmq", "ioredis", "node_runtime", "other", "parked_fixture",
      "postgres", "reviewed_transport", "settled_publisher", "submit_publisher", "wake_consumer", "worker_runtime"].sort())
    expect(result.stdout).not.toContain(".test.ts")
    expect(result.stderr).toBe("")
  })

  it("preserves saturated counts when the timer snapshot cannot be reconciled", async () => {
    const { spawnSync } = await import("node:child_process")
    const moduleUrl = new URL("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs", import.meta.url).href
    const script = `import { startParkedSettledTimeoutOriginObserver as start } from ${JSON.stringify(moduleUrl)};
      const observer = start(() => []), timer = setTimeout(() => undefined, 10000), sample = observer.snapshot();
      clearTimeout(timer); observer.close(); process.stdout.write(JSON.stringify(sample));`
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    const sample = JSON.parse(result.stdout)
    expect(sample).toMatchObject({ state: "ambiguous", referenced: 1, observed: 0 })
    expect(Object.values(sample.origins).every((count: unknown) => count === 0)).toBe(true)
  })

  it("allows a later reconciled snapshot after one transient count mismatch", async () => {
    const { spawnSync } = await import("node:child_process")
    const moduleUrl = new URL("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs", import.meta.url).href
    const script = `import { startParkedSettledTimeoutOriginObserver as start } from ${JSON.stringify(moduleUrl)};
      let calls = 0; const observer = start(() => calls++ === 0 ? [] : process.getActiveResourcesInfo());
      const timer = setTimeout(() => undefined, 10000), first = observer.snapshot(), second = observer.snapshot();
      clearTimeout(timer); observer.close(); process.stdout.write(JSON.stringify([first, second]));`
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    const [first, second] = JSON.parse(result.stdout)
    expect(first).toMatchObject({ state: "ambiguous", referenced: 1, observed: 0 })
    expect(Object.values(first.origins).every((count: unknown) => count === 0)).toBe(true)
    expect(second).toMatchObject({ state: "exact", referenced: 1, observed: 1, origins: { worker_runtime: 1 }, continuity: "incomplete" })
    expect(result.stderr).toBe("")
  })

  it("reports only whether one referenced timer spans all three bounded samples", async () => {
    const { spawnSync } = await import("node:child_process")
    const moduleUrl = new URL("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs", import.meta.url).href
    const script = `import { startParkedSettledTimeoutOriginObserver as start } from ${JSON.stringify(moduleUrl)};
      const observer = start(), stable = setTimeout(() => undefined, 60000);
      observer.snapshot("early"); observer.snapshot("near_deadline"); const same = observer.snapshot("last_chance"); clearTimeout(stable);
      observer.close(); const changedObserver = start(), first = setTimeout(() => undefined, 60000);
      changedObserver.snapshot("early"); clearTimeout(first);
      await new Promise(resolve => setImmediate(resolve)); const second = setTimeout(() => undefined, 60000);
      changedObserver.snapshot("near_deadline"); clearTimeout(second); await new Promise(resolve => setImmediate(resolve));
      const third = setTimeout(() => undefined, 60000); const changed = changedObserver.snapshot("last_chance");
      clearTimeout(third); changedObserver.close(); process.stdout.write(JSON.stringify([same.continuity, changed.continuity]));`
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(["same_timer", "no_same_timer"])
    expect(result.stdout).not.toContain("asyncId")
    expect(result.stderr).toBe("")
  })

  it("keeps snapshots ambiguous after the bounded timer tracker loses an entry", async () => {
    const { spawnSync } = await import("node:child_process")
    const moduleUrl = new URL("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs", import.meta.url).href
    const script = `import { startParkedSettledTimeoutOriginObserver as start } from ${JSON.stringify(moduleUrl)};
      const observer = start(), timers = Array.from({ length: 513 }, () => setTimeout(() => undefined, 10000));
      const full = observer.snapshot(); timers.forEach(timer => clearTimeout(timer));
      await new Promise(resolve => setImmediate(resolve)); const cleared = observer.snapshot(); observer.close();
      process.stdout.write(JSON.stringify([full, cleared]));`
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    const [full, cleared] = JSON.parse(result.stdout)
    expect(full.state).toBe("ambiguous")
    expect(cleared).toMatchObject({ state: "ambiguous", referenced: 0, observed: 0 })
    expect(Object.values(cleared.origins).every((count: unknown) => count === 0)).toBe(true)
    expect(result.stderr).toBe("")
  })

  it("lets an otherwise idle child exit without waiting for either sample", async () => {
    const { spawnSync } = await import("node:child_process")
    const moduleUrl = new URL("./application-task-full-loop.parked-settled-apply-observation.fixture.mjs", import.meta.url).href
    const script = `import { scheduleParkedSettledResourceSamples, startParkedSettledTimeoutOriginObserver } from ${JSON.stringify(moduleUrl)};
      const observer = startParkedSettledTimeoutOriginObserver();
      scheduleParkedSettledResourceSamples(line => process.stdout.write(line + "\\n"), { readableEnded: true, destroyed: false }, undefined, observer);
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
    expect(parkedSettledApplyPhaseMarker("worker_private_runtime_start")).toBe("PARKED_SETTLED_APPLY_PHASE worker_private_runtime_start")
    expect(parkedSettledApplyPhaseMarker("worker_apply_worker_close")).toBe("PARKED_SETTLED_APPLY_PHASE worker_apply_worker_close")
    expect(parkedSettledApplyPhaseMarker("worker_apply_results_pool")).toBe("PARKED_SETTLED_APPLY_PHASE worker_apply_results_pool")
    expect(parkedSettledApplyPhaseMarker("worker_queue_idle_check")).toBe("PARKED_SETTLED_APPLY_PHASE worker_queue_idle_check")
    for (const phase of ["worker_queue_pause_check", "worker_queue_worker_count_check", "worker_queue_runnable_check",
      "worker_queue_target_fresh_check"]) {
      expect(parkedSettledApplyPhaseMarker(phase)).toBe(`PARKED_SETTLED_APPLY_PHASE ${phase}`)
    }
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

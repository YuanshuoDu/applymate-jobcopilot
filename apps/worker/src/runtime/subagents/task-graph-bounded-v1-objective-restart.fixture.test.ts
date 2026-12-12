import { describe, expect, it, vi } from "vitest"
// @ts-expect-error Fixture-only JavaScript module has no declaration; Vitest resolves it at runtime.
import { createBoundedAgendaRestartObserver } from "./task-graph-bounded-v1-objective-restart.fixture.mjs"

const scope = { userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", stepId: "step", ownerId: "worker" }
const lease = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, ownerId: scope.ownerId }
const owner = { ...lease, kind: "turn", taskId: scope.rootTaskId, rootTaskId: scope.rootTaskId }
const input = { owner, stepId: scope.stepId }
const prefix = "P3_BOUNDED_V1_TRACE "
type Query = (sql: unknown, values?: unknown[]) => Promise<{ rows: unknown[] }>

describe("bounded objective restart observer", () => {
  it("preserves arguments, receiver and original return values for real loader, runtime and step start", async () => {
    const report = vi.fn(), observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const loaderResult = { privateData: true }, result = { status: "failed", summary: "private summary" }, step = { id: "private" }
    const loaderPromise = Promise.resolve(loaderResult), runtimePromise = Promise.resolve(result), stepPromise = Promise.resolve(step)
    const loader = vi.fn(function (this: unknown, ..._args: unknown[]) { return loaderPromise })
    const runtime = { execute: vi.fn(function (this: unknown, ..._args: unknown[]) { return runtimePromise }) }
    const store = { startStep: vi.fn(function (this: unknown, ..._args: unknown[]) { return stepPromise }) }
    const wrappedLoader = observer.wrapLoader(loader), wrappedRuntime = observer.wrapRuntime(runtime), wrappedStore = observer.wrapStore(store)
    const receiver = { wrappedLoader }, runtimeInput = { lease, signal: new AbortController().signal }, now = new Date(), options = { test: true }
    expect(receiver.wrappedLoader("pool", lease, now, options)).toBe(loaderPromise)
    expect(wrappedRuntime.execute(runtimeInput)).toBe(runtimePromise)
    expect(wrappedStore.startStep(input)).toBe(stepPromise)
    await Promise.all([loaderPromise, runtimePromise, stepPromise])
    expect(loader.mock.instances[0]).toBe(receiver)
    expect(loader).toHaveBeenCalledWith("pool", lease, now, { ...options, onAgendaDiagnostic: expect.any(Function) })
    expect(runtime.execute.mock.instances[0]).toBe(runtime)
    expect(runtime.execute).toHaveBeenCalledWith(runtimeInput)
    expect(store.startStep.mock.instances[0]).toBe(store)
    expect(store.startStep).toHaveBeenCalledWith(input)
    expect(report.mock.calls.map(([line]) => line)).toEqual([
      `${prefix}loader entered none`, `${prefix}runtime entered none`, `${prefix}step_start entered none`,
      `${prefix}loader returned none`, `${prefix}runtime returned result_failed`, `${prefix}step_start returned none`,
    ])
    expect(JSON.stringify(report.mock.calls)).not.toContain("private")
  })

  it("reports only allowed agenda predicates for the exact lease", async () => {
    const report = vi.fn(), observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const loader = vi.fn(async (_pool: unknown, _lease: unknown, _now: unknown, options: { onAgendaDiagnostic?: (phase: string) => void }) => {
      options.onAgendaDiagnostic?.("consumed_inputs")
      options.onAgendaDiagnostic?.("private-data")
      options.onAgendaDiagnostic?.("consumed_inputs")
      throw new Error("committed_agenda_resume_fence_invalid")
    })
    await expect(observer.wrapLoader(loader)({}, lease, new Date(), {})).rejects.toThrow("committed_agenda_resume_fence_invalid")
    expect(report.mock.calls.map(([line]) => line)).toEqual([
      `${prefix}loader entered none`, `${prefix}agenda_predicate threw consumed_inputs`, `${prefix}loader threw agenda_fence`,
    ])
    expect(JSON.stringify(report.mock.calls)).not.toContain("private-data")
  })

  it("classifies a non-null agenda rejection without exposing durable values", async () => {
    const report = vi.fn(), originalQuery = vi.fn<Query>(async () => ({ rows: [] }))
    let resolveDiagnostic: () => void = () => {}
    const diagnosticDone = new Promise<void>(resolve => { resolveDiagnostic = resolve })
    const diagnosticQuery = vi.fn<Query>(async (sql) => {
      if (String(sql).includes("WITH step_rows")) return { rows: [{ stepFieldsOk: true, startCount: 1, identityOk: true, payloadOk: true,
        profileOk: true, closedOk: true, agendaOrderOk: true, agendaBindingOk: true, causeOk: true }] }
      if (String(sql) === "COMMIT" || String(sql) === "ROLLBACK") resolveDiagnostic()
      return { rows: [] }
    })
    const originalClient = { query: originalQuery, release: vi.fn() }, diagnosticClient = { query: diagnosticQuery, release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValueOnce(originalClient).mockResolvedValueOnce(diagnosticClient) }
    const observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const sql = 'FROM "agent_steps" AS step JOIN "agent_events" AS started later."id" IS DISTINCT FROM $15::text'
    const values = Array.from({ length: 18 }, (_, index) => `private-${index}`)
    values[14] = "private-agenda"
    const loader = observer.wrapLoader(async (wrappedPool: typeof pool, _lease: unknown, _now: unknown,
      options: { onAgendaDiagnostic?: (phase: string) => void }) => {
      const wrappedClient = await wrappedPool.connect()
      await wrappedClient.query(sql, values)
      options.onAgendaDiagnostic?.("step_start")
      throw new Error("committed_agenda_resume_fence_invalid")
    })
    await expect(loader(pool, lease, new Date(), {})).rejects.toThrow("committed_agenda_resume_fence_invalid")
    await diagnosticDone
    expect(report.mock.calls.map(([line]) => line)).toEqual([
      `${prefix}loader entered none`, `${prefix}agenda_predicate threw step_start`,
      `${prefix}loader threw agenda_fence`, `${prefix}agenda_predicate classified window_events`,
    ])
    expect(JSON.stringify(report.mock.calls)).not.toContain("private-agenda")
    expect(JSON.stringify(report.mock.calls)).not.toContain("private-0")
    expect(originalQuery).toHaveBeenCalledTimes(1)
    expect(diagnosticQuery).toHaveBeenCalledWith("BEGIN READ ONLY")
    expect(diagnosticQuery.mock.calls.some(([sql]) => String(sql).includes("WITH step_rows"))).toBe(true)
  })

  it("leaves a valid non-null agenda result and loader outcome untouched", async () => {
    const report = vi.fn(), originalClient = { query: vi.fn<Query>(async () => ({ rows: [{}] })), release: vi.fn() }
    let resolveDiagnostic: () => void = () => {}
    const diagnosticDone = new Promise<void>(resolve => { resolveDiagnostic = resolve })
    const diagnosticClient = { query: vi.fn<Query>(async (sql) => {
      if (String(sql) === "COMMIT" || String(sql) === "ROLLBACK") resolveDiagnostic()
      return { rows: String(sql).includes("WITH step_rows") ? [{ stepFieldsOk: true, startCount: 1, identityOk: true,
        payloadOk: true, profileOk: true, closedOk: true, agendaOrderOk: true, agendaBindingOk: true, causeOk: true }] : [] }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValueOnce(originalClient).mockResolvedValueOnce(diagnosticClient) }
    const observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const sql = 'FROM "agent_steps" AS step JOIN "agent_events" AS started later."id" IS DISTINCT FROM $15::text'
    const values = Array.from({ length: 18 }, () => "private")
    values[14] = "private-agenda"
    const loader = observer.wrapLoader(async (wrappedPool: typeof pool) => {
      const wrappedClient = await wrappedPool.connect()
      return wrappedClient.query(sql, values)
    })
    await expect(loader(pool, lease, new Date(), {})).resolves.toEqual({ rows: [{}] })
    await diagnosticDone
    expect(report.mock.calls.map(([line]) => line)).toEqual([
      `${prefix}loader entered none`, `${prefix}loader returned none`,
    ])
    expect(JSON.stringify(report.mock.calls)).not.toContain("private-agenda")
  })

  it("keeps the original rejection when the independent diagnostic transaction fails", async () => {
    const report = vi.fn(), originalError = new Error("private original failure")
    const originalClient = { query: vi.fn<Query>(async () => ({ rows: [] })), release: vi.fn() }
    let resolveDiagnostic: () => void = () => {}
    const diagnosticDone = new Promise<void>(resolve => { resolveDiagnostic = resolve })
    const diagnosticClient = { query: vi.fn<Query>(async (sql) => {
      if (String(sql).includes("WITH step_rows")) throw new Error("private diagnostic failure")
      if (String(sql) === "ROLLBACK") resolveDiagnostic()
      return { rows: [] }
    }), release: vi.fn() }
    let originalFlowSettled = false, connectCount = 0
    const pool = { connect: vi.fn(async () => {
      connectCount += 1
      if (connectCount === 1) return originalClient
      expect(originalFlowSettled).toBe(true)
      return diagnosticClient
    }) }
    const observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const sql = 'FROM "agent_steps" AS step JOIN "agent_events" AS started later."id" IS DISTINCT FROM $15::text'
    const values = Array.from({ length: 18 }, () => "private")
    values[14] = "private-agenda"
    const loader = observer.wrapLoader(async (wrappedPool: typeof pool) => {
      const wrappedClient = await wrappedPool.connect()
      await wrappedClient.query(sql, values)
      originalFlowSettled = true
      throw originalError
    })
    await expect(loader(pool, lease, new Date(), {})).rejects.toBe(originalError)
    await diagnosticDone
    expect(diagnosticClient.query).toHaveBeenCalledWith("BEGIN READ ONLY")
    expect(diagnosticClient.query).toHaveBeenCalledWith("ROLLBACK")
    expect(report.mock.calls.map(([line]) => line)).toEqual([
      `${prefix}loader entered none`, `${prefix}loader threw other`,
    ])
    expect(JSON.stringify(report.mock.calls)).not.toContain("private")
  })

  it("preserves exact thrown or rejected values and emits only closed error categories", async () => {
    const report = vi.fn(), observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const error = new Error("committed_agenda_resume_fence_invalid")
    const loader = observer.wrapLoader(() => Promise.reject(error))
    const promise = loader({}, lease)
    await expect(promise).rejects.toBe(error)
    expect(report).toHaveBeenCalledWith(`${prefix}loader threw agenda_fence`)
    const stepError = new Error("TurnEngine persistence conflict: pre-agenda Step proof")
    const store = observer.wrapStore({ startStep() { throw stepError } })
    expect(() => store.startStep(input)).toThrow(stepError)
    expect(report).toHaveBeenCalledWith(`${prefix}step_start threw pre_agenda`)
    const missing = new Error("TurnEngine persistence conflict: pre-agenda Step missing")
    expect(() => observer.wrapStore({ startStep() { throw missing } }).startStep(input)).toThrow(missing)
    expect(report).toHaveBeenCalledWith(`${prefix}step_start threw pre_agenda`)
    for (const message of ["root_turn_not_owned", "root_task_fenced"]) {
      const ownerError = new Error(message)
      const ownerRuntime = observer.wrapRuntime({ execute() { throw ownerError } })
      expect(() => ownerRuntime.execute({ lease })).toThrow(ownerError)
      expect(report).toHaveBeenCalledWith(`${prefix}runtime threw owner`)
    }
    const leaseError = Object.assign(new Error("private lease detail"), { code: "lease_lost" })
    expect(() => observer.wrapRuntime({ execute() { throw leaseError } }).execute({ lease })).toThrow(leaseError)
    expect(report).toHaveBeenCalledWith(`${prefix}runtime threw lease`)
    const unknownError = new Error("private user input")
    const runtime = observer.wrapRuntime({ execute() { throw unknownError } })
    try { runtime.execute({ lease }) } catch (caught) { expect(caught).toBe(unknownError) }
    expect(report).toHaveBeenCalledWith(`${prefix}runtime threw other`)
    expect(JSON.stringify(report.mock.calls)).not.toContain("private")
  })

  it("preserves an explicitly supplied receiver for runtime and store calls", async () => {
    const observer = createBoundedAgendaRestartObserver({ ...scope, report: vi.fn() }), receiver = { tag: "explicit" }
    const runtime = { execute: vi.fn(function (this: unknown, ..._args: unknown[]) { return Promise.resolve({ status: "completed" }) }) }
    const store = { startStep: vi.fn(function (this: unknown, ..._args: unknown[]) { return Promise.resolve({ id: "step" }) }) }
    await observer.wrapRuntime(runtime).execute.call(receiver, { lease })
    await observer.wrapStore(store).startStep.call(receiver, input)
    expect(runtime.execute.mock.instances[0]).toBe(receiver)
    expect(store.startStep.mock.instances[0]).toBe(receiver)
  })

  it("preserves the original store receiver through the actual outer proxy and inner bind", async () => {
    const report = vi.fn(), observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const base = { marker: "original", startStep: vi.fn(function (this: { marker: string }, ..._args: unknown[]) {
      return Promise.resolve({ marker: this.marker })
    }) }
    const inner = observer.wrapStore(base)
    const outer = new Proxy(inner, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      return typeof value === "function" ? value.bind(target) : value
    } })
    await expect(outer.startStep(input)).resolves.toEqual({ marker: "original" })
    expect(base.startStep.mock.instances[0]).toBe(base)
    expect(report).toHaveBeenCalledWith(`${prefix}step_start returned none`)
    const explicit = { marker: "explicit" }
    await expect(inner.startStep.call(explicit, input)).resolves.toEqual({ marker: "explicit" })
    expect(base.startStep.mock.instances[1]).toBe(explicit)
  })

  it("returns the original Promise even if observation cannot subscribe", () => {
    const report = vi.fn(), observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const result = Promise.resolve({ status: "completed" })
    Object.defineProperty(result, "then", { value() { throw new Error("private subscription") } })
    const runtime = observer.wrapRuntime({ execute() { return result } })
    expect(runtime.execute({ lease })).toBe(result)
    expect(report.mock.calls.map(([line]) => line)).toEqual([`${prefix}runtime entered none`])
  })

  it("ignores different owners, roots and Steps; reports each exact line at most once", async () => {
    const report = vi.fn(), observer = createBoundedAgendaRestartObserver({ ...scope, report })
    const wrapped = observer.wrapRuntime({ execute: vi.fn(async () => ({ status: "completed" })) })
    await wrapped.execute({ lease: { ...lease, ownerId: "foreign" } })
    const store = observer.wrapStore({ startStep: vi.fn(async () => ({ id: "step" })) })
    await store.startStep({ ...input, owner: { ...owner, rootTaskId: "foreign" } })
    await store.startStep({ ...input, stepId: "other" })
    expect(report).not.toHaveBeenCalled()
    await wrapped.execute({ lease })
    await wrapped.execute({ lease })
    expect(report.mock.calls.map(([line]) => line)).toEqual([`${prefix}runtime entered none`, `${prefix}runtime returned result_completed`])
  })

  it("never changes execution when the observer throws and classifies waiting, interrupted and unknown results", async () => {
    const report = vi.fn(() => { throw new Error("private") }), observer = createBoundedAgendaRestartObserver({ ...scope, report })
    for (const [status, label] of [["waiting_for_user", "result_waiting"], ["interrupted", "result_interrupted"], ["private", "result_other"]]) {
      const runtime = observer.wrapRuntime({ execute: vi.fn(async () => ({ status })) })
      await expect(runtime.execute({ lease })).resolves.toEqual({ status })
      expect(report).toHaveBeenCalledWith(`${prefix}runtime returned ${label}`)
    }
  })
})

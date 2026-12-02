import type { Prisma } from "@prisma/client"
import { buildAgentSourceMaterialFenceKey } from "@jobcopilot/shared"
import type { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { prepareCompletedFillStopWitness } from "./application-task-full-loop.completed-fill-stop-witness"

const route = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock("@/app/api/agent/sessions/[id]/route", () => ({ GET: route.get }))
vi.mock("@/app/api/agent/application-tasks/submission-stop/route", () => ({ POST: route.post }))

const ownerToken = "synthetic-owner-auth"
const opaqueTarget = "ast1_" + "a".repeat(64)
const scope = Object.freeze({
  userId: "synthetic-owner", sessionId: "synthetic-session", fillTurnId: "original-fill",
  applicationTaskId: "synthetic-task", jobId: "synthetic-job", workerTaskId: "exact-worker-job",
})
const workerApplicationName = "guarded-stop-run-worker"
const webApplicationName = "guarded-stop-run-web"
const lockProof = { guarded: true, holders: 1, workers: 1, waiters: 1, blocked: true }
const task = { id: scope.applicationTaskId, status: "filling", checkpoint: "submission_request_started", submissionStopTarget: opaqueTarget }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function session(tasks: object[] = [task], id: string = scope.sessionId) {
  return Response.json({ session: { id, applicationTasks: tasks } })
}

function outcome(value: string, status = 200) {
  return Response.json({ outcome: value }, { status })
}

function fixture(hash = "1311768467463790320") {
  const controller = new AbortController()
  const assertGuarded = vi.fn()
  const inspectScope = vi.fn<() => Promise<Array<{ hash: string | null }>>>().mockResolvedValue([{ hash }])
  const observeLock = vi.fn<() => Promise<unknown[]>>().mockResolvedValue([lockProof])
  const $queryRaw = vi.fn(async (sql: Prisma.Sql) => {
    if (sql.text.includes("hashtextextended")) return inspectScope()
    if (sql.text.includes("pg_blocking_pids")) return observeLock()
    throw new Error("unexpected observation")
  })
  const observer = { $queryRaw } as unknown as Parameters<typeof prepareCompletedFillStopWitness>[0]["observer"]
  const options = { assertGuarded, observer, scope, ownerToken, signal: controller.signal }
  const release = vi.fn<() => boolean | Promise<boolean>>().mockReturnValue(true)
  const abort = vi.fn()
  return {
    controller, assertGuarded, observeLock, inspectScope, $queryRaw, options, release, abort,
    prepare: () => prepareCompletedFillStopWitness(options),
    stopFirst: { order: "stop-first", release, abort } as const,
    grantFirst: { order: "grant-first", workerApplicationName, webApplicationName, release, abort } as const,
  }
}

beforeEach(() => {
  route.get.mockReset().mockImplementation(async () => session())
  route.post.mockReset().mockImplementation(async () => outcome("stop_requested"))
})

describe("guarded authenticated Stop target", () => {
  it("uses the owner Session GET and one canonical POST before releasing arm", async () => {
    const test = fixture()
    const trace: string[] = []
    const posted = deferred<Response>()
    const started = deferred<void>()
    let postRequest: NextRequest | undefined
    route.post.mockImplementationOnce((request: NextRequest) => {
      trace.push("post")
      postRequest = request
      started.resolve(undefined)
      return posted.promise
    })
    test.release.mockImplementation(() => { trace.push("arm-released"); return true })

    const witness = await test.prepare()
    const [getRequest, context] = route.get.mock.calls[0]!
    expect(getRequest.method).toBe("GET")
    expect(new URL(getRequest.url).pathname).toBe(`/api/agent/sessions/${scope.sessionId}`)
    expect(getRequest.headers.get("authorization")).toBe(`Bearer ${ownerToken}`)
    await expect(context.params).resolves.toEqual({ id: scope.sessionId })
    expect(test.inspectScope).toHaveBeenCalledTimes(2)
    const scopeQuery = test.$queryRaw.mock.calls[0]![0]
    expect(scopeQuery.text).toContain('"fillTurnId"')
    expect(scopeQuery.text).toContain('"fillTurnSessionId"')
    expect(scopeQuery.text).toContain('"fillTurnUserId"')
    expect(scopeQuery.text).toContain('"workerTaskId"')
    expect(scopeQuery.text).toContain("current_database()")
    expect(scopeQuery.values).toContain(buildAgentSourceMaterialFenceKey(scope.userId))
    expect(scopeQuery.values).toContain(scope.fillTurnId)
    expect(Object.keys(witness)).toEqual(["run"])
    expect(route.post).not.toHaveBeenCalled()

    const running = witness.run(test.stopFirst)
    await started.promise
    expect(postRequest?.method).toBe("POST")
    expect(new URL(postRequest!.url).pathname).toBe("/api/agent/application-tasks/submission-stop")
    expect(new URL(postRequest!.url).search).toBe("")
    expect(postRequest?.headers.get("authorization")).toBe(`Bearer ${ownerToken}`)
    await expect(postRequest!.json()).resolves.toEqual({
      sessionId: scope.sessionId, applicationTaskId: scope.applicationTaskId, expectedAttemptTarget: opaqueTarget,
    })
    expect(test.release).not.toHaveBeenCalled()
    posted.resolve(outcome("stop_requested"))
    await expect(running).resolves.toEqual({ outcome: "stop_requested", waitedForWorker: false })
    expect(trace).toEqual(["post", "arm-released"])
    expect(test.observeLock).not.toHaveBeenCalled()
    await expect(witness.run(test.stopFirst)).rejects.toThrow("completed_fill_stop_witness_already_used")
    expect(route.post).toHaveBeenCalledOnce()
  })

  it("refuses a failed full-loop guard before routes or observer work", async () => {
    const test = fixture()
    test.assertGuarded.mockImplementation(() => { throw new Error("connection details") })
    await expect(test.prepare()).rejects.toThrow(/^completed_fill_stop_witness_target_unavailable$/)
    expect(test.$queryRaw).not.toHaveBeenCalled()
    expect(route.get).not.toHaveBeenCalled()
    expect(route.post).not.toHaveBeenCalled()
  })

  it.each([
    () => session([{ ...task, submissionStopTarget: undefined }]),
    () => session([task, task]),
    () => session([task], "another-session"),
    () => session([{ ...task, checkpoint: "browser_active" }]),
    () => outcome("private error payload", 403),
  ])("rejects unavailable, ambiguous or non-armed Session projections %#", async response => {
    const test = fixture()
    route.get.mockImplementationOnce(async () => response())
    await expect(test.prepare()).rejects.toThrow(/^completed_fill_stop_witness_target_unavailable$/)
    expect(route.post).not.toHaveBeenCalled()
  })

  it("refuses drift in the original Fill binding around the GET", async () => {
    const test = fixture()
    test.inspectScope.mockResolvedValueOnce([{ hash: "1" }]).mockResolvedValueOnce([{ hash: null }])
    await expect(test.prepare()).rejects.toThrow(/^completed_fill_stop_witness_scope_unavailable$/)
    expect(route.get).toHaveBeenCalledOnce()
    expect(route.post).not.toHaveBeenCalled()
  })

  it("keeps a non-Stop response from releasing the arm barrier", async () => {
    const test = fixture()
    route.post.mockImplementationOnce(async () => outcome("submitted"))
    const witness = await test.prepare()
    await expect(witness.run(test.stopFirst)).rejects.toThrow(/^completed_fill_stop_witness_unexpected_outcome$/)
    expect(test.release).not.toHaveBeenCalled()
    expect(test.abort).toHaveBeenCalledOnce()
  })
})

describe("guarded grant-first lock order", () => {
  it.each([
    ["1311768467463790320", "305419896", "2596069104"],
    ["-1", "4294967295", "4294967295"],
    ["-9223372036854775808", "2147483648", "0"],
  ])("uses the exact PostgreSQL bigint lock words and releases only after the Web wait is proved %#", async (hash, high, low) => {
    const test = fixture(hash)
    const posted = deferred<Response>()
    const trace: string[] = []
    route.post.mockImplementationOnce(() => { trace.push("post"); return posted.promise })
    test.observeLock.mockImplementationOnce(async () => { trace.push("lock"); return [lockProof] })
    test.release.mockImplementationOnce(() => { trace.push("ack-released"); posted.resolve(outcome("too_late")); return true })
    const witness = await test.prepare()
    await expect(witness.run(test.grantFirst)).resolves.toEqual({ outcome: "too_late", waitedForWorker: true })
    expect(trace).toEqual(["post", "lock", "ack-released"])
    const lockQuery = test.$queryRaw.mock.calls[2]![0]
    expect(lockQuery.text).toContain("pg_catalog.pg_locks")
    expect(lockQuery.text).toContain("pg_catalog.pg_stat_activity")
    expect(lockQuery.text).toContain("l.granted AND l.mode = 'ExclusiveLock' AND l.objsubid = 1")
    expect(lockQuery.text).toContain("l.classid::bigint")
    expect(lockQuery.text).toContain("l.objid::bigint")
    expect(lockQuery.text).toContain("JOIN db ON a.datid = db.oid")
    expect(lockQuery.text).toContain("a.state = 'idle in transaction'")
    expect(lockQuery.text).toContain("a.wait_event_type = 'Lock'")
    expect(lockQuery.text).toContain("pg_catalog.pg_blocking_pids(p.pid) = ARRAY[w.pid]::int[]")
    expect(lockQuery.values).toEqual([
      "applymate_agent_brain_ci", high, low, workerApplicationName,
      'SELECT "id", "taskId", "type", "actor", "body", "data" FROM "application_task_events" WHERE "id" = ANY($1::text[]) ORDER BY "id" ASC FOR UPDATE',
      webApplicationName, 'SELECT "id" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 AND "status" NOT IN (\'aborted\', \'archived\') FOR UPDATE',
    ])
  })

  it.each([
    { rows: [{ ...lockProof, holders: 2 }] },
    { rows: [{ ...lockProof, waiters: 2 }] },
    { rows: [{ ...lockProof, guarded: false }] },
    { rows: [{ ...lockProof, workers: 2 }] },
    { rows: [lockProof, lockProof] },
  ])("refuses ambiguous or unguarded proof and joins the pending POST after abort %#", async ({ rows }) => {
    const test = fixture()
    const pending = deferred<Response>()
    const abortStarted = deferred<void>()
    const finished = vi.fn()
    let postRequest: NextRequest | undefined
    route.post.mockImplementationOnce((request: NextRequest) => { postRequest = request; return pending.promise })
    test.observeLock.mockResolvedValueOnce(rows)
    test.abort.mockImplementationOnce(() => abortStarted.resolve(undefined))
    const witness = await test.prepare()
    const running = witness.run(test.grantFirst)
    void running.then(finished, finished)

    await abortStarted.promise
    expect(postRequest?.signal.aborted).toBe(true)
    expect(test.release).not.toHaveBeenCalled()
    expect(finished).not.toHaveBeenCalled()
    pending.resolve(outcome("uncertain", 503))
    await expect(running).rejects.toThrow(/^completed_fill_stop_witness_lock_observation_unavailable$/)
    expect(finished).toHaveBeenCalledOnce()
  })

  it("cancels the held operation and joins POST if the sole-blocker proof stays absent", async () => {
    const test = fixture()
    const pending = deferred<Response>()
    const observed = deferred<void>()
    const abortStarted = deferred<void>()
    route.post.mockImplementationOnce(() => pending.promise)
    test.observeLock.mockImplementationOnce(async () => {
      observed.resolve(undefined)
      return [{ ...lockProof, blocked: false }]
    })
    test.abort.mockImplementationOnce(() => abortStarted.resolve(undefined))
    const witness = await test.prepare()
    const running = witness.run(test.grantFirst)
    await observed.promise
    test.controller.abort()
    await abortStarted.promise
    expect(test.release).not.toHaveBeenCalled()
    pending.resolve(outcome("uncertain", 503))
    await expect(running).rejects.toThrow(/^completed_fill_stop_witness_/)
  })

  it("does not accept an observed lock after the POST has already finished", async () => {
    const test = fixture()
    route.post.mockImplementationOnce(async () => outcome("too_late"))
    test.observeLock.mockImplementationOnce(async () => [lockProof])
    const witness = await test.prepare()
    await expect(witness.run(test.grantFirst)).rejects.toThrow(/^completed_fill_stop_witness_post_finished_before_lock$/)
    expect(test.release).not.toHaveBeenCalled()
    expect(test.abort).toHaveBeenCalledOnce()
  })

  it("rejects shared connection tags before POST", async () => {
    const test = fixture()
    const witness = await test.prepare()
    await expect(witness.run({ ...test.grantFirst, webApplicationName: workerApplicationName }))
      .rejects.toThrow(/^completed_fill_stop_witness_order_unavailable$/)
    expect(route.post).not.toHaveBeenCalled()
    expect(test.observeLock).not.toHaveBeenCalled()
    expect(test.release).not.toHaveBeenCalled()
  })
})

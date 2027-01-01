import { describe, expect, it, vi } from "vitest"
// @ts-expect-error The approved test-only MJS fixture intentionally has no public TypeScript declaration.
import { createSettledMultipartFixtureSupport } from "./application-task-full-loop.multipart-settled.fixture-support.mjs"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "../runtime/subagents/task-graph-final-summary-binding.js"

const scope = Object.freeze({ userId: "user-a", sessionId: "session-a", jobId: "job-a", fillTurnId: "turn-a", applicationTaskId: "task-a",
  rootTaskId: "root-a", approvalId: "approval-a", constraintHash: "a".repeat(64), workerTaskId: "worker-task-a" })
const submitIdentity = Object.freeze({ userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId,
  fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId, approvalId: scope.approvalId, constraintHash: scope.constraintHash })
const submitStart = (executionId = "11111111-1111-4111-8111-111111111111") => Object.freeze({ ...submitIdentity,
  turnId: scope.fillTurnId, workerTaskId: scope.workerTaskId, executionId })
const withoutField = (value: Record<string, unknown>, field: string) => Object.fromEntries(
  Object.entries(value).filter(([key]) => key !== field),
)

describe("settled multipart test-only fixture barrier", () => {
  it("wraps terminal graph checks and emits only fixed binding-consistency booleans", async () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit), binding = {
      rootTaskId: scope.rootTaskId, graphItemId: "private-graph-item", graphRevision: 7,
      members: [{ nodeIndex: 0, nodeKey: "private-node", taskId: "private-filler-task", templateId: "application_filler", role: "application_filler",
        taskType: "application_fill_for_review", taskStatus: "completed", kind: "business" }],
      summary: { graphRevision: 7, counts: {}, discoveredJobs: [], analyzedJobs: [], prepareResults: [], artifactReferences: [], reviewOutcomes: [], taskOutcomes: [] },
    }
    const rootTaskStore = { checkCompletion: vi.fn(async (_input: unknown) => ({ ok: true, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding })) }
    const client = { query: vi.fn(async (..._args: unknown[]) => ({ rows: [{}], rowCount: 1 })) }, pool = { connect: vi.fn(async () => client) }
    const runtimeFactory = fixture.wrapRuntimeFactory(async (_pool: typeof pool,
      options: { rootTaskStore: typeof rootTaskStore }) => ({ execute: async (input: {
        lease: { userId: string; sessionId: string; turnId: string }; signal: AbortSignal
      }) => {
      const connected = await _pool.connect()
      await connected.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      await connected.query('SELECT turn."id", turn."status", turn."finalResponse" FROM "agent_turns" AS turn WHERE turn."id"=$1 AND turn."sessionId"=$2 FOR UPDATE', [scope.fillTurnId, scope.sessionId])
      const proofHint = 'SELECT "id", "userId", "jobId", "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId" FROM "application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "fillTurnId"=$4'
      await connected.query(proofHint, [scope.applicationTaskId, scope.userId, scope.sessionId, scope.fillTurnId])
      await connected.query(proofHint, [scope.applicationTaskId, scope.userId, scope.sessionId, scope.fillTurnId])
      await options.rootTaskStore.checkCompletion({ lease: input.lease, rootTaskId: scope.rootTaskId, taskGraphVerification: true,
        nativeVerificationPassed: false, requireTaskGraph: true })
      await options.rootTaskStore.checkCompletion({ lease: input.lease, rootTaskId: scope.rootTaskId, client: connected,
        terminalAdmission: {}, taskGraphVerification: true, nativeVerificationPassed: false, requireTaskGraph: true })
      throw Object.assign(new Error("TurnEngine persistence conflict: selected-job finalization approved_application_fill_settled_unverified"), {
        name: "TurnEnginePersistenceConflict", stack: "Error\n at commit (C:\\repo\\apps\\worker\\src\\runtime\\turns\\turn-engine-terminal-transaction.ts:10:1)",
      })
    } }))
    const runtime = await runtimeFactory(pool, { rootTaskStore })
    fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])
    fixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])
    await expect(runtime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId }, signal: new AbortController().signal })).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    const line = emit.mock.calls.map(call => call[0]).find(value => String(value).startsWith("REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC "))
    expect(line).toBe("REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=true bindingsSame=true")
    expect(String(line)).not.toContain("private-filler-task")
    expect(String(line)).not.toContain(scope.fillTurnId)
    expect(String(line)).not.toContain("private-graph-item")
    expect(rootTaskStore.checkCompletion).toHaveBeenCalledTimes(2)
  })

  it("distinguishes a changed full binding from an unchanged filler projection", async () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit), binding = {
      rootTaskId: scope.rootTaskId, graphItemId: "private-graph-item", graphRevision: 7,
      members: [{ nodeIndex: 0, nodeKey: "private-node", taskId: "private-filler-task", templateId: "application_filler", role: "application_filler",
        taskType: "application_fill_for_review", taskStatus: "completed", kind: "business" }],
      summary: { graphRevision: 7, counts: {}, discoveredJobs: [], analyzedJobs: [], prepareResults: [], artifactReferences: [], reviewOutcomes: [], taskOutcomes: [] },
    }
    const latest = { ...binding, graphRevision: 8, summary: { ...binding.summary, graphRevision: 8 } }
    const rootTaskStore = { checkCompletion: vi.fn(async (input: { client?: unknown; [key: string]: unknown }) => ({ ok: true,
      [TASK_GRAPH_FINAL_SUMMARY_BINDING]: input.client ? latest : binding })) }
    const client = { query: vi.fn(async (..._args: unknown[]) => ({ rows: [{}], rowCount: 1 })) }, pool = { connect: vi.fn(async () => client) }
    const runtimeFactory = fixture.wrapRuntimeFactory(async (_pool: typeof pool,
      options: { rootTaskStore: typeof rootTaskStore }) => ({ execute: async (input: {
        lease: { userId: string; sessionId: string; turnId: string }; signal: AbortSignal
      }) => {
      const connected = await _pool.connect()
      await connected.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      await connected.query('SELECT turn."id", turn."status", turn."finalResponse" FROM "agent_turns" AS turn WHERE turn."id"=$1 AND turn."sessionId"=$2 FOR UPDATE', [scope.fillTurnId, scope.sessionId])
      const proofHint = 'SELECT "id", "userId", "jobId", "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId" FROM "application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "fillTurnId"=$4'
      await connected.query(proofHint, [scope.applicationTaskId, scope.userId, scope.sessionId, scope.fillTurnId])
      await connected.query(proofHint, [scope.applicationTaskId, scope.userId, scope.sessionId, scope.fillTurnId])
      await options.rootTaskStore.checkCompletion({ lease: input.lease, rootTaskId: scope.rootTaskId, taskGraphVerification: true,
        nativeVerificationPassed: false, requireTaskGraph: true })
      await options.rootTaskStore.checkCompletion({ lease: input.lease, rootTaskId: scope.rootTaskId, client: connected,
        terminalAdmission: {}, taskGraphVerification: true, nativeVerificationPassed: false, requireTaskGraph: true })
      throw Object.assign(new Error("TurnEngine persistence conflict: selected-job finalization approved_application_fill_settled_unverified"), {
        name: "TurnEnginePersistenceConflict", stack: "Error\n at commit (C:\\repo\\apps\\worker\\src\\runtime\\turns\\turn-engine-terminal-transaction.ts:10:1)",
      })
    } }))
    const runtime = await runtimeFactory(pool, { rootTaskStore })
    fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])
    fixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])
    await expect(runtime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId }, signal: new AbortController().signal }))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    const line = emit.mock.calls.map(call => call[0]).find(value => String(value).startsWith("REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC "))
    expect(line).toBe("REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC completionCheck=filler_projection_match proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=true bindingComparisonAvailable=true bindingsSame=false")
    expect(String(line)).not.toContain("private-filler-task")
    expect(String(line)).not.toContain("private-graph-item")
    expect(rootTaskStore.checkCompletion).toHaveBeenCalledTimes(2)
  })

  it("keeps the initial binding visible when terminal completion is denied before latest recheck", async () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit), binding = {
      rootTaskId: scope.rootTaskId, graphItemId: "private-graph-item", graphRevision: 7,
      members: [{ nodeIndex: 0, nodeKey: "private-node", taskId: "private-filler-task", templateId: "application_filler", role: "application_filler",
        taskType: "application_fill_for_review", taskStatus: "completed", kind: "business" }],
      summary: { graphRevision: 7, counts: {}, discoveredJobs: [], analyzedJobs: [], prepareResults: [], artifactReferences: [], reviewOutcomes: [], taskOutcomes: [] },
    }
    const rootTaskStore = { checkCompletion: vi.fn(async (_input: Record<string, unknown>) => ({ ok: true,
      [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding })) }
    const client = { query: vi.fn(async (..._args: unknown[]) => ({ rows: [{}], rowCount: 1 })) }, pool = { connect: vi.fn(async () => client) }
    const runtimeFactory = fixture.wrapRuntimeFactory(async (_pool: typeof pool,
      options: { rootTaskStore: typeof rootTaskStore }) => ({ execute: async (input: {
        lease: { userId: string; sessionId: string; turnId: string }; signal: AbortSignal
      }) => {
      const connected = await _pool.connect()
      await connected.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      await connected.query('SELECT turn."id", turn."status", turn."finalResponse" FROM "agent_turns" AS turn WHERE turn."id"=$1 AND turn."sessionId"=$2 FOR UPDATE', [scope.fillTurnId, scope.sessionId])
      const proofHint = 'SELECT "id", "userId", "jobId", "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId" FROM "application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "fillTurnId"=$4'
      await connected.query(proofHint, [scope.applicationTaskId, scope.userId, scope.sessionId, scope.fillTurnId])
      await connected.query(proofHint, [scope.applicationTaskId, scope.userId, scope.sessionId, scope.fillTurnId])
      await options.rootTaskStore.checkCompletion({ lease: input.lease, rootTaskId: scope.rootTaskId, taskGraphVerification: true,
        nativeVerificationPassed: false, requireTaskGraph: true })
      throw Object.assign(new Error("TurnEngine persistence conflict: selected-job finalization approved_application_fill_settled_unverified"), {
        name: "TurnEnginePersistenceConflict", stack: "Error\n at commit (C:\\repo\\apps\\worker\\src\\runtime\\turns\\turn-engine-terminal-transaction.ts:10:1)",
      })
    } }))
    const runtime = await runtimeFactory(pool, { rootTaskStore })
    fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])
    fixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])
    await expect(runtime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId }, signal: new AbortController().signal }))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    const line = emit.mock.calls.map(call => call[0]).find(value => String(value).startsWith("REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC "))
    expect(line).toBe("REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC completionCheck=none proofHints=2 signalAborted=false initialBindingPresent=true latestBindingPresent=false bindingComparisonAvailable=false bindingsSame=false")
    expect(String(line)).not.toContain("private-filler-task")
    expect(String(line)).not.toContain("private-graph-item")
    expect(rootTaskStore.checkCompletion).toHaveBeenCalledTimes(1)
  })

  it("arms transport only for the exact closed synthetic scope", () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart {}"])).toBe(false)
    expect(fixture.transportArmed).toBe(false)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])).toBe(true)
    expect(fixture.matchesScope(scope.userId, scope.sessionId, scope.fillTurnId)).toBe(true)
    expect(fixture.matchesScope(scope.userId, "foreign-session", scope.fillTurnId)).toBe(false)
    expect(fixture.matchesScope(scope.userId, scope.sessionId, "foreign-turn")).toBe(false)
    expect(fixture.matchesSubmitScope(submitStart())).toBe(true)
    expect(fixture.matchesSubmitScope(submitStart())).toBe(true)
    expect(fixture.matchesSubmitScope(scope)).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), rootTaskId: scope.rootTaskId })).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), userId: "foreign-user" })).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), sessionId: "foreign-session" })).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), fillTurnId: "foreign-fill-turn" })).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), jobId: "foreign-job" })).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), applicationTaskId: "foreign-task" })).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), approvalId: "foreign-approval" })).toBe(false)
    expect(fixture.matchesSubmitScope(withoutField(submitStart(), "constraintHash"))).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), constraintHash: "b".repeat(64) })).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), workerTaskId: "foreign-worker-task" })).toBe(false)
    expect(fixture.matchesSubmitScope(withoutField(submitStart(), "workerTaskId"))).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), turnId: "foreign-turn" })).toBe(false)
    expect(fixture.matchesSubmitScope(withoutField(submitStart(), "turnId"))).toBe(false)
    expect(emit).toHaveBeenCalledExactlyOnceWith("REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED")
  })

  it("rejects an invalid constraint hash in the closed arm scope", () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify({ ...scope, constraintHash: "invalid" })])).toBe(false)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(withoutField(scope, "constraintHash"))])).toBe(false)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(withoutField(scope, "workerTaskId"))])).toBe(false)
    expect(fixture.transportArmed).toBe(false)
    expect(emit).not.toHaveBeenCalled()
  })

  it("rejects missing or malformed execution ids and binds the first accepted id privately", () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])).toBe(true)
    const missingExecution = withoutField(submitStart(), "executionId")
    expect(fixture.matchesSubmitScope(missingExecution)).toBe(false)
    expect(fixture.matchesSubmitScope({ ...submitStart(), executionId: "malformed" })).toBe(false)
    expect(fixture.matchesSubmitScope(submitStart("22222222-2222-4222-8222-222222222222"))).toBe(true)
    expect(fixture.matchesSubmitScope(submitStart("33333333-3333-4333-8333-333333333333"))).toBe(false)
    expect(emit).toHaveBeenCalledExactlyOnceWith("REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED")
  })

  it("reports fixed special-claim, candidate-guard, and ordinary-fallback phases without SQL or identities", async () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit)
    const client = { query: vi.fn(async (...args: unknown[]) => {
      const sql = String(args[0] ?? "")
      if (sql.includes('SELECT session."userId" FROM "agent_sessions" AS session\n      JOIN')) return { rows: [{ userId: "private-user" }], rowCount: 1 }
      if (sql.includes('EXISTS (SELECT 1 FROM "agent_turns" AS turn')) return { rows: [{ userId: "private-user" }], rowCount: 1 }
      if (sql.includes('SELECT "id" FROM "application_tasks"')) return { rows: [{ id: "private-task" }], rowCount: 1 }
      if (sql.startsWith('UPDATE "agent_turns"')) return { rows: [], rowCount: 0 }
      return { rows: [], rowCount: 0 }
    }) }
    const pool = { connect: vi.fn(async () => client) }
    await fixture.wrapRuntimeFactory(async () => ({ execute: vi.fn() }))(pool, {})
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])).toBe(true)
    expect(fixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])).toBe(true)
    const connected = await pool.connect()
    await connected.query("BEGIN")
    await connected.query(`SELECT session."userId", turn."rootTaskId" FROM "agent_sessions" AS session
      JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" WHERE session."id"=$1 AND turn."id"=$2`, [scope.sessionId, scope.fillTurnId])
    await connected.query("ROLLBACK")
    await connected.query("BEGIN")
    await connected.query(`SELECT session."userId" FROM "agent_sessions" AS session
      JOIN "agent_turns" AS turn ON turn."sessionId"=session."id" WHERE session."id"=$1 AND turn."id"=$2`, [scope.sessionId, scope.fillTurnId])
    await connected.query(`SELECT "id" FROM "application_tasks" WHERE "fillTurnId"=$1 LIMIT 2`, [scope.fillTurnId])
    await connected.query("COMMIT")
    await connected.query("BEGIN")
    await connected.query(`SELECT session."userId" FROM "agent_sessions" AS session
      WHERE session."id"=$1 AND EXISTS (SELECT 1 FROM "agent_turns" AS turn
        WHERE turn."id"=$2 AND turn."sessionId"=session."id") FOR UPDATE`, [scope.sessionId, scope.fillTurnId])
    await connected.query(`UPDATE "agent_turns" SET "status" = 'in_progress' WHERE "id"=$1 AND "sessionId"=$2`, [scope.fillTurnId, scope.sessionId])
    await connected.query("COMMIT")
    expect(fixture.releaseFromCommands(["report-reviewed-settled-admission"])).toBe(true)
    const line = emit.mock.calls.map(call => call[0]).find(value => value.startsWith("REVIEWED_MULTIPART_ADMISSION_TRACE "))
    expect(line).toContain("special_owner=zero,1")
    expect(line).toContain("special_rollback=ok,1")
    expect(line).toContain("candidate_owner=one,1")
    expect(line).toContain("candidate_task_link=one,1")
    expect(line).toContain("candidate_commit=ok,1")
    expect(line).toContain("ordinary_session_lock=one,1")
    expect(line).toContain("ordinary_turn_update=zero,1")
    expect(line).toContain("ordinary_commit=ok,1")
    expect(line).not.toContain(scope.sessionId)
    expect(line).not.toContain(scope.fillTurnId)
    expect(line).not.toContain("private-user")
    expect(line).not.toContain("SELECT")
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
      "REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED", "REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_COMPLETED",
      "REVIEWED_MULTIPART_TERMINAL_COMMITTED_ACK_HELD", "REVIEWED_MULTIPART_TERMINAL_ACK_RELEASED",
    ])
  })

  it("reports only bounded runtime outcome categories without changing result or thrown error", async () => {
    const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit), result = { status: "waiting_for_user" }
    fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])
    fixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])
    const runtime = await fixture.wrapRuntimeFactory(async () => ({ execute: vi.fn(async () => result) }))({}, {})
    await expect(runtime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId } })).resolves.toBe(result)
    expect(emit.mock.calls.map(call => call[0])).toEqual([
      "REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED", "REVIEWED_MULTIPART_TERMINAL_BARRIER_ARMED",
      "REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED", "REVIEWED_MULTIPART_TERMINAL_RUNTIME_RETURNED_OTHER",
    ])

    const thrownEmit = vi.fn(), thrownFixture = createSettledMultipartFixtureSupport(thrownEmit)
    const error = Object.assign(new Error("private runtime detail"), { code: "lease_lost",
      stack: "Error: private runtime detail\n    at execute (C:\\repo\\apps\\worker\\src\\runtime\\turn-queue-admission.ts:104:1)" })
    thrownFixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])
    thrownFixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])
    const throwingRuntime = await thrownFixture.wrapRuntimeFactory(async () => ({ execute: vi.fn(async () => { throw error }) }))({}, {})
    await expect(throwingRuntime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId } })).rejects.toBe(error)
    expect(thrownEmit.mock.calls.map(call => call[0])).toEqual([
      "REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED", "REVIEWED_MULTIPART_TERMINAL_BARRIER_ARMED",
      "REVIEWED_MULTIPART_TERMINAL_RUNTIME_EXECUTE_ENTERED",
      "REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROWN",
      "REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROW_DIAGNOSTIC stage=turn-queue-admission cause=lease_lost",
    ])
    const unknownEmit = vi.fn(), unknownFixture = createSettledMultipartFixtureSupport(unknownEmit)
    const unknownError = Object.assign(new Error("private runtime detail"), { code: "private-provider-code",
      stack: "Error: private runtime detail\n    at execute (C:\\repo\\apps\\worker\\src\\runtime\\unlisted-module.ts:8:1)" })
    unknownFixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])
    unknownFixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])
    const unknownRuntime = await unknownFixture.wrapRuntimeFactory(async () => ({ execute: vi.fn(async () => { throw unknownError }) }))({}, {})
    await expect(unknownRuntime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId } })).rejects.toBe(unknownError)
    expect(unknownEmit.mock.calls.at(-2)?.[0]).toBe("REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROWN")
    expect(unknownEmit.mock.calls.at(-1)?.[0]).toBe("REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROW_DIAGNOSTIC stage=other cause=other")
    const emitted = unknownEmit.mock.calls.map(call => String(call[0])).join(" ")
    expect(emitted).not.toContain("private runtime detail")
    expect(emitted).not.toContain("private-provider-code")
    expect(emitted).not.toContain(scope.sessionId)
    expect(emitted).not.toContain(scope.fillTurnId)
  })

  it("maps only closed persistence-conflict resources to sanitized categories", async () => {
    const cases = [
      ["selected-job finalization private-blocker-id", "selected_job_finalization"],
      ["root task private-root-id fence", "root_task_fence"],
      ["root task private-root-id completion", "root_completion_cas"],
      ["turn private-turn-id completion", "turn_completion_cas"],
      ["terminal objective history private-turn-id", "terminal_history"],
      ["event outbox private-key identity", "event_outbox_identity"],
      ["private unknown resource private-id", "unclassified"],
    ] as const
    for (const [resource, category] of cases) {
      const emit = vi.fn(), fixture = createSettledMultipartFixtureSupport(emit)
      fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])
      fixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])
      const message = `TurnEngine persistence conflict: ${resource}`
      const error = Object.assign(new Error(message), { name: "TurnEnginePersistenceConflict",
        stack: `${message}\n    at conflict (/repo/apps/worker/src/runtime/turns/turn-engine-terminal-transaction.ts:10:1)` })
      const runtime = await fixture.wrapRuntimeFactory(async () => ({ execute: vi.fn(async () => { throw error }) }))({}, {})
      await expect(runtime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId } })).rejects.toBe(error)
      const diagnostic = emit.mock.calls.map(([value]) => String(value))
        .find(value => value.startsWith("REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROW_DIAGNOSTIC "))
      expect(diagnostic).toBe(`REVIEWED_MULTIPART_TERMINAL_RUNTIME_THROW_DIAGNOSTIC stage=turn-engine-terminal-transaction cause=persistence_conflict conflict=${category}`)
      expect(emit.mock.calls.map(([value]) => String(value)).some(value => value.startsWith("REVIEWED_MULTIPART_TERMINAL_GUARD_DIAGNOSTIC "))).toBe(false)
      expect(String(diagnostic)).not.toContain(resource)
      expect(String(diagnostic)).not.toContain(message)
      expect(String(diagnostic)).not.toContain(scope.sessionId)
      expect(String(diagnostic)).not.toContain(scope.fillTurnId)
    }
  })

  it("does not hold a completed result for a foreign lease and ignores diagnostic sink failures", async () => {
    const emit = vi.fn((_code: string) => { throw new Error("diagnostic sink failure") }), fixture = createSettledMultipartFixtureSupport(emit)
    expect(fixture.armFromCommands(["arm-reviewed-settled-multipart " + JSON.stringify(scope)])).toBe(true)
    expect(fixture.armTerminalFromCommands(["arm-reviewed-settled-terminal " + scope.fillTurnId])).toBe(true)
    const result = { status: "completed" }, execute = vi.fn(async () => result)
    const runtime = await fixture.wrapRuntimeFactory(async () => ({ execute }))({}, {})
    await expect(runtime.execute({ lease: { userId: scope.userId, sessionId: scope.sessionId, turnId: "foreign-turn" } })).resolves.toBe(result)
    expect(execute).toHaveBeenCalledOnce()
    expect(emit.mock.calls.map(call => call[0])).toEqual([
      "REVIEWED_MULTIPART_SETTLED_TRANSPORT_ARMED", "REVIEWED_MULTIPART_TERMINAL_BARRIER_ARMED",
      "REVIEWED_MULTIPART_TERMINAL_RUNTIME_SCOPE_MISMATCH",
    ])
  })
})

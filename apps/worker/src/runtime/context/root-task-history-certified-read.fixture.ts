import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Pool } from "pg"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import type { TurnLease } from "../turns/lease.js"

const PLAN_CALL = "certified-history-plan"
const WAIT_CALL = "certified-history-wait"

/** Construct only from the uniquely paired, model-visible search result. */
export function buildCertifiedHistoryScoutResult(request: Pick<HarnessModelRequest, "messages">): string {
  const parts = request.messages.flatMap(message => message.content.map(part => ({ role: message.role, part })))
  const calls = parts.filter(({ part }) => part.type === "tool_use" && part.id === "certified-history-search")
  const results = parts.filter(({ part }) => part.type === "tool_result" && part.toolUseId === "certified-history-search")
  const call = calls[0], found = results[0]
  if (calls.length !== 1 || results.length !== 1 || call?.role !== "assistant" || call.part.type !== "tool_use"
    || call.part.name !== "jobs.search" || !isDeepStrictEqual(call.part.input, { target: "Software Engineer", location: "Dublin", limit: 10 })
    || !found || found.role !== "tool" || found.part.type !== "tool_result" || found.part.isError === true
    || typeof found.part.content !== "string" || parts.indexOf(found) <= parts.indexOf(call)) throw new Error("certified_history_search_unavailable")
  let value: unknown
  try { value = JSON.parse(found.part.content) as unknown } catch { throw new Error("certified_history_search_unavailable") }
  const jobs = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).jobs : null
  const job = Array.isArray(jobs) && jobs.length === 1 && jobs[0] && typeof jobs[0] === "object" && !Array.isArray(jobs[0])
    ? jobs[0] as Record<string, unknown> : null
  if (!job || !isCanonicalJobId(job.id) || job.source !== "greenhouse" || typeof job.url !== "string"
    || !/^https:\/\/jobs\.example\.invalid\/[a-z0-9-]+$/.test(job.url)) throw new Error("certified_history_search_unavailable")
  const evidence = { id: "local-scout-evidence", kind: "job", ref: job.id, source: job.source }
  return JSON.stringify({ schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed",
    candidates: [{ jobId: job.id, source: job.source, url: job.url, evidenceIds: [evidence.id] }], evidence: [evidence],
    summary: "One synthetic owned role" })
}

function safeDiagnosticValue(value: unknown, allowed: readonly string[]): string {
  if (value === null || value === undefined) return "none"
  return typeof value === "string" && allowed.includes(value) ? value : "other"
}
function safeDiagnosticCount(value: number): "0" | "1" | "many" | "unknown" {
  if (!Number.isSafeInteger(value) || value < 0) return "unknown"
  return value === 0 ? "0" : value === 1 ? "1" : "many"
}
function safeDiagnosticRounds(value: number): "0" | "1" | "2" | "more" | "unknown" {
  if (!Number.isSafeInteger(value) || value < 0) return "unknown"
  return value === 0 ? "0" : value === 1 ? "1" : value === 2 ? "2" : "more"
}

/** Fixed labels only: no error messages, identifiers or tool output leave the fixture. */
export function classifyCertifiedHistoryScoutDiagnostic(input: {
  rounds: number; execution: unknown; errorName: unknown; errorCode: unknown; failureReason: unknown
  structuredFailure: unknown; searchCalls: number; searchCompleted: number; searchResults: number
  searchSucceeded: number; reason: unknown
}) {
  const count = safeDiagnosticCount, label = safeDiagnosticValue
  return {
    rounds: safeDiagnosticRounds(input.rounds), execution: label(input.execution, ["not_called", "returned", "threw"]),
    errorName: label(input.errorName, ["Error", "TypeError", "RangeError", "TurnEngineError", "SubagentLeaseError", "TreeBudgetStoreError", "ToolExecutionError", "AgentModelError"]),
    errorCode: label(input.errorCode, ["23503", "23505", "40001", "40P01", "42501", "42703", "55P03", "57014", "budget_exhausted", "persistence_conflict", "invalid_output", "model_error", "tree_step_budget_exhausted"]),
    failureReason: label(input.failureReason, ["invalid_structured_result", "budget_exhausted", "model_error", "persistence_conflict", "evidence_missing", "final_unverified", "no_progress", "invalid_output", "business_precondition_failed", "child_resume_unavailable", "child_resume_evidence_unavailable", "tree_step_budget_exhausted", "fixture_external_discovery_forbidden", "certified_history_unexpected_child_request"]),
    structuredFailure: label(input.structuredFailure, ["missing_final_output", "result_too_large", "result_shape_invalid", "evidence_binding_invalid"]),
    searchCalls: count(input.searchCalls), searchCompleted: count(input.searchCompleted),
    searchResults: count(input.searchResults), searchSucceeded: count(input.searchSucceeded),
    reason: label(input.reason, ["session_pause_requested", "not_available"]),
  }
}

function admittedScout(request: HarnessModelRequest): string {
  const results = request.messages.flatMap(message => message.content)
    .filter(part => part.type === "tool_result" && part.toolUseId === PLAN_CALL)
  if (results.length !== 1 || results[0]?.type !== "tool_result" || typeof results[0].content !== "string") {
    throw new Error("certified_history_plan_receipt_unavailable")
  }
  let value: unknown
  try { value = JSON.parse(results[0].content) as unknown } catch { throw new Error("certified_history_plan_receipt_unavailable") }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("certified_history_plan_receipt_unavailable")
  const receipt = value as Record<string, unknown>
  if ((receipt.status !== "accepted" && receipt.status !== "duplicate") || !Array.isArray(receipt.nodes) || receipt.nodes.length !== 1) {
    throw new Error("certified_history_plan_receipt_unavailable")
  }
  const node = receipt.nodes[0] as unknown
  if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error("certified_history_plan_receipt_unavailable")
  const row = node as Record<string, unknown>
  if (row.key !== "scout" || typeof row.taskId !== "string" || !row.taskId.trim()) throw new Error("certified_history_plan_receipt_unavailable")
  return row.taskId
}

async function waitForRelease(release: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error("certified_history_script_aborted")
  await new Promise<void>((resolve, reject) => {
    const abort = () => { cleanup(); reject(new Error("certified_history_script_aborted")) }
    const cleanup = () => signal.removeEventListener("abort", abort)
    signal.addEventListener("abort", abort, { once: true })
    release.then(() => { cleanup(); resolve() }, error => { cleanup(); reject(error) })
  })
}

/** Local model script; only the real runtime may admit its tools and write durable facts. */
export function createCertifiedHistoryModelScript(input: { goal: string; releaseAfterWait: Promise<void> }): {
  adapter: ModelAdapter; resumeReached: Promise<void>
} {
  if (!input.goal.trim()) throw new Error("certified_history_goal_required")
  let round = 0
  let notifyResume!: () => void
  const resumeReached = new Promise<void>(resolve => { notifyResume = resolve })
  const adapter: ModelAdapter = {
    id: "certified-history-local-script",
    profile: {
      provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
      continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
      supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
      supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 128, costClass: "low",
    },
    async *stream(request) {
      round += 1
      if (round === 1) {
        yield { type: "tool_call_completed", callId: PLAN_CALL, name: "agent.plan", arguments: {
          expectedRevision: 0, nodes: [{ key: "scout", templateId: "scout", goal: input.goal,
            successCriteria: ["Return one role with a source reference"], dependsOn: [],
            verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
              criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } }],
        } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (round === 2) {
        const taskId = admittedScout(request)
        yield { type: "tool_call_completed", callId: WAIT_CALL, name: "agent.wait", arguments: {
          idempotencyKey: WAIT_CALL, taskIds: [taskId], mode: "all", timeoutMs: 20_000,
        } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (round === 3) {
        notifyResume()
        await waitForRelease(input.releaseAfterWait, request.signal)
        yield { type: "text_delta", text: "The local fixture completed." }
        yield { type: "completed", finishReason: "stop" }
        return
      }
      throw new Error("certified_history_unexpected_model_request")
    },
  }
  return { adapter, resumeReached }
}

const START_DEADLINE_MS = 8_000
async function releaseExactLease(pool: Pool, lease: TurnLease): Promise<void> {
  const { releaseTurnLease } = await import("../turns/lease.js")
  if (!await releaseTurnLease(pool, lease, "queued")) throw new Error("certified_history_current_release_unconfirmed")
}
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("certified_history_runtime_timeout")), START_DEADLINE_MS)
    })])
  } finally { if (timer) clearTimeout(timer) }
}

/** Starts a real ordinary owner Turn and pauses its first local model request. */
export async function startCertifiedHistoryCurrentTurn(input: {
  pool: Pool; prisma: unknown; userId: string; sessionId: string; goal: string
}): Promise<{
  lease: TurnLease; rootTaskId: string; rootAttemptCount: number; stepId: string; close(): Promise<void>
}> {
  if (![input.userId, input.sessionId, input.goal].every(value => value.trim() === value && value.length > 0)) {
    throw new Error("certified_history_current_scope_invalid")
  }
  // @ts-expect-error Worker Vitest supplies the Web alias for the genuine command service.
  const { AgentCommandService } = await import("@/lib/agent/control-plane/commands/agent-command-service")
  const { claimTurnLease } = await import("../turns/lease.js")
  const { createCanonicalTurnRuntime } = await import("../canonical-turn-runtime.js")
  const { createPgTaskGraphCommandPort } = await import("../subagents/pg-task-graph-command-port.js")
  const { TASK_GRAPH_TEMPLATES } = await import("../subagents/task-graph-templates.js")
  const started = await new AgentCommandService(input.prisma as never).start({
    userId: input.userId, sessionId: input.sessionId, source: "user",
    clientMessageId: `certified-history-current-${randomUUID()}`,
    content: [{ type: "text", text: input.goal }],
  })
  if (started.disposition !== "started" || !started.turnId) throw new Error("certified_history_current_start_unavailable")
  const lease = await claimTurnLease(input.pool, { turnId: started.turnId, sessionId: input.sessionId,
    ownerId: `certified-history-current-${randomUUID()}` })
  if (lease.userId !== input.userId) {
    await releaseExactLease(input.pool, lease)
    throw new Error("certified_history_current_owner_mismatch")
  }
  const controller = new AbortController()
  let reached!: () => void
  const modelReached = new Promise<void>(resolve => { reached = resolve })
  const script = createCertifiedHistoryModelScript({ goal: input.goal, releaseAfterWait: new Promise(() => undefined) })
  const adapter: ModelAdapter = { ...script.adapter, async *stream(request) {
    reached()
    await waitForRelease(new Promise<void>(() => undefined), request.signal)
    throw new Error("certified_history_current_unexpected_release")
  } }
  let runtime: Awaited<ReturnType<typeof createCanonicalTurnRuntime>>
  try { runtime = await createCanonicalTurnRuntime(input.pool, {
    workerId: lease.ownerId,
    productionFlags: { taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true,
      consumeWaitOutcomes: true, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false },
    taskGraphCommandPort: createPgTaskGraphCommandPort(input.pool), taskGraphTemplates: TASK_GRAPH_TEMPLATES,
    authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
      settle: async () => undefined, settleUnknown: async () => undefined }),
    modelRuntimeFactory: () => ({ adapter, registry: {} as never, candidates: [] }),
  }) } catch (error) {
    await releaseExactLease(input.pool, lease)
    throw error
  }
  const execution = runtime.execute({ lease, signal: controller.signal }).then(
    result => ({ status: "returned" as const, result }), error => ({ status: "threw" as const, error }))
  let closePromise: Promise<void> | undefined
  const close = () => closePromise ??= (async () => {
    controller.abort()
    await bounded(execution)
    await runtime.close()
    const active = await input.pool.query(`SELECT 1 FROM "agent_turns"
      WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "status"='in_progress'
        AND "leaseOwnerId"=$4 AND "leaseVersion"=$5`,
    [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion])
    if (active.rowCount === 1) await releaseExactLease(input.pool, lease)
  })()
  try {
    const reachedOrDone = await bounded(Promise.race([
      modelReached.then(() => "reached" as const), execution.then(() => "done" as const),
    ]))
    if (reachedOrDone !== "reached") throw new Error("certified_history_current_model_unavailable")
    const identity = await input.pool.query<{ rootTaskId: string; rootAttemptCount: number; stepId: string }>(
      `SELECT root."id" AS "rootTaskId", root."attemptCount" AS "rootAttemptCount", step."id" AS "stepId"
       FROM "agent_turns" AS turn JOIN "agent_sessions" AS session
         ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
       JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
         AND root."turnId"=turn."id" AND root."status"='running' AND root."leaseOwner"=$4
       JOIN "agent_steps" AS step ON step."taskId"=root."id" AND step."sessionId"=turn."sessionId"
         AND step."turnId"=turn."id" AND step."status"='streaming' AND step."attempt"=root."attemptCount"
       WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."status"='in_progress'
         AND turn."leaseOwnerId"=$4 AND turn."leaseVersion"=$5`,
    [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion])
    const row = identity.rows[0]
    if (identity.rows.length !== 1 || !row || row.rootAttemptCount !== 1) {
      throw new Error("certified_history_current_identity_unavailable")
    }
    return { lease, ...row, close }
  } catch (error) {
    await close()
    throw error
  }
}

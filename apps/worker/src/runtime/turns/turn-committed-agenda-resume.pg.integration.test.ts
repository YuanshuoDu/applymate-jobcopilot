import { createHash, randomUUID } from "node:crypto"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { canonicalJson } from "@jobcopilot/shared"

import { createCanonicalTurnRuntime } from "../canonical-turn-runtime.js"
import { StepContextBuilder, createPgContextOwnerFence } from "../context/step-context-builder.js"
import { createPgInputClaimStore } from "../context/input-claim-store.js"
import { executionOwnerFence } from "../execution-owner.js"
import { loadCanonicalTurnState } from "../canonical-turn-state.js"
import { readCanonicalAgendaReceipt, validateCanonicalAgendaResumeFence } from "../canonical-turn-agenda-resume.js"
import { createPgRootTaskStore } from "../subagents/root-task-store.js"
import { createPgTaskGraphCommandPort } from "../subagents/pg-task-graph-command-port.js"
import { createProductionChildExecutor } from "../subagents/production-child-runtime.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-templates.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { createPostgresReadToolDataSource } from "../tools/read-data-source.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import type { HarnessModelRuntime } from "../harness-model.js"
import { COGNITIVE_AGENDA_EVENT_TYPE } from "./cognitive-agenda-receipt.js"
import { TURN_MAX_ATTEMPTS } from "./dlq.js"
import { claimTurnLease } from "./lease.js"
import { reclaimExpiredTurns } from "./recovery-scanner-storage.js"
import { readCommittedAgendaRetirement } from "./turn-committed-agenda-supersession.js"
import { TurnEngine } from "./turn-engine.js"
import { createPgTurnEngineStore } from "./turn-engine-store.js"
import { runTurnJob, TurnExecutionRegistry } from "./turn-queue.js"
import { toRepositoryJson, type TurnEngineEventInput, type TurnEngineOptions, type TurnEngineStore } from "./turn-engine-types.js"

vi.mock("../../redis.js", () => ({ redisConnection: {}, redisCommandConnection: {} }))

function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Disposable PostgreSQL is required")
    return null
  }
  const url = new URL(value)
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== "/applymate_agent_brain_ci"
    || url.search !== "" || url.hash !== "") throw new Error("A dedicated disposable PostgreSQL fixture is required")
  return value
}

const databaseUrl = disposableUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))
const workerCwd = fileURLToPath(new URL("../../../", import.meta.url))
const PROCESS_RESTART_WORKER_SCRIPT = `
import { Pool } from "pg"
import { createCanonicalTurnRuntime } from "./src/runtime/canonical-turn-runtime.js"
import { createPgTaskGraphCommandPort } from "./src/runtime/subagents/pg-task-graph-command-port.js"
import { TASK_GRAPH_TEMPLATES } from "./src/runtime/subagents/task-graph-templates.js"
import { TURN_MAX_ATTEMPTS } from "./src/runtime/turns/dlq.js"
import { runTurnJob, TurnExecutionRegistry } from "./src/runtime/turns/turn-queue.js"
import { createPgTurnEngineStore } from "./src/runtime/turns/turn-engine-store.js"
process.stdout.write("PROCESS_SCRIPT_LOADED\\n")
const fixture = JSON.parse(process.env.AGENDA_PROCESS_FIXTURE ?? "{}")
function barrier(marker) {
  process.stdout.write(marker + "\\n")
  return new Promise(resolve => process.stdin.once("data", resolve))
}
async function main() {
  process.stdout.write("PROCESS_MAIN_STARTED\\n")
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  const runtime = await createCanonicalTurnRuntime(pool, {
    workerId: fixture.ownerId,
    taskGraphCommandPort: createPgTaskGraphCommandPort(pool),
    taskGraphTemplates: TASK_GRAPH_TEMPLATES,
    productionFlags: { taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true,
      consumeWaitOutcomes: true, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false },
    modelRuntimeFactory: () => ({ adapter: { id: "fixture-process-barrier", profile: fixture.profile,
      async *stream() { throw new Error("fixture_process_model_unexpected") } }, registry: {}, candidates: [] }),
    authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
      settleUnknown: async () => undefined, settle: async () => undefined }),
    turnEngineStoreFactory: (runtimePool, terminalGuard) => {
      const store = createPgTurnEngineStore(runtimePool, terminalGuard)
      return { ...store,
        async retirePreAgendaStep(input) {
          process.stdout.write("PROCESS_RETIREMENT_ENTERED\\n")
          if (typeof store.retirePreAgendaStep !== "function") throw new Error("fixture_process_retirement_unavailable")
          const result = await store.retirePreAgendaStep(input)
          process.stdout.write("PROCESS_RETIREMENT_RETURNED\\n")
          if (result !== undefined && fixture.cut === "after_retirement") await barrier("RETIREMENT_BARRIER_REACHED")
          return result
        },
        async appendEvent(input, proof) {
          const result = await store.appendEvent(input, proof)
          if (fixture.cut === "successor_agenda" && input.type === "cognitive.agenda"
            && input.correlationId !== fixture.oldStepId) await barrier("SUCCESSOR_AGENDA_BARRIER_REACHED")
          return result
        },
      }
    },
  })
  process.stdout.write("PROCESS_RUNTIME_READY\\n")
  await runTurnJob({ data: { turnId: fixture.turnId, sessionId: fixture.sessionId, ownerId: fixture.ownerId },
    attemptsMade: TURN_MAX_ATTEMPTS - 1 }, { pool, execute: input => { process.stdout.write("PROCESS_EXECUTE_ENTERED\\n"); return runtime.execute(input) }, now: () => new Date(fixture.now),
    leaseMs: 300000, heartbeatMs: 60000, active: new TurnExecutionRegistry() })
}
main().catch(() => { process.stdout.write("PROCESS_WORKER_FAILED\\n"); process.exit(1) })
`
type Prisma = { $disconnect(): Promise<void> }
type Start = { start(input: { sessionId: string; userId: string; clientMessageId: string; source: "user"; objective: string;
  content: readonly { type: "text"; text: string }[]; verificationRequirements?: { schemaVersion: "agent-harness.v2.objective-requirements.v1";
    requirements: readonly { id: string; check: { kind: "candidate_count_gte"; minimum: number } }[] } }): Promise<{ turnId: string; inputId: string; disposition: string }> }
type Steer = { steer(input: { sessionId: string; userId: string; clientMessageId: string; source: "user"; expectedTurnId: string;
  content: { type: "text"; text: string }[] }): Promise<{ turnId: string; disposition: string }> }

async function webCommands() {
  const loaded: unknown = webRequire("@prisma/client")
  const constructor = loaded && typeof loaded === "object" ? (loaded as { PrismaClient?: unknown }).PrismaClient : undefined
  if (typeof constructor !== "function") throw new Error("Disposable Prisma client is unavailable")
  const prisma = new (constructor as new (options: { datasourceUrl: string }) => Prisma)({ datasourceUrl: databaseUrl! })
  try {
    const startName = "@/lib/agent/control-plane/commands/objective-start"
    const steerName = "@/lib/agent/control-plane/commands/agent-command-service"
    const startModule: unknown = await import(startName), steerModule: unknown = await import(steerName)
    const startCtor = (startModule as { ObjectiveStartCommandService?: unknown }).ObjectiveStartCommandService
    const steerCtor = (steerModule as { AgentCommandService?: unknown }).AgentCommandService
    if (typeof startCtor !== "function" || typeof steerCtor !== "function") throw new Error("Disposable command services are unavailable")
    return { prisma, start: new (startCtor as new (db: unknown) => Start)(prisma), steer: new (steerCtor as new (db: unknown) => Steer)(prisma) }
  } catch (error: unknown) { await prisma.$disconnect(); throw error }
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function latestToolResult(request: HarnessModelRequest, callId: string): unknown {
  for (let messageIndex = request.messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const content = request.messages[messageIndex]!.content
    for (let partIndex = content.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = content[partIndex]!
      if (part.type !== "tool_result" || part.toolUseId !== callId || typeof part.content !== "string") continue
      try { return JSON.parse(part.content) as unknown } catch { return null }
    }
  }
  return null
}
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), 15_000) })]) }
  finally { if (timer) clearTimeout(timer) }
}
type ProcessWorker = ChildProcessWithoutNullStreams & { lines: string[] }
type ProcessWorkerFixture = Readonly<{ cut: "after_retirement" | "successor_agenda"; userId: string; sessionId: string; turnId: string;
  ownerId: string; oldStepId: string; profile: ModelAdapter["profile"]; now: string }>
function startProcessWorker(fixture: ProcessWorkerFixture): ProcessWorker {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", PROCESS_RESTART_WORKER_SCRIPT], {
    cwd: workerCwd,
    env: { CI: "true", NODE_ENV: "test", PATH: process.env.PATH ?? "",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), DATABASE_URL: databaseUrl!,
      AGENT_RUNTIME_PG_TEST_URL: databaseUrl!, AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
      AGENT_RUNTIME_PG_TEST_REQUIRED: "true", REDIS_URL: "redis://127.0.0.1:6379/15",
      AGENDA_PROCESS_FIXTURE: JSON.stringify(fixture) },
    stdio: ["pipe", "pipe", "pipe"],
  }) as ProcessWorker
  child.lines = []
  let buffer = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk
    const parts = buffer.split("\n")
    buffer = parts.pop() ?? ""
    child.lines.push(...parts.map(line => line.trim()).filter(Boolean))
  })
  child.stderr.resume()
  return child
}
async function killProcessAtBarrier(child: ProcessWorker, marker: string): Promise<boolean> {
  const progressMarkers = ["PROCESS_SCRIPT_LOADED", "PROCESS_MAIN_STARTED", "PROCESS_RUNTIME_READY", "PROCESS_EXECUTE_ENTERED",
    "PROCESS_RETIREMENT_ENTERED", "PROCESS_RETIREMENT_RETURNED", "PROCESS_WORKER_FAILED"]
  const progress = () => progressMarkers.filter(item => child.lines.includes(item)).join("_") || "none"
  let joined = false
  try {
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      if (child.lines.includes(marker)) break
      if (child.lines.includes("PROCESS_WORKER_FAILED") || child.exitCode !== null || child.signalCode !== null)
        throw new Error(`fixture_process_worker_failed_before_barrier_${progress()}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    if (!child.lines.includes(marker)) throw new Error(`fixture_process_worker_barrier_timeout_${progress()}`)
    if (!child.kill("SIGKILL")) throw new Error("fixture_process_worker_kill_rejected")
    await bounded(new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else child.once("exit", () => resolve())
    }), "fixture_process_worker_exit_timeout")
    joined = true
    return child.signalCode === "SIGKILL"
  } finally {
    if (!joined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
      await Promise.race([new Promise<void>(resolve => child.once("exit", () => resolve())),
        new Promise<void>(resolve => setTimeout(resolve, 3_000))])
    }
  }
}
async function rejected(operation: Promise<unknown>): Promise<boolean> {
  try { await operation; return false } catch { return true }
}
function resumedFailureCategory(error: unknown): string {
  if (!error || typeof error !== "object") return "non_error"
  const value = error as { code?: unknown; message?: unknown; name?: unknown }
  if (value.code === "persistence_conflict") return "engine_persistence_conflict"
  if (value.message === "pre_agenda_commit_unconfirmed") return "step_commit_unconfirmed"
  if (value.message === "committed_agenda_model_start_invalid") return "model_start_rejected"
  const messageCategories: Readonly<Record<string, string>> = {
    committed_agenda_resume_fence_invalid: "committed_agenda_resume_fence_invalid",
    retired_agenda_resume_fence_invalid: "retired_agenda_resume_fence_invalid",
    committed_agenda_commit_unconfirmed: "committed_agenda_commit_unconfirmed",
    agenda_supersession_commit_unconfirmed: "agenda_supersession_commit_unconfirmed",
    agenda_supersession_rollback_unconfirmed: "agenda_supersession_rollback_unconfirmed",
    agenda_supersession_fenced: "agenda_supersession_fenced",
    cognitive_agenda_resume_fence_invalid: "cognitive_agenda_resume_fence_invalid",
    agenda_context_binding_invalid: "agenda_binding_invalid",
    agenda_context_binding_conflict: "agenda_binding_conflict",
    agenda_context_binding_target_invalid: "agenda_binding_target_invalid",
    agenda_context_binding_receipt_missing: "agenda_receipt_missing",
    agenda_context_binding_receipt_conflict: "agenda_receipt_conflict",
    agenda_context_model_start_scope_invalid: "model_start_scope_invalid",
    agenda_context_model_start_receipt_missing: "model_start_receipt_missing",
    agenda_context_binding_required: "agenda_binding_required",
    turn_budget_limit_invalid: "budget_limit_invalid",
    turn_budget_usage_invalid: "budget_usage_invalid",
    root_step_budget_required_steps_invalid: "step_budget_invalid",
    execution_lost: "execution_lost",
  }
  if (typeof value.message === "string" && Object.hasOwn(messageCategories, value.message)) return messageCategories[value.message]!
  if (value.name === "TypeError") return "type_error"
  if (value.name === "DatabaseError" || value.name === "PostgresError") return "database_error"
  if (value.name === "AbortError") return "aborted"
  if (typeof value.code === "string") return "coded_error"
  return "other"
}
async function agendaStartProofDiagnostic(pool: Pool, facts: QueueFailureFacts): Promise<string> {
  try {
    const result = await pool.query<{ stepStatus: unknown; stepAttempt: unknown; stepUnfinished: unknown; stepUnstartedEffects: unknown;
      profileValid: unknown; candidateCount: unknown; ownerCount: unknown; payloadCount: unknown; positiveSequenceCount: unknown;
      beforeAgendaCount: unknown; agendaCount: unknown; otherSteps: unknown; itemCount: unknown; waitCount: unknown; startSequence: unknown }>(`
      SELECT step."status" AS "stepStatus", step."attempt" AS "stepAttempt",
        (step."completedAt" IS NULL AND step."errorCode" IS NULL AND step."finishReason" IS NULL) AS "stepUnfinished",
        (step."providerResponseId" IS NULL AND step."providerConversationId" IS NULL AND step."inputTokens" = 0
          AND step."outputTokens" = 0 AND step."estimatedCostUsd" = 0) AS "stepUnstartedEffects",
        (jsonb_typeof(step."modelProfileSnapshot") = 'object'
          AND jsonb_typeof(step."modelProfileSnapshot"->'provider') = 'string'
          AND jsonb_typeof(step."modelProfileSnapshot"->'model') = 'string') AS "profileValid",
        COUNT(started."id")::int AS "candidateCount",
        COUNT(started."id") FILTER (WHERE started."actor" = 'orchestrator' AND started."taskId" = step."taskId"
          AND started."itemId" IS NULL AND started."correlationId" = step."id"
          AND started."idempotencyKey" = 'turn:' || step."turnId" || ':event:step-started:' || step."id")::int AS "ownerCount",
        COUNT(started."id") FILTER (WHERE started."payload" - ARRAY['ordinal','stepId','taskId'] = '{}'::jsonb
          AND started."payload"->>'stepId' = step."id" AND started."payload"->>'taskId' = step."taskId"
          AND started."payload"->'ordinal' = to_jsonb(step."ordinal"))::int AS "payloadCount",
        COUNT(started."id") FILTER (WHERE started."sequence" > 0)::int AS "positiveSequenceCount",
        COUNT(started."id") FILTER (WHERE started."sequence" < (
          SELECT MIN(agenda."sequence") FROM "agent_events" AS agenda
          WHERE agenda."sessionId" = step."sessionId" AND agenda."turnId" = step."turnId"
            AND agenda."type" = 'cognitive.agenda' AND (agenda."correlationId" = step."id"
              OR agenda."payload"->>'stepId' = step."id" OR agenda."payload"->'payload'->>'stepId' = step."id"
              OR agenda."idempotencyKey" = 'turn:' || step."turnId" || ':event:cognitive-agenda:' || step."id")))::int AS "beforeAgendaCount",
        (SELECT COUNT(*)::int FROM "agent_events" AS agenda WHERE agenda."sessionId" = step."sessionId"
          AND agenda."turnId" = step."turnId" AND agenda."type" = 'cognitive.agenda'
          AND (agenda."correlationId" = step."id" OR agenda."payload"->>'stepId' = step."id"
            OR agenda."payload"->'payload'->>'stepId' = step."id")) AS "agendaCount",
        (SELECT COUNT(*)::int FROM "agent_steps" AS other WHERE other."sessionId" = step."sessionId"
          AND other."turnId" = step."turnId" AND (other."taskId" IS NULL OR other."taskId" = step."taskId")
          AND other."id" <> step."id" AND (other."ordinal" >= step."ordinal" OR other."status" = 'streaming')) AS "otherSteps",
        (SELECT COUNT(*)::int FROM "agent_items" AS item WHERE item."sessionId" = step."sessionId"
          AND item."turnId" = step."turnId" AND item."stepId" = step."id") AS "itemCount",
        (SELECT COUNT(*)::int FROM "agent_wait_conditions" AS wait WHERE wait."sessionId" = step."sessionId"
          AND wait."turnId" = step."turnId" AND wait."stepId" = step."id") AS "waitCount",
        MIN(started."sequence") AS "startSequence"
      FROM "agent_steps" AS step JOIN "agent_sessions" AS session
        ON session."id" = step."sessionId" AND session."userId" = $1
      LEFT JOIN "agent_events" AS started ON started."sessionId" = step."sessionId" AND started."turnId" = step."turnId"
        AND started."type" = 'step.started' AND (started."correlationId" = step."id"
          OR started."idempotencyKey" = 'turn:' || step."turnId" || ':event:step-started:' || step."id")
      WHERE step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4 AND step."id" = $5
      GROUP BY step."sessionId", step."turnId", step."taskId", step."id", step."ordinal", step."status", step."attempt",
        step."completedAt", step."errorCode", step."finishReason", step."providerResponseId", step."providerConversationId",
        step."inputTokens", step."outputTokens", step."estimatedCostUsd", step."modelProfileSnapshot"`,
    [facts.userId, facts.sessionId, facts.turnId, facts.rootTaskId, facts.oldStepId])
    const row = result.rows[0]
    if (result.rows.length !== 1 || !row) return "row_missing_or_ambiguous"
    const laterTypes = row.startSequence == null ? [] : (await pool.query<{ eventType: unknown; count: unknown }>(`
      SELECT event."type" AS "eventType", COUNT(*)::int AS "count" FROM "agent_events" AS event
      WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."sequence" > $3
      GROUP BY event."type" ORDER BY event."type" LIMIT 12`, [facts.sessionId, facts.turnId, row.startSequence])).rows
    const allowed = ["turn.started", "turn.wakeup", "turn.resumed", "session.pause_requested", "session.resume_requested", "session.resumed",
      "session.paused", "session.pause_blocked", "turn.completed", "turn.failed", "step.started", "step.completed", "step.failed",
      "item.started", "item.delta", "item.completed", "item.failed", "input.accepted", "input.consumed", "input.cancelled",
      "tool_call.started", "tool_call.completed", "tool_call.failed", "policy.decision", "approval.requested", "approval.resolved",
      "approval.consumed", "approval.expired", "question.answered", "question.cancelled", "external_action.reserved",
      "cognitive.agenda", "model.started", "model.completed", "model.usage", "tool.call", "tool.result", "tool_result.completed",
      "agent.objective.locations_accepted", "agent.plan.clarification", "agent.plan.denial_checkpoint",
      "agent.plan.objective_location_question", "agent.plan.objective_verified_shortlist", "agent.plan.provider_result_unknown_receipt",
      "agent.plan.reconciliation", "agent.plan.root_task_history_chronology_witness", "agent.plan.root_task_history_memory_snapshot",
      "agent.plan.root_task_history_search_footprint_snapshot", "agent.plan.root_task_history_session_authorization",
      "agent.plan.scheduled_audit_binding", "agent.plan.scheduled_gate_binding", "agent.plan.scheduled_post_gate_handoff",
      "agent.plan.scheduled_prepare_binding", "agent.steering.marker"]
    const eventTypeCategory = (value: unknown) => {
      const exact = safeCategory(value, allowed)
      if (exact !== "other" || typeof value !== "string") return exact
      if (value.startsWith("agent.")) return `agent_other_${createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12)}`
      const prefix = ["turn", "session", "step", "item", "input", "task", "tool_call", "tool_result", "tool", "model", "cognitive",
        "approval", "question", "external_action", "agent", "subagent", "objective", "task_graph", "job", "user", "assistant", "provider",
        "message", "response", "usage", "dispatch", "outbox", "execution", "runtime", "worker", "event", "history", "control", "browser",
        "root", "planning", "scout", "plan", "write", "review", "system"]
        .find(candidate => value === candidate || value.startsWith(`${candidate}.`))
      return prefix ? `${prefix}_other` : "other"
    }
    const events = laterTypes.map(item => `${eventTypeCategory(item.eventType)}:${safeCount(item.count)}`).join(",") || "none"
    const marker = await pool.query<{ total: unknown; owner: unknown; payload: unknown; step: unknown; input: unknown; sequence: unknown }>(`
      SELECT COUNT(*)::int AS "total",
        COUNT(*) FILTER (WHERE event."actor" = 'system' AND event."taskId" = step."taskId" AND event."itemId" IS NULL
          AND event."correlationId" = event."turnId" AND event."causationId" IS NULL
          AND event."id" = 'steering-marker-event:' || event."idempotencyKey"
          AND event."idempotencyKey" = 'steering-marker:' || event."sessionId" || ':' || event."turnId" || ':' || (event."payload"->>'inputId')
          AND event."payload"->>'idempotencyKey' = event."idempotencyKey")::int AS "owner",
        COUNT(*) FILTER (WHERE CASE WHEN jsonb_typeof(event."payload") = 'object'
          THEN (SELECT COUNT(*) = 13 FROM jsonb_object_keys(event."payload")) ELSE FALSE END
          AND event."payload" - ARRAY['schemaVersion','kind','status','sessionId','turnId','taskId','stepId','inputId','idempotencyKey','obligationId','goalRevision','planRevision','acceptedSequence'] = '{}'::jsonb
          AND event."payload"->>'schemaVersion' = 'agent-harness.steering-marker.v1'
          AND event."payload"->>'kind' = 'observed' AND event."payload"->>'status' = 'observed'
          AND jsonb_typeof(event."payload"->'acceptedSequence') = 'string')::int AS "payload",
        COUNT(*) FILTER (WHERE event."payload"->>'sessionId' = step."sessionId" AND event."payload"->>'turnId' = step."turnId"
          AND event."payload"->>'taskId' = step."taskId" AND event."payload"->>'stepId' = step."id")::int AS "step",
        COUNT(*) FILTER (WHERE step."consumedInputIds" @> jsonb_build_array(event."payload"->>'inputId')
          AND marker_input."id" IS NOT NULL AND marker_input."userId" = $1 AND marker_input."sessionId" = $2
          AND marker_input."targetTurnId" = $3 AND marker_input."delivery" = 'steer' AND marker_input."status" = 'consumed'
          AND marker_input."consumedByStepId" = step."id" AND marker_input."consumedAt" IS NOT NULL
          AND marker_input."cancelledAt" IS NULL AND marker_input."acceptedSequence"::text = event."payload"->>'acceptedSequence'
          AND marker_input."acceptedSequence" <= step."inputThroughSequence")::int AS "input",
        COUNT(*) FILTER (WHERE marker_input."acceptedSequence" IS NOT NULL
          AND event."sequence" > marker_input."acceptedSequence")::int AS "sequence"
      FROM "agent_events" AS event JOIN "agent_steps" AS step
        ON step."sessionId" = event."sessionId" AND step."turnId" = event."turnId" AND step."taskId" = event."taskId"
        AND step."id" = $4
      LEFT JOIN "agent_inputs" AS marker_input ON marker_input."id" = event."payload"->>'inputId'
      WHERE event."sessionId" = $2 AND event."turnId" = $3 AND event."type" = 'agent.steering.marker'
        AND event."sequence" > $5`, [facts.userId, facts.sessionId, facts.turnId, facts.oldStepId, row.startSequence])
    const markerRow = marker.rows[0]
    const markerProof = marker.rows.length === 1 && markerRow
      ? `marker_${safeCount(markerRow.total)}_owner_${safeCount(markerRow.owner)}_payload_${safeCount(markerRow.payload)}`
        + `_step_${safeCount(markerRow.step)}_input_${safeCount(markerRow.input)}_sequence_${safeCount(markerRow.sequence)}`
      : "marker_projection_unavailable"
    return `step_${safeCategory(row.stepStatus, STEP_STATES)}_attempt_one_${yesNo(row.stepAttempt === 1)}_unfinished_${yesNo(row.stepUnfinished)}`
      + `_effects_clear_${yesNo(row.stepUnstartedEffects)}_profile_${yesNo(row.profileValid)}_starts_${safeCount(row.candidateCount)}`
      + `_start_owner_${safeCount(row.ownerCount)}_payload_${safeCount(row.payloadCount)}_positive_seq_${safeCount(row.positiveSequenceCount)}`
      + `_before_agenda_${safeCount(row.beforeAgendaCount)}_agendas_${safeCount(row.agendaCount)}_other_steps_${safeCount(row.otherSteps)}`
      + `_items_${safeCount(row.itemCount)}_waits_${safeCount(row.waitCount)}_later_types_${events}_${markerProof}`
  } catch { return "projection_unavailable" }
}

/** Execute the real COMMIT, then simulate losing only its acknowledgement. */
function loseCommitAcknowledgement(pool: Pool): { pool: Pick<Pool, "connect">; discarded: () => boolean } {
  let discarded = false
  const wrapped = { connect: async () => {
    const client = await pool.connect()
    return new Proxy(client, { get(target, property) {
      if (property === "query") return async (...args: unknown[]) => {
        const result: unknown = await Reflect.apply(target.query, target, args)
        if (args[0] === "COMMIT") throw new Error("fixture_commit_ack_lost")
        return result
      }
      if (property === "release") return (reason?: Error | boolean) => { discarded = reason === true || reason instanceof Error; target.release(reason) }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    } })
  } } as unknown as Pick<Pool, "connect">
  return { pool: wrapped, discarded: () => discarded }
}

function loseRetirementCommitAcknowledgement(pool: Pool, stepId: string) {
  let updates = 0, realCommits = 0, lostAcknowledgements = 0, discardedClients = 0
  const wrapped = { connect: async () => {
    const client = await pool.connect()
    let retirementReady = false, injectedOnClient = false
    return new Proxy(client, { get(target, property) {
      if (property === "query") return async (...args: unknown[]) => {
        const result: unknown = await Reflect.apply(target.query, target, args)
        const sql = typeof args[0] === "string" ? args[0] : null
        const values = Array.isArray(args[1]) ? args[1] : []
        const query = result && typeof result === "object" ? result as { command?: unknown; rowCount?: unknown } : null
        if (sql?.startsWith('UPDATE "agent_steps" AS step') && values[0] === stepId
          && values[7] === "agenda_superseded_by_steer" && query?.rowCount === 1) {
          updates += 1
          retirementReady = true
        }
        if (sql === "COMMIT" && retirementReady && query?.command === "COMMIT") {
          realCommits += 1
          lostAcknowledgements += 1
          retirementReady = false
          injectedOnClient = true
          throw new Error("fixture_retirement_commit_ack_lost")
        }
        return result
      }
      if (property === "release") return (reason?: Error | boolean) => {
        if (injectedOnClient && (reason === true || reason instanceof Error)) discardedClients += 1
        target.release(reason)
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    } })
  } } as unknown as Pick<Pool, "connect">
  return { pool: wrapped, updates: () => updates, realCommits: () => realCommits,
    lostAcknowledgements: () => lostAcknowledgements, discardedClients: () => discardedClients }
}

const profile: ModelAdapter["profile"] = { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true,
  streaming: true, continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
  supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
  supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 128, costClass: "low" }

type QueueRetirementMode = "before_reopen" | "after_context_before_model_start" | "process_restart_cuts"
type QueueRetirementResult = Awaited<ReturnType<typeof runTurnJob>>
function safeQueueResultCategory(result: QueueRetirementResult): string {
  const status = result.status === "completed" || result.status === "failed" || result.status === "interrupted"
    || result.status === "waiting_for_user" || result.status === "waiting_for_approval" || result.status === "waiting_for_dependency"
    || result.status === "skipped" || result.status === "dead_lettered" || result.status === "requeued" ? result.status : "other"
  if (!("reasonCode" in result)) return status
  const reasons = new Set(["schema_invalid_payload", "max_retries_exhausted", "execution_failed", "lease_lost",
    "provider_result_unknown_unconfirmed", "cognitive_agenda_resume_fence_invalid", "lease_not_available", "session_pause_requested"])
  return `${status}_${reasons.has(result.reasonCode) ? result.reasonCode : "other_reason"}`
}
type QueueFailureFacts = Readonly<{
  sessionId: string; turnId: string; userId: string; rootTaskId: string; oldStepId: string; workerId: string
  steerClientMessageId: string; stateLoad: string; runtimeFailure: string; rootStage: "plan" | "execute_child" | "final" | "done"
  searchJobId: string; searchTarget: string; searchLocation: string
  runtimeFailureStage: string; runtimeFailureLocation: string; runtimeHelperFailure: string; agendaResumeReject: string; scoutProgress: string
  scoutAdapterPhase: string; scoutSearchEvidence: string
  modelCalls: number; childModelCalls: number; oldStepModelCalls: number; modelStartGateReached: boolean
  retirementUpdates: number; lostAcknowledgements: number; steerAccepted: boolean; plannedTask: boolean
  scoutVerified: boolean; waitReady: boolean; successorSawSteer: boolean
}>
const TURN_STATES = ["queued", "in_progress", "waiting_for_user", "waiting_for_approval", "waiting_for_dependency", "completed", "failed", "interrupted", "dead_lettered"] as const
const ROOT_STATES = ["queued", "running", "waiting_for_user", "waiting_for_approval", "waiting_for_dependency", "completed", "failed", "cancelled"] as const
const STEP_STATES = ["streaming", "completed", "interrupted", "failed", "waiting_for_tool", "waiting_for_user", "waiting_for_approval"] as const
const TASK_STATES = ["queued", "running", "waiting_for_dependency", "waiting_for_user", "waiting_for_approval", "completed", "failed", "cancelled"] as const
function safeCategory(value: unknown, allowed: readonly string[]): string {
  return typeof value === "string" && allowed.includes(value) ? value : value == null ? "missing" : "other"
}
function safeFailureCategory(value: unknown): string {
  return value == null ? "none" : safeCategory(value, ["persistence_conflict", "agenda_superseded_by_steer", "agenda_supersession_fenced",
    "agenda_supersession_commit_unconfirmed", "agenda_supersession_rollback_unconfirmed", "execution_failed", "lease_lost",
    "max_retries_exhausted", "provider_result_unknown_unconfirmed"])
}
const RUNTIME_FAILURE_MODULES = ["canonical-turn-runtime", "canonical-turn-state", "canonical-turn-agenda-resume", "turn-engine",
  "turn-engine-helpers", "turn-execution-loop", "turn-pre-agenda-resume", "turn-committed-agenda-resume", "turn-committed-agenda-supersession",
  "turn-committed-agenda-retirement-readback", "turn-engine-store", "root-task-store", "turn-queue", "lease-release"] as const
const AGENDA_RESUME_REJECTIONS = ["not_observed", "step_snapshot_invalid", "previous_step_invalid", "previous_closure_invalid",
  "previous_receipt_invalid", "agenda_missing", "agenda_mismatch", "steer_conflict",
  "successor_start_missing", "successor_start_ambiguous", "successor_root_event_invalid", "successor_start_payload_invalid",
  "successor_start_event_changed", "successor_start_order_invalid",
  "predecessor_changed", "closure_without_predecessor", "agenda_changed", "active_work_present", "model_start_present",
  "steer_changed", "inputs_changed", "successor_start_changed"] as const
const SCOUT_ADAPTER_PHASES = ["not_called", "task_scope_rejected", "model_call_entered", "model_scope_rejected",
  "model_scope_accepted", "search_tool_missing", "search_tool_call_emitted", "second_model_request_entered",
  "unexpected_round", "search_evidence_rejected", "structured_result_emitting", "structured_result_completed"] as const
function safeRuntimeFailureStage(error: unknown): string {
  const stack = error instanceof Error ? error.stack : undefined
  if (typeof stack !== "string") return "missing"
  const frame = stack.split("\n").find(line => /[/\\]src[/\\]runtime[/\\]/.test(line) && !line.includes(".test."))
  const module = frame && /[/\\]([a-z0-9-]+)\.ts(?::\d+)?/i.exec(frame)?.[1]
  return module && (RUNTIME_FAILURE_MODULES as readonly string[]).includes(module) ? module : frame ? "other" : "missing"
}
function safeRuntimeFailureLocation(error: unknown): string {
  const stack = error instanceof Error ? error.stack : undefined
  if (typeof stack !== "string") return "missing"
  const frame = stack.split("\n").find(line => /[/\\]src[/\\]runtime[/\\]/.test(line) && !line.includes(".test."))
  const match = frame && /[/\\]([a-z0-9-]+)\.ts:(\d+)(?::\d+)?/i.exec(frame)
  const module = match?.[1]
  const line = Number(match?.[2])
  if (!module || !(RUNTIME_FAILURE_MODULES as readonly string[]).includes(module)
    || !Number.isSafeInteger(line) || line < 1 || line > 9999) return frame ? "other" : "missing"
  return `${module}_line_${line}`
}
const TURN_ENGINE_HELPER_FAILURES: Readonly<Record<string, string>> = {
  "Pre-agenda retirement is inconsistent": "retirement_receipt_invalid",
  "Pre-agenda Step recovery is inconsistent": "pre_agenda_proof_inconsistent",
  "Pre-agenda Step was replaced": "pre_agenda_step_replaced",
  "Committed agenda no longer matches the current goal or plan": "committed_agenda_binding_invalid",
  "Pre-agenda Step context changed": "pre_agenda_context_binding_invalid",
  "Retired agenda receipt is invalid": "retired_agenda_receipt_invalid",
}
function safeTurnEngineHelperFailure(error: unknown, stage: string): string {
  if (stage !== "turn-engine-helpers") return "not_helper"
  if (!(error instanceof Error)) return "missing"
  return Object.hasOwn(TURN_ENGINE_HELPER_FAILURES, error.message) ? TURN_ENGINE_HELPER_FAILURES[error.message]! : "other"
}
function safeCount(value: unknown): number {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? Math.max(0, Math.min(99, parsed)) : 0
}
function yesNo(value: unknown): string { return value === true ? "yes" : value === false ? "no" : "unknown" }
function safeScoutSearchEvidence(search: unknown, expectedJobId: string): string {
  const value = record(search)
  const jobs = Array.isArray(value?.jobs) ? value.jobs.map(record).filter((job): job is Record<string, unknown> => job !== null) : []
  const expectedJob = jobs.find(job => job.id === expectedJobId)
  return `object_${yesNo(value !== null)}_page_one_${yesNo(value?.page === 1)}`
    + `_has_more_false_${yesNo(value?.hasMore === false)}_jobs_array_${yesNo(Array.isArray(value?.jobs))}`
    + `_job_count_${safeCount(jobs.length)}_expected_job_${yesNo(expectedJob !== undefined)}`
    + `_expected_source_greenhouse_${yesNo(expectedJob?.source === "greenhouse")}`
}
/** Failure-only projection of the exact fixture row and production read adapter result. */
async function safeScoutSearchSourceProjection(pool: Pool, input: Readonly<{
  userId: string; jobId: string; target: string; location: string
}>): Promise<string> {
  try {
    const row = await pool.query<{ count: unknown; ownerMatches: unknown; targetMatches: unknown; locationMatches: unknown; sourceMatches: unknown }>(`SELECT
      COUNT(*)::int AS "count", COALESCE(BOOL_AND("userId" = $2), false) AS "ownerMatches",
      COALESCE(BOOL_AND("role" ILIKE '%' || $3 || '%' OR "company" ILIKE '%' || $3 || '%' OR "description" ILIKE '%' || $3 || '%'), false) AS "targetMatches",
      COALESCE(BOOL_AND("location" ILIKE '%' || $4 || '%'), false) AS "locationMatches",
      COALESCE(BOOL_AND("source" = 'greenhouse'), false) AS "sourceMatches"
      FROM "Job" WHERE "id" = $1`, [input.jobId, input.userId, input.target, input.location])
    const fixture = row.rows[0]
    const search = await createPostgresReadToolDataSource(pool).searchJobs(input.userId, {
      target: input.target, location: input.location, page: 1, limit: 10,
    })
    return `fixture_count_${safeCount(fixture?.count)}_owner_${yesNo(fixture?.ownerMatches)}`
      + `_target_${yesNo(fixture?.targetMatches)}_location_${yesNo(fixture?.locationMatches)}`
      + `_source_${yesNo(fixture?.sourceMatches)}_reader_count_${safeCount(search.jobs.length)}`
      + `_reader_expected_${yesNo(search.jobs.some(job => job.id === input.jobId))}`
      + `_page_one_${yesNo(search.page === 1)}_has_more_false_${yesNo(search.hasMore === false)}`
  } catch { return "fixture_count_unavailable_reader_unavailable" }
}

/** Failure-only projection of the exact fixture row and production read adapter result. */
async function safeScoutSearchSourceProjection(pool: Pool, input: Readonly<{
  userId: string; jobId: string; target: string; location: string
}>): Promise<string> {
  try {
    const row = await pool.query<{ count: unknown; ownerMatches: unknown; targetMatches: unknown; locationMatches: unknown; sourceMatches: unknown }>(`SELECT
      COUNT(*)::int AS "count", COALESCE(BOOL_AND("userId" = $2), false) AS "ownerMatches",
      COALESCE(BOOL_AND("role" ILIKE '%' || $3 || '%' OR "company" ILIKE '%' || $3 || '%' OR "description" ILIKE '%' || $3 || '%'), false) AS "targetMatches",
      COALESCE(BOOL_AND("location" ILIKE '%' || $4 || '%'), false) AS "locationMatches",
      COALESCE(BOOL_AND("source" = 'greenhouse'), false) AS "sourceMatches"
      FROM "Job" WHERE "id" = $1`, [input.jobId, input.userId, input.target, input.location])
    const fixture = row.rows[0]
    const search = await createPostgresReadToolDataSource(pool).searchJobs(input.userId, {
      target: input.target, location: input.location, page: 1, limit: 10,
    })
    return `fixture_count_${safeCount(fixture?.count)}_owner_${yesNo(fixture?.ownerMatches)}`
      + `_target_${yesNo(fixture?.targetMatches)}_location_${yesNo(fixture?.locationMatches)}`
      + `_source_${yesNo(fixture?.sourceMatches)}_reader_count_${safeCount(search.jobs.length)}`
      + `_reader_expected_${yesNo(search.jobs.some(job => job.id === input.jobId))}`
      + `_page_one_${yesNo(search.page === 1)}_has_more_false_${yesNo(search.hasMore === false)}`
  } catch { return "fixture_count_unavailable_reader_unavailable" }
}

/** Read the exact Scout task before outer Root failure cleanup can rewrite it as cancelled. */
async function scoutFailureProjection(pool: Pool, input: Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; taskId: string; workerId: string; managerResult?: unknown
}>): Promise<string> {
  const manager = record(input.managerResult)
  const managerStatus = safeCategory(manager?.status, [...TASK_STATES, "retrying"])
  const managerFailure = manager?.failureReason == null ? "none" : safeCategory(manager.failureReason, [
    "invalid_structured_result", "task_graph_verification_unverified", "task_graph_verification_failed",
    "task_graph_verification_report_invalid", "turn_execution_failed", "budget_exhausted", "output_budget_exhausted",
    "lease_lost", "no_progress", "step_limit", "final_unverified", "model_incomplete", "evidence_missing",
    "evidence_conflict", "child_turn_missing", "child_resume_unavailable", "child_resume_evidence_unavailable",
    "subagent_role_unknown",
  ])
  try {
    const result = await pool.query<{
      status: unknown; failureReason: unknown; taskResult: unknown; modelStarted: unknown; modelCompleted: unknown
      modelUsage: unknown; toolEvents: unknown; taskCreated: unknown; taskStarted: unknown; taskCompleted: unknown
      taskFailed: unknown; taskCancelled: unknown; taskInterrupted: unknown; childSteps: unknown; toolSummary: unknown
    }>(`SELECT task."status", task."failureReason", task."result" AS "taskResult",
        COUNT(event."id") FILTER (WHERE event."type" = 'model.started')::int AS "modelStarted",
        COUNT(event."id") FILTER (WHERE event."type" = 'model.completed')::int AS "modelCompleted",
        COUNT(event."id") FILTER (WHERE event."type" = 'model.usage')::int AS "modelUsage",
        COUNT(event."id") FILTER (WHERE event."type" LIKE 'tool.%' OR event."type" LIKE 'tool_call.%'
          OR event."type" LIKE 'tool_result.%')::int AS "toolEvents",
        COUNT(event."id") FILTER (WHERE event."type" = 'task.created')::int AS "taskCreated",
        COUNT(event."id") FILTER (WHERE event."type" = 'task.started')::int AS "taskStarted",
        COUNT(event."id") FILTER (WHERE event."type" = 'task.completed')::int AS "taskCompleted",
        COUNT(event."id") FILTER (WHERE event."type" = 'task.failed')::int AS "taskFailed",
        COUNT(event."id") FILTER (WHERE event."type" = 'task.cancelled')::int AS "taskCancelled",
        COUNT(event."id") FILTER (WHERE event."type" = 'task.interrupted')::int AS "taskInterrupted",
        (SELECT jsonb_agg(jsonb_build_object('status', step."status", 'errorCode', step."errorCode")
          ORDER BY step."ordinal", step."attempt") FROM "agent_steps" AS step
          WHERE step."sessionId" = task."sessionId" AND step."turnId" = task."turnId" AND step."taskId" = task."id") AS "childSteps",
        (SELECT jsonb_agg(jsonb_build_object('type', item."type", 'toolName', item."content"->>'toolName',
          'status', COALESCE(item."content"->>'status', item."status"), 'errorCode', item."content"->>'errorCode')
          ORDER BY item."createdAt") FROM "agent_items" AS item
          WHERE item."sessionId" = task."sessionId" AND item."turnId" = task."turnId" AND item."taskId" = task."id"
            AND item."type" IN ('tool_call', 'tool_result')) AS "toolSummary"
      FROM "sub_agent_tasks" AS task
      JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $5
      JOIN "sub_agent_tasks" AS root ON root."id" = $4 AND root."sessionId" = task."sessionId"
        AND root."turnId" = task."turnId" AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL
        AND root."role" = 'orchestrator' AND root."taskType" = 'root' AND root."leaseOwner" = $6
      LEFT JOIN "agent_events" AS event ON event."sessionId" = task."sessionId"
        AND event."turnId" = task."turnId" AND event."taskId" = task."id"
      WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4
        AND task."parentTaskId" = $4 AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
      GROUP BY task."id", task."status", task."failureReason", task."result"`,
    [input.taskId, input.sessionId, input.turnId, input.rootTaskId, input.userId, input.workerId])
    if (result.rows.length !== 1) return `scout_capture_${result.rows.length === 0 ? "missing" : "ambiguous"}_manager_${managerStatus}_manager_failure_${managerFailure}`
    const row = result.rows[0]!, taskResult = record(row.taskResult)
    const report = record(taskResult?.taskGraphVerificationReport), structuredResult = record(taskResult?.structuredResult)
    const failureReason = row.failureReason == null ? "none" : safeCategory(row.failureReason, [
      "invalid_structured_result", "task_graph_verification_unverified", "task_graph_verification_failed",
      "task_graph_verification_report_invalid", "turn_execution_failed", "budget_exhausted", "output_budget_exhausted",
      "lease_lost", "no_progress", "step_limit", "final_unverified", "model_incomplete", "evidence_missing",
      "evidence_conflict", "child_turn_missing", "child_resume_unavailable", "child_resume_evidence_unavailable",
      "subagent_role_unknown",
    ])
    const verification = safeCategory(report?.status, ["passed", "failed", "unverified", "not_checked"])
    const structuredFailure = safeCategory(taskResult?.structuredOutputFailureCategory,
      ["missing_final_output", "result_too_large", "result_shape_invalid", "evidence_binding_invalid"])
    const childSteps = Array.isArray(row.childSteps) ? row.childSteps.map(record)
      .filter((step): step is Record<string, unknown> => step !== null).slice(0, 8).map(step => {
        const error = step.errorCode == null ? "none" : safeCategory(step.errorCode, ["turn_execution_failed", "invalid_output",
          "budget_exhausted", "output_budget_exhausted", "no_progress", "model_incomplete", "tool_execution_failed",
          "provider_result_unknown_unconfirmed", "lease_lost", "final_unverified"])
        return `${safeCategory(step.status, STEP_STATES)}_${error}`
      }).join(",") || "none" : "unavailable"
    const toolSummary = Array.isArray(row.toolSummary) ? row.toolSummary.map(record)
      .filter((item): item is Record<string, unknown> => item !== null).slice(0, 12).map(item => {
        const tool = safeCategory(item.toolName, ["jobs.search", "job.read", "scout.delegate", "scout.results", "agent.plan", "agent.wait"])
        const status = safeCategory(item.status, ["queued", "streaming", "completed", "failed", "waiting", "running", "cancelled"])
        const error = item.errorCode == null ? "none" : safeCategory(item.errorCode, ["tool_execution_failed", "invalid_output",
          "lease_lost", "tool_not_available", "tool_not_allowed", "budget_exhausted"])
        return `${tool}_${status}_${error}`
      }).join(",") || "none" : "unavailable"
    return `scout_capture_captured_manager_${managerStatus}_manager_failure_${managerFailure}`
      + `_task_${safeCategory(row.status, TASK_STATES)}_failure_${failureReason}`
      + `_result_${taskResult ? "object" : row.taskResult == null ? "missing" : "other"}`
      + `_result_status_${safeCategory(taskResult?.status, ["completed", "failed", "waiting", "waiting_for_user", "waiting_for_dependency"])}_final_text_${yesNo(typeof taskResult?.finalText === "string")}`
      + `_structured_result_${yesNo(structuredResult !== null)}_structured_role_${safeCategory(structuredResult?.role, ["scout", "analyst", "writer", "reviewer", "prepare"])}_structured_failure_${structuredFailure}`
      + `_verification_${verification}_verification_object_${yesNo(report !== null)}`
      + `_events_model_started_${safeCount(row.modelStarted)}_model_completed_${safeCount(row.modelCompleted)}`
      + `_model_usage_${safeCount(row.modelUsage)}_tool_${safeCount(row.toolEvents)}`
      + `_step_trace_${childSteps}_tool_trace_${toolSummary}`
      + `_task_created_${safeCount(row.taskCreated)}_task_started_${safeCount(row.taskStarted)}`
      + `_task_completed_${safeCount(row.taskCompleted)}_task_failed_${safeCount(row.taskFailed)}`
      + `_task_cancelled_${safeCount(row.taskCancelled)}_task_interrupted_${safeCount(row.taskInterrupted)}`
  } catch (error: unknown) {
    const databaseError = record(error)
    const databaseCode = databaseError?.code == null ? "missing" : safeCategory(databaseError.code,
      ["42601", "42703", "42P01", "42804", "42883", "22P02", "23505", "40001", "40P01", "08006"])
    const position = Number(databaseError?.position)
    const databasePosition = Number.isSafeInteger(position) && position > 0 && position <= 9999 ? position : "unknown"
    return `scout_capture_unavailable_manager_${managerStatus}_manager_failure_${managerFailure}_db_${databaseCode}_position_${databasePosition}`
  }
}

/** Failure-only projection. It emits closed statuses and booleans, never row identifiers or stored content. */
async function queueFailureDiagnostic(pool: Pool, facts: QueueFailureFacts, result?: QueueRetirementResult,
  startProofAtReject?: Promise<string>): Promise<string> {
  let durable = "projection_unavailable"
  try {
    const [turnResult, rootResult, stepsResult, inputResult, childResult, eventResult, itemResult] = await Promise.all([
      pool.query<{ status: unknown; ownerMatches: unknown; leaseLive: unknown; rootMatches: unknown }>(`SELECT turn."status",
        turn."leaseOwnerId" = $4 AS "ownerMatches", turn."leaseExpiresAt" > clock_timestamp() AS "leaseLive",
        turn."rootTaskId" = $5 AS "rootMatches" FROM "agent_turns" AS turn
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`,
      [facts.turnId, facts.sessionId, facts.userId, facts.workerId, facts.rootTaskId]),
      pool.query<{ status: unknown; failureReason: unknown; ownerMatches: unknown; leaseLive: unknown }>(`SELECT root."status",
        root."failureReason", root."leaseOwner" = $5 AS "ownerMatches", root."leaseExpiresAt" > clock_timestamp() AS "leaseLive"
        FROM "sub_agent_tasks" AS root JOIN "agent_sessions" AS session
          ON session."id" = root."sessionId" AND session."userId" = $4
        WHERE root."id" = $1 AND root."sessionId" = $2 AND root."turnId" = $3
          AND root."rootTaskId" = $1 AND root."parentTaskId" IS NULL`,
      [facts.rootTaskId, facts.sessionId, facts.turnId, facts.userId, facts.workerId]),
      pool.query<{ status: unknown; count: unknown }>(`SELECT "status", COUNT(*)::int AS "count" FROM "agent_steps"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 GROUP BY "status"`,
      [facts.sessionId, facts.turnId, facts.rootTaskId]),
      pool.query<{ status: unknown; consumedByStepId: unknown; consumedAt: unknown }>(`SELECT "status", "consumedByStepId", "consumedAt"
        FROM "agent_inputs" WHERE "sessionId" = $1 AND "userId" = $2 AND "targetTurnId" = $3
          AND "delivery" = 'steer' AND "clientMessageId" = $4`,
      [facts.sessionId, facts.userId, facts.turnId, facts.steerClientMessageId]),
      pool.query<{ status: unknown; result: unknown }>(`SELECT task."status", task."result"
        FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session
          ON session."id" = task."sessionId" AND session."userId" = $1
        WHERE task."sessionId" = $2 AND task."turnId" = $3
          AND task."rootTaskId" = $4 AND task."parentTaskId" = $4 AND task."taskType" = 'job_discovery'`,
      [facts.userId, facts.sessionId, facts.turnId, facts.rootTaskId]),
      pool.query<{ oldModelStarts: unknown; retirementReceipts: unknown }>(`SELECT
        COUNT(*) FILTER (WHERE event."type" = 'model.started' AND event."correlationId" = $4)::int AS "oldModelStarts",
        COUNT(*) FILTER (WHERE event."type" = 'step.completed' AND event."correlationId" = $4
          AND event."idempotencyKey" = $5)::int AS "retirementReceipts"
        FROM "agent_events" AS event WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3`,
      [facts.sessionId, facts.turnId, facts.rootTaskId, facts.oldStepId,
        `turn:${facts.turnId}:event:step-agenda-superseded:${facts.oldStepId}`]),
      pool.query<{ oldToolItems: unknown }>(`SELECT COUNT(*)::int AS "oldToolItems" FROM "agent_items"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "stepId" = $3 AND "type" IN ('tool_call', 'tool_result')`,
      [facts.sessionId, facts.turnId, facts.oldStepId]),
    ])
    const turn = turnResult.rows[0], root = rootResult.rows[0], event = eventResult.rows[0], item = itemResult.rows[0]
    const stepCount = (status: string) => safeCount(stepsResult.rows.filter(row => row.status === status)
      .reduce((sum, row) => sum + safeCount(row.count), 0))
    const otherStepCount = safeCount(stepsResult.rows.filter(row => safeCategory(row.status, STEP_STATES) === "other")
      .reduce((sum, row) => sum + safeCount(row.count), 0))
    const steer = inputResult.rows.length === 0 ? "missing" : inputResult.rows.length !== 1 ? "ambiguous"
      : inputResult.rows[0]?.status === "accepted" && inputResult.rows[0]?.consumedByStepId == null && inputResult.rows[0]?.consumedAt == null
        ? "pending" : inputResult.rows[0]?.status === "consumed" ? "consumed"
          : safeCategory(inputResult.rows[0]?.status, ["accepted", "queued", "consumed", "cancelled"])
    const childStates = childResult.rows.map(row => safeCategory(row.status, TASK_STATES))
    const childState = childStates.length === 0 ? "none" : childStates.length > 1 ? "multiple" : childStates[0]!
    const childResultRow = childResult.rows.length === 1 ? record(childResult.rows[0]?.result) : null
    const report = record(childResultRow?.taskGraphVerificationReport)
    const verification = safeCategory(report?.status, ["passed", "failed", "unverified", "not_checked"])
    durable = `turn_${safeCategory(turn?.status, TURN_STATES)}_turn_owner_${yesNo(turn?.ownerMatches)}_turn_lease_${yesNo(turn?.leaseLive)}`
      + `_root_${safeCategory(root?.status, ROOT_STATES)}_root_owner_${yesNo(root?.ownerMatches)}_root_lease_${yesNo(root?.leaseLive)}`
      + `_root_failure_${safeFailureCategory(root?.failureReason)}_root_bound_${yesNo(turn?.rootMatches)}`
      + `_steps_s${stepCount("streaming")}_c${stepCount("completed")}_i${stepCount("interrupted")}`
      + `_f${stepCount("failed")}_other${otherStepCount}`
      + `_steer_${steer}_children_${childState}_verification_${verification}`
      + `_old_model_starts_${safeCount(event?.oldModelStarts)}_retirement_receipts_${safeCount(event?.retirementReceipts)}`
      + `_old_tool_items_${safeCount(item?.oldToolItems)}`
  } catch { durable = "projection_unavailable" }
  const agendaStartProof = await agendaStartProofDiagnostic(pool, facts)
  const firstAgendaStartProof = startProofAtReject ? await startProofAtReject : agendaStartProof
  const updates = facts.retirementUpdates === 1 ? "updated" : facts.retirementUpdates === 0 ? "not_updated" : "unexpected_count"
  const ack = facts.lostAcknowledgements === 1 ? "lost" : facts.lostAcknowledgements === 0 ? "not_lost" : "unexpected_count"
  const count = (value: number) => safeCount(value)
  const searchProjection = await safeScoutSearchSourceProjection(pool, { userId: facts.userId, jobId: facts.searchJobId,
    target: facts.searchTarget, location: facts.searchLocation })
  return `fixture_queue_state_${safeCategory(facts.stateLoad, ["loaded", "not_called", "rejected_retired_agenda_resume_fence_invalid",
    "rejected_agenda_supersession_fenced", "rejected_engine_persistence_conflict", "rejected_other"])}_runtime_${safeCategory(facts.runtimeFailure,
      ["none", "engine_persistence_conflict", "agenda_supersession_fenced", "agenda_supersession_commit_unconfirmed", "other"])}_stage_${facts.rootStage}`
    + `_helper_${safeCategory(facts.runtimeHelperFailure, ["none", "not_helper", "missing", "retirement_receipt_invalid",
      "pre_agenda_proof_inconsistent", "pre_agenda_step_replaced", "committed_agenda_binding_invalid",
      "pre_agenda_context_binding_invalid", "retired_agenda_receipt_invalid", "other"])}_${facts.scoutProgress}`
    + `_scout_search_${facts.scoutSearchEvidence}_${searchProjection}`
    + `_scout_adapter_${safeCategory(facts.scoutAdapterPhase, SCOUT_ADAPTER_PHASES)}`
    + `_calls_${count(facts.modelCalls)}_child_calls_${count(facts.childModelCalls)}_old_step_calls_${count(facts.oldStepModelCalls)}`
    + `_planned_${yesNo(facts.plannedTask)}_scout_verified_${yesNo(facts.scoutVerified)}_wait_ready_${yesNo(facts.waitReady)}`
    + `_steer_seen_${yesNo(facts.successorSawSteer)}_steer_accepted_${yesNo(facts.steerAccepted)}`
    + `_model_start_gate_${facts.modelStartGateReached ? "reached" : "not_reached"}_retirement_${updates}_ack_${ack}`
    + `_runtime_stage_${safeCategory(facts.runtimeFailureStage, [...RUNTIME_FAILURE_MODULES, "none", "missing", "other"])}_result_${result ? safeQueueResultCategory(result) : "rejected"}_${durable}`
    + `_runtime_location_${facts.runtimeFailureLocation}`
    + `_agenda_rejection_${safeCategory(facts.agendaResumeReject, AGENDA_RESUME_REJECTIONS)}`
    + `_start_proof_at_reject_${firstAgendaStartProof}_final_${agendaStartProof}`
}
async function expireSyntheticAgendaLeases(
  pool: Pool,
  lease: Awaited<ReturnType<typeof claimTurnLease>>,
  rootTaskId: string,
): Promise<Date> {
  const client = await pool.connect()
  let transactionOpen = false, commitStarted = false, discard = false
  try {
    await client.query("BEGIN")
    transactionOpen = true
    await client.query("SELECT set_config('app.user_id', $1, true)", [lease.userId])
    const session = await client.query(
      `SELECT "id" FROM "agent_sessions"
       WHERE "id" = $1 AND "userId" = $2 AND "status" NOT IN ('aborted', 'archived') FOR UPDATE`,
      [lease.sessionId, lease.userId],
    )
    if (session.rowCount !== 1) throw new Error("fixture_queue_expiry_session_fenced")
    const turn = await client.query<{ rootTaskId: string | null }>(
      `SELECT "rootTaskId" FROM "agent_turns"
       WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "leaseOwnerId" = $4
         AND "leaseVersion" = $5 AND "rootTaskId" = $6 AND "leaseExpiresAt" = $7
         AND "status" = 'in_progress' FOR UPDATE`,
      [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, rootTaskId, lease.leaseExpiresAt],
    )
    if (turn.rowCount !== 1 || turn.rows[0]?.rootTaskId !== rootTaskId) throw new Error("fixture_queue_expiry_turn_fenced")
    const root = await client.query(
      `SELECT "id" FROM "sub_agent_tasks"
       WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1
         AND "parentTaskId" IS NULL AND "role" = 'orchestrator' AND "taskType" = 'root'
         AND "status" = 'running' AND "leaseOwner" = $4 AND "leaseExpiresAt" = $5
         AND "attemptCount" = 1 AND "interruptRequestedAt" IS NULL AND "failureReason" IS NULL
         AND "completedAt" IS NULL AND "closedAt" IS NULL AND "nextAttemptAt" IS NULL
       FOR UPDATE`,
      [rootTaskId, lease.sessionId, lease.turnId, lease.ownerId, lease.leaseExpiresAt],
    )
    if (root.rowCount !== 1) throw new Error("fixture_queue_expiry_root_fenced")
    const clock = await client.query<{ nowMs: string | number }>(
      `SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "nowMs"`,
    )
    const nowMs = Number(clock.rows[0]?.nowMs)
    if (!Number.isSafeInteger(nowMs)) throw new Error("fixture_queue_expiry_clock_unavailable")
    const recoveryNow = new Date(nowMs), expiredAt = new Date(nowMs - 1)
    const expiredTurn = await client.query(
      `UPDATE "agent_turns" SET "leaseOwnerId" = NULL, "leaseExpiresAt" = $7, "leaseStartedAt" = NULL,
         "revision" = "revision" + 1, "updatedAt" = $7
       WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "leaseOwnerId" = $4
         AND "leaseVersion" = $5 AND "rootTaskId" = $6 AND "leaseExpiresAt" = $8 AND "status" = 'in_progress'`,
      [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, rootTaskId, expiredAt, lease.leaseExpiresAt],
    )
    if (expiredTurn.rowCount !== 1) throw new Error("fixture_queue_expiry_turn_update_fenced")
    const expiredRoot = await client.query(
      `UPDATE "sub_agent_tasks" SET "leaseExpiresAt" = $6, "updatedAt" = $6
       WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1
         AND "parentTaskId" IS NULL AND "role" = 'orchestrator' AND "taskType" = 'root'
         AND "status" = 'running' AND "leaseOwner" = $4 AND "leaseExpiresAt" = $5
         AND "attemptCount" = 1 AND "interruptRequestedAt" IS NULL AND "failureReason" IS NULL
         AND "completedAt" IS NULL AND "closedAt" IS NULL AND "nextAttemptAt" IS NULL`,
      [rootTaskId, lease.sessionId, lease.turnId, lease.ownerId, lease.leaseExpiresAt, expiredAt],
    )
    if (expiredRoot.rowCount !== 1) throw new Error("fixture_queue_expiry_root_update_fenced")
    const readback = await client.query<{ turnExpired: boolean; rootExpired: boolean; sameExpiry: boolean }>(
      `SELECT turn."leaseOwnerId" IS NULL AND turn."leaseVersion" = $5 AND turn."leaseExpiresAt" = $6 AS "turnExpired",
         root."leaseOwner" = $7 AND root."attemptCount" = 1 AND root."leaseExpiresAt" = $6 AS "rootExpired",
         turn."leaseExpiresAt" = root."leaseExpiresAt" AS "sameExpiry"
       FROM "agent_turns" AS turn
       JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId"
         AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id" AND root."rootTaskId" = root."id"
       WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4`,
      [lease.turnId, lease.sessionId, lease.userId, rootTaskId, lease.leaseVersion, expiredAt, lease.ownerId],
    )
    if (readback.rowCount !== 1 || readback.rows[0]?.turnExpired !== true
      || readback.rows[0]?.rootExpired !== true || readback.rows[0]?.sameExpiry !== true)
      throw new Error("fixture_queue_expiry_readback_invalid")
    commitStarted = true
    await client.query("COMMIT")
    transactionOpen = false
    return recoveryNow
  } catch (error: unknown) {
    if (transactionOpen) {
      try { await client.query("ROLLBACK") } catch { discard = true }
    }
    if (commitStarted) discard = true
    throw error
  } finally { client.release(discard) }
}
async function crashedWorkerLease(pool: Pool, input: { userId: string; sessionId: string; turnId: string; rootTaskId: string; ownerId: string }) {
  const result = await pool.query<{ ownerId: unknown; leaseVersion: unknown; leaseStartedAt: Date | string; leaseExpiresAt: Date | string }>(`
    SELECT turn."leaseOwnerId" AS "ownerId", turn."leaseVersion", turn."leaseStartedAt", turn."leaseExpiresAt"
    FROM "agent_turns" AS turn JOIN "agent_sessions" AS session
      ON session."id" = turn."sessionId" AND session."userId" = turn."userId" AND session."id" = $2 AND session."userId" = $3
    JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."sessionId" = turn."sessionId"
      AND root."turnId" = turn."id" AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL
      AND root."role" = 'orchestrator' AND root."taskType" = 'root' AND root."status" = 'running'
      AND root."leaseOwner" = turn."leaseOwnerId" AND root."leaseExpiresAt" = turn."leaseExpiresAt"
    WHERE turn."id" = $1 AND turn."userId" = $3 AND turn."rootTaskId" = $4
      AND turn."status" = 'in_progress' AND turn."leaseOwnerId" = $5`,
  [input.turnId, input.sessionId, input.userId, input.rootTaskId, input.ownerId])
  const row = result.rows[0], leaseVersion = Number(row?.leaseVersion)
  const leaseStartedAt = row?.leaseStartedAt instanceof Date ? row.leaseStartedAt : new Date(row?.leaseStartedAt ?? "invalid")
  const leaseExpiresAt = row?.leaseExpiresAt instanceof Date ? row.leaseExpiresAt : new Date(row?.leaseExpiresAt ?? "invalid")
  if (result.rows.length !== 1 || row?.ownerId !== input.ownerId || !Number.isSafeInteger(leaseVersion)
    || !Number.isFinite(leaseStartedAt.getTime()) || !Number.isFinite(leaseExpiresAt.getTime())) throw new Error("fixture_crashed_worker_lease_invalid")
  return { turnId: input.turnId, sessionId: input.sessionId, userId: input.userId, ownerId: input.ownerId,
    leaseVersion, leaseStartedAt, leaseExpiresAt }
}
async function reclaimCrashedAgendaWorker(pool: Pool, input: { userId: string; sessionId: string; turnId: string; rootTaskId: string; ownerId: string }) {
  const lease = await crashedWorkerLease(pool, input)
  const recoveryNow = await expireSyntheticAgendaLeases(pool, lease, input.rootTaskId)
  const reclaimed = await reclaimExpiredTurns(pool, recoveryNow, 10)
  if (reclaimed.filter(row => row.turnId === input.turnId && row.sessionId === input.sessionId).length !== 1)
    throw new Error("fixture_crashed_worker_turn_not_reclaimed")
  return recoveryNow
}
async function retirementCutIsExact(pool: Pool, input: { userId: string; sessionId: string; turnId: string; rootTaskId: string;
  oldStepId: string; steerClientMessageId: string }): Promise<boolean> {
  const rows = await pool.query<{ stepStatus: unknown; stepError: unknown; stepCount: unknown; retirementCount: unknown;
    oldEffectCount: unknown; inputStatus: unknown; consumedByStepId: unknown }>(`
    SELECT old."status" AS "stepStatus", old."errorCode" AS "stepError",
      (SELECT COUNT(*)::text FROM "agent_steps" AS step WHERE step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4) AS "stepCount",
      (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId" = $2 AND event."turnId" = $3
        AND event."taskId" = $4 AND event."type" = 'step.completed' AND event."correlationId" = $5
        AND event."idempotencyKey" = 'turn:' || $3 || ':event:step-agenda-superseded:' || $5) AS "retirementCount",
      (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId" = $2 AND event."turnId" = $3
        AND event."correlationId" = $5 AND (event."type" IN ('model.started','model.completed','model.usage')
          OR event."type" LIKE 'tool.%' OR event."type" LIKE 'tool_call.%' OR event."type" LIKE 'tool_result.%')) AS "oldEffectCount",
      input."status" AS "inputStatus", input."consumedByStepId"
    FROM "agent_steps" AS old JOIN "agent_sessions" AS session
      ON session."id" = old."sessionId" AND session."userId" = $1
    JOIN "agent_turns" AS turn ON turn."id" = old."turnId" AND turn."sessionId" = old."sessionId"
      AND turn."userId" = $1 AND turn."rootTaskId" = $4
    LEFT JOIN "agent_inputs" AS input ON input."sessionId" = old."sessionId" AND input."targetTurnId" = old."turnId"
      AND input."userId" = $1 AND input."delivery" = 'steer' AND input."clientMessageId" = $6
    WHERE old."id" = $5 AND old."sessionId" = $2 AND old."turnId" = $3 AND old."taskId" = $4`,
  [input.userId, input.sessionId, input.turnId, input.rootTaskId, input.oldStepId, input.steerClientMessageId])
  const row = rows.rows[0]
  return rows.rows.length === 1 && row?.stepStatus === "interrupted" && row.stepError === "agenda_superseded_by_steer"
    && row.stepCount === "1" && row.retirementCount === "1" && row.oldEffectCount === "0"
    && row.inputStatus === "accepted" && row.consumedByStepId === null
}
async function successorAgendaCutIsExact(pool: Pool, input: { userId: string; sessionId: string; turnId: string; rootTaskId: string;
  steerClientMessageId: string }): Promise<boolean> {
  const steps = await pool.query<{ id: string; ordinal: number; status: string; attempt: number; completedAt: Date | null;
    inputThroughSequence: string | number; consumedInputIds: unknown }>(`
    SELECT step."id", step."ordinal", step."status", step."attempt", step."completedAt",
      step."inputThroughSequence", step."consumedInputIds"
    FROM "agent_steps" AS step JOIN "agent_sessions" AS session
      ON session."id" = step."sessionId" AND session."userId" = $1
    JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
      AND turn."userId" = $1 AND turn."rootTaskId" = $4
    WHERE step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4 ORDER BY step."ordinal"`,
  [input.userId, input.sessionId, input.turnId, input.rootTaskId])
  const inputRows = await pool.query<{ id: string; status: string; consumedByStepId: string | null; acceptedSequence: string | number }>(`
    SELECT input."id", input."status", input."consumedByStepId", input."acceptedSequence"
    FROM "agent_inputs" AS input JOIN "agent_sessions" AS session
      ON session."id" = input."sessionId" AND session."userId" = $1
    WHERE input."sessionId" = $2 AND input."userId" = $1 AND input."targetTurnId" = $3
      AND input."delivery" = 'steer' AND input."clientMessageId" = $4`,
  [input.userId, input.sessionId, input.turnId, input.steerClientMessageId])
  const old = steps.rows[0], successor = steps.rows[1], accepted = inputRows.rows[0]
  if (steps.rows.length !== 2 || inputRows.rows.length !== 1 || !old || !successor || !accepted) return false
  const events = await pool.query<{ agendas: unknown; modelStarts: unknown }>(`SELECT
      COUNT(*) FILTER (WHERE event."type" = 'cognitive.agenda' AND event."actor" = 'orchestrator'
        AND event."itemId" IS NULL AND event."correlationId" = $4)::text AS "agendas",
      COUNT(*) FILTER (WHERE event."type" = 'model.started' AND event."correlationId" = $4)::text AS "modelStarts"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session
      ON session."id" = event."sessionId" AND session."userId" = $1
    WHERE event."sessionId" = $2 AND event."turnId" = $3 AND event."taskId" = $5`,
  [input.userId, input.sessionId, input.turnId, successor.id, input.rootTaskId])
  return old.status === "interrupted" && old.ordinal === 0 && successor.ordinal === 1 && successor.status === "streaming"
    && successor.attempt === 1 && successor.completedAt === null && accepted.status === "consumed"
    && accepted.consumedByStepId === successor.id && String(successor.inputThroughSequence) === String(accepted.acceptedSequence)
    && Array.isArray(successor.consumedInputIds) && successor.consumedInputIds.includes(accepted.id)
    && events.rows[0]?.agendas === "1" && events.rows[0]?.modelStarts === "0"
}
async function queueRetirementWitness(pool: Pool, commands: Awaited<ReturnType<typeof webCommands>>, mode: QueueRetirementMode): Promise<void> {
  const suffix = randomUUID(), userId = `agenda-queue-owner-${suffix}`, sessionId = `agenda-queue-session-${suffix}`
  const objective = "Find one software engineering role in Dublin", steerText = "Continue the bounded Dublin search under the accepted candidate-count criterion"
  const verificationRequirements = { schemaVersion: "agent-harness.v2.objective-requirements.v1" as const,
    requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte" as const, minimum: 1 } }] }
  const searchInput = { target: "Software Engineer", location: "Dublin", page: 1, limit: 10 }
  const jobId = randomUUID()
  const planCallId = `plan:agenda-queue:${suffix}`, waitCallId = `wait:agenda-queue:${suffix}`
  const originalAgendaCommitted = gate(), holdOriginal = gate(), modelStartAdmission = gate(), releaseModelStart = gate()
  const originalAbort = new AbortController(), active = new TurnExecutionRegistry()
  let turnId: string | undefined, oldRun: Promise<unknown> | undefined, queueRun: Promise<QueueRetirementResult> | undefined
  let originalRuntime: Awaited<ReturnType<typeof createCanonicalTurnRuntime>> | undefined
  let runtime: Awaited<ReturnType<typeof createCanonicalTurnRuntime>> | undefined, joined = false
  try {
    await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
      [userId, `${userId}@example.invalid`])
    await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
    await pool.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "url", "description", "source", "updatedAt")
      VALUES ($1, $2, 'Agenda Resume Fixture', 'Software Engineer', 'Dublin', 'saved',
        'https://jobs.example.invalid/agenda-resume-fixture', 'Bounded local TaskGraph evidence', 'greenhouse', CURRENT_TIMESTAMP)`, [jobId, userId])
    const started = await commands.start.start({ sessionId, userId, clientMessageId: `agenda-queue-start-${suffix}`,
      source: "user", objective, content: [{ type: "text", text: objective }], verificationRequirements })
    if (started.disposition !== "started") throw new Error("fixture_queue_objective_not_started")
    turnId = started.turnId
    const persistedTurn = await pool.query<{ input: unknown; executionMode: string | null }>(`SELECT "input", "executionMode"
      FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`, [turnId, sessionId, userId])
    const persistedInput = record(persistedTurn.rows[0]?.input)
    if (persistedTurn.rows.length !== 1 || persistedTurn.rows[0]?.executionMode !== "canonical_task_graph"
      || canonicalJson(persistedInput?.intent ?? null) !== canonicalJson(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
      || canonicalJson(persistedInput?.verificationRequirements ?? null) !== canonicalJson(verificationRequirements)) {
      throw new Error("fixture_queue_objective_task_graph_prerequisite_missing")
    }
    const oldLease = await claimTurnLease(pool, { turnId, sessionId, ownerId: `agenda-queue-old-${suffix}` }, new Date(), 300_000)
    const root = await createPgRootTaskStore(pool).ensure({ lease: oldLease, goal: objective, modelProfileSnapshot: toRepositoryJson(profile) })
    const oldState = await loadCanonicalTurnState(pool, oldLease)
    if (!oldState.ordinaryObjectiveContextBinding) throw new Error("fixture_queue_objective_binding_missing")
    const originalStream = vi.fn(async function* () { throw new Error("fixture_queue_old_model_unexpected") })
    originalRuntime = await createCanonicalTurnRuntime(pool, { workerId: oldLease.ownerId,
      productionFlags: { taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true,
        consumeWaitOutcomes: true, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false },
      taskGraphCommandPort: createPgTaskGraphCommandPort(pool), taskGraphTemplates: TASK_GRAPH_TEMPLATES,
      modelRuntimeFactory: () => ({ adapter: { id: "fixture-queue-old", profile, stream: originalStream }, registry: {} as never, candidates: [] }),
      authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
        settleUnknown: async () => undefined, settle: async () => undefined }),
      turnEngineStoreFactory: (runtimePool, terminalGuard) => {
        const baseStore = createPgTurnEngineStore(runtimePool, terminalGuard)
        return { ...baseStore, async appendEvent(input, proof) {
          const event = await baseStore.appendEvent(input, proof)
          if (input.type === COGNITIVE_AGENDA_EVENT_TYPE) {
            originalAgendaCommitted.resolve()
            await holdOriginal.promise
            if (originalAbort.signal.aborted) throw new Error("fixture_queue_old_worker_stopped")
          }
          return event
        } }
      } })
    oldRun = originalRuntime.execute({ lease: oldLease, signal: originalAbort.signal })
    void oldRun.catch(() => undefined)
    await bounded(Promise.race([originalAgendaCommitted.promise,
      oldRun.then(() => { throw new Error("fixture_queue_old_worker_finished_early") }, () => { throw new Error("fixture_queue_old_worker_failed_early") })]),
    "fixture_queue_old_agenda_timeout")
    const agendaStep = await pool.query<{ stepId: string; agendaCount: number; effectCount: string }>(`SELECT step."id" AS "stepId",
      (SELECT COUNT(*)::int FROM "agent_events" AS agenda WHERE agenda."sessionId" = step."sessionId"
        AND agenda."turnId" = step."turnId" AND agenda."taskId" = step."taskId" AND agenda."type" = 'cognitive.agenda'
        AND agenda."actor" = 'orchestrator' AND agenda."itemId" IS NULL AND agenda."correlationId" = step."id"
        AND agenda."payload"->>'stepId' = step."id") AS "agendaCount",
      (SELECT COUNT(*)::text FROM "agent_events" AS effect WHERE effect."sessionId" = step."sessionId"
        AND effect."turnId" = step."turnId" AND effect."correlationId" = step."id"
        AND (effect."type" IN ('model.started', 'model.completed', 'model.usage') OR effect."type" LIKE 'tool.%'
          OR effect."type" LIKE 'tool_call.%' OR effect."type" LIKE 'tool_result.%')) AS "effectCount"
      FROM "agent_steps" AS step JOIN "agent_sessions" AS session
        ON session."id" = step."sessionId" AND session."userId" = $1
      JOIN "agent_turns" AS turn ON turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"
        AND turn."userId" = $1 AND turn."rootTaskId" = $4
      WHERE step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4
        AND step."ordinal" = 0 AND step."attempt" = 1 AND step."status" = 'streaming' AND step."errorCode" IS NULL` ,
    [userId, sessionId, turnId, root.id])
    if (agendaStep.rows.length !== 1 || agendaStep.rows[0]?.agendaCount !== 1 || agendaStep.rows[0]?.effectCount !== "0")
      throw new Error("fixture_queue_old_step_persisted_state_invalid")
    const oldStep = { stepId: agendaStep.rows[0]!.stepId }

    const steerClientMessageId = `agenda-queue-steer-${suffix}`
    let steerAccepted = false
    if (mode !== "after_context_before_model_start") {
      const accepted = await commands.steer.steer({ sessionId, userId, clientMessageId: steerClientMessageId,
        source: "user", expectedTurnId: turnId, content: [{ type: "text", text: steerText }] })
      if (accepted.disposition !== "steered") throw new Error("fixture_queue_steer_not_accepted")
      steerAccepted = true
    }
    let recoveryNow = await expireSyntheticAgendaLeases(pool, oldLease, root.id)
    const reclaimed = await reclaimExpiredTurns(pool, recoveryNow, 10)
    if (reclaimed.filter(row => row.turnId === turnId && row.sessionId === sessionId).length !== 1)
      throw new Error("fixture_queue_turn_not_reclaimed")

    const ack = mode === "process_restart_cuts"
      ? { pool, updates: () => 0, realCommits: () => 0, lostAcknowledgements: () => 0, discardedClients: () => 0 }
      : loseRetirementCommitAcknowledgement(pool, oldStep.stepId)
    let modelCalls = 0, childModelCalls = 0, oldStepModelCalls = 0, successorSawSteer = false
    let scoutVerified = false, waitReady = false
    let scoutAdapterPhase: typeof SCOUT_ADAPTER_PHASES[number] = "not_called"
    let queueStateLoad = "not_called", queueRuntimeFailure = "none", queueRuntimeFailureStage = "none", queueRuntimeFailureLocation = "none"
    let queueAgendaResumeReject = "not_observed", queueAgendaStartProofAtReject: Promise<string> | undefined
    let queueRuntimeHelperFailure = "none", scoutProgress = "not_captured", scoutSearchEvidence = "not_observed", modelStartGateReached = false
    let rootStage: "plan" | "execute_child" | "final" | "done" = "plan"
    let plannedTaskId: string | undefined
    const workerId = `agenda-queue-new-${suffix}`
    const failureFacts = (): QueueFailureFacts => ({ sessionId, turnId: turnId!, userId, rootTaskId: root.id, oldStepId: oldStep.stepId,
      workerId, steerClientMessageId, stateLoad: queueStateLoad, runtimeFailure: queueRuntimeFailure, runtimeFailureStage: queueRuntimeFailureStage,
      runtimeFailureLocation: queueRuntimeFailureLocation, agendaResumeReject: queueAgendaResumeReject,
      searchJobId: jobId, searchTarget: searchInput.target, searchLocation: searchInput.location,
      runtimeHelperFailure: queueRuntimeHelperFailure, scoutProgress, scoutAdapterPhase, scoutSearchEvidence, rootStage,
      modelCalls, childModelCalls, oldStepModelCalls, modelStartGateReached, retirementUpdates: ack.updates(),
      lostAcknowledgements: ack.lostAcknowledgements(), steerAccepted, plannedTask: plannedTaskId !== undefined,
      scoutVerified, waitReady, successorSawSteer })
    const childExecutor = createProductionChildExecutor({ pool, authorizeUsage: async () => ({ outputReservationRequired: false,
      maxOutputTokens: null, settleUnknown: async () => undefined, settle: async () => undefined }),
      modelRuntimeFactory: ({ task }) => {
        if (task.userId !== userId || task.sessionId !== sessionId || task.turnId !== turnId
          || task.rootTaskId !== root.id || task.parentTaskId !== root.id || task.role !== "scout") {
          scoutAdapterPhase = "task_scope_rejected"
          throw new Error("fixture_queue_scout_scope_mismatch")
        }
        let scoutRound = 0
        const searchCallId = `search:agenda-queue:${suffix}`
        const scoutAdapter: ModelAdapter = { id: "fixture-agenda-queue-scout", profile, async *stream(request) {
          childModelCalls += 1
          scoutAdapterPhase = "model_call_entered"
          if (request.metadata.userId !== userId || request.metadata.sessionId !== sessionId
            || request.metadata.turnId !== turnId || request.metadata.taskId !== task.id) {
            scoutAdapterPhase = "model_scope_rejected"
            throw new Error("fixture_queue_scout_model_scope_mismatch")
          }
          scoutAdapterPhase = "model_scope_accepted"
          scoutRound += 1
          if (scoutRound === 1) {
            if (!request.tools.some(tool => record(tool)?.name === "jobs.search")) {
              scoutAdapterPhase = "search_tool_missing"
              throw new Error("fixture_queue_jobs_search_missing")
            }
            scoutAdapterPhase = "search_tool_call_emitted"
            yield { type: "tool_call_completed", callId: searchCallId, name: "jobs.search", arguments: searchInput }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          if (scoutRound !== 2) {
            scoutAdapterPhase = "unexpected_round"
            throw new Error("fixture_queue_scout_unexpected_round")
          }
          scoutAdapterPhase = "second_model_request_entered"
          const search = record(latestToolResult(request, searchCallId))
          const jobs = Array.isArray(search?.jobs) ? search.jobs.map(record) : []
          const job = jobs.find(candidate => candidate?.id === jobId)
          scoutSearchEvidence = safeScoutSearchEvidence(search, jobId)
          if (!search || search.page !== 1 || search.hasMore !== false || !job || job.source !== "greenhouse") {
            scoutAdapterPhase = "search_evidence_rejected"
            throw new Error("fixture_queue_search_evidence_missing")
          }
          const evidenceId = `read:job:${jobId}`
          scoutAdapterPhase = "structured_result_emitting"
          yield { type: "text_delta", text: JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "scout",
            status: "completed", candidates: [{ jobId, source: "greenhouse", url: null, evidenceIds: [evidenceId] }],
            evidence: [{ id: evidenceId, kind: "job", ref: jobId, source: "greenhouse" }],
            summary: "Found one owner-scoped engineering role" }) }
          yield { type: "completed", finishReason: "stop" }
          scoutAdapterPhase = "structured_result_completed"
        } }
        return scoutAdapter
      } })
    const taskGraphCommandPort = createPgTaskGraphCommandPort(pool)
    const adapter: ModelAdapter = { id: "fixture-queue-recovery", profile, async *stream(request) {
      modelCalls += 1
      if (request.metadata.stepId === oldStep.stepId) oldStepModelCalls += 1
      if (request.metadata.stepId !== oldStep.stepId && JSON.stringify(request.messages).includes(steerText)) successorSawSteer = true
      if (request.metadata.userId !== userId || request.metadata.sessionId !== sessionId || request.metadata.turnId !== turnId
        || request.metadata.taskId !== root.id) throw new Error("fixture_queue_root_model_scope_mismatch")
      if (rootStage === "plan") {
        if (!request.tools.some(tool => record(tool)?.name === "agent.plan")) throw new Error("fixture_queue_agent_plan_missing")
        rootStage = "execute_child"
        yield { type: "tool_call_completed", callId: planCallId, name: "agent.plan", arguments: {
          expectedRevision: 0,
          nodes: [{ key: "agenda-scout", templateId: "scout", goal: "Search Dublin for one engineering role",
            successCriteria: ["Return one evidence-bound candidate"], dependsOn: [],
            verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
              criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } }],
        } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (rootStage === "execute_child") {
        const plan = record(latestToolResult(request, planCallId))
        if (plan?.status !== "accepted" || plan.revision !== 1) throw new Error("fixture_queue_plan_not_accepted")
        if (!request.tools.some(tool => record(tool)?.name === "agent.wait")) throw new Error("fixture_queue_agent_wait_missing")
        const queued = await pool.query<{ id: string; status: string }>(`SELECT task."id", task."status" FROM "sub_agent_tasks" AS task
          JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $1
          WHERE task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4 AND task."parentTaskId" = $4
            AND task."role" = 'scout' AND task."taskType" = 'job_discovery' AND task."goal" = 'Search Dublin for one engineering role'
          ORDER BY task."createdAt"`, [userId, sessionId, turnId, root.id])
        if (queued.rows.length !== 1 || queued.rows[0]?.status !== "queued") throw new Error("fixture_queue_planned_scout_missing")
        plannedTaskId = queued.rows[0]!.id
        let managerResult: unknown
        try { managerResult = await runtime!.manager.run({ taskId: plannedTaskId, sessionId, rootTaskId: root.id, ownerId: workerId }, childExecutor) }
        catch (error: unknown) {
          scoutProgress = await scoutFailureProjection(pool, { userId, sessionId, turnId: turnId!, rootTaskId: root.id,
            taskId: plannedTaskId, workerId })
          throw error
        }
        const child = record(managerResult)
        scoutProgress = await scoutFailureProjection(pool, { userId, sessionId, turnId: turnId!, rootTaskId: root.id,
          taskId: plannedTaskId, workerId, managerResult })
        if (child?.status !== "completed") throw new Error("fixture_queue_scout_not_completed")
        const persisted = await pool.query<{ status: string; failureReason: string | null; result: unknown }>(`SELECT task."status", task."failureReason", task."result"
          FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session
            ON session."id" = task."sessionId" AND session."userId" = $2
          WHERE task."id" = $1 AND task."sessionId" = $3 AND task."turnId" = $4
            AND task."rootTaskId" = $5 AND task."parentTaskId" = $5`, [plannedTaskId, userId, sessionId, turnId, root.id])
        const report = record(record(persisted.rows[0]?.result)?.taskGraphVerificationReport)
        if (persisted.rows.length !== 1 || persisted.rows[0]?.status !== "completed" || persisted.rows[0]?.failureReason !== null
          || report?.status !== "passed") throw new Error("fixture_queue_scout_verification_missing")
        scoutVerified = true
        rootStage = "final"
        yield { type: "tool_call_completed", callId: waitCallId, name: "agent.wait", arguments: {
          idempotencyKey: waitCallId, taskIds: [plannedTaskId], mode: "all", timeoutMs: 30_000,
        } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (rootStage === "final") {
        const wait = record(latestToolResult(request, waitCallId))
        const tasks = Array.isArray(wait?.tasks) ? wait.tasks.map(record) : []
        if (wait?.status !== "ready" || tasks.length !== 1 || tasks[0]?.status !== "completed"
          || tasks[0]?.taskId !== plannedTaskId || tasks[0]?.role !== "scout") throw new Error("fixture_queue_wait_result_invalid")
        waitReady = true
        rootStage = "done"
        yield { type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.final", response: "The accepted objective is complete." }) }
        yield { type: "completed", finishReason: "stop" }
        return
      }
      throw new Error("fixture_queue_root_reached_unexpected_stage")
    } }
    const modelRuntime: HarnessModelRuntime = { adapter, registry: {} as never, candidates: [] }
    runtime = await createCanonicalTurnRuntime(pool, { workerId, now: () => recoveryNow,
      stateLoader: async (statePool, stateLease, stateNow, stateOptions) => {
        try {
          const state = await loadCanonicalTurnState(statePool, stateLease, stateNow, { ...stateOptions,
            onAgendaResumeRejected: reason => {
              queueAgendaResumeReject = reason
              if (reason === "successor_start_missing") queueAgendaStartProofAtReject ??= agendaStartProofDiagnostic(pool, failureFacts())
            } })
          queueStateLoad = "loaded"
          return state
        } catch (error: unknown) {
          queueStateLoad = `rejected_${resumedFailureCategory(error)}`
          throw error
        }
      },
      productionFlags: { taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true,
        consumeWaitOutcomes: true, canonicalAutomationEnabled: false, turnBoundaryCompactionEnabled: false },
      taskGraphCommandPort, taskGraphTemplates: TASK_GRAPH_TEMPLATES,
      modelRuntimeFactory: () => modelRuntime,
      authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
        settleUnknown: async () => undefined, settle: async () => undefined }),
      turnEngineStoreFactory: (_runtimePool, terminalGuard) => {
        const store = createPgTurnEngineStore(ack.pool, terminalGuard)
        return { ...store, async appendEvent(input, proof) {
          if (mode === "after_context_before_model_start" && input.type === "model.started" && input.correlationId === oldStep.stepId) {
            modelStartGateReached = true
            modelStartAdmission.resolve()
            await releaseModelStart.promise
          }
          return store.appendEvent(input, proof)
        } }
      } })
    let retirementCrashVerified = mode !== "process_restart_cuts", successorAgendaCrashVerified = mode !== "process_restart_cuts"
    if (mode === "process_restart_cuts") {
      const retirementOwner = `agenda-process-retirement-${suffix}`
      const retirementWorker = startProcessWorker({ cut: "after_retirement", userId, sessionId, turnId: turnId!,
        ownerId: retirementOwner, oldStepId: oldStep.stepId, profile, now: recoveryNow.toISOString() })
      expect(await killProcessAtBarrier(retirementWorker, "RETIREMENT_BARRIER_REACHED")).toBe(true)
      expect(await retirementCutIsExact(pool, { userId, sessionId, turnId: turnId!, rootTaskId: root.id,
        oldStepId: oldStep.stepId, steerClientMessageId })).toBe(true)
      retirementCrashVerified = true
      recoveryNow = await reclaimCrashedAgendaWorker(pool, { userId, sessionId, turnId: turnId!, rootTaskId: root.id, ownerId: retirementOwner })

      const agendaOwner = `agenda-process-successor-${suffix}`
      const agendaWorker = startProcessWorker({ cut: "successor_agenda", userId, sessionId, turnId: turnId!,
        ownerId: agendaOwner, oldStepId: oldStep.stepId, profile, now: recoveryNow.toISOString() })
      expect(await killProcessAtBarrier(agendaWorker, "SUCCESSOR_AGENDA_BARRIER_REACHED")).toBe(true)
      expect(await successorAgendaCutIsExact(pool, { userId, sessionId, turnId: turnId!, rootTaskId: root.id, steerClientMessageId })).toBe(true)
      successorAgendaCrashVerified = true
      recoveryNow = await reclaimCrashedAgendaWorker(pool, { userId, sessionId, turnId: turnId!, rootTaskId: root.id, ownerId: agendaOwner })
    }
    queueRun = runTurnJob({ data: { turnId, sessionId, ownerId: workerId }, attemptsMade: TURN_MAX_ATTEMPTS - 1 },
      { pool, execute: async input => {
        try { return await runtime!.execute(input) }
        catch (error: unknown) {
          queueRuntimeFailure = resumedFailureCategory(error)
          queueRuntimeFailureStage = safeRuntimeFailureStage(error)
          queueRuntimeFailureLocation = safeRuntimeFailureLocation(error)
          queueRuntimeHelperFailure = safeTurnEngineHelperFailure(error, queueRuntimeFailureStage)
          throw error
        }
      }, now: () => recoveryNow,
        leaseMs: 300_000, heartbeatMs: 60_000, active })
    void queueRun.catch(() => undefined)
    if (mode === "after_context_before_model_start") {
      await bounded(Promise.race([modelStartAdmission.promise,
        queueRun.then(async result => { throw new Error(await queueFailureDiagnostic(pool, failureFacts(), result, queueAgendaStartProofAtReject)) }, async error => {
          const diagnostic = await queueFailureDiagnostic(pool, failureFacts(), undefined, queueAgendaStartProofAtReject)
          throw new Error(`fixture_queue_failed_before_model_start_${resumedFailureCategory(error)}_${diagnostic}`)
        })]), "fixture_queue_model_start_timeout")
      const accepted = await commands.steer.steer({ sessionId, userId, clientMessageId: steerClientMessageId,
        source: "user", expectedTurnId: turnId, content: [{ type: "text", text: steerText }] })
      if (accepted.disposition !== "steered") throw new Error("fixture_queue_steer_not_accepted")
      steerAccepted = true
      releaseModelStart.resolve()
    }
    const result = await bounded(queueRun, "fixture_queue_run_timeout")
    const resultDiagnostic = result.status === "completed" ? "" : await queueFailureDiagnostic(pool, failureFacts(), result, queueAgendaStartProofAtReject)
    expect(result.status, resultDiagnostic).toBe("completed")
    const expectedCommitAcks = mode === "process_restart_cuts" ? 0 : 1
    expect(ack.updates()).toBe(expectedCommitAcks)
    expect(ack.realCommits()).toBe(expectedCommitAcks)
    expect(ack.lostAcknowledgements()).toBe(expectedCommitAcks)
    expect(ack.discardedClients()).toBe(expectedCommitAcks)
    expect(modelCalls).toBe(3)
    expect(childModelCalls).toBe(2)
    expect(oldStepModelCalls).toBe(0)
    expect(successorSawSteer).toBe(true)

    const steps = await pool.query<{ id: string; ordinal: number; status: string; errorCode: string | null;
      inputThroughSequence: string | number; consumedInputIds: unknown; inputTokens: number; outputTokens: number; estimatedCostUsd: number }>(
      `SELECT "id", "ordinal", "status", "errorCode", "inputThroughSequence", "consumedInputIds", "inputTokens", "outputTokens", "estimatedCostUsd"
       FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 ORDER BY "ordinal"`, [sessionId, turnId, root.id])
    const oldRow = steps.rows.find(step => step.id === oldStep.stepId)
    const successor = steps.rows.find(step => step.id !== oldStep.stepId)
    const inputs = await pool.query<{ id: string; status: string; consumedByStepId: string | null; acceptedSequence: string | number; eventId: string }>(
      `SELECT input."id", input."status", input."consumedByStepId", input."acceptedSequence", accepted."id" AS "eventId"
       FROM "agent_inputs" AS input JOIN "agent_events" AS accepted
         ON accepted."sessionId" = input."sessionId" AND accepted."turnId" = input."targetTurnId"
        AND accepted."sequence" = input."acceptedSequence" AND accepted."type" = 'input.accepted'
       WHERE input."sessionId" = $1 AND input."userId" = $2 AND input."targetTurnId" = $3
         AND input."delivery" = 'steer' AND input."clientMessageId" = $4`, [sessionId, userId, turnId, steerClientMessageId])
    const input = inputs.rows[0]
    const closes = await pool.query<{ id: string; exact: boolean }>(`SELECT event."id",
       event."actor" = 'orchestrator' AND event."itemId" IS NULL AND event."causationId" = $4
       AND event."idempotencyKey" = $6
       AND event."payload" = jsonb_build_object('stepId', $1::text, 'taskId', $2::text, 'status', 'interrupted', 'errorCode', 'agenda_superseded_by_steer') AS "exact"
      FROM "agent_events" AS event WHERE event."sessionId" = $5 AND event."turnId" = $3 AND event."taskId" = $2
        AND event."type" = 'step.completed' AND event."correlationId" = $1`,
    [oldStep.stepId, root.id, turnId, input?.eventId ?? "", sessionId, `turn:${turnId}:event:step-agenda-superseded:${oldStep.stepId}`])
    const starts = successor && closes.rows[0] ? await pool.query<{ exact: boolean }>(`SELECT
       event."actor" = 'orchestrator' AND event."itemId" IS NULL AND event."causationId" = $4
       AND event."idempotencyKey" = $7 AND event."payload" = jsonb_build_object('stepId', $1::text, 'ordinal', $2::integer, 'taskId', $3::text) AS "exact"
      FROM "agent_events" AS event WHERE event."sessionId" = $5 AND event."turnId" = $6 AND event."taskId" = $3
        AND event."type" = 'step.started' AND event."correlationId" = $1`,
    [successor.id, successor.ordinal, root.id, closes.rows[0].id, sessionId, turnId, `turn:${turnId}:event:step-started:${successor.id}`]) : { rows: [] }
    const residual = await pool.query<{ oldEffects: string; oldToolItems: string; dlq: string; successorStarts: string }>(`SELECT
      (SELECT COUNT(*) FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "correlationId" = $3
        AND ("type" IN ('model.started', 'model.completed', 'model.usage') OR "type" LIKE 'tool.%'
          OR "type" LIKE 'tool_call.%' OR "type" LIKE 'tool_result.%'))::text AS "oldEffects",
      (SELECT COUNT(*) FROM "agent_items" WHERE "sessionId" = $1 AND "turnId" = $2 AND "stepId" = $3
        AND "type" IN ('tool_call', 'tool_result'))::text AS "oldToolItems",
      (SELECT COUNT(*) FROM "agent_outbox" WHERE "topic" = 'agent.turn.dlq' AND "aggregateId" = $2)::text AS "dlq",
      (SELECT COUNT(*) FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $4
        AND "type" = 'model.started' AND "actor" = 'orchestrator' AND "itemId" IS NULL
        AND "correlationId" = $5 AND "idempotencyKey" = $6)::text AS "successorStarts"`,
    [sessionId, turnId, oldStep.stepId, root.id, successor?.id ?? "", `turn:${turnId}:event:model-started:${successor?.id ?? ""}`])
    const oldUsageZero = oldRow !== undefined && Number(oldRow.inputTokens) === 0 && Number(oldRow.outputTokens) === 0
      && Number(oldRow.estimatedCostUsd) === 0
    const steerConsumedBySuccessor = Boolean(input && successor && input.status === "consumed"
      && input.consumedByStepId === successor.id && String(successor.inputThroughSequence) === String(input.acceptedSequence)
      && Array.isArray(successor.consumedInputIds) && successor.consumedInputIds.includes(input.id))
    const completedSuccessorSteps = steps.rows.length > 1 && steps.rows.every(step =>
      step.id === oldStep.stepId ? step.status === "interrupted" : step.status === "completed")
    const witness = {
      successorStepsCompleted: completedSuccessorSteps,
      originalStepRetired: oldRow?.status === "interrupted" && oldRow.errorCode === "agenda_superseded_by_steer",
      originalUsageZero: oldUsageZero,
      successorCompleted: successor?.ordinal === 1 && successor.status === "completed",
      steerConsumedBySuccessor,
      singleAcceptedSteer: inputs.rows.length === 1,
      singleExactRetirement: closes.rows.length === 1 && closes.rows[0]?.exact === true,
      singleExactSuccessorStart: starts.rows.length === 1 && starts.rows[0]?.exact === true,
      noOriginalEffects: residual.rows[0]?.oldEffects === "0" && residual.rows[0]?.oldToolItems === "0",
      noDeadLetter: residual.rows[0]?.dlq === "0",
      oneSuccessorModelStart: residual.rows[0]?.successorStarts === "1",
      retirementProcessCrashRecovered: retirementCrashVerified,
      successorAgendaProcessCrashRecovered: successorAgendaCrashVerified,
    }
    const witnessState = Object.entries(witness).map(([name, passed]) => `${name}_${yesNo(passed)}`).join("_")
    const stepShape = steps.rows.map(step => `${safeCount(step.ordinal)}_${safeCategory(step.status, STEP_STATES)}`).join(",") || "none"
    expect(Object.values(witness).every(Boolean), `fixture_retirement_witness_${witnessState}_step_count_${safeCount(steps.rows.length)}_shape_${stepShape}`).toBe(true)
    expect(originalStream).not.toHaveBeenCalled()
  } finally {
    originalAbort.abort()
    holdOriginal.resolve()
    releaseModelStart.resolve()
    await Promise.allSettled(active.values().map(execution => execution.abort()))
    const pendingRuns: Promise<unknown>[] = []
    if (oldRun) pendingRuns.push(oldRun)
    if (queueRun) pendingRuns.push(queueRun)
    try { await bounded(Promise.allSettled(pendingRuns), "fixture_queue_join_timeout"); joined = true }
    finally {
      await runtime?.close()
      if (joined) {
        await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" IN ($1, $2)`, [sessionId, turnId ?? ""])
        await pool.query(`DELETE FROM "Job" WHERE "id" = $1 AND "userId" = $2`, [jobId, userId])
        await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [userId])
      }
    }
  }
}

describeWithPostgres("committed Objective Step on disposable PostgreSQL", () => {
  let pool: Pool
  beforeAll(() => { pool = new Pool({ connectionString: databaseUrl!, max: 5 }) })
  afterAll(async () => { if (pool) await pool.end() })

  it.each(["steer", "model_started"] as const)("keeps the original Step fenced against %s", async scenario => {
    const suffix = randomUUID(), userId = `agenda-owner-${suffix}`, sessionId = `agenda-session-${suffix}`
    const objective = "Review the isolated Objective evidence"
    const commands = await webCommands(), holdOriginal = gate(), agendaCommitted = gate(), holdModel = gate(), modelEntered = gate()
    const originalAbort = new AbortController(), resumedAbort = new AbortController()
    let originalRun: Promise<unknown> | undefined, resumedRun: Promise<unknown> | undefined
    let joined = false
    try {
      await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`])
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      const started = await commands.start.start({ sessionId, userId, clientMessageId: `agenda-start-${suffix}`, source: "user", objective,
        content: [{ type: "text", text: objective }], verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
          requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
      if (started.disposition !== "started") throw new Error("Objective fixture was not started")
      const turnId = started.turnId
      const lease = await claimTurnLease(pool, { sessionId, turnId, ownerId: `agenda-worker-${suffix}` }, new Date(), 300_000)
      const root = await createPgRootTaskStore(pool).ensure({ lease, goal: objective, modelProfileSnapshot: toRepositoryJson(profile) })
      const initialState = await loadCanonicalTurnState(pool, lease)
      if (!initialState.ordinaryObjectiveContextBinding) throw new Error("fixture_ordinary_objective_binding_missing")
      const owner = executionOwnerFence({ kind: "turn", taskId: root.id, lease })
      if (owner.kind !== "turn") throw new Error("fixture_turn_owner_expected")
      const realStore = createPgTurnEngineStore(pool)
      const originalStore: TurnEngineStore = { ...realStore, async appendEvent(input, proof) {
        const event = await realStore.appendEvent(input, proof)
        if (input.type === COGNITIVE_AGENDA_EVENT_TYPE) {
          agendaCommitted.resolve()
          await holdOriginal.promise
          if (originalAbort.signal.aborted) throw new Error("fixture_original_stopped")
        }
        return event
      } }
      const originalStream = vi.fn(async function* () { throw new Error("fixture_original_model_unexpected") })
      const builder = () => new StepContextBuilder(createPgInputClaimStore(pool, { userId }), createPgContextOwnerFence(pool))
      const options: TurnEngineOptions = { lease, rootTaskId: root.id, scope: { userId }, goal: objective,
        snapshot: initialState.snapshot, ordinaryObjectiveContextBinding: initialState.ordinaryObjectiveContextBinding,
        contextBuilder: builder(), store: originalStore, model: { id: "fixture-original", profile, stream: originalStream },
        tools: [], executeTool: async () => { throw new Error("fixture_tool_unexpected") }, rootInputId: initialState.rootInputId ?? started.inputId,
        signal: originalAbort.signal, maxSteps: 4 }
      originalRun = new TurnEngine(options).run()
      void originalRun.catch(() => undefined)
      await bounded(Promise.race([agendaCommitted.promise, originalRun.then(() => { throw new Error("fixture_original_finished_early") }, () => { throw new Error("fixture_original_failed_early") })]), "fixture_agenda_timeout")
      const state = await loadCanonicalTurnState(pool, lease)
      const proof = state.resume?.preAgendaStep
      if (!proof || !state.resume) throw new Error("fixture_committed_step_proof_missing")
      const unknownCommit = loseCommitAcknowledgement(pool)
      let unknownCommitResult = "unexpected"
      try { await loadCanonicalTurnState(unknownCommit.pool, lease) }
      catch (error: unknown) { unknownCommitResult = error instanceof Error && error.message === "fixture_commit_ack_lost" ? "ack_lost" : "other" }
      expect(unknownCommitResult).toBe("ack_lost")
      expect(unknownCommit.discarded()).toBe(true)
      const reentry = { owner, stepId: proof.stepId, ordinal: proof.ordinal, attempt: proof.attempt,
        inputThroughSequence: proof.inputThroughSequence, consumedInputIds: proof.consumedInputIds, modelProfileSnapshot: toRepositoryJson(profile), now: new Date(), preAgendaStep: proof }
      expect(await rejected(realStore.startStep({ ...reentry, owner: { ...owner, userId: `foreign-${suffix}` } }))).toBe(true)
      expect(await rejected(realStore.startStep({ ...reentry, owner: { ...owner, leaseVersion: owner.leaseVersion + 1 } }))).toBe(true)
      expect(await rejected(realStore.startStep({ ...reentry, preAgendaStep: { ...proof } }))).toBe(true)
      const event: TurnEngineEventInput = { owner, id: `agenda-model-${suffix}`, itemId: null, type: "model.started", correlationId: proof.stepId,
        causationId: proof.committedAgenda.eventId, idempotencyKey: `turn:${turnId}:event:model-started:${proof.stepId}`,
        payload: { taskId: root.id, provider: profile.provider, model: profile.model } }
      const unconfirmedState = await loadCanonicalTurnState(pool, lease)
      const unconfirmedProof = unconfirmedState.resume?.preAgendaStep
      if (!unconfirmedProof) throw new Error("fixture_unconfirmed_proof_missing")
      const unconfirmedCommit = loseCommitAcknowledgement(pool)
      expect(await rejected(createPgTurnEngineStore(unconfirmedCommit.pool).startStep({ ...reentry, preAgendaStep: unconfirmedProof }))).toBe(true)
      expect(unconfirmedCommit.discarded()).toBe(true)
      expect(await rejected(realStore.appendEvent(event, unconfirmedProof))).toBe(true)
      const restartState = await loadCanonicalTurnState(pool, lease)
      const restartProof = restartState.resume?.preAgendaStep
      if (!restartState.resume || !restartProof || restartProof.stepId !== proof.stepId
        || restartProof.startEventId !== proof.startEventId || restartProof.committedAgenda.eventId !== proof.committedAgenda.eventId)
        throw new Error("fixture_restart_proof_missing")
      const restartReentry = { ...reentry, preAgendaStep: restartProof }

      if (scenario === "steer") {
        const reopened = await realStore.startStep(restartReentry)
        expect(reopened.id === proof.stepId && reopened.ordinal === proof.ordinal).toBe(true)
        const accepted = await commands.steer.steer({ sessionId, userId, clientMessageId: `agenda-steer-${suffix}`, source: "user", expectedTurnId: turnId,
          content: [{ type: "text", text: "Use a different bounded criterion" }] })
        expect(accepted.disposition).toBe("steered")
        expect(await rejected(realStore.appendEvent(event, restartProof))).toBe(true)
        expect(await rejected(realStore.appendEvent(event, restartProof))).toBe(true)
        const steeredState = await loadCanonicalTurnState(pool, lease)
        const retirementProof = steeredState.resume?.preAgendaStep
        if (!steeredState.resume || !retirementProof
          || retirementProof.stepId !== restartProof.stepId || retirementProof.ordinal !== restartProof.ordinal
          || retirementProof.attempt !== restartProof.attempt
          || retirementProof.inputThroughSequence !== restartProof.inputThroughSequence
          || JSON.stringify(retirementProof.consumedInputIds) !== JSON.stringify(restartProof.consumedInputIds)
          || JSON.stringify(retirementProof.priorConsumedInputIds) !== JSON.stringify(restartProof.priorConsumedInputIds)
          || retirementProof.startEventId !== restartProof.startEventId
          || retirementProof.committedAgenda.eventId !== restartProof.committedAgenda.eventId
          || retirementProof.committedAgenda.startEventId !== restartProof.committedAgenda.startEventId
          || retirementProof.committedAgenda.sequence !== restartProof.committedAgenda.sequence
          || retirementProof.committedAgenda.receiptJson !== restartProof.committedAgenda.receiptJson
          || !steeredState.resume.cognitiveAgendaReceipt
          || canonicalJson(steeredState.resume.cognitiveAgendaReceipt) !== retirementProof.committedAgenda.receiptJson)
          throw new Error("fixture_steered_retirement_proof_identity_mismatch")
        const retirementReentry = { ...restartReentry, preAgendaStep: retirementProof }
        expect(await rejected(realStore.startStep(retirementReentry))).toBe(true)
        expect(await rejected(realStore.appendEvent(event, retirementProof))).toBe(true)
        const retired = await realStore.retirePreAgendaStep!({ owner, proof: retirementProof })
        const closed = readCommittedAgendaRetirement(retired)
        expect(!!closed && closed.stepId === proof.stepId && closed.agendaEventId === proof.committedAgenda.eventId).toBe(true)
        const closure = await pool.query<{ exact: boolean }>(`SELECT EXISTS (
          SELECT 1 FROM "agent_steps" AS step JOIN "agent_events" AS event
            ON event."sessionId" = step."sessionId" AND event."turnId" = step."turnId" AND event."correlationId" = step."id"
          WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4
            AND step."status" = 'interrupted' AND step."errorCode" = 'agenda_superseded_by_steer'
            AND event."id" = $5 AND event."type" = 'step.completed' AND event."causationId" IN (
              SELECT accepted."id" FROM "agent_events" AS accepted JOIN "agent_inputs" AS input
                ON input."sessionId" = accepted."sessionId" AND input."targetTurnId" = accepted."turnId"
                AND input."acceptedSequence" = accepted."sequence"
              WHERE accepted."sessionId" = $2 AND accepted."turnId" = $3 AND accepted."type" = 'input.accepted'
                AND input."userId" = $6 AND input."delivery" = 'steer' AND input."clientMessageId" = $7)) AS "exact"`,
        [proof.stepId, sessionId, turnId, root.id, closed?.eventId, userId, `agenda-steer-${suffix}`])
        expect(closure.rows[0]?.exact).toBe(true)
        expect(await realStore.retirePreAgendaStep!({ owner, proof: retirementProof })).toBeUndefined()
      } else {
        const stream = vi.fn(async function* () {
          modelEntered.resolve()
          await holdModel.promise
          if (resumedAbort.signal.aborted) throw new Error("fixture_resumed_stopped")
          yield { type: "completed", finishReason: "stop" } as const
        })
        resumedRun = new TurnEngine({ ...options, store: realStore, contextBuilder: builder(), snapshot: restartState.snapshot,
          rootInputId: restartState.rootInputId, resume: restartState.resume, signal: resumedAbort.signal, model: { id: "fixture-resumed", profile, stream } }).run()
        void resumedRun.catch(() => undefined)
        const resumedFailure = resumedRun.then(() => { throw new Error("fixture_resumed_finished_early") }, error => {
          throw new Error(`fixture_resumed_failed_early_${resumedFailureCategory(error)}`)
        })
        await bounded(Promise.race([modelEntered.promise, resumedFailure]), "fixture_model_timeout")
        expect(stream).toHaveBeenCalledTimes(1)
        expect(await rejected(loadCanonicalTurnState(pool, lease))).toBe(true)
      }
      const counts = await pool.query<{ steps: string; starts: string; exactStep: boolean; exactStart: boolean }>(`SELECT
        (SELECT COUNT(*) FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3) AS "steps",
        (SELECT COUNT(*) FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'model.started') AS "starts",
        EXISTS (SELECT 1 FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = $4) AS "exactStep",
        EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "type" = 'model.started' AND "correlationId" = $4) AS "exactStart"`,
      [sessionId, turnId, root.id, proof.stepId])
      expect(counts.rows[0]).toEqual({ steps: "1", starts: scenario === "steer" ? "0" : "1", exactStep: true, exactStart: scenario === "model_started" })
      expect(originalStream).not.toHaveBeenCalled()
      await queueRetirementWitness(pool, commands, scenario === "steer" ? "before_reopen" : "after_context_before_model_start")
      if (scenario === "steer") await queueRetirementWitness(pool, commands, "process_restart_cuts")
    } finally {
      originalAbort.abort(); resumedAbort.abort(); holdOriginal.resolve(); holdModel.resolve()
      try { await bounded(Promise.allSettled([originalRun, resumedRun].filter((run): run is Promise<unknown> => !!run)), "fixture_join_timeout"); joined = true }
      finally {
        await commands.prisma.$disconnect()
        if (joined) {
          await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [sessionId])
          await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [userId])
        }
      }
    }
  }, 120_000)

  it("rejects an older streaming Root in the real historical successor query", async () => {
    const suffix = randomUUID(), userId = `agenda-history-owner-${suffix}`, sessionId = `agenda-history-session-${suffix}`
    const objective = "Review the isolated historical Objective"
    const commands = await webCommands(), secondClosed = gate(), continueAfterSteer = gate(), successorReady = gate(), releaseSuccessor = gate()
    const abort = new AbortController()
    let running: Promise<unknown> | undefined, joined = false
    try {
      await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`])
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      const started = await commands.start.start({ sessionId, userId, clientMessageId: `agenda-history-start-${suffix}`, source: "user", objective,
        content: [{ type: "text", text: objective }], verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
          requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
      if (started.disposition !== "started") throw new Error("fixture_history_objective_not_started")
      const turnId = started.turnId
      const lease = await claimTurnLease(pool, { sessionId, turnId, ownerId: `agenda-history-worker-${suffix}` }, new Date(), 300_000)
      const root = await createPgRootTaskStore(pool).ensure({ lease, goal: objective, modelProfileSnapshot: toRepositoryJson(profile) })
      const initialState = await loadCanonicalTurnState(pool, lease), realStore = createPgTurnEngineStore(pool)
      let completed = 0, builds = 0, modelCalls = 0, successorHasPriorToolResults = false
      const originalStore: TurnEngineStore = { ...realStore, async appendEvent(input, proof) {
        const event = await realStore.appendEvent(input, proof)
        if (input.type === "step.completed" && ++completed === 2) { secondClosed.resolve(); await continueAfterSteer.promise }
        return event
      } }
      const realBuilder = new StepContextBuilder(createPgInputClaimStore(pool, { userId }), createPgContextOwnerFence(pool))
      const contextBuilder: TurnEngineOptions["contextBuilder"] = { async build(request) {
        const context = await realBuilder.build(request)
        if (++builds === 3) {
          const previousCalls = ["fixture-call-1", "fixture-call-2"] as const
          successorHasPriorToolResults = previousCalls.every(callId => {
            const block = context.blocks.find(candidate => candidate.layer === "tool_observation"
              && candidate.id === `observation:tool-result:${callId}`)
            const content = record(block?.content), output = record(content?.output)
            return content?.toolCallId === callId && content.toolName === "fixture.inspect"
              && content.status === "completed" && content.errorCode === null && output?.ok === true
          })
          successorReady.resolve(); await releaseSuccessor.promise
          if (abort.signal.aborted) throw new Error("fixture_history_stopped")
        }
        return context
      } }
      const model: ModelAdapter = { id: "fixture-history", profile, async *stream() {
        modelCalls += 1
        if (modelCalls > 2) throw new Error("fixture_history_extra_model")
        yield { type: "tool_call_completed", callId: `fixture-call-${modelCalls}`, name: "fixture.inspect", arguments: {} }
        yield { type: "completed", finishReason: "tool_calls" }
      } }
      const options: TurnEngineOptions = { lease, rootTaskId: root.id, scope: { userId }, goal: objective,
        snapshot: initialState.snapshot, rootInputId: initialState.rootInputId ?? started.inputId,
        contextBuilder, store: originalStore, model, tools: [{ name: "fixture.inspect", version: "1" }],
        validateToolArguments: () => true, signal: abort.signal, maxSteps: 4,
        executeTool: async ({ call }) => ({ id: call.id, toolName: call.toolName, toolVersion: call.toolVersion,
          status: "completed", output: { ok: true }, errorCode: null }) }
      running = new TurnEngine(options).run()
      void running.catch(() => undefined)
      await bounded(Promise.race([secondClosed.promise, running.then(() => { throw new Error("fixture_history_finished_early") }, () => { throw new Error("fixture_history_failed_early") })]), "fixture_history_close_timeout")
      const accepted = await commands.steer.steer({ sessionId, userId, clientMessageId: `agenda-history-steer-${suffix}`, source: "user", expectedTurnId: turnId,
        content: [{ type: "text", text: "Review the updated bounded criterion" }] })
      expect(accepted.disposition).toBe("steered")
      continueAfterSteer.resolve()
      await bounded(Promise.race([successorReady.promise, running.then(() => { throw new Error("fixture_history_finished_early") }, () => { throw new Error("fixture_history_failed_early") })]), "fixture_history_successor_timeout")
      const rows = await pool.query<Record<string, unknown>>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "errorCode",
        "inputThroughSequence", "consumedInputIds" FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 ORDER BY "ordinal"`,
      [sessionId, turnId, root.id])
      if (rows.rows.length !== 3) throw new Error("fixture_history_step_count")
      const [older, previous, successor] = rows.rows
      const events = await pool.query<Record<string, unknown>>(`SELECT event.*, session."userId" FROM "agent_events" AS event
        JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
        WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" IN ('cognitive.agenda', 'step.completed', 'model.started')
        ORDER BY event."sequence"`, [sessionId, turnId, userId])
      const receipt = readCanonicalAgendaReceipt(events.rows, lease, root.id)
      const client = await pool.connect()
      try {
        await client.query("BEGIN")
        await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
        const input = { client, receipt, steps: [previous!, successor!], events: events.rows, ordinaryObjective: { userId, sessionId, turnId, rootTaskId: root.id } }
        await expect(validateCanonicalAgendaResumeFence(input)).resolves.toBe("historical")
        for (const form of ["key", "nested"] as const) {
          await client.query("SAVEPOINT conflicting_model_start")
          await client.query(`INSERT INTO "agent_events" ("id", "sessionId", "turnId", "taskId", "sequence", "type", "actor", "correlationId", "idempotencyKey", "payload")
            SELECT $1, $2, $3, 'foreign-diagnostic-task', COALESCE(MAX("sequence"), 0) + 1, 'model.started', 'orchestrator', 'unrelated-step', $4, $5::jsonb
            FROM "agent_events" WHERE "sessionId" = $2`,
          [`diagnostic-${randomUUID()}`, sessionId, turnId,
            form === "key" ? `turn:${turnId}:event:model-started:${successor!.id}` : `diagnostic-${randomUUID()}`,
            JSON.stringify(form === "nested" ? { payload: { stepId: successor!.id } } : {})])
          await expect(validateCanonicalAgendaResumeFence(input)).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
          await client.query("ROLLBACK TO SAVEPOINT conflicting_model_start")
        }
        const changed = await client.query(`UPDATE "agent_steps" SET "status" = 'streaming' WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4`,
          [older!.id, sessionId, turnId, root.id])
        expect(changed.rowCount).toBe(1)
        // The deliberately incomplete input leaves the database query responsible for finding the older Step.
        await expect(validateCanonicalAgendaResumeFence(input)).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
      } finally { await client.query("ROLLBACK"); client.release() }
      expect(modelCalls).toBe(2)
      expect(successorHasPriorToolResults).toBe(true)
    } finally {
      abort.abort(); continueAfterSteer.resolve(); releaseSuccessor.resolve()
      try { await bounded(Promise.allSettled(running ? [running] : []), "fixture_history_join_timeout"); joined = true }
      finally {
        await commands.prisma.$disconnect()
        if (joined) {
          await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [sessionId])
          await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [userId])
        }
      }
    }
  }, 45_000)
})

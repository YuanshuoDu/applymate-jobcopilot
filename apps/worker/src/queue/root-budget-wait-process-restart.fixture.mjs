import { Pool } from "pg"
import { createCanonicalTurnRuntime } from "../runtime/canonical-turn-runtime.ts"
import { loadCanonicalTurnState } from "../runtime/canonical-turn-state.ts"
import { createPgTurnEngineStore } from "../runtime/turns/turn-engine-store.ts"
import { ROOT_CHILD_STEP_BUDGET_ENABLED_ENV } from "../runtime/turns/turn-engine-root-step-reservations.ts"
import { createPgRootTaskStore } from "../runtime/subagents/root-task-store.ts"
import { createProductionChildExecutor } from "../runtime/subagents/production-child-runtime.ts"
import { snapshotRootBudgetWaitModelRequest } from "../runtime/turns/root-budget-wait-binding-store.ts"
import { createPgTaskGraphCommandPort } from "../runtime/subagents/pg-task-graph-command-port.ts"
import { TASK_GRAPH_TEMPLATES } from "../runtime/subagents/task-graph-template-definitions.ts"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, validateTaskGraphVerificationContract } from "../runtime/planning/task-graph-verification.ts"
import { postgresRootBudgetWaitScanCapability, startRootBudgetWaitResolver } from "../runtime/subagents/root-budget-wait-resolver-scheduler.ts"
import { startProductionAgentRuntime as startProductionAgentRuntimeHelper } from "./production-bootstrap.ts"
import { startProductionWorkerRuntime } from "./production-worker-runtime.ts"
import { assertRootWaitContext, createProcessFixtureIO, createRootBudgetWaitChildFixture, fixtureModelAdapter,
  rootBudgetPlanFailureCategory, rootBudgetWaitRequestSnapshotProjection, rootBudgetWaitResumeErrorCodeCategory, rootBudgetWaitResumeErrorNameCategory,
  rootBudgetWaitResumeFailureCategory, rootBudgetWaitStateLoadQueryPhase } from "./root-budget-wait-process-restart.fixture-support.mjs"

const [, , mode, rawIds] = process.argv
const ids = JSON.parse(rawIds)
const pool = new Pool({ connectionString: process.env.AGENT_RUNTIME_PG_TEST_URL, max: 8 })
const workerTwoRuntimeTimeoutMs = 360_000
const noOpProjection = { start: async () => undefined, finish: async () => undefined }
const io = createProcessFixtureIO()
const { say, waitForCommand } = io
const resumeDiagnostics = ["worker-two", "worker-three"].includes(mode) && process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS === "1"
const SAFE_RESUME_FAILURES = new Map([
  ["root_budget_wait_all_terminal_evidence_unavailable", "all_terminal_evidence"], ["root_budget_wait_child_pending", "child_pending"],
  ["root_budget_wait_continuation_missing", "continuation_missing"], ["root_budget_wait_anchor_missing", "anchor_missing"],
  ["root_budget_wait_turn_fenced", "turn_fenced"], ["root_budget_wait_root_fenced", "root_fenced"],
  ["root_budget_wait_lease_expired", "lease_expired"], ["root_budget_wait_outstanding_ambiguous", "wait_ambiguous"],
  ["root_budget_wait_outstanding_invalid", "wait_invalid"], ["root_budget_wait_step_started_missing", "step_start_missing"],
  ["root_step_budget_history_invalid", "budget_history"],
  ["root_budget_wait_candidate_input_invalid", "candidate_input"], ["root_budget_wait_candidate_identity_invalid", "candidate_identity"],
  ["root_budget_wait_candidate_wait_invalid", "candidate_wait"], ["root_budget_wait_step_invalid", "candidate_step"],
  ["root_budget_wait_candidate_consumed", "candidate_consumed"], ["root_budget_wait_candidate_ordinal_invalid", "candidate_ordinal"],
  ["root_budget_wait_candidate_insert_conflict", "candidate_insert"], ["root_budget_wait_candidate_outcome_invalid", "candidate_outcome"],
  ["root_budget_wait_candidate_started_cause_mismatch", "candidate_cause"], ["root_budget_wait_remaining_steps_invalid", "remaining_steps"],
  ["turn_not_owned", "turn_not_owned"], ["lease_lost", "lease_lost"], ["lease_not_available", "lease_not_available"],
  ["root_budget_wait_context_invalid", "context_invalid"], ["root_budget_wait_binding_scope_invalid", "binding_scope"],
  ["root_budget_wait_owner_invalid", "owner_invalid"],
  ["root_budget_wait_candidate_fence_invalid", "candidate_fence"], ["root_budget_wait_binding_outcome_invalid", "binding_outcome"],
  ["root_budget_wait_binding_input_invalid", "binding_input"], ["root_budget_wait_input_fence_invalid", "input_fence"],
  ["root_budget_wait_request_snapshot_invalid", "request_snapshot"],
  ["root_budget_wait_candidate_root_invalid", "candidate_root"],
  ["root_budget_wait_context_mismatch", "context_mismatch"], ["root_budget_wait_binding_replay_mismatch", "binding_replay"],
  ["root_budget_wait_binding_already_consumed", "binding_consumed"], ["root_budget_wait_binding_insert_conflict", "binding_insert"],
  ["root_budget_wait_consume_conflict", "consume_conflict"], ["root_budget_wait_step_complete_conflict", "wait_step_complete"],
  ["root_budget_wait_candidate_start_conflict", "candidate_start"], ["root_budget_wait_step_intent_invalid", "step_intent"],
  ["root_budget_wait_session_fenced", "session_fenced"], ["root_budget_wait_step_corrupt", "step_corrupt"],
  ["root_task_lease_snapshot_invalid", "root_lease_snapshot"],
  ["root_turn_not_owned", "turn_not_owned"], ["root_turn_fenced", "turn_fenced"], ["root_session_fenced", "session_fenced"],
  ["root_task_fenced", "root_fenced"], ["root_task_missing", "candidate_root"], ["root_task_terminal", "root_terminal"],
  ["root_task_terminal_receipt_conflict", "terminal_receipt"], ["root_objective_history_projection_failed", "history_projection"],
  ["turn_goal_missing", "state_objective_invalid"], ["turn_intent_invalid", "state_objective_invalid"],
  ["cognitive_agenda_receipt_invalid", "agenda_resume_invalid"], ["cognitive_agenda_resume_fence_invalid", "agenda_resume_invalid"],
  ["cognitive_agenda_scope_invalid", "agenda_resume_invalid"], ["cognitive_agenda_sequence_invalid", "agenda_resume_invalid"],
  ["committed_agenda_resume_fence_invalid", "agenda_resume_invalid"], ["retired_agenda_resume_fence_invalid", "agenda_resume_invalid"],
  ["committed_agenda_model_start_invalid", "agenda_resume_invalid"], ["retired_agenda_model_start_invalid", "agenda_resume_invalid"],
  ["retired_agenda_model_start_unavailable", "agenda_resume_invalid"],
  ["committed_agenda_commit_unconfirmed", "agenda_commit_unconfirmed"],
  ["question_recovery_history_collision", "question_recovery_invalid"], ["question_recovery_history_pair_invalid", "question_recovery_invalid"],
  ["context_snapshot_missing", "context_snapshot_missing"], ["steering_marker_state_invalid", "steering_marker_invalid"],
  ["archived_wait_accounting_invalid", "resume_accounting_invalid"], ["final_evidence_recovery_marker_invalid", "resume_accounting_invalid"],
  ["provider_usage_unknown", "resume_accounting_invalid"], ["plan_schema_repair_proof_invalid", "resume_accounting_invalid"],
  ["task_graph_verification_report_invalid", "wait_verification_invalid"],
  ["task_graph_snapshot_invalid", "wait_graph_snapshot_invalid"], ["task_graph_snapshot_objective_tailor_invalid", "wait_graph_snapshot_invalid"],
  ["task_graph_snapshot_root_criteria_invalid", "wait_graph_snapshot_invalid"], ["task_graph_snapshot_verification_invalid", "wait_graph_snapshot_invalid"],
  ["task_graph_snapshot_verification_disposition_invalid", "wait_graph_snapshot_invalid"], ["task_graph_snapshot_repair_invalid", "wait_graph_snapshot_invalid"],
  ["task_graph_snapshot_native_delegation_invalid", "wait_graph_snapshot_invalid"], ["task_graph_snapshot_registered_scout_envelope_invalid", "wait_graph_snapshot_invalid"],
  ["task_graph_snapshot_duplicate", "wait_graph_snapshot_invalid"], ["task_graph_snapshot_dependency_invalid", "wait_graph_snapshot_invalid"],
  ["task_graph_snapshot_verification_dependency_invalid", "wait_graph_snapshot_invalid"], ["task_graph_snapshot_cycle_invalid", "wait_graph_snapshot_invalid"],
  ["task_graph_snapshot_capacity_invalid", "wait_graph_snapshot_invalid"], ["task_graph_task_id_missing", "wait_graph_snapshot_invalid"],
  ["task_graph_snapshot_template_unsupported", "wait_graph_snapshot_invalid"], ["task_graph_snapshot_too_large", "wait_graph_snapshot_invalid"],
  ["task_graph_wait_identity_invalid", "wait_graph_snapshot_invalid"], ["task_graph_revision_invalid", "wait_graph_snapshot_invalid"],
  ["task_graph_task_missing", "wait_graph_snapshot_invalid"], ["task_graph_json_invalid", "wait_graph_snapshot_invalid"],
  ["wait_consume_turn_fenced", "wait_turn_fenced"], ["wait_consume_outcome_invalid", "wait_outcome_invalid"],
  ["wait_consume_verification_report_invalid", "wait_verification_invalid"], ["wait_consume_repair_receipt_invalid", "wait_repair_receipt_invalid"],
  ["tool_result_replay_uncertain", "tool_result_replay"],
  ["persistence_conflict", "persistence_conflict"],
  ["root_budget_wait_stopped", "wait_stopped"], ["root_budget_wait_deadline_scope_invalid", "deadline_scope"],
  ["root_budget_wait_deadline_invalid", "deadline_invalid"], ["root_budget_wait_target_deadline_unresolved", "target_deadline"],
  ["root_budget_wait_target_limit", "target_limit"], ["root_budget_wait_step_replay_conflict", "step_replay"],
  ["root_budget_wait_step_ordinal_conflict", "step_ordinal"], ["root_budget_wait_cause_missing", "cause_missing"],
  ["root_budget_wait_step_insert_conflict", "step_insert"], ["root_budget_wait_manifest_invalid", "manifest_invalid"],
  ["root_budget_wait_insert_conflict", "wait_insert"], ["root_budget_terminal_projection_unavailable", "terminal_projection"],
  ["root_budget_terminal_step_insert_conflict", "terminal_step_insert"], ["root_budget_terminal_step_start_write_failed", "terminal_step_start"],
  ["root_budget_terminal_step_replay_mismatch", "terminal_step_replay"], ["root_budget_terminal_unknown_result", "terminal_unknown_result"],
  ["root_budget_terminal_input_fence_invalid", "terminal_input_fence"],
])
function resumeStage(stage) { if (resumeDiagnostics) say(`ROOT_WAIT_POST_PROOF_STAGE ${stage}`) }
function resumeFailure(error) {
  if (!resumeDiagnostics) return
  say(`ROOT_WAIT_POST_PROOF_FAILURE ${rootBudgetWaitResumeFailureCategory(error, SAFE_RESUME_FAILURES)} ${rootBudgetWaitResumeErrorNameCategory(error)}`)
}
function observedRootWaitStore(pool, terminalGuard, storeOptions, baseFactory) {
  const store = baseFactory ? baseFactory(pool, terminalGuard, storeOptions) : createPgTurnEngineStore(pool, terminalGuard, storeOptions)
  if (!resumeDiagnostics) return store
  let wakeCandidateStepId = null
  const candidateUpdateStatuses = new Set(["streaming", "completed", "failed", "interrupted", "waiting_for_tool", "waiting_for_approval", "waiting_for_user"])
  const candidateUpdateCodes = new Map([["lease_lost", "lease_lost"], ["root_budget_wait_turn_fenced", "turn_fenced"],
    ["root_step_budget_history_invalid", "budget_history"], ["cognitive_agenda_resume_fence_invalid", "resume_fence"], ["turn_not_owned", "turn_not_owned"]])
  const candidateUpdatePhase = new Set(["entered", "returned", "rejected"])
  function candidateStepUpdateStage(phase, status, code, rejection = "none") {
    if (!candidateUpdatePhase.has(phase)) return
    const safeStatus = candidateUpdateStatuses.has(status) ? status : "other"
    const safeCode = code == null ? "none" : candidateUpdateCodes.get(code) ?? "other"
    const safeRejection = rejection === "none" ? "none" : candidateUpdateCodes.get(rejection) ?? "other"
    try { say(`ROOT_WAIT_CANDIDATE_STEP_UPDATE ${phase} ${safeStatus} ${safeCode} ${safeRejection}`) } catch { /* Diagnostic output cannot change execution. */ }
  }
  return {
    ...store,
    ...(typeof store.startRootTerminalEvaluation === "function" ? { async startRootTerminalEvaluation(input) {
      resumeStage("terminal_evaluation_entered")
      try {
        const result = await store.startRootTerminalEvaluation(input)
        resumeStage(result.kind === "started" ? "terminal_evaluation_returned_started" : "terminal_evaluation_returned_not_applicable")
        return result
      } catch (error) { resumeFailure(error); throw error }
    } } : {}),
    ...(typeof store.startRootStepOrWait === "function" ? { async startRootStepOrWait(input) {
      resumeStage("root_step_or_wait_entered")
      try {
        const result = await store.startRootStepOrWait(input)
        const kinds = new Set(["waiting", "wake_candidate_required", "candidate_replay_required", "terminal_recheck_required", "started"])
        const kind = kinds.has(result.kind) ? result.kind : "other"
        resumeStage(`root_step_or_wait_returned_${kind}`)
        return result
      } catch (error) { resumeFailure(error); throw error }
    } } : {}),
    ...(typeof store.startRootBudgetWakeCandidate === "function" ? { async startRootBudgetWakeCandidate(input) {
      resumeStage("wake_candidate_entered")
      try {
        const result = await store.startRootBudgetWakeCandidate(input)
        resumeStage("wake_candidate_returned")
        if (result?.kind === "candidate" && typeof result.step?.id === "string") wakeCandidateStepId = result.step.id
        if (mode === "worker-two" && process.env.ROOT_WAIT_CANDIDATE_RESTART_BARRIER === "1") {
          say("ROOT_WAIT_CANDIDATE_CREATED")
          await waitForCommand("continue-candidate")
        }
        return result
      } catch (error) { resumeFailure(error); throw error }
    } } : {}),
    ...(typeof store.bindRootBudgetWakeCandidate === "function" ? { async bindRootBudgetWakeCandidate(input) {
      resumeStage("wake_binding_entered")
      try { const result = await store.bindRootBudgetWakeCandidate(input); resumeStage("wake_binding_returned"); return result }
      catch (error) {
        resumeFailure(error)
        if (rootBudgetWaitResumeFailureCategory(error, SAFE_RESUME_FAILURES) === "request_snapshot") {
          try { say(`ROOT_WAIT_REQUEST_SNAPSHOT ${rootBudgetWaitRequestSnapshotProjection(snapshotRootBudgetWaitModelRequest, input.preparedRequest)}`) }
          catch { say("ROOT_WAIT_REQUEST_SNAPSHOT request_shape=unavailable") }
        }
        throw error
      }
    } } : {}),
    ...(typeof store.updateStep === "function" ? { async updateStep(input) {
      if (!wakeCandidateStepId || input?.stepId !== wakeCandidateStepId) return store.updateStep(input)
      candidateStepUpdateStage("entered", input.status, input.errorCode)
      try {
        const result = await store.updateStep(input)
        candidateStepUpdateStage("returned", input.status, input.errorCode)
        return result
      } catch (error) {
        const rejection = rootBudgetWaitResumeFailureCategory(error, SAFE_RESUME_FAILURES)
        candidateStepUpdateStage("rejected", input.status, input.errorCode, rejection)
        throw error
      }
    } } : {}),
  }
}
const scoutVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] }
if (!validateTaskGraphVerificationContract(scoutVerification, "scout").ok) throw new Error("root_budget_scout_verification_invalid")
const authorizeUsage = async () => ({
  outputReservationRequired: false, maxOutputTokens: null,
  release() {}, settle() {}, settleUnknown() {},
})
let bootstrap
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }
function verifiedScoutCandidate(request) {
  const parts = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
  const use = parts.find(part => part?.type === "tool_use" && part.name === "jobs.search")
  const result = use && parts.find(part => part?.type === "tool_result" && part.toolUseId === use.id)
  if (!result || typeof result.content !== "string") throw new Error("root_budget_search_observation_missing")
  let output
  try { output = JSON.parse(result.content) } catch { throw new Error("root_budget_search_observation_invalid") }
  const job = Array.isArray(output?.jobs) && output.jobs.length === 1 ? output.jobs[0] : null
  if (!job || typeof job.id !== "string" || typeof job.source !== "string" || !(job.url === null || typeof job.url === "string")) {
    throw new Error("root_budget_search_observation_invalid")
  }
  const evidenceId = `read:job:${job.id}`
  return {
    candidate: { jobId: job.id, source: job.source, url: job.url, evidenceIds: [evidenceId] },
    evidence: { id: evidenceId, kind: "job", ref: job.id, source: job.source },
  }
}
async function startFixtureRuntime(workerId, productionFlags, runtimeOptions, bootstrapOptions) {
  if (process.env[ROOT_CHILD_STEP_BUDGET_ENABLED_ENV] !== "true") throw new Error("root_budget_process_fixture_flag_missing")
  let childModelCalls = 0
  bootstrap = await startProductionWorkerRuntime({
    pool, workerId, productionFlags,
    onBootstrapReady(ready) { bootstrap = ready },
    startAgentRunWorker() {},
  }, {
    createOptionalProductionChildExecutor({ enabled, ...childOptions }) {
      if (!enabled) return undefined
      return createProductionChildExecutor({
        ...childOptions,
        authorizeUsage,
        modelRuntimeFactory: () => fixtureModelAdapter("root-budget-child-fixture-model", async function* (request) {
          childModelCalls += 1
          say(`CHILD_MODEL_REQUEST ${childModelCalls}`)
          if (childModelCalls === 1) {
            const names = request.tools.flatMap(tool => typeof tool?.name === "string" ? [tool.name] : [])
            if (!names.includes("jobs.search")) throw new Error("root_budget_search_tool_unavailable")
            yield { type: "tool_call_completed", callId: `root-budget-search:${ids.suffix}`, name: "jobs.search",
              arguments: { target: "RootBudgetFixture", location: "Dublin", limit: 1 } }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          if (childModelCalls !== 2) throw new Error("root_budget_child_unexpected_model_request")
          const observed = verifiedScoutCandidate(request)
          say("CHILD_SEARCH_RESULT_BOUND")
          yield { type: "text_delta", text: JSON.stringify({
            schemaVersion: "agent-harness.v2.subagent.result",
            role: "scout",
            status: "completed",
            candidates: [observed.candidate],
            evidence: [observed.evidence],
            summary: "Deterministic Scout result grounded in the saved jobs.search observation.",
          }) }
          yield { type: "completed", finishReason: "stop" }
        }),
      })
    },
    createCanonicalTurnRuntime(runtimePool, productionOptions) {
      const merged = { ...runtimeOptions, ...productionOptions }
      if (resumeDiagnostics) {
        const baseStateLoader = merged.stateLoader ?? loadCanonicalTurnState
        merged.stateLoader = async (targetPool, lease, now, options) => {
          const queryTrace = []
          const observedPool = {
            async connect() {
              const client = await targetPool.connect()
              return new Proxy(client, { get(target, property) {
                if (property === "query") return async (...args) => {
                  const phase = rootBudgetWaitStateLoadQueryPhase(args[0])
                  const record = suffix => { queryTrace.push(`${phase}_${suffix}`); if (queryTrace.length > 32) queryTrace.shift() }
                  record("entered")
                  try { const result = await target.query.apply(target, args); record("returned"); return result }
                  catch (error) { record("failed"); throw error }
                }
                if (property === "release") return (...args) => {
                  queryTrace.push("client_release_entered")
                  try { const result = target.release.apply(target, args); queryTrace.push("client_release_returned"); return result }
                  catch (error) { queryTrace.push("client_release_failed"); throw error }
                }
                const value = Reflect.get(target, property, target)
                return typeof value === "function" ? value.bind(target) : value
              }})
            },
          }
          resumeStage("state_load_entered")
          try {
            const stateLoadOptions = { ...(options ?? {}), ...(resumeDiagnostics ? { onTestDiagnosticPhase: phase => say(`ROOT_WAIT_STATE_LOAD_PHASE ${phase}`) } : {}) }
            const state = await baseStateLoader(observedPool, lease, now, stateLoadOptions)
            resumeStage("state_load_returned")
            if (mode === "worker-three" && process.env.ROOT_WAIT_CANDIDATE_RECOVERY_BARRIER === "1") {
              say("ROOT_WAIT_CANDIDATE_STATE_READY")
              await waitForCommand("continue-state")
            }
            return state
          } catch (error) {
            if (queryTrace.length > 0) say(`ROOT_WAIT_STATE_QUERY_TRACE ${queryTrace.slice(-12).join(">")}`)
            resumeStage("state_load_failed")
            if (resumeDiagnostics) say(`ROOT_WAIT_STATE_LOAD_FAILURE ${rootBudgetWaitResumeFailureCategory(error, SAFE_RESUME_FAILURES)} ${rootBudgetWaitResumeErrorNameCategory(error)}`)
            resumeFailure(error)
            throw error
          }
        }
        const baseStoreFactory = merged.turnEngineStoreFactory
        merged.turnEngineStoreFactory = function (targetPool, terminalGuard, storeOptions) {
          const factory = baseStoreFactory ? (...args) => baseStoreFactory.call(this, ...args) : undefined
          return observedRootWaitStore(targetPool, terminalGuard, storeOptions, factory)
        }
        const baseRootTaskStore = merged.rootTaskStore ?? createPgRootTaskStore(runtimePool)
        merged.rootTaskStore = {
          ...baseRootTaskStore,
          async ensure(input) {
            try {
              const root = await baseRootTaskStore.ensure(input)
              if (mode === "worker-three" && process.env.ROOT_WAIT_CANDIDATE_ROOT_ENSURE_BARRIER === "1") {
                say("ROOT_WAIT_CANDIDATE_ROOT_ENSURED")
                await waitForCommand("continue-root-ensure")
              }
              return root
            } catch (error) { resumeFailure(error); throw error }
          },
        }
      }
      return createCanonicalTurnRuntime(runtimePool, merged)
    },
    createWorkerUsageAuthorizer() { return authorizeUsage },
    createCanonicalExecutionProjection() { return noOpProjection },
    createCanonicalSessionProjection() { return noOpProjection },
    startProductionAgentRuntime(startupOptions) {
      return startProductionAgentRuntimeHelper({
        ...startupOptions,
        bootstrapOptions: runtime => {
          const composed = typeof startupOptions.bootstrapOptions === "function"
            ? startupOptions.bootstrapOptions(runtime) : startupOptions.bootstrapOptions
          const merged = { ...composed, ...bootstrapOptions }
          if (composed?.subagents || bootstrapOptions.subagents) {
            merged.subagents = { ...composed?.subagents, ...bootstrapOptions.subagents }
          }
          if (composed?.waitResolver || bootstrapOptions.waitResolver) {
            merged.waitResolver = { ...composed?.waitResolver, ...bootstrapOptions.waitResolver }
          }
          return merged
        },
      })
    },
  })
}

function createDiagnosedTaskGraphCommandPort() {
  const port = createPgTaskGraphCommandPort(pool)
  const schedule = port.appendAndScheduleWithReconciliation
  if (typeof schedule !== "function") return port
  return new Proxy(port, {
    get(target, property, receiver) {
      if (property !== "appendAndScheduleWithReconciliation") return Reflect.get(target, property, receiver)
      return async (...args) => {
        try { return await schedule.apply(target, args) }
        catch (error) {
          say(`ROOT_PLAN_SCHEDULE_FAILURE ${rootBudgetPlanFailureCategory(error)}`)
          throw error
        }
      }
    },
  })
}

async function acceptMessage() {
  say("COMMAND_ACCEPTANCE_STARTED")
  const databaseUrl = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!databaseUrl) throw new Error("root_budget_command_acceptance_requires_disposable_postgres")
  process.env.DATABASE_URL = databaseUrl
  const [{ db }, { AgentCommandService }] = await Promise.all([
    import("../../../web/src/lib/db.ts"),
    import("../../../web/src/lib/agent/control-plane/commands/agent-command-service.ts"),
  ])
  say("COMMAND_ACCEPTANCE_IMPORTS_READY")
  const command = {
    sessionId: ids.sessionId, userId: ids.userId,
    clientMessageId: `root-budget-restart-message:${ids.suffix}`,
    source: "user", delivery: "follow_up",
    content: [{ type: "text", text: "Plan one child task, wait for its durable result, then evaluate the result." }],
  }
  try {
    const service = new AgentCommandService(db)
    say("COMMAND_ACCEPTANCE_SERVICE_READY")
    const accepted = await service.message(command)
    say("COMMAND_ACCEPTANCE_FIRST_CALL_COMPLETE")
    const duplicate = await service.message(command)
    say("COMMAND_ACCEPTANCE_REPLAY_COMPLETE")
    say(`COMMAND_ACCEPTED ${JSON.stringify({ accepted, duplicate })}`)
  } finally { await db.$disconnect() }
}

async function waitForPersistedWait(timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await pool.query(`SELECT wait."id", wait."stepId", wait."status", wait."suspendedAt", wait."targetTaskIds",
        turn."status" AS "turnStatus", turn."leaseOwnerId", turn."rootTaskId", step."status" AS "stepStatus"
      FROM "agent_root_budget_waits" AS wait
      JOIN "agent_turns" AS turn ON turn."id" = wait."turnId" AND turn."sessionId" = wait."sessionId" AND turn."userId" = wait."userId"
      JOIN "agent_steps" AS step ON step."id" = wait."stepId" AND step."sessionId" = wait."sessionId" AND step."turnId" = wait."turnId"
      WHERE wait."turnId" = $1 AND wait."userId" = $2 AND wait."sessionId" = $3 AND wait."protocolVersion" = 1`,
    [ids.turnId, ids.userId, ids.sessionId])
    const row = result.rows[0]
    const targets = Array.isArray(row?.targetTaskIds) ? row.targetTaskIds : []
    if (result.rows.length === 1 && row?.status === "waiting" && row.suspendedAt != null
      && row.turnStatus === "waiting_for_dependency" && row.leaseOwnerId == null
      && row.stepStatus === "waiting_for_dependency" && typeof row.rootTaskId === "string" && targets.length === 1) {
      ids.waitId = row.id
      ids.waitStepId = row.stepId
      ids.rootTaskId = row.rootTaskId
      ids.childTaskId = targets[0]
      say("ROOT_WAIT_PERSISTED")
      return
    }
    await sleep(20)
  }
  throw new Error("root_budget_wait_process_fixture_timeout")
}
async function workerOne(usePreWaitBarrier = true) {
  let modelCalls = 0
  const callId = `root-budget-plan:${ids.suffix}`
  await startFixtureRuntime(`root-budget-worker-one-${process.pid}`, {
    taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true, consumeWaitOutcomes: true, canonicalAutomationEnabled: false,
  }, {
    modelRuntimeFactory() {
      return {
        adapter: fixtureModelAdapter("root-budget-worker-one-model", async function* (request) {
          modelCalls += 1
          say(`ROOT_PLAN_MODEL_REQUEST ${modelCalls}`)
          if (modelCalls > 3) throw new Error("root_budget_worker_one_unexpected_model_request")
          if (modelCalls === 1) {
            const names = request.tools.flatMap(tool => typeof tool?.name === "string" ? [tool.name] : [])
            if (!names.includes("agent.plan")) throw new Error("root_budget_plan_tool_unavailable")
            yield { type: "tool_call_completed", callId, name: "agent.plan",
              arguments: { expectedRevision: 0, nodes: [{ key: "restart-child", templateId: "scout",
                goal: "Produce a deterministic child result", successCriteria: ["Persist the child result"], dependsOn: [],
                verification: scoutVerification }] },
            }
            yield { type: "completed", finishReason: "tool_calls" }
            return
          }
          if (modelCalls === 2 && !usePreWaitBarrier) {
            yield { type: "text_delta", text: "The proposed child plan did not fit the remaining Step budget, so no child work was started." }
            yield { type: "completed", finishReason: "stop" }
            return
          }
          if (modelCalls === 2) {
            say("ROOT_PRE_WAIT_MODEL_BARRIER")
            await waitForCommand("continue-root")
            yield { type: "text_delta", text: "The child plan is durably accepted." }
            yield { type: "completed", finishReason: "stop" }
            return
          }
          if (usePreWaitBarrier) throw new Error("root_budget_worker_one_unexpected_model_request")
          yield { type: "text_delta", text: "The rejected plan cannot produce verifiable evidence." }
          yield { type: "completed", finishReason: "stop" }
        }),
        registry: {}, candidates: [],
      }
    },
    taskGraphCommandPort: createDiagnosedTaskGraphCommandPort(),
    taskGraphTemplates: TASK_GRAPH_TEMPLATES,
  }, {
    ownerId: `root-budget-worker-one-${process.pid}`, turnRecoveryIntervalMs: 10,
    waitResolver: { intervalMs: 10, ownerId: `root-budget-generic-wait-${process.pid}` },
    subagents: { intervalMs: 10 },
    rootBudgetWaitResolverFactory(pool, options) {
      return startRootBudgetWaitResolver(pool, { ...options, intervalMs: 10 })
    },
  })
  say("WORKER_READY one")
  if (usePreWaitBarrier) await waitForPersistedWait()
  else await waitForTurnCompletion(workerTwoRuntimeTimeoutMs, true)
  await waitForCommand("shutdown")
}

async function waitForTurnCompletion(timeoutMs = workerTwoRuntimeTimeoutMs, allowFailure = false) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await pool.query(`SELECT "status" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3`,
      [ids.turnId, ids.sessionId, ids.userId])
    const status = result.rows[0]?.status
    if (status === "completed") { say("ROOT_TURN_COMPLETED"); return }
    if (status === "failed" && allowFailure) { say("ROOT_TURN_FAILED"); return }
    if (["failed", "interrupted", "cancelled", "closed"].includes(String(status))) throw new Error("root_budget_worker_two_turn_terminal_failure")
    await sleep(20)
  }
  throw new Error("root_budget_worker_two_turn_completion_timeout")
}

async function workerAfterWait(workerNumber) {
  let modelCalls = 0
  if (process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS !== "1") {
    throw new Error("root_budget_wait_resume_diagnostics_disabled")
  }
  say(`ROOT_WAIT_RESUME_DIAGNOSTICS_ACTIVE ${workerNumber}`)
  await startFixtureRuntime(`root-budget-worker-${workerNumber}-${process.pid}`, {
    taskGraphPlanningEnabled: true, childExecutionEnabled: true, coordinationEnabled: true, consumeWaitOutcomes: true, canonicalAutomationEnabled: false,
  }, {
    modelRuntimeFactory() {
      resumeStage("model_runtime_factory_entered")
      const runtime = {
        adapter: fixtureModelAdapter(`root-budget-worker-${workerNumber}-model`, async function* (request) {
          modelCalls += 1
          say(`ROOT_EVALUATION_MODEL_REQUEST ${modelCalls}`)
          if (modelCalls !== 1) throw new Error("root_budget_worker_two_duplicate_model_request")
          assertRootWaitContext(request, ids.waitId)
          say("ROOT_WAIT_CONTEXT_VERIFIED")
          yield { type: "text_delta", text: "The persisted child outcome was evaluated after the Worker restart." }
          yield { type: "completed", finishReason: "stop" }
        }),
        registry: {}, candidates: [],
      }
      resumeStage("model_runtime_factory_returned")
      return runtime
    },
    taskGraphCommandPort: createPgTaskGraphCommandPort(pool),
    taskGraphTemplates: TASK_GRAPH_TEMPLATES,
  }, {
    ownerId: `root-budget-worker-${workerNumber}-${process.pid}`, turnRecoveryIntervalMs: 10,
    waitResolver: { intervalMs: 10, ownerId: `root-budget-generic-wait-${process.pid}` },
    subagents: { intervalMs: 10 },
    rootBudgetWaitResolverFactory(pool, options) {
      return startRootBudgetWaitResolver(pool, { ...options, intervalMs: 10 })
    },
  })
  say(`WORKER_READY ${workerNumber}`)
  await waitForTurnCompletion()
  await waitForCommand("shutdown")
}

async function run() {
  if (mode === "accept-message") return acceptMessage()
  if (mode === "worker-one") return workerOne()
  if (mode === "worker-one-negative") return workerOne(false)
  if (mode === "worker-two") return workerAfterWait("two")
  if (mode === "worker-three") return workerAfterWait("three")
  throw new Error("unknown_root_budget_process_restart_mode")
}

try {
  await run()
} catch (error) {
  const message = error instanceof Error && /^[a-z0-9_]{1,96}$/.test(error.message) ? error.message : "root_budget_fixture_unclassified_error"
  process.stderr.write(`${message}\n`)
  process.stderr.write(`ROOT_BUDGET_FIXTURE_ERROR_NAME ${rootBudgetWaitResumeErrorNameCategory(error)}\n`)
  process.stderr.write(`ROOT_BUDGET_FIXTURE_ERROR_CODE ${rootBudgetWaitResumeErrorCodeCategory(error)}\n`)
  process.exitCode = 1
} finally {
  io.close()
  if (bootstrap) {
    try { await bootstrap.close() }
    catch (error) {
      const message = error instanceof Error && /^[a-z0-9_]{1,96}$/.test(error.message) ? error.message : "root_budget_fixture_close_failed"
      process.stderr.write(`bootstrap_close: ${message}\n`)
      process.exitCode = 1
    }
  }
  if (mode === "accept-message") await pool.end()
  if (mode !== "accept-message") {
    await pool.end()
    try { await import("../redis.ts").then(module => module.closeSharedRedisConnections()) }
    catch (error) {
      const message = error instanceof Error && /^[a-z0-9_]{1,96}$/.test(error.message) ? error.message : "root_budget_fixture_redis_close_failed"
      process.stderr.write(`redis_close: ${message}\n`)
      process.exitCode = 1
    }
  }
}

import { randomUUID } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { fileURLToPath } from "node:url"
import { Queue } from "bullmq"
import { Pool, type PoolClient } from "pg"
import { Redis } from "ioredis"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { redactSensitiveText } from "@jobcopilot/shared"
import { InMemoryToolLifecycleSink, ToolLifecycle, type LifecycleCall } from "../runtime/tools/lifecycle.js"
import { redactJobReadOutput } from "../runtime/tools/job-read-output-redaction.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const RESULT_MARKER = "durable-child-result-after-process-restart"
const FINAL_MARKER = "parent-resumed-from-durable-child-result"
const DUPLICATE_REDELIVERY_JOB_ID = "00000000-0000-4000-8000-000000000547"

type RestartSetupPhase =
  | "recovery_scanner_import"
  | "turn_queue_import"
  | "subagent_queue_import"
  | "redis_ping"
  | "turn_queue_ready"
  | "child_queue_ready"
  | "user_seed"
  | "session_seed"

type RestartSetupOutcome = "started" | "completed" | "failed"
type RestartSetupReporter = (phase: RestartSetupPhase, outcome: RestartSetupOutcome) => void

function reportRestartSetupPhase(phase: RestartSetupPhase, outcome: RestartSetupOutcome): void {
  process.stdout.write(`PROCESS_RESTART_SETUP phase=${phase} outcome=${outcome}\n`)
}

async function runRestartSetupPhase<T>(
  phase: RestartSetupPhase,
  operation: () => Promise<T>,
  report: RestartSetupReporter = reportRestartSetupPhase,
): Promise<T> {
  const mark = (outcome: RestartSetupOutcome) => {
    try { report(phase, outcome) } catch { /* Diagnostics do not change fixture behavior. */ }
  }
  mark("started")
  try {
    const result = await operation()
    mark("completed")
    return result
  } catch (error: unknown) {
    mark("failed")
    throw error
  }
}

describe("parent restart setup diagnostics", () => {
  it("reports only a fixed phase and completed outcome for successful setup", async () => {
    const markers: Array<[RestartSetupPhase, RestartSetupOutcome]> = []
    await expect(runRestartSetupPhase("redis_ping", async () => "ready", (phase, outcome) => {
      markers.push([phase, outcome])
    })).resolves.toBe("ready")
    expect(markers).toEqual([["redis_ping", "started"], ["redis_ping", "completed"]])
  })

  it("reports a failed phase and preserves the original setup error", async () => {
    const markers: Array<[RestartSetupPhase, RestartSetupOutcome]> = []
    const original = new Error("private setup detail")
    const report: RestartSetupReporter = (phase, outcome) => {
      markers.push([phase, outcome])
      throw new Error("diagnostic writer failed")
    }
    await expect(runRestartSetupPhase("session_seed", async () => {
      throw original
    }, report)).rejects.toBe(original)
    expect(markers).toEqual([["session_seed", "started"], ["session_seed", "failed"]])
  })
})

function dedicatedDatabaseUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) return null
  const url = new URL(value)
  if (
    process.env.CI !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1"
    || url.port !== "5432"
    || url.username !== "postgres"
    || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}`
    || url.search !== ""
    || url.hash !== ""
  ) throw new Error("Process-restart integration requires the dedicated disposable PostgreSQL service URL")
  return value
}

function dedicatedRedisUrl(): string | null {
  const value = process.env.AGENT_TURN_REDIS_TEST_URL
  if (!value) return null
  const url = new URL(value)
  if (
    process.env.CI !== "true"
    || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || url.protocol !== "redis:"
    || !["127.0.0.1", "localhost", "::1"].includes(url.hostname)
    || url.port !== "6379"
    || url.pathname !== "/15"
    || url.username !== ""
    || url.password !== ""
    || url.search !== ""
    || url.hash !== ""
  ) throw new Error("Process-restart integration accepts only the dedicated disposable Redis DB 15 URL")
  return value
}

const databaseUrl = dedicatedDatabaseUrl()
const redisUrl = dedicatedRedisUrl()
const describeWithServices = databaseUrl && redisUrl ? describe : describe.skip

const PHONE_LIKE_UUID = "00000000-0000-4000-8000-000000000000"

function alphaOnlyUuidSuffix(value: string): string {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) throw new Error("invalid_fixture_uuid_nonce")
  // Hex nibbles map bijectively to a-p; q marks the original hyphen boundaries.
  return value.toLowerCase().replace(/[0-9a-f-]/g, character =>
    character === "-" ? "q" : String.fromCharCode(97 + Number.parseInt(character, 16)))
}

describe("duplicate redelivery fixture redaction-safe suffix", () => {
  it("keeps the nonce injective without exposing phone-like UUIDs in lifecycle or job results", async () => {
    const suffix = alphaOnlyUuidSuffix(PHONE_LIKE_UUID)
    const nextSuffix = alphaOnlyUuidSuffix("00000000-0000-4000-8000-000000000001")
    expect(suffix).toMatch(/^[a-q]+$/)
    expect(nextSuffix).not.toBe(suffix)
    expect(redactSensitiveText(PHONE_LIKE_UUID)).toBe("[REDACTED_PHONE]")
    expect(redactSensitiveText(suffix)).toBe(suffix)

    const description = "recruiter@example.com +353 87 123 4567"
    const outputFor = (company: string, role: string) => ({
      jobs: [{ id: DUPLICATE_REDELIVERY_JOB_ID, company, role, description }],
      page: 1,
      hasMore: false,
    })
    const oldRawOutput = outputFor(
      `Fixture Employer ${PHONE_LIKE_UUID}`,
      `Fixture Engineer ${PHONE_LIKE_UUID}`,
    )
    const oldOutput = redactJobReadOutput("jobs.search", oldRawOutput)
    expect(oldOutput).toMatchObject({
      jobs: [{
        id: DUPLICATE_REDELIVERY_JOB_ID,
        company: "Fixture Employer [REDACTED_PHONE]",
        role: "Fixture Engineer [REDACTED_PHONE]",
        description: "[REDACTED_EMAIL] [REDACTED_PHONE]",
      }],
      page: 1,
      hasMore: false,
    })

    const safeOutput = outputFor(`Fixture Employer ${suffix}`, `Fixture Engineer ${suffix}`)
    const directResult = redactJobReadOutput("jobs.search", safeOutput)
    expect(directResult).toEqual({
      jobs: [{
        id: DUPLICATE_REDELIVERY_JOB_ID,
        company: `Fixture Employer ${suffix}`,
        role: `Fixture Engineer ${suffix}`,
        description: "[REDACTED_EMAIL] [REDACTED_PHONE]",
      }],
      page: 1,
      hasMore: false,
    })

    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink })
    const call: LifecycleCall = {
      id: `duplicate-read:${PHONE_LIKE_UUID}`,
      toolName: "jobs.search",
      toolVersion: "1",
      sessionId: "fixture-session",
      turnId: "fixture-turn",
      stepId: "fixture-step",
    }
    await lifecycle.started(call, { target: PHONE_LIKE_UUID, limit: 1 })
    expect(sink.events[0]?.item).toMatchObject({ input: { target: "[REDACTED_PHONE]", limit: 1 } })
    const oldLifecycleResult = await lifecycle.completed(call, oldRawOutput)
    expect(oldLifecycleResult).toEqual(oldOutput)
    expect(sink.events[1]?.item).toMatchObject({ type: "tool_result", output: oldOutput })
    const safeCall = { ...call, id: `duplicate-read:${suffix}` }
    await lifecycle.started(safeCall, { target: suffix, limit: 1 })
    expect(sink.events[2]?.item).toMatchObject({ toolCallId: safeCall.id, input: { target: suffix, limit: 1 } })
    const lifecycleResult = await lifecycle.completed(safeCall, safeOutput)
    expect(lifecycleResult).toEqual(directResult)
    expect(sink.events[3]?.item).toMatchObject({ type: "tool_result", output: directResult })
  })
})

type FixtureFollowUp = { clientMessageId: string; text: string }
type CheckpointKind = "approval" | "question" | "tool-result"
type WorkerMode = "accept-message" | "park-parent" | "resume-parent" | "duplicate-turn-redelivery" | "park-active-follow-up"
  | "accept-active-follow-up" | "resume-active-follow-up" | "replay-active-terminal" | "policy-replay-worker1"
  | "policy-replay-worker2" | "checkpoint-worker1" | "checkpoint-worker2" | "resolve-checkpoint"
type FixtureIds = {
  suffix: string
  userId: string
  sessionId: string
  turnId: string
  followUps?: FixtureFollowUp[]
  followUpCommand?: FixtureFollowUp & { userId?: string; sessionId?: string }
  checkpointKind?: CheckpointKind
  checkpointWaitId?: string
  checkpointJobId?: string
  checkpointAnswer?: string
  readCallId?: string
  policyJobId?: string
  policySearchTarget?: string
}
type WorkerChild = ChildProcess & { output: string[]; errors: string[] }
type ExitWaitContext = { stage: string; pid?: number; requestedSignal?: string; signalAccepted?: boolean; timeoutMs?: number }
type CleanupFailurePredicate =
  | "worker_cleanup_failed"
  | "turn_queue_resume_failed"
  | "turn_queue_still_paused_child_alive"
  | "turn_fixture_discovery_failed"
  | "turn_fixture_job_cleanup_failed"
  | "turn_fixture_job_cleanup_skipped_child_alive"
  | "fixture_job_cleanup_failed"
  | "fixture_user_cleanup_failed"
  | "auxiliary_user_cleanup_failed"
  | "subagent_job_cleanup_failed"
  | "turn_queue_close_failed"
  | "subagent_queue_close_failed"
  | "shared_redis_connections_cleanup_failed"
  | "redis_client_cleanup_failed"
  | "postgres_pool_cleanup_failed"
  | "after_test_turn_queue_resume_failed"
  | "after_test_turn_queue_still_paused_child_alive"
  | "after_test_turn_discovery_failed"
  | "after_test_turn_job_cleanup_failed"
  | "after_test_fixture_session_cleanup_failed"
  | "after_test_fixture_job_cleanup_failed"
  | "after_test_auxiliary_user_cleanup_failed"
  | "terminal_race_worker_cleanup_failed"
  | "terminal_race_turn_discovery_failed"
  | "terminal_race_turn_queue_resume_failed"
  | "terminal_race_turn_queue_still_paused_child_alive"
  | "terminal_race_fixture_session_cleanup_failed"
type WorkerCleanupFailurePredicate =
  | "shutdown_command_write_failed"
  | "graceful_shutdown_wait_failed"
  | "sigkill_request_failed"
  | "sigkill_exit_wait_failed"
  | "forced_exit_state_missing"
type WorkerCleanupFailureDiagnostic =
  `worker_cleanup_failed:${"" | "shutdown_command_write_failed,"}graceful_shutdown_wait_failed,${"" | "sigkill_request_failed,"}${"sigkill_exit_wait_failed" | "forced_exit_state_missing"}`
type CleanupFailureDiagnostic = CleanupFailurePredicate | WorkerCleanupFailureDiagnostic
type CommandAcceptanceResult = {
  inputId: string
  turnId: string
  disposition: string
  originalDisposition?: string
}
type CommandAcceptance = { accepted: CommandAcceptanceResult; duplicate: CommandAcceptanceResult }

const fixturePath = fileURLToPath(new URL("./production-bootstrap-process-restart.fixture.mjs", import.meta.url))
const workerCwd = fileURLToPath(new URL("../..", import.meta.url))
const webTsconfigPath = fileURLToPath(new URL("../../../web/tsconfig.json", import.meta.url))
const WEB_ALIAS_MODES = new Set<WorkerMode>(["accept-message", "accept-active-follow-up", "replay-active-terminal", "resolve-checkpoint"])

function tsconfigForWorker(mode: WorkerMode, ids: FixtureIds): string | undefined {
  return WEB_ALIAS_MODES.has(mode) || mode === "checkpoint-worker1" && ids.checkpointKind === "question" ? webTsconfigPath : undefined
}

describe("restart fixture process tsconfig selection", () => {
  it("uses the Web paths only for processes that import Web modules", () => {
    const ids: FixtureIds = { suffix: "fixture", userId: "user", sessionId: "session", turnId: "turn" }
    for (const mode of WEB_ALIAS_MODES) expect(tsconfigForWorker(mode, ids)).toBe(webTsconfigPath)
    expect(tsconfigForWorker("checkpoint-worker1", { ...ids, checkpointKind: "question" })).toBe(webTsconfigPath)
    expect(tsconfigForWorker("checkpoint-worker1", { ...ids, checkpointKind: "approval" })).toBeUndefined()
    expect(tsconfigForWorker("checkpoint-worker2", { ...ids, checkpointKind: "question" })).toBeUndefined()
    expect(tsconfigForWorker("park-parent", ids)).toBeUndefined()
    expect(webTsconfigPath).toMatch(/[\\/]apps[\\/]web[\\/]tsconfig\.json$/)
  })
})

function startWorker(mode: WorkerMode, ids: FixtureIds): WorkerChild {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl!, REDIS_URL: redisUrl!, AGENT_RUNTIME_PG_TEST_URL: databaseUrl! }
  const tsconfigPath = tsconfigForWorker(mode, ids)
  if (tsconfigPath) env.TSX_TSCONFIG_PATH = tsconfigPath
  const child = spawn(process.execPath, ["--import", "tsx", fixturePath, mode, JSON.stringify(ids)], {
    cwd: workerCwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  }) as WorkerChild
  child.output = []
  child.errors = []
  let stdout = ""
  let stderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk
    const lines = stdout.split("\n")
    stdout = lines.pop() ?? ""
    child.output.push(...lines.map(line => line.trim()).filter(Boolean))
  })
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk
    const lines = stderr.split("\n")
    stderr = lines.pop() ?? ""
    child.errors.push(...lines.map(line => line.trim()).filter(Boolean))
  })
  return child
}

function parseCommandAcceptance(line: string): CommandAcceptance {
  const prefix = "COMMAND_ACCEPTED "
  if (!line.startsWith(prefix)) throw new Error(`Unexpected command acceptance output: ${line}`)
  return JSON.parse(line.slice(prefix.length)) as CommandAcceptance
}

async function waitForLine(child: WorkerChild, prefix: string, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const line = child.output.find(value => value.startsWith(prefix))
    if (line) return line
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Worker exited before ${prefix}: ${child.errors.join("\n")}`)
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${prefix}; stdout=${child.output.join(" | ")}; stderr=${child.errors.join(" | ")}`)
}

async function waitForQueueJob(queue: Queue, jobId: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = await queue.getJob(jobId)
    if (job) return job
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for BullMQ job ${jobId}`)
}

type DuplicateRedeliveryWaitPredicate =
  | "command_acceptance_line_received"
  | "command_acceptance_process_exited"
  | "duplicate_worker_ready"
  | "initial_queue_job_available"
  | "completed_queue_job_available"
  | "replayed_queue_job_available"
  | "replay_delivery_line_received"
  | "replay_delivery_status_matches"
  | "shutdown_completion_line_received"
  | "worker_shutdown_process_exited"

type DuplicateRedeliveryAssertionPredicate =
  | "assertion_sentinel_matches"
  | "fixture_job_inserted"
  | "fixture_session_inserted"
  | "command_acceptance_worker_started"
  | "command_acceptance_output_parseable"
  | "command_acceptance_exit_zero"
  | "command_acceptance_disposition_started"
  | "duplicate_command_matches_original"
  | "turn_job_key_created"
  | "pending_job_id_matches_turn_job"
  | "pending_job_data_matches_turn"
  | "queue_paused_before_first_delivery"
  | "duplicate_worker_started"
  | "queue_resumed_for_first_delivery"
  | "completed_job_id_matches_turn_job"
  | "completed_job_state_completed"
  | "first_receipt_query_succeeded"
  | "first_receipt_matches_redacted_search"
  | "first_policy_outbox_matches_event"
  | "initial_step_snapshot_nonempty"
  | "final_response_contains_fixture_marker"
  | "final_response_json_parseable"
  | "final_response_marks_completed"
  | "final_response_evidence_refs_match"
  | "persisted_items_present"
  | "persisted_events_present"
  | "first_model_calls_exact"
  | "queue_paused_before_replay"
  | "completed_job_retried"
  | "replay_job_id_matches_turn_job"
  | "replay_job_timestamp_unchanged"
  | "replay_job_data_unchanged"
  | "replay_job_state_waiting"
  | "queue_resumed_for_replay"
  | "final_receipt_query_succeeded"
  | "persisted_step_snapshot_unchanged"
  | "final_receipt_unchanged"
  | "replayed_model_calls_unchanged"
  | "delivery_history_exact"
  | "shutdown_command_written"
  | "worker_shutdown_exit_zero"

type DuplicateRedeliveryScenarioPredicate = DuplicateRedeliveryWaitPredicate | DuplicateRedeliveryAssertionPredicate

function duplicateRedeliveryScenarioFailure(predicate: DuplicateRedeliveryScenarioPredicate): Error {
  return new Error(`duplicate_redelivery_evidence_failed:${predicate}`)
}

async function runDuplicateRedeliveryStep<T>(
  predicate: DuplicateRedeliveryScenarioPredicate,
  action: () => T | Promise<T>,
): Promise<T> {
  try {
    return await action()
  } catch {
    throw duplicateRedeliveryScenarioFailure(predicate)
  }
}

async function assertDuplicateRedelivery(
  predicate: DuplicateRedeliveryAssertionPredicate,
  assertion: () => unknown | Promise<unknown>,
): Promise<void> {
  await runDuplicateRedeliveryStep(predicate, assertion)
}

async function waitForDuplicateRedeliveryLine(
  child: WorkerChild,
  prefix: string,
  predicate: DuplicateRedeliveryWaitPredicate,
  timeoutMs = 20_000,
): Promise<string> {
  return runDuplicateRedeliveryStep(predicate, () => waitForLine(child, prefix, timeoutMs))
}

async function waitForDuplicateRedeliveryQueueJob(
  queue: Queue,
  jobId: string,
  predicate: DuplicateRedeliveryWaitPredicate,
  timeoutMs = 20_000,
) {
  return runDuplicateRedeliveryStep(predicate, () => waitForQueueJob(queue, jobId, timeoutMs))
}

async function waitForDuplicateRedeliveryExit(
  child: WorkerChild,
  context: ExitWaitContext,
  predicate: DuplicateRedeliveryWaitPredicate,
): Promise<void> {
  return runDuplicateRedeliveryStep(predicate, () => waitForExit(child, context))
}

async function duplicateRedeliveryFailureSnapshot(
  pool: Pool,
  queue: Queue,
  turnId: string,
  sessionId: string,
  jobId: string,
  worker: WorkerChild,
): Promise<DuplicateRedeliveryFailurePredicate[]> {
  try {
    const [turn, latestStep, failureEvent, job] = await Promise.all([
      pool.query<{ status: string | null; rootStatus: string | null }>(`SELECT turn."status", root."status" AS "rootStatus"
        FROM "agent_turns" AS turn
        LEFT JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."turnId" = turn."id"
        WHERE turn."id" = $1 AND turn."sessionId" = $2`, [turnId, sessionId]),
      pool.query<{ status: string | null }>(`SELECT "status"
        FROM "agent_steps" WHERE "turnId" = $1 AND "sessionId" = $2 ORDER BY "ordinal" DESC LIMIT 1`, [turnId, sessionId]),
      pool.query(`SELECT 1 FROM "agent_events"
        WHERE "turnId" = $1 AND "sessionId" = $2 AND "type" = 'turn.failed'
        ORDER BY "sequence" DESC LIMIT 1`, [turnId, sessionId]),
      queue.getJob(jobId).then(async found => found ? await found.getState() : "missing"),
    ])
    const failures: DuplicateRedeliveryFailurePredicate[] = []
    if (turn.rows[0]?.status !== "completed") failures.push("turn_completed")
    if (turn.rows[0]?.rootStatus !== "completed") failures.push("root_completed")
    if (latestStep.rows[0]?.status !== "completed") failures.push("latest_step_completed")
    if (failureEvent.rows.length !== 0) failures.push("no_turn_failed_event")
    if (job !== "completed") failures.push("queue_job_completed")
    if (worker.errors.length !== 0) failures.push("worker_stderr_empty")
    return failures
  } catch {
    return ["runtime_diagnostics_unavailable"]
  }
}

type DuplicateRedeliveryFailurePredicate =
  | "turn_completed"
  | "root_completed"
  | "latest_step_completed"
  | "no_turn_failed_event"
  | "queue_job_completed"
  | "worker_stderr_empty"
  | "runtime_diagnostics_unavailable"
  | "first_delivery_completion_line_matches"
  | "turn_completion_wait_resolved"
  | DuplicateRedeliveryFixturePredicate
  | "fixture_predicate_diagnostic_unavailable"

const DUPLICATE_REDELIVERY_PREDICATE_MARKER = "DUPLICATE_REDELIVERY_PREDICATES "
const DUPLICATE_REDELIVERY_PREDICATE_FALLBACK = "fixture_predicate_diagnostic_unavailable"
const DUPLICATE_REDELIVERY_FIXTURE_PREDICATES = [
  "read_tool_use_count",
  "read_tool_assistant_role",
  "read_tool_name",
  "read_tool_input_shape_and_target",
  "read_tool_result_count",
  "read_tool_result_role",
  "read_result_json_parseable",
  "persisted_lifecycle_event_count",
  "owned_job_row_count",
  "owned_job_id",
  "owned_job_user",
  "owned_job_description",
  "model_result_job_count",
  "model_result_job_id_matches_owned_row",
  "started_tool_name",
  "started_tool_call_id",
  "started_status",
  "started_input",
  "completed_tool_name",
  "completed_tool_call_id",
  "completed_status",
  "completed_error_code",
  "completed_output_matches_model_result",
  "result_job_id",
  "result_job_company",
  "result_job_role",
  "result_job_description_redacted",
  "raw_description_absent",
  "result_page",
  "result_has_more",
] as const
type DuplicateRedeliveryFixturePredicate = typeof DUPLICATE_REDELIVERY_FIXTURE_PREDICATES[number]
const duplicateRedeliveryFixturePredicateNames: ReadonlySet<string> = new Set(DUPLICATE_REDELIVERY_FIXTURE_PREDICATES)

function duplicateRedeliveryFixtureFailurePredicates(output: readonly string[]): Array<DuplicateRedeliveryFixturePredicate | typeof DUPLICATE_REDELIVERY_PREDICATE_FALLBACK> {
  const markerLines = output.filter(line => line.startsWith(DUPLICATE_REDELIVERY_PREDICATE_MARKER))
  if (markerLines.length !== 1) return [DUPLICATE_REDELIVERY_PREDICATE_FALLBACK]

  try {
    const parsed: unknown = JSON.parse(markerLines[0].slice(DUPLICATE_REDELIVERY_PREDICATE_MARKER.length))
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > DUPLICATE_REDELIVERY_FIXTURE_PREDICATES.length) {
      return [DUPLICATE_REDELIVERY_PREDICATE_FALLBACK]
    }
    const safeNames = parsed.filter((name: unknown): name is DuplicateRedeliveryFixturePredicate =>
      typeof name === "string" && duplicateRedeliveryFixturePredicateNames.has(name),
    )
    if (safeNames.length !== parsed.length || new Set(safeNames).size !== safeNames.length) {
      return [DUPLICATE_REDELIVERY_PREDICATE_FALLBACK]
    }
    return safeNames
  } catch {
    return [DUPLICATE_REDELIVERY_PREDICATE_FALLBACK]
  }
}

function firstDeliveryFailureDiagnostic(
  failures: readonly DuplicateRedeliveryFailurePredicate[],
  output: readonly string[],
): string {
  const fixtureFailures = duplicateRedeliveryFixtureFailurePredicates(output)
  return `First production Turn delivery failed [${[
    "first_delivery_completion_line_matches",
    ...fixtureFailures,
    ...failures,
  ].join(",")}]`
}

describe("duplicate redelivery failure diagnostics", () => {
  it("includes recognized fixture predicates in the first-delivery diagnostic", () => {
    const marker = `${DUPLICATE_REDELIVERY_PREDICATE_MARKER}${JSON.stringify(["read_tool_name", "owned_job_row_count"])}`
    const diagnostic = firstDeliveryFailureDiagnostic(["turn_completed"], [marker])

    expect(diagnostic).toBe("First production Turn delivery failed [first_delivery_completion_line_matches,read_tool_name,owned_job_row_count,turn_completed]")
  })

  it("collapses malformed or unrecognized fixture markers to a fixed safe predicate", () => {
    const privateValue = "private-payload 5551234567 private-id"
    const unsafeMarkers = [
      `${DUPLICATE_REDELIVERY_PREDICATE_MARKER}${JSON.stringify(["read_tool_name", privateValue])}`,
      `${DUPLICATE_REDELIVERY_PREDICATE_MARKER}${JSON.stringify(["unrecognized_predicate"])}`,
      `${DUPLICATE_REDELIVERY_PREDICATE_MARKER}not-json ${privateValue}`,
      `${DUPLICATE_REDELIVERY_PREDICATE_MARKER}${JSON.stringify(["read_tool_name"])} trailing ${privateValue}`,
    ]
    const unsafeOutputs: string[][] = [[], ...unsafeMarkers.map(marker => [marker])]
    const validMarker = `${DUPLICATE_REDELIVERY_PREDICATE_MARKER}${JSON.stringify(["read_tool_name"])}`
    unsafeOutputs.push([validMarker, validMarker])

    for (const output of unsafeOutputs) {
      const diagnostic = firstDeliveryFailureDiagnostic(["turn_completed"], output)
      expect(diagnostic).toContain(DUPLICATE_REDELIVERY_PREDICATE_FALLBACK)
      expect(diagnostic).not.toContain(privateValue)
      expect(diagnostic).not.toContain("private-payload")
      expect(diagnostic).not.toContain("5551234567")
      expect(diagnostic).not.toContain("private-id")
      expect(diagnostic).not.toContain("read_tool_name")
      expect(diagnostic).not.toContain("unrecognized_predicate")
    }
  })

  it("returns only fixed names for mismatched runtime predicates", async () => {
    const privateValue = "private-payload 5551234567 private-id"
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('FROM "agent_turns"')) return { rows: [{ status: "failed", rootStatus: privateValue }] }
        if (sql.includes('FROM "agent_steps"')) return { rows: [{ status: privateValue }] }
        return { rows: [{ value: privateValue }] }
      },
    } as unknown as Pool
    const queue = {
      getJob: async () => ({ getState: async () => privateValue }),
    } as unknown as Queue
    const worker = { errors: [privateValue] } as WorkerChild

    const failures = await duplicateRedeliveryFailureSnapshot(pool, queue, "private-turn", "private-session", "private-job", worker)

    expect(failures).toEqual([
      "turn_completed",
      "root_completed",
      "latest_step_completed",
      "no_turn_failed_event",
      "queue_job_completed",
      "worker_stderr_empty",
    ])
    expect(failures.join(",")).not.toContain(privateValue)
    expect(failures.join(",")).not.toContain("private-")
  })

  it("returns no failures when all expected runtime predicates hold", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('FROM "agent_turns"')) return { rows: [{ status: "completed", rootStatus: "completed" }] }
        if (sql.includes('FROM "agent_steps"')) return { rows: [{ status: "completed" }] }
        return { rows: [] }
      },
    } as unknown as Pool
    const queue = { getJob: async () => ({ getState: async () => "completed" }) } as unknown as Queue
    const worker = { errors: [] } as unknown as WorkerChild

    await expect(duplicateRedeliveryFailureSnapshot(pool, queue, "turn", "session", "job", worker)).resolves.toEqual([])
  })

  it("uses a fixed diagnostic when runtime queries fail", async () => {
    const pool = { query: async () => { throw new Error("private-query-error") } } as unknown as Pool
    const queue = { getJob: async () => null } as unknown as Queue
    const worker = { errors: [] } as unknown as WorkerChild

    await expect(duplicateRedeliveryFailureSnapshot(pool, queue, "turn", "session", "job", worker))
      .resolves.toEqual(["runtime_diagnostics_unavailable"])
  })

  it("keeps redelivery worker and queue wait failures to fixed predicate names", async () => {
    const privateValue = "private-payload private-id private-stderr"
    const worker = {
      output: [privateValue],
      errors: [privateValue],
      exitCode: 1,
      signalCode: null,
    } as unknown as WorkerChild
    await expect(waitForDuplicateRedeliveryLine(worker, "READY", "duplicate_worker_ready"))
      .rejects.toMatchObject({ message: "duplicate_redelivery_evidence_failed:duplicate_worker_ready" })

    const queue = { getJob: async () => null } as unknown as Queue
    await expect(waitForDuplicateRedeliveryQueueJob(queue, "private-job-id", "replayed_queue_job_available", 0))
      .rejects.toMatchObject({ message: "duplicate_redelivery_evidence_failed:replayed_queue_job_available" })

    const processChild = {
      output: [privateValue],
      errors: [privateValue],
      exitCode: null,
      signalCode: null,
      killed: false,
      pid: 123,
      once() { return this },
      off() { return this },
    } as unknown as WorkerChild
    await expect(waitForDuplicateRedeliveryExit(processChild, { stage: privateValue, pid: 123, timeoutMs: 0 }, "worker_shutdown_process_exited"))
      .rejects.toMatchObject({ message: "duplicate_redelivery_evidence_failed:worker_shutdown_process_exited" })
  })

  it("keeps redelivery assertion failures to the fixed predicate name", async () => {
    const privateValue = "private-payload 5551234567 private-id"
    let diagnostic = ""
    try {
      await assertDuplicateRedelivery("assertion_sentinel_matches", () => {
        expect(privateValue).toBe("different-private-value")
      })
    } catch (error) {
      diagnostic = error instanceof Error ? error.message : "unexpected_non_error_failure"
    }

    expect(diagnostic).toBe("duplicate_redelivery_evidence_failed:assertion_sentinel_matches")
    expect(diagnostic).not.toContain(privateValue)
    expect(diagnostic).not.toContain("private-id")
  })

  it("keeps worker cleanup diagnostics to fixed predicate names", async () => {
    const privateValue = "private-session private-job private-payload 5551234567 private-stderr"
    const discoveryFailures: CleanupFailureDiagnostic[] = []
    await attemptCleanup(discoveryFailures, "turn_fixture_discovery_failed", async () => {
      throw new Error(privateValue)
    })
    expect(discoveryFailures).toEqual(["turn_fixture_discovery_failed"])
    expect(discoveryFailures.join(",")).not.toContain(privateValue)

    const processChild = Object.assign(new EventEmitter(), {
      output: [privateValue],
      errors: [privateValue],
      exitCode: null,
      signalCode: null,
      killed: false,
      pid: 7654,
      stdin: { write() { throw new Error(privateValue) } },
      kill() { throw new Error(privateValue) },
    }) as unknown as WorkerChild
    vi.useFakeTimers()
    try {
      const cleanup = stopWorkerForCleanup(processChild)
      await vi.advanceTimersByTimeAsync(3_000)
      await vi.advanceTimersByTimeAsync(3_000)
      const diagnostic = await cleanup

      expect(diagnostic).toBe("worker_cleanup_failed:shutdown_command_write_failed,graceful_shutdown_wait_failed,sigkill_request_failed,sigkill_exit_wait_failed")
      expect(diagnostic).not.toContain(privateValue)
      expect(diagnostic).not.toContain("7654")
    } finally {
      vi.useRealTimers()
    }
  })
})

async function duplicateRedeliveryReceipt(pool: Pool, turnId: string, sessionId: string, toolCallId: string) {
  return pool.query<{
    status: string
    leaseOwnerId: string | null
    leaseVersion: number
    finalResponse: string | null
    finalItemCount: string
    stepCount: string
    toolCallStartedEventCount: string
    toolCallCompletedEventCount: string
    policyDecisionEventCount: string
    policyDecisionOutboxCount: string
    policyDecisionPayload: unknown
    policyDecisionOutboxPayload: unknown
    durableItemCount: string
    durableEventCount: string
    completionEventCount: string
    durableSteps: unknown
    toolCallStarted: unknown
    toolResult: unknown
    durableItems: unknown
    durableEvents: unknown
  }>(
    `SELECT turn."status", turn."leaseOwnerId", turn."leaseVersion", turn."finalResponse",
       (SELECT COUNT(*)::text FROM "agent_items" AS item
        WHERE item."turnId" = turn."id" AND item."sessionId" = turn."sessionId" AND item."type" = 'agent_message') AS "finalItemCount",
       (SELECT COUNT(*)::text FROM "agent_steps" AS step
        WHERE step."turnId" = turn."id" AND step."sessionId" = turn."sessionId") AS "stepCount",
       COALESCE((SELECT jsonb_agg(to_jsonb(step) ORDER BY step."ordinal", step."attempt", step."id")
        FROM "agent_steps" AS step
        WHERE step."turnId" = turn."id" AND step."sessionId" = turn."sessionId"), '[]'::jsonb) AS "durableSteps",
       (SELECT COUNT(*)::text FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."type" = 'tool_call.started' AND event."correlationId" = $3
          AND event."idempotencyKey" LIKE 'turn:' || turn."rootTaskId" || ':tool-lifecycle:' || $3 || ':started:%') AS "toolCallStartedEventCount",
       (SELECT COUNT(*)::text FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."type" = 'tool_call.completed' AND event."correlationId" = $3
          AND event."idempotencyKey" LIKE 'turn:' || turn."rootTaskId" || ':tool-lifecycle:' || $3 || ':completed:%') AS "toolCallCompletedEventCount",
       (SELECT COUNT(*)::text FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."type" = 'policy.decision' AND event."correlationId" = $3) AS "policyDecisionEventCount",
       (SELECT COUNT(*)::text FROM "agent_events" AS event
        JOIN "agent_outbox" AS outbox ON outbox."idempotencyKey" = 'agent-event:' || event."id"
          AND outbox."payload"->>'eventId' = event."id" AND outbox."aggregateId" = turn."sessionId"
          AND outbox."topic" = 'agent.events'
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."type" = 'policy.decision' AND event."correlationId" = $3) AS "policyDecisionOutboxCount",
       (SELECT COUNT(*)::text FROM "agent_items" AS item
        WHERE item."turnId" = turn."id" AND item."sessionId" = turn."sessionId") AS "durableItemCount",
       (SELECT COUNT(*)::text FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId") AS "durableEventCount",
       (SELECT COUNT(*)::text FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."idempotencyKey" = 'turn:' || turn."id" || ':event:turn-completed') AS "completionEventCount",
       (SELECT event."payload" FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."type" = 'tool_call.started' AND event."correlationId" = $3
          AND event."idempotencyKey" LIKE 'turn:' || turn."rootTaskId" || ':tool-lifecycle:' || $3 || ':started:%'
        ORDER BY event."sequence" DESC LIMIT 1) AS "toolCallStarted",
       (SELECT event."payload" FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."type" = 'tool_call.completed' AND event."correlationId" = $3
          AND event."idempotencyKey" LIKE 'turn:' || turn."rootTaskId" || ':tool-lifecycle:' || $3 || ':completed:%'
        ORDER BY event."sequence" DESC LIMIT 1) AS "toolResult",
       (SELECT event."payload" FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."type" = 'policy.decision' AND event."correlationId" = $3
        ORDER BY event."sequence" DESC LIMIT 1) AS "policyDecisionPayload",
       (SELECT outbox."payload"->'payload' FROM "agent_events" AS event
        JOIN "agent_outbox" AS outbox ON outbox."idempotencyKey" = 'agent-event:' || event."id"
          AND outbox."payload"->>'eventId' = event."id" AND outbox."aggregateId" = turn."sessionId"
          AND outbox."topic" = 'agent.events'
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"
          AND event."type" = 'policy.decision' AND event."correlationId" = $3
        ORDER BY event."sequence" DESC LIMIT 1) AS "policyDecisionOutboxPayload",
       COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', item."id", 'type', item."type", 'status', item."status", 'revision', item."revision", 'content', item."content"
        ) ORDER BY item."revision", item."id")
        FROM "agent_items" AS item
        WHERE item."turnId" = turn."id" AND item."sessionId" = turn."sessionId"), '[]'::jsonb) AS "durableItems",
       COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', event."id", 'sequence', event."sequence", 'type', event."type", 'idempotencyKey', event."idempotencyKey", 'payload', event."payload"
        ) ORDER BY event."sequence", event."id")
        FROM "agent_events" AS event
        WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId"), '[]'::jsonb) AS "durableEvents"
     FROM "agent_turns" AS turn WHERE turn."id" = $1 AND turn."sessionId" = $2`,
    [turnId, sessionId, toolCallId],
  )
}

async function policyDecisionReplayReceipt(pool: Pool, turnId: string, sessionId: string, toolCallId: string) {
  const [events, tools, root] = await Promise.all([
    pool.query<{
      id: string; taskId: string | null; idempotencyKey: string; payload: Record<string, unknown>
      outboxCount: string; eventReferenceCount: string; outboxId: string | null; outboxTopic: string | null
      outboxAggregateId: string | null; outboxIdempotencyKey: string | null; outboxPayload: Record<string, unknown> | null
    }>(
      `SELECT event."id", event."taskId", event."idempotencyKey", event."payload",
         (SELECT COUNT(*)::text FROM "agent_outbox" AS outbox
          WHERE outbox."topic" = 'agent.events' AND outbox."aggregateId" = event."sessionId"
            AND outbox."idempotencyKey" = 'agent-event:' || event."id") AS "outboxCount",
         (SELECT COUNT(*)::text FROM "agent_outbox" AS outbox
          WHERE outbox."topic" = 'agent.events' AND outbox."aggregateId" = event."sessionId"
            AND outbox."payload"->>'eventId' = event."id") AS "eventReferenceCount",
         outbox."id" AS "outboxId", outbox."topic" AS "outboxTopic", outbox."aggregateId" AS "outboxAggregateId",
         outbox."idempotencyKey" AS "outboxIdempotencyKey", outbox."payload" AS "outboxPayload"
       FROM "agent_events" AS event
       LEFT JOIN "agent_outbox" AS outbox ON outbox."topic" = 'agent.events' AND outbox."aggregateId" = event."sessionId"
         AND outbox."idempotencyKey" = 'agent-event:' || event."id"
       WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" = 'policy.decision'
         AND event."correlationId" = $3 ORDER BY event."sequence"`,
      [sessionId, turnId, toolCallId],
    ),
    pool.query<{
      callCount: string; resultCount: string; completedCallCount: string
      recoveredTurnEventCount: string; lifecycleCompletionEventCount: string
      resultStatus: string | null; toolName: string | null
      result: Record<string, unknown> | null
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = $1 AND "type" = 'tool_call' AND "content"->>'toolCallId' = $2) AS "callCount",
         (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = $1 AND "type" = 'tool_result' AND "content"->>'toolCallId' = $2) AS "resultCount",
         (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = $1 AND "type" = 'tool_call' AND "status" = 'completed'
           AND "content"->>'toolCallId' = $2 AND "content"->>'status' = 'completed') AS "completedCallCount",
         (SELECT COUNT(*)::text FROM "agent_events" AS event
           JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
           WHERE event."turnId" = $1 AND event."type" = 'tool_call.completed' AND event."correlationId" = $2
             AND event."idempotencyKey" = 'turn:' || turn."id" || ':event:tool-recovered:' || $2) AS "recoveredTurnEventCount",
         (SELECT COUNT(*)::text FROM "agent_events" AS event
           JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
           WHERE event."turnId" = $1 AND event."type" = 'tool_call.completed' AND event."correlationId" = $2
             AND event."idempotencyKey" LIKE 'turn:' || turn."rootTaskId" || ':tool-lifecycle:' || $2 || ':completed:%') AS "lifecycleCompletionEventCount",
         (SELECT "status" FROM "agent_items" WHERE "turnId" = $1 AND "type" = 'tool_result' AND "content"->>'toolCallId' = $2 LIMIT 1) AS "resultStatus",
         (SELECT "content"->>'toolName' FROM "agent_items" WHERE "turnId" = $1 AND "type" = 'tool_call' AND "content"->>'toolCallId' = $2 LIMIT 1) AS "toolName",
         (SELECT "content" FROM "agent_items" WHERE "turnId" = $1 AND "type" = 'tool_result' AND "content"->>'toolCallId' = $2 LIMIT 1) AS "result"`,
      [turnId, toolCallId],
    ),
    pool.query<{
      status: string; leaseOwnerId: string | null; leaseVersion: number; rootTaskId: string
      turnLeaseActive: boolean; rootStatus: string; rootAttemptCount: number; rootLeaseOwner: string | null; rootLeaseActive: boolean
      stepId: string | null; stepAttempt: number | null; stepTaskId: string | null
    }>(
      `SELECT turn."status", turn."leaseOwnerId", turn."leaseVersion", turn."rootTaskId",
         (turn."leaseExpiresAt" > clock_timestamp()) AS "turnLeaseActive",
         root."status" AS "rootStatus", root."attemptCount" AS "rootAttemptCount", root."leaseOwner" AS "rootLeaseOwner",
         (root."leaseExpiresAt" > clock_timestamp()) AS "rootLeaseActive",
         step."id" AS "stepId", step."attempt" AS "stepAttempt", step."taskId" AS "stepTaskId"
       FROM "agent_turns" AS turn
       JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."turnId" = turn."id"
       LEFT JOIN "agent_items" AS item ON item."turnId" = turn."id" AND item."type" = 'tool_call' AND item."content"->>'toolCallId' = $3
       LEFT JOIN "agent_steps" AS step ON step."id" = item."stepId" AND step."turnId" = turn."id"
       WHERE turn."id" = $1 AND turn."sessionId" = $2`,
      [turnId, sessionId, toolCallId],
    ),
  ])
  return { events: events.rows, tools: tools.rows[0] ?? null, root: root.rows[0] ?? null }
}

type CheckpointResumeDiagnostics = {
  pool: Pool
  queue: Queue
  turnId: string
  sessionId: string
  checkpointKind: CheckpointKind
  waitId: string
  toolCallId: string
  wakeupIdempotencyKey?: string
  turnJobKey: (turnId: string, generation?: number) => string
}

type QuestionWakeupOutboxRow = { topic: string; aggregateId: string; payload: unknown }
type QuestionWakeupEventRow = { sessionId: string; turnId: string; itemId: string | null; type: string; payload: unknown }
type QuestionWaitDiagnosticRow = {
  id: string
  sessionId: string
  turnId: string
  type: string
  status: string
  answerAvailable: string | null
  waitKind: string | null
  waitId: string | null
  toolCallId: string | null
}

function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function questionWakeupLineage(
  expected: {
    sessionId: string; turnId: string; itemId: string; waitId: string; toolCallId: string
    turnStatus: string | null; turnRevision: number | null; waitItem: QuestionWaitDiagnosticRow | null
  },
  outboxes: readonly QuestionWakeupOutboxRow[],
  event: QuestionWakeupEventRow | null,
) {
  const outbox = outboxes[0]
  const envelope = jsonRecord(outbox?.payload)
  const outboxPayload = jsonRecord(envelope.payload)
  const eventPayload = jsonRecord(event?.payload)
  const waitItem = expected.waitItem
  return {
    outboxFound: outboxes.length > 0,
    outboxUnique: outboxes.length === 1,
    outboxTopicMatch: outbox?.topic === "agent.turn.wakeup",
    outboxAggregateSessionMatch: outbox?.aggregateId === expected.sessionId,
    eventFound: event !== null,
    outboxScope: {
      session: envelope.sessionId === expected.sessionId,
      turn: envelope.turnId === expected.turnId,
      item: envelope.itemId === expected.itemId,
      type: envelope.type === "turn.wakeup",
    },
    eventScope: {
      session: event?.sessionId === expected.sessionId,
      turn: event?.turnId === expected.turnId,
      item: event?.itemId === expected.itemId,
      type: event?.type === "turn.wakeup",
    },
    eventMatchesOutboxScope: {
      session: event?.sessionId === envelope.sessionId,
      turn: event?.turnId === envelope.turnId,
      item: event?.itemId === envelope.itemId,
      type: event?.type === envelope.type,
    },
    waitItemScope: {
      found: waitItem !== null,
      session: waitItem?.sessionId === expected.sessionId,
      turn: waitItem?.turnId === expected.turnId,
      type: waitItem?.type === "question",
    },
    eventPayloadMatchesOutbox: {
      waitKind: eventPayload.waitKind === outboxPayload.waitKind,
      waitId: eventPayload.waitId === outboxPayload.waitId,
      itemId: eventPayload.itemId === outboxPayload.itemId,
      turnId: eventPayload.turnId === outboxPayload.turnId,
      toolCallId: eventPayload.toolCallId === outboxPayload.toolCallId,
      status: eventPayload.status === outboxPayload.status,
      nextTurnRevision: eventPayload.nextTurnRevision === outboxPayload.nextTurnRevision,
    },
    eventPayloadMatchesExpected: {
      waitKind: eventPayload.waitKind === "question",
      waitId: eventPayload.waitId === expected.waitId,
      itemId: eventPayload.itemId === expected.itemId,
      turnId: eventPayload.turnId === expected.turnId,
      toolCallId: eventPayload.toolCallId === expected.toolCallId,
      status: eventPayload.status === "answered",
      nextTurnRevision: expected.turnRevision !== null && eventPayload.nextTurnRevision === expected.turnRevision,
    },
    outboxPayloadMatchesExpected: {
      waitKind: outboxPayload.waitKind === "question",
      waitId: outboxPayload.waitId === expected.waitId,
      itemId: outboxPayload.itemId === expected.itemId,
      turnId: outboxPayload.turnId === expected.turnId,
      toolCallId: outboxPayload.toolCallId === expected.toolCallId,
      status: outboxPayload.status === "answered",
      nextTurnRevision: expected.turnRevision !== null && outboxPayload.nextTurnRevision === expected.turnRevision,
    },
    waitItemMatchesExpected: {
      itemId: waitItem?.id === expected.itemId,
      waitKind: waitItem?.waitKind === "question" && waitItem.type === "question",
      waitId: waitItem?.waitId === expected.waitId,
      session: waitItem?.sessionId === expected.sessionId,
      turn: waitItem?.turnId === expected.turnId,
      toolCallId: waitItem?.toolCallId === expected.toolCallId,
      completed: waitItem?.status === "completed" && waitItem.answerAvailable === "true",
    },
    eventPayloadMatchesWaitItem: {
      waitKind: eventPayload.waitKind === waitItem?.waitKind,
      waitId: eventPayload.waitId === waitItem?.waitId,
      itemId: eventPayload.itemId === waitItem?.id,
      turnId: eventPayload.turnId === waitItem?.turnId,
      toolCallId: eventPayload.toolCallId === waitItem?.toolCallId,
    },
    outboxPayloadMatchesWaitItem: {
      waitKind: outboxPayload.waitKind === waitItem?.waitKind,
      waitId: outboxPayload.waitId === waitItem?.waitId,
      itemId: outboxPayload.itemId === waitItem?.id,
      turnId: outboxPayload.turnId === waitItem?.turnId,
      toolCallId: outboxPayload.toolCallId === waitItem?.toolCallId,
    },
    nestedItemIdMatchesEnvelope: {
      outbox: outboxPayload.itemId === envelope.itemId,
      event: eventPayload.itemId === event?.itemId,
      eventOutbox: event?.itemId === envelope.itemId,
    },
    answeredWaitStatus: outboxPayload.status === "answered" && expected.turnStatus === "waiting_for_user",
  }
}

describe("question wakeup timeout diagnostic", () => {
  it("reports only bounded lineage matches and exposes individual payload mismatches", () => {
    const expected = {
      sessionId: "private-session", turnId: "private-turn", itemId: "private-item", waitId: "private-wait",
      toolCallId: "private-tool-call", turnStatus: "waiting_for_user", turnRevision: 8,
      waitItem: { id: "private-item", sessionId: "private-session", turnId: "private-turn", type: "question", status: "completed", answerAvailable: "true", waitKind: "question", waitId: "private-wait", toolCallId: "private-tool-call" },
    }
    const privateAnswer = "private-answer-content"
    const payload = {
      waitKind: "question", waitId: "private-wait", itemId: "private-item", turnId: "private-turn",
      toolCallId: "private-tool-call", status: "answered", nextTurnRevision: 8, answer: privateAnswer,
    }
    const outbox = [{ topic: "agent.turn.wakeup", aggregateId: "private-session", payload: {
      eventId: "private-event", sessionId: "private-session", turnId: "private-turn", itemId: "private-item",
      type: "turn.wakeup", idempotencyKey: "private-event-key", payload,
    } }]
    const event = {
      sessionId: "private-session", turnId: "private-turn", itemId: "private-item", type: "turn.wakeup", payload,
    }

    const matching = questionWakeupLineage(expected, outbox, event)
    expect(matching.outboxFound).toBe(true)
    expect(matching.eventFound).toBe(true)
    expect(Object.values(matching.eventPayloadMatchesOutbox).every(Boolean)).toBe(true)
    expect(Object.values(matching.eventPayloadMatchesExpected).every(Boolean)).toBe(true)
    expect(Object.values(matching.outboxPayloadMatchesExpected).every(Boolean)).toBe(true)
    expect(Object.values(matching.waitItemMatchesExpected).every(Boolean)).toBe(true)
    expect(Object.values(matching.eventPayloadMatchesWaitItem).every(Boolean)).toBe(true)
    expect(Object.values(matching.outboxPayloadMatchesWaitItem).every(Boolean)).toBe(true)
    expect(Object.values(matching.nestedItemIdMatchesEnvelope).every(Boolean)).toBe(true)
    expect(matching.answeredWaitStatus).toBe(true)
    expect(JSON.stringify({ questionWakeup: matching }).length).toBeLessThan(1_400)

    const mismatched = questionWakeupLineage(expected, [{
      ...outbox[0]!, payload: { ...outbox[0]!.payload, payload: { ...payload, toolCallId: "different" } },
    }], event)
    expect(mismatched.eventPayloadMatchesOutbox.toolCallId).toBe(false)
    expect(mismatched.outboxPayloadMatchesExpected.toolCallId).toBe(false)
    expect(mismatched.outboxPayloadMatchesWaitItem.toolCallId).toBe(false)
    const nestedMismatch = questionWakeupLineage(expected, [{ ...outbox[0]!, payload: {
      ...outbox[0]!.payload, payload: { ...payload, itemId: "foreign-item" },
    } }], event)
    expect(nestedMismatch.nestedItemIdMatchesEnvelope.outbox).toBe(false)
    expect(nestedMismatch.outboxPayloadMatchesExpected.itemId).toBe(false)
    expect(nestedMismatch.outboxPayloadMatchesWaitItem.itemId).toBe(false)
    const eventNestedMismatch = questionWakeupLineage(expected, outbox, { ...event, payload: { ...payload, itemId: "foreign-item" } })
    expect(eventNestedMismatch.nestedItemIdMatchesEnvelope.event).toBe(false)
    const wrongScope = questionWakeupLineage(expected, outbox, { ...event, sessionId: "foreign-session" })
    expect(wrongScope.eventScope.session).toBe(false)
    expect(JSON.stringify([matching, mismatched, wrongScope])).not.toContain("private-")
    expect(JSON.stringify([matching, mismatched, wrongScope])).not.toContain(privateAnswer)
  })
})

// These diagnostic tokens come from TurnEngineError, turnErrorCode/DLQ, and
// the persisted status/finish-reason enums; unknown values are never echoed.
const SAFE_DIAGNOSTIC_CODES = new Set([
  "started", "streaming", "completed", "failed", "interrupted", "cancelled",
  "waiting_for_tool", "waiting_for_approval", "waiting_for_user", "waiting_for_dependency",
  "stop", "tool_calls",
  "business_precondition_failed", "budget_exhausted", "cognitive_agenda_resume_fence_invalid",
  "complete_provider_error", "durable_wait_receipt_invalid", "error", "evidence_conflict",
  "evidence_missing", "execution_failed", "execution_lost", "final_unverified", "invalid_output",
  "invalid_payload", "lease_lost", "lease_not_available", "max_retries_exhausted", "model_incomplete",
  "no_progress", "persistence_conflict", "provider_error", "provider_unavailable", "schema_error",
  "schema_invalid_payload", "step_limit", "tool_execution_failed", "tool_recovery_aborted",
  "tool_result_replay_uncertain", "turn_execution_error", "turn_execution_failed",
  "event_lineage_mismatch", "item_lineage_mismatch", "outbox_scope_mismatch", "processing_error", "tool_lineage_mismatch",
  "turn_revision_conflict", "wait_scope_mismatch",
  "question_recovery_answer_event_ambiguous", "question_recovery_answer_lineage_invalid",
  "question_recovery_event_scope_invalid", "question_recovery_history_collision",
  "question_recovery_history_duplicate", "question_recovery_history_order_invalid",
  "question_recovery_history_pair_incomplete", "question_recovery_item_id_invalid",
  "question_recovery_item_malformed", "question_recovery_item_scope_invalid",
  "question_recovery_sequence_invalid", "question_recovery_start_event_ambiguous",
  "question_recovery_start_lineage_invalid", "question_recovery_step_invalid",
  "question_recovery_step_missing", "question_recovery_tool_lineage_invalid",
  "wait_resume_session_sequence_unavailable", "wait_session_closed", "wait_turn_wake_fenced",
])

// Mirror the fixed event vocabulary in packages/agent-protocol/src/event.ts,
// plus the two turn-loop events emitted locally.
const SAFE_DIAGNOSTIC_EVENT_TYPES = new Set([
  "turn.started", "turn.wakeup", "turn.resumed", "turn.completed", "turn.failed", "turn.interrupted",
  "turn.no_progress", "turn.budget_exhausted", "step.started", "step.completed",
  "item.started", "item.delta", "item.completed", "item.failed", "input.accepted", "input.consumed",
  "tool_call.started", "tool_call.completed", "tool_call.failed", "policy.decision",
  "approval.requested", "approval.resolved", "approval.consumed", "approval.expired",
  "question.answered", "question.cancelled", "external_action.reserved",
])
const SAFE_DIAGNOSTIC_ITEM_TYPES = new Set(["question", "approval_request", "tool_call", "tool_result"])

function safeDiagnosticCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null
  return SAFE_DIAGNOSTIC_CODES.has(value) ? value : "present"
}

function safeDiagnosticEventType(value: unknown): string {
  return typeof value === "string" && SAFE_DIAGNOSTIC_EVENT_TYPES.has(value) ? value : "other"
}

function safeDiagnosticItemType(value: unknown): string {
  return typeof value === "string" && SAFE_DIAGNOSTIC_ITEM_TYPES.has(value) ? value : "other"
}

async function checkpointResumeDiagnostics(input: CheckpointResumeDiagnostics): Promise<string> {
  const waitItemId = `agent-wait:${input.checkpointKind}:${input.waitId}`
  const questionWakeupOutboxQuery = input.checkpointKind === "question" && input.wakeupIdempotencyKey
    ? input.pool.query<QuestionWakeupOutboxRow>(`SELECT "topic", "aggregateId", "payload"
      FROM "agent_outbox" WHERE "payload"->>'idempotencyKey' = $1
      ORDER BY "createdAt" DESC LIMIT 2`, [input.wakeupIdempotencyKey])
    : Promise.resolve({ rows: [] as QuestionWakeupOutboxRow[] })
  const [turn, root, steps, toolItems, waitItem, events, wakeupOutbox, dispatch, questionWakeupOutboxes] = await Promise.all([
    input.pool.query<{ status: string; revision: number; hasLease: boolean; leaseVersion: number; leaseActive: boolean; rootTaskId: string | null }>(`SELECT "status", "revision", "leaseOwnerId" IS NOT NULL AS "hasLease",
        "leaseVersion", "leaseExpiresAt" > NOW() AS "leaseActive", "rootTaskId"
      FROM "agent_turns" WHERE "id" = $1`, [input.turnId]),
    input.pool.query(`SELECT task."status", task."leaseOwner" IS NOT NULL AS "hasLease",
        task."leaseExpiresAt" > NOW() AS "leaseActive"
      FROM "agent_turns" AS turn LEFT JOIN "sub_agent_tasks" AS task ON task."id" = turn."rootTaskId"
      WHERE turn."id" = $1`, [input.turnId]),
    input.pool.query(`SELECT "ordinal", "status", "errorCode", "finishReason"
      FROM "agent_steps" WHERE "turnId" = $1 ORDER BY "ordinal" DESC LIMIT 6`, [input.turnId]),
    input.pool.query(`SELECT "type", "status", "stepId",
        "content"->>'status' AS "contentStatus", "content"->>'errorCode' AS "errorCode"
      FROM "agent_items" WHERE "turnId" = $1 AND "content"->>'toolCallId' = $2
        AND "type" IN ('tool_call', 'tool_result') ORDER BY "id"`, [input.turnId, input.toolCallId]),
    input.pool.query<QuestionWaitDiagnosticRow>(`SELECT "id", "sessionId", "turnId", "type", "status", "content"->>'answerAvailable' AS "answerAvailable",
        "content"->>'waitKind' AS "waitKind", "content"->>'questionId' AS "waitId", "content"->>'toolCallId' AS "toolCallId"
      FROM "agent_items" WHERE "id" = $1`, [waitItemId]),
    input.pool.query(`SELECT "sequence", "type", "payload"->>'reasonCode' AS "reasonCode",
        "payload"->>'reason_code' AS "reasonCodeSnake", "payload"->>'errorCode' AS "errorCode",
        "payload"->>'error_code' AS "errorCodeSnake"
      FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
      ORDER BY "sequence" DESC LIMIT 6`, [input.sessionId, input.turnId]),
    input.pool.query(`SELECT "attemptCount", "publishedAt" IS NOT NULL AS "published", "lastError"
      FROM "agent_outbox" WHERE "topic" = 'agent.turn.wakeup' AND "aggregateId" = $1
        AND "payload"->>'turnId' = $2 ORDER BY "createdAt" DESC LIMIT 4`, [input.sessionId, input.turnId]),
    input.pool.query(`SELECT "attemptCount", "publishedAt" IS NOT NULL AS "published", "lastError" IS NOT NULL AS "hasError"
      FROM "agent_outbox" WHERE "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $1`, [`turn-dispatch:${input.turnId}`]),
    questionWakeupOutboxQuery,
  ])
  const candidateWakeupEnvelope = jsonRecord(questionWakeupOutboxes.rows[0]?.payload)
  const candidateWakeupEventId = typeof candidateWakeupEnvelope.eventId === "string" ? candidateWakeupEnvelope.eventId : null
  const questionWakeupEvent = candidateWakeupEventId
    ? await input.pool.query<QuestionWakeupEventRow>(`SELECT "sessionId", "turnId", "itemId", "type", "payload"
        FROM "agent_events" WHERE "id" = $1`, [candidateWakeupEventId])
    : { rows: [] as QuestionWakeupEventRow[] }
  const questionWakeup = input.checkpointKind === "question" ? questionWakeupLineage({
    sessionId: input.sessionId,
    turnId: input.turnId,
    itemId: waitItemId,
    waitId: input.waitId,
    toolCallId: input.toolCallId,
    turnStatus: turn.rows[0]?.status ?? null,
    turnRevision: Number.isSafeInteger(turn.rows[0]?.revision) ? turn.rows[0]!.revision : null,
    waitItem: waitItem.rows[0] ?? null,
  }, questionWakeupOutboxes.rows, questionWakeupEvent.rows[0] ?? null) : null
  const attemptCount = Number(dispatch.rows[0]?.attemptCount ?? 0)
  const recentGenerations = [Math.max(0, attemptCount - 1), attemptCount, attemptCount + 1]
  const generations = [...new Set([0, 1, 2, ...recentGenerations])]
  const [jobGenerations, queueCounts, queuePaused] = await Promise.all([
    Promise.all(generations.map(async generation => {
      const jobId = input.turnJobKey(input.turnId, generation)
      try {
        const job = await input.queue.getJob(jobId)
        return { generation, state: job ? await job.getState() : "missing" }
      } catch {
        return { generation, state: "error" }
      }
    })),
    input.queue.getJobCounts("wait", "active", "delayed", "completed", "failed", "paused")
      .then(counts => ({ status: "ok" as const, counts }))
      .catch(() => ({ status: "error" as const })),
    input.queue.isPaused()
      .then(paused => ({ status: "ok" as const, paused }))
      .catch(() => ({ status: "error" as const })),
  ])
  const safeCode = (camel: unknown, snake?: unknown) => safeDiagnosticCode(camel) ?? safeDiagnosticCode(snake)
  const snapshot = {
    turn: turn.rows[0] ? {
      status: safeDiagnosticCode(turn.rows[0].status),
      revision: turn.rows[0].revision,
      hasLease: turn.rows[0].hasLease,
      leaseVersion: turn.rows[0].leaseVersion,
      leaseActive: turn.rows[0].leaseActive,
      hasRootTask: typeof turn.rows[0].rootTaskId === "string" && turn.rows[0].rootTaskId.length > 0,
    } : null,
    root: root.rows[0] ? {
      status: safeDiagnosticCode(root.rows[0].status),
      hasLease: root.rows[0].hasLease,
      leaseActive: root.rows[0].leaseActive,
    } : null,
    steps: steps.rows.map(row => ({ ...row, status: safeDiagnosticCode(row.status), errorCode: safeDiagnosticCode(row.errorCode), finishReason: safeDiagnosticCode(row.finishReason) })),
    toolItems: toolItems.rows.map(row => ({
      type: safeDiagnosticItemType(row.type),
      status: safeDiagnosticCode(row.status),
      hasStep: typeof row.stepId === "string" && row.stepId.length > 0,
      contentStatus: safeDiagnosticCode(row.contentStatus),
      errorCode: safeDiagnosticCode(row.errorCode),
    })),
    waitItem: waitItem.rows[0] ? {
      type: safeDiagnosticItemType(waitItem.rows[0].type),
      status: safeDiagnosticCode(waitItem.rows[0].status),
      answerAvailable: waitItem.rows[0].answerAvailable === "true",
    } : null,
    events: events.rows.map(row => ({
      sequence: row.sequence,
      type: safeDiagnosticEventType(row.type),
      reasonCode: safeCode(row.reasonCode, row.reasonCodeSnake),
      errorCode: safeCode(row.errorCode, row.errorCodeSnake),
    })),
    wakeupOutbox: wakeupOutbox.rows.map(row => ({
      attemptCount: row.attemptCount,
      published: row.published,
      lastError: safeDiagnosticCode(row.lastError),
    })),
    ...(questionWakeup ? { questionWakeup } : {}),
    dispatch: dispatch.rows[0] ?? null,
    jobs: jobGenerations,
    queue: queueCounts,
    queuePaused,
  }
  const serialized = JSON.stringify(snapshot)
  if (serialized.length <= 1_400) return serialized

  const compact = JSON.stringify({
    diagnosticTruncated: true,
    turn: snapshot.turn ? {
      status: snapshot.turn.status,
      revision: snapshot.turn.revision,
      hasLease: snapshot.turn.hasLease,
      leaseActive: snapshot.turn.leaseActive,
    } : null,
    root: snapshot.root ? {
      status: snapshot.root.status,
      hasLease: snapshot.root.hasLease,
      leaseActive: snapshot.root.leaseActive,
    } : null,
    steps: snapshot.steps.slice(0, 3),
    events: snapshot.events.slice(0, 4),
    wakeupOutbox: snapshot.wakeupOutbox.slice(0, 2),
    ...(questionWakeup ? { questionWakeup } : {}),
    dispatch: snapshot.dispatch,
    jobs: snapshot.jobs.slice(0, 3),
    queue: snapshot.queue,
  })
  if (compact.length <= 1_400) return compact

  const tinyFallback = JSON.stringify({ diagnosticTruncated: true, ...(questionWakeup ? { questionWakeup } : {}) })
  return tinyFallback.length <= 1_400 ? tinyFallback : "{}"
}

describe("checkpoint resume marker ordering", () => {
  it("waits for the final question proof when its successful count arrives in an earlier output chunk", async () => {
    const child = { output: ["CHECKPOINT_QUESTION_CONTEXT_COUNT 1 OPTION_COUNT 1 ANSWER_COUNT 1"],
      errors: [], exitCode: null, signalCode: null } as unknown as WorkerChild
    const resume = waitForCheckpointResume(child, "question", 1_000)
    setTimeout(() => child.output.push("CHECKPOINT_RESUME_CONTEXT_OK question answer:fixture"), 30)
    await expect(resume).resolves.toBe("CHECKPOINT_RESUME_CONTEXT_OK question answer:fixture")
  })

  it("still rejects when the Worker exits before the final question proof", async () => {
    const child = { output: ["CHECKPOINT_QUESTION_CONTEXT_COUNT 1 OPTION_COUNT 1 ANSWER_COUNT 1"],
      errors: [], exitCode: 1, signalCode: null } as unknown as WorkerChild
    await expect(waitForCheckpointResume(child, "question", 1_000)).rejects.toThrow("Worker 2 exited before recovering question")
  })
})

async function waitForCheckpointResume(
  child: WorkerChild,
  kind: CheckpointKind,
  timeoutMs = 20_000,
  diagnostics?: CheckpointResumeDiagnostics,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const resumed = child.output.find(value => value.startsWith(`CHECKPOINT_RESUME_CONTEXT_OK ${kind} `))
    if (resumed) return resumed
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Worker 2 exited before recovering ${kind}: ${child.errors.join("\n")}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  let runtime = "unavailable"
  if (diagnostics) {
    try { runtime = await checkpointResumeDiagnostics(diagnostics) } catch { runtime = "diagnostics-error" }
  }
  const requestStarted = child.output.some(value => value.startsWith(`CHECKPOINT_MODEL_REQUEST_STARTED ${kind} `))
  const markers = {
    workerReady: child.output.some(value => value.startsWith("CHECKPOINT_WORKER_READY worker2")),
    modelRequestStarted: requestStarted,
    resumeContextOk: child.output.some(value => value.startsWith(`CHECKPOINT_RESUME_CONTEXT_OK ${kind} `)),
    questionContextCountSeen: child.output.some(value => value.startsWith("CHECKPOINT_QUESTION_CONTEXT_COUNT ")),
  }
  throw new Error(`Timed out waiting for Worker 2 to recover ${kind}; runtime=${runtime}; markers=${JSON.stringify(markers)}`)
}

async function waitForSuccessorProvider(pool: Pool, queue: Queue, child: WorkerChild, turnId: string, successorIndex: number, jobId: string): Promise<string> {
  try {
    return await waitForLine(child, `SUCCESSOR_PROVIDER_ACTIVE ${successorIndex}`)
  } catch (error: unknown) {
    const [turn, root, steps, inputs, dispatch, job, queueCounts, queuePaused] = await Promise.all([
      pool.query(`SELECT "status", "leaseOwnerId", "leaseVersion", "rootTaskId", "error" FROM "agent_turns" WHERE "id" = $1`, [turnId]),
      pool.query(`SELECT task."status", task."leaseOwner", task."failureReason" FROM "agent_turns" AS turn
        JOIN "sub_agent_tasks" AS task ON task."id" = turn."rootTaskId" WHERE turn."id" = $1`, [turnId]),
      pool.query(`SELECT "ordinal", "status", "errorCode", "finishReason" FROM "agent_steps" WHERE "turnId" = $1 ORDER BY "ordinal"`, [turnId]),
      pool.query(`SELECT "id", "targetTurnId", "status", "consumedByStepId" FROM "agent_inputs" WHERE "targetTurnId" = $1 ORDER BY "acceptedSequence", "id"`, [turnId]),
      pool.query(`SELECT "id", "attemptCount", "publishedAt", "lastError", "payload" FROM "agent_outbox"
        WHERE "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $1`, [`turn-dispatch:${turnId}`]),
      queue.getJob(jobId).then(async found => found ? { state: await found.getState(), data: found.data } : { state: "missing" }),
      queue.getJobCounts("wait", "active", "delayed", "completed", "failed", "paused"),
      queue.isPaused(),
    ])
    const events = await pool.query(`SELECT "type", "payload" FROM "agent_events" WHERE "turnId" = $1 AND "type" IN ('turn.failed', 'step.completed') ORDER BY "sequence" DESC LIMIT 5`, [turnId])
    throw new Error(`${error instanceof Error ? error.message : String(error)}; successorRuntime=${JSON.stringify({
      worker: { pid: child.pid, exited: workerHasExited(child), stdout: child.output, stderr: child.errors },
      turn: turn.rows[0] ?? null, root: root.rows[0] ?? null, steps: steps.rows, inputs: inputs.rows,
      dispatch: dispatch.rows[0] ?? null, job, queueCounts, queuePaused, events: events.rows,
    })}`)
  }
}

function exitWaitDiagnostics(child: WorkerChild, context: ExitWaitContext): string {
  return `stage=${context.stage} pid=${context.pid ?? child.pid ?? "unknown"} killed=${child.killed} requestedSignal=${context.requestedSignal ?? "none"} signalAccepted=${context.signalAccepted ?? "not-recorded"} exitCode=${child.exitCode} signalCode=${child.signalCode} stdout=${child.output.join(" | ")} stderr=${child.errors.join(" | ")}`
}

function waitForExit(child: WorkerChild, context: ExitWaitContext): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    let settled = false
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      child.off("exit", onExit)
      child.off("error", onError)
    }
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve()
    }
    const onExit = () => finish()
    const onError = (error: Error) => finish(new Error(`${context.stage}: Worker child process error: ${error.message}; ${exitWaitDiagnostics(child, context)}`))
    child.once("exit", onExit)
    child.once("error", onError)
    if (child.exitCode !== null || child.signalCode !== null) {
      finish()
      return
    }
    timer = setTimeout(() => finish(new Error(`Worker process did not exit; ${exitWaitDiagnostics(child, context)}`)), context.timeoutMs ?? 10_000)
  })
}

function workerHasExited(child: WorkerChild): boolean { return child.exitCode !== null || child.signalCode !== null }
function cleanupError(error: unknown): string { return error instanceof Error ? error.stack ?? error.message : String(error) }

async function removeTurnFixtureJobAfterWorkersExit(queue: Queue, redis: Redis, jobId: string): Promise<void> {
  // A SIGKILL leaves BullMQ's lock key until its TTL expires. These job IDs
  // belong only to this disposable Redis fixture, and callers stop all child
  // Workers before removing the lock and the corresponding job.
  await redis.del(`${queue.toKey(jobId)}:lock`)
  await queue.getJob(jobId)?.then(job => job?.remove())
}

async function stopWorkerForCleanup(child: WorkerChild): Promise<CleanupFailureDiagnostic | null> {
  const gracefulContext: ExitWaitContext = { stage: "worker-cleanup-after-shutdown", pid: child.pid, timeoutMs: 3_000 }
  const gracefulExit = waitForExit(child, gracefulContext)
  let shutdownWriteFailed = false
  try { child.stdin?.write("shutdown\n") } catch { shutdownWriteFailed = true }
  try {
    await gracefulExit
    return null
  } catch {
    if (workerHasExited(child)) return null
    const forcedContext: ExitWaitContext = { stage: "worker-cleanup-after-SIGKILL", pid: child.pid, requestedSignal: "SIGKILL", timeoutMs: 3_000 }
    const forcedExit = waitForExit(child, forcedContext)
    let killFailed = false
    try { forcedContext.signalAccepted = child.kill("SIGKILL") } catch {
      forcedContext.signalAccepted = false
      killFailed = true
    }
    try {
      await forcedExit
      return workerHasExited(child) ? null : workerCleanupFailure("forced_exit_state_missing", shutdownWriteFailed, killFailed)
    } catch {
      return workerCleanupFailure("sigkill_exit_wait_failed", shutdownWriteFailed, killFailed)
    }
  }
}

function workerCleanupFailure(
  finalPredicate: WorkerCleanupFailurePredicate,
  shutdownWriteFailed: boolean,
  killFailed: boolean,
): WorkerCleanupFailureDiagnostic {
  const predicates: WorkerCleanupFailurePredicate[] = []
  if (shutdownWriteFailed) predicates.push("shutdown_command_write_failed")
  predicates.push("graceful_shutdown_wait_failed")
  if (killFailed) predicates.push("sigkill_request_failed")
  predicates.push(finalPredicate)
  return `worker_cleanup_failed:${predicates.join(",")}` as WorkerCleanupFailureDiagnostic
}

async function attemptCleanup(failures: CleanupFailureDiagnostic[], predicate: CleanupFailurePredicate, action: () => Promise<unknown>): Promise<void> {
  try { await action() } catch { failures.push(predicate) }
}

async function waitForTurnStatus(pool: Pool, turnId: string, status: string, timeoutMs = 20_000, child?: WorkerChild): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await pool.query<{ status: string }>(`SELECT "status" FROM "agent_turns" WHERE "id" = $1`, [turnId])
    if (result.rows[0]?.status === status) return
    if (["failed", "interrupted", "cancelled"].includes(String(result.rows[0]?.status))) {
      const [state, failure] = await Promise.all([
        pool.query<Record<string, unknown>>(`SELECT turn."status", turn."error", root."status" AS "rootStatus", root."failureReason", root."result",
            (SELECT step."errorCode" FROM "agent_steps" AS step WHERE step."turnId" = turn."id" ORDER BY step."ordinal" DESC LIMIT 1) AS "latestStepErrorCode"
          FROM "agent_turns" AS turn LEFT JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" WHERE turn."id" = $1`, [turnId]),
        pool.query<Record<string, unknown>>(`SELECT event."payload" FROM "agent_events" AS event
          WHERE event."turnId" = $1 AND event."type" = 'turn.failed' ORDER BY event."sequence" DESC LIMIT 1`, [turnId]),
      ])
      throw new Error(`Turn entered unexpected terminal state ${result.rows[0]?.status}; state=${JSON.stringify(state.rows[0] ?? null)}; failureEvent=${JSON.stringify(failure.rows[0]?.payload ?? null)}; workerStderr=${child?.errors.join(" | ") ?? "unavailable"}`)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Turn ${turnId} did not reach ${status}`)
}

async function waitForLockWait(pool: Pool, queryFragment: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let waiting: Array<{ pid: number; query: string }> = []
  while (Date.now() < deadline) {
    const result = await pool.query<{ pid: number; query: string }>(
      `SELECT pid, query FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
      [queryFragment],
    )
    waiting = result.rows
    if (waiting.length > 0) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for a lock waiter matching ${queryFragment}; waiting=${JSON.stringify(waiting)}`)
}

type WakeupDispatchRow = {
  id: string
  attemptCount: number
  publishedAt: Date | null
  lastError: string | null
  payload: unknown
}

async function waitForCheckpointToolResult(pool: Pool, turnId: string, toolCallId: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const result = await pool.query<{
      calls: string; completedCalls: string; results: string; completedResults: string
      resultStepId: string | null; callStepId: string | null; turnStatus: string; leaseOwnerId: string | null
      leaseActive: boolean; rootTaskId: string | null; stepCount: string; readStepStatus: string | null; laterStepCount: string
    }>(
      `SELECT turn."status" AS "turnStatus", turn."leaseOwnerId", turn."rootTaskId",
         turn."leaseExpiresAt" > CURRENT_TIMESTAMP AS "leaseActive",
         (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_call' AND "content"->>'toolCallId' = $2) AS "calls",
         (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_call' AND "status" = 'completed' AND "content"->>'toolCallId' = $2 AND "content"->>'status' = 'completed') AS "completedCalls",
         (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_result' AND "content"->>'toolCallId' = $2) AS "results",
         (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_result' AND "status" = 'completed' AND "content"->>'toolCallId' = $2) AS "completedResults",
         (SELECT "stepId" FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_result' AND "content"->>'toolCallId' = $2 LIMIT 1) AS "resultStepId",
         (SELECT "stepId" FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_call' AND "content"->>'toolCallId' = $2 LIMIT 1) AS "callStepId",
         (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id") AS "stepCount",
         (SELECT "status" FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" = 0 LIMIT 1) AS "readStepStatus",
         (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" > 0) AS "laterStepCount"
       FROM "agent_turns" AS turn WHERE turn."id" = $1`,
      [turnId, toolCallId],
    )
    const row = result.rows[0]
    if (row?.calls === "1" && row.completedCalls === "1" && row.results === "1" && row.completedResults === "1"
      && row.turnStatus === "in_progress" && row.leaseOwnerId && row.leaseActive && row.rootTaskId
      && row.stepCount === "1" && row.readStepStatus === "streaming" && row.laterStepCount === "0"
      && row.resultStepId === row.callStepId) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for a durable completed checkpoint tool result with its active lease and no downstream step for ${toolCallId}`)
}

async function waitForCheckpointWait(pool: Pool, kind: Exclude<CheckpointKind, "tool-result">, ids: FixtureIds): Promise<void> {
  const itemId = `agent-wait:${kind}:${ids.checkpointWaitId}`
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const result = await pool.query<{
      turnStatus: string; leaseOwnerId: string | null; rootTaskId: string | null; leaseActive: boolean
      itemCount: string; itemStatus: string | null; itemContent: Record<string, unknown> | null
      startEventCount: string; startOutboxCount: string; receiptStatus: string | null; receiptCount: string
      stepCount: string; readStepStatus: string | null; waitStepStatus: string | null; postWaitStepCount: string
    }>(
      `SELECT turn."status" AS "turnStatus", turn."leaseOwnerId", turn."rootTaskId", turn."leaseExpiresAt" > CURRENT_TIMESTAMP AS "leaseActive",
         (SELECT COUNT(*)::text FROM "agent_items" AS item WHERE item."id" = $2 AND item."sessionId" = turn."sessionId" AND item."turnId" = turn."id" AND item."type" = $3) AS "itemCount",
         (SELECT item."status" FROM "agent_items" AS item WHERE item."id" = $2 AND item."sessionId" = turn."sessionId" AND item."turnId" = turn."id" AND item."type" = $3 LIMIT 1) AS "itemStatus",
         (SELECT item."content" FROM "agent_items" AS item WHERE item."id" = $2 AND item."sessionId" = turn."sessionId" AND item."turnId" = turn."id" AND item."type" = $3 LIMIT 1) AS "itemContent",
         (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId" AND event."itemId" = $2 AND event."type" = 'item.started' AND event."actor" = 'orchestrator') AS "startEventCount",
         (SELECT COUNT(*)::text FROM "agent_events" AS event JOIN "agent_outbox" AS outbox ON outbox."idempotencyKey" = 'agent-event:' || event."id"
           WHERE event."turnId" = turn."id" AND event."sessionId" = turn."sessionId" AND event."itemId" = $2 AND event."type" = 'item.started'
             AND outbox."topic" = 'agent.session.event' AND outbox."lastError" IS NULL) AS "startOutboxCount",
         (SELECT COUNT(*)::text FROM "agent_approvals" WHERE "id" = $4 AND "userId" = turn."userId" AND "sessionId" = turn."sessionId" AND "turnId" = turn."id") AS "receiptCount",
         (SELECT "status" FROM "agent_approvals" WHERE "id" = $4 AND "userId" = turn."userId" AND "sessionId" = turn."sessionId" AND "turnId" = turn."id" LIMIT 1) AS "receiptStatus",
         (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id") AS "stepCount",
         (SELECT "status" FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" = 0 LIMIT 1) AS "readStepStatus",
         (SELECT "status" FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" = 1 LIMIT 1) AS "waitStepStatus",
         (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" > 1) AS "postWaitStepCount"
       FROM "agent_turns" AS turn WHERE turn."id" = $1 AND turn."sessionId" = $5 AND turn."userId" = $6`,
      [ids.turnId, itemId, kind === "approval" ? "approval_request" : "question", ids.checkpointWaitId, ids.sessionId, ids.userId],
    )
    const row = result.rows[0]
    const expectedTurnStatus = kind === "approval" ? "waiting_for_approval" : "waiting_for_user"
    const content = row?.itemContent
    const contentMatches = kind === "approval"
      ? content?.waitKind === "approval" && content.approvalId === ids.checkpointWaitId && content.toolCallId === ids.readCallId
      : content?.waitKind === "question" && content.questionId === ids.checkpointWaitId && content.toolCallId === ids.readCallId
        && typeof content.question === "string" && Array.isArray(content.options) && content.answer === null && content.answerAvailable === false
    if (row?.turnStatus === expectedTurnStatus && row.leaseOwnerId && row.rootTaskId && row.leaseActive
      && row.itemCount === "1" && row.itemStatus === "started" && contentMatches
      && row.startEventCount === "1" && row.startOutboxCount === "1"
      && (kind === "question" || (row.receiptCount === "1" && row.receiptStatus === "pending"))
      && row.stepCount === "2" && row.readStepStatus === "completed" && row.waitStepStatus === "streaming" && row.postWaitStepCount === "0") return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for durable ${kind} wait rows and the actual waiting model-step boundary for ${ids.checkpointWaitId}`)
}

type WakeupDispatchSnapshot = {
  dispatchBeforeRestart: { rows: WakeupDispatchRow[] }
  wakeupJob: Awaited<ReturnType<Queue["getJob"]>>
}

async function waitForWakeupDispatch(
  pool: Pool,
  queue: Queue,
  ids: FixtureIds,
  turnJobKey: (turnId: string, generation?: number) => string,
  timeoutMs = 5_000,
): Promise<WakeupDispatchSnapshot> {
  const deadline = Date.now() + timeoutMs
  let expectedJobId = turnJobKey(ids.turnId, 0)
  while (Date.now() < deadline) {
    const dispatchBeforeRestart = await pool.query<WakeupDispatchRow>(
      `SELECT "id", "attemptCount", "publishedAt", "lastError", "payload"
       FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $2`,
      [ids.sessionId, `turn-dispatch:${ids.turnId}`],
    )
    const attemptCount = Number(dispatchBeforeRestart.rows[0]?.attemptCount ?? 0)
    const generation = Math.max(0, attemptCount - 1)
    expectedJobId = turnJobKey(ids.turnId, generation)
    const wakeupJob = await queue.getJob(expectedJobId)
    if (dispatchBeforeRestart.rows[0]?.publishedAt && wakeupJob) {
      return { dispatchBeforeRestart, wakeupJob }
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  const dispatchBeforeRestart = await pool.query<WakeupDispatchRow>(
    `SELECT "id", "attemptCount", "publishedAt", "lastError", "payload"
     FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $2`,
    [ids.sessionId, `turn-dispatch:${ids.turnId}`],
  )
  const attemptCount = Number(dispatchBeforeRestart.rows[0]?.attemptCount ?? 0)
  const recentGenerations = Array.from({ length: 6 }, (_, index) => Math.max(0, attemptCount - 4) + index)
  const generations = [...new Set([0, 1, 2, Math.max(0, attemptCount - 1), ...recentGenerations])]
  const [jobStates, queuePaused] = await Promise.all([
    Promise.all(generations.map(async generation => {
      const candidateId = turnJobKey(ids.turnId, generation)
      try {
        return { generation, jobId: candidateId, state: await queue.getJobState(candidateId) }
      } catch (error: unknown) {
        return { generation, jobId: candidateId, state: `error:${cleanupError(error)}` }
      }
    })),
    queue.isPaused().catch((error: unknown) => `error:${cleanupError(error)}`),
  ])
  throw new Error(`Timed out waiting for published parent wakeup dispatch and current BullMQ generation: ${JSON.stringify({
    outbox: dispatchBeforeRestart.rows[0] ?? null,
    expectedJobId,
    queuePaused,
    jobStates,
  })}`)
}

describeWithServices("production bootstrap recovery across a Worker process restart", () => {
  let pool: Pool | undefined
  let redis: Redis | undefined
  let turnQueue: Queue | undefined
  let turnQueuePaused = false
  let childQueue: Queue | undefined
  let turnJobKey: ((turnId: string, generation?: number) => string) | undefined
  let childJobKey: ((taskId: string) => string) | undefined
  let workerOne: WorkerChild | undefined
  let workerTwo: WorkerChild | undefined
  let commandAcceptance: WorkerChild | undefined
  let ids: FixtureIds
  let childTaskId: string | undefined
  let wakeupGeneration: number | undefined
  const turnFixtureIds = new Set<string>()
  const fixtureSessionIds = new Set<string>()
  const auxiliaryUserIds = new Set<string>()
  const fixtureJobIds = new Set<string>()

  beforeAll(async () => {
    process.env.REDIS_URL = redisUrl!
    process.env.DATABASE_URL = databaseUrl!
    const turnModule = await runRestartSetupPhase("recovery_scanner_import", () => import("../runtime/turns/recovery-scanner.js"))
    const turnQueueModule = await runRestartSetupPhase("turn_queue_import", () => import("../runtime/turns/turn-queue.js"))
    const childModule = await runRestartSetupPhase("subagent_queue_import", () => import("./subagent-queue.js"))
    turnJobKey = turnModule.turnJobId
    childJobKey = childModule.subagentJobId
    pool = new Pool({ connectionString: databaseUrl!, max: 5 })
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: null, connectTimeout: 2_000, retryStrategy: attempt => attempt > 3 ? null : 100 })
    await runRestartSetupPhase("redis_ping", () => redis!.ping())
    turnQueue = new Queue(turnQueueModule.TURN_QUEUE_NAME, { connection: redis, skipVersionCheck: true })
    childQueue = new Queue(childModule.SUBAGENT_QUEUE_NAME, { connection: redis, skipVersionCheck: true })
    await Promise.all([
      runRestartSetupPhase("turn_queue_ready", () => turnQueue!.waitUntilReady()),
      runRestartSetupPhase("child_queue_ready", () => childQueue!.waitUntilReady()),
    ])

    const suffix = randomUUID()
    ids = {
      suffix,
      userId: `process-restart-user-${suffix}`,
      sessionId: `process-restart-session-${suffix}`,
      turnId: `process-restart-turn-pending-${suffix}`,
    }
    turnFixtureIds.add(ids.turnId)
    fixtureSessionIds.add(ids.sessionId)
    await runRestartSetupPhase("user_seed", () => pool!.query(
      `INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
      [ids.userId, `${ids.userId}@example.invalid`],
    ))
    await runRestartSetupPhase("session_seed", () => pool!.query(
      `INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
       VALUES ($1, $2, 'Resume a parent Turn after its child completes', 'running', 'test', CURRENT_TIMESTAMP)`,
      [ids.sessionId, ids.userId],
    ))
  }, 20_000)

  afterAll(async () => {
    const cleanupFailures: CleanupFailureDiagnostic[] = []
    for (const child of [commandAcceptance, workerOne, workerTwo]) {
      if (!child || workerHasExited(child)) continue
      try {
        const failure = await stopWorkerForCleanup(child)
        if (failure) cleanupFailures.push(failure)
      } catch {
        cleanupFailures.push("worker_cleanup_failed")
      }
    }
    const workersStopped = [commandAcceptance, workerOne, workerTwo].every(child => !child || workerHasExited(child))
    if (turnQueuePaused && turnQueue) {
      if (workersStopped) {
        await attemptCleanup(cleanupFailures, "turn_queue_resume_failed", async () => {
          await turnQueue!.resume()
          turnQueuePaused = false
        })
      } else cleanupFailures.push("turn_queue_still_paused_child_alive")
    }
    if (pool && workersStopped) for (const sessionId of fixtureSessionIds) await attemptCleanup(cleanupFailures, "turn_fixture_discovery_failed", async () => {
      const turns = await pool!.query<{ id: string }>(`SELECT "id" FROM "agent_turns" WHERE "sessionId" = $1`, [sessionId])
      for (const turn of turns.rows) turnFixtureIds.add(turn.id)
    })
    if (turnQueue && turnJobKey && redis && workersStopped && typeof ids !== "undefined") {
      turnFixtureIds.add(ids.turnId)
      for (const turnId of turnFixtureIds) {
        for (let generation = 0; generation <= Math.max(8, wakeupGeneration ?? 0); generation += 1) {
          await attemptCleanup(cleanupFailures, "turn_fixture_job_cleanup_failed", async () => {
            await removeTurnFixtureJobAfterWorkersExit(turnQueue!, redis!, turnJobKey!(turnId, generation))
          })
        }
      }
    } else if (turnQueue && typeof ids !== "undefined") {
      cleanupFailures.push("turn_fixture_job_cleanup_skipped_child_alive")
    }
    if (pool && fixtureJobIds.size > 0) await attemptCleanup(cleanupFailures, "fixture_job_cleanup_failed", async () => {
      await pool!.query(`DELETE FROM "Job" WHERE "id" = ANY($1::text[])`, [[...fixtureJobIds]])
      fixtureJobIds.clear()
    })
    if (pool && typeof ids !== "undefined") await attemptCleanup(cleanupFailures, "fixture_user_cleanup_failed", async () => {
      await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [ids.userId])
    })
    if (pool) for (const userId of auxiliaryUserIds) await attemptCleanup(cleanupFailures, "auxiliary_user_cleanup_failed", async () => {
      await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [userId])
    })
    if (childTaskId && childQueue && childJobKey) await attemptCleanup(cleanupFailures, "subagent_job_cleanup_failed", async () => {
      await childQueue!.getJob(childJobKey!(childTaskId!))?.then(job => job?.remove())
    })
    if (turnQueue) await attemptCleanup(cleanupFailures, "turn_queue_close_failed", async () => { await turnQueue!.close() })
    if (childQueue) await attemptCleanup(cleanupFailures, "subagent_queue_close_failed", async () => { await childQueue!.close() })
    await attemptCleanup(cleanupFailures, "shared_redis_connections_cleanup_failed", async () => {
      await import("../redis.js").then(module => module.closeSharedRedisConnections())
    })
    if (redis && redis.status !== "end") await attemptCleanup(cleanupFailures, "redis_client_cleanup_failed", async () => {
      try { await redis!.quit() } catch (error: unknown) { redis!.disconnect(); throw error }
    })
    if (pool) await attemptCleanup(cleanupFailures, "postgres_pool_cleanup_failed", async () => { await pool!.end() })
    if (cleanupFailures.length > 0) throw new Error(`Process-restart fixture cleanup failed:\n${cleanupFailures.join("\n")}`)
  })

  afterEach(async () => {
    const cleanupFailures: CleanupFailureDiagnostic[] = []
    const children = [...new Set([commandAcceptance, workerOne, workerTwo].filter((child): child is WorkerChild => child !== undefined))]
    for (const child of children) {
      if (workerHasExited(child)) continue
      try {
        const failure = await stopWorkerForCleanup(child)
        if (failure) cleanupFailures.push(failure)
      } catch {
        cleanupFailures.push("worker_cleanup_failed")
      }
    }
    const workersStopped = children.every(workerHasExited)
    if (turnQueuePaused && turnQueue) {
      if (workersStopped) {
        await attemptCleanup(cleanupFailures, "after_test_turn_queue_resume_failed", async () => {
          await turnQueue!.resume()
          turnQueuePaused = false
        })
      } else cleanupFailures.push("after_test_turn_queue_still_paused_child_alive")
    }
    if (pool && workersStopped) for (const sessionId of fixtureSessionIds) await attemptCleanup(cleanupFailures, "after_test_turn_discovery_failed", async () => {
      const turns = await pool!.query<{ id: string }>(`SELECT "id" FROM "agent_turns" WHERE "sessionId" = $1`, [sessionId])
      for (const turn of turns.rows) turnFixtureIds.add(turn.id)
    })
    if (turnQueue && turnJobKey && redis && workersStopped) for (const turnId of turnFixtureIds) {
      for (let generation = 0; generation <= Math.max(8, wakeupGeneration ?? 0); generation += 1) {
        await attemptCleanup(cleanupFailures, "after_test_turn_job_cleanup_failed", async () => {
          await removeTurnFixtureJobAfterWorkersExit(turnQueue!, redis!, turnJobKey!(turnId, generation))
        })
      }
    }
    if (pool && workersStopped && fixtureSessionIds.size > 0) await attemptCleanup(cleanupFailures, "after_test_fixture_session_cleanup_failed", async () => {
      await pool!.query(`DELETE FROM "agent_sessions" WHERE "id" = ANY($1::text[])`, [[...fixtureSessionIds]])
    })
    if (pool && workersStopped && fixtureJobIds.size > 0) await attemptCleanup(cleanupFailures, "after_test_fixture_job_cleanup_failed", async () => {
      await pool!.query(`DELETE FROM "Job" WHERE "id" = ANY($1::text[])`, [[...fixtureJobIds]])
      fixtureJobIds.clear()
    })
    if (pool && workersStopped) for (const userId of auxiliaryUserIds) await attemptCleanup(cleanupFailures, "after_test_auxiliary_user_cleanup_failed", async () => {
      await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [userId])
    })
    if (cleanupFailures.length > 0) throw new Error(`Process-restart per-test cleanup failed:\n${cleanupFailures.join("\n")}`)
  })

  async function restartAtDurablePolicyDecision(): Promise<void> {
    const suffix = randomUUID()
    const userId = `policy-replay-user-${suffix}`
    const sessionId = `policy-replay-session-${suffix}`
    const jobId = randomUUID()
    const searchTarget = "PolicyReplay Fixture Company"
    const toolCallId = `policy-replay-read-${suffix}`
    const policyIds: FixtureIds = {
      suffix, userId, sessionId, turnId: `policy-replay-turn-pending-${suffix}`,
      policyJobId: jobId, policySearchTarget: searchTarget, readCallId: toolCallId,
    }
    fixtureSessionIds.add(sessionId)
    auxiliaryUserIds.add(userId)
    fixtureJobIds.add(jobId)
    await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`])
    await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, 'Replay a durable policy decision before a read-only tool executes', 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId])
    await pool!.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "source", "updatedAt")
      VALUES ($1, $2, $3, 'Fixture Engineer', 'manual', CURRENT_TIMESTAMP)`, [jobId, userId, searchTarget])

    commandAcceptance = startWorker("accept-message", policyIds)
    const acceptedLine = await waitForLine(commandAcceptance, "COMMAND_ACCEPTED ")
    await waitForExit(commandAcceptance, { stage: "policy-replay-command-acceptance", pid: commandAcceptance.pid })
    expect(commandAcceptance.exitCode).toBe(0)
    const acceptance = parseCommandAcceptance(acceptedLine)
    expect(acceptance.accepted.disposition).toBe("started")
    policyIds.turnId = acceptance.accepted.turnId
    turnFixtureIds.add(policyIds.turnId)

    workerOne = startWorker("policy-replay-worker1", policyIds)
    const committedLine = await waitForLine(workerOne, "POLICY_DECISION_COMMITTED ", 30_000)
    const committed = JSON.parse(committedLine.slice("POLICY_DECISION_COMMITTED ".length)) as {
      eventId: string; idempotencyKey: string; outcome: string; ownerKind: string; ownerId: string; leaseVersion: number
      taskId: string; attemptCount: number | null
    }
    const before = await policyDecisionReplayReceipt(pool!, policyIds.turnId, sessionId, toolCallId)
    expect(before.events).toHaveLength(1)
    const decision = before.events[0]!
    const rootBefore = before.root
    expect(rootBefore).toMatchObject({ status: "in_progress", rootStatus: "running", rootLeaseOwner: rootBefore?.leaseOwnerId })
    expect(rootBefore?.leaseOwnerId).toBeTruthy()
    expect(rootBefore?.rootTaskId).toBe(decision.taskId)
    expect(rootBefore?.stepTaskId).toBe(rootBefore?.rootTaskId)
    expect(rootBefore?.stepId).toBe((decision.payload.scope as Record<string, unknown>).stepId)
    expect(Number.isSafeInteger(rootBefore?.rootAttemptCount)).toBe(true)
    expect(Number.isSafeInteger(rootBefore?.stepAttempt)).toBe(true)
    expect(decision).toMatchObject({
      idempotencyKey: expect.stringMatching(/^policy-decision:/),
      outboxCount: "1", eventReferenceCount: "1", outboxId: `agent-outbox-${decision.id}`,
      outboxTopic: "agent.events", outboxAggregateId: sessionId, outboxIdempotencyKey: `agent-event:${decision.id}`,
    })
    expect(decision.payload).toMatchObject({
      hook: "before_tool_use", outcome: "allow",
      scope: { userId, sessionId, turnId: policyIds.turnId, stepId: rootBefore?.stepId,
        toolCallId, toolName: "jobs.search", toolVersion: "1" },
    })
    expect(decision.outboxPayload).toMatchObject({ eventId: decision.id, sessionId, turnId: policyIds.turnId, payload: decision.payload })
    expect(committed).toMatchObject({
      eventId: decision.id, idempotencyKey: decision.idempotencyKey, outcome: "allow",
      taskId: rootBefore?.rootTaskId, attemptCount: null,
    })
    expect(before.tools).toMatchObject({ callCount: "1", resultCount: "0", completedCallCount: "0", recoveredTurnEventCount: "0", lifecycleCompletionEventCount: "0" })
    expect(workerOne.output.filter(line => line.startsWith(`POLICY_REPLAY_TOOL_EXECUTED ${toolCallId}`))).toHaveLength(0)

    if (!workerOne.pid) throw new Error("Policy decision Worker A has no PID at the restart boundary")
    const workerOnePid = workerOne.pid
    const killContext: ExitWaitContext = { stage: "policy-replay-worker1-after-SIGKILL", pid: workerOnePid, requestedSignal: "SIGKILL" }
    const killed = waitForExit(workerOne, killContext)
    killContext.signalAccepted = workerOne.kill("SIGKILL")
    await killed
    expect(killContext.signalAccepted, exitWaitDiagnostics(workerOne, killContext)).toBe(true)
    expect({ pid: workerOne.pid, signalCode: workerOne.signalCode }).toEqual({ pid: workerOnePid, signalCode: "SIGKILL" })

    const expiredTurn = await pool!.query(`UPDATE "agent_turns" SET "leaseExpiresAt" = CURRENT_TIMESTAMP - INTERVAL '1 second'
      WHERE "id" = $1 AND "leaseOwnerId" = $2 AND "status" = 'in_progress'`, [policyIds.turnId, rootBefore?.leaseOwnerId])
    const expiredRoot = await pool!.query(`UPDATE "sub_agent_tasks" SET "leaseExpiresAt" = CURRENT_TIMESTAMP - INTERVAL '1 second'
      WHERE "id" = $1 AND "status" = 'running' AND "leaseOwner" = $2`, [rootBefore?.rootTaskId, rootBefore?.leaseOwnerId])
    expect(expiredTurn.rowCount).toBe(1)
    expect(expiredRoot.rowCount).toBe(1)

    workerTwo = startWorker("policy-replay-worker2", policyIds)
    expect(workerTwo.pid).not.toBe(workerOnePid)
    await waitForLine(workerTwo, "POLICY_REPLAY_WORKER_READY worker2", 30_000)
    const replayLine = await waitForLine(workerTwo, "POLICY_DECISION_REPLAYED ", 60_000)
    const replayed = JSON.parse(replayLine.slice("POLICY_DECISION_REPLAYED ".length)) as typeof committed
    if (!workerTwo.pid) throw new Error("Policy decision Worker B has no PID at the reclaimed-lease boundary")
    const workerTwoOwnerId = `policy-replay-worker2-${workerTwo.pid}`
    expect(replayed).toMatchObject({
      eventId: decision.id, idempotencyKey: decision.idempotencyKey, outcome: "allow",
      ownerKind: "turn", ownerId: workerTwoOwnerId, taskId: rootBefore?.rootTaskId, attemptCount: null,
    })
    const reclaimed = await policyDecisionReplayReceipt(pool!, policyIds.turnId, sessionId, toolCallId)
    expect(reclaimed.events).toHaveLength(1)
    expect(reclaimed.events[0]).toEqual(decision)
    expect(reclaimed.root).toMatchObject({
      status: "in_progress", rootStatus: "running", leaseOwnerId: replayed.ownerId, rootLeaseOwner: replayed.ownerId,
      leaseVersion: replayed.leaseVersion, rootTaskId: replayed.taskId,
      rootAttemptCount: rootBefore?.rootAttemptCount, stepId: rootBefore?.stepId, stepAttempt: rootBefore?.stepAttempt,
      stepTaskId: rootBefore?.rootTaskId, turnLeaseActive: true, rootLeaseActive: true,
    })
    expect(replayed.leaseVersion).toBeGreaterThan(rootBefore?.leaseVersion ?? 0)
    expect(reclaimed.tools).toMatchObject({ callCount: "1", resultCount: "0", completedCallCount: "0", recoveredTurnEventCount: "0", lifecycleCompletionEventCount: "0" })
    expect(workerTwo.output.filter(line => line.startsWith(`POLICY_REPLAY_TOOL_EXECUTED ${toolCallId}`))).toHaveLength(0)
    workerTwo.stdin?.write("release-policy-decision-replay\n")
    await waitForLine(workerTwo, `POLICY_REPLAY_TOOL_EXECUTED ${toolCallId}`, 30_000)
    await waitForTurnStatus(pool!, policyIds.turnId, "completed", 60_000, workerTwo)

    const after = await policyDecisionReplayReceipt(pool!, policyIds.turnId, sessionId, toolCallId)
    expect(after.events).toHaveLength(1)
    expect(after.events[0]).toEqual(decision)
    expect(after.root).toMatchObject({ rootTaskId: rootBefore?.rootTaskId, rootAttemptCount: rootBefore?.rootAttemptCount,
      stepId: rootBefore?.stepId, stepAttempt: rootBefore?.stepAttempt, stepTaskId: rootBefore?.rootTaskId })
    expect(after.tools).toMatchObject({ callCount: "1", resultCount: "1", completedCallCount: "1", recoveredTurnEventCount: "1", lifecycleCompletionEventCount: "1" })
    expect(after.tools).toMatchObject({ resultStatus: "completed", toolName: "jobs.search" })
    expect(after.tools?.result).toEqual({
      toolCallId,
      errorCode: null,
      output: {
        hasMore: false,
        jobs: [{
          id: jobId,
          company: searchTarget,
          description: null,
          keywords: null,
          location: null,
          role: "Fixture Engineer",
          salary: null,
          score: null,
          source: "manual",
          status: "saved",
          url: null,
        }],
        page: 1,
      },
    })
    const final = await pool!.query<{ finalResponse: string | null }>(`SELECT "finalResponse" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2`, [policyIds.turnId, sessionId])
    expect(final.rows[0]?.finalResponse).toContain(`POLICY_REPLAY_FINAL_${suffix}`)
    expect(workerOne.output.filter(line => line.startsWith(`POLICY_REPLAY_TOOL_EXECUTED ${toolCallId}`))).toHaveLength(0)
    expect(workerTwo.output.filter(line => line === `POLICY_REPLAY_TOOL_EXECUTED ${toolCallId}`)).toHaveLength(1)
    expect(workerTwo.output.filter(line => line.startsWith("POLICY_DECISION_REPLAYED "))).toHaveLength(1)

    workerTwo.stdin?.write("shutdown\n")
    await waitForLine(workerTwo, "SHUTDOWN_STAGE bootstrap_close:complete", 10_000)
    await waitForExit(workerTwo, { stage: "policy-replay-worker2-after-shutdown", pid: workerTwo.pid })
    expect(workerTwo.exitCode).toBe(0)
  }

  async function resumeAtDurableCheckpoint(kind: CheckpointKind): Promise<void> {
    const suffix = randomUUID()
    const userId = `checkpoint-user-${suffix}`
    const sessionId = `checkpoint-session-${suffix}`
    const jobId = `checkpoint-job-${suffix}`
    const waitId = `checkpoint-wait-${suffix}`
    const checkpointIds: FixtureIds = {
      suffix, userId, sessionId, turnId: `checkpoint-turn-pending-${suffix}`,
      checkpointKind: kind, checkpointWaitId: waitId, checkpointJobId: jobId,
      checkpointAnswer: `checkpoint-answer-${suffix}`, readCallId: `checkpoint-read-${suffix}`,
    }
    fixtureSessionIds.add(sessionId)
    auxiliaryUserIds.add(userId)
    await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`])
    await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, 'Recover the same Turn after a durable checkpoint', 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId])
    if (kind === "approval") {
      fixtureJobIds.add(jobId)
      await pool!.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "updatedAt")
        VALUES ($1, $2, 'Fixture Employer', 'Fixture Engineer', CURRENT_TIMESTAMP)`, [jobId, userId])
    }

    commandAcceptance = startWorker("accept-message", checkpointIds)
    const acceptedLine = await waitForLine(commandAcceptance, "COMMAND_ACCEPTED ")
    await waitForExit(commandAcceptance, { stage: `checkpoint-${kind}-acceptance`, pid: commandAcceptance.pid })
    expect(commandAcceptance.exitCode).toBe(0)
    const acceptance = parseCommandAcceptance(acceptedLine)
    expect(acceptance.accepted.disposition).toBe("started")
    expect(acceptance.duplicate.disposition).toBe("duplicate")
    checkpointIds.turnId = acceptance.accepted.turnId
    turnFixtureIds.add(checkpointIds.turnId)

    workerOne = startWorker("checkpoint-worker1", checkpointIds)
    let checkpointStepBlocker: PoolClient | undefined
    let workerOnePid: number | undefined
    let beforeKill: {
      status: string; leaseOwnerId: string | null; rootTaskId: string | null; rootStatus: string | null; rootLeaseOwner: string | null
      readCalls: string; readResults: string; stepCount: string; readStepCount: string; readStepStatus: string | null
      waitStepCount: string; waitStepStatus: string | null; postCheckpointStepCount: string
    } | undefined
    try {
      if (kind === "tool-result") {
        await waitForLine(workerOne, `CHECKPOINT_TOOL_STEP_READY ${checkpointIds.readCallId}`)
        const initialStep = await pool!.query(`SELECT 1 FROM "agent_steps" WHERE "turnId" = $1 AND "ordinal" = 0`, [checkpointIds.turnId])
        expect(initialStep.rowCount).toBe(1)
        checkpointStepBlocker = await pool!.connect()
        await checkpointStepBlocker.query("BEGIN")
        await checkpointStepBlocker.query('LOCK TABLE "agent_steps" IN SHARE MODE')
        workerOne.stdin?.write("release-checkpoint-tool-call\n")
        await waitForLine(workerOne, `CHECKPOINT_READ_TOOL_EXECUTED ${checkpointIds.readCallId}`)
        await waitForCheckpointToolResult(pool!, checkpointIds.turnId, checkpointIds.readCallId!)
        expect(workerOne.output.filter(line => line.startsWith("CHECKPOINT_MODEL_REQUEST "))).toEqual(["CHECKPOINT_MODEL_REQUEST 1"])
        expect(workerOne.output).not.toContain("CHECKPOINT_NEXT_MODEL_REQUEST_STARTED")
      } else {
        await waitForLine(workerOne, `CHECKPOINT_WAIT_DURABLE ${kind}`)
        await waitForCheckpointWait(pool!, kind, checkpointIds)
        checkpointStepBlocker = await pool!.connect()
        await checkpointStepBlocker.query("BEGIN")
        await checkpointStepBlocker.query('LOCK TABLE "agent_steps" IN SHARE MODE')
        expect(workerOne.output.filter(line => line.startsWith("CHECKPOINT_MODEL_REQUEST "))).toEqual(["CHECKPOINT_MODEL_REQUEST 1", "CHECKPOINT_MODEL_REQUEST 2"])
        expect(workerOne.output).not.toContain("CHECKPOINT_POST_WAIT_MODEL_PROGRESS")
      }
      beforeKill = (await pool!.query<{
        status: string; leaseOwnerId: string | null; rootTaskId: string | null; rootStatus: string | null; rootLeaseOwner: string | null
        readCalls: string; readResults: string; stepCount: string; readStepCount: string; readStepStatus: string | null
        waitStepCount: string; waitStepStatus: string | null; postCheckpointStepCount: string
      }>(`SELECT turn."status", turn."leaseOwnerId", turn."rootTaskId", root."status" AS "rootStatus", root."leaseOwner" AS "rootLeaseOwner",
          (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_call' AND "content"->>'toolCallId' = $2) AS "readCalls",
          (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_result' AND "content"->>'toolCallId' = $2) AS "readResults",
          (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id") AS "stepCount",
          (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" = 0) AS "readStepCount",
          (SELECT "status" FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" = 0 LIMIT 1) AS "readStepStatus",
          (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" = 1) AS "waitStepCount",
          (SELECT "status" FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" = 1 LIMIT 1) AS "waitStepStatus",
          (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" > $3) AS "postCheckpointStepCount"
        FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."turnId" = turn."id"
        WHERE turn."id" = $1`, [checkpointIds.turnId, checkpointIds.readCallId, kind === "tool-result" ? 0 : 1])).rows[0]
      expect(beforeKill).toMatchObject({
        status: kind === "approval" ? "waiting_for_approval" : kind === "question" ? "waiting_for_user" : "in_progress",
        rootStatus: "running", readCalls: "1", readResults: "1", stepCount: kind === "tool-result" ? "1" : "2", readStepCount: "1",
        readStepStatus: kind === "tool-result" ? "streaming" : "completed",
        waitStepCount: kind === "tool-result" ? "0" : "1", waitStepStatus: kind === "tool-result" ? null : "streaming",
        postCheckpointStepCount: "0",
      })
      expect(beforeKill.leaseOwnerId).toBeTruthy()
      expect(beforeKill.rootTaskId).toBeTruthy()
      expect(beforeKill.rootLeaseOwner).toBe(beforeKill.leaseOwnerId)

      if (!workerOne.pid) throw new Error("Checkpoint Worker 1 has no PID at the restart boundary")
      workerOnePid = workerOne.pid
      const killContext: ExitWaitContext = { stage: `checkpoint-${kind}-worker1-after-SIGKILL`, pid: workerOnePid, requestedSignal: "SIGKILL" }
      const killed = waitForExit(workerOne, killContext)
      killContext.signalAccepted = workerOne.kill("SIGKILL")
      await killed
      expect(killContext.signalAccepted, exitWaitDiagnostics(workerOne, killContext)).toBe(true)
      expect({ pid: workerOne.pid, signalCode: workerOne.signalCode }).toEqual({ pid: workerOnePid, signalCode: "SIGKILL" })
    } finally {
      if (checkpointStepBlocker) {
        await checkpointStepBlocker.query("ROLLBACK").catch(() => undefined)
        checkpointStepBlocker.release()
      }
    }
    if (!beforeKill) throw new Error("Checkpoint Worker 1 did not reach a verified durable restart boundary")
    if (!workerOnePid) throw new Error("Checkpoint Worker 1 PID was unavailable after its restart boundary")
    await pool!.query(`UPDATE "agent_turns" SET "leaseExpiresAt" = CURRENT_TIMESTAMP - INTERVAL '1 second'
      WHERE "id" = $1 AND "leaseOwnerId" = $2 AND "status" IN ('in_progress', 'waiting_for_approval', 'waiting_for_user')`, [checkpointIds.turnId, beforeKill.leaseOwnerId])
    await pool!.query(`UPDATE "sub_agent_tasks" SET "leaseExpiresAt" = CURRENT_TIMESTAMP - INTERVAL '1 second'
      WHERE "id" = $1 AND "status" = 'running' AND "leaseOwner" = $2`, [beforeKill.rootTaskId, beforeKill.leaseOwnerId])

    if (kind !== "tool-result") {
      commandAcceptance = startWorker("resolve-checkpoint", checkpointIds)
      await waitForLine(commandAcceptance, `CHECKPOINT_WAIT_RESOLVED ${kind}`)
      await waitForExit(commandAcceptance, { stage: `checkpoint-${kind}-wait-resolution`, pid: commandAcceptance.pid })
      expect(commandAcceptance.exitCode).toBe(0)
    }

    workerTwo = startWorker("checkpoint-worker2", checkpointIds)
    expect(workerTwo.pid).not.toBe(workerOnePid)
    await waitForCheckpointResume(workerTwo, kind, 60_000, {
      pool: pool!, queue: turnQueue!, turnId: checkpointIds.turnId, sessionId: checkpointIds.sessionId,
      checkpointKind: kind, waitId: checkpointIds.checkpointWaitId!, toolCallId: checkpointIds.readCallId!, turnJobKey: turnJobKey!,
      wakeupIdempotencyKey: kind === "question" ? `agent-wait-command:checkpoint-command:${suffix}:wakeup` : undefined,
    })
    await waitForTurnStatus(pool!, checkpointIds.turnId, "completed", 60_000, workerTwo)
    const finalState = await pool!.query<{
      finalCount: string; finalText: string | null; completedEvents: string; readCalls: string; readResults: string
      initialReadSteps: string; resumedEvents: string; wakeupEvents: string; wakeupOutbox: string; wakeupAttempts: string
      wakeupEventIdempotencyKey: string | null; wakeupPublishedAt: string | null; publishedWakeupOutbox: string
      questionAnsweredEvents: string; answerCount: string
    }>(`SELECT
        (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'agent_message' AND "phase" = 'final_answer') AS "finalCount",
        (SELECT "content"->>'text' FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'agent_message' AND "phase" = 'final_answer' LIMIT 1) AS "finalText",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId" = turn."id" AND "type" = 'turn.completed') AS "completedEvents",
        (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_call' AND "content"->>'toolCallId' = $2) AS "readCalls",
        (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'tool_result' AND "content"->>'toolCallId' = $2) AS "readResults",
        (SELECT COUNT(*)::text FROM "agent_steps" WHERE "turnId" = turn."id" AND "ordinal" = 0) AS "initialReadSteps",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId" = turn."id" AND "type" = 'turn.resumed') AS "resumedEvents",
        (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
          AND event."itemId" = $7 AND event."type" = 'turn.wakeup' AND event."payload"->>'waitId' = $6) AS "wakeupEvents",
        (SELECT MAX(event."idempotencyKey") FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
          AND event."itemId" = $7 AND event."type" = 'turn.wakeup' AND event."payload"->>'waitId' = $6) AS "wakeupEventIdempotencyKey",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "turnId" = turn."id" AND "type" = 'question.answered') AS "questionAnsweredEvents",
        (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = turn."id" AND "type" = 'question' AND "content"->>'answer' = $3) AS "answerCount",
        wakeup."outboxCount" AS "wakeupOutbox", wakeup."attempts" AS "wakeupAttempts",
        wakeup."publishedAt" AS "wakeupPublishedAt", wakeup."publishedCount" AS "publishedWakeupOutbox"
      FROM "agent_turns" AS turn
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::text AS "outboxCount", COALESCE(MAX(outbox."attemptCount"), 0)::text AS "attempts",
          MAX(outbox."publishedAt")::text AS "publishedAt",
          COUNT(*) FILTER (WHERE outbox."publishedAt" IS NOT NULL AND outbox."attemptCount" = 1 AND outbox."lastError" IS NULL)::text AS "publishedCount"
        FROM "agent_events" AS event
        JOIN "agent_outbox" AS outbox ON outbox."idempotencyKey" = 'agent-event:' || event."id"
          AND outbox."payload"->>'eventId' = event."id" AND outbox."aggregateId" = turn."sessionId"
          AND outbox."topic" = 'agent.turn.wakeup'
        WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id"
          AND event."itemId" = $7 AND event."type" = 'turn.wakeup' AND event."payload"->>'waitId' = $6
      ) AS wakeup ON TRUE
      WHERE turn."id" = $1 AND turn."sessionId" = $4 AND turn."userId" = $5`,
    [checkpointIds.turnId, checkpointIds.readCallId, checkpointIds.checkpointAnswer, sessionId, userId,
      checkpointIds.checkpointWaitId, `agent-wait:${kind}:${checkpointIds.checkpointWaitId}`])
    const result = finalState.rows[0]
    expect(result).toMatchObject({ finalCount: "1", completedEvents: "1", readCalls: "1", readResults: "1", initialReadSteps: "1" })
    expect(result?.finalText).toContain(`CHECKPOINT_FINAL_${kind}_${suffix}`)
    expect(workerOne.output.filter(line => line === `CHECKPOINT_READ_TOOL_EXECUTED ${checkpointIds.readCallId}`)).toHaveLength(1)
    expect(workerTwo.output.some(line => line === `CHECKPOINT_READ_TOOL_EXECUTED ${checkpointIds.readCallId}`)).toBe(false)
    expect(workerTwo.output.filter(line => line === `CHECKPOINT_MODEL_REQUEST_STARTED ${kind} 1`)).toHaveLength(1)
    expect(workerTwo.output.filter(line => line.startsWith(`CHECKPOINT_RESUME_CONTEXT_OK ${kind} `))).toHaveLength(1)
    if (kind === "tool-result") {
      expect(result).toMatchObject({ resumedEvents: "0", wakeupEvents: "0", wakeupOutbox: "0", wakeupAttempts: "0", publishedWakeupOutbox: "0", questionAnsweredEvents: "0", answerCount: "0" })
      expect(result?.wakeupEventIdempotencyKey).toBeNull()
    } else {
      expect(result).toMatchObject({ resumedEvents: "1", wakeupEvents: "1", wakeupOutbox: "1", wakeupAttempts: "1", publishedWakeupOutbox: "1" })
      expect(result?.wakeupEventIdempotencyKey).toBe(`agent-wait-command:checkpoint-command:${suffix}:wakeup`)
      expect(result?.wakeupPublishedAt).toBeTruthy()
    }
    if (kind === "question") {
      expect(result).toMatchObject({ answerCount: "1", questionAnsweredEvents: "1" })
      expect(result?.finalText).toContain(checkpointIds.checkpointAnswer)
    } else {
      expect(result?.questionAnsweredEvents).toBe("0")
    }
    if (kind === "approval") {
      const item = await pool!.query<{
        count: string; status: string | null; userId: string | null; turnUserId: string | null; sessionId: string | null
        turnId: string | null; taskId: string | null; toolCallId: string | null
      }>(`SELECT COUNT(*)::text AS "count", MAX(item."status") AS "status", MAX(session."userId") AS "userId",
          MAX(turn."userId") AS "turnUserId", MAX(item."sessionId") AS "sessionId", MAX(item."turnId") AS "turnId",
          MAX(item."taskId") AS "taskId", MAX(item."content"->>'toolCallId') AS "toolCallId"
        FROM "agent_items" AS item
        JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
        JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
        WHERE item."turnId" = $1 AND item."type" = 'approval_request' AND item."content"->>'approvalId' = $2`, [checkpointIds.turnId, waitId])
      const receipt = await pool!.query<{
        status: string; scopeHash: string | null; userId: string; sessionId: string; turnId: string; taskId: string | null; jobId: string; toolCallId: string
      }>(`SELECT "status", "scopeHash", "userId", "sessionId", "turnId", "taskId", "jobId", "toolCallId" FROM "agent_approvals" WHERE "id" = $1`, [waitId])
      expect(item.rows[0]).toEqual({ count: "1", status: "completed", userId, turnUserId: userId, sessionId, turnId: checkpointIds.turnId, taskId: null, toolCallId: checkpointIds.readCallId })
      expect(receipt.rows[0]).toMatchObject({ status: "approved", userId, sessionId, turnId: checkpointIds.turnId, taskId: null, jobId, toolCallId: checkpointIds.readCallId })
      expect(receipt.rows[0]?.scopeHash).toMatch(/^[a-f0-9]{64}$/)
    }
  }

  it.each(["approval", "question", "tool-result"] as const)(
    "recovers the same Turn after Worker 1 is killed at the durable %s checkpoint without replaying completed work",
    async kind => resumeAtDurableCheckpoint(kind),
    90_000,
  )

  it("re-evaluates the same policy decision after Worker A stops post-commit and before a read-only tool executes", async () => {
    await restartAtDurablePolicyDecision()
  }, 90_000)

  it("redelivers the retained completed BullMQ job ID without repeating persisted Turn work", async () => {
    const uuidNonce = randomUUID()
    const suffix = alphaOnlyUuidSuffix(uuidNonce)
    const redeliveryIds: FixtureIds = {
      ...ids,
      suffix,
      sessionId: `duplicate-redelivery-session-${uuidNonce}`,
    }
    const readCallId = `duplicate-read:${suffix}`
    const readJobId = DUPLICATE_REDELIVERY_JOB_ID
    const readJobRole = `Fixture Engineer ${suffix}`
    const readJobDescription = `recruiter-${suffix}@example.com +353 87 123 4567`
    fixtureSessionIds.add(redeliveryIds.sessionId)
    fixtureJobIds.add(readJobId)
    await runDuplicateRedeliveryStep("fixture_job_inserted", () => pool!.query(
      `INSERT INTO "Job" ("id", "userId", "company", "role", "description", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
      [readJobId, redeliveryIds.userId, `Fixture Employer ${suffix}`, readJobRole, readJobDescription],
    ))
    await runDuplicateRedeliveryStep("fixture_session_inserted", () => pool!.query(
      `INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
       VALUES ($1, $2, 'Exercise same-ID Turn redelivery', 'running', 'test', CURRENT_TIMESTAMP)`,
      [redeliveryIds.sessionId, redeliveryIds.userId],
    ))

    const acceptanceWorker = await runDuplicateRedeliveryStep("command_acceptance_worker_started", () => startWorker("accept-message", redeliveryIds))
    commandAcceptance = acceptanceWorker
    const acceptedLine = await waitForDuplicateRedeliveryLine(acceptanceWorker, "COMMAND_ACCEPTED ", "command_acceptance_line_received")
    await waitForDuplicateRedeliveryExit(acceptanceWorker, { stage: "duplicate-redelivery-command-acceptance", pid: acceptanceWorker.pid }, "command_acceptance_process_exited")
    await assertDuplicateRedelivery("command_acceptance_exit_zero", () => expect(acceptanceWorker.exitCode).toBe(0))
    const accepted = await runDuplicateRedeliveryStep("command_acceptance_output_parseable", () => parseCommandAcceptance(acceptedLine))
    await assertDuplicateRedelivery("command_acceptance_disposition_started", () => expect(accepted.accepted.disposition).toBe("started"))
    await assertDuplicateRedelivery("duplicate_command_matches_original", () => expect(accepted.duplicate).toMatchObject({
      inputId: accepted.accepted.inputId,
      turnId: accepted.accepted.turnId,
      disposition: "duplicate",
      originalDisposition: "started",
    }))
    redeliveryIds.turnId = accepted.accepted.turnId
    turnFixtureIds.add(redeliveryIds.turnId)

    // Hold recovery's real BullMQ dispatch until the production Worker has
    // attached its completion observer, so the first delivery is deterministic.
    await runDuplicateRedeliveryStep("queue_paused_before_first_delivery", () => turnQueue!.pause())
    turnQueuePaused = true
    const redeliveryWorker = await runDuplicateRedeliveryStep("duplicate_worker_started", () => startWorker("duplicate-turn-redelivery", redeliveryIds))
    workerOne = redeliveryWorker
    await waitForDuplicateRedeliveryLine(redeliveryWorker, "DUPLICATE_WORKER_READY", "duplicate_worker_ready")
    const jobId = await runDuplicateRedeliveryStep("turn_job_key_created", () => turnJobKey!(redeliveryIds.turnId))
    const pendingJob = await waitForDuplicateRedeliveryQueueJob(turnQueue!, jobId, "initial_queue_job_available")
    await assertDuplicateRedelivery("pending_job_id_matches_turn_job", () => expect(pendingJob.id).toBe(jobId))
    await assertDuplicateRedelivery("pending_job_data_matches_turn", () => expect(pendingJob.data).toMatchObject({ turnId: redeliveryIds.turnId, sessionId: redeliveryIds.sessionId }))
    await runDuplicateRedeliveryStep("queue_resumed_for_first_delivery", () => turnQueue!.resume())
    turnQueuePaused = false

    let firstDelivery: string | undefined
    try { firstDelivery = await waitForLine(redeliveryWorker, "DUPLICATE_DELIVERY_FINISHED_1 ") } catch {
      // Suppress the wait helper's child output and stderr; diagnostics below expose predicate names only.
    }
    if (firstDelivery !== `DUPLICATE_DELIVERY_FINISHED_1 ${jobId} completed none`) {
      const failures = await duplicateRedeliveryFailureSnapshot(pool!, turnQueue!, redeliveryIds.turnId, redeliveryIds.sessionId, jobId, redeliveryWorker)
      throw new Error(firstDeliveryFailureDiagnostic(failures, redeliveryWorker.output))
    }
    try {
      await waitForTurnStatus(pool!, redeliveryIds.turnId, "completed", 20_000, redeliveryWorker)
    } catch {
      // Suppress the shared wait helper's error, which may include persisted values and stderr.
      const failures = await duplicateRedeliveryFailureSnapshot(pool!, turnQueue!, redeliveryIds.turnId, redeliveryIds.sessionId, jobId, redeliveryWorker)
      if (!failures.includes("turn_completed")) failures.unshift("turn_completion_wait_resolved")
      throw new Error(`First production Turn delivery failed [${failures.join(",")}]`)
    }
    const completedJob = await waitForDuplicateRedeliveryQueueJob(turnQueue!, jobId, "completed_queue_job_available")
    await assertDuplicateRedelivery("completed_job_id_matches_turn_job", () => expect(completedJob.id).toBe(jobId))
    await assertDuplicateRedelivery("completed_job_state_completed", async () => expect(await completedJob.getState()).toBe("completed"))
    const originalTimestamp = completedJob.timestamp
    const firstReceipt = await runDuplicateRedeliveryStep("first_receipt_query_succeeded", () => duplicateRedeliveryReceipt(pool!, redeliveryIds.turnId, redeliveryIds.sessionId, readCallId))
    await assertDuplicateRedelivery("first_receipt_matches_redacted_search", () => expect(firstReceipt.rows[0]).toMatchObject({
      status: "completed",
      leaseOwnerId: null,
      leaseVersion: 1,
      finalItemCount: "1",
      toolCallStartedEventCount: "1",
      toolCallCompletedEventCount: "1",
      policyDecisionEventCount: "1",
      policyDecisionOutboxCount: "1",
      policyDecisionPayload: expect.objectContaining({
        schemaVersion: "agent-harness.v2", hook: "before_tool_use", outcome: "allow",
        scope: expect.objectContaining({ toolCallId: readCallId, toolName: "jobs.search", sessionId: redeliveryIds.sessionId, turnId: redeliveryIds.turnId }),
      }),
      completionEventCount: "1",
      toolCallStarted: {
        toolCallId: readCallId,
        toolName: "jobs.search",
        status: "started",
        input: { target: suffix, limit: 1 },
      },
      toolResult: {
        toolCallId: readCallId,
        toolName: "jobs.search",
        status: "completed",
        errorCode: null,
        output: {
          jobs: [expect.objectContaining({
            id: readJobId,
            company: `Fixture Employer ${suffix}`,
            role: readJobRole,
            description: "[REDACTED_EMAIL] [REDACTED_PHONE]",
          })],
          page: 1,
          hasMore: false,
        },
      },
    }))
    await assertDuplicateRedelivery("first_policy_outbox_matches_event", () => {
      const eventPayload = jsonRecord(firstReceipt.rows[0]?.policyDecisionPayload)
      const scope = jsonRecord(eventPayload.scope)
      expect(Object.keys(eventPayload).sort()).toEqual(["hook", "outcome", "policyVersion", "reason", "reasonCode", "schemaVersion", "scope"])
      expect(Object.keys(scope).sort()).toEqual(["domain", "risk", "role", "sessionId", "stepId", "toolCallId", "toolName", "toolVersion", "turnId", "userId"])
      expect(firstReceipt.rows[0]?.policyDecisionOutboxPayload).toEqual(eventPayload)
    })
    await assertDuplicateRedelivery("initial_step_snapshot_nonempty", () => {
      const stepCount = Number(firstReceipt.rows[0]?.stepCount)
      const steps = firstReceipt.rows[0]?.durableSteps
      expect(stepCount).toBeGreaterThan(0)
      expect(Array.isArray(steps)).toBe(true)
      if (!Array.isArray(steps)) throw new Error("step_snapshot_not_array")
      expect(steps).toHaveLength(stepCount)
    })
    await assertDuplicateRedelivery("final_response_contains_fixture_marker", () => expect(firstReceipt.rows[0]?.finalResponse).toContain(`single-side-effect-${suffix}`))
    const verifiedFinal = await runDuplicateRedeliveryStep("final_response_json_parseable", () => JSON.parse(firstReceipt.rows[0]?.finalResponse ?? "null") as { completed?: boolean; evidenceRefs?: string[] })
    await assertDuplicateRedelivery("final_response_marks_completed", () => expect(verifiedFinal).toMatchObject({ completed: true }))
    await assertDuplicateRedelivery("final_response_evidence_refs_match", () => expect(verifiedFinal.evidenceRefs).toEqual(expect.arrayContaining([readCallId, `read:job:${readJobId}`])))
    await assertDuplicateRedelivery("persisted_items_present", () => expect(Number(firstReceipt.rows[0]?.durableItemCount)).toBeGreaterThan(0))
    await assertDuplicateRedelivery("persisted_events_present", () => expect(Number(firstReceipt.rows[0]?.durableEventCount)).toBeGreaterThan(0))
    const firstModelCalls = redeliveryWorker.output.filter(line => line.startsWith("DUPLICATE_MODEL_CALL "))
    await assertDuplicateRedelivery("first_model_calls_exact", () => expect(firstModelCalls).toEqual(["DUPLICATE_MODEL_CALL 1", "DUPLICATE_MODEL_CALL 2"]))

    // Stop Worker A after the event/outbox commit. Worker B will receive only
    // the retained completed Turn job and must not create duplicate rows.
    await runDuplicateRedeliveryStep("queue_paused_before_replay", () => turnQueue!.pause())
    turnQueuePaused = true
    await runDuplicateRedeliveryStep("shutdown_command_written", () => redeliveryWorker.stdin?.write("shutdown\n"))
    await waitForDuplicateRedeliveryLine(redeliveryWorker, "SHUTDOWN_STAGE bootstrap_close:complete", "shutdown_completion_line_received", 10_000)
    await waitForDuplicateRedeliveryExit(redeliveryWorker, { stage: "policy-event-worker-a-shutdown", pid: redeliveryWorker.pid }, "worker_shutdown_process_exited")
    await assertDuplicateRedelivery("worker_shutdown_exit_zero", () => expect(redeliveryWorker.exitCode).toBe(0))

    const replayWorker = startWorker("duplicate-turn-redelivery", redeliveryIds)
    workerTwo = replayWorker
    await waitForDuplicateRedeliveryLine(replayWorker, "DUPLICATE_WORKER_READY", "duplicate_worker_ready")
    await runDuplicateRedeliveryStep("completed_job_retried", () => completedJob.retry("completed"))
    const replayJob = await waitForDuplicateRedeliveryQueueJob(turnQueue!, jobId, "replayed_queue_job_available")
    await assertDuplicateRedelivery("replay_job_id_matches_turn_job", () => expect(replayJob.id).toBe(jobId))
    await assertDuplicateRedelivery("replay_job_timestamp_unchanged", () => expect(replayJob.timestamp).toBe(originalTimestamp))
    await assertDuplicateRedelivery("replay_job_data_unchanged", () => expect(replayJob.data).toEqual(completedJob.data))
    await assertDuplicateRedelivery("replay_job_state_waiting", async () => expect(["paused", "wait", "waiting"]).toContain(await replayJob.getState()))
    await runDuplicateRedeliveryStep("queue_resumed_for_replay", () => turnQueue!.resume())
    turnQueuePaused = false

    const replayDelivery = await waitForDuplicateRedeliveryLine(replayWorker, "DUPLICATE_DELIVERY_FINISHED_1 ", "replay_delivery_line_received")
    if (replayDelivery !== `DUPLICATE_DELIVERY_FINISHED_1 ${jobId} skipped lease_not_available`) {
      throw duplicateRedeliveryScenarioFailure("replay_delivery_status_matches")
    }
    const finalReceipt = await runDuplicateRedeliveryStep("final_receipt_query_succeeded", () => duplicateRedeliveryReceipt(pool!, redeliveryIds.turnId, redeliveryIds.sessionId, readCallId))
    await assertDuplicateRedelivery("persisted_step_snapshot_unchanged", () => {
      expect(finalReceipt.rows[0]?.stepCount).toBe(firstReceipt.rows[0]?.stepCount)
      expect(finalReceipt.rows[0]?.durableSteps).toEqual(firstReceipt.rows[0]?.durableSteps)
    })
    await assertDuplicateRedelivery("final_receipt_unchanged", () => expect(finalReceipt.rows[0]).toEqual(firstReceipt.rows[0]))
    await assertDuplicateRedelivery("replayed_model_calls_unchanged", () => expect(replayWorker.output.filter(line => line.startsWith("DUPLICATE_MODEL_CALL "))).toEqual([]))
    await assertDuplicateRedelivery("delivery_history_exact", () => {
      expect(redeliveryWorker.output.filter(line => line.startsWith("DUPLICATE_DELIVERY_FINISHED_")).map(line => line.split(" ").slice(1))).toEqual([[jobId, "completed", "none"]])
      expect(replayWorker.output.filter(line => line.startsWith("DUPLICATE_DELIVERY_FINISHED_")).map(line => line.split(" ").slice(1))).toEqual([[jobId, "skipped", "lease_not_available"]])
    })

    await runDuplicateRedeliveryStep("shutdown_command_written", () => replayWorker.stdin?.write("shutdown\n"))
    await waitForDuplicateRedeliveryLine(replayWorker, "SHUTDOWN_STAGE bootstrap_close:complete", "shutdown_completion_line_received", 10_000)
    await waitForDuplicateRedeliveryExit(replayWorker, { stage: "duplicate-redelivery-worker-b-shutdown", pid: replayWorker.pid }, "worker_shutdown_process_exited")
    await assertDuplicateRedelivery("worker_shutdown_exit_zero", () => expect(replayWorker.exitCode).toBe(0))
  }, 60_000)

  it("persists a child result, kills its Worker, and resumes the parent from PostgreSQL under a new lease", async () => {
    // Exercise the Web command service against the migrated disposable database.
    // The fixture calls message() twice with the same clientMessageId, then
    // exits before any Worker consumer is started. afterEach removes fixture
    // sessions, so this case owns a fresh Session instead of reusing beforeAll's.
    ids.sessionId = `process-restart-child-result-session-${randomUUID()}`
    fixtureSessionIds.add(ids.sessionId)
    await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, 'Resume a parent Turn after its child completes', 'running', 'test', CURRENT_TIMESTAMP)`, [ids.sessionId, ids.userId])
    commandAcceptance = startWorker("accept-message", ids)
    const acceptedLine = await waitForLine(commandAcceptance, "COMMAND_ACCEPTED ")
    await waitForExit(commandAcceptance, { stage: "command-acceptance-after-result", pid: commandAcceptance.pid })
    expect(commandAcceptance.exitCode).toBe(0)
    const acceptance = parseCommandAcceptance(acceptedLine)
    expect(acceptance.accepted.disposition).toBe("started")
    expect(acceptance.duplicate).toMatchObject({
      inputId: acceptance.accepted.inputId,
      turnId: acceptance.accepted.turnId,
      disposition: "duplicate",
      originalDisposition: "started",
    })
    ids.turnId = acceptance.accepted.turnId
    turnFixtureIds.add(ids.turnId)
    const acceptedFacts = await pool!.query<{
      turnCount: string
      inputCount: string
      userMessageCount: string
      acceptedEventCount: string
      turnDispatchCount: string
      turnStatus: string | null
      outboxPublishedAt: Date | null
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2) AS "turnCount",
         (SELECT COUNT(*)::text FROM "agent_inputs" WHERE "sessionId" = $2 AND "clientMessageId" = $3 AND "targetTurnId" = $1) AS "inputCount",
         (SELECT COUNT(*)::text FROM "agent_items" WHERE "turnId" = $1 AND "type" = 'user_message') AS "userMessageCount",
         (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId" = $2 AND "idempotencyKey" = $4) AS "acceptedEventCount",
         (SELECT COUNT(*)::text FROM "agent_outbox" WHERE "aggregateId" = $2 AND "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $5) AS "turnDispatchCount",
         (SELECT "status" FROM "agent_turns" WHERE "id" = $1) AS "turnStatus",
         (SELECT "publishedAt" FROM "agent_outbox" WHERE "aggregateId" = $2 AND "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $5) AS "outboxPublishedAt"`,
      [
        ids.turnId,
        ids.sessionId,
        `process-restart-message:${ids.suffix}`,
        `agent-command:process-restart-message:${ids.suffix}`,
        `turn-dispatch:${ids.turnId}`,
      ],
    )
    expect(acceptedFacts.rows[0]).toMatchObject({
      turnCount: "1",
      inputCount: "1",
      userMessageCount: "1",
      acceptedEventCount: "1",
      turnDispatchCount: "1",
      turnStatus: "queued",
      outboxPublishedAt: null,
    })

    workerOne = startWorker("park-parent", ids)
    await waitForLine(workerOne, "PARENT_SUSPENDED")
    // Freeze the real shared Turn queue before the child completes so Process 1 cannot claim its wakeup.
    await turnQueue!.pause()
    turnQueuePaused = true
    expect(await turnQueue!.isPaused()).toBe(true)
    workerOne.stdin?.write("persist-child-result\n")
    await waitForLine(workerOne, "READY_TO_RESTART")

    const parent = await pool!.query<{ status: string; leaseOwnerId: string | null; leaseVersion: number }>(
      `SELECT "status", "leaseOwnerId", "leaseVersion" FROM "agent_turns" WHERE "id" = $1`, [ids.turnId],
    )
    expect(parent.rows[0]).toMatchObject({ status: "queued", leaseOwnerId: null, leaseVersion: 1 })
    const wait = await pool!.query<{ id: string; status: string; suspendedAt: Date | null; targetTaskIds: string[]; consumedAt: Date | null }>(
      `SELECT "id", "status", "suspendedAt", "targetTaskIds", "consumedAt" FROM "agent_wait_conditions" WHERE "turnId" = $1`, [ids.turnId],
    )
    expect(wait.rows).toHaveLength(1)
    expect(wait.rows[0]).toMatchObject({ status: "ready", consumedAt: null })
    expect(wait.rows[0]?.suspendedAt).toBeInstanceOf(Date)
    childTaskId = Array.isArray(wait.rows[0]?.targetTaskIds)
      ? wait.rows[0].targetTaskIds[0]
      : JSON.parse(String(wait.rows[0]?.targetTaskIds))[0]

    const child = await pool!.query<{ status: string; attemptCount: number; result: { proof?: string } }>(
      `SELECT "status", "attemptCount", "result" FROM "sub_agent_tasks" WHERE "id" = $1`, [childTaskId],
    )
    expect(child.rows[0]).toMatchObject({ status: "completed", attemptCount: 1, result: { proof: RESULT_MARKER } })
    const parentToolCalls = await pool!.query<{ content: { toolName?: string; status?: string } }>(
      `SELECT item."content" FROM "agent_items" AS item
       JOIN "agent_steps" AS step ON step."id" = item."stepId" AND step."turnId" = item."turnId"
       WHERE item."turnId" = $1 AND item."sessionId" = $2 AND item."type" = 'tool_call'
       ORDER BY step."ordinal", item."createdAt", item."id"`,
      [ids.turnId, ids.sessionId],
    )
    expect(parentToolCalls.rows.map(row => row.content)).toEqual([
      expect.objectContaining({ toolName: "agent.spawn", status: "completed" }),
      expect.objectContaining({ toolName: "agent.wait", status: "completed" }),
    ])
    const rootBeforeRestart = await pool!.query<{ rootTaskId: string | null }>(
      `SELECT "rootTaskId" FROM "agent_turns" WHERE "id" = $1`, [ids.turnId],
    )
    const resumedEventBeforeRestart = await pool!.query<{ count: string }>(
      `SELECT COUNT(*)::text AS "count" FROM "agent_events" WHERE "sessionId" = $1 AND "idempotencyKey" = $2`,
      [ids.sessionId, `agent-wait:${wait.rows[0]!.id}:resumed`],
    )
    expect(resumedEventBeforeRestart.rows[0]?.count).toBe("1")
    const { dispatchBeforeRestart, wakeupJob } = await waitForWakeupDispatch(pool!, turnQueue!, ids, turnJobKey!)
    expect(dispatchBeforeRestart.rows[0]?.publishedAt).toBeInstanceOf(Date)
    expect(wakeupJob).toBeDefined()
    const publishedGeneration = Math.max(0, Number(dispatchBeforeRestart.rows[0]?.attemptCount ?? 0) - 1)
    wakeupGeneration = publishedGeneration
    expect(wakeupJob?.id).toBe(turnJobKey!(ids.turnId, publishedGeneration))
    expect(wakeupJob?.data).toMatchObject({
      turnId: ids.turnId,
      sessionId: ids.sessionId,
      ownerId: `restart-wait-resolver-${workerOne.pid}`,
    })
    expect(await turnQueue!.isPaused()).toBe(true)

    if (workerOne.pid === undefined) throw new Error("Worker 1 has no PID at the restart boundary")
    const workerOnePid = workerOne.pid
    const workerOneExitContext: ExitWaitContext = { stage: "worker1-after-SIGKILL", pid: workerOnePid, requestedSignal: "SIGKILL" }
    const workerOneExit = waitForExit(workerOne, workerOneExitContext)
    const killAccepted = workerOne.kill("SIGKILL")
    workerOneExitContext.signalAccepted = killAccepted
    await workerOneExit
    expect(killAccepted, exitWaitDiagnostics(workerOne, workerOneExitContext)).toBe(true)
    expect({ pid: workerOne.pid, killed: workerOne.killed, exitCode: workerOne.exitCode, signalCode: workerOne.signalCode })
      .toEqual({ pid: workerOnePid, killed: true, exitCode: null, signalCode: "SIGKILL" })
    const parkedAfterKill = await pool!.query<{ status: string; leaseOwnerId: string | null; leaseVersion: number }>(
      `SELECT "status", "leaseOwnerId", "leaseVersion" FROM "agent_turns" WHERE "id" = $1`, [ids.turnId],
    )
    expect(parkedAfterKill.rows[0]).toEqual({ status: "queued", leaseOwnerId: null, leaseVersion: 1 })

    await turnQueue!.resume()
    turnQueuePaused = false
    expect(await turnQueue!.isPaused()).toBe(false)
    workerTwo = startWorker("resume-parent", ids)
    expect(workerTwo.pid).not.toBe(workerOnePid)
    await waitForLine(workerTwo, "RESUME_CONTEXT_OK")
    await waitForTurnStatus(pool!, ids.turnId, "completed")

    const resumed = await pool!.query<{ status: string; leaseOwnerId: string | null; leaseVersion: number; rootTaskId: string | null; finalResponse: string | null }>(
      `SELECT "status", "leaseOwnerId", "leaseVersion", "rootTaskId", "finalResponse" FROM "agent_turns" WHERE "id" = $1`, [ids.turnId],
    )
    expect(resumed.rows[0]).toMatchObject({ status: "completed", leaseOwnerId: null, leaseVersion: 2 })
    expect(resumed.rows[0]?.rootTaskId).toBe(rootBeforeRestart.rows[0]?.rootTaskId)
    const finalItems = await pool!.query<{ content: unknown }>(
      `SELECT "content" FROM "agent_items" WHERE "turnId" = $1 AND "sessionId" = $2 AND "type" = 'agent_message'`, [ids.turnId, ids.sessionId],
    )
    expect(finalItems.rows).toHaveLength(1)
    expect(JSON.stringify(finalItems.rows[0]?.content)).toContain(FINAL_MARKER)
    const steps = await pool!.query<{ id: string; ordinal: number; status: string }>(
      `SELECT "id", "ordinal", "status" FROM "agent_steps" WHERE "turnId" = $1 AND "sessionId" = $2 ORDER BY "ordinal"`, [ids.turnId, ids.sessionId],
    )
    expect(steps.rows).toHaveLength(3)
    expect(steps.rows[0]).toMatchObject({ ordinal: 0, status: "completed" })
    expect(steps.rows[1]).toMatchObject({ ordinal: 1, status: "waiting_for_tool" })
    expect(steps.rows[2]).toMatchObject({ ordinal: 2, status: "completed" })

    const persistedWait = await pool!.query<{ status: string; consumedAt: Date | null; result: unknown }>(
      `SELECT "status", "consumedAt", "result" FROM "agent_wait_conditions" WHERE "id" = $1`, [wait.rows[0]!.id],
    )
    expect(persistedWait.rows[0]?.status).toBe("ready")
    expect(persistedWait.rows[0]?.consumedAt).toBeInstanceOf(Date)
    expect(JSON.stringify(persistedWait.rows[0]?.result)).toContain(RESULT_MARKER)
    const childAfterResume = await pool!.query<{ status: string; attemptCount: number; result: unknown }>(
      `SELECT "status", "attemptCount", "result" FROM "sub_agent_tasks" WHERE "id" = $1`, [childTaskId],
    )
    expect(childAfterResume.rows[0]).toMatchObject({ status: "completed", attemptCount: 1, result: { proof: RESULT_MARKER } })
    const childCount = await pool!.query<{ count: string }>(
      `SELECT COUNT(*)::text AS "count" FROM "sub_agent_tasks" WHERE "turnId" = $1 AND "parentTaskId" = $2`,
      [ids.turnId, rootBeforeRestart.rows[0]?.rootTaskId],
    )
    expect(childCount.rows[0]?.count).toBe("1")
    const resumedEvents = await pool!.query<{ count: string }>(
      `SELECT COUNT(*)::text AS "count" FROM "agent_events" WHERE "sessionId" = $1 AND "idempotencyKey" = $2`,
      [ids.sessionId, `agent-wait:${wait.rows[0]!.id}:resumed`],
    )
    expect(resumedEvents.rows[0]?.count).toBe("1")

    const completedSnapshot = {
      leaseVersion: resumed.rows[0]?.leaseVersion,
      stepCount: steps.rows.length,
      childAttemptCount: childAfterResume.rows[0]?.attemptCount,
      parentToolCalls: parentToolCalls.rows.map(row => row.content.toolName),
      finalMessageCount: finalItems.rows.length,
      finalMessage: finalItems.rows[0]?.content,
      resumedEventCount: resumedEvents.rows[0]?.count,
    }
    // Observe a bounded post-completion settling window for delayed duplicate
    // work; this does not claim to exercise repeated wait consumption.
    await new Promise(resolve => setTimeout(resolve, 250))
    const stable = await pool!.query<{
      leaseVersion: number
      stepCount: number
      childAttemptCount: number | null
      parentToolCalls: string[]
      finalMessageCount: number
      finalMessage: unknown
      resumedEventCount: string
    }>(
      `SELECT turn."leaseVersion",
         (SELECT COUNT(*)::int FROM "agent_steps" WHERE "turnId" = turn."id" AND "sessionId" = turn."sessionId") AS "stepCount",
         (SELECT task."attemptCount" FROM "sub_agent_tasks" AS task WHERE task."id" = $2 AND task."turnId" = turn."id") AS "childAttemptCount",
         (SELECT COALESCE(json_agg(item."content"->>'toolName' ORDER BY step."ordinal", item."createdAt", item."id"), '[]'::json)
          FROM "agent_items" AS item JOIN "agent_steps" AS step ON step."id" = item."stepId" AND step."turnId" = item."turnId"
          WHERE item."turnId" = turn."id" AND item."sessionId" = turn."sessionId" AND item."type" = 'tool_call') AS "parentToolCalls",
         (SELECT COUNT(*)::int FROM "agent_items" WHERE "turnId" = turn."id" AND "sessionId" = turn."sessionId" AND "type" = 'agent_message') AS "finalMessageCount",
         (SELECT "content" FROM "agent_items" WHERE "turnId" = turn."id" AND "sessionId" = turn."sessionId" AND "type" = 'agent_message' LIMIT 1) AS "finalMessage",
         (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId" = turn."sessionId" AND "idempotencyKey" = $3) AS "resumedEventCount"
       FROM "agent_turns" AS turn WHERE turn."id" = $1`,
      [ids.turnId, childTaskId, `agent-wait:${wait.rows[0]!.id}:resumed`],
    )
    expect(stable.rows[0]).toEqual(completedSnapshot)

    workerTwo.stdin?.write("shutdown\n")
    await waitForLine(workerTwo, "SHUTDOWN_STAGE bootstrap_close:complete", 10_000)
    await waitForExit(workerTwo, { stage: "worker2-after-shutdown", pid: workerTwo.pid })
    expect(workerTwo.exitCode).toBe(0)
    expect(workerTwo.signalCode).toBeNull()
  }, 60_000)

  it("recovers an active Turn cleanly and promotes pending follow-ups FIFO into one successor at a time", async () => {
    const suffix = randomUUID()
    const followUps: FixtureFollowUp[] = [1, 2, 3].map(index => ({
      clientMessageId: `active-follow-up:${suffix}:${index}`,
      text: `Durable active-Turn follow-up ${index} ${suffix}`,
    }))
    const followUpIds: FixtureIds = {
      suffix,
      userId: ids.userId,
      sessionId: `active-follow-up-session-${suffix}`,
      turnId: `active-follow-up-pending-${suffix}`,
      followUps,
    }
    await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, 'Recover an active Turn before processing accepted follow-ups', 'running', 'test', CURRENT_TIMESTAMP)`, [followUpIds.sessionId, followUpIds.userId])
    fixtureSessionIds.add(followUpIds.sessionId)

    commandAcceptance = startWorker("accept-message", followUpIds)
    const startedLine = await waitForLine(commandAcceptance, "COMMAND_ACCEPTED ")
    await waitForExit(commandAcceptance, { stage: "active-follow-up-start-turn", pid: commandAcceptance.pid })
    expect(commandAcceptance.exitCode).toBe(0)
    const started = parseCommandAcceptance(startedLine)
    expect(started.accepted.disposition).toBe("started")
    expect(started.duplicate).toMatchObject({ inputId: started.accepted.inputId, disposition: "duplicate", originalDisposition: "started" })
    followUpIds.turnId = started.accepted.turnId
    turnFixtureIds.add(followUpIds.turnId)

    workerOne = startWorker("park-active-follow-up", followUpIds)
    await waitForLine(workerOne, "FIRST_PROVIDER_ACTIVE")
    const active = await pool!.query<{
      status: string; leaseOwnerId: string | null; rootTaskId: string | null; rootStatus: string | null
      rootLeaseOwner: string | null; stepStatus: string | null; consumedInputIds: string[] | null
    }>(
      `SELECT turn."status", turn."leaseOwnerId", turn."rootTaskId", root."status" AS "rootStatus", root."leaseOwner" AS "rootLeaseOwner",
         step."status" AS "stepStatus", step."consumedInputIds"
       FROM "agent_turns" AS turn
       JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."turnId" = turn."id"
       JOIN "agent_steps" AS step ON step."turnId" = turn."id" AND step."taskId" = root."id"
       WHERE turn."id" = $1 ORDER BY step."ordinal" DESC LIMIT 1`, [followUpIds.turnId],
    )
    expect(active.rows[0]).toMatchObject({ status: "in_progress", rootStatus: "running", stepStatus: "streaming" })
    expect(active.rows[0]?.leaseOwnerId).toBeTruthy()
    expect(active.rows[0]?.rootTaskId).toBeTruthy()
    expect(active.rows[0]?.rootLeaseOwner).toBe(active.rows[0]?.leaseOwnerId)
    expect(active.rows[0]?.consumedInputIds).toContain(started.accepted.inputId)

    const acceptedInputs: CommandAcceptanceResult[] = []
    for (const followUp of followUps) {
      commandAcceptance = startWorker("accept-active-follow-up", { ...followUpIds, followUpCommand: followUp })
      const acceptedLine = await waitForLine(commandAcceptance, "COMMAND_ACCEPTED ")
      await waitForExit(commandAcceptance, { stage: `accepted-${followUp.clientMessageId}`, pid: commandAcceptance.pid })
      expect(commandAcceptance.exitCode).toBe(0)
      const acceptance = parseCommandAcceptance(acceptedLine)
      expect(acceptance.accepted.disposition).toBe("queued_follow_up")
      expect(acceptance.duplicate).toMatchObject({
        inputId: acceptance.accepted.inputId, turnId: followUpIds.turnId,
        disposition: "duplicate", originalDisposition: "queued_follow_up",
      })
      acceptedInputs.push(acceptance.accepted)
    }
    const acceptedBeforeRestart = await pool!.query<{
      id: string; targetTurnId: string; userId: string; status: string; delivery: string; consumedByStepId: string | null
    }>(`SELECT "id", "targetTurnId", "userId", "status", "delivery", "consumedByStepId"
        FROM "agent_inputs" WHERE "id" = ANY($1::text[]) ORDER BY "acceptedSequence", "id"`,
    [acceptedInputs.map(input => input.inputId)])
    expect(acceptedBeforeRestart.rows.map(row => row.id)).toEqual(acceptedInputs.map(input => input.inputId))
    expect(acceptedBeforeRestart.rows).toEqual(acceptedInputs.map(input => expect.objectContaining({
      targetTurnId: followUpIds.turnId, userId: followUpIds.userId, status: "accepted", delivery: "follow_up", consumedByStepId: null,
    })))
    expect(acceptedInputs.every(input => !active.rows[0]?.consumedInputIds?.includes(input.inputId))).toBe(true)

    const foreignUserId = `active-follow-up-foreign-user-${suffix}`
    const foreignSessionId = `active-follow-up-foreign-session-${suffix}`
    auxiliaryUserIds.add(foreignUserId)
    fixtureSessionIds.add(foreignSessionId)
    await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [foreignUserId, `${foreignUserId}@example.invalid`])
    await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, 'Foreign session follow-up fixture', 'running', 'test', CURRENT_TIMESTAMP)`, [foreignSessionId, followUpIds.userId])
    const foreignInputSequence = await pool!.query<{ sequence: string }>(
      `SELECT (COALESCE(MAX("acceptedSequence"), 0) + 100)::text AS "sequence" FROM "agent_inputs" WHERE "sessionId" = $1`, [followUpIds.sessionId],
    )
    const foreignInputSequenceStart = BigInt(foreignInputSequence.rows[0]?.sequence ?? "100")
    const foreignInputs = [
      { id: `foreign-user-input-${suffix}`, sessionId: followUpIds.sessionId, userId: foreignUserId, clientMessageId: `foreign-user:${suffix}`, text: "Foreign user must not gate this Turn" },
      { id: `foreign-session-input-${suffix}`, sessionId: foreignSessionId, userId: followUpIds.userId, clientMessageId: `foreign-session:${suffix}`, text: "Foreign session must not gate this Turn" },
    ]
    for (const [index, foreign] of foreignInputs.entries()) {
      await pool!.query(`INSERT INTO "agent_inputs" ("id", "sessionId", "targetTurnId", "userId", "clientMessageId", "delivery", "status", "content", "acceptedSequence")
        VALUES ($1, $2, $3, $4, $5, 'follow_up', 'accepted', $6::jsonb, $7)`, [
        foreign.id, foreign.sessionId, followUpIds.turnId, foreign.userId, foreign.clientMessageId,
        JSON.stringify([{ type: "text", text: foreign.text }]), (foreignInputSequenceStart + BigInt(index)).toString(),
      ])
    }

    if (!workerOne.pid) throw new Error("Active Worker 1 has no PID at the restart boundary")
    const workerOnePid = workerOne.pid
    const killContext: ExitWaitContext = { stage: "active-worker1-after-SIGKILL", pid: workerOnePid, requestedSignal: "SIGKILL" }
    const killed = waitForExit(workerOne, killContext)
    killContext.signalAccepted = workerOne.kill("SIGKILL")
    await killed
    expect(killContext.signalAccepted, exitWaitDiagnostics(workerOne, killContext)).toBe(true)
    expect({ pid: workerOne.pid, killed: workerOne.killed, exitCode: workerOne.exitCode, signalCode: workerOne.signalCode })
      .toEqual({ pid: workerOnePid, killed: true, exitCode: null, signalCode: "SIGKILL" })
    await pool!.query(`UPDATE "agent_turns" SET "leaseExpiresAt" = CURRENT_TIMESTAMP - INTERVAL '1 second'
      WHERE "id" = $1 AND "status" = 'in_progress' AND "leaseOwnerId" = $2`, [followUpIds.turnId, active.rows[0]?.leaseOwnerId])
    await pool!.query(`UPDATE "sub_agent_tasks" SET "leaseExpiresAt" = CURRENT_TIMESTAMP - INTERVAL '1 second'
      WHERE "id" = $1 AND "status" = 'running' AND "leaseOwner" = $2`, [active.rows[0]?.rootTaskId, active.rows[0]?.leaseOwnerId])

    workerTwo = startWorker("resume-active-follow-up", followUpIds)
    expect(workerTwo.pid).not.toBe(workerOnePid)
    await waitForLine(workerTwo, "ACTIVE_TURN_CONTEXT_CLEAN")
    await waitForLine(workerTwo, "ACTIVE_FINAL_CONTEXT_CLEAN")
    await turnQueue!.pause()
    turnQueuePaused = true
    workerTwo.stdin?.write("release-active-final\n")
    await waitForTurnStatus(pool!, followUpIds.turnId, "completed", 20_000, workerTwo)

    const oldTurnSteps = await pool!.query<{ consumedInputIds: string[] }>(
      `SELECT "consumedInputIds" FROM "agent_steps" WHERE "turnId" = $1 ORDER BY "ordinal"`, [followUpIds.turnId],
    )
    const oldTurnConsumed = oldTurnSteps.rows.flatMap(row => row.consumedInputIds ?? [])
    expect(acceptedInputs.every(input => !oldTurnConsumed.includes(input.inputId))).toBe(true)
    const promoted = await pool!.query<{ id: string; targetTurnId: string; status: string; consumedByStepId: string | null }>(
      `SELECT "id", "targetTurnId", "status", "consumedByStepId" FROM "agent_inputs" WHERE "id" = ANY($1::text[]) ORDER BY "acceptedSequence", "id"`,
      [acceptedInputs.map(input => input.inputId)],
    )
    expect(promoted.rows).toHaveLength(3)
    const firstSuccessorId = promoted.rows[0]?.targetTurnId
    if (!firstSuccessorId || firstSuccessorId === followUpIds.turnId) throw new Error("Oldest follow-up was not promoted to a successor")
    turnFixtureIds.add(firstSuccessorId)
    expect(promoted.rows.map(row => row.id)).toEqual(acceptedInputs.map(input => input.inputId))
    expect(promoted.rows.map(row => row.targetTurnId)).toEqual([firstSuccessorId, followUpIds.turnId, followUpIds.turnId])
    expect(promoted.rows.map(row => row.status)).toEqual(["accepted", "accepted", "accepted"])
    expect(promoted.rows.every(row => row.consumedByStepId === null)).toBe(true)

    const initialSuccessors = await pool!.query<{ id: string; status: string; source: string }>(
      `SELECT "id", "status", "source" FROM "agent_turns" WHERE "sessionId" = $1 ORDER BY "createdAt", "id"`, [followUpIds.sessionId],
    )
    expect(initialSuccessors.rows).toHaveLength(2)
    expect(initialSuccessors.rows.find(turn => turn.id === followUpIds.turnId)).toMatchObject({ status: "completed" })
    expect(initialSuccessors.rows.find(turn => turn.id === firstSuccessorId)).toMatchObject({ status: "queued", source: "user" })
    const firstDispatch = await pool!.query<{ id: string; aggregateId: string; attemptCount: number; publishedAt: Date | null; payload: unknown }>(
      `SELECT "id", "aggregateId", "attemptCount", "publishedAt", "payload"
       FROM "agent_outbox" WHERE "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $1`,
      [`turn-dispatch:${firstSuccessorId}`],
    )
    expect(firstDispatch.rows).toHaveLength(1)
    expect(firstDispatch.rows[0]).toMatchObject({ aggregateId: followUpIds.sessionId, payload: {
      turnId: firstSuccessorId, sessionId: followUpIds.sessionId, ownerId: `web:${firstSuccessorId}`,
    } })
    const untouchedForeign = await pool!.query<{ id: string; sessionId: string; userId: string; targetTurnId: string; status: string }>(
      `SELECT "id", "sessionId", "userId", "targetTurnId", "status" FROM "agent_inputs" WHERE "id" = ANY($1::text[]) ORDER BY "id"`,
      [foreignInputs.map(input => input.id)],
    )
    expect(untouchedForeign.rows).toEqual([
      expect.objectContaining({ id: foreignInputs[1]!.id, sessionId: foreignSessionId, userId: followUpIds.userId, targetTurnId: followUpIds.turnId, status: "accepted" }),
      expect.objectContaining({ id: foreignInputs[0]!.id, sessionId: followUpIds.sessionId, userId: foreignUserId, targetTurnId: followUpIds.turnId, status: "accepted" }),
    ])

    commandAcceptance = startWorker("replay-active-terminal", followUpIds)
    await waitForLine(commandAcceptance, "TERMINAL_REPLAY_OK")
    await waitForExit(commandAcceptance, { stage: "active-follow-up-terminal-replay", pid: commandAcceptance.pid })
    expect(commandAcceptance.exitCode).toBe(0)
    const terminalReplayState = await pool!.query<{ turnCount: string; dispatchCount: string; completedEventCount: string }>(
      `SELECT (SELECT COUNT(*)::text FROM "agent_turns" WHERE "sessionId" = $1) AS "turnCount",
         (SELECT COUNT(*)::text FROM "agent_outbox" WHERE "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $2) AS "dispatchCount",
         (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $3 AND "idempotencyKey" = $4) AS "completedEventCount"`,
      [followUpIds.sessionId, `turn-dispatch:${firstSuccessorId}`, followUpIds.turnId, `turn:${followUpIds.turnId}:event:turn-completed`],
    )
    expect(terminalReplayState.rows[0]).toEqual({ turnCount: "2", dispatchCount: "1", completedEventCount: "1" })

    const { recoverTurnQueue } = await import("../runtime/turns/recovery-scanner.js")
    await recoverTurnQueue(pool!, turnQueue!, `fixture-follow-up-recovery-${suffix}`)
    await recoverTurnQueue(pool!, turnQueue!, `fixture-follow-up-recovery-replay-${suffix}`)
    const firstWakeup = await waitForWakeupDispatch(pool!, turnQueue!, { ...followUpIds, turnId: firstSuccessorId }, turnJobKey!)
    expect(firstWakeup.dispatchBeforeRestart.rows).toHaveLength(1)
    expect(firstWakeup.dispatchBeforeRestart.rows[0]).toMatchObject({ attemptCount: 1, publishedAt: expect.any(Date) })
    expect(firstWakeup.wakeupJob?.id).toBe(turnJobKey!(firstSuccessorId, 0))
    const firstGenerationJobs = await Promise.all([0, 1, 2].map(generation => turnQueue!.getJob(turnJobKey!(firstSuccessorId, generation))))
    expect(firstGenerationJobs.filter(Boolean)).toHaveLength(1)
    const afterDispatchRecovery = await pool!.query<{ turnCount: string; dispatchCount: string }>(
      `SELECT (SELECT COUNT(*)::text FROM "agent_turns" WHERE "sessionId" = $1) AS "turnCount",
         (SELECT COUNT(*)::text FROM "agent_outbox" WHERE "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $2) AS "dispatchCount"`,
      [followUpIds.sessionId, `turn-dispatch:${firstSuccessorId}`],
    )
    expect(afterDispatchRecovery.rows[0]).toEqual({ turnCount: "2", dispatchCount: "1" })

    await turnQueue!.resume()
    turnQueuePaused = false
    expect(await turnQueue!.isPaused()).toBe(false)
    let activeSuccessorId = firstSuccessorId
    for (let index = 0; index < acceptedInputs.length; index += 1) {
      await waitForSuccessorProvider(pool!, turnQueue!, workerTwo, activeSuccessorId, index + 1, turnJobKey!(activeSuccessorId, 0))
      await turnQueue!.pause()
      turnQueuePaused = true
      workerTwo.stdin?.write(`release-successor-${index + 1}\n`)
      await waitForTurnStatus(pool!, activeSuccessorId, "completed", 20_000, workerTwo)

      const consumedInput = acceptedInputs[index]!
      const consumed = await pool!.query<{ status: string; consumedByStepId: string | null; targetTurnId: string }>(
        `SELECT "status", "consumedByStepId", "targetTurnId" FROM "agent_inputs" WHERE "id" = $1`, [consumedInput.inputId],
      )
      expect(consumed.rows[0]).toMatchObject({ status: "consumed", targetTurnId: activeSuccessorId })
      expect(consumed.rows[0]?.consumedByStepId).toBeTruthy()
      const claimingSteps = await pool!.query<{ id: string; consumedInputIds: string[] }>(
        `SELECT "id", "consumedInputIds" FROM "agent_steps" WHERE "turnId" = $1 ORDER BY "ordinal"`, [activeSuccessorId],
      )
      const claimingStepsForInput = claimingSteps.rows.filter(step => (step.consumedInputIds ?? []).includes(consumedInput.inputId))
      const claimCount = claimingSteps.rows.reduce((total, step) => total + (step.consumedInputIds ?? []).filter(inputId => inputId === consumedInput.inputId).length, 0)
      expect(claimCount).toBe(1)
      expect(claimingStepsForInput).toHaveLength(1)
      expect(consumed.rows[0]?.consumedByStepId).toBe(claimingStepsForInput[0]?.id)
      const currentDispatch = await pool!.query<{ count: string }>(
        `SELECT COUNT(*)::text AS "count" FROM "agent_outbox" WHERE "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $1`,
        [`turn-dispatch:${activeSuccessorId}`],
      )
      expect(currentDispatch.rows[0]?.count).toBe("1")

      const nextInput = acceptedInputs[index + 1]
      if (nextInput) {
        const next = await pool!.query<{ targetTurnId: string; status: string }>(
          `SELECT "targetTurnId", "status" FROM "agent_inputs" WHERE "id" = $1`, [nextInput.inputId],
        )
        const nextSuccessorId = next.rows[0]?.targetTurnId
        if (!nextSuccessorId || nextSuccessorId === followUpIds.turnId || nextSuccessorId === activeSuccessorId) {
          throw new Error(`Next FIFO follow-up ${nextInput.inputId} was not assigned its own successor`)
        }
        turnFixtureIds.add(nextSuccessorId)
        expect(next.rows[0]).toMatchObject({ status: "accepted", targetTurnId: nextSuccessorId })
        const successorRow = await pool!.query<{ status: string; count: string }>(
          `SELECT turn."status", (SELECT COUNT(*)::text FROM "agent_turns" WHERE "sessionId" = turn."sessionId" AND "status" = 'queued') AS "count"
           FROM "agent_turns" AS turn WHERE turn."id" = $1 AND turn."sessionId" = $2`, [nextSuccessorId, followUpIds.sessionId],
        )
        expect(successorRow.rows[0]).toMatchObject({ status: "queued", count: "1" })
        const remaining = await pool!.query<{ id: string; targetTurnId: string; status: string }>(
          `SELECT "id", "targetTurnId", "status" FROM "agent_inputs" WHERE "id" = ANY($1::text[]) ORDER BY "acceptedSequence", "id"`,
          [acceptedInputs.slice(index + 1).map(input => input.inputId)],
        )
        expect(remaining.rows[0]).toMatchObject({ id: nextInput.inputId, targetTurnId: nextSuccessorId, status: "accepted" })
        expect(remaining.rows.slice(1).map(row => row.targetTurnId)).toEqual(remaining.rows.slice(1).map(() => followUpIds.turnId))
        await recoverTurnQueue(pool!, turnQueue!, `fixture-follow-up-recovery-${suffix}-${index}`)
        await recoverTurnQueue(pool!, turnQueue!, `fixture-follow-up-recovery-replay-${suffix}-${index}`)
        const nextWakeup = await waitForWakeupDispatch(pool!, turnQueue!, { ...followUpIds, turnId: nextSuccessorId }, turnJobKey!)
        expect(nextWakeup.dispatchBeforeRestart.rows).toHaveLength(1)
        expect(nextWakeup.dispatchBeforeRestart.rows[0]).toMatchObject({ attemptCount: 1, publishedAt: expect.any(Date) })
        const nextGenerationJobs = await Promise.all([0, 1, 2].map(generation => turnQueue!.getJob(turnJobKey!(nextSuccessorId, generation))))
        expect(nextGenerationJobs.filter(Boolean)).toHaveLength(1)
        activeSuccessorId = nextSuccessorId
        await turnQueue!.resume()
        turnQueuePaused = false
      }
    }

    const finalInputs = await pool!.query<{ id: string; status: string; targetTurnId: string; consumedByStepId: string | null }>(
      `SELECT "id", "status", "targetTurnId", "consumedByStepId" FROM "agent_inputs" WHERE "id" = ANY($1::text[]) ORDER BY "acceptedSequence", "id"`,
      [acceptedInputs.map(input => input.inputId)],
    )
    expect(finalInputs.rows).toHaveLength(3)
    expect(finalInputs.rows.map(input => input.status)).toEqual(["consumed", "consumed", "consumed"])
    expect(finalInputs.rows.map(input => input.targetTurnId)).not.toContain(followUpIds.turnId)
    expect(finalInputs.rows.every(input => Boolean(input.consumedByStepId))).toBe(true)
    const completedSession = await pool!.query<{ turnCount: string; queuedCount: string; completedCount: string }>(
      `SELECT COUNT(*)::text AS "turnCount", COUNT(*) FILTER (WHERE "status" = 'queued')::text AS "queuedCount",
         COUNT(*) FILTER (WHERE "status" = 'completed')::text AS "completedCount" FROM "agent_turns" WHERE "sessionId" = $1`,
      [followUpIds.sessionId],
    )
    expect(completedSession.rows[0]).toEqual({ turnCount: "4", queuedCount: "0", completedCount: "4" })
    const finalForeign = await pool!.query<{ id: string; targetTurnId: string; status: string }>(
      `SELECT "id", "targetTurnId", "status" FROM "agent_inputs" WHERE "id" = ANY($1::text[]) ORDER BY "id"`,
      [foreignInputs.map(input => input.id)],
    )
    expect(finalForeign.rows.every(input => input.targetTurnId === followUpIds.turnId && input.status === "accepted")).toBe(true)

    workerTwo.stdin?.write("shutdown\n")
    await waitForLine(workerTwo, "SHUTDOWN_STAGE bootstrap_close:complete", 10_000)
    await waitForExit(workerTwo, { stage: "active-follow-up-worker2-after-shutdown", pid: workerTwo.pid })
    expect(workerTwo.exitCode).toBe(0)
    if (turnQueuePaused) {
      await turnQueue!.resume()
      turnQueuePaused = false
    }
    await pool!.query(`DELETE FROM "agent_sessions" WHERE "id" = ANY($1::text[])`, [[followUpIds.sessionId, foreignSessionId]])
    await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [foreignUserId])
  }, 60_000)

  it("starts a successor when terminal commit owns the Session lock before follow-up acceptance", async () => {
    const suffix = randomUUID()
    const raceIds: FixtureIds = {
      suffix,
      userId: ids.userId,
      sessionId: `terminal-follow-up-race-session-${suffix}`,
      turnId: `terminal-follow-up-race-pending-${suffix}`,
    }
    fixtureSessionIds.add(raceIds.sessionId)
    await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
      VALUES ($1, $2, 'Resume and report persisted child result', 'running', 'test', CURRENT_TIMESTAMP)`, [raceIds.sessionId, raceIds.userId])

    commandAcceptance = startWorker("accept-message", raceIds)
    const startedLine = await waitForLine(commandAcceptance, "COMMAND_ACCEPTED ")
    await waitForExit(commandAcceptance, { stage: "terminal-race-start-turn", pid: commandAcceptance.pid })
    expect(commandAcceptance.exitCode).toBe(0)
    const started = parseCommandAcceptance(startedLine)
    expect(started.accepted.disposition).toBe("started")
    raceIds.turnId = started.accepted.turnId
    turnFixtureIds.add(raceIds.turnId)

    workerOne = startWorker("park-active-follow-up", raceIds)
    await waitForLine(workerOne, "FIRST_PROVIDER_ACTIVE")
    workerOne.stdin?.write("release-first-provider\n")
    await waitForLine(workerOne, "FINAL_PROVIDER_ACTIVE")
    const active = await pool!.query<{ rootTaskId: string | null }>(`SELECT "rootTaskId" FROM "agent_turns" WHERE "id" = $1`, [raceIds.turnId])
    if (!active.rows[0]?.rootTaskId) throw new Error(`Turn ${raceIds.turnId} has no root task`)

    const rootLock = await pool!.connect()
    let lockTransactionOpen = false
    try {
      await rootLock.query("BEGIN")
      lockTransactionOpen = true
      const lockedRoot = await rootLock.query(`SELECT "id" FROM "sub_agent_tasks" WHERE "id" = $1 FOR UPDATE`, [active.rows[0].rootTaskId])
      expect(lockedRoot.rows).toHaveLength(1)
      workerOne.stdin?.write("release-pending-follow-up-provider\n")
      await waitForLockWait(pool!, `SELECT "id", "status", "leaseOwner"`)

      expect(await turnQueue!.isPaused()).toBe(false)
      await turnQueue!.pause()
      turnQueuePaused = true
      expect(await turnQueue!.isPaused()).toBe(true)

      commandAcceptance = startWorker("accept-active-follow-up", raceIds)
      await waitForLockWait(pool!, `AND "status" NOT IN ('aborted', 'archived')`)
      await rootLock.query("COMMIT")
      lockTransactionOpen = false

      await waitForTurnStatus(pool!, raceIds.turnId, "completed", 20_000, workerOne)
      const oldTerminalReceipt = await pool!.query<{
        finalResponse: string | null; completedEventCount: string; finalItemCount: string
      }>(`SELECT turn."finalResponse"::text AS "finalResponse",
          (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id" AND event."idempotencyKey" = $2) AS "completedEventCount",
          (SELECT COUNT(*)::text FROM "agent_items" AS item WHERE item."sessionId" = turn."sessionId" AND item."turnId" = turn."id" AND item."type" = 'agent_message') AS "finalItemCount"
        FROM "agent_turns" AS turn WHERE turn."id" = $1`,
      [raceIds.turnId, `turn:${raceIds.turnId}:event:turn-completed`])
      expect(oldTerminalReceipt.rows[0]).toMatchObject({ completedEventCount: "1", finalItemCount: "1" })
      expect(oldTerminalReceipt.rows[0]?.finalResponse).toContain(FINAL_MARKER)

      const acceptedLine = await waitForLine(commandAcceptance, "COMMAND_ACCEPTED ")
      await waitForExit(commandAcceptance, { stage: "terminal-race-follow-up-acceptance", pid: commandAcceptance.pid })
      expect(commandAcceptance.exitCode).toBe(0)
      const accepted = parseCommandAcceptance(acceptedLine)
      turnFixtureIds.add(accepted.accepted.turnId)
      expect(accepted.accepted.disposition).toBe("started")
      expect(accepted.accepted.turnId).not.toBe(raceIds.turnId)
      expect(accepted.duplicate).toMatchObject({
        inputId: accepted.accepted.inputId,
        turnId: accepted.accepted.turnId,
        disposition: "duplicate",
        originalDisposition: "started",
      })

      const successor = await pool!.query<{
        sessionStatus: string; oldTurnStatus: string; successorStatus: string; targetTurnId: string; delivery: string; inputStatus: string
      }>(`SELECT session."status" AS "sessionStatus", oldTurn."status" AS "oldTurnStatus", successor."status" AS "successorStatus",
          input."targetTurnId", input."delivery", input."status" AS "inputStatus"
        FROM "agent_inputs" AS input
        JOIN "agent_sessions" AS session ON session."id" = input."sessionId"
        JOIN "agent_turns" AS oldTurn ON oldTurn."id" = $2 AND oldTurn."sessionId" = input."sessionId"
        JOIN "agent_turns" AS successor ON successor."id" = input."targetTurnId" AND successor."sessionId" = input."sessionId"
        WHERE input."id" = $1`, [accepted.accepted.inputId, raceIds.turnId])
      expect(successor.rows[0]).toMatchObject({
        sessionStatus: "running",
        oldTurnStatus: "completed",
        successorStatus: "queued",
        targetTurnId: accepted.accepted.turnId,
        delivery: "follow_up",
        inputStatus: "accepted",
      })

      workerOne.stdin?.write("shutdown\n")
      await waitForLine(workerOne, "SHUTDOWN_STAGE bootstrap_close:complete", 10_000)
      await waitForExit(workerOne, { stage: "terminal-race-worker-shutdown", pid: workerOne.pid })
      expect(workerOne.exitCode).toBe(0)
    } finally {
      if (lockTransactionOpen) await rootLock.query("ROLLBACK").catch(() => undefined)
      rootLock.release()
      const cleanupFailures: CleanupFailureDiagnostic[] = []
      for (const child of [commandAcceptance, workerOne]) {
        if (!child || workerHasExited(child)) continue
        try {
          const cleanupFailure = await stopWorkerForCleanup(child)
          if (cleanupFailure) cleanupFailures.push(cleanupFailure)
        } catch {
          cleanupFailures.push("terminal_race_worker_cleanup_failed")
        }
      }
      try {
        const sessionTurns = await pool!.query<{ id: string }>(`SELECT "id" FROM "agent_turns" WHERE "sessionId" = $1`, [raceIds.sessionId])
        for (const turn of sessionTurns.rows) turnFixtureIds.add(turn.id)
      } catch {
        cleanupFailures.push("terminal_race_turn_discovery_failed")
      }
      const workersStopped = [commandAcceptance, workerOne, workerTwo].every(child => !child || workerHasExited(child))
      if (turnQueuePaused && turnQueue) {
        if (workersStopped) {
          try {
            await turnQueue.resume()
            turnQueuePaused = false
          } catch {
            cleanupFailures.push("terminal_race_turn_queue_resume_failed")
          }
        } else cleanupFailures.push("terminal_race_turn_queue_still_paused_child_alive")
      }
      if (cleanupFailures.length > 0) throw new Error(cleanupFailures.join("\n"))
    }
    try {
      await pool!.query(`DELETE FROM "agent_sessions" WHERE "id" = $1`, [raceIds.sessionId])
    } catch {
      throw new Error("terminal_race_fixture_session_cleanup_failed")
    }
  }, 60_000)

  it("repairs a published legacy Turn dispatch and rearms one deterministic retry generation", async () => {
    const suffix = randomUUID()
    const sessionId = `legacy-recovery-session-${suffix}`
    const turnId = `legacy-recovery-turn-${suffix}`
    const dispatchId = `legacy-recovery-dispatch-${suffix}`
    const foreignUserId = `legacy-recovery-foreign-user-${suffix}`
    const foreignTurnId = `legacy-recovery-foreign-turn-${suffix}`
    const foreignIdempotencyKey = `turn-dispatch:${foreignTurnId}`
    const idempotencyKey = `turn-dispatch:${turnId}`
    const legacyPayload = { turnId, sessionId, ownerId: "legacy-owner" }
    const foreignPayload = { turnId: foreignTurnId, sessionId, ownerId: "foreign-owner" }
    const publishedAt = new Date(Date.now() - 120_000)
    const recoveredAt = new Date()
    const retryGeneration = 5
    const retryJobId = turnJobKey!(turnId, retryGeneration)
    const generationJobIds = Array.from({ length: retryGeneration + 1 }, (_, generation) => turnJobKey!(turnId, generation))
    const recoveryQueue = new Queue(`agent-turn-recovery-${suffix}`, { connection: redis!, skipVersionCheck: true })
    const recovery = await import("../runtime/turns/recovery-scanner.js")
    fixtureSessionIds.add(sessionId)
    auxiliaryUserIds.add(foreignUserId)

    try {
      await recoveryQueue.waitUntilReady()
      await pool!.query(
        `INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
         VALUES ($1, $2, 'Repair a published legacy dispatch', 'running', 'test', CURRENT_TIMESTAMP)`,
        [sessionId, ids.userId],
      )
      await pool!.query(
        `INSERT INTO "agent_turns" (
           "id", "sessionId", "userId", "status", "source", "input",
           "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot",
           "leaseOwnerId", "leaseStartedAt", "leaseExpiresAt", "leaseVersion", "updatedAt"
         ) VALUES ($1, $2, $3, 'in_progress', 'system', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
           'expired-legacy-owner', $4, $5, 7, $5)`,
        [turnId, sessionId, ids.userId, new Date(recoveredAt.getTime() - 180_000), new Date(recoveredAt.getTime() - 60_000)],
      )
      await pool!.query(
        `INSERT INTO "agent_outbox" (
           "id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount"
         ) VALUES ($1, 'agent.turn.dispatch', $2, $3, $4::jsonb, $5, 4)`,
        [dispatchId, turnId, idempotencyKey, JSON.stringify(legacyPayload), publishedAt],
      )
      await pool!.query(
        `INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [foreignUserId, `${foreignUserId}@example.invalid`],
      )
      await pool!.query(
        `INSERT INTO "agent_turns" (
           "id", "sessionId", "userId", "status", "source", "input",
           "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "updatedAt"
         ) VALUES ($1, $2, $3, 'completed', 'system', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, CURRENT_TIMESTAMP)`,
        [foreignTurnId, sessionId, foreignUserId],
      )
      await pool!.query(
        `INSERT INTO "agent_outbox" (
           "id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount"
         ) VALUES ($1, 'agent.turn.dispatch', $2, $3, $4::jsonb, $5, 2)`,
        [`${dispatchId}-foreign`, foreignTurnId, foreignIdempotencyKey, JSON.stringify(foreignPayload), publishedAt],
      )

      // Hold every row the repair locks so SKIP LOCKED behavior is exercised deterministically.
      const blocker = await pool!.connect()
      try {
        await blocker.query("BEGIN")
        const locked = await blocker.query(
          `SELECT dispatch."id"
           FROM "agent_sessions" AS session
           JOIN "agent_turns" AS turn ON turn."sessionId" = session."id" AND turn."userId" = session."userId"
           JOIN "agent_outbox" AS dispatch ON dispatch."aggregateId" = turn."id"
           WHERE session."id" = $1 AND turn."id" = $2 AND dispatch."id" = $3
           FOR UPDATE OF session, turn, dispatch`,
          [sessionId, turnId, dispatchId],
        )
        expect(locked.rows).toHaveLength(1)
        await expect(recovery.repairLegacyTurnDispatchAggregates(pool!, 50)).resolves.toBe(0)
        await blocker.query("COMMIT")
      } catch (error: unknown) {
        await blocker.query("ROLLBACK").catch(() => undefined)
        throw error
      } finally {
        blocker.release()
      }

      await expect(recovery.repairLegacyTurnDispatchAggregates(pool!, 50)).resolves.toBe(1)
      const canonicalized = await pool!.query<{
        id: string
        topic: string
        aggregateId: string
        idempotencyKey: string
        payload: unknown
        publishedAt: Date | null
        attemptCount: number
      }>(
        `SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount"
         FROM "agent_outbox" WHERE "idempotencyKey" = $1`,
        [idempotencyKey],
      )
      expect(canonicalized.rows).toHaveLength(1)
      expect(canonicalized.rows[0]).toMatchObject({
        id: dispatchId,
        topic: "agent.turn.dispatch",
        aggregateId: sessionId,
        idempotencyKey,
        payload: legacyPayload,
        attemptCount: 4,
      })
      expect(canonicalized.rows[0]?.publishedAt?.getTime()).toBe(publishedAt.getTime())
      const foreignLineage = await pool!.query<{ aggregateId: string; publishedAt: Date | null; attemptCount: number; payload: unknown }>(
        `SELECT "aggregateId", "publishedAt", "attemptCount", "payload"
         FROM "agent_outbox" WHERE "idempotencyKey" = $1`,
        [foreignIdempotencyKey],
      )
      expect(foreignLineage.rows).toHaveLength(1)
      expect(foreignLineage.rows[0]).toMatchObject({
        aggregateId: foreignTurnId,
        publishedAt,
        attemptCount: 2,
        payload: foreignPayload,
      })
      await expect(recovery.repairLegacyTurnDispatchAggregates(pool!, 50)).resolves.toBe(0)

      const report = await recovery.recoverTurnQueue(pool!, recoveryQueue, "legacy-recovery-owner", recoveredAt)
      expect(report).toMatchObject({ reclaimed: 1, dispatched: 1 })
      const retryJob = await recoveryQueue.getJob(retryJobId)
      expect(retryJob?.id).toBe(retryJobId)
      expect(retryJob?.data).toEqual({ turnId, sessionId, ownerId: "legacy-recovery-owner" })
      expect(retryJob?.opts.attempts).toBe(5)
      const presentGenerations = (await Promise.all(generationJobIds.map(async jobId =>
        (await recoveryQueue.getJob(jobId)) ? jobId : null,
      ))).filter((jobId): jobId is string => jobId !== null)
      expect(presentGenerations).toEqual([retryJobId])

      const rearmed = await pool!.query<{
        id: string
        topic: string
        aggregateId: string
        idempotencyKey: string
        payload: unknown
        publishedAt: Date | null
        attemptCount: number
      }>(
        `SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount"
         FROM "agent_outbox" WHERE "idempotencyKey" = $1`,
        [idempotencyKey],
      )
      expect(rearmed.rows).toHaveLength(1)
      expect(rearmed.rows[0]).toMatchObject({
        id: dispatchId,
        topic: "agent.turn.dispatch",
        aggregateId: sessionId,
        idempotencyKey,
        payload: { turnId, sessionId, ownerId: "legacy-recovery-owner" },
        attemptCount: retryGeneration + 1,
        publishedAt: expect.any(Date),
      })
    } finally {
      for (const jobId of generationJobIds) {
        await recoveryQueue.getJob(jobId).then(job => job?.remove()).catch(() => undefined)
      }
      await recoveryQueue.close()
      await pool!.query(`DELETE FROM "agent_outbox" WHERE "idempotencyKey" = ANY($1::text[])`, [[idempotencyKey, foreignIdempotencyKey]])
      await pool!.query(`DELETE FROM "agent_sessions" WHERE "id" = $1`, [sessionId])
      await pool!.query(`DELETE FROM "User" WHERE "id" = $1`, [foreignUserId])
    }
  }, 20_000)
})

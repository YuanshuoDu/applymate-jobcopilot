import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { Pool } from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION } from "@jobcopilot/shared"
import type { HarnessModelRequest, ModelAdapter, ModelCapabilityProfile } from "@jobcopilot/agent-model"

import { loadCanonicalTurnState } from "../canonical-turn-state.js"
import { executionOwnerFence, type ExecutionOwnerFence } from "../execution-owner.js"
import { PolicyEngine } from "../policy/engine.js"
import { createWorkerToolRuntime } from "../tools/index.js"
import { InMemoryToolLifecycleSink } from "../tools/lifecycle.js"
import { createPgTurnEngineStore } from "../turns/turn-engine-store.js"
import { TurnExecutionEventWriter, executeToolWithItems, publishFinalResponse, type PersistedToolExecutionReceipt } from "../turns/turn-execution-events.js"
import { runTurnExecutionLoop } from "../turns/turn-execution-loop.js"
import type { TurnExecutionOptions, TurnExecutionStore } from "../turns/turn-execution-types.js"
import { checkTaskGraphTerminalVerification } from "../turns/turn-execution-completion-gate.js"
import { buildCognitiveActionAgenda } from "../turns/cognitive-action-agenda.js"
import { buildCognitiveAgendaStepReceipt } from "../turns/cognitive-agenda-progress-delta.js"
import { cognitiveAgendaReceiptIdempotencyKey, COGNITIVE_AGENDA_EVENT_TYPE } from "../turns/cognitive-agenda-receipt.js"
import { commitTurnTerminal } from "../turns/turn-engine-terminal-commit.js"
import { toRepositoryJson } from "../turns/turn-engine-types.js"
import { claimTurnLease, type TurnLease } from "../turns/lease.js"
import { createPgInputClaimStore } from "../context/input-claim-store.js"
import { createCanonicalTurnTerminalGuard } from "../canonical-turn-native-verification-runtime.js"
import { createCanonicalTurnContextBuilder } from "../canonical-turn-context-builder.js"
import { createCanonicalTurnCoordination } from "../canonical-turn-coordination.js"
import { finalizeTurn, serializeFinalResponse } from "../finalizer.js"
import { buildGroundedTaskGraphFinalResponse } from "./task-graph-final-response.js"
import { buildTaskGraphFinalSourceManifest } from "./task-graph-final-source-manifest.js"
import { formatTaskGraphFinalSummary } from "./task-graph-final-summary-format.js"
import { readFinalSponsorshipOmittedCount, readFinalSponsorshipRows, readFinalSponsorshipStatuses } from "./task-graph-final-sponsorship-verification.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "./task-graph-final-summary-binding.js"
import { createPgTaskGraphCommandPort } from "./pg-task-graph-command-port.js"
import type { TaskGraphNativeCommandInput } from "./task-graph-command-port.js"
import { taskGraphItemId } from "./task-graph-snapshot.js"
import { createPgDurableWaitPort } from "./durable-wait-store.js"
import { reconcileDurableWaits } from "./durable-wait-resolver.js"
import { AgentTreeManager } from "./manager.js"
import { PgSubagentTaskStore } from "./pg-store.js"
import { createPgRootTaskStore } from "./root-task-store.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { readPrivateSponsorshipContext, type SponsorshipPrivateContextReadDiagnosticStage } from "./sponsorship-private-context-reader.js"
import { NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA, parseNativeVerificationControl } from "./native-verification-contract.js"
import { parseNativeVerificationPacket } from "./native-verification-packet.js"
import { defaultSubagentPolicy, type PgSubagentPool, type SubagentLease, type SubagentTaskRecord } from "./types.js"
import type { TurnEngineToolExecutor } from "../turns/turn-engine-tool-executor.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const SOURCE_CANARY = "PRIVATE-SOURCING-CANARY: visa sponsorship may be considered for this role."
const MODEL = { provider: "fixture", model: "fixture-model" }

type Fixture = Readonly<{ userId: string; sessionId: string; turnId: string; ownerId: string; jobIds: readonly [string, string];
  unlistedJobId: string; overflowJobIds: readonly [string, string, string, string, string, string]; foreignUserId: string; foreignJobId: string; suffix: string }>
type WaitMode = "all" | "any"
type Scenario = WaitMode | "exact-available" | "exact-unavailable"
type FinalProofSourceMode = "exact" | "canary"

const SPONSORSHIP_SOURCE_STATEMENTS = {
  available: ["For this Backend Engineer role in Ireland, work visa sponsorship is available."],
  unavailable: [
    "For this Backend Engineer role in Ireland, work visa sponsorship is not available.",
    "For this Backend Engineer role in Ireland, work visa sponsorship is unavailable.",
  ],
} as const

// The deterministic Reviewer selects its known sentence; production readback still validates full-description bytes.
function sponsorshipSourceQuoteMatches(quote: string, polarity: "available" | "unavailable"): boolean {
  return SPONSORSHIP_SOURCE_STATEMENTS[polarity].some(statement => quote.includes(statement))
}

function finalProofSourceDescription(polarity: "available" | "unavailable", mode: FinalProofSourceMode): string {
  const statement = SPONSORSHIP_SOURCE_STATEMENTS[polarity][0]!
  return mode === "canary" ? `${statement} PRIVATE-SPONSORSHIP-FINAL-CANARY.` : statement
}

type SponsorshipAuditorFailureDiagnostic = "task_receipt_unavailable"
  | `${"failed" | "retrying" | "other_status"}:${"fixture_packet" | "fixture_source_segment"
    | "verification_execution" | "verification_report" | "other_reason" | "reason_missing"}`

function sponsorshipAuditorFailureDiagnostic(status: string, failureReason: string | null): SponsorshipAuditorFailureDiagnostic {
  const reason = failureReason === "fixture_sponsorship_packet_unavailable" ? "fixture_packet"
    : failureReason === "fixture_sponsorship_source_segment_unavailable" ? "fixture_source_segment"
      : failureReason === "native_verification_execution_failed" ? "verification_execution"
        : failureReason === "native_verification_report_invalid" ? "verification_report"
          : failureReason === null ? "reason_missing" : "other_reason"
  const statusCategory = status === "failed" ? "failed" : status === "retrying" || status === "queued" ? "retrying" : "other_status"
  return `${statusCategory}:${reason}` as SponsorshipAuditorFailureDiagnostic
}

async function readSponsorshipAuditorFailureDiagnostic(pool: Pool, input: Readonly<{
  taskId: string; userId: string; sessionId: string; turnId: string; rootTaskId: string
}>): Promise<SponsorshipAuditorFailureDiagnostic> {
  const result = await pool.query<{ status: string; failureReason: string | null }>(`SELECT task."status", task."failureReason"
    FROM "sub_agent_tasks" AS task
    JOIN "sub_agent_tasks" AS root ON root."id" = task."rootTaskId" AND root."sessionId" = task."sessionId"
      AND root."turnId" = task."turnId" AND root."rootTaskId" = root."id"
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
      AND turn."rootTaskId" = task."rootTaskId"
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = turn."userId"
    WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4
      AND task."parentTaskId" = $4 AND task."role" = 'auditor' AND task."taskType" = 'native_verification'
      AND turn."userId" = $5`, [input.taskId, input.sessionId, input.turnId, input.rootTaskId, input.userId])
  const row = result.rows[0]
  return result.rows.length === 1 && row
    ? sponsorshipAuditorFailureDiagnostic(row.status, row.failureReason)
    : "task_receipt_unavailable"
}

describe("sponsorship PG fixture helpers", () => {
  it("selects closed Reviewer source statements for both unavailable forms", () => {
    const available = SPONSORSHIP_SOURCE_STATEMENTS.available[0]!
    const notAvailable = SPONSORSHIP_SOURCE_STATEMENTS.unavailable[0]!
    const unavailable = SPONSORSHIP_SOURCE_STATEMENTS.unavailable[1]!
    expect(sponsorshipSourceQuoteMatches(available, "available")).toBe(true)
    expect(sponsorshipSourceQuoteMatches(notAvailable, "unavailable")).toBe(true)
    expect(sponsorshipSourceQuoteMatches(unavailable, "unavailable")).toBe(true)
    expect(sponsorshipSourceQuoteMatches(notAvailable, "available")).toBe(false)
    expect(sponsorshipSourceQuoteMatches("For this Data Engineer role in Ireland, work visa sponsorship is available.", "available")).toBe(false)
    expect(sponsorshipSourceQuoteMatches("For this Backend Engineer role in the UK, work visa sponsorship is available.", "available")).toBe(false)
  })

  it("keeps durable Reviewer failure diagnostics inside fixed categories", () => {
    expect(sponsorshipAuditorFailureDiagnostic("failed", "fixture_sponsorship_source_segment_unavailable"))
      .toBe("failed:fixture_source_segment")
    expect(sponsorshipAuditorFailureDiagnostic("retrying", "fixture_sponsorship_packet_unavailable"))
      .toBe("retrying:fixture_packet")
    expect(sponsorshipAuditorFailureDiagnostic("failed", "PRIVATE_SOURCE_DETAIL")).toBe("failed:other_reason")
    expect(sponsorshipAuditorFailureDiagnostic("failed", null)).toBe("failed:reason_missing")
  })
})

function dedicatedDisposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Required private sponsorship context integration has no disposable PostgreSQL URL")
    return null
  }
  let url: URL
  try { url = new URL(value) } catch { throw new Error("Private sponsorship context integration requires the dedicated disposable CI PostgreSQL URL") }
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true" || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1" || url.port !== "5432" || url.username !== "postgres"
    || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search !== "" || url.hash !== ""
    || process.env.DATABASE_URL !== value) {
    throw new Error("Private sponsorship context integration accepts only the required dedicated disposable PostgreSQL service")
  }
  return value
}

const databaseUrl = dedicatedDisposableUrl()
const describeWithDisposablePostgres = databaseUrl ? describe : describe.skip
const fixtures: Fixture[] = []

function fixture(): Fixture {
  const suffix = randomUUID()
  const candidateJobId = (ordinal: number) => {
    const compact = suffix.replaceAll("-", "")
    return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20, 29)}${ordinal.toString(16).padStart(3, "0")}`
  }
  const value: Fixture = {
    userId: `p3-sponsorship-private-user-${suffix}`,
    sessionId: `p3-sponsorship-private-session-${suffix}`,
    turnId: `p3-sponsorship-private-turn-${suffix}`,
    ownerId: `p3-sponsorship-private-owner-${suffix}`,
    jobIds: [candidateJobId(1), candidateJobId(2)], unlistedJobId: candidateJobId(3),
    overflowJobIds: [candidateJobId(4), candidateJobId(5), candidateJobId(6), candidateJobId(7), candidateJobId(8), candidateJobId(9)],
    foreignUserId: `p3-sponsorship-private-foreign-${suffix}`,
    foreignJobId: randomUUID(), suffix,
  }
  fixtures.push(value)
  return value
}

async function seed(pool: Pool, value: Fixture): Promise<void> {
  await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [
    value.userId, `${value.userId}@example.invalid`,
  ])
  await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'Check saved job sponsorship evidence', 'running', 'test', CURRENT_TIMESTAMP)`, [value.sessionId, value.userId])
  await pool.query(`INSERT INTO "agent_turns"
    ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "updatedAt")
    VALUES ($1, $2, $3, 'queued', 'user', $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, CURRENT_TIMESTAMP)`, [
    value.turnId, value.sessionId, value.userId,
    JSON.stringify({ goal: "Check saved job sponsorship evidence" }), JSON.stringify(MODEL),
    JSON.stringify({ version: "policy.v1", rules: [] }), JSON.stringify({ limits: { maxSteps: 12, maxToolCalls: 24 } }),
  ])
  for (let index = 0; index < value.jobIds.length; index += 1) {
    await pool.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "url", "description", "source", "workflowState", "updatedAt")
      VALUES ($1, $2, $3, 'Backend Engineer', 'Dublin', 'saved', $4, $5, 'greenhouse', 'draft', CURRENT_TIMESTAMP)`, [
      value.jobIds[index], value.userId, `Fixture Employer ${index + 1}`, `https://jobs.example.test/role-${index + 1}`, `${SOURCE_CANARY} listing-${index + 1}`,
    ])
  }
}

async function seedFinalProof(pool: Pool, value: Fixture, mode: FinalProofSourceMode): Promise<void> {
  await seed(pool, value)
  await pool.query(`UPDATE "agent_turns" SET "input" = $2::jsonb WHERE "id" = $1`, [value.turnId, JSON.stringify({
    goal: "Check saved job sponsorship evidence", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
    sponsorshipTargetCountry: { schemaVersion: OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION, countryCode: "IE" },
  })])
  await pool.query(`UPDATE "Job" SET "location" = 'Ireland', "description" = $3 WHERE "id" = $1 AND "userId" = $2`,
    [value.jobIds[0], value.userId, finalProofSourceDescription("available", mode)])
  await pool.query(`UPDATE "Job" SET "location" = 'Ireland', "description" = $3 WHERE "id" = $1 AND "userId" = $2`,
    [value.jobIds[1], value.userId, finalProofSourceDescription("unavailable", mode)])
  await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
    [value.foreignUserId, `${value.foreignUserId}@example.invalid`])
  await pool.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "url", "description", "source", "workflowState", "updatedAt")
    VALUES ($1, $2, 'Unlisted Employer', 'Backend Engineer', 'Ireland', 'saved', 'https://jobs.example.test/unlisted',
      'An owned but unlisted job.', 'greenhouse', 'draft', CURRENT_TIMESTAMP),
      ($3, $4, 'Foreign Employer', 'Backend Engineer', 'Ireland', 'saved', 'https://jobs.example.test/foreign',
      'A job owned by another user.', 'greenhouse', 'draft', CURRENT_TIMESTAMP)`,
  [value.unlistedJobId, value.userId, value.foreignJobId, value.foreignUserId])
  for (const [index, jobId] of value.overflowJobIds.entries()) {
    await pool.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "location", "status", "url", "description", "source", "workflowState", "updatedAt")
      VALUES ($1, $2, $3, 'Backend Engineer', 'Ireland', 'saved', $4, $5, 'greenhouse', 'draft', CURRENT_TIMESTAMP)`,
    [jobId, value.userId, `Overflow Employer ${index + 1}`, `https://jobs.example.test/overflow-${index + 1}`,
      finalProofSourceDescription("available", mode)])
  }
}

function subagentLease(task: SubagentTaskRecord, ownerId: string): SubagentLease {
  if (!task.leaseExpiresAt || !task.leaseOwner || task.attemptCount < 1) throw new Error("Fixture child did not receive a current lease")
  return { ...task, ownerId, leaseExpiresAt: task.leaseExpiresAt, signal: new AbortController().signal }
}

function makePolicy(): PolicyEngine {
  return new PolicyEngine({ snapshot: { version: "policy.v1", rules: [
    { id: "private-sponsorship-jobs-get", roles: ["subagent"], tools: ["jobs.get"], risks: ["read"], domains: ["jobs"],
      outcome: "allow", reasonCode: "fixture_read_allowed", reason: "Allow the fixture owner-scoped read" },
    { id: "private-sponsorship-root-wait", roles: ["orchestrator"], tools: ["agent.wait"], risks: ["internal_write"], domains: ["coordination"],
      requiredCapabilities: ["canManageChildren"], outcome: "allow", reasonCode: "fixture_wait_allowed", reason: "Allow the fixture durable wait" },
    { id: "private-sponsorship-root-review", roles: ["orchestrator"], tools: ["agent.review_sponsorship"], risks: ["internal_write"], domains: ["coordination"],
      requiredCapabilities: ["canManageChildren"], outcome: "allow", reasonCode: "fixture_review_allowed", reason: "Allow the fixture source-bound review request" },
  ] } })
}

/**
 * Production TurnEngine.bindStore adapts the persisted owner-based store to
 * the shared execution loop's identity-based store. These focused fixture
 * calls use executeToolWithItems directly, so keep the same owner forwarding
 * for the exact store operations that writer needs.
 */
function bindToolExecutionStore(store: ReturnType<typeof createPgTurnEngineStore>): TurnExecutionOptions["store"] {
  return {
    createItem: ({ identity, ...input }) => store.createItem({ ...input, owner: identity }),
    updateItem: ({ identity, ...input }) => store.updateItem({ ...input, owner: identity }),
    appendEvent: ({ identity, ...input }) => store.appendEvent({ ...input, owner: identity }),
  } as TurnExecutionStore
}

function toolOptions(input: {
  identity: ExecutionOwnerFence
  store: ReturnType<typeof createPgTurnEngineStore>
  router: ReturnType<typeof createWorkerToolRuntime>["router"]
  actorRole: "orchestrator" | "subagent"
  capabilities: readonly string[]
}): TurnExecutionOptions {
  return {
    identity: input.identity,
    scope: { userId: input.identity.userId },
    goal: "Check saved job sponsorship evidence",
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    contextBuilder: { build: async () => ({}) as never },
    store: bindToolExecutionStore(input.store),
    model: {} as never,
    tools: [],
    actorRole: input.actorRole,
    capabilities: input.capabilities,
    signal: new AbortController().signal,
    executeTool: (async (request: Parameters<TurnEngineToolExecutor>[0]) => {
      const routed = await input.router.execute({
        scope: request.scope, sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
        taskId: request.taskId, rootTaskId: request.rootTaskId, actorRole: request.actorRole,
        capabilities: request.capabilities, signal: request.signal,
      }, { id: request.call.id, toolName: request.call.toolName, toolVersion: request.call.toolVersion, input: request.call.input })
      return { id: routed.id, toolName: routed.toolName, toolVersion: routed.toolVersion,
        status: routed.status, ...(routed.output === undefined ? {} : { output: routed.output }), errorCode: routed.errorCode }
    }) as TurnEngineToolExecutor,
  } as unknown as TurnExecutionOptions
}

async function invokeTool(input: {
  identity: ExecutionOwnerFence
  store: ReturnType<typeof createPgTurnEngineStore>
  router: ReturnType<typeof createWorkerToolRuntime>["router"]
  actorRole: "orchestrator" | "subagent"
  capabilities: readonly string[]
  stepId: string
  ordinal?: number
  call: { id: string; name: string; arguments: unknown }
  onResultItemPersisted?: (receipt: PersistedToolExecutionReceipt) => void
}): Promise<unknown> {
  const options = toolOptions(input)
  const step = { id: input.stepId, ordinal: input.ordinal ?? 0 }
  const result = await executeToolWithItems(options, new TurnExecutionEventWriter(options), step,
    { id: input.call.id, name: input.call.name, arguments: input.call.arguments }, () => new Date(), undefined, input.onResultItemPersisted)
  if (result.status !== "completed") throw new Error(`Fixture ${input.call.name} failed with ${result.errorCode ?? "no error code"}`)
  return result.output
}

async function assertPersistedJobSourceProof(input: {
  pool: Pool
  value: Fixture
  rootTaskId: string
  child: SubagentLease
  stepId: string
  jobId: string
  receipt: PersistedToolExecutionReceipt | undefined
}): Promise<void> {
  const receipt = input.receipt
  if (!receipt) throw new Error("Fixture jobs.get did not persist a result receipt")
  expect(receipt.toolName).toBe("jobs.get")
  expect(receipt.result.status).toBe("completed")
  const proofRows = await input.pool.query<{
    userId: string; sessionId: string; turnId: string; rootTaskId: string; taskId: string; attemptCount: number
    stepId: string; toolCallId: string; resultItemId: string; resultItemRevision: number; jobId: string
    proofSchemaVersion: string; materialDigest: string; callStatus: string; callRevision: number
    resultStatus: string; resultRevision: number
  }>(`SELECT proof."userId", proof."sessionId", proof."turnId", proof."rootTaskId", proof."taskId", proof."attemptCount",
      proof."stepId", proof."toolCallId", proof."resultItemId", proof."resultItemRevision", proof."jobId",
      proof."proofSchemaVersion", proof."materialDigest", call_item."status" AS "callStatus", call_item."revision" AS "callRevision",
      result."status" AS "resultStatus", result."revision" AS "resultRevision"
    FROM "agent_tool_source_proofs" AS proof
    JOIN "agent_sessions" AS session ON session."id" = proof."sessionId" AND session."userId" = proof."userId"
    JOIN "agent_turns" AS turn ON turn."id" = proof."turnId" AND turn."sessionId" = proof."sessionId"
      AND turn."userId" = proof."userId" AND turn."rootTaskId" = proof."rootTaskId"
    JOIN "sub_agent_tasks" AS task ON task."id" = proof."taskId" AND task."sessionId" = proof."sessionId"
      AND task."turnId" = proof."turnId" AND task."rootTaskId" = proof."rootTaskId"
      AND task."parentTaskId" = proof."rootTaskId" AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
      AND task."attemptCount" = proof."attemptCount"
    JOIN "agent_steps" AS step ON step."id" = proof."stepId" AND step."sessionId" = proof."sessionId"
      AND step."turnId" = proof."turnId" AND step."taskId" = proof."taskId" AND step."attempt" = proof."attemptCount"
    JOIN "agent_items" AS call_item ON call_item."id" = $9 AND call_item."sessionId" = proof."sessionId" AND call_item."turnId" = proof."turnId"
      AND call_item."taskId" = proof."taskId" AND call_item."stepId" = proof."stepId" AND call_item."type" = 'tool_call'
      AND call_item."status" = 'completed' AND call_item."phase" IS NULL AND call_item."content"->>'toolCallId' = proof."toolCallId"
      AND call_item."content"->>'toolName' = 'jobs.get' AND call_item."content"->>'toolVersion' = '1'
      AND call_item."content"->'input'->>'jobId' = $13
    JOIN "agent_items" AS result ON result."id" = proof."resultItemId" AND result."sessionId" = proof."sessionId"
      AND result."turnId" = proof."turnId" AND result."taskId" = proof."taskId" AND result."stepId" = proof."stepId"
      AND result."type" = 'tool_result' AND result."status" = 'completed' AND result."phase" IS NULL
      AND result."revision" = proof."resultItemRevision" AND result."content"->>'toolCallId' = proof."toolCallId"
    JOIN "Job" AS job ON job."id" = proof."jobId" AND job."userId" = proof."userId"
    WHERE proof."userId" = $1 AND proof."sessionId" = $2 AND proof."turnId" = $3 AND proof."rootTaskId" = $4
      AND proof."taskId" = $5 AND proof."attemptCount" = $6 AND proof."stepId" = $7 AND proof."toolCallId" = $8
      AND proof."resultItemId" = $11 AND proof."resultItemRevision" = $12 AND proof."jobId" = $13
      AND call_item."revision" = $10 AND job."id" = $13
    LIMIT 2`, [input.value.userId, input.value.sessionId, input.value.turnId, input.rootTaskId, input.child.id,
    input.child.attemptCount, input.stepId, receipt.toolCallId, receipt.callItem.id, receipt.callItem.revision,
    receipt.resultItem.id, receipt.resultItem.revision, input.jobId])
  expect(proofRows.rows.length).toBe(1)
  const proof = proofRows.rows[0]
  expect(proof?.userId).toBe(input.value.userId)
  expect(proof?.sessionId).toBe(input.value.sessionId)
  expect(proof?.turnId).toBe(input.value.turnId)
  expect(proof?.rootTaskId).toBe(input.rootTaskId)
  expect(proof?.taskId).toBe(input.child.id)
  expect(proof?.attemptCount).toBe(input.child.attemptCount)
  expect(proof?.stepId).toBe(input.stepId)
  expect(proof?.toolCallId).toBe(receipt.toolCallId)
  expect(proof?.resultItemId).toBe(receipt.resultItem.id)
  expect(proof?.resultItemRevision).toBe(receipt.resultItem.revision)
  expect(proof?.jobId).toBe(input.jobId)
  expect(proof?.proofSchemaVersion).toBe("agent-harness.v2.scout-job-source-proof.v1")
  expect(typeof proof?.materialDigest === "string" && /^[a-f0-9]{64}$/.test(proof.materialDigest)).toBe(true)
  expect(proof?.callStatus).toBe("completed")
  expect(proof?.callRevision).toBe(receipt.callItem.revision)
  expect(proof?.resultStatus).toBe("completed")
  expect(proof?.resultRevision).toBe(receipt.resultItem.revision)

  const completedEvents = await input.pool.query<{ count: number }>(`SELECT COUNT(event."id")::int AS "count"
    FROM "agent_events" AS event JOIN "agent_items" AS result ON result."id" = $7
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3 AND event."itemId" = result."id"
      AND event."type" = 'item.completed' AND event."actor" = 'subagent' AND event."correlationId" = result."id"
      AND event."idempotencyKey" = $4 AND event."payload"->>'itemId' = result."id"
      AND event."payload"->>'status' = 'completed' AND event."payload"->'content' = result."content"
      AND result."stepId" = $5 AND result."revision" = $6`, [input.value.sessionId, input.value.turnId, input.child.id,
    `task:${input.child.id}:event:tool-result-completed:${receipt.toolCallId}:${receipt.resultItem.id}:${receipt.resultItem.revision}`,
    input.stepId, receipt.resultItem.revision, receipt.resultItem.id])
  expect(completedEvents.rows[0]?.count).toBe(1)
}

async function finishScout(input: {
  pool: Pool
  tasks: PgSubagentTaskStore
  store: ReturnType<typeof createPgTurnEngineStore>
  router: ReturnType<typeof createWorkerToolRuntime>["router"]
  child: SubagentLease
  jobId: string
  candidateIndex: number
  url?: string
  additionalCandidates?: readonly Readonly<{ jobId: string; candidateIndex: number; url?: string }>[]
}): Promise<void> {
  const candidateInputs = [{ jobId: input.jobId, candidateIndex: input.candidateIndex, ...(input.url ? { url: input.url } : {}) },
    ...(input.additionalCandidates ?? [])]
  const candidates = candidateInputs.map(candidate => ({ jobId: candidate.jobId, source: "greenhouse",
    url: candidate.url ?? `https://jobs.example.test/role-${candidate.candidateIndex + 1}`,
    evidenceIds: [`fixture-job-evidence-${candidate.candidateIndex}`] }))
  const structuredResult = {
    schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
    candidates,
    evidence: candidateInputs.map(candidate => ({ id: `fixture-job-evidence-${candidate.candidateIndex}`, kind: "job",
      ref: candidate.jobId, source: "greenhouse" })),
    summary: "A saved job listing was read for this fixture.",
  }
  const finalText = JSON.stringify(structuredResult)
  const identity = executionOwnerFence({ kind: "task", lease: input.child })
  const stepRows = await input.pool.query<{ id: string; ordinal: number }>(`SELECT "id", "ordinal" FROM "agent_steps"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "attempt" = $4 AND "status" = 'completed'
    ORDER BY "ordinal" DESC LIMIT 1`, [input.child.sessionId, input.child.turnId, input.child.id, input.child.attemptCount])
  const stepRow = stepRows.rows[0]
  if (!stepRow) throw new Error(`Fixture Scout ${input.candidateIndex + 1} has no completed source step`)
  const countsSql = `SELECT COUNT(DISTINCT step."id")::int AS "stepCount",
    COUNT(DISTINCT item."id") FILTER (WHERE item."type" = 'tool_call' AND item."status" = 'completed')::int AS "toolCallCount"
    FROM "sub_agent_tasks" AS task
    JOIN "sub_agent_tasks" AS root ON root."id" = task."rootTaskId" AND root."sessionId" = task."sessionId"
      AND root."turnId" = task."turnId" AND root."rootTaskId" = root."id"
      AND root."parentTaskId" IS NULL
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $6
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
      AND turn."userId" = $6 AND turn."rootTaskId" = root."id"
    LEFT JOIN "agent_steps" AS step ON step."sessionId" = task."sessionId" AND step."turnId" = task."turnId"
      AND step."taskId" = task."id" AND step."attempt" = $4 AND step."status" = 'completed'
    LEFT JOIN "agent_items" AS item ON item."sessionId" = step."sessionId" AND item."turnId" = step."turnId"
      AND item."taskId" = step."taskId" AND item."stepId" = step."id"
    WHERE task."id" = $3 AND task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $5
      AND task."attemptCount" = $4 AND task."leaseOwner" = $7 AND task."status" = 'running'`
  expect(countsSql).not.toMatch(/\b(?:task|root)\."userId"/)
  expect(countsSql).toContain('session."userId" = $6')
  expect(countsSql).toContain('turn."userId" = $6')
  const counts = await input.pool.query<{ stepCount: number; toolCallCount: number }>(countsSql,
    [identity.sessionId, identity.turnId, identity.taskId, identity.attemptCount, identity.rootTaskId, identity.userId, identity.ownerId])
  const stepCount = Number(counts.rows[0]?.stepCount)
  const toolCallCount = Number(counts.rows[0]?.toolCallCount)
  if (!Number.isSafeInteger(stepCount) || stepCount < 1 || !Number.isSafeInteger(toolCallCount) || toolCallCount < 1) {
    throw new Error(`Fixture Scout ${input.candidateIndex + 1} has incomplete durable execution counts`)
  }
  const now = new Date()
  const options = toolOptions({ identity, store: input.store, router: input.router, actorRole: "subagent", capabilities: [] })
  const finalResponse = finalizeTurn({ goal: input.child.goal, verification: { ok: true, evidenceRefs: [], businessChecks: [] },
    terminalReason: "goal_satisfied", usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }, stepCount, toolCallCount, response: finalText })
  const finalItem = await publishFinalResponse(new TurnExecutionEventWriter(options), options, { id: stepRow.id, ordinal: stepRow.ordinal }, finalResponse, () => now)
  const persistedFinal = await input.pool.query<{ stepId: string; type: string; status: string; phase: string | null; content: unknown }>(
    `SELECT "stepId", "type", "status", "phase", "content" FROM "agent_items"
      WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4`,
    [finalItem.id, input.child.sessionId, input.child.turnId, input.child.id])
  expect(persistedFinal.rows).toHaveLength(1)
  expect(persistedFinal.rows[0]).toMatchObject({ stepId: stepRow.id, type: "agent_message", status: "completed", phase: "final_answer" })
  expect((persistedFinal.rows[0]?.content as { text?: unknown } | undefined)?.text).toBe(finalResponse.response)
  const result = { status: "completed", stepCount, toolCallCount, finalItemId: finalItem.id,
    finalText: finalResponse.response, structuredResult }
  const finished = await input.tasks.finish({ taskId: input.child.id, sessionId: input.child.sessionId,
    ownerId: input.child.ownerId, attemptCount: input.child.attemptCount, status: "completed", result, now: new Date() })
  if (finished !== "completed") throw new Error(`Fixture Scout ${input.candidateIndex + 1} did not finish`)
  const saved = await input.pool.query<{ result: unknown }>(`SELECT "result" FROM "sub_agent_tasks"
    WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4
      AND "status" = 'completed' AND "attemptCount" = $5`,
  [input.child.id, input.child.sessionId, input.child.turnId, input.child.rootTaskId, input.child.attemptCount])
  expect(saved.rows).toHaveLength(1)
  expect(saved.rows[0]?.result).toMatchObject({ finalItemId: finalItem.id, finalText: finalResponse.response })
}

async function executeSponsorshipAuditor(pool: Pool, input: Readonly<{
  taskId: string; userId: string; sessionId: string; turnId: string; rootTaskId: string; polarity?: "available" | "unavailable"
}>): Promise<{
  outcome: { status: string }; requests: HarnessModelRequest[]; failureDiagnostic?: SponsorshipAuditorFailureDiagnostic
}> {
  const [{ createProductionChildExecutor }, { runSubagentQueueJob }] = await Promise.all([
    import("./production-child-runtime.js"), import("../../queue/subagent-pause-dispatch.js"),
  ])
  const requests: HarnessModelRequest[] = []
  const profile: ModelCapabilityProfile = {
    provider: "fixture", model: "sponsorship-review-deterministic", nativeTools: true, structuredOutput: true, streaming: true,
    continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
    supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
    maxContextTokens: null, maxOutputTokens: 128, costClass: "low",
  }
  const executor = createProductionChildExecutor({
    pool,
    authorizeUsage: async () => ({ outputReservationRequired: false, maxOutputTokens: null,
      settle: async () => undefined, settleUnknown: async () => undefined }),
    modelRuntimeFactory: ({ task }) => {
      const control = parseNativeVerificationControl(task.expectedOutputSchema)
      const packet = control ? parseNativeVerificationPacket(task.context, control) : null
      if (!control || !packet || task.id !== input.taskId || packet.target.kind !== "sponsorship_source") {
        throw new Error("fixture_sponsorship_packet_unavailable")
      }
      const polarity = input.polarity ?? "available"
      const sourceEvidence = packet.evidence.find(item => {
        if (item.kind !== "saved_job_listing_description_segment") return false
        try {
          const summary = JSON.parse(item.summary) as { quote?: unknown }
          return typeof summary.quote === "string" && sponsorshipSourceQuoteMatches(summary.quote, polarity)
        } catch { return false }
      })
      if (!sourceEvidence || packet.criteria.length !== 2) throw new Error("fixture_sponsorship_source_segment_unavailable")
      return {
        id: "sponsorship-review-deterministic", profile,
        async *stream(request: HarnessModelRequest) {
          requests.push(request)
          const polarity = input.polarity ?? "available"
          const report = { schemaVersion: NATIVE_VERIFICATION_MODEL_REPORT_SCHEMA,
            criteria: polarity === "available" ? [
              { criterionId: packet.criteria[0]!.criterionId, disposition: "passed", reasonCode: "meets_criterion",
                evidenceReferenceIds: [sourceEvidence.referenceId] },
              { criterionId: packet.criteria[1]!.criterionId, disposition: "failed", reasonCode: "does_not_meet_criterion",
                evidenceReferenceIds: [] },
            ] : [
              { criterionId: packet.criteria[0]!.criterionId, disposition: "failed", reasonCode: "does_not_meet_criterion",
                evidenceReferenceIds: [] },
              { criterionId: packet.criteria[1]!.criterionId, disposition: "passed", reasonCode: "meets_criterion",
                evidenceReferenceIds: [sourceEvidence.referenceId] },
            ] }
          yield { type: "text_delta", text: JSON.stringify(report) }
          yield { type: "usage", inputTokens: 173, outputTokens: 41, estimatedCostUsd: 0.013 }
          yield { type: "completed", finishReason: "stop" }
        },
      } satisfies ModelAdapter
    },
  })
  const manager = new AgentTreeManager(new PgSubagentTaskStore(pool))
  try {
    const outcome = await runSubagentQueueJob(pool as unknown as PgSubagentPool, manager, executor, {
      taskId: input.taskId, sessionId: input.sessionId, rootTaskId: input.rootTaskId,
      ownerId: `p3-sponsorship-auditor-${randomUUID()}`,
    })
    const failureDiagnostic = outcome.status === "completed" ? undefined
      : await readSponsorshipAuditorFailureDiagnostic(pool, input)
    return { outcome, requests, ...(failureDiagnostic ? { failureDiagnostic } : {}) }
  } finally { await manager.shutdown() }
}

describeWithDisposablePostgres("private sponsorship context reader with disposable PostgreSQL", () => {
  let pool: Pool | undefined

  beforeAll(async () => {
    if (!databaseUrl) return
    pool = new Pool({ connectionString: databaseUrl, max: 8 })
    await pool.query("SELECT 1")
  })

  afterEach(async () => {
    if (!pool) return
    for (const value of fixtures.splice(0)) {
      await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [value.sessionId])
      await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [value.userId])
      await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [value.foreignUserId])
    }
  })

  afterAll(async () => { await pool?.end() })

  it.each(["exact", "canary"] as const)(
  "revalidates exact sponsorship evidence from final candidate through terminal commit (%s source)", async (sourceMode) => {
    const db = pool
    if (!db) throw new Error("Disposable PostgreSQL fixture was not initialized")
    const value = fixture()
    await seedFinalProof(db, value, sourceMode)
    const turnLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId, ownerId: value.ownerId }, new Date(), 300_000)
    const rootStore = createPgRootTaskStore(db)
    const root = await rootStore.ensure({ lease: turnLease, goal: "Check saved job sponsorship evidence",
      allowedActions: ["agent.plan", "agent.wait", "agent.review_sponsorship", "jobs.get"], modelProfileSnapshot: MODEL,
      toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 32, maxToolCalls: 48 } } })
    const tasks = new PgSubagentTaskStore(db, 300_000)
    const engine = createPgTurnEngineStore(db, undefined, { enableJobSourceProofWrites: true })
    const durable = createPgDurableWaitPort(db)
    const manager = new AgentTreeManager(tasks)
    try {
    const lifecycleSink = new InMemoryToolLifecycleSink()
    let currentRootLease = turnLease
    const childLeaseById = new Map<string, SubagentLease>()
    const rootIdentity = () => executionOwnerFence({ kind: "turn", taskId: root.id, lease: currentRootLease })
    const runtimeForRoot = () => createWorkerToolRuntime(db, {
      sink: lifecycleSink,
      resolveOwner: context => {
        if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
        const lease = context.taskId ? childLeaseById.get(context.taskId) : undefined
        if (lease) return { kind: "task", lease }
        throw new Error("Fixture lifecycle owner was not found")
      },
    }, makePolicy(), { manager, wait: durable, sponsorshipReviewEnabled: true,
      nativeCoordination: { enabled: true, turnLeaseOwner: currentRootLease.ownerId,
        turnLeaseVersion: currentRootLease.leaseVersion, parentLeaseOwner: currentRootLease.ownerId,
        parentAttemptCount: () => 1 } })
    const runtimeForScout = () => createWorkerToolRuntime(db, {
      sink: lifecycleSink,
      resolveOwner: context => {
        if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
        const lease = context.taskId ? childLeaseById.get(context.taskId) : undefined
        if (lease) return { kind: "task", lease }
        throw new Error("Fixture lifecycle owner was not found")
      },
    }, makePolicy(), { manager, wait: durable })
    const execute = async (input: Readonly<{ identity: ExecutionOwnerFence; router: ReturnType<typeof createWorkerToolRuntime>["router"];
      actorRole: "orchestrator" | "subagent"; capabilities: readonly string[]; stepId: string; ordinal: number;
      call: { id: string; name: string; arguments: unknown }; onResultItemPersisted?: (receipt: PersistedToolExecutionReceipt) => void }>) => {
      const options = toolOptions({ identity: input.identity, store: engine, router: input.router,
        actorRole: input.actorRole, capabilities: input.capabilities })
      return executeToolWithItems(options, new TurnExecutionEventWriter(options), { id: input.stepId, ordinal: input.ordinal },
        input.call, () => new Date(), undefined, input.onResultItemPersisted)
    }
    const graphPort = createPgTaskGraphCommandPort(db as unknown as PgSubagentPool)
    const appendNative = graphPort.appendNativeCoordination
    if (!appendNative) throw new Error("Fixture TaskGraph native command port is unavailable")
    const startStep = (identity: ExecutionOwnerFence, stepId: string, ordinal = 0) => engine.startStep({ owner: identity, stepId, ordinal,
      attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
    const startRootStep = async (stepId: string) => {
      const state = await loadCanonicalTurnState(db, currentRootLease)
      if (state.rootTaskId !== root.id) throw new Error("Sponsorship final witness Root state was unavailable")
      const step = await engine.startStep({ owner: rootIdentity(), stepId, ordinal: state.resume?.nextOrdinal ?? 0, attempt: 1,
        inputThroughSequence: state.resume?.inputThroughSequence ?? 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
      return { step, state }
    }
    const persistRootAgenda = async (step: { id: string; ordinal: number }, state: Awaited<ReturnType<typeof loadCanonicalTurnState>>) => {
      const graph = await db.query<{ revision: number | string }>(`SELECT "revision" FROM "agent_items"
        WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "type" = 'task_graph'`,
      [taskGraphItemId(root.id), value.sessionId, value.turnId, root.id])
      let snapshot = state.snapshot
      if (step.ordinal === 0) {
        if (graph.rows.length !== 0 || snapshot.taskGraphRevision !== undefined
          || snapshot.toolObservations.some(observation => observation.id === "task-graph-current")) {
          throw new Error("Sponsorship final witness initial TaskGraph state was not empty")
        }
      } else {
        if (graph.rows.length !== 1) throw new Error("Sponsorship final witness current TaskGraph row was not unique")
        const rawRevision = graph.rows[0]?.revision
        const revision = typeof rawRevision === "number" || typeof rawRevision === "string" && /^\d+$/.test(rawRevision)
          ? Number(rawRevision) : Number.NaN
        if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Sponsorship final witness TaskGraph revision was invalid")
        const coordination = createCanonicalTurnCoordination({ enabled: true, commandPort: graphPort, lease: currentRootLease })
        coordination.bindRoot(root)
        snapshot = await coordination.refresh(snapshot)
        if (snapshot.taskGraphRevision !== revision) throw new Error("Sponsorship final witness refreshed TaskGraph revision did not match storage")
      }
      const now = new Date()
      const contextBuilder = createCanonicalTurnContextBuilder({ pool: db, store: createPgInputClaimStore(db, state.scope), scope: state.scope,
        lease: currentRootLease, rootTaskId: root.id, rootAttemptCount: root.attemptCount, rootInputId: state.rootInputId,
        turnInput: state.turnInput, rootTaskObjective: { goal: root.goal, successCriteria: root.successCriteria },
        planningEnabled: true, selectedJobMode: false })
      const request = { scope: state.scope, sessionId: value.sessionId, turnId: value.turnId,
        stepId: step.id, snapshot, ...(step.ordinal === 0 && state.rootInputId ? { rootInputId: state.rootInputId } : {}),
        rootContextInputId: state.rootInputId,
        lease: { ownerId: currentRootLease.ownerId, leaseVersion: currentRootLease.leaseVersion, now },
        now, taskId: root.id, steeringMarkerState: { active: state.steeringMarkers?.active ?? [] } }
      const context = await contextBuilder.build(request)
      const receipt = buildCognitiveAgendaStepReceipt({ scope: { sessionId: value.sessionId, turnId: value.turnId, taskId: root.id, stepId: step.id },
        rootTaskId: root.id, agenda: buildCognitiveActionAgenda(context), context, previousReceipt: state.cognitiveAgendaReceipt,
        objectiveProgressGoalRevision: contextBuilder.objectiveProgressGoalRevision,
        inputThroughSequence: context.inputThroughSequence, consumedInputIds: context.consumedInputIds })
      const key = cognitiveAgendaReceiptIdempotencyKey(step.id)
      if (!receipt || !key) throw new Error("Sponsorship final witness could not build the canonical root agenda")
      const options = toolOptions({ identity: rootIdentity(), store: engine, router: runtimeForRoot().router,
        actorRole: "orchestrator", capabilities: [] })
      await new TurnExecutionEventWriter(options).append(COGNITIVE_AGENDA_EVENT_TYPE, step.id, null, receipt, key)
    }

    // Abort from the post-persistence subscriber for turn.started. The production
    // loop must then stop before creating a Step or changing terminal/lease state.
    const startOnlyController = new AbortController()
    let startNotifications = 0
    const startOnlyOptions: TurnExecutionOptions = { ...toolOptions({ identity: rootIdentity(), store: engine, router: runtimeForRoot().router,
      actorRole: "orchestrator", capabilities: [] }), signal: startOnlyController.signal,
      subscribe: event => {
        if (event.type === "turn.started" && event.correlationId === value.turnId) {
          startNotifications += 1
          startOnlyController.abort(new Error("Fixture stops after the production Turn start receipt"))
        }
      } }
    const startOnlyStateSql = `SELECT turn."status" AS "turnStatus", turn."leaseOwnerId" AS "turnLeaseOwnerId",
      turn."leaseVersion" AS "turnLeaseVersion", turn."leaseExpiresAt" AS "turnLeaseExpiresAt",
      root."status" AS "rootStatus", root."leaseOwner" AS "rootLeaseOwner", root."leaseExpiresAt" AS "rootLeaseExpiresAt",
      root."attemptCount" AS "rootAttemptCount",
      (SELECT COUNT(*)::int FROM "agent_steps" AS step WHERE step."sessionId" = turn."sessionId"
        AND step."turnId" = turn."id") AS "steps",
      (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
        AND event."turnId" = turn."id" AND event."type" IN ('turn.failed', 'turn.interrupted', 'turn.completed')) AS "terminalEvents"
      FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId"
        AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id" AND root."rootTaskId" = root."id"
      WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4 AND root."id" = $4`
    const startOnlyStateParams = [value.turnId, value.sessionId, value.userId, root.id]
    const startOnlyBefore = await db.query(startOnlyStateSql, startOnlyStateParams)
    expect(startOnlyBefore.rows).toHaveLength(1)
    await expect(runTurnExecutionLoop({ ...startOnlyOptions, signal: startOnlyController.signal })).rejects.toThrow("execution_lost")
    const startRows = await db.query<{ id: string; taskId: string; type: string; actor: string; correlationId: string; causationId: string | null;
      idempotencyKey: string; payload: unknown }>(`SELECT "id", "taskId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
      FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'turn.started'`,
    [value.sessionId, value.turnId])
    expect(startNotifications).toBe(1)
    expect(startRows.rows).toHaveLength(1)
    expect(startRows.rows[0]).toMatchObject({ taskId: root.id, type: "turn.started", actor: "orchestrator",
      correlationId: value.turnId, causationId: null, idempotencyKey: `turn:${value.turnId}:event:turn-started`,
      payload: { goal: "Check saved job sponsorship evidence", taskId: root.id, rootTaskId: root.id } })
    expect(startRows.rows[0]?.id.startsWith(`turn:${value.turnId}:event:turn-started:`)).toBe(true)
    const startOnlyState = await db.query(startOnlyStateSql, startOnlyStateParams)
    expect(startOnlyState.rows).toEqual([{ turnStatus: "in_progress", turnLeaseOwnerId: currentRootLease.ownerId,
      turnLeaseVersion: currentRootLease.leaseVersion, turnLeaseExpiresAt: startOnlyBefore.rows[0]?.turnLeaseExpiresAt,
      rootStatus: "running", rootLeaseOwner: currentRootLease.ownerId, rootLeaseExpiresAt: startOnlyBefore.rows[0]?.rootLeaseExpiresAt,
      rootAttemptCount: 1, steps: 0, terminalEvents: 0 }])
    expect(startOnlyState.rows).toEqual(startOnlyBefore.rows)

    const graphTaskIds: string[] = []

    for (let index = 0; index < value.jobIds.length; index += 1) {
      const { step: planStep, state } = await startRootStep(`p3-sponsorship-final-plan-${value.suffix}-${index}`)
      await persistRootAgenda(planStep, state)
      const scope: TaskGraphNativeCommandInput["scope"] = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
        rootTaskId: root.id, parentTaskId: root.id, stepId: planStep.id,
        turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion,
        parentLeaseOwner: currentRootLease.ownerId, parentAttemptCount: 1 }
      const request: TaskGraphNativeCommandInput = { scope, request: {
        kind: "spawn", idempotencyKey: `sponsorship-final-scout-${value.suffix}-${index}`, role: "scout", taskType: "job_discovery",
        goal: `Read saved sponsorship listing ${index + 1}`, constraints: ["Use only the requested owner-scoped saved Job."],
        successCriteria: ["Return this exact saved Job as a completed Scout candidate."], allowedActions: ["jobs.get"], context: {},
      }, outputSchemaMarker: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" } }
      const receipt = await appendNative(request)
      expect(receipt.child).toMatchObject({ role: "scout", taskType: "job_discovery", status: "queued" })
      graphTaskIds.push(receipt.child.taskId)
      await engine.updateStep({ owner: rootIdentity(), stepId: planStep.id, status: "completed", finishReason: "tool_calls",
        errorCode: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
    }

    const policy = defaultSubagentPolicy()
    const childLeases: SubagentLease[] = []
    for (let index = 0; index < graphTaskIds.length; index += 1) {
      const ownerId = `p3-sponsorship-final-scout-owner-${value.suffix}-${index}`
      const claimed = await tasks.claim({ taskId: graphTaskIds[index]!, sessionId: value.sessionId, ownerId, policy, now: new Date() })
      if (!claimed) throw new Error(`Fixture Scout ${index + 1} did not acquire a lease`)
      const child = subagentLease(claimed, ownerId)
      childLeases.push(child)
      childLeaseById.set(child.id, child)
      const identity = executionOwnerFence({ kind: "task", lease: child })
      const step = await startStep(identity, `p3-sponsorship-final-source-${value.suffix}-${index}`)
      let sourceReceipt: PersistedToolExecutionReceipt | undefined
      const read = await execute({ identity, router: runtimeForScout().router, actorRole: "subagent", capabilities: [], stepId: step.id,
        ordinal: step.ordinal, call: { id: `p3-sponsorship-final-jobs-get-${value.suffix}-${index}`, name: "jobs.get",
          arguments: { jobId: value.jobIds[index] } }, onResultItemPersisted: receipt => { sourceReceipt = receipt } })
      expect(read.status).toBe("completed")
      const readOutput = read.output as { job?: { id?: unknown } | null }
      expect(readOutput.job?.id).toBe(value.jobIds[index])
      await assertPersistedJobSourceProof({ pool: db, value, rootTaskId: root.id, child, stepId: step.id,
        jobId: value.jobIds[index]!, receipt: sourceReceipt })
      await engine.updateStep({ owner: identity, stepId: step.id, status: "completed", finishReason: "stop", errorCode: null,
        inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
    }

    const runRootTool = async (stepId: string, call: { id: string; name: string; arguments: unknown }) => {
      const step = await db.query<{ ordinal: number }>(`SELECT "ordinal" FROM "agent_steps" WHERE "id" = $1`, [stepId])
      return execute({ identity: rootIdentity(), router: runtimeForRoot().router, actorRole: "orchestrator", capabilities: ["canManageChildren"],
        stepId, ordinal: Number(step.rows[0]?.ordinal), call })
    }
    const suspendOnTask = async (taskId: string, key: string) => {
      const { step, state } = await startRootStep(`p3-sponsorship-final-wait-${key}-${value.suffix}`)
      await persistRootAgenda(step, state)
      const waited = await runRootTool(step.id, { id: `p3-sponsorship-final-wait-call-${key}-${value.suffix}`, name: "agent.wait",
        arguments: { idempotencyKey: `p3-sponsorship-final-wait-key-${key}-${value.suffix}`, taskIds: [taskId], mode: "any", timeoutMs: 30_000 } })
      expect(waited.status).toBe("completed")
      const output = waited.output as { waitId?: unknown; status?: unknown }
      expect(output.status).toBe("waiting")
      expect(typeof output.waitId).toBe("string")
      await engine.updateStep({ owner: rootIdentity(), stepId: step.id, status: "waiting_for_tool", finishReason: "tool_calls",
        errorCode: null, inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
      const handoff = await durable.suspendAndRelease({ lease: currentRootLease, waitId: output.waitId as string, now: new Date() })
      expect(handoff).toMatchObject({ handoff: "suspended", waitStatus: "waiting" })
      return { step, waitId: output.waitId as string }
    }
    const resumeAfterWait = async (key: string) => {
      const resolved = await reconcileDurableWaits(db, { ownerId: `p3-sponsorship-final-resolver-${key}-${value.suffix}`, now: new Date() })
      expect(resolved.resolved).toBe(1)
      expect(resolved.woken).toBe(1)
      currentRootLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId,
        ownerId: `p3-sponsorship-final-resume-${key}-${value.suffix}` }, new Date(), 300_000)
      const resumed = await rootStore.ensure({ lease: currentRootLease, goal: "Check saved job sponsorship evidence",
        allowedActions: ["agent.plan", "agent.wait", "agent.review_sponsorship", "jobs.get"], modelProfileSnapshot: MODEL,
        toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 32, maxToolCalls: 48 } } })
      expect(resumed.id).toBe(root.id)
      return loadCanonicalTurnState(db, currentRootLease, new Date(), { consumeWaitOutcomes: true })
    }
    const requestReview = async (index: number, testRejectedJobs: boolean,
      observations: Awaited<ReturnType<typeof loadCanonicalTurnState>>["snapshot"]["toolObservations"],
      targetJobId = value.jobIds[index]!) => {
      const { step, state } = await startRootStep(`p3-sponsorship-final-review-${value.suffix}-${index}`)
      await persistRootAgenda(step, state)
      const readerInput = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId, taskId: root.id, rootTaskId: root.id,
        rootAttemptCount: 1, turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion, stepId: step.id }
      if (testRejectedJobs) {
        const ownedSource = await readPrivateSponsorshipContext(db, readerInput, observations)
        expect(ownedSource).toHaveLength(1)
        expect(ownedSource?.[0]?.jobId).toBe(value.jobIds[0])
        const foreignSource = await readPrivateSponsorshipContext(db, { ...readerInput, userId: value.foreignUserId }, observations)
        expect(foreignSource).toBeUndefined()
        const unlisted = await runRootTool(step.id, { id: `p3-sponsorship-final-review-unlisted-${value.suffix}`,
          name: "agent.review_sponsorship", arguments: { jobId: value.unlistedJobId } })
        const foreign = await runRootTool(step.id, { id: `p3-sponsorship-final-review-foreign-${value.suffix}`,
          name: "agent.review_sponsorship", arguments: { jobId: value.foreignJobId } })
        expect(unlisted.status).toBe("failed")
        expect(foreign.status).toBe("failed")
        const rejectedControls = await db.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "sub_agent_tasks"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "parentTaskId" = $3
            AND "role" = 'auditor' AND "taskType" = 'native_verification'
            AND "expectedOutputSchema"->'target'->>'kind' = 'sponsorship_source'
            AND "expectedOutputSchema"->'target'->>'jobId' = ANY($4::text[])`,
        [value.sessionId, value.turnId, root.id, [value.unlistedJobId, value.foreignJobId]])
        expect(rejectedControls.rows[0]?.count).toBe(0)
      }
      const currentSource = await readPrivateSponsorshipContext(db, readerInput, observations)
      expect(Boolean(currentSource?.some(item => item.jobId === targetJobId))).toBe(true)
      const accepted = await runRootTool(step.id, { id: `p3-sponsorship-final-review-valid-${value.suffix}-${index}`,
        name: "agent.review_sponsorship", arguments: { jobId: targetJobId } })
      expect(accepted.status).toBe("completed")
      const review = accepted.output as { taskId?: unknown; status?: unknown }
      expect(review.status).toBe("queued")
      expect(typeof review.taskId).toBe("string")
      await engine.updateStep({ owner: rootIdentity(), stepId: step.id, status: "completed", finishReason: "tool_calls",
        errorCode: null, inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
      return review.taskId as string
    }
    const runAuditor = async (taskId: string, polarity: "available" | "unavailable", key: string) => {
      await suspendOnTask(taskId, `auditor-${key}`)
      const executed = await executeSponsorshipAuditor(db, { taskId, userId: value.userId, sessionId: value.sessionId,
        turnId: value.turnId, rootTaskId: root.id, polarity })
      if (executed.outcome.status !== "completed") {
        throw new Error(`fixture_sponsorship_auditor_not_completed:${executed.failureDiagnostic ?? "diagnostic_unavailable"}`)
      }
      expect(executed.requests).toHaveLength(1)
      expect(executed.requests[0]?.tools).toEqual([])
      const reviewerPrompt = JSON.stringify(executed.requests[0]?.messages)
      if (sourceMode === "canary") expect(reviewerPrompt).toContain("PRIVATE-SPONSORSHIP-FINAL-CANARY")
      else expect(reviewerPrompt).not.toContain("PRIVATE-SPONSORSHIP-FINAL-CANARY")
      await resumeAfterWait(`auditor-${key}`)
    }

      for (let index = 0; index < childLeases.length; index += 1) {
        const child = childLeases[index]!
        const waitKey = `source-${index}`
        await suspendOnTask(child.id, waitKey)
        await finishScout({ pool: db, tasks, store: engine, router: runtimeForScout().router, child, jobId: value.jobIds[index]!, candidateIndex: index })
        const restored = await resumeAfterWait(waitKey)
        const reviewTaskId = await requestReview(index, index === 0, restored.snapshot.toolObservations)
        await runAuditor(reviewTaskId, index === 0 ? "available" : "unavailable", String(index))
        expect(restored.snapshot.toolObservations.some(item => item.id.startsWith("wait-result:"))).toBe(true)
      }

      const terminalIdentity = executionOwnerFence({ kind: "turn", taskId: root.id, lease: currentRootLease })
      if (terminalIdentity.kind !== "turn") throw new Error("Fixture terminal owner was not a root Turn")
      const candidateTransactions: string[] = []
      type ExpectedStatus = "supported" | "not_supported" | "inconclusive" | "not_checked" | "unavailable"
      type ExpectedSponsorshipProjection = Readonly<{
        statusSet: readonly ExpectedStatus[]
        rows: readonly Readonly<{ jobLabel: string; status: ExpectedStatus }>[]
      }>
      const captureCandidate = async (expected: ExpectedSponsorshipProjection) => {
        const client = await db.connect()
        try {
          await client.query("BEGIN")
          await client.query("SELECT set_config('app.user_id', $1, true)", [value.userId])
          const transaction = await client.query<{ txid: string }>("SELECT txid_current()::text AS txid")
          const decision = await checkTaskGraphTerminalVerification(client, currentRootLease, root.id, true, true)
          expect(decision.ok).toBe(true)
          if (!decision.ok || !decision[TASK_GRAPH_FINAL_SUMMARY_BINDING]) throw new Error("Current TaskGraph candidate binding unavailable")
          const binding = decision[TASK_GRAPH_FINAL_SUMMARY_BINDING]
          const statuses = readFinalSponsorshipStatuses(binding.summary)
          expect(statuses && new Set(statuses)).toEqual(new Set(expected.statusSet))
          const rows = readFinalSponsorshipRows(binding.summary)
          expect(rows?.length).toBe(expected.rows.length)
          expect(rows?.map(({ label, status }) => ({ jobLabel: label.replace(/^Job \d+ — /, ""), status }))
            .sort((left, right) => left.jobLabel.localeCompare(right.jobLabel)))
            .toEqual([...expected.rows].sort((left, right) => left.jobLabel.localeCompare(right.jobLabel)))
          await client.query("COMMIT")
          candidateTransactions.push(String(transaction.rows[0]?.txid))
          return binding
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined)
          throw error
        } finally { client.release() }
      }
      const twoJobProjection: ExpectedSponsorshipProjection = {
        statusSet: sourceMode === "exact" ? ["supported", "not_supported"] : ["inconclusive"],
        rows: [
          { jobLabel: "Fixture Employer 1 — Backend Engineer — Ireland", status: sourceMode === "exact" ? "supported" : "inconclusive" },
          { jobLabel: "Fixture Employer 2 — Backend Engineer — Ireland", status: sourceMode === "exact" ? "not_supported" : "inconclusive" },
        ],
      }
      const inspectCurrentGraph = async () => {
        const client = await db.connect()
        try {
          await client.query("BEGIN")
          await client.query("SELECT set_config('app.user_id', $1, true)", [value.userId])
          const decision = await checkTaskGraphTerminalVerification(client, currentRootLease, root.id, true, true)
          await client.query("ROLLBACK")
          return decision
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined)
          throw error
        } finally { client.release() }
      }
      const terminalStepId = `p3-sponsorship-final-terminal-step-${value.suffix}`
      const finalItemId = `p3-sponsorship-final-item-${value.suffix}`
      const terminalInput = (binding: NonNullable<Awaited<ReturnType<typeof captureCandidate>>>) => {
        const responseText = buildGroundedTaskGraphFinalResponse(binding)
        const usage = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
        const final = finalizeTurn({ goal: "Check saved job sponsorship evidence", verification: { ok: true, evidenceRefs: [], businessChecks: [] },
          terminalReason: "goal_satisfied", usage, stepCount: 1, toolCallCount: 0, response: responseText,
          summaryOverride: formatTaskGraphFinalSummary(binding.summary) })
        const manifest = buildTaskGraphFinalSourceManifest(binding, finalItemId)
        return { owner: terminalIdentity, stepId: terminalStepId, finalItemId,
          finalContent: toRepositoryJson({ text: responseText, final, ...(manifest ? { taskGraphSources: manifest } : {}) }),
          response: serializeFinalResponse(final), stepCount: 1, toolCallCount: 0, usage, now: new Date(),
          [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }
      }
      const guardTransactions: string[] = []
      const guard = createCanonicalTurnTerminalGuard({ enabled: true,
        // The witness isolates sponsorship final-proof revalidation; its Scout sources and sponsorship reviewers are real PG-backed paths.
        nativeVerification: { checkTerminal: async () => ({ nativeVerificationPassed: true }) },
        checkRootGraph: async (client, nativePassed, admission) => {
          const transaction = await client.query<{ txid: string }>("SELECT txid_current()::text AS txid")
          guardTransactions.push(String(transaction.rows[0]?.txid))
          return checkTaskGraphTerminalVerification(client, currentRootLease, root.id, nativePassed, true, admission)
        },
      })
      if (!guard) throw new Error("Canonical TaskGraph terminal guard was unavailable")
      const inspectCandidate = async (binding: NonNullable<Awaited<ReturnType<typeof captureCandidate>>>) => {
        const client = await db.connect()
        try {
          await client.query("BEGIN")
          await client.query("SELECT set_config('app.user_id', $1, true)", [value.userId])
          const result = await guard(client, terminalInput(binding))
          await client.query("ROLLBACK")
          return result
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined)
          throw error
        } finally { client.release() }
      }
      const assertNoTerminalSideEffects = async () => {
        const state = await db.query<{ turnStatus: string; rootStatus: string; finals: number; completions: number }>(`SELECT turn."status" AS "turnStatus",
          root."status" AS "rootStatus", (SELECT COUNT(*)::int FROM "agent_items" AS item WHERE item."turnId" = turn."id"
            AND item."taskId" = root."id" AND item."type" = 'agent_message' AND item."phase" = 'final_answer') AS "finals",
          (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."turnId" = turn."id" AND event."type" = 'turn.completed') AS "completions"
          FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId"
          WHERE turn."id" = $1 AND turn."userId" = $2`, [value.turnId, value.userId])
        expect(state.rows).toEqual([{ turnStatus: "in_progress", rootStatus: "running", finals: 0, completions: 0 }])
      }

      const rejectStaleCandidateCommit = async (binding: NonNullable<Awaited<ReturnType<typeof captureCandidate>>>) => {
        const currentGraph = await inspectCurrentGraph()
        expect(currentGraph.ok).toBe(true)
        await expect(inspectCandidate(binding)).resolves.toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
        await expect(commitTurnTerminal(db, terminalInput(binding), guard)).rejects.toThrow("task_graph_verification_unverified")
        await assertNoTerminalSideEffects()
      }

      const { step: finalStep, state: terminalState } = await startRootStep(terminalStepId)
      await persistRootAgenda(finalStep, terminalState)
      await engine.updateStep({ owner: rootIdentity(), stepId: finalStep.id, status: "completed", finishReason: "stop", errorCode: null,
        inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
      await engine.appendEvent({ owner: terminalIdentity, id: `p3-sponsorship-final-step-event-${value.suffix}`, itemId: null,
        type: "step.completed", correlationId: terminalStepId, causationId: null,
        idempotencyKey: `turn:${value.turnId}:event:step-completed:${terminalStepId}`,
        payload: { taskId: root.id, stepId: terminalStepId, status: "completed" } })

      const sourceCandidate = await captureCandidate(twoJobProjection)
      await db.query(`UPDATE "Job" SET "description" = 'Source changed after candidate capture.' WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId])
      await rejectStaleCandidateCommit(sourceCandidate)
      await db.query(`UPDATE "Job" SET "description" = $3 WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId,
        finalProofSourceDescription("available", sourceMode)])

      const labelCandidate = await captureCandidate(twoJobProjection)
      await db.query(`UPDATE "Job" SET "company" = 'Changed Employer' WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId])
      await rejectStaleCandidateCommit(labelCandidate)
      await db.query(`UPDATE "Job" SET "company" = 'Fixture Employer 1' WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId])

      const graphCandidate = await captureCandidate(twoJobProjection)
      const graphItemId = taskGraphItemId(root.id)
      const oldGraphRevision = await db.query<{ revision: number }>(`SELECT "revision" FROM "agent_items"
        WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "type" = 'task_graph'`,
      [graphItemId, value.sessionId, value.turnId, root.id])
      expect(oldGraphRevision.rows).toHaveLength(1)
      expect(graphCandidate.graphRevision).toBe(Number(oldGraphRevision.rows[0]?.revision))
      const { step: graphStep, state: graphState } = await startRootStep(`p3-sponsorship-final-graph-drift-${value.suffix}`)
      await persistRootAgenda(graphStep, graphState)
      const driftScope: TaskGraphNativeCommandInput["scope"] = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
        rootTaskId: root.id, parentTaskId: root.id, stepId: graphStep.id, turnLeaseOwner: currentRootLease.ownerId,
        turnLeaseVersion: currentRootLease.leaseVersion, parentLeaseOwner: currentRootLease.ownerId, parentAttemptCount: 1 }
      const driftReceipt = await appendNative({ scope: driftScope, request: { kind: "spawn",
        idempotencyKey: `sponsorship-final-graph-drift-${value.suffix}`, role: "scout", taskType: "job_discovery",
        goal: "Read one additional saved Job", constraints: ["Use only the requested owner-scoped saved Job."],
        successCriteria: ["Return the exact saved Job as a completed Scout candidate."], allowedActions: ["jobs.get"], context: {} },
        outputSchemaMarker: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" } })
      const spawnedGraphRevision = await db.query<{ revision: number }>(`SELECT "revision" FROM "agent_items"
        WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "type" = 'task_graph'`,
      [graphItemId, value.sessionId, value.turnId, root.id])
      expect(spawnedGraphRevision.rows).toHaveLength(1)
      expect(Number(spawnedGraphRevision.rows[0]?.revision)).toBeGreaterThan(Number(oldGraphRevision.rows[0]?.revision))
      await engine.updateStep({ owner: rootIdentity(), stepId: graphStep.id, status: "completed", finishReason: "stop", errorCode: null,
        inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
      const driftOwnerId = `p3-sponsorship-final-drift-scout-owner-${value.suffix}`
      const driftTask = await tasks.claim({ taskId: driftReceipt.child.taskId, sessionId: value.sessionId, ownerId: driftOwnerId, policy, now: new Date() })
      if (!driftTask) throw new Error("Graph-drift Scout did not acquire a lease")
      const driftChild = subagentLease(driftTask, driftOwnerId)
      childLeaseById.set(driftChild.id, driftChild)
      const driftIdentity = executionOwnerFence({ kind: "task", lease: driftChild })
      const driftSourceStep = await startStep(driftIdentity, `p3-sponsorship-final-drift-source-${value.suffix}`)
      const driftCallId = `p3-sponsorship-final-drift-jobs-get-${value.suffix}`
      let driftSourceReceipt: PersistedToolExecutionReceipt | undefined
      const driftRead = await execute({ identity: driftIdentity, router: runtimeForScout().router, actorRole: "subagent", capabilities: [],
        stepId: driftSourceStep.id, ordinal: driftSourceStep.ordinal, call: { id: driftCallId, name: "jobs.get", arguments: { jobId: value.unlistedJobId } },
        onResultItemPersisted: receipt => { driftSourceReceipt = receipt } })
      expect(driftRead.status).toBe("completed")
      const driftReadOutput = driftRead.output as { job?: { id?: unknown } | null }
      expect(driftReadOutput.job?.id).toBe(value.unlistedJobId)
      await assertPersistedJobSourceProof({ pool: db, value, rootTaskId: root.id, child: driftChild, stepId: driftSourceStep.id,
        jobId: value.unlistedJobId, receipt: driftSourceReceipt })
      await engine.updateStep({ owner: driftIdentity, stepId: driftSourceStep.id, status: "completed", finishReason: "stop", errorCode: null,
        inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
      await suspendOnTask(driftChild.id, "graph-drift-source")
      await finishScout({ pool: db, tasks, store: engine, router: runtimeForScout().router, child: driftChild, jobId: value.unlistedJobId, candidateIndex: 2,
        url: "https://jobs.example.test/unlisted" })
      let terminalObservations = (await resumeAfterWait("graph-drift-source")).snapshot.toolObservations
      let omittedSourceProof: Readonly<{ child: SubagentLease; stepId: string; receipt: PersistedToolExecutionReceipt }> | undefined
      const overflowGroups: readonly (readonly string[])[] = [value.overflowJobIds.slice(0, 3), value.overflowJobIds.slice(3)]
      let candidateIndex = 3
      for (const [groupIndex, jobIds] of overflowGroups.entries()) {
        const { step: planStep, state } = await startRootStep(`p3-sponsorship-final-overflow-plan-${value.suffix}-${groupIndex}`)
        await persistRootAgenda(planStep, state)
        const scope: TaskGraphNativeCommandInput["scope"] = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
          rootTaskId: root.id, parentTaskId: root.id, stepId: planStep.id, turnLeaseOwner: currentRootLease.ownerId,
          turnLeaseVersion: currentRootLease.leaseVersion, parentLeaseOwner: currentRootLease.ownerId, parentAttemptCount: 1 }
        const spawned = await appendNative({ scope, request: { kind: "spawn",
          idempotencyKey: `sponsorship-final-overflow-${value.suffix}-${groupIndex}`, role: "scout", taskType: "job_discovery",
          goal: "Read the assigned saved Job listings", constraints: ["Use only the requested owner-scoped saved Jobs."],
          successCriteria: ["Return each exact saved Job as a completed Scout candidate."], allowedActions: ["jobs.get"], context: {} },
          outputSchemaMarker: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" } })
        expect(spawned.child).toMatchObject({ role: "scout", taskType: "job_discovery", status: "queued" })
        await engine.updateStep({ owner: rootIdentity(), stepId: planStep.id, status: "completed", finishReason: "tool_calls",
          errorCode: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
        const ownerId = `p3-sponsorship-final-overflow-owner-${value.suffix}-${groupIndex}`
        const claimed = await tasks.claim({ taskId: spawned.child.taskId, sessionId: value.sessionId, ownerId, policy, now: new Date() })
        if (!claimed) throw new Error("Overflow Scout did not acquire a lease")
        const child = subagentLease(claimed, ownerId)
        childLeaseById.set(child.id, child)
        const identity = executionOwnerFence({ kind: "task", lease: child })
        const sourceStep = await startStep(identity, `p3-sponsorship-final-overflow-source-${value.suffix}-${groupIndex}`)
        const candidateInputs: { jobId: string; candidateIndex: number; url: string }[] = []
        for (const [jobIndex, jobId] of jobIds.entries()) {
          const index = candidateIndex++
          let receipt: PersistedToolExecutionReceipt | undefined
          const read = await execute({ identity, router: runtimeForScout().router, actorRole: "subagent", capabilities: [],
            stepId: sourceStep.id, ordinal: sourceStep.ordinal + jobIndex,
            call: { id: `p3-sponsorship-final-overflow-get-${value.suffix}-${index}`, name: "jobs.get", arguments: { jobId } },
            onResultItemPersisted: value => { receipt = value } })
          expect(read.status).toBe("completed")
          expect((read.output as { job?: { id?: unknown } | null }).job?.id).toBe(jobId)
          await assertPersistedJobSourceProof({ pool: db, value, rootTaskId: root.id, child, stepId: sourceStep.id, jobId, receipt })
          if (!receipt) throw new Error("Overflow Scout source receipt was not persisted")
          if (jobId === value.overflowJobIds[5]) omittedSourceProof = { child, stepId: sourceStep.id, receipt }
          candidateInputs.push({ jobId, candidateIndex: index, url: `https://jobs.example.test/overflow-${value.overflowJobIds.indexOf(jobId) + 1}` })
        }
        await engine.updateStep({ owner: identity, stepId: sourceStep.id, status: "completed", finishReason: "stop", errorCode: null,
          inputTokens: jobIds.length, outputTokens: jobIds.length, estimatedCostUsd: 0, now: new Date() })
        await suspendOnTask(child.id, `overflow-${groupIndex}`)
        await finishScout({ pool: db, tasks, store: engine, router: runtimeForScout().router, child,
          jobId: candidateInputs[0]!.jobId, candidateIndex: candidateInputs[0]!.candidateIndex,
          url: candidateInputs[0]!.url, additionalCandidates: candidateInputs.slice(1) })
        terminalObservations = (await resumeAfterWait(`overflow-${groupIndex}`)).snapshot.toolObservations
      }
      if (!omittedSourceProof || candidateIndex !== 9) throw new Error("Nine-job sponsorship proof fixture was incomplete")
      const omittedJobId = value.overflowJobIds[5]!
      const omittedReviewTaskId = await requestReview(2, false, terminalObservations, omittedJobId)
      await runAuditor(omittedReviewTaskId, "available", "omitted")
      const omittedControls = await db.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "sub_agent_tasks"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "parentTaskId" = $3
          AND "role" = 'auditor' AND "taskType" = 'native_verification'
          AND "expectedOutputSchema"->'target'->>'kind' = 'sponsorship_source'
          AND "expectedOutputSchema"->'target'->>'jobId' = $4`, [value.sessionId, value.turnId, root.id, omittedJobId])
      expect(omittedControls.rows[0]?.count).toBe(1)
      const currentGraphRevision = await db.query<{ revision: number }>(`SELECT "revision" FROM "agent_items"
        WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "type" = 'task_graph'`,
      [graphItemId, value.sessionId, value.turnId, root.id])
      expect(currentGraphRevision.rows).toHaveLength(1)
      const sourceStatus = (jobId: string): ExpectedStatus => {
        if (jobId === value.jobIds[0]) return sourceMode === "exact" ? "supported" : "inconclusive"
        if (jobId === value.jobIds[1]) return sourceMode === "exact" ? "not_supported" : "inconclusive"
        return "not_checked"
      }
      const candidateRows = [
        ...value.jobIds.map((jobId, index) => ({ jobId, jobLabel: `Fixture Employer ${index + 1} — Backend Engineer — Ireland`, status: sourceStatus(jobId) })),
        { jobId: value.unlistedJobId, jobLabel: "Unlisted Employer — Backend Engineer — Ireland", status: "not_checked" as const },
        ...value.overflowJobIds.map((jobId, index) => ({ jobId, jobLabel: `Overflow Employer ${index + 1} — Backend Engineer — Ireland`,
          status: jobId === omittedJobId ? sourceStatus(jobId) : "not_checked" as const })),
      ].sort((left, right) => left.jobId < right.jobId ? -1 : left.jobId > right.jobId ? 1 : 0)
      expect(candidateRows).toHaveLength(9)
      expect(new Set(candidateRows.map(item => item.jobId)).size).toBe(9)
      const omittedCandidate = candidateRows[8]
      expect(omittedCandidate?.jobId).toBe(omittedJobId)
      const displayedRows = candidateRows.slice(0, 8)
      const terminalProjection: ExpectedSponsorshipProjection = {
        statusSet: [...new Set(displayedRows.map(item => item.status))],
        rows: displayedRows.map(({ jobLabel, status }) => ({ jobLabel, status })),
      }
      const terminalBinding = await captureCandidate(terminalProjection)
      expect(terminalBinding.graphRevision).toBe(Number(currentGraphRevision.rows[0]?.revision))
      expect(terminalBinding.sponsorshipFinalProofDigests).toHaveLength(9)
      expect(readFinalSponsorshipOmittedCount(terminalBinding.summary)).toBe(1)
      expect(readFinalSponsorshipRows(terminalBinding.summary)).toHaveLength(8)
      expect(readFinalSponsorshipRows(terminalBinding.summary)?.some(row => row.label.includes("Overflow Employer 6"))).toBe(false)
      const finalStatuses = readFinalSponsorshipStatuses(terminalBinding.summary)
      expect(finalStatuses && new Set(finalStatuses)).toEqual(new Set(terminalProjection.statusSet))
      const unlistedRow = readFinalSponsorshipRows(terminalBinding.summary)?.find(row => row.label.includes("Unlisted Employer"))
      expect(unlistedRow).toMatchObject({ status: "not_checked" })
      expect(unlistedRow?.label).toMatch(/^Job \d+ — Unlisted Employer — Backend Engineer — Ireland$/)
      // The current graph passes before the stale candidate is rechecked. This
      // commit therefore exercises graph-binding equality, then proves rollback.
      await rejectStaleCandidateCommit(graphCandidate)

      const rejectMissingOmittedSourceProof = async () => {
        const source = omittedSourceProof!
        const client = await db.connect()
        let open = false
        let result: Awaited<ReturnType<typeof guard>>
        try {
          await client.query("BEGIN")
          open = true
          await client.query("SELECT set_config('app.user_id', $1, true)", [value.userId])
          const deleted = await client.query(`DELETE FROM "agent_tool_source_proofs"
            WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "taskId" = $5
              AND "attemptCount" = $6 AND "stepId" = $7 AND "toolCallId" = $8 AND "resultItemId" = $9
              AND "resultItemRevision" = $10 AND "jobId" = $11`, [value.userId, value.sessionId, value.turnId, root.id,
            source.child.id, source.child.attemptCount, source.stepId, source.receipt.toolCallId, source.receipt.resultItem.id,
            source.receipt.resultItem.revision, omittedJobId])
          expect(deleted.rowCount).toBe(1)
          result = await guard(client, terminalInput(terminalBinding))
          await client.query("ROLLBACK"); open = false
        } catch (error) {
          if (open) await client.query("ROLLBACK").catch(() => undefined)
          throw error
        } finally { client.release() }
        expect(result!).toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
        await assertNoTerminalSideEffects()
        const restoredProof = await db.query(`SELECT 1 FROM "agent_tool_source_proofs"
          WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "taskId" = $5
            AND "attemptCount" = $6 AND "stepId" = $7 AND "toolCallId" = $8 AND "resultItemId" = $9 AND "jobId" = $10` ,
        [value.userId, value.sessionId, value.turnId, root.id, source.child.id, source.child.attemptCount,
          source.stepId, source.receipt.toolCallId, source.receipt.resultItem.id, omittedJobId])
        expect(restoredProof.rowCount).toBe(1)
      }
      await rejectMissingOmittedSourceProof()
      await rejectStaleCandidateCommit(terminalBinding)
      await db.query(`UPDATE "Job" SET "description" = $3 WHERE "id" = $1 AND "userId" = $2`,
        [omittedJobId, value.userId, finalProofSourceDescription("available", sourceMode)])
      await expect(inspectCandidate(terminalBinding)).resolves.toMatchObject({ ok: true })

      const ambiguousJobId = value.jobIds[0]!
      const { step: duplicatePlanStep, state: duplicatePlanState } = await startRootStep(`p3-sponsorship-final-ambiguous-plan-${value.suffix}`)
      await persistRootAgenda(duplicatePlanStep, duplicatePlanState)
      const duplicateScope: TaskGraphNativeCommandInput["scope"] = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
        rootTaskId: root.id, parentTaskId: root.id, stepId: duplicatePlanStep.id, turnLeaseOwner: currentRootLease.ownerId,
        turnLeaseVersion: currentRootLease.leaseVersion, parentLeaseOwner: currentRootLease.ownerId, parentAttemptCount: 1 }
      const duplicateSpawn = await appendNative({ scope: duplicateScope, request: { kind: "spawn",
        idempotencyKey: `sponsorship-final-ambiguous-${value.suffix}`, role: "scout", taskType: "job_discovery",
        goal: "Re-read the first saved Job independently", constraints: ["Use only the requested owner-scoped saved Job."],
        successCriteria: ["Return the exact saved Job as a completed Scout candidate."], allowedActions: ["jobs.get"], context: {} },
        outputSchemaMarker: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" } })
      await engine.updateStep({ owner: rootIdentity(), stepId: duplicatePlanStep.id, status: "completed", finishReason: "tool_calls",
        errorCode: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
      const duplicateOwnerId = `p3-sponsorship-final-ambiguous-owner-${value.suffix}`
      const duplicateTask = await tasks.claim({ taskId: duplicateSpawn.child.taskId, sessionId: value.sessionId, ownerId: duplicateOwnerId, policy, now: new Date() })
      if (!duplicateTask) throw new Error("Independent omitted-Job Scout did not acquire a lease")
      const duplicateChild = subagentLease(duplicateTask, duplicateOwnerId)
      childLeaseById.set(duplicateChild.id, duplicateChild)
      const duplicateIdentity = executionOwnerFence({ kind: "task", lease: duplicateChild })
      const duplicateSourceStep = await startStep(duplicateIdentity, `p3-sponsorship-final-ambiguous-source-${value.suffix}`)
      let duplicateSourceReceipt: PersistedToolExecutionReceipt | undefined
      const duplicateRead = await execute({ identity: duplicateIdentity, router: runtimeForScout().router, actorRole: "subagent", capabilities: [],
        stepId: duplicateSourceStep.id, ordinal: duplicateSourceStep.ordinal,
        call: { id: `p3-sponsorship-final-ambiguous-get-${value.suffix}`, name: "jobs.get", arguments: { jobId: ambiguousJobId } },
        onResultItemPersisted: receipt => { duplicateSourceReceipt = receipt } })
      expect(duplicateRead.status).toBe("completed")
      expect((duplicateRead.output as { job?: { id?: unknown } | null }).job?.id).toBe(ambiguousJobId)
      await assertPersistedJobSourceProof({ pool: db, value, rootTaskId: root.id, child: duplicateChild,
        stepId: duplicateSourceStep.id, jobId: ambiguousJobId, receipt: duplicateSourceReceipt })
      await engine.updateStep({ owner: duplicateIdentity, stepId: duplicateSourceStep.id, status: "completed", finishReason: "stop",
        errorCode: null, inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
      await suspendOnTask(duplicateChild.id, "ambiguous-source")
      await finishScout({ pool: db, tasks, store: engine, router: runtimeForScout().router, child: duplicateChild,
        jobId: ambiguousJobId, candidateIndex: 9, url: "https://jobs.example.test/role-1" })
      const duplicateObservations = (await resumeAfterWait("ambiguous-source")).snapshot.toolObservations
      const duplicateReview = await requestReview(3, false, duplicateObservations, ambiguousJobId)
      await runAuditor(duplicateReview, "available", "ambiguous-first-job")
      const ambiguousControls = await db.query<{ count: number }>(`SELECT COUNT(*)::int AS "count" FROM "sub_agent_tasks"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "rootTaskId" = $3 AND "parentTaskId" = $3
          AND "role" = 'auditor' AND "taskType" = 'native_verification'
          AND "expectedOutputSchema"->'target'->>'kind' = 'sponsorship_source'
          AND "expectedOutputSchema"->'target'->>'jobId' = $4`, [value.sessionId, value.turnId, root.id, ambiguousJobId])
      expect(ambiguousControls.rows[0]?.count).toBe(2)
      await rejectStaleCandidateCommit(terminalBinding)
      const ambiguousProjection: ExpectedSponsorshipProjection = {
        statusSet: [...new Set(terminalProjection.rows.map(row => row.jobLabel.startsWith("Fixture Employer 1 —")
          ? "unavailable" as const : row.status))],
        rows: terminalProjection.rows.map(row => row.jobLabel.startsWith("Fixture Employer 1 —") ? { ...row, status: "unavailable" } : row),
      }
      const finalBinding = await captureCandidate(ambiguousProjection)
      expect(finalBinding.sponsorshipFinalProofDigests).toHaveLength(9)
      expect(readFinalSponsorshipOmittedCount(finalBinding.summary)).toBe(1)
      expect(readFinalSponsorshipRows(finalBinding.summary)).toHaveLength(8)
      expect(readFinalSponsorshipRows(finalBinding.summary)?.find(row => row.label.includes("Fixture Employer 1")))
        .toMatchObject({ status: "unavailable" })

      const finalText = buildGroundedTaskGraphFinalResponse(finalBinding)
      if (sourceMode === "exact") {
        expect(finalText).toContain("supported 0, not supported 1")
      } else {
        expect(finalText).toContain("inconclusive")
      }
      expect(finalText).toContain("Fixture Employer 1 — Backend Engineer — Ireland: unavailable")
      expect(finalText).toContain("Unlisted Employer")
      expect(finalText).toContain("not checked")
      expect(finalText).not.toContain(value.jobIds[0])
      expect(finalText).not.toContain(value.jobIds[1])
      expect(finalText).not.toContain(value.unlistedJobId)
      expect(finalText).not.toContain("PRIVATE-SPONSORSHIP-FINAL-CANARY")
      expect(finalText).toContain("1 additional job has no displayed status")
      expect(finalText).toContain("Listing text only; not employer policy or eligibility.")
      expect(finalText).not.toContain("Overflow Employer 6")
      expect(finalText).not.toContain(omittedJobId)
      const currentDecision = await inspectCandidate(finalBinding)
      expect(currentDecision.ok).toBe(true)

      const committed = await commitTurnTerminal(db, terminalInput(finalBinding), guard)
      expect(committed.status).toBe("completed")
      expect(new Set(guardTransactions).size).toBe(guardTransactions.length)
      expect(guardTransactions.some(txid => candidateTransactions.includes(txid))).toBe(false)
      expect(guardTransactions.length).toBeGreaterThanOrEqual(5)
      const saved = await db.query<{ status: string; finalResponse: string; rootStatus: string; terminalEvents: number; finalItems: number }>(`SELECT turn."status", turn."finalResponse",
        root."status" AS "rootStatus", (SELECT COUNT(*)::int FROM "agent_events" AS event WHERE event."sessionId" = turn."sessionId"
          AND event."turnId" = turn."id" AND event."taskId" = root."id" AND event."type" = 'turn.completed') AS "terminalEvents",
        (SELECT COUNT(*)::int FROM "agent_items" AS item WHERE item."sessionId" = turn."sessionId" AND item."turnId" = turn."id"
          AND item."taskId" = root."id" AND item."type" = 'agent_message' AND item."phase" = 'final_answer') AS "finalItems"
        FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId"
          AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id" AND root."rootTaskId" = root."id"
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND root."id" = $4`,
      [value.turnId, value.sessionId, value.userId, root.id])
      expect(saved.rows).toHaveLength(1)
      expect(saved.rows[0]).toMatchObject({ status: "completed", rootStatus: "completed", terminalEvents: 1, finalItems: 1 })
      expect(saved.rows[0]?.finalResponse).toBe(terminalInput(finalBinding).response)
      expect(saved.rows[0]?.finalResponse).not.toContain("PRIVATE-SPONSORSHIP-FINAL-CANARY")
      expect(await db.query(`SELECT "id" FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3
        AND "taskId" = $4 AND "type" = 'agent_message' AND "phase" = 'final_answer'`, [finalItemId, value.sessionId, value.turnId, root.id]))
        .toMatchObject({ rows: [expect.objectContaining({ id: finalItemId })] })
    } finally { await manager.shutdown() }
  }, 120_000)

  it.each(["all", "any", "exact-available", "exact-unavailable"] as const)(
    "rebinds a consumed async %s wait to current same-owner source and keeps excerpts out of public events", async (scenario: Scenario) => {
    const db = pool
    if (!db) throw new Error("Disposable PostgreSQL fixture was not initialized")
    const value = fixture()
    const mode: WaitMode = scenario === "all" ? "all" : "any"
    const privateReviewDescription = scenario === "any"
      ? `For this Backend Engineer role in Ireland, work visa sponsorship is available. PRIVATE-SPONSORSHIP-REVIEW-CANARY. ${"Additional listing details. ".repeat(285)}`
      : scenario === "exact-available"
        ? "For this Backend Engineer role in Ireland, work visa sponsorship is available."
        : scenario === "exact-unavailable"
          ? "For this Backend Engineer role in Ireland, work visa sponsorship is unavailable."
          : ""
    if (scenario === "any") expect(Buffer.byteLength(privateReviewDescription, "utf8")).toBeLessThanOrEqual(8 * 1024)
    await seed(db, value)
    if (mode === "any") {
      await db.query(`UPDATE "agent_turns" SET "input" = $2::jsonb WHERE "id" = $1`, [value.turnId, JSON.stringify({
        goal: "Check saved job sponsorship evidence", intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
        sponsorshipTargetCountry: { schemaVersion: OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION, countryCode: "IE" },
      })])
      await db.query(`UPDATE "Job" SET "description" = $3, "url" = $4, "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId, privateReviewDescription,
        "https://jobs.example.test/role-1"])
    }

    const turnLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId, ownerId: value.ownerId }, new Date(), 300_000)
    const rootStore = createPgRootTaskStore(db)
    const root = await rootStore.ensure({ lease: turnLease, goal: "Check saved job sponsorship evidence",
      allowedActions: ["agent.wait", "jobs.get", "agent.review_sponsorship"], modelProfileSnapshot: MODEL,
      toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 12, maxToolCalls: 24 } } })
    const tasks = new PgSubagentTaskStore(db, 300_000)
    const policy = defaultSubagentPolicy()
    const childLeases: SubagentLease[] = []
    for (let index = 0; index < value.jobIds.length; index += 1) {
      const child = await tasks.create({ userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
        parentTaskId: root.id, role: "scout", taskType: "job_discovery", goal: `Inspect fixture listing ${index + 1}`,
        allowedActions: ["jobs.get"], context: {}, expectedOutputSchema: {}, policy })
      const ownerId = `p3-sponsorship-private-child-owner-${value.suffix}-${index}`
      const claimed = await tasks.claim({ taskId: child.id, sessionId: value.sessionId, ownerId, policy, now: new Date() })
      if (!claimed) throw new Error(`Fixture Scout ${index + 1} did not acquire a lease`)
      const childLease = subagentLease(claimed, ownerId)
      childLeases.push(childLease)
    }

    const engine = createPgTurnEngineStore(db, undefined, { enableJobSourceProofWrites: true })
    const lifecycleSink = new InMemoryToolLifecycleSink()
    let currentRootLease: TurnLease = turnLease
    const childLeaseById = new Map(childLeases.map(lease => [lease.id, lease]))
    const runtime = createWorkerToolRuntime(db, {
      sink: lifecycleSink,
      resolveOwner: context => {
        if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
        const lease = context.taskId ? childLeaseById.get(context.taskId) : undefined
        if (lease) return { kind: "task", lease }
        throw new Error("Fixture lifecycle owner was not found")
      },
    }, makePolicy(), { manager: new AgentTreeManager(tasks), wait: createPgDurableWaitPort(db) })

    // Each child performs a real owner-scoped jobs.get through the production
    // ToolLifecycle capture and the TurnEngineStore's canonical proof writer.
    for (let index = 0; index < childLeases.length; index += 1) {
      const child = childLeases[index]!
      const identity = executionOwnerFence({ kind: "task", lease: child })
      const stepId = `p3-sponsorship-private-child-step-${value.suffix}-${index}`
      const step = await engine.startStep({ owner: identity, stepId, ordinal: 0, attempt: child.attemptCount,
        inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
      let persistedReceipt: PersistedToolExecutionReceipt | undefined
      const output = await invokeTool({ identity, store: engine, router: runtime.router, actorRole: "subagent", capabilities: [], stepId: step.id,
        onResultItemPersisted: receipt => { persistedReceipt = receipt },
        call: { id: `p3-sponsorship-private-jobs-get-${value.suffix}-${index}`, name: "jobs.get", arguments: { jobId: value.jobIds[index] } } }) as unknown
      if (scenario.startsWith("exact-") || mode !== "any" || index !== 0) {
        const inlineOutput = output as { job?: { id?: string; description?: string | null } | null }
        expect(inlineOutput.job?.id).toBe(value.jobIds[index])
        const expectedDescription = index === 0 && scenario.startsWith("exact-")
          ? privateReviewDescription : `${SOURCE_CANARY} listing-${index + 1}`
        expect(inlineOutput.job?.description).toBe(expectedDescription)
      }
      await assertPersistedJobSourceProof({ pool: db, value, rootTaskId: root.id, child, stepId: step.id,
        jobId: value.jobIds[index]!, receipt: persistedReceipt })
      if (scenario === "any" && index === 0) {
        const receipt = persistedReceipt
        if (!receipt) throw new Error("Fixture jobs.get did not persist its result item identity")
        const storedResultRows = await db.query<{ status: string; revision: number; content: unknown }>(`SELECT "status", "revision", "content"
          FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "stepId" = $5
            AND "type" = 'tool_result' AND "status" = 'completed' AND "phase" IS NULL AND "revision" = $6`,
        [receipt.resultItem.id, value.sessionId, value.turnId, child.id, step.id, receipt.resultItem.revision])
        expect(storedResultRows.rows).toHaveLength(1)
        expect(storedResultRows.rows[0]).toMatchObject({ status: "completed", revision: receipt.resultItem.revision })
        const storedContent = storedResultRows.rows[0]!.content as { toolCallId?: unknown; output?: unknown; errorCode?: unknown }
        expect(storedContent.toolCallId).toBe(receipt.toolCallId)
        expect(storedContent.errorCode).toBeNull()
        const archive = storedContent.output as { $ref?: unknown; sizeBytes?: unknown; sha256?: unknown } | undefined
        expect(Object.keys(archive ?? {}).sort()).toEqual(["$ref", "sha256", "sizeBytes"])
        expect(typeof archive?.$ref === "string" && Number(archive.sizeBytes) > 8 * 1024
          && typeof archive.sha256 === "string" && /^[a-f0-9]{64}$/.test(archive.sha256)).toBe(true)
        if (typeof archive?.$ref !== "string") throw new Error("Fixture review jobs.get did not archive its result")
        const archiveRows = await db.query<{ userId: string; sessionId: string; turnId: string; stepId: string; taskId: string;
          toolCallId: string; sha256: string; byteCount: number; sanitizedJson: unknown }>(`SELECT "userId", "sessionId", "turnId", "stepId", "taskId",
            "toolCallId", "sha256", "byteCount", "sanitizedJson" FROM "agent_tool_result_references"
          WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "stepId" = $5 AND "taskId" = $6 AND "toolCallId" = $7`,
        [archive.$ref, value.userId, value.sessionId, value.turnId, step.id, child.id, receipt.toolCallId])
        expect(archiveRows.rows).toHaveLength(1)
        const archived = archiveRows.rows[0]!
        expect(archived).toMatchObject({ userId: value.userId, sessionId: value.sessionId, turnId: value.turnId,
          stepId: step.id, taskId: child.id, toolCallId: receipt.toolCallId, sha256: archive.sha256 })
        expect(archived.byteCount).toBeGreaterThan(8 * 1024)
        expect(archived.byteCount).toBe(Number(archive.sizeBytes))
        const archivedJob = (archived.sanitizedJson as { job?: { id?: unknown; description?: unknown } }).job
        expect(archivedJob?.id).toBe(value.jobIds[0])
        expect(typeof archivedJob?.description === "string" && archivedJob.description === privateReviewDescription).toBe(true)
      }
      await engine.updateStep({ owner: identity, stepId: step.id, status: "completed", finishReason: "stop", errorCode: null,
        inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
    }

    const rootIdentity = executionOwnerFence({ kind: "turn", taskId: root.id, lease: turnLease })
    const rootWaitStep = await engine.startStep({ owner: rootIdentity, stepId: `p3-sponsorship-private-root-wait-${value.suffix}`,
      ordinal: 0, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
    const durable = createPgDurableWaitPort(db)
    const waitIdKey = `p3-sponsorship-private-wait-${value.suffix}`
    let allPartialRaceApplied = false
    const waitPort = {
      wait: async (invocation: Parameters<typeof durable.wait>[0]) => {
        // executeWaitSubagents has already read both children at this point.
        // Completing A here makes the real DB wait store observe a partial
        // matched set while its persisted original tool snapshot still lags.
        if (mode === "all" && !allPartialRaceApplied) {
          allPartialRaceApplied = true
          await finishScout({ pool: db, tasks, store: engine, router: runtime.router, child: childLeases[0]!, jobId: value.jobIds[0], candidateIndex: 0 })
        }
        return durable.wait(invocation)
      },
      cancel: durable.cancel?.bind(durable),
    }
    const waitRuntime = createWorkerToolRuntime(db, {
      sink: lifecycleSink,
      resolveOwner: context => {
        if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
        const lease = context.taskId ? childLeaseById.get(context.taskId) : undefined
        if (lease) return { kind: "task", lease }
        throw new Error("Fixture lifecycle owner was not found")
      },
    }, makePolicy(), { manager: new AgentTreeManager(tasks), wait: waitPort })
    const rootOptions = toolOptions({ identity: rootIdentity, store: engine, router: waitRuntime.router,
      actorRole: "orchestrator", capabilities: ["canManageChildren"] })
    const rootCallId = `p3-sponsorship-private-root-wait-call-${value.suffix}`
    const rawWaitOutput = await executeToolWithItems(rootOptions, new TurnExecutionEventWriter(rootOptions), rootWaitStep,
      { id: rootCallId, name: "agent.wait", arguments: { idempotencyKey: waitIdKey, taskIds: childLeases.map(child => child.id), mode, timeoutMs: 30_000 } },
      () => new Date())
    expect(rawWaitOutput.status).toBe("completed")
    expect(rawWaitOutput.output).toMatchObject({ status: "waiting", taskIds: childLeases.map(child => child.id) })
    const initial = rawWaitOutput.output as { waitId: string; matchedTaskIds: string[]; tasks: Array<{ status: string }> }
    expect(initial.waitId).toMatch(/^wait-/)
    expect(initial.matchedTaskIds).toEqual(mode === "all" ? [childLeases[0]!.id] : [])
    expect(initial.tasks.map(task => task.status)).toEqual(["running", "running"])

    await engine.updateStep({ owner: rootIdentity, stepId: rootWaitStep.id, status: "waiting_for_tool", finishReason: "tool_calls", errorCode: null,
      inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
    const handoff = await durable.suspendAndRelease({ lease: turnLease, waitId: initial.waitId, now: new Date() })
    expect(handoff).toMatchObject({ handoff: "suspended", waitStatus: "waiting" })

    // A still-running child may need another model step after Root's wait step.
    // Step ordinals are Turn-global, so this child step sits between the wait
    // and the Root's resumed step and must not hide the nearest Root wait.
    const completingChildIndex = mode === "any" ? 0 : 1
    const completingChild = childLeases[completingChildIndex]!
    const completingChildIdentity = executionOwnerFence({ kind: "task", lease: completingChild })
    const interleavedChildStep = await engine.startStep({ owner: completingChildIdentity,
      stepId: `p3-sponsorship-private-child-interleave-${value.suffix}`, ordinal: 0,
      attempt: completingChild.attemptCount, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
    expect(interleavedChildStep.ordinal).toBe(rootWaitStep.ordinal + 1)
    await engine.updateStep({ owner: completingChildIdentity, stepId: interleavedChildStep.id, status: "completed",
      finishReason: "stop", errorCode: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, now: new Date() })
    await finishScout({ pool: db, tasks, store: engine, router: runtime.router, child: completingChild, jobId: value.jobIds[completingChildIndex]!, candidateIndex: completingChildIndex })
    const resolver = await reconcileDurableWaits(db, { ownerId: `p3-sponsorship-private-resolver-${value.suffix}`, now: new Date() })
    expect(resolver.resolved).toBe(1)
    expect(resolver.woken).toBe(1)
    // any resolves on A; B can complete afterward without joining the matched set.
    if (mode === "any") await finishScout({ pool: db, tasks, store: engine, router: runtime.router, child: childLeases[1]!, jobId: value.jobIds[1], candidateIndex: 1 })

    currentRootLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId,
      ownerId: `p3-sponsorship-private-resume-${value.suffix}` }, new Date(), 300_000)
    const resumedRoot = await rootStore.ensure({ lease: currentRootLease, goal: "Check saved job sponsorship evidence",
      allowedActions: ["agent.wait", "jobs.get", "agent.review_sponsorship"], modelProfileSnapshot: MODEL,
      toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 12, maxToolCalls: 24 } } })
    expect(resumedRoot.id).toBe(root.id)
    const restored = await loadCanonicalTurnState(db, currentRootLease, new Date(), { consumeWaitOutcomes: true })
    const durableProjection = restored.snapshot.toolObservations.filter(item => item.id === `wait-result:${initial.waitId}`)
    expect(durableProjection).toHaveLength(1)

    const resumedIdentity = executionOwnerFence({ kind: "turn", taskId: root.id, lease: currentRootLease })
    const currentStep = await engine.startStep({ owner: resumedIdentity, stepId: `p3-sponsorship-private-root-resume-${value.suffix}`,
      ordinal: 0, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
    expect(currentStep.ordinal).toBe(interleavedChildStep.ordinal + 1)
    const currentRoot = await pool!.query<{ parentTaskId: string | null; attemptCount: number }>(
      `SELECT "parentTaskId", "attemptCount" FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3`,
      [root.id, value.sessionId, value.turnId])
    expect(currentRoot.rows).toEqual([{ parentTaskId: null, attemptCount: 1 }])

    const readerInput = { userId: value.userId, sessionId: value.sessionId, turnId: value.turnId, taskId: root.id, rootTaskId: root.id,
      rootAttemptCount: Number(currentRoot.rows[0]?.attemptCount), turnLeaseOwner: currentRootLease.ownerId,
      turnLeaseVersion: currentRootLease.leaseVersion, stepId: currentStep.id }
    const context = await readPrivateSponsorshipContext(db, readerInput, restored.snapshot.toolObservations)
    const expectedCount = mode === "all" ? 2 : 1
    expect(context).toHaveLength(expectedCount)
    expect(context?.map(entry => entry.jobId).sort()).toEqual(mode === "all" ? [...value.jobIds].sort() : [value.jobIds[0]])
    const expectedSourceCanary = scenario === "any" ? "PRIVATE-SPONSORSHIP-REVIEW-CANARY"
      : mode === "all" ? SOURCE_CANARY : privateReviewDescription
    for (const entry of context ?? []) {
      const observation = entry.observation
      if (observation.status !== "inconclusive") throw new Error("Fixture source observation was not inconclusive")
      expect(observation.reason).toBe("interpretation_unverified")
      expect(observation.sourceContext?.trustBoundary).toBe("untrusted_saved_job_listing")
      expect(typeof observation.sourceContext?.descriptionExcerpt === "string"
        && observation.sourceContext.descriptionExcerpt.includes(expectedSourceCanary)).toBe(true)
    }

    const wrongOwner = await readPrivateSponsorshipContext(db, { ...readerInput, turnLeaseOwner: "foreign-private-reader-owner" }, restored.snapshot.toolObservations)
    expect(wrongOwner).toBeUndefined()

    if (mode === "any") {
      const currentRootAttempt = Number(currentRoot.rows[0]?.attemptCount)
      const reviewManager = new AgentTreeManager(tasks)
      const reviewRuntime = createWorkerToolRuntime(db, {
        sink: lifecycleSink,
        resolveOwner: context => {
          if (context.taskId === root.id) return { kind: "turn", taskId: root.id, lease: currentRootLease }
          const lease = context.taskId ? childLeaseById.get(context.taskId) : undefined
          if (lease) return { kind: "task", lease }
          throw new Error("Fixture lifecycle owner was not found")
        },
      }, makePolicy(), { manager: reviewManager, wait: durable, sponsorshipReviewEnabled: true,
        nativeCoordination: { enabled: true, turnLeaseOwner: currentRootLease.ownerId,
          turnLeaseVersion: currentRootLease.leaseVersion, parentLeaseOwner: currentRootLease.ownerId,
          parentAttemptCount: () => currentRootAttempt } })
      try {
        const reviewCallId = `p3-sponsorship-review-request-${value.suffix}`
        const review = await invokeTool({ identity: resumedIdentity, store: engine, router: reviewRuntime.router,
          actorRole: "orchestrator", capabilities: ["canManageChildren"], stepId: currentStep.id, ordinal: 1,
          call: { id: reviewCallId, name: "agent.review_sponsorship", arguments: { jobId: value.jobIds[0] } } }) as { taskId: string; status: string }
        expect(review.status).toBe("queued")
        await engine.updateStep({ owner: resumedIdentity, stepId: currentStep.id, status: "completed", finishReason: "tool_calls", errorCode: null,
          inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })

        const auditorWaitStep = await engine.startStep({ owner: resumedIdentity, stepId: `p3-sponsorship-review-wait-${value.suffix}`,
          ordinal: 2, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
        const auditorWaitCallId = `p3-sponsorship-review-wait-call-${value.suffix}`
        const auditorWait = await invokeTool({ identity: resumedIdentity, store: engine, router: reviewRuntime.router,
          actorRole: "orchestrator", capabilities: ["canManageChildren"], stepId: auditorWaitStep.id, ordinal: 2,
          call: { id: auditorWaitCallId, name: "agent.wait", arguments: { idempotencyKey: `p3-sponsorship-review-wait-key-${value.suffix}`,
            taskIds: [review.taskId], mode: "any", timeoutMs: 30_000 } } }) as { waitId: string; status: string }
        expect(auditorWait.status).toBe("waiting")
        await engine.updateStep({ owner: resumedIdentity, stepId: auditorWaitStep.id, status: "waiting_for_tool", finishReason: "tool_calls", errorCode: null,
          inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, now: new Date() })
        const auditorHandoff = await durable.suspendAndRelease({ lease: currentRootLease, waitId: auditorWait.waitId, now: new Date() })
        expect(auditorHandoff).toMatchObject({ handoff: "suspended", waitStatus: "waiting" })

        const reviewerPolarity = scenario === "exact-unavailable" ? "unavailable" : "available"
        const executed = await executeSponsorshipAuditor(db, { taskId: review.taskId, userId: value.userId,
          sessionId: value.sessionId, turnId: value.turnId, rootTaskId: root.id, polarity: reviewerPolarity })
        if (executed.outcome.status !== "completed") {
          throw new Error(`fixture_sponsorship_auditor_not_completed:${executed.failureDiagnostic ?? "diagnostic_unavailable"}`)
        }
        expect(executed.requests).toHaveLength(1)
        expect(executed.requests[0]?.tools).toEqual([])
        expect(JSON.stringify(executed.requests[0]?.messages)).toContain(scenario === "any"
          ? "PRIVATE-SPONSORSHIP-REVIEW-CANARY" : privateReviewDescription)
        const auditorStepRows = await db.query<{ ordinal: number; attempt: number }>(`SELECT "ordinal", "attempt" FROM "agent_steps"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3`, [value.sessionId, value.turnId, review.taskId])
        expect(auditorStepRows.rows).toHaveLength(1)
        const auditorStepOrdinal = Number(auditorStepRows.rows[0]?.ordinal)
        expect(Number(auditorStepRows.rows[0]?.attempt)).toBe(1)
        expect(auditorStepOrdinal).toBeGreaterThan(auditorWaitStep.ordinal)

        const reviewerRows = await db.query<{ status: string; failureReason: string | null; result: unknown; qualityGateResult: unknown;
          context: unknown; expectedOutputSchema: unknown }>(
          `SELECT "status", "failureReason", "result", "qualityGateResult", "context", "expectedOutputSchema" FROM "sub_agent_tasks"
           WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "parentTaskId" = $4
             AND "role" = 'auditor' AND "taskType" = 'native_verification'`, [review.taskId, value.sessionId, value.turnId, root.id])
        expect(reviewerRows.rows).toHaveLength(1)
        const reviewerRow = reviewerRows.rows[0]!
        expect(reviewerRow).toMatchObject({ status: "completed", failureReason: null,
          result: { status: "completed", toolCallCount: 0 } })
        const reviewerControl = parseNativeVerificationControl(reviewerRow.expectedOutputSchema)
        const reviewerPacket = reviewerControl ? parseNativeVerificationPacket(reviewerRow.context, reviewerControl) : null
        const citedStatusPhrase = `sponsorship is ${reviewerPolarity}`
        const citedSource = reviewerPacket?.evidence.find(item => {
          if (item.kind !== "saved_job_listing_description_segment") return false
          try {
            const summary = JSON.parse(item.summary) as { quote?: unknown }
            return typeof summary.quote === "string" && summary.quote.includes("Backend Engineer")
              && summary.quote.includes("Ireland") && summary.quote.includes(citedStatusPhrase)
          } catch { return false }
        })
        expect(citedSource?.referenceId).toMatch(/^sponsorship-citation:[a-f0-9]{32}$/)
        const citedSegment = JSON.parse(citedSource!.summary) as { startByte: number; endByte: number; quote: string }
        expect(Buffer.from(privateReviewDescription, "utf8").subarray(citedSegment.startByte, citedSegment.endByte)
          .toString("utf8")).toBe(citedSegment.quote)
        if (scenario === "any") expect(citedSegment.quote).toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
        else expect(citedSegment).toEqual({ sourceRef: "saved_job_listing.description", startByte: 0,
          endByte: Buffer.byteLength(privateReviewDescription, "utf8"), quote: privateReviewDescription })
        const qualityGate = reviewerRow.qualityGateResult as { disposition?: unknown; criteria?: unknown }
        expect(qualityGate.disposition).toBe("failed")
        expect(qualityGate.criteria).toEqual(reviewerPolarity === "available" ? [
          { criterionId: "criterion-1", disposition: "passed", reasonCode: "meets_criterion",
            evidenceReferenceIds: [citedSource!.referenceId] },
          { criterionId: "criterion-2", disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
        ] : [
          { criterionId: "criterion-1", disposition: "failed", reasonCode: "does_not_meet_criterion", evidenceReferenceIds: [] },
          { criterionId: "criterion-2", disposition: "passed", reasonCode: "meets_criterion",
            evidenceReferenceIds: [citedSource!.referenceId] },
        ])
        const reviewPublicRows = await db.query<{ type: string; payload: unknown }>(`SELECT "type", "payload" FROM "agent_events"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" IN ($3, $4)`
        , [value.sessionId, value.turnId, root.id, review.taskId])
        const reviewPublicOutbox = await db.query<{ payload: unknown }>(`SELECT outbox."payload" FROM "agent_outbox" AS outbox
          JOIN "agent_events" AS event ON event."id" = outbox."payload"->>'eventId'
          WHERE outbox."aggregateId" = $1 AND event."turnId" = $2 AND event."taskId" IN ($3, $4)`
        , [value.sessionId, value.turnId, root.id, review.taskId])
        const reviewPublicProjection = JSON.stringify({ events: reviewPublicRows.rows,
          outbox: reviewPublicOutbox.rows, result: reviewerRow.result })
        expect(reviewPublicProjection).not.toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
        if (scenario.startsWith("exact-")) expect(reviewPublicProjection).not.toContain(privateReviewDescription)

        const auditorResolver = await reconcileDurableWaits(db, { ownerId: `p3-sponsorship-review-resolver-${value.suffix}`, now: new Date() })
        expect(auditorResolver.resolved).toBe(1)
        expect(auditorResolver.woken).toBe(1)
        currentRootLease = await claimTurnLease(db, { turnId: value.turnId, sessionId: value.sessionId,
          ownerId: `p3-sponsorship-review-resume-${value.suffix}` }, new Date(), 300_000)
        const reviewerResumedRoot = await rootStore.ensure({ lease: currentRootLease, goal: "Check saved job sponsorship evidence",
          allowedActions: ["agent.wait", "jobs.get", "agent.review_sponsorship"], modelProfileSnapshot: MODEL,
          toolPolicySnapshot: { version: "policy.v1", rules: [] }, budgetSnapshot: { limits: { maxSteps: 12, maxToolCalls: 24 } } })
        expect(reviewerResumedRoot.id).toBe(root.id)
        const reviewerRestored = await loadCanonicalTurnState(db, currentRootLease, new Date(), { consumeWaitOutcomes: true })
        const privateReviewStep = await engine.startStep({ owner: executionOwnerFence({ kind: "turn", taskId: root.id, lease: currentRootLease }),
          stepId: `p3-sponsorship-review-private-context-${value.suffix}`, ordinal: 3, attempt: 1,
          inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: MODEL, now: new Date() })
        expect(auditorStepOrdinal).toBeLessThan(privateReviewStep.ordinal)
        const priorRootStepRows = await db.query<{ ordinal: number; attempt: number }>(`SELECT "ordinal", "attempt" FROM "agent_steps"
          WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "ordinal" < $4
          ORDER BY "ordinal" DESC LIMIT 1`, [value.sessionId, value.turnId, root.id, privateReviewStep.ordinal])
        expect(priorRootStepRows.rows).toHaveLength(1)
        expect(Number(priorRootStepRows.rows[0]?.ordinal)).toBe(auditorWaitStep.ordinal)
        expect(Number(priorRootStepRows.rows[0]?.attempt)).toBe(1)
        const reviewReadStages: SponsorshipPrivateContextReadDiagnosticStage[] = []
        const reviewContext = await readPrivateSponsorshipContext(db, { userId: value.userId, sessionId: value.sessionId,
          turnId: value.turnId, taskId: root.id, rootTaskId: root.id, rootAttemptCount: currentRootAttempt,
          turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion, stepId: privateReviewStep.id },
        reviewerRestored.snapshot.toolObservations, stage => reviewReadStages.push(stage))
        if (!reviewContext || reviewContext.length !== 1) {
          console.error(`sponsorship-private-context-reader diagnostic stages: ${reviewReadStages.slice(0, 16).join(",")}`)
        }
        expect(reviewContext).toHaveLength(1)
        expect(reviewContext?.[0]?.jobId).toBe(value.jobIds[0])
        const reviewedObservation = reviewContext?.[0]?.observation
        if (!reviewedObservation || !("sourceContext" in reviewedObservation)) throw new Error("Review readback lacks source context")
        expect(reviewedObservation.sourceContext).toMatchObject({ sourceUrl: "https://jobs.example.test/role-1",
          trustBoundary: "untrusted_saved_job_listing" })
        const currentSource = reviewedObservation.sourceContext.descriptionExcerpt
        expect(Buffer.byteLength(currentSource, "utf8")).toBeLessThanOrEqual(1024)
        if (scenario === "any") {
          if (reviewedObservation.status !== "inconclusive") throw new Error("Multi-sentence canary listing must remain inconclusive")
          expect(reviewedObservation.reason).toBe("interpretation_unverified")
          expect("citation" in reviewedObservation).toBe(false)
          expect(currentSource).toContain("PRIVATE-SPONSORSHIP-REVIEW-CANARY")
          expect(currentSource.length).toBeLessThan(privateReviewDescription.length)
        } else {
          if (reviewedObservation.status !== "explicit") throw new Error("Exact single-sentence listing must be explicit")
          expect(reviewedObservation.claim).toMatchObject({ kind: "work_visa_sponsorship",
            polarity: reviewerPolarity, countryCode: "IE" })
          expect(reviewedObservation.citation).toEqual({ sourceRef: "saved_job_listing.description", quote: privateReviewDescription })
          expect(reviewedObservation.sourceContext.descriptionExcerpt).toBe(privateReviewDescription)
          expect(reviewedObservation.sourceContext.descriptionExcerptStartByte).toBe(0)
        }
        const oldPrivateExcerpt = currentSource
        expect(currentSource.length).toBeGreaterThan(0)
        await db.query(`UPDATE "Job" SET "description" = 'Listing changed after the sponsorship review completed.', "updatedAt" = CURRENT_TIMESTAMP
          WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId])
        const afterReviewDrift = await readPrivateSponsorshipContext(db, { userId: value.userId, sessionId: value.sessionId,
          turnId: value.turnId, taskId: root.id, rootTaskId: root.id, rootAttemptCount: currentRootAttempt,
          turnLeaseOwner: currentRootLease.ownerId, turnLeaseVersion: currentRootLease.leaseVersion, stepId: privateReviewStep.id },
        reviewerRestored.snapshot.toolObservations)
        expect(afterReviewDrift).toBeUndefined()
        const postDriftCitations = (afterReviewDrift ?? []).flatMap(entry => entry.observation.status === "explicit"
          ? [entry.observation.citation.quote] : [])
        expect(postDriftCitations).toEqual([])
        expect(JSON.stringify(afterReviewDrift ?? [])).not.toContain(oldPrivateExcerpt)
      } finally { await reviewManager.shutdown() }
    }

    if (mode === "all") {
      await db.query(`UPDATE "Job" SET "description" = 'Changed source after the durable jobs.get receipt', "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = $1 AND "userId" = $2`, [value.jobIds[0], value.userId])
      const drifted = await readPrivateSponsorshipContext(db, readerInput, restored.snapshot.toolObservations)
      const driftedSourceMatches = drifted?.filter((entry) => entry.jobId === value.jobIds[0]) ?? []
      expect(driftedSourceMatches).toHaveLength(0)
      const unchanged = drifted?.filter((entry) => entry.jobId === value.jobIds[1]) ?? []
      expect(unchanged).toHaveLength(1)
      const unchangedObservation = unchanged[0]?.observation
      if (unchangedObservation?.status !== "inconclusive") throw new Error("Unchanged source observation was not inconclusive")
      expect(unchangedObservation.reason).toBe("interpretation_unverified")
      expect(unchangedObservation.sourceContext?.trustBoundary).toBe("untrusted_saved_job_listing")
      expect(typeof unchangedObservation.sourceContext?.descriptionExcerpt === "string"
        && unchangedObservation.sourceContext.descriptionExcerpt.includes(SOURCE_CANARY)).toBe(true)
    }

    const waitRows = await db.query<{ id: string; resultItemId: string | null }>(`SELECT call_item."id", result."id" AS "resultItemId"
      FROM "agent_items" AS call_item JOIN "agent_items" AS result ON result."taskId" = call_item."taskId" AND result."stepId" = call_item."stepId"
        AND result."turnId" = call_item."turnId" AND result."sessionId" = call_item."sessionId" AND result."type" = 'tool_result'
        AND result."content"->>'toolCallId' = call_item."content"->>'toolCallId'
      WHERE call_item."sessionId" = $1 AND call_item."turnId" = $2 AND call_item."taskId" = $3 AND call_item."type" = 'tool_call'
        AND call_item."content"->>'toolCallId' = $4`,
    [value.sessionId, value.turnId, root.id, rootCallId])
    expect(waitRows.rows).toHaveLength(1)
    const publicRows = await db.query<{ content: unknown }>(`SELECT "content" FROM "agent_items"
      WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = $4`,
    [value.sessionId, value.turnId, root.id, waitRows.rows[0]?.resultItemId])
    const publicTimeline = JSON.stringify(publicRows.rows)
    const waitSourceCanary = mode === "any" ? "PRIVATE-SPONSORSHIP-REVIEW-CANARY" : SOURCE_CANARY
    expect(publicTimeline).not.toContain(waitSourceCanary)
    if (scenario.startsWith("exact-")) expect(publicTimeline).not.toContain(privateReviewDescription)
    expect(publicTimeline).not.toContain("sourceContext")
    expect(publicTimeline).not.toContain("untrusted_saved_job_listing")
    const waitEvents = await db.query<{ type: string; payload: unknown }>(`SELECT "type", "payload" FROM "agent_events"
      WHERE "sessionId" = $1 AND "turnId" = $2 AND ("taskId" = $3 OR "type" = 'turn.resumed')
        AND ("itemId" = $4 OR "type" = 'turn.resumed')`,
    [value.sessionId, value.turnId, root.id, waitRows.rows[0]?.id])
    const publicEvents = JSON.stringify(waitEvents.rows)
    expect(publicEvents).not.toContain(waitSourceCanary)
    if (scenario.startsWith("exact-")) expect(publicEvents).not.toContain(privateReviewDescription)
    expect(publicEvents).not.toContain("sourceContext")
    expect(publicEvents).not.toContain("untrusted_saved_job_listing")
    const publicWaitLifecycle = lifecycleSink.events.filter(event => event.item.type === "tool_result" && event.item.toolCallId === rootCallId)
    expect(JSON.stringify(publicWaitLifecycle)).not.toContain(waitSourceCanary)
    if (scenario.startsWith("exact-")) expect(JSON.stringify(publicWaitLifecycle)).not.toContain(privateReviewDescription)
    expect(JSON.stringify(publicWaitLifecycle)).not.toContain("sourceContext")
  })
})

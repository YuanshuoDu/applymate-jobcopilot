import { randomUUID } from "node:crypto"

import type { ExecutionOwnerFence } from "../execution-owner.js"
import type { TurnEngineItem, JobSourceProofCompletion, TurnEngineItemPhase, TurnEngineItemStatus } from "../turns/turn-engine-types.js"
import { turnEngineOwnerConflict, type TurnEngineQueryClient, type TurnEngineRow } from "../turns/turn-engine-owner-sql.js"
import { ANALYST_JOB_SOURCE_PROOF_SCHEMA, SCOUT_JOB_SOURCE_PROOF_SCHEMA } from "./job-source-proof.js"
import { objectiveTailorWavesSourceProofWritesEnabled, requiresObjectiveAnalystJobSourceProofWithClient } from "./analyst-job-source-proof.js"
import { isCanonicalJobId } from "./job-read-output-redaction.js"

const SOURCE_RELATIONS = `FROM "agent_turns" AS turn
  JOIN "sub_agent_tasks" AS task ON task."id" = $5 AND task."sessionId" = turn."sessionId"
    AND task."turnId" = turn."id" AND task."rootTaskId" = $4
  JOIN "sub_agent_tasks" AS root_task ON root_task."id" = $4 AND root_task."sessionId" = turn."sessionId"
    AND root_task."turnId" = turn."id" AND root_task."rootTaskId" = root_task."id"
  JOIN "agent_items" AS call_item ON call_item."id" = $8 AND call_item."sessionId" = turn."sessionId"
    AND call_item."turnId" = turn."id" AND call_item."taskId" = task."id"
  JOIN "agent_steps" AS step ON step."id" = call_item."stepId" AND step."sessionId" = turn."sessionId"
    AND step."turnId" = turn."id" AND step."taskId" = task."id"
  JOIN "agent_items" AS result_item ON result_item."id" = $10 AND result_item."sessionId" = turn."sessionId"
    AND result_item."turnId" = turn."id" AND result_item."taskId" = task."id" AND result_item."stepId" = step."id"
  LEFT JOIN "agent_tool_result_references" AS archive_ref
    ON archive_ref."id" = result_item."content"->'output'->>'$ref'
      AND archive_ref."userId" = $1 AND archive_ref."sessionId" = $2 AND archive_ref."turnId" = $3
      AND archive_ref."taskId" = $5 AND archive_ref."stepId" = step."id"
      AND archive_ref."toolCallId" = call_item."content"->>'toolCallId'
  JOIN "Job" AS job ON job."id" = $12 AND job."userId" = $1`

type ProofInput = Readonly<{
  owner: ExecutionOwnerFence
  proof: JobSourceProofCompletion
  resultItemId: string
  expectedRevision: number
  now: Date
}>
type TaskProofUpdateInput = Pick<ProofInput, "owner" | "resultItemId" | "expectedRevision" | "now"> & {
  readonly proof?: JobSourceProofCompletion
  readonly status: TurnEngineItemStatus
  readonly phase: TurnEngineItemPhase
  readonly completedAt: Date | null
  readonly content: unknown
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null }
  catch { return null }
}

function exactKeys(expression: string, keys: readonly string[]): string {
  const values = keys.map(key => `'${key}'`).join(", ")
  return `(${expression}) ?& ARRAY[${values}]::text[] AND (${expression}) - ARRAY[${values}]::text[] = '{}'::jsonb`
}

function closedProof(value: unknown): JobSourceProofCompletion | null {
  const row = plainRecord(value)
  if (!row) return null
  try {
    const keys = Reflect.ownKeys(row)
    const expected = ["schemaVersion", "jobId", "materialDigest", "callItemId", "callItemRevision"]
    if (keys.length !== expected.length || keys.some(key => typeof key !== "string" || !expected.includes(key))) return null
    for (const key of expected) {
      const descriptor = Object.getOwnPropertyDescriptor(row, key)
      if (!descriptor?.enumerable || !("value" in descriptor)) return null
    }
    if ((row.schemaVersion !== SCOUT_JOB_SOURCE_PROOF_SCHEMA && row.schemaVersion !== ANALYST_JOB_SOURCE_PROOF_SCHEMA)
      || typeof row.jobId !== "string" || !isCanonicalJobId(row.jobId)
      || typeof row.materialDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.materialDigest)
      || !validId(row.callItemId) || !Number.isSafeInteger(row.callItemRevision) || Number(row.callItemRevision) < 1) return null
    return row as unknown as JobSourceProofCompletion
  } catch { return null }
}

function validId(value: unknown): value is string { return typeof value === "string" && value.trim() === value && value.length > 0 }

function hasToolCallIdentity(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, "toolCallId")
}

function sourceValues(input: ProofInput, resultRevision: number): unknown[] {
  const { owner, proof } = input
  return [owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, owner.taskId, owner.attemptCount,
    owner.ownerId, proof.callItemId, proof.callItemRevision, input.resultItemId, resultRevision, proof.jobId]
}

function sourceWhere(resultStatus: "started" | "completed", schemaVersion: JobSourceProofCompletion["schemaVersion"]): string {
  const taskRole = schemaVersion === ANALYST_JOB_SOURCE_PROOF_SCHEMA ? "analyst" : "scout"
  const taskType = schemaVersion === ANALYST_JOB_SOURCE_PROOF_SCHEMA ? "job_analysis" : "job_discovery"
  const budget = 'turn."budgetSnapshot"', limits = `(${budget}->'limits')`
  const objectiveProfile = schemaVersion === ANALYST_JOB_SOURCE_PROOF_SCHEMA ? `
    AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
    AND turn."input"->'intent' = '{"kind":"objective_task_graph_execution","version":1}'::jsonb
    AND jsonb_typeof(turn."budgetSnapshot") = 'object'
    AND ${exactKeys(budget, ["limits", "objectiveTailorProfile"])}
    AND turn."budgetSnapshot"->>'objectiveTailorProfile' = 'agent-harness.v2.objective-tailor-execution-budget.v1'
    AND CASE WHEN jsonb_typeof(${limits}) = 'object'
      AND (${exactKeys(limits, ["maxSteps"])} OR ${exactKeys(limits, ["maxSteps", "maxOutputTokens"])})
      AND jsonb_typeof(${limits}->'maxSteps') = 'number' AND ${limits}->>'maxSteps' = '96'
      THEN CASE WHEN ${limits} ? 'maxOutputTokens' THEN
        CASE WHEN jsonb_typeof(${limits}->'maxOutputTokens') = 'number' THEN
          CASE WHEN (${limits}->>'maxOutputTokens')::numeric BETWEEN 0 AND 2147483647
            THEN trunc((${limits}->>'maxOutputTokens')::numeric) = (${limits}->>'maxOutputTokens')::numeric ELSE FALSE END
          ELSE FALSE END
      ELSE TRUE END
      ELSE FALSE END
    AND task."expectedOutputSchema" = '{"schemaVersion":"agent-harness.v2.subagent.result","role":"analyst"}'::jsonb` : ""
  return `WHERE turn."id" = $3 AND turn."sessionId" = $2 AND turn."userId" = $1 AND turn."rootTaskId" = $4
    AND turn."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled')
    AND task."id" <> root_task."id" AND task."role" = '${taskRole}' AND task."taskType" = '${taskType}'${objectiveProfile}
    AND task."status" = 'running' AND task."attemptCount" = $6 AND task."leaseOwner" = $7
    AND task."leaseExpiresAt" > CURRENT_TIMESTAMP
    AND task."interruptRequestedAt" IS NULL
    AND root_task."parentTaskId" IS NULL AND root_task."role" = 'orchestrator' AND root_task."taskType" = 'root'
    AND root_task."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')
    AND step."attempt" = $6 AND step."status" = 'streaming'
    AND call_item."type" = 'tool_call' AND call_item."status" = 'completed' AND call_item."phase" IS NULL
    AND call_item."revision" = $9
    AND CASE WHEN jsonb_typeof(call_item."content") = 'object' THEN
      ${exactKeys('call_item."content"', ["toolCallId", "toolName", "toolVersion", "status", "errorCode", "input"])}
      AND jsonb_typeof(call_item."content"->'toolCallId') = 'string'
      AND call_item."content"->>'toolName' = 'jobs.get' AND call_item."content"->>'toolVersion' = '1'
      AND jsonb_typeof(call_item."content"->'toolName') = 'string'
      AND jsonb_typeof(call_item."content"->'toolVersion') = 'string'
      AND call_item."content"->>'status' = 'completed' AND call_item."content"->'errorCode' = 'null'::jsonb
      AND CASE WHEN jsonb_typeof(call_item."content"->'input') = 'object' THEN
        ${exactKeys("call_item.\"content\"->'input'", ["jobId"])}
        AND jsonb_typeof(call_item."content"->'input'->'jobId') = 'string'
        AND call_item."content"->'input'->>'jobId' = $12
      ELSE FALSE END
    ELSE FALSE END
    AND result_item."type" = 'tool_result' AND result_item."status" = '${resultStatus}' AND result_item."phase" IS NULL
    AND result_item."revision" = $11
    AND CASE WHEN jsonb_typeof(result_item."content") = 'object' THEN
      ${exactKeys('result_item."content"', ["toolCallId", "output", "errorCode"])}
      AND jsonb_typeof(result_item."content"->'toolCallId') = 'string'
      AND result_item."content"->>'toolCallId' = call_item."content"->>'toolCallId'
      AND result_item."content"->'errorCode' = 'null'::jsonb
      AND CASE WHEN jsonb_typeof(result_item."content"->'output') = 'object' THEN
        CASE WHEN result_item."content"->'output' ? 'job' THEN
          ${exactKeys("result_item.\"content\"->'output'", ["job"])}
          AND jsonb_typeof(result_item."content"->'output'->'job') = 'object'
          AND jsonb_typeof(result_item."content"->'output'->'job'->'id') = 'string'
          AND result_item."content"->'output'->'job'->>'id' = $12
        WHEN result_item."content"->'output' ? '$ref' THEN
          ${exactKeys("result_item.\"content\"->'output'", ["$ref", "sizeBytes", "sha256"])}
          AND jsonb_typeof(result_item."content"->'output'->'$ref') = 'string'
          AND length(result_item."content"->'output'->>'$ref') > 0
          AND jsonb_typeof(result_item."content"->'output'->'sizeBytes') = 'number'
          AND CASE WHEN result_item."content"->'output'->>'sizeBytes' ~ '^[1-9][0-9]{0,15}$'
            THEN (result_item."content"->'output'->>'sizeBytes')::numeric <= 9007199254740991
              AND archive_ref."byteCount"::numeric = (result_item."content"->'output'->>'sizeBytes')::numeric ELSE FALSE END
          AND result_item."content"->'output'->>'sha256' ~ '^[a-f0-9]{64}$'
          AND jsonb_typeof(result_item."content"->'output'->'sha256') = 'string'
          AND archive_ref."id" IS NOT NULL AND archive_ref."sha256" = result_item."content"->'output'->>'sha256'
        ELSE FALSE END
      ELSE FALSE END
    ELSE FALSE END
    AND job."id" = $12 AND job."userId" = $1`
}

function validInput(input: ProofInput): JobSourceProofCompletion | null {
  const proof = closedProof(input.proof), owner = input.owner
  if (owner.kind !== "task" || owner.taskId === owner.rootTaskId || !validId(input.resultItemId)
    || input.resultItemId === proof?.callItemId || !Number.isSafeInteger(input.expectedRevision)
    || input.expectedRevision < 0 || input.expectedRevision >= 2_147_483_647
    || !(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) return null
  return proof
}

/** Keeps the Scout opt-in and Analyst Objective gate at the same item CAS boundary. */
export async function updateItemWithTaskJobSourceProofWithClient(
  client: TurnEngineQueryClient, input: TaskProofUpdateInput, enableScoutWrites: boolean,
  updateResultItem: () => Promise<TurnEngineItem>,
): Promise<TurnEngineItem> {
  const schema = input.proof?.schemaVersion
  if (input.proof && schema !== SCOUT_JOB_SOURCE_PROOF_SCHEMA && schema !== ANALYST_JOB_SOURCE_PROOF_SCHEMA) {
    throw turnEngineOwnerConflict("Job source proof schema")
  }
  const analyst = schema === ANALYST_JOB_SOURCE_PROOF_SCHEMA, wavesEnabled = objectiveTailorWavesSourceProofWritesEnabled()
  if (analyst && (!wavesEnabled || input.owner.kind !== "task" || input.status !== "completed" || input.phase !== null
    || input.completedAt === null || !hasToolCallIdentity(input.content))) throw turnEngineOwnerConflict("Analyst Job source proof state")
  const required = wavesEnabled && input.owner.kind === "task" && input.status === "completed" && input.phase === null
    && (hasToolCallIdentity(input.content) || analyst)
    ? await requiresObjectiveAnalystJobSourceProofWithClient(client, input.owner, input.resultItemId, analyst) : false
  if (required && schema !== ANALYST_JOB_SOURCE_PROOF_SCHEMA) throw turnEngineOwnerConflict("missing Analyst Job source proof")
  const persist = schema === SCOUT_JOB_SOURCE_PROOF_SCHEMA ? enableScoutWrites : analyst && required
  if (!persist || !input.proof) return updateResultItem()
  if (input.status !== "completed" || input.phase !== null || input.completedAt === null) throw turnEngineOwnerConflict("Job source proof state")
  return updateItemWithJobSourceProofWithClient(client, { owner: input.owner, proof: input.proof,
    resultItemId: input.resultItemId, expectedRevision: input.expectedRevision, now: input.now }, updateResultItem)
}

function sameProofRow(row: TurnEngineRow, input: ProofInput, stepId: string, toolCallId: string, revision: number): boolean {
  const { owner, proof } = input
  return row.userId === owner.userId && row.sessionId === owner.sessionId && row.turnId === owner.turnId
    && row.rootTaskId === owner.rootTaskId && row.taskId === owner.taskId && Number(row.attemptCount) === owner.attemptCount
    && row.stepId === stepId && row.toolCallId === toolCallId && row.resultItemId === input.resultItemId
    && Number(row.resultItemRevision) === revision && row.jobId === proof.jobId
    && row.proofSchemaVersion === proof.schemaVersion && row.materialDigest === proof.materialDigest
}

/** Atomically validates the exact Scout source receipt, result CAS, and private digest row. */
export async function updateItemWithJobSourceProofWithClient(
  client: TurnEngineQueryClient,
  input: ProofInput,
  updateResultItem: () => Promise<TurnEngineItem>,
): Promise<TurnEngineItem> {
  const proof = validInput(input)
  if (!proof) throw turnEngineOwnerConflict("Job source proof input")
  const candidate = await client.query<TurnEngineRow>(`SELECT step."id" AS "stepId", call_item."content"->>'toolCallId' AS "toolCallId"
    ${SOURCE_RELATIONS} ${sourceWhere("started", proof.schemaVersion)}`, sourceValues(input, input.expectedRevision))
  if (candidate.rows.length !== 1 || !validId(candidate.rows[0]?.stepId) || !validId(candidate.rows[0]?.toolCallId)) {
    throw turnEngineOwnerConflict("Job source proof source")
  }
  const stepId = String(candidate.rows[0]!.stepId), toolCallId = String(candidate.rows[0]!.toolCallId)
  const item = await updateResultItem()
  if (item.id !== input.resultItemId || item.revision !== input.expectedRevision + 1) {
    throw turnEngineOwnerConflict("Job source proof result revision")
  }
  const completedSource = await client.query<TurnEngineRow>(`SELECT step."id" AS "stepId", call_item."content"->>'toolCallId' AS "toolCallId"
    ${SOURCE_RELATIONS} ${sourceWhere("completed", proof.schemaVersion)}`, sourceValues(input, item.revision))
  if (completedSource.rows.length !== 1 || completedSource.rows[0]?.stepId !== stepId
    || completedSource.rows[0]?.toolCallId !== toolCallId) throw turnEngineOwnerConflict("Job source proof completed result")
  const insert = await client.query<TurnEngineRow>(`INSERT INTO "agent_tool_source_proofs"
    ("id", "userId", "sessionId", "turnId", "rootTaskId", "taskId", "attemptCount", "stepId", "toolCallId",
     "resultItemId", "resultItemRevision", "jobId", "proofSchemaVersion", "materialDigest", "createdAt")
    SELECT $13, $1, $2, $3, $4, $5, $6, $14, $18, $10, $11, $12, $15, $16, $17
    ${SOURCE_RELATIONS} ${sourceWhere("completed", proof.schemaVersion)}
      AND step."id" = $14 AND call_item."content"->>'toolCallId' = $18
    ON CONFLICT DO NOTHING RETURNING "id"`, [
    ...sourceValues(input, item.revision), randomUUID(), stepId, proof.schemaVersion, proof.materialDigest, input.now, toolCallId,
  ])
  if (insert.rows.length === 1 && validId(insert.rows[0]?.id)) return item
  if (insert.rows.length !== 0) throw turnEngineOwnerConflict("Job source proof insert result")
  const replaySource = await client.query<TurnEngineRow>(`SELECT step."id" AS "stepId", call_item."content"->>'toolCallId' AS "toolCallId"
    ${SOURCE_RELATIONS} ${sourceWhere("completed", proof.schemaVersion)}`, sourceValues(input, item.revision))
  if (replaySource.rows.length !== 1 || replaySource.rows[0]?.stepId !== stepId
    || replaySource.rows[0]?.toolCallId !== toolCallId) throw turnEngineOwnerConflict("Job source proof replay source")
  const existing = await client.query<TurnEngineRow>(`SELECT "userId", "sessionId", "turnId", "rootTaskId", "taskId", "attemptCount",
    "stepId", "toolCallId", "resultItemId", "resultItemRevision", "jobId", "proofSchemaVersion", "materialDigest"
    FROM "agent_tool_source_proofs" WHERE "userId" = $1
      AND (("stepId" = $2 AND "toolCallId" = $3) OR ("resultItemId" = $4 AND "resultItemRevision" = $5))`,
  [input.owner.userId, stepId, toolCallId, input.resultItemId, item.revision])
  if (existing.rows.length !== 1 || !sameProofRow(existing.rows[0]!, input, stepId, toolCallId, item.revision)) {
    throw turnEngineOwnerConflict("Job source proof conflict")
  }
  return item
}

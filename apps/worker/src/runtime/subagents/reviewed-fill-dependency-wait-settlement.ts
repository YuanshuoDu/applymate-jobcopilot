import { isDeepStrictEqual } from "node:util"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { parseReviewedApplicationFillBrowserStartEvent, parseReviewedApplicationFillSource } from "@jobcopilot/shared"
import type { PoolClient } from "pg"
import { readReviewedFillDependencyResult, reviewedFillDependencyWaitReceipt, type ReviewedFillDependencyResult } from "../../queue/settled-approved-fill-dependency-park.js"
import { matchesApprovedFillReceiptLineage } from "../turns/approved-fill-receipt-lineage.js"
import { parseArchivedWaitReference } from "../turns/durable-wait-control.js"
import { parseWaitRequest } from "../turns/turn-execution-wait.js"
import { isDurableWaitId } from "../tools/redaction.js"
import { protocolScope } from "../approval/types.js"
import { buildDurableWaitOutcome } from "./durable-wait-consumer.js"
import { readDurableWaitSnapshot, revalidateDurableWaitDependencies } from "./durable-wait-dependency-revalidation.js"

type Row = Record<string, unknown>
type FinishScope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string;
  fillerTaskId: string; ownerId: string; attemptCount: number }>
type Park = FinishScope & Readonly<{ dependency: ReviewedFillDependencyResult; sourceTurnId: string; turnRevision: number }>
type Wait = Row & Readonly<{ id: string; stepId: string; toolCallId: string }>
const WAIT_TOOLS = new Set(["agent.wait", "wait_subagents"])
const HASH = /^[a-f0-9]{64}$/

/** Call under the normal child-finish Session lock, before taking any child lock. */
export async function lockReviewedFillDependencyPark(client: PoolClient, scope: FinishScope) {
  const { userId, sessionId, turnId, rootTaskId } = scope
  const turn = await client.query<Row>(`SELECT turn."id",turn."input",turn."revision" FROM "agent_turns" AS turn
    WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4 AND turn."source"='user'
      AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL)
      AND turn."status"='waiting_for_approval' AND turn."completedAt" IS NULL AND turn."finalResponse" IS NULL AND turn."error" IS NULL
      AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
      AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=$2 AND session."userId"=$3
        AND session."status" IN ('running','waiting_for_user') AND current_setting('app.user_id', true)=$3)
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=$2 AND stopped."turnId"=$1
        AND stopped."type" IN ('turn.interrupt.requested','turn.interrupted'))
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS pause WHERE pause."sessionId"=$2 AND pause."turnId"=$1
        AND pause."type"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resume
          WHERE resume."sessionId"=$2 AND resume."turnId"=$1 AND resume."type"='session.resume_requested'
            AND resume."sequence">pause."sequence"))
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$5) FOR UPDATE OF turn`,
  [turnId, sessionId, userId, rootTaskId, `agent-task-graph-stop:${sessionId}:${turnId}`])
  const current = turn.rows[0], selection = parseReviewedApplicationFillSource(current?.input)
  if (turn.rows.length !== 1 || current?.id !== turnId || selection.kind !== "selected"
    || typeof current.revision !== "number" || !Number.isSafeInteger(current.revision)) return null
  const root = await client.query<Row>(`SELECT "id","result" FROM "sub_agent_tasks"
    WHERE "id"=$1 AND "rootTaskId"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "parentTaskId" IS NULL
      AND "role"='orchestrator' AND "taskType"='root' AND "depth"=0 AND "attemptCount"=1 AND "status"='waiting'
      AND "interruptRequestedAt" IS NULL AND "completedAt" IS NULL AND "closedAt" IS NULL AND "failureReason" IS NULL
      AND "leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL AND "nextAttemptAt" IS NULL FOR UPDATE`, [rootTaskId, sessionId, turnId])
  const result = root.rows[0], dependency = readReviewedFillDependencyResult(result?.result)
  if (root.rows.length !== 1 || result?.id !== rootTaskId || !dependency || !isDurableWaitId(dependency.waitId)) return null
  const park = { ...scope, dependency, sourceTurnId: selection.sourceTurnId, turnRevision: current.revision }
  return (finishedAt: Date) => settle(client, park, finishedAt)
}

async function readCompletedFill(client: PoolClient, park: Park, finishedAt: Date) {
  const { userId, sessionId, turnId, rootTaskId, fillerTaskId, ownerId, attemptCount } = park
  const completed = await client.query<Row>(`SELECT filler."id",filler."status",filler."role",filler."result",filler."failureReason",
      app."id" AS "applicationTaskId",app."jobId",browser."data" AS "browser",browser."createdAt" AS "browserAt",
      browser."actor" AS "browserActor",filled."actor" AS "filledActor",filled."data" AS "filledData",filled."createdAt" AS "filledAt"
    FROM "sub_agent_tasks" AS filler JOIN "application_tasks" AS app
      ON app."userId"=$1 AND app."sessionId"=$2 AND app."fillTurnId"=$3 AND app."fillTurnSessionId"=$2 AND app."fillTurnUserId"=$1
      AND ((app."status"='waiting_for_authorization' AND app."checkpoint"='form_filled')
        OR (app."status"='filling' AND app."checkpoint"='submission_authorized'))
    JOIN "application_task_events" AS browser ON browser."taskId"=app."id" AND browser."type"='reviewed_application_fill_browser_started'
      AND browser."data"->>'fillerTaskId'=$5 AND browser."data"->>'attemptCount'=$6::integer::text
    JOIN "application_task_events" AS filled ON filled."taskId"=app."id" AND filled."type"='form_filled' AND filled."data"->>'turnId'=$3
    WHERE filler."id"=$5 AND filler."sessionId"=$2 AND filler."turnId"=$3 AND filler."rootTaskId"=$4 AND filler."parentTaskId"=$4
      AND filler."role"='application_filler' AND filler."taskType"='application_fill_for_review'
      AND filler."attemptCount"=$6 AND filler."status"='completed' AND filler."completedAt"=$7
      AND filler."leaseOwner" IS NULL AND filler."leaseExpiresAt" IS NULL AND filler."interruptRequestedAt" IS NULL
      AND filler."closedAt" IS NULL AND filler."nextAttemptAt" IS NULL AND filler."failureReason" IS NULL
      AND app."error" IS NULL AND app."question" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "sub_agent_tasks" AS child WHERE child."sessionId"=$2 AND child."turnId"=$3
        AND child."rootTaskId"=$4 AND child."id" NOT IN ($4,$5)
        AND (child."role"='application_filler' OR child."status" NOT IN ('completed','failed','interrupted','cancelled')))
    LIMIT 2 FOR UPDATE OF app`, [userId, sessionId, turnId, rootTaskId, fillerTaskId, attemptCount, finishedAt])
  const filler = completed.rows[0]
  if (completed.rows.length !== 1 || filler?.id !== fillerTaskId || typeof filler.applicationTaskId !== "string"
    || typeof filler.jobId !== "string" || filler.role !== "application_filler" || filler.status !== "completed" || filler.failureReason !== null
    || record(filler.result)?.status !== "filled_for_user_review" || filler.browserActor !== "worker" || filler.filledActor !== "worker"
    || !isDeepStrictEqual(filler.filledData, { turnId }) || !date(filler.browserAt) || !date(filler.filledAt)
    || filler.browserAt > filler.filledAt || filler.filledAt > finishedAt) return null
  const browser = parseReviewedApplicationFillBrowserStartEvent(filler.browser)
  if (!browser || browser.userId !== userId || browser.sessionId !== sessionId || browser.fillTurnId !== turnId
    || browser.applicationTaskId !== filler.applicationTaskId || browser.jobId !== filler.jobId || browser.fillerTaskId !== fillerTaskId
    || browser.attemptCount !== attemptCount || browser.leaseOwner !== ownerId || browser.proof.sourceTurnId !== park.sourceTurnId) return null
  return { filler, applicationTaskId: filler.applicationTaskId, jobId: filler.jobId,
    approvalId: `application-fill:${filler.applicationTaskId}:${turnId}` }
}

async function readOriginalWait(client: PoolClient, park: Park): Promise<Wait | null> {
  const { userId, sessionId, turnId, rootTaskId, fillerTaskId, dependency } = park
  const rows = await client.query<Row>(`SELECT wait."id",wait."stepId",wait."mode",wait."status",wait."targetTaskIds",wait."matchedTaskIds",
      wait."result",wait."idempotencyKey",wait."deadlineAt",wait."createdAt",call_item."content" AS "call",observed."content" AS "observed"
    FROM "agent_wait_conditions" AS wait
    JOIN "agent_steps" AS step ON step."id"=wait."stepId" AND step."sessionId"=$2 AND step."turnId"=$3
      AND (step."taskId"=$4 OR step."taskId" IS NULL) AND step."attempt"=1 AND step."status"='waiting_for_tool' AND step."completedAt" IS NOT NULL
    JOIN "agent_items" AS call_item ON call_item."stepId"=step."id" AND call_item."sessionId"=$2 AND call_item."turnId"=$3
      AND (call_item."taskId"=$4 OR call_item."taskId" IS NULL) AND call_item."type"='tool_call' AND call_item."status"='completed'
      AND call_item."content"->>'toolName' IN ('agent.wait','wait_subagents')
    JOIN "agent_items" AS observed ON observed."stepId"=step."id" AND observed."sessionId"=$2 AND observed."turnId"=$3
      AND (observed."taskId"=$4 OR observed."taskId" IS NULL) AND observed."type"='tool_result' AND observed."status"='completed'
      AND observed."content"->>'toolCallId'=call_item."content"->>'toolCallId'
    JOIN "agent_events" AS closed ON closed."sessionId"=$2 AND closed."turnId"=$3 AND closed."taskId"=$4
      AND closed."type"='step.completed' AND closed."actor"='orchestrator' AND closed."correlationId"=step."id"
      AND closed."idempotencyKey"='turn:' || $3 || ':event:step-completed:' || step."id"
      AND closed."payload"=jsonb_build_object('stepId',step."id",'status','waiting_for_dependency','toolCallCount',1,'taskId',$4::text)
    JOIN "agent_events" AS tool ON tool."sessionId"=$2 AND tool."turnId"=$3 AND tool."taskId"=$4 AND tool."itemId"=call_item."id"
      AND tool."type"='tool_call.completed' AND tool."actor"='orchestrator' AND tool."correlationId"=call_item."content"->>'toolCallId'
      AND tool."idempotencyKey"='turn:' || $3 || ':event:tool-finished:' || (call_item."content"->>'toolCallId')
      AND tool."sequence"<closed."sequence"
    WHERE wait."id"=$5 AND wait."userId"=$1 AND wait."sessionId"=$2 AND wait."turnId"=$3 AND wait."parentTaskId"=$4
      AND wait."status"='waiting' AND wait."deadlineAt">clock_timestamp() AND wait."suspendedAt" IS NOT NULL
      AND wait."resolvedAt" IS NULL AND wait."consumedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "agent_wait_conditions" other WHERE other."userId"=$1 AND other."sessionId"=$2
        AND other."id"<>$5 AND other."consumedAt" IS NULL)
    LIMIT 2 FOR UPDATE OF wait SKIP LOCKED`, [userId, sessionId, turnId, rootTaskId, dependency.waitId])
  const wait = rows.rows[0], call = record(wait?.call), observed = record(wait?.observed)
  const request = parseWaitRequest(call?.input), toolCallId = call?.toolCallId
  if (rows.rows.length !== 1 || wait?.id !== dependency.waitId || wait.status !== "waiting" || typeof wait.stepId !== "string" || !date(wait.deadlineAt)
    || typeof toolCallId !== "string" || !toolCallId || !WAIT_TOOLS.has(String(call?.toolName))
    || call?.status !== "completed" || call.errorCode !== null || observed?.toolCallId !== toolCallId || observed.errorCode !== null
    || !request || request.idempotencyKey !== wait.idempotencyKey || request.mode !== wait.mode
    || !isDeepStrictEqual(request.taskIds, [fillerTaskId]) || !isDeepStrictEqual(wait.targetTaskIds, request.taskIds)
    || !isDeepStrictEqual(wait.matchedTaskIds, []) || !date(wait.createdAt) || wait.deadlineAt.getTime() - wait.createdAt.getTime() !== request.timeoutMs
    || !isDeepStrictEqual(wait.result, { request: { targetTaskIds: request.taskIds, mode: request.mode, timeoutMs: request.timeoutMs } })
    || !matchesWaitObservation(observed.output, dependency.waitId, fillerTaskId, wait.deadlineAt)) return null
  return { ...wait, id: dependency.waitId, stepId: wait.stepId, toolCallId }
}

function matchesWaitObservation(value: unknown, waitId: string, fillerTaskId: string, deadline: Date): boolean {
  const output = record(value)
  if (output && Object.hasOwn(output, "$ref")) {
    try { return parseArchivedWaitReference(output) !== null } catch { return false }
  }
  return output?.waitId === waitId && output.status === "waiting" && output.deadlineAt === deadline.toISOString()
    && isDeepStrictEqual(output.taskIds, [fillerTaskId]) && isDeepStrictEqual(output.matchedTaskIds, [])
}

async function readCurrentApproval(client: PoolClient, park: Park, fill: NonNullable<Awaited<ReturnType<typeof readCompletedFill>>>) {
  const { userId, sessionId, turnId } = park, { applicationTaskId, jobId, approvalId } = fill
  const itemId = `agent-wait:approval:${approvalId}`, toolCallId = `application-submit:${applicationTaskId}`
  const receipt = await client.query<Row>(`SELECT approval."status",approval."revision",approval."scopeHash",approval."expiresAt",
      approval."title",approval."body",approval."decidedAt",approval."resourceHash",approval."materialHash",
      approval."answersHash",approval."nonceHash",item."content"
    FROM "agent_approvals" AS approval JOIN "agent_items" AS item
      ON item."id"=$7 AND item."sessionId"=$2 AND item."turnId"=$3 AND item."type"='approval_request'
      AND item."phase"='commentary' AND item."taskId" IS NULL AND item."stepId" IS NULL
    WHERE approval."id"=$4 AND approval."userId"=$1 AND approval."sessionId"=$2 AND approval."turnId"=$3
      AND approval."taskId"=$5 AND approval."jobId"=$6 AND approval."toolCallId"=$8 AND approval."type"='submit_application'
      AND approval."consumedAt" IS NULL AND approval."expiresAt">clock_timestamp()
      AND ((approval."status"='pending' AND approval."decidedAt" IS NULL AND item."status"='started' AND item."revision"=0 AND item."completedAt" IS NULL)
        OR (approval."status"='approved' AND approval."decidedAt"<approval."expiresAt" AND item."status"='completed'
          AND item."revision"=1 AND item."completedAt" IS NOT NULL)) LIMIT 2`,
  [userId, sessionId, turnId, approvalId, applicationTaskId, jobId, itemId, toolCallId])
  const row = receipt.rows[0], revision = row?.revision, scopeHash = row?.scopeHash
  if (receipt.rows.length !== 1 || !row || !date(row.expiresAt) || typeof revision !== "number" || !Number.isSafeInteger(revision)
    || revision < 0 || !hash(scopeHash) || typeof row.title !== "string" || typeof row.body !== "string"
    || !hash(row.resourceHash) || !hash(row.materialHash) || !hash(row.answersHash) || !hash(row.nonceHash)) return null
  const scope = protocolScope({ userId, sessionId, turnId, jobId, toolCallId, action: "submit_application", revision,
    resourceHash: row.resourceHash, materialHash: row.materialHash, answersHash: row.answersHash, expiresAt: row.expiresAt }, row.nonceHash)
  if (await hashApprovalScope(scope) !== scopeHash) return null
  const pending = row.status === "pending", decided = row.status === "approved" && date(row.decidedAt) ? row.decidedAt : null
  if (!pending && !decided || park.turnRevision !== revision + (pending ? 1 : 2)
    || !isDeepStrictEqual(row.content, { waitKind: "approval", approvalId, toolCallId, action: "submit_application",
      title: row.title, body: row.body, impact: { externalSubmission: true, jobId }, scopeHash, receiptRevision: revision,
      expiresAt: row.expiresAt.toISOString(), ...(decided ? { decision: "approved", respondedAt: decided.toISOString(), responseAvailable: true } : { decision: null }) })) return null
  const events = (type: string, limit: number) => client.query<Row>(`SELECT "id","sessionId","turnId","itemId","taskId","sequence"::text AS "sequence",
      "type","actor","correlationId","causationId","idempotencyKey","payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"=$3 AND ("correlationId"=$4
      OR "payload"->>'approvalId'=$4 OR "payload"->>'waitId'=$4 OR ($3='approval.resolved' AND "itemId"=$5))
    ORDER BY "sequence"::bigint DESC LIMIT $6`, [sessionId, turnId, type, approvalId, itemId, limit])
  const initialCandidates = (await events("approval.requested", 2)).rows
  const latestRotationCandidates = (await events("approval.receipt_rotated", 1)).rows
  const resolvedCandidates = (await events("approval.resolved", 2)).rows
  const expected = { sessionId, turnId, applicationTaskId, approvalId, waitItemId: itemId, toolCallId,
    currentRevision: revision, currentScopeHash: scopeHash, nextTurnRevision: park.turnRevision }
  if (!pending) return matchesApprovedFillReceiptLineage({ initialCandidates, latestRotationCandidates, resolvedCandidates, expected }) ? row.expiresAt : null
  if (initialCandidates.length !== 1 || resolvedCandidates.length !== 0 || latestRotationCandidates.length > 1) return null
  const issued = initialCandidates[0]!, rotation = latestRotationCandidates[0], originalHash = record(issued.payload)?.scopeHash
  const issuedSequence = sequence(issued.sequence)
  if (!hash(originalHash) || !issuedSequence || issued.itemId !== null || issued.taskId !== applicationTaskId || issued.actor !== "orchestrator"
    || issued.correlationId !== approvalId || issued.causationId !== null || issued.idempotencyKey !== `approval:${approvalId}:requested`
    || !isDeepStrictEqual(issued.payload, { approvalId, action: "submit_application", revision, scopeHash: originalHash })) return null
  if (!rotation) return scopeHash === originalHash ? row.expiresAt : null
  const rotatedSequence = sequence(rotation.sequence)
  return rotatedSequence && issuedSequence < rotatedSequence && scopeHash !== originalHash
    && rotation.itemId === itemId && rotation.taskId === applicationTaskId && rotation.actor === "system"
    && rotation.correlationId === approvalId && rotation.causationId === null
    && rotation.idempotencyKey === `approval:${approvalId}:receipt-rotated:${scopeHash}`
    && isDeepStrictEqual(rotation.payload, { approvalId: "[REDACTED]", revision, scopeHash }) ? row.expiresAt : null
}

async function settle(client: PoolClient, park: Park, finishedAt: Date): Promise<void> {
  const fill = await readCompletedFill(client, park, finishedAt)
  if (!fill) return
  const expiresAt = await readCurrentApproval(client, park, fill)
  if (!expiresAt) return
  const wait = await readOriginalWait(client, park)
  if (!wait) return
  const { userId, sessionId, turnId, rootTaskId, fillerTaskId, attemptCount, dependency } = park
  const graphScope = { userId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId }
  const snapshot = await readDurableWaitSnapshot(client, graphScope)
  if (!snapshot?.nodes.some(node => node.taskId === fillerTaskId)) return
  let outcome: ReturnType<typeof buildDurableWaitOutcome>
  try {
    const graph = await revalidateDurableWaitDependencies(client, graphScope, snapshot, [fill.filler])
    if (!graph.snapshot || graph.targets.length !== 1 || graph.targets[0]?.id !== fillerTaskId || graph.targets[0].status !== "completed") return
    outcome = buildDurableWaitOutcome({ ...wait, status: "ready", matchedTaskIds: [fillerTaskId] }, graph.targets, graph.snapshot, rootTaskId)
  } catch (error: unknown) {
    if (error instanceof Error && ["task_graph_verification_report_invalid", "wait_consume_verification_report_invalid",
      "wait_consume_repair_receipt_invalid", "wait_consume_outcome_invalid"].includes(error.message)) return
    throw error
  }
  if (!outcome) return
  const saved = await client.query<{ id: string; consumedAt: Date }>(`WITH stamp AS MATERIALIZED
      (SELECT date_trunc('milliseconds',clock_timestamp()) AS "at")
    UPDATE "agent_wait_conditions" AS wait SET "status"='ready',"matchedTaskIds"=$1::jsonb,
      "resolvedAt"=stamp."at","result"=jsonb_set(wait."result",'{outcome}',$2::jsonb,true),
      "consumedAt"=stamp."at","updatedAt"=stamp."at"
    FROM stamp WHERE wait."id"=$3 AND wait."userId"=$4 AND wait."sessionId"=$5 AND wait."turnId"=$6 AND wait."parentTaskId"=$7
      AND wait."status"='waiting' AND wait."suspendedAt" IS NOT NULL AND wait."resolvedAt" IS NULL AND wait."consumedAt" IS NULL
      AND wait."deadlineAt">stamp."at" AND $8::timestamp(3)>stamp."at" RETURNING wait."id",wait."consumedAt"`,
  [JSON.stringify([fillerTaskId]), JSON.stringify(outcome.value), wait.id, userId, sessionId, turnId, rootTaskId, expiresAt])
  if (saved.rowCount === 0) return
  const row = saved.rows[0]
  if (saved.rowCount !== 1 || saved.rows.length !== 1 || row?.id !== wait.id || !date(row.consumedAt) || row.consumedAt < finishedAt) throw conflict()
  const { applicationTaskId, jobId, approvalId } = fill
  const receipt = reviewedFillDependencyWaitReceipt({ userId, sessionId, fillTurnId: turnId, rootTaskId, applicationTaskId, jobId, approvalId },
    { ...dependency, fillerTaskId, fillerAttemptCount: attemptCount, waitStepId: wait.stepId, waitToolCallId: wait.toolCallId }, row.consumedAt)
  const inserted = await client.query(`INSERT INTO "application_task_events" ("id","taskId","type","actor","body","data","createdAt")
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT ("id") DO NOTHING`,
  [receipt.id, applicationTaskId, receipt.type, receipt.actor, receipt.body, JSON.stringify(receipt.data), row.consumedAt])
  if (inserted.rowCount !== 1) throw conflict()
}

function conflict(): Error { return new Error("reviewed_fill_dependency_settlement_unconfirmed") }
function hash(value: unknown): value is string { return typeof value === "string" && HASH.test(value) }
function sequence(value: unknown): bigint | null { return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) ? BigInt(value) : null }
function date(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
function record(value: unknown): Row | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null }

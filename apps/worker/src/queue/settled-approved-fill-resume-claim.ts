import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import { buildCanonicalTurnResumeState } from "../runtime/canonical-turn-wait-resume-accounting.js"
import { matchesApprovedFillReceiptLineage } from "../runtime/turns/approved-fill-receipt-lineage.js"
import type { TurnLease } from "../runtime/turns/lease.js"
import { readSettledApprovedFillDependencyPark } from "./settled-approved-fill-dependency-park.js"
import type { parseSettledApprovedFillResumeOutboxRow } from "./settled-approved-fill-resume-outbox.js"
import { observeSettledFillResume, type SettledFillResumeObserver, type SettledFillResumeStage } from "./settled-approved-fill-resume-observation.js"

type Row = Record<string, unknown>
export type SettledFillResumeReceipt = NonNullable<ReturnType<typeof parseSettledApprovedFillResumeOutboxRow>>
type Payload = SettledFillResumeReceipt["payload"]
type Scope = Readonly<{ status: "parked" | "completed"; revision: number; leaseVersion: number; rootStatus: "waiting_for_user" | "waiting" | "completed"; rootResult: unknown }>

export async function lockSettledFillResumeScope(client: PoolClient, payload: Payload): Promise<Scope | null> {
  const { userId, sessionId, fillTurnId, rootTaskId } = payload
  const session = await client.query<Row>(`SELECT "id" FROM "agent_sessions" AS session
    WHERE session."id"=$1 AND session."userId"=$2 AND session."status" IN ('running','waiting_for_user','completed')
      AND current_setting('app.user_id', true)=$2
      AND NOT EXISTS (SELECT 1 FROM "agent_events" pause WHERE pause."sessionId"=$1 AND pause."turnId"=$3 AND pause."type"='session.pause_requested'
        AND NOT EXISTS (SELECT 1 FROM "agent_events" resumed WHERE resumed."sessionId"=$1 AND resumed."turnId"=$3
          AND resumed."type"='session.resume_requested' AND resumed."sequence">pause."sequence"))
    FOR UPDATE`, [sessionId, userId, fillTurnId])
  if (session.rows.length !== 1 || session.rows[0]?.id !== sessionId) return null
  const turn = await client.query<Row>(`SELECT "status","revision","leaseVersion","finalResponse","completedAt" FROM "agent_turns"
    WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "rootTaskId"=$4 AND "source"='user'
      AND ("executionMode"='canonical_task_graph' OR "executionMode" IS NULL) AND "status" IN ('waiting_for_approval','completed')
      AND "leaseOwnerId" IS NULL AND "leaseStartedAt" IS NULL AND "leaseExpiresAt" IS NULL AND "error" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "agent_events" stopped WHERE stopped."sessionId"=$2 AND stopped."turnId"=$1 AND stopped."type"='turn.interrupted')
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" stopped WHERE stopped."idempotencyKey"=$5)
    FOR UPDATE`, [fillTurnId, sessionId, userId, rootTaskId, `agent-task-graph-stop:${sessionId}:${fillTurnId}`])
  const current = turn.rows[0]
  if (turn.rows.length !== 1 || !current || !safeCount(current.revision) || !safeCount(current.leaseVersion)) return null
  const status = current.status === "completed" && current.completedAt instanceof Date && typeof current.finalResponse === "string" ? "completed"
    : current.status === "waiting_for_approval" && current.completedAt === null && current.finalResponse === null ? "parked" : null
  if (!status) return null
  const root = await client.query<Row>(`SELECT "id","status","result" FROM "sub_agent_tasks"
    WHERE "id"=$1 AND "rootTaskId"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "parentTaskId" IS NULL
      AND "role"='orchestrator' AND "taskType"='root' AND "depth"=0 AND "attemptCount"=1 AND "status"=ANY($4::text[])
      AND "leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL AND "interruptRequestedAt" IS NULL
      AND "closedAt" IS NULL AND "nextAttemptAt" IS NULL AND "failureReason" IS NULL
      AND (("status"='completed' AND "completedAt" IS NOT NULL) OR ("status" IN ('waiting_for_user','waiting') AND "completedAt" IS NULL))
    FOR UPDATE`, [rootTaskId, sessionId, fillTurnId, status === "parked" ? ["waiting_for_user", "waiting"] : ["completed"]])
  const row = root.rows[0], rootStatus = row?.status
  if (root.rows.length !== 1 || row?.id !== rootTaskId
    || rootStatus !== "completed" && rootStatus !== "waiting_for_user" && rootStatus !== "waiting") return null
  if ((status === "completed") !== (rootStatus === "completed")) return null
  return { status, revision: current.revision, leaseVersion: current.leaseVersion, rootStatus, rootResult: row.result }
}

async function hasExactResolvedWait(client: PoolClient, scope: Scope, payload: Payload): Promise<boolean> {
  const { approvalId, applicationTaskId, jobId, userId, sessionId, fillTurnId, constraintHash, rootTaskId } = payload
  if (approvalId !== `application-fill:${applicationTaskId}:${fillTurnId}`) return false
  const itemId = `agent-wait:approval:${approvalId}`, toolCallId = `application-submit:${applicationTaskId}`
  const { rows } = await client.query<Row>(`SELECT approval."title",approval."body",approval."revision",approval."expiresAt",
      approval."decidedAt", item."content", resolved."payload" AS "resolution",
      jsonb_build_object('id',issued."id",'sessionId',issued."sessionId",'turnId',issued."turnId",'itemId',issued."itemId",
        'taskId',issued."taskId",'sequence',issued."sequence"::text,'type',issued."type",'actor',issued."actor",
        'correlationId',issued."correlationId",'causationId',issued."causationId",'idempotencyKey',issued."idempotencyKey",
        'payload',issued."payload") AS "lineageIssued",
      rotation."event" AS "lineageRotation",
      jsonb_build_object('id',resolved."id",'sessionId',resolved."sessionId",'turnId',resolved."turnId",'itemId',resolved."itemId",
        'taskId',resolved."taskId",'sequence',resolved."sequence"::text,'type',resolved."type",'actor',resolved."actor",
        'correlationId',resolved."correlationId",'causationId',resolved."causationId",'idempotencyKey',resolved."idempotencyKey",
        'payload',resolved."payload") AS "lineageResolved"
    FROM "agent_approvals" approval JOIN "agent_items" item ON item."id"=$5 AND item."sessionId"=$2 AND item."turnId"=$3
    JOIN "agent_events" resolved ON resolved."sessionId"=$2 AND resolved."turnId"=$3 AND resolved."type"='approval.resolved'
      AND (resolved."itemId"=item."id" OR resolved."correlationId"=$4 OR resolved."payload"->>'approvalId'=$4)
    JOIN "agent_events" issued ON issued."sessionId"=$2 AND issued."turnId"=$3 AND issued."type"='approval.requested'
      AND (issued."correlationId"=$4 OR issued."payload"->>'approvalId'=$4)
    LEFT JOIN LATERAL (SELECT jsonb_build_object('id',rotated."id",'sessionId',rotated."sessionId",'turnId',rotated."turnId",
        'itemId',rotated."itemId",'taskId',rotated."taskId",'sequence',rotated."sequence"::text,'type',rotated."type",
        'actor',rotated."actor",'correlationId',rotated."correlationId",'causationId',rotated."causationId",
        'idempotencyKey',rotated."idempotencyKey",'payload',rotated."payload") AS "event"
      FROM "agent_events" rotated WHERE rotated."sessionId"=$2 AND rotated."turnId"=$3
        AND rotated."type"='approval.receipt_rotated'
        AND (rotated."correlationId"=$4 OR rotated."payload"->>'approvalId'=$4)
      ORDER BY rotated."sequence" DESC LIMIT 1) rotation ON TRUE
    WHERE approval."id"=$4 AND approval."userId"=$1 AND approval."sessionId"=$2 AND approval."turnId"=$3
      AND approval."taskId"=$6 AND approval."jobId"=$7 AND approval."type"='submit_application' AND approval."status"='consumed'
      AND approval."toolCallId"=$8 AND approval."scopeHash"=$9 AND approval."decidedAt"<=approval."consumedAt"
      AND approval."consumedAt"<approval."expiresAt"
      AND item."type"='approval_request' AND item."phase"='commentary' AND item."status"='completed'
      AND item."taskId" IS NULL AND item."stepId" IS NULL AND item."revision"=1 AND item."completedAt" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "agent_events" newer WHERE newer."sessionId"=$2 AND newer."sequence">issued."sequence"
        AND (newer."type"='goal.revision' OR (newer."turnId"=$3 AND newer."type" IN ('turn.resumed','turn.completed','turn.failed'))))
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" pending WHERE pending."aggregateId"=$2 AND pending."publishedAt" IS NULL
        AND pending."topic" IN ('agent.turn.wakeup','agent.turn.dispatch') AND pending."payload"->>'turnId'=$3)
      AND NOT EXISTS (SELECT 1 FROM "agent_inputs" pending WHERE pending."sessionId"=$2 AND pending."userId"=$1
        AND pending."status" IN ('accepted','queued') AND pending."consumedByStepId" IS NULL AND pending."consumedAt" IS NULL
        AND pending."cancelledAt" IS NULL AND (pending."targetTurnId"=$3 OR pending."delivery"='follow_up'))
      AND NOT EXISTS (SELECT 1 FROM "sub_agent_tasks" child WHERE child."sessionId"=$2 AND child."turnId"=$3
        AND child."rootTaskId"=$10 AND child."id"<>$10 AND child."status" NOT IN ('completed','failed','interrupted','cancelled'))
      AND NOT EXISTS (SELECT 1 FROM "agent_items" other WHERE other."sessionId"=$2 AND other."turnId"=$3 AND other."id"<>$5
        AND other."type" IN ('approval_request','question') AND other."status" IN ('started','streaming'))
    LIMIT 2`, [userId, sessionId, fillTurnId, approvalId, itemId, applicationTaskId, jobId, toolCallId, constraintHash, rootTaskId])
  const row = rows[0], receiptRevision = row?.revision
  if (rows.length !== 1 || !row || !safeCount(receiptRevision) || scope.revision !== receiptRevision + 2
    || !(row.decidedAt instanceof Date) || !(row.expiresAt instanceof Date) || !Number.isFinite(row.decidedAt.getTime())
    || !Number.isFinite(row.expiresAt.getTime()) || row.decidedAt >= row.expiresAt
    || typeof row.title !== "string" || typeof row.body !== "string") return false
  const lineage = matchesApprovedFillReceiptLineage({ initialCandidates: [row.lineageIssued],
    latestRotationCandidates: row.lineageRotation === null ? [] : [row.lineageRotation],
    resolvedCandidates: [row.lineageResolved], expected: { sessionId, turnId: fillTurnId, applicationTaskId,
      approvalId, waitItemId: itemId, toolCallId, currentRevision: receiptRevision,
      currentScopeHash: constraintHash, nextTurnRevision: scope.revision } })
  return lineage && isDeepStrictEqual(row.resolution, { waitKind: "approval", waitId: approvalId, itemId, turnId: fillTurnId,
    toolCallId, status: "approved", nextTurnRevision: scope.revision, answerAvailable: false })
    && isDeepStrictEqual(row.content, { waitKind: "approval", approvalId, toolCallId, action: "submit_application",
      title: row.title, body: row.body, impact: { externalSubmission: true, jobId }, scopeHash: constraintHash, receiptRevision,
      expiresAt: row.expiresAt.toISOString(), decision: "approved", respondedAt: row.decidedAt.toISOString(), responseAvailable: true })
}

/** Reads persisted Root counters after the caller holds the exact owner-scoped Session, Turn, and Root locks. */
export async function readSettledApprovedFillAccounting(
  client: Pick<PoolClient, "query">,
  scope: Readonly<{ userId: string; sessionId: string; fillTurnId: string; rootTaskId: string }>,
) {
  const { userId, sessionId, fillTurnId: turnId, rootTaskId } = scope
  const steps = await client.query<Row>(`SELECT "id","taskId","ordinal","attempt","status","finishReason","errorCode","inputThroughSequence",
    "consumedInputIds","inputTokens","outputTokens","estimatedCostUsd","completedAt" FROM "agent_steps"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND ("taskId" IS NULL OR "taskId"=$3) ORDER BY "ordinal","attempt"`, [sessionId, turnId, rootTaskId])
  const last = steps.rows.at(-1)
  if (!last || !steps.rows.every(step => step.completedAt instanceof Date && safeCount(step.ordinal)
    && safeCount(step.inputTokens) && safeCount(step.outputTokens)
    && typeof step.estimatedCostUsd === "string" && /^\d+(?:\.\d+)?$/.test(step.estimatedCostUsd)
    && /^\d{1,19}$/.test(String(step.inputThroughSequence))
    && ["completed","failed","interrupted","waiting_for_tool","waiting_for_approval","waiting_for_user"].includes(String(step.status)))) return null
  const items = await client.query<Row>(`SELECT "id","stepId","taskId","type","status","revision","content" FROM "agent_items"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND ("taskId" IS NULL OR "taskId"=$3) AND "type" IN ('tool_call','tool_result')
    ORDER BY "createdAt","id"`, [sessionId, turnId, rootTaskId])
  if (items.rows.some(item => item.status !== "completed" && item.status !== "failed" && item.status !== "interrupted")) return null
  const events = await client.query<Row>(`SELECT event."id",event."type",event."actor",session."userId",event."sessionId",event."turnId",
    event."taskId",event."sequence",event."correlationId",event."causationId",event."itemId",event."idempotencyKey",
    item."type" AS "eventItemType",item."stepId" AS "eventItemStepId",item."taskId" AS "eventItemTaskId",event."payload"
    FROM "agent_events" event JOIN "agent_sessions" session ON session."id"=event."sessionId" AND session."userId"=$4
    LEFT JOIN "agent_items" item ON item."id"=event."itemId" AND item."sessionId"=$1 AND item."turnId"=$2 AND item."taskId"=$3
    WHERE event."sessionId"=$1 AND event."turnId"=$2 AND (event."taskId" IS NULL OR event."taskId"=$3)
      AND event."type" IN ('model.started','model.completed','model.usage','tool_call.started','tool_call.completed','tool_call.failed',
        'step.completed','final.rejected','item.started','item.delta','item.completed') ORDER BY event."sequence"`, [sessionId, turnId, rootTaskId, userId])
  const ordinal = await client.query<{ maxOrdinal: number | null }>(`SELECT MAX("ordinal") AS "maxOrdinal" FROM "agent_steps"
    WHERE "sessionId"=$1 AND "turnId"=$2`, [sessionId, turnId])
  const maxOrdinal = ordinal.rows[0]?.maxOrdinal
  if (!safeCount(maxOrdinal) || maxOrdinal >= 2_147_483_647) return null
  return buildCanonicalTurnResumeState({ last, maxOrdinal, steps: steps.rows, items: items.rows, events: events.rows,
    persistedToolCallCount: items.rows.filter(item => item.type === "tool_call").length, scope: { userId, sessionId, turnId, rootTaskId } }) ?? null
}

async function observeClaimRead<T>(observer: SettledFillResumeObserver | undefined, stage: SettledFillResumeStage,
  read: () => Promise<T>, accepted: (value: T) => boolean): Promise<T> {
  observeSettledFillResume(observer, stage, "entered")
  try {
    const value = await read()
    if (observer) {
      try { observeSettledFillResume(observer, stage, accepted(value) ? "advanced" : "unavailable") } catch { /* Diagnostic only. */ }
    }
    return value
  } catch (error) { observeSettledFillResume(observer, stage, "exception"); throw error }
}

export async function claimParkedSettledFillResume(client: PoolClient, scope: Scope, payload: Payload,
  observer?: SettledFillResumeObserver) {
  if (scope.status !== "parked" || scope.leaseVersion >= 2_147_483_647 || scope.revision > 2_147_483_645) {
    observeSettledFillResume(observer, "claim", "unavailable")
    return null
  }
  if (!await observeClaimRead(observer, "approval_wait", () => hasExactResolvedWait(client, scope, payload), Boolean)) return null
  const accounting = await observeClaimRead(observer, "accounting", () => readSettledApprovedFillAccounting(client, {
    userId: payload.userId, sessionId: payload.sessionId, fillTurnId: payload.fillTurnId, rootTaskId: payload.rootTaskId,
  }), Boolean)
  if (!accounting) return null
  if (scope.rootStatus === "waiting") {
    const dependency = await observeClaimRead(observer, "dependency", () => readSettledApprovedFillDependencyPark(client, payload, scope.rootResult),
      value => !!value && value.stepCount === accounting.stepCount && value.toolCallCount === accounting.toolCallCount)
    if (!dependency || dependency.stepCount !== accounting.stepCount || dependency.toolCallCount !== accounting.toolCallCount) return null
  } else if (scope.rootResult !== null && !isDeepStrictEqual(scope.rootResult, {
    status: "waiting_for_approval", stepCount: accounting.stepCount, toolCallCount: accounting.toolCallCount,
    finalItemId: null, waitId: payload.approvalId,
  })) { observeSettledFillResume(observer, "dependency", "unavailable"); return null }
  else observeSettledFillResume(observer, "dependency", "advanced")
  const { userId, sessionId, fillTurnId: turnId, rootTaskId } = payload
  const ownerId = `settled-fill-resume:${randomUUID()}`
  const lease = await observeClaimRead(observer, "claim", () => client.query<Pick<TurnLease, "leaseVersion" | "leaseStartedAt" | "leaseExpiresAt">>(`WITH stamp AS MATERIALIZED
      (SELECT date_trunc('milliseconds',clock_timestamp()) AS "at")
    UPDATE "agent_turns" AS turn SET "status"='in_progress',"leaseOwnerId"=$7,"leaseVersion"=turn."leaseVersion"+1,
      "leaseStartedAt"=stamp."at","leaseExpiresAt"=stamp."at"+interval '30 seconds',"updatedAt"=stamp."at","revision"=turn."revision"+1
    FROM stamp WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4
      AND turn."status"='waiting_for_approval' AND turn."revision"=$5 AND turn."leaseVersion"=$6
      AND turn."leaseOwnerId" IS NULL AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
    RETURNING turn."leaseVersion",turn."leaseStartedAt",turn."leaseExpiresAt"`, [turnId, sessionId, userId, rootTaskId, scope.revision, scope.leaseVersion, ownerId]),
    value => value.rowCount === 1 && value.rows.length === 1 && value.rows[0]?.leaseVersion === scope.leaseVersion + 1
      && value.rows[0]?.leaseStartedAt instanceof Date && value.rows[0]?.leaseExpiresAt instanceof Date
      && value.rows[0].leaseExpiresAt.getTime() - value.rows[0].leaseStartedAt.getTime() === 30_000)
  const owned = lease.rows[0]
  if (lease.rowCount === 0) return null
  if (lease.rowCount !== 1 || lease.rows.length !== 1 || !owned || owned.leaseVersion !== scope.leaseVersion + 1
    || !(owned.leaseStartedAt instanceof Date) || !(owned.leaseExpiresAt instanceof Date)
    || owned.leaseExpiresAt.getTime() - owned.leaseStartedAt.getTime() !== 30_000) throw new Error("settled_fill_resume_lease_unconfirmed")
  return { lease: { userId, sessionId, turnId, ownerId, ...owned } satisfies TurnLease, accounting }
}

function safeCount(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 }

import { createHash } from "node:crypto"
import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { SESSION_WORK_ADMISSION } from "../session-gate.js"
import { appendTaskGraphReceipt } from "../subagents/task-graph-pg-events.js"
import { isValidScoutTaskEnvelope } from "../subagents/task-graph-pg-completed-dependency-verification.js"
import { loadTaskGraph, type LoadedGraph } from "../subagents/task-graph-pg-state.js"
import { verifyCompletedTaskGraphNodeEvidence } from "../subagents/task-graph-pg-verification.js"
import { canonicalTaskGraphJson } from "../subagents/task-graph-snapshot.js"
import { verifyObjectiveLocationQuestionResumeEvents } from "../subagents/task-graph-objective-location-answer.js"
import { parseStoredTaskGraphVerificationReport, type TaskGraphVerificationDependencyBinding } from "../subagents/task-graph-verification-report.js"
import { steeringReconciliationId, steeringReconciliationRevision, steeringReconciliationSequence } from "../subagents/steering-reconciliation-contract.js"
import type { TurnLease } from "./lease.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE } from "./turn-question-contract.js"
import { readMissingObjectiveLocationIssuance, type readObjectiveLocationQuestionProof } from "./turn-question-objective-location-choice.js"
import type { TurnQuestionPlanningReadOwner, TurnQuestionPlanningReceipt, TurnQuestionPlanningWaitRef } from "./turn-question-planning-contract.js"
import { questionConflict, questionId, questionItemId, type CompletedQuestionResult } from "./turn-question-store-guards.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type LocationRenewalOwner = TurnQuestionPlanningReadOwner & Pick<TurnLease, "ownerId" | "leaseVersion">
export type LocationRenewalSource = Readonly<{
  sourceStepId: string; sourceStepOrdinal: number; sourceCallId: string; sourceWaitId: string; sourceQuestionItemId: string
  rootAttemptCount: number; graphRevision: number; objectiveScopeDigest: string; criterionId: string
  answerEventId: string; sourceAnswerSequence: string; wakeupEventId: string; resumeEventId: string
  scout: TaskGraphVerificationDependencyBinding
}>

function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null
}
function digest(value: unknown): string { return createHash("sha256").update(canonicalTaskGraphJson(value)).digest("hex") }

async function readCurrentSource(client: Queryable, owner: LocationRenewalOwner, plan: TurnQuestionPlanningReceipt,
  nextStepId?: string): Promise<Row | undefined> {
  const result = await client.query<Row>(`SELECT turn."revision", root."attemptCount", ask."ordinal"
    FROM "agent_sessions" AS session
    JOIN "agent_turns" AS turn ON turn."id" = $3 AND turn."sessionId" = session."id" AND turn."userId" = $2
    JOIN "sub_agent_tasks" AS root ON root."id" = $4 AND root."id" = turn."rootTaskId"
      AND root."sessionId" = session."id" AND root."turnId" = turn."id"
      AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator'
      AND root."taskType" = 'root' AND root."status" IN ('waiting_for_user', 'running')
      AND root."interruptRequestedAt" IS NULL AND root."closedAt" IS NULL AND root."attemptCount" = 1
    JOIN "agent_steps" AS ask ON ask."id" = $7 AND ask."sessionId" = session."id" AND ask."turnId" = turn."id"
      AND ask."taskId" = root."id" AND ask."attempt" = root."attemptCount" AND ask."status" = 'waiting_for_user'
      AND ask."inputThroughSequence" = $8 AND ask."errorCode" IS NULL
    WHERE session."id" = $1 AND session."userId" = $2 AND ${SESSION_WORK_ADMISSION}
      AND turn."status" = 'in_progress' AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6
      AND turn."leaseExpiresAt" > clock_timestamp() AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
      AND NOT (turn."input" ? 'input') AND turn."input"->'intent' = $9::jsonb
      AND NOT EXISTS (SELECT 1 FROM "agent_steps" AS newer WHERE newer."sessionId" = session."id" AND newer."turnId" = turn."id"
        AND newer."taskId" = root."id" AND newer."ordinal" > ask."ordinal"
        AND NOT COALESCE(newer."id" = $10 AND newer."ordinal" = ask."ordinal" + 1
          AND newer."attempt" = 1 AND newer."status" = 'streaming', FALSE))
      AND NOT EXISTS (SELECT 1 FROM "agent_inputs" AS steer WHERE steer."sessionId" = session."id" AND steer."targetTurnId" = turn."id"
        AND steer."userId" = $2 AND steer."delivery" = 'steer' AND steer."cancelledAt" IS NULL AND steer."acceptedSequence" > $8)
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS adopted WHERE adopted."sessionId" = session."id"
        AND adopted."turnId" = turn."id" AND adopted."type" = 'native_verification.objective_analyst_location_binding_receipt')`,
  [owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, owner.ownerId, owner.leaseVersion,
    plan.stepId, plan.inputCheckpoint.throughSequence, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), nextStepId ?? null])
  return result.rows.length === 1 ? result.rows[0] : undefined
}

async function readSourceResume(client: Queryable, owner: TurnQuestionPlanningReadOwner, plan: TurnQuestionPlanningReceipt,
  currentRevision: number | undefined, planningSequence: bigint, recordedAfter = planningSequence) {
  const { rows } = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "sequence", "type", "actor", "taskId", "itemId",
      "correlationId", "causationId", "idempotencyKey", "payload" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" IN ('item.started', 'question.answered', 'turn.wakeup', 'turn.resumed')
      AND ("itemId" = $3 OR "payload"->>'waitId' = $4 OR ("type" = 'question.answered' AND "correlationId" = $4))
    ORDER BY "sequence" LIMIT 5`, [owner.sessionId, owner.turnId, plan.questionItemId, plan.waitId])
  const startedAt = steeringReconciliationSequence(rows[0]?.sequence), answeredAt = steeringReconciliationSequence(rows[1]?.sequence)
  const answerRevision = record(rows[1]?.payload)?.nextTurnRevision
  if (startedAt === null || answeredAt === null || startedAt >= planningSequence || recordedAfter >= answeredAt
    || !steeringReconciliationRevision(answerRevision) || (currentRevision !== undefined && answerRevision >= currentRevision)) return null
  const chain = verifyObjectiveLocationQuestionResumeEvents(owner, plan, rows)
  return chain && { ...chain, sourceAnswerSequence: answeredAt.toString() }
}

export async function readRetainedLocationScout(client: Queryable, owner: TurnQuestionPlanningReadOwner,
  graph: LoadedGraph): Promise<TaskGraphVerificationDependencyBinding | null> {
  const scope = { ...owner, parentTaskId: owner.rootTaskId }, snapshot = graph.snapshot
  if (!snapshot || graph.discoveryTurnEligibility !== "ordinary") return null
  const completed = snapshot.nodes.filter(node => node.templateId === "scout" && graph.tasks.get(node.taskId)?.status === "completed")
  const [node] = completed
  if (completed.length !== 1 || !node || node.verificationDisposition !== "typed"
    || node.verification?.role !== "scout" || node.repairOf || node.nativeDelegation) return null
  const task = graph.tasks.get(node.taskId), result = record(task?.result)
  const attempt = task?.attemptCount
  if (!task || !steeringReconciliationRevision(attempt) || attempt < 1 || task.role !== "scout" || task.failureReason !== null
    || !isValidScoutTaskEnvelope(node, task.taskType, task.expectedOutputSchema, task.allowedActions)
    || result?.status !== "completed" || !Object.hasOwn(result, "structuredResult")) return null
  const report = parseStoredTaskGraphVerificationReport(result.taskGraphVerificationReport, node.verification.criteria.map(criterion => criterion.id), [])
  if (!report || report.status !== "passed" || !report.resultDigest || !report.evidenceDigest) return null
  const verified = await verifyCompletedTaskGraphNodeEvidence(client, {
    scope: { ...scope, taskId: node.taskId, attemptCount: attempt }, node, snapshot, structuredResult: result.structuredResult,
  })
  if (!verified.verified || verified.projection?.role !== "scout" || canonicalTaskGraphJson(verified.report) !== canonicalTaskGraphJson({
    verifierVersion: report.verifierVersion, status: report.status, reasonCode: report.reasonCode, criteria: report.criteria,
    evidenceDigest: report.evidenceDigest, resultDigest: report.resultDigest,
  })) return null
  return { nodeKey: node.key, taskId: node.taskId, attemptCount: attempt, nodeDigest: digest(node),
    resultDigest: report.resultDigest, evidenceDigest: report.evidenceDigest, reportDigest: digest(verified.report) }
}

/** Nominate a recovery under the existing exact Turn lease. Its output carries no selected option or answer text. */
export async function readObjectiveLocationRenewalSource(client: Queryable, input: Readonly<{
  owner: LocationRenewalOwner; plan: TurnQuestionPlanningReceipt; call: CompletedQuestionResult; questionContent: Row
  questionRevision: unknown; stepPlanningSequence: unknown; nextStepId?: string
}>): Promise<LocationRenewalSource | null> {
  const { owner, plan, call } = input, planningSequence = steeringReconciliationSequence(input.stepPlanningSequence)
  if (input.questionRevision !== 1 || planningSequence === null || plan.pendingSteers.length) return null
  const missing = await readMissingObjectiveLocationIssuance(client, owner, plan, call, input.questionContent)
  if (!missing) return null
  const current = await readCurrentSource(client, owner, plan, input.nextStepId)
  if (!current || current.attemptCount !== missing.rootAttemptCount
    || !steeringReconciliationRevision(current.revision) || !steeringReconciliationRevision(current.ordinal)) return null
  const chain = await readSourceResume(client, owner, plan, current.revision, planningSequence)
  if (!chain) return null
  const graph = await loadTaskGraph(client, { ...owner, parentTaskId: owner.rootTaskId }, false)
  if (graph.state?.revision !== plan.graphRevisionAtAsk) return null
  const scout = await readRetainedLocationScout(client, owner, graph)
  if (!scout) return null
  return { ...missing, sourceStepId: plan.stepId, sourceStepOrdinal: current.ordinal, sourceCallId: plan.toolCallId, sourceWaitId: plan.waitId,
    sourceQuestionItemId: plan.questionItemId, answerEventId: chain.answerEventId, sourceAnswerSequence: chain.sourceAnswerSequence,
    wakeupEventId: chain.wakeupEventId, resumeEventId: chain.resumeEventId, scout }
}

const LOCATION_EVENT = "agent.plan.objective_location_question"
const RENEWAL_SCHEMA = "agent-harness.v2.objective-location-question-renewal.v1"
type Issuance = NonNullable<Awaited<ReturnType<typeof readObjectiveLocationQuestionProof>>>
type RenewalIdentity = Pick<LocationRenewalOwner, "userId" | "sessionId" | "turnId" | "rootTaskId">
export type LocationRenewalLink = RenewalIdentity & Readonly<{
  schemaVersion: typeof RENEWAL_SCHEMA
  stepId: string; toolCallId: string; issuanceEventId: string; source: LocationRenewalSource
}>

export type ReadLocationRenewalLink = LocationRenewalLink & Readonly<{ linkedAt: bigint }>

function renewalKey(owner: RenewalIdentity): string {
  return `turn:${owner.turnId}:event:objective-location-question-renewal:${owner.rootTaskId}`
}
function exact(value: Row, expected: readonly string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key))
}
function parseLink(value: unknown, owner: RenewalIdentity): LocationRenewalLink | null {
  const data = record(value), source = record(data?.source), scout = record(source?.scout)
  const ids = ["sourceStepId", "sourceCallId", "sourceWaitId", "sourceQuestionItemId", "criterionId", "answerEventId", "wakeupEventId", "resumeEventId"]
  const hash = (item: unknown) => typeof item === "string" && /^[a-f0-9]{64}$/u.test(item)
  if (!data || !source || !scout || !exact(data, ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "toolCallId", "issuanceEventId", "source"])
    || data.schemaVersion !== RENEWAL_SCHEMA || data.userId !== owner.userId || data.sessionId !== owner.sessionId
    || data.turnId !== owner.turnId || data.rootTaskId !== owner.rootTaskId
    || ![data.stepId, data.toolCallId, data.issuanceEventId].every(steeringReconciliationId)
    || !exact(source, [...ids, "sourceStepOrdinal", "sourceAnswerSequence", "rootAttemptCount", "graphRevision", "objectiveScopeDigest", "scout"])
    || typeof source.sourceAnswerSequence !== "string" || steeringReconciliationSequence(source.sourceAnswerSequence) === null
    || !ids.every(key => steeringReconciliationId(source[key])) || source.rootAttemptCount !== 1
    || !steeringReconciliationRevision(source.sourceStepOrdinal) || !Number.isSafeInteger(source.sourceStepOrdinal + 1)
    || !steeringReconciliationRevision(source.graphRevision) || !source.graphRevision
    || typeof source.objectiveScopeDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(source.objectiveScopeDigest)
    || data.stepId === source.sourceStepId || data.toolCallId === source.sourceCallId
    || !exact(scout, ["nodeKey", "taskId", "attemptCount", "nodeDigest", "resultDigest", "evidenceDigest", "reportDigest"])
    || ![scout.nodeKey, scout.taskId].every(steeringReconciliationId) || !steeringReconciliationRevision(scout.attemptCount)
    || scout.attemptCount < 1 || ![scout.nodeDigest, scout.resultDigest, scout.evidenceDigest, scout.reportDigest].every(hash)) return null
  const oldWait = questionId(owner, source.sourceStepId as string, source.sourceCallId as string)
  if (source.sourceWaitId !== oldWait || source.sourceQuestionItemId !== questionItemId(oldWait)) return null
  return data as LocationRenewalLink
}

/** One closed private link per Root. The ordinary issuance stays byte-compatible. */
export async function readObjectiveLocationRenewalLink(client: Queryable, owner: RenewalIdentity): Promise<ReadLocationRenewalLink | null | undefined> {
  const key = renewalKey(owner)
  const { rows } = await client.query<Row>(`SELECT event."type", event."actor", event."taskId", event."turnId", event."itemId",
      event."causationId", event."correlationId", event."idempotencyKey", event."payload", event."sequence", issue."sequence" AS "issuedAt",
      EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey" = 'agent-event:' || event."id") AS "published"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
    JOIN "agent_turns" AS turn ON turn."id" = $2 AND turn."sessionId" = session."id" AND turn."userId" = $3 AND turn."rootTaskId" = $4
    LEFT JOIN "agent_events" AS issue ON issue."id" = event."causationId"
      AND issue."sessionId" = session."id" AND issue."turnId" = turn."id" AND issue."taskId" = $4 AND issue."type" = $6
    WHERE session."id" = $1 AND (event."idempotencyKey" = $5
      OR (event."turnId" = $2 AND event."payload"->>'schemaVersion' = $7)) LIMIT 2`,
  [owner.sessionId, owner.turnId, owner.userId, owner.rootTaskId, key, LOCATION_EVENT, RENEWAL_SCHEMA])
  if (!rows.length) return undefined
  const [row] = rows, link = parseLink(row?.payload, owner)
  const issuedAt = steeringReconciliationSequence(row?.issuedAt), linkedAt = steeringReconciliationSequence(row?.sequence)
  return rows.length === 1 && row && link && row.idempotencyKey === key && row.turnId === owner.turnId
    && row.taskId === owner.rootTaskId && row.type === LOCATION_EVENT && row.actor === "orchestrator"
    && row.itemId === null && row.causationId === link.issuanceEventId && row.correlationId === owner.turnId
    && row.published === false && issuedAt !== null && linkedAt !== null
    && BigInt(link.source.sourceAnswerSequence) < issuedAt && issuedAt < linkedAt ? { ...link, linkedAt } : null
}

export function matchesObjectiveLocationRenewal(link: LocationRenewalLink, issue: Issuance): boolean {
  const { receipt } = issue
  return link.issuanceEventId === issue.eventId && link.stepId === receipt.stepId && link.toolCallId === receipt.toolCallId
    && link.source.rootAttemptCount === receipt.rootAttemptCount && link.source.graphRevision === receipt.graphRevisionAtAsk
    && link.source.criterionId === receipt.criterionId && link.source.objectiveScopeDigest === receipt.objectiveScopeDigest
}

export async function verifyObjectiveLocationRenewalAnswer(client: Queryable, owner: RenewalIdentity,
  plan: TurnQuestionPlanningReceipt, issue: Issuance, link: ReadLocationRenewalLink, sequence: unknown): Promise<boolean> {
  const plannedAt = steeringReconciliationSequence(sequence)
  return plannedAt !== null && plannedAt < link.linkedAt && issue.selectedLocation !== null
    && matchesObjectiveLocationRenewal(link, issue)
    && await readSourceResume(client, owner, plan, undefined, plannedAt, link.linkedAt) !== null
}

export async function writeObjectiveLocationRenewalLink(client: Queryable, owner: RenewalIdentity,
  source: LocationRenewalSource, issue: Issuance): Promise<void> {
  const { userId, sessionId, turnId, rootTaskId } = owner, { stepId, toolCallId } = issue.receipt
  const link = parseLink({ userId, sessionId, turnId, rootTaskId, schemaVersion: RENEWAL_SCHEMA,
    stepId, toolCallId, issuanceEventId: issue.eventId, source }, owner)
  if (!link || issue.selectedLocation !== null || !matchesObjectiveLocationRenewal(link, issue)) throw questionConflict("planning clarification renewal issue")
  await appendTaskGraphReceipt(client, {
    scope: { userId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, stepId }, itemId: null, type: LOCATION_EVENT,
    idempotencyKey: renewalKey(owner), payload: link, actor: "orchestrator", taskId: rootTaskId, causationId: issue.eventId, outbox: false,
  })
}

export async function readObjectiveLocationRenewalPredecessor(client: Queryable, owner: RenewalIdentity, stepId: string):
  Promise<TurnQuestionPlanningWaitRef | undefined> {
  const { rows } = await client.query<Row>(`SELECT old."id" AS "stepId", ask."content"->>'toolCallId' AS "toolCallId"
    FROM "agent_steps" AS current JOIN "agent_steps" AS old ON old."sessionId" = current."sessionId"
      AND old."turnId" = current."turnId" AND old."taskId" = current."taskId" AND old."ordinal" = current."ordinal" - 1
      AND old."attempt" = 1 AND old."status" = 'waiting_for_user'
    JOIN "agent_items" AS ask ON ask."sessionId" = old."sessionId" AND ask."turnId" = old."turnId"
      AND ask."stepId" = old."id" AND ask."taskId" = old."taskId" AND ask."type" = 'tool_call' AND ask."status" = 'completed'
      AND ask."content"->>'toolName' = 'agent.ask_user' AND ask."content"->'input'->>'purpose' = $5
    WHERE current."id" = $1 AND current."sessionId" = $2 AND current."turnId" = $3 AND current."taskId" = $4 LIMIT 2`,
  [stepId, owner.sessionId, owner.turnId, owner.rootTaskId, OBJECTIVE_ANALYST_LOCATION_PURPOSE])
  if (!rows.length) return undefined
  const [row] = rows
  if (rows.length !== 1 || !steeringReconciliationId(row?.stepId) || !steeringReconciliationId(row.toolCallId)) {
    throw questionConflict("planning clarification renewal predecessor")
  }
  const waitId = questionId(owner, row.stepId, row.toolCallId)
  return { stepId: row.stepId, toolCallId: row.toolCallId, waitId, questionItemId: questionItemId(waitId) }
}

import { createHash } from "node:crypto"
import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { SESSION_WORK_ADMISSION } from "../session-gate.js"
import { isValidScoutTaskEnvelope } from "../subagents/task-graph-pg-completed-dependency-verification.js"
import { loadTaskGraph } from "../subagents/task-graph-pg-state.js"
import { verifyCompletedTaskGraphNodeEvidence } from "../subagents/task-graph-pg-verification.js"
import { canonicalTaskGraphJson } from "../subagents/task-graph-snapshot.js"
import { verifyObjectiveLocationQuestionResumeEvents } from "../subagents/task-graph-objective-location-answer.js"
import { parseStoredTaskGraphVerificationReport, type TaskGraphVerificationDependencyBinding } from "../subagents/task-graph-verification-report.js"
import { steeringReconciliationRevision, steeringReconciliationSequence } from "../subagents/steering-reconciliation-contract.js"
import type { TurnLease } from "./lease.js"
import { readMissingObjectiveLocationIssuance } from "./turn-question-objective-location-choice.js"
import type { TurnQuestionPlanningReadOwner, TurnQuestionPlanningReceipt } from "./turn-question-planning-contract.js"
import type { CompletedQuestionResult } from "./turn-question-store-guards.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type LocationRenewalOwner = TurnQuestionPlanningReadOwner & Pick<TurnLease, "ownerId" | "leaseVersion">
export type LocationRenewalSource = Readonly<{
  sourceStepId: string; sourceCallId: string; sourceWaitId: string; sourceQuestionItemId: string
  rootAttemptCount: number; graphRevision: number; objectiveScopeDigest: string; criterionId: string
  answerEventId: string; wakeupEventId: string; resumeEventId: string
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

async function readSourceResume(client: Queryable, owner: LocationRenewalOwner, plan: TurnQuestionPlanningReceipt,
  currentRevision: number, planningSequence: bigint) {
  const { rows } = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "sequence", "type", "actor", "taskId", "itemId",
      "correlationId", "causationId", "idempotencyKey", "payload" FROM "agent_events"
    WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" IN ('item.started', 'question.answered', 'turn.wakeup', 'turn.resumed')
      AND ("itemId" = $3 OR "payload"->>'waitId' = $4 OR ("type" = 'question.answered' AND "correlationId" = $4))
    ORDER BY "sequence" LIMIT 5`, [owner.sessionId, owner.turnId, plan.questionItemId, plan.waitId])
  const startedAt = steeringReconciliationSequence(rows[0]?.sequence), answeredAt = steeringReconciliationSequence(rows[1]?.sequence)
  const answerRevision = record(rows[1]?.payload)?.nextTurnRevision
  if (startedAt === null || answeredAt === null || startedAt >= planningSequence || planningSequence >= answeredAt
    || !steeringReconciliationRevision(answerRevision) || answerRevision >= currentRevision) return null
  return verifyObjectiveLocationQuestionResumeEvents(owner, plan, rows)
}

async function readRetainedScout(client: Queryable, owner: TurnQuestionPlanningReadOwner,
  revision: number): Promise<TaskGraphVerificationDependencyBinding | null> {
  const scope = { ...owner, parentTaskId: owner.rootTaskId }
  const graph = await loadTaskGraph(client, scope, false)
  const snapshot = graph.snapshot
  if (!snapshot || graph.discoveryTurnEligibility !== "ordinary" || graph.state?.revision !== revision) return null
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
  const scout = await readRetainedScout(client, owner, plan.graphRevisionAtAsk)
  if (!scout) return null
  return { ...missing, sourceStepId: plan.stepId, sourceCallId: plan.toolCallId, sourceWaitId: plan.waitId,
    sourceQuestionItemId: plan.questionItemId, answerEventId: chain.answerEventId, wakeupEventId: chain.wakeupEventId,
    resumeEventId: chain.resumeEventId, scout }
}

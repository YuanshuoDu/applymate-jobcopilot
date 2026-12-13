import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { hashContent, normalizeAgentLocationAllowlist } from "@jobcopilot/shared"
import type { Queryable } from "./pg-store-persistence.js"
import { steeringReconciliationId, steeringReconciliationRevision, steeringReconciliationSequence } from "./steering-reconciliation-contract.js"
import type { TaskGraphScheduleInput } from "./task-graph-command-port.js"
import { readObjectiveLocationOptInStep, revalidateConsumedObjectiveLocationAnswer, type ConsumedObjectiveLocationAnswer } from "./task-graph-objective-location-answer.js"
import { readObjectiveLocationRenewalLink, readObjectiveLocationRenewalPredecessor } from "../turns/turn-question-objective-location-renewal.js"
import { readTurnQuestionPlanningHistory } from "../turns/turn-question-planning-history.js"
import { parsePersistedTaskGraphReceipt } from "./task-graph-pg-event-validation.js"
import { verifyCompletedScoutDependencies } from "./task-graph-pg-completed-dependency-verification.js"
import { appendTaskGraphReceipt } from "./task-graph-pg-events.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, type StoredTaskGraphNode, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { TaskGraphVerificationDependencyBinding } from "./task-graph-verification-report.js"

export const OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT = "native_verification.objective_analyst_location_binding_receipt"
const SCHEMA_VERSION = "agent-harness.v2.objective-analyst-location-binding.v1"
type Row = Record<string, unknown>
type Owner = Pick<GraphIdentityScope, "userId" | "sessionId" | "turnId" | "rootTaskId">
type BoundPlan = Readonly<{
  stepId: string; callId: string; receiptId: string; receiptSequence: string; fingerprint: string
  expectedRevision: number; resultingRevision: number; analystNodeKey: string; analystTaskId: string
}>
export type ObjectiveAnalystLocationBinding = Readonly<Owner & {
  schemaVersion: typeof SCHEMA_VERSION
  answer: ConsumedObjectiveLocationAnswer
  plan: BoundPlan
  scout: TaskGraphVerificationDependencyBinding
}>
type BindingRead =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "bound"; binding: ObjectiveAnalystLocationBinding }>

const ANSWER_IDS = ["issuanceEventId", "criterionId", "askStepId", "askCallId", "askCallItemId", "askResultItemId",
  "waitId", "questionItemId", "questionStartedEventId", "answerEventId", "wakeupEventId", "resumeEventId", "planStepStartedEventId"] as const
const PLAN_IDS = ["stepId", "callId", "receiptId", "analystNodeKey", "analystTaskId"] as const
const SCOUT_DIGESTS = ["nodeDigest", "resultDigest", "evidenceDigest", "reportDigest"] as const
const DIGEST = /^[a-f0-9]{64}$/

function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null
}
function exact(row: Row, keys: readonly string[]): boolean {
  return Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key))
}
function sequence(value: unknown): bigint | null {
  return typeof value === "string" ? steeringReconciliationSequence(value) : null
}
function digest(value: unknown): boolean {
  return typeof value === "string" && DIGEST.test(value)
}
function positive(value: unknown): value is number {
  return steeringReconciliationRevision(value) && value > 0
}

function parseBinding(value: unknown): ObjectiveAnalystLocationBinding | null {
  const receipt = record(value)
  if (!receipt || !exact(receipt, ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "answer", "plan", "scout"])
    || receipt.schemaVersion !== SCHEMA_VERSION
    || ![receipt.userId, receipt.sessionId, receipt.turnId, receipt.rootTaskId].every(steeringReconciliationId)) return null
  const answer = record(receipt.answer), plan = record(receipt.plan), scout = record(receipt.scout)
  if (!answer || !exact(answer, [...ANSWER_IDS, "rootAttemptCount", "objectiveScopeDigest", "selectedLocation", "confirmedLocationSteerSequence",
    "inputThroughSequence", "questionRevision", "planCallSequence"]) || !ANSWER_IDS.every(key => steeringReconciliationId(answer[key]))
    || !positive(answer.rootAttemptCount) || answer.questionRevision !== 1
    || typeof answer.objectiveScopeDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(answer.objectiveScopeDigest)
    || typeof answer.selectedLocation !== "string" || !answer.selectedLocation
    || normalizeAgentLocationAllowlist([answer.selectedLocation])?.[0] !== answer.selectedLocation) return null
  const cursor = sequence(answer.inputThroughSequence), steer = sequence(answer.confirmedLocationSteerSequence)
  const callSequence = sequence(answer.planCallSequence)
  if (cursor === null || callSequence === null || callSequence <= cursor
    || (answer.confirmedLocationSteerSequence !== null && (steer === null || steer === 0n || steer > cursor))) return null
  if (!plan || !exact(plan, [...PLAN_IDS, "receiptSequence", "fingerprint", "expectedRevision", "resultingRevision"])
    || !PLAN_IDS.every(key => steeringReconciliationId(plan[key])) || !digest(plan.fingerprint)
    || !positive(plan.expectedRevision) || !positive(plan.resultingRevision) || plan.resultingRevision !== plan.expectedRevision + 1
    || (sequence(plan.receiptSequence) ?? 0n) <= callSequence) return null
  if (!scout || !exact(scout, ["nodeKey", "taskId", "attemptCount", ...SCOUT_DIGESTS])
    || ![scout.nodeKey, scout.taskId].every(steeringReconciliationId) || !positive(scout.attemptCount)
    || !SCOUT_DIGESTS.every(key => digest(scout[key])) || scout.taskId === plan.analystTaskId || scout.nodeKey === plan.analystNodeKey) return null
  return receipt as unknown as ObjectiveAnalystLocationBinding
}

function bindingKey(scope: Owner, issuanceEventId: string): string {
  return `${OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT}:${hashContent([scope.turnId, scope.rootTaskId, issuanceEventId])}`
}

/** The consumption key is per issuance, independent of the chosen Analyst and lease. */
export async function writeObjectiveAnalystLocationBinding(client: Queryable, scope: GraphIdentityScope,
  answer: ConsumedObjectiveLocationAnswer, plan: BoundPlan, scout: TaskGraphVerificationDependencyBinding): Promise<void> {
  const { userId, sessionId, turnId, rootTaskId } = scope
  const binding = parseBinding({ schemaVersion: SCHEMA_VERSION, userId, sessionId, turnId, rootTaskId, answer, plan, scout })
  if (!binding || scope.parentTaskId !== rootTaskId || !await matchesRenewedLocationBinding(client, scope, binding)) {
    throw new Error("task_graph_analyst_location_binding_invalid")
  }
  await appendTaskGraphReceipt(client, {
    scope, itemId: null, type: OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT, taskId: plan.analystTaskId,
    idempotencyKey: bindingKey(scope, answer.issuanceEventId), actor: "orchestrator", causationId: plan.receiptId,
    payload: binding, outbox: false,
  })
}

async function matchesRenewedLocationBinding(client: Queryable, scope: GraphIdentityScope,
  binding: { answer: ConsumedObjectiveLocationAnswer; plan: { expectedRevision: number }; scout: TaskGraphVerificationDependencyBinding }): Promise<boolean> {
  const { answer, plan, scout } = binding
  const link = await readObjectiveLocationRenewalLink(client, scope)
  if (link === null) return false
  if (link) {
    return link.issuanceEventId === answer.issuanceEventId && link.stepId === answer.askStepId && link.toolCallId === answer.askCallId
      && link.source.rootAttemptCount === answer.rootAttemptCount && link.source.criterionId === answer.criterionId
      && link.source.objectiveScopeDigest === answer.objectiveScopeDigest && link.source.graphRevision === plan.expectedRevision
      && canonicalTaskGraphJson(link.source.scout) === canonicalTaskGraphJson(scout)
  }
  const predecessor = await readObjectiveLocationRenewalPredecessor(client, scope, answer.askStepId)
  return !predecessor || (await readTurnQuestionPlanningHistory(client, scope, [predecessor])).length === 1
}

/** Read the closed private envelope. Callers independently establish if the binding is required and rebind its sources. */
export async function readObjectiveAnalystLocationBinding(
  client: Queryable, scope: GraphIdentityScope, analystTaskId: string,
): Promise<BindingRead> {
  const result = await client.query<Row>(`SELECT event."id", event."sequence", event."taskId", event."itemId", event."type", event."actor",
      event."correlationId", event."causationId", event."idempotencyKey", event."payload",
      EXISTS (SELECT 1 FROM "agent_outbox" AS published WHERE published."idempotencyKey" = 'agent-event:' || event."id") AS "published"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $4
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = session."id" AND turn."userId" = $4
    WHERE session."id" = $1 AND turn."id" = $2 AND turn."rootTaskId" = $3
      AND (event."type" = $5 OR event."payload"->>'schemaVersion' = $6)
      AND (event."taskId" = $7 OR event."payload"#>>'{plan,analystTaskId}' = $7)
    LIMIT 2`,
  [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT, SCHEMA_VERSION, analystTaskId])
  if (!result.rows.length) return { kind: "absent" }
  const row = result.rows[0]!, binding = parseBinding(row.payload)
  if (result.rows.length !== 1 || !binding || !steeringReconciliationId(row.id)
    || row.type !== OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT || row.actor !== "orchestrator"
    || row.itemId !== null || row.taskId !== analystTaskId || row.correlationId !== scope.turnId || row.published !== false
    || binding.userId !== scope.userId || binding.sessionId !== scope.sessionId || binding.turnId !== scope.turnId
    || binding.rootTaskId !== scope.rootTaskId || scope.parentTaskId !== scope.rootTaskId
    || binding.plan.analystTaskId !== analystTaskId || row.causationId !== binding.plan.receiptId
    || row.idempotencyKey !== bindingKey(scope, binding.answer.issuanceEventId)
    || (steeringReconciliationSequence(row.sequence) ?? 0n) <= (sequence(binding.plan.receiptSequence) ?? 0n)) return { kind: "invalid" }
  return { kind: "bound", binding }
}

/** Determine requiredness from the Analyst's own committed proposal, independently of the private event. */
export async function readObjectiveAnalystLocationPlanBinding(client: Queryable, scope: GraphIdentityScope,
  graph: Pick<LoadedGraph, "item" | "snapshot">, analyst: StoredTaskGraphNode): Promise<BindingRead> {
  const { item, snapshot } = graph
  if (!item || !snapshot || scope.parentTaskId !== scope.rootTaskId || analyst.templateId !== "analyst"
    || !snapshot.nodes.some(node => node.taskId === analyst.taskId && canonicalTaskGraphJson(node) === canonicalTaskGraphJson(analyst))) {
    return { kind: "invalid" }
  }
  const result = await client.query<Row>(`SELECT
      COALESCE((turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph' AND NOT (turn."input" ? 'input')
        AND turn."input"->'intent' = $4::jsonb), false) AS "eligible", plan.*
    FROM "agent_turns" AS turn JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = $3
    LEFT JOIN LATERAL (
      SELECT event."id", event."type", event."actor", event."itemId", event."taskId", event."sequence",
        event."causationId", event."correlationId", event."idempotencyKey", event."payload"
      FROM "agent_events" AS event
      WHERE event."sessionId" = session."id" AND event."turnId" = turn."id" AND event."itemId" = $6
        AND event."type" IN ('item.started', 'item.delta') AND event."payload"->>'kind' = 'proposal'
        AND event."payload"->'receipt'->'nodes' @> $7::jsonb LIMIT 2
    ) AS plan ON true
    WHERE session."id" = $1 AND turn."id" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $5`,
  [scope.sessionId, scope.turnId, scope.userId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), scope.rootTaskId, item.id,
    JSON.stringify([{ key: analyst.key, taskId: analyst.taskId }])])
  const [event] = result.rows
  if (result.rows.length !== 1 || !event || typeof event.eligible !== "boolean") return { kind: "invalid" }
  const stored = await readObjectiveAnalystLocationBinding(client, scope, analyst.taskId)
  if (!event.eligible) return stored.kind === "absent" ? stored : { kind: "invalid" }
  const payload = record(event.payload), planItem = record(payload?.item), receipt = record(payload?.receipt)
  const step = planItem?.stepId
  if (!steeringReconciliationId(event.id) || !steeringReconciliationId(step) || event.causationId !== step
    || event.actor !== "orchestrator" || event.correlationId !== scope.turnId) return { kind: "invalid" }
  try {
    parsePersistedTaskGraphReceipt(event.type, payload, item, snapshot, scope,
      { itemId: event.itemId, taskId: event.taskId, idempotencyKey: event.idempotencyKey })
  } catch { return { kind: "invalid" } }
  const askStep = await readObjectiveLocationOptInStep(client, { ...scope, stepId: step })
  if (askStep === undefined && stored.kind === "absent") return stored
  if (!askStep || stored.kind !== "bound" || stored.binding.answer.askStepId !== askStep || !receipt
    || receipt.status !== "accepted" || event.type !== "item.delta" || Object.hasOwn(payload!, "observedRevision")
    || !Array.isArray(receipt.nodes) || receipt.nodes.length !== 1) return { kind: "invalid" }
  const added = record(receipt.nodes[0])
  if (added?.key !== analyst.key || added.taskId !== analyst.taskId) return { kind: "invalid" }
  const { plan } = stored.binding
  if (plan.receiptId !== event.id || plan.receiptSequence !== steeringReconciliationSequence(event.sequence)?.toString()
    || plan.stepId !== step || plan.fingerprint !== payload?.fingerprint || plan.resultingRevision !== receipt.revision
    || plan.analystNodeKey !== analyst.key) return { kind: "invalid" }
  try {
    const admitted = parseTaskGraphSnapshot(planItem?.content).nodes.find(node => node.key === analyst.key && node.taskId === analyst.taskId)
    if (!admitted || canonicalTaskGraphJson(admitted) !== canonicalTaskGraphJson(analyst)) return { kind: "invalid" }
  } catch { return { kind: "invalid" } }
  const answer = await revalidateConsumedObjectiveLocationAnswer(client,
    { ...scope, stepId: step, parentAttemptCount: stored.binding.answer.rootAttemptCount },
    askStep, plan.callId, plan.expectedRevision, plan.fingerprint)
  return answer && canonicalTaskGraphJson(answer) === canonicalTaskGraphJson(stored.binding.answer)
    && await matchesRenewedLocationBinding(client, scope, stored.binding) ? stored : { kind: "invalid" }
}

export function objectiveAnalystScoutKey(input: TaskGraphScheduleInput, loaded: LoadedGraph): string | null {
  const [analyst] = input.proposal.nodes
  if (input.proposal.nodes.length !== 1 || analyst?.templateId !== "analyst" || input.templates.analyst?.role !== "analyst"
    || analyst.verification?.role !== "analyst" || analyst.repairOf || analyst.nativeDelegation || analyst.packageRefs
    || input.rootSuccessCriteria !== undefined || analyst.dependsOn.length !== 1) return null
  const [key] = analyst.dependsOn
  const scout = loaded.snapshot?.nodes.find(node => node.key === key)
  return scout?.templateId === "scout" && scout.verificationDisposition === "typed" && scout.verification?.role === "scout"
    && !scout.repairOf && !scout.nativeDelegation && loaded.tasks.get(scout.taskId)?.status === "completed"
    && analyst.verification.criteria.some(({ check }) => check.kind === "findings_from_scout_dependency" && check.dependencyNodeKey === key)
    ? scout.key : null
}

/** Uses the original Scout projection and compares it before rebuilding the existing verified report. */
export async function verifyObjectiveAnalystScoutSource(client: Queryable, scope: GraphIdentityScope,
  before: TaskGraphSnapshot | null, after: TaskGraphSnapshot, analyst: StoredTaskGraphNode | undefined,
  scoutKey: string): Promise<TaskGraphVerificationDependencyBinding | null> {
  const source = before?.nodes.find(node => node.key === scoutKey)
  const retained = after.nodes.find(node => node.key === scoutKey)
  if (!source || !retained || canonicalTaskGraphJson(source) !== canonicalTaskGraphJson(retained)
    || !analyst || analyst.templateId !== "analyst" || analyst.verificationDisposition !== "typed"
    || analyst.verification?.role !== "analyst" || analyst.dependsOn.length !== 1 || analyst.dependsOn[0] !== scoutKey
    || !analyst.verification.criteria.some(({ check }) => check.kind === "findings_from_scout_dependency" && check.dependencyNodeKey === scoutKey)) return null
  const proof = await verifyCompletedScoutDependencies(client, scope, after, analyst)
  const binding = proof?.bindings[0]
  return proof?.bindings.length === 1 && binding?.nodeKey === scoutKey && binding.taskId === source.taskId ? binding : null
}

import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT, TurnIntentSchema, validate, type TenantScope, type RepositoryJsonValue, type TurnIntent, type TurnSource } from "@jobcopilot/agent-protocol"
import { loadCanonicalTurnSnapshot } from "./context/canonical-turn-snapshot-loader.js"
import type { SelectedJobMemoryRecord } from "./context/selected-job-memory.js"
import type { StepContextSnapshot } from "./context/step-context-builder.js"
import type { TurnLease } from "./turns/lease.js"
import { executionOwnerFence } from "./execution-owner.js"
import type { TurnResumeState, PersistedToolCallRecovery } from "./turns/turn-engine-types.js"
import { restoreToolCallState } from "./turns/persisted-tool-call-state.js"
import { consumeDurableWaitOutcomes } from "./subagents/durable-wait-consumer.js"
import { recoverCanonicalArchivedWaitControlForRoot } from "./canonical-turn-durable-wait-control.js"
import { restoreCanonicalSteeringMarkers, priorConversation, type SteeringMarkerState } from "./canonical-steering-markers.js"
import { STEERING_MARKER_EVENT_TYPE } from "./context/steering-marker.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, type CognitiveAgendaReceipt } from "./turns/cognitive-agenda-receipt.js"
import { providerResultUnknownTurnInputKind } from "./turns/provider-result-unknown-turn-input.js"
import { prepareRetiredStartedSuccessorCandidate, readCanonicalAgendaReceipt, validateCanonicalAgendaResumeFence } from "./canonical-turn-agenda-resume.js"
import { lockCandidateAgendaSession, prepareCommittedAgendaStep } from "./turns/turn-committed-agenda-resume.js"
import { hasRetiredAgendaNomination, prepareRetiredAgendaResume } from "./turns/turn-retired-agenda-resume.js"
import { hydrateNativeVerificationHistoricalAdvisories } from "./subagents/native-verification-historical-advisory.js"
import { recoverCanonicalTurnQuestionContext } from "./turns/turn-question-runtime-support.js"
import { buildCanonicalTurnResumeState } from "./canonical-turn-wait-resume-accounting.js"
import { applyCompletionRecovery, FINAL_EVIDENCE_RECOVERY_FEEDBACK } from "./turns/completion-recovery-context.js"
import { restoreTaskGraphDenialState, TASK_GRAPH_DENIAL_CHECKPOINT_EVENT_TYPE } from "./turns/task-graph-denial-resume.js"
import { recoverInteractiveDiscoveryCompletedToolBatch, safeInteractiveDiscoveryRecoveryReporter, type InteractiveDiscoveryRecoveryStage } from "./turns/interactive-discovery-completed-tool-batch-recovery.js"
export type CanonicalTurnState = {
  readonly scope: TenantScope
  readonly source?: TurnSource; readonly ordinaryObjectiveContextBinding?: true; readonly providerResultUnknownContextBinding?: true
  readonly automationRunMode?: "scheduled" | "manual"; readonly executionMode?: string | null
  readonly goal: string
  /** Original persisted Turn payload for canonical objective resolution only; never model context. */
  readonly turnInput?: unknown
  readonly modelProfileSnapshot: RepositoryJsonValue
  readonly toolPolicySnapshot: unknown
  readonly budgetSnapshot: unknown
  readonly rootTaskId?: string
  readonly rootInputId?: string
  /** Exact server-owned supported intent restored from the Turn envelope. */
  readonly intent?: CanonicalTurnIntent
  /** Loaded Turns always provide this; optional for existing injected stateLoader fixtures. */
  readonly contextSnapshotPinned?: boolean
  readonly snapshot: StepContextSnapshot
  /** Bounded server-owned TaskGraph projection; only an exact selected-job Turn may expose it to the model. */
  readonly selectedJobMemories?: readonly SelectedJobMemoryRecord[]
  readonly steeringMarkers?: SteeringMarkerState
  readonly pendingToolCalls?: readonly PersistedToolCallRecovery[]
  /** Latest validated agenda receipt; audit state only, never model context. */
  readonly cognitiveAgendaReceipt?: CognitiveAgendaReceipt
  readonly resume?: TurnResumeState
  readonly recoveredWaitControl?: import("./turns/turn-execution-wait.js").RecoveredArchivedWaitControl
}
export type CanonicalTurnIntent = TurnIntent
export const INTERACTIVE_DISCOVERY_INTENT: Extract<TurnIntent, { kind: "interactive_discovery_shortlist" }> = Object.freeze({ kind: "interactive_discovery_shortlist", version: 1 })
type Row = Record<string, unknown>
// The flat server-owned ObjectiveStart envelope does not carry a preparation or automation binding.
function turnSource(value: unknown): TurnSource | undefined { return value === "user" || value === "automation" || value === "system" ? value : undefined }
function automationRunMode(value: unknown): "scheduled" | "manual" | undefined { return value === "scheduled" || value === "manual" ? value : undefined }
function object(value: unknown): Row { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {} }
function json(value: unknown): RepositoryJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value
  if (Array.isArray(value)) return value.map(json)
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined).map(([key, child]) => [key, json(child)]))
  return null
}
function turnGoal(value: unknown): string {
  const root = object(value)
  const input = object(root.input)
  const source = Object.keys(input).length > 0 ? input : root
  const goal = source.goal ?? source.content
  if (typeof goal !== "string" || !goal.trim()) throw new Error("turn_goal_missing")
  return goal.trim()
}
function turnIntent(value: unknown): CanonicalTurnIntent | undefined {
  const root = object(value)
  const input = object(root.input)
  const source = Object.keys(input).length > 0 ? input : root
  if (!Object.hasOwn(source, "intent")) return undefined
  const intent = source.intent
  if (!validate(TurnIntentSchema, intent)) throw new Error("turn_intent_invalid")
  const parsed = intent as TurnIntent
  if (parsed.kind === INTERACTIVE_DISCOVERY_INTENT.kind) return INTERACTIVE_DISCOVERY_INTENT
  if (parsed.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind) return OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT
  if (parsed.kind === SELECTED_JOB_BATCH_PREPARATION_INTENT.kind) return SELECTED_JOB_BATCH_PREPARATION_INTENT
  throw new Error("turn_intent_invalid")
}
export type CanonicalTurnStateLoadOptions = { readonly consumeWaitOutcomes?: boolean; readonly durableWaitControlReader?: import("./tools/coordination-types.js").DurableWaitControlReader; readonly reportRecoveryStage?: (stage: InteractiveDiscoveryRecoveryStage) => void }
export async function loadCanonicalTurnState(pool: Pick<pg.Pool, "connect">, lease: TurnLease, now = new Date(), options: CanonicalTurnStateLoadOptions = {}): Promise<CanonicalTurnState> {
  const reportRecoveryStage = safeInteractiveDiscoveryRecoveryReporter(options.reportRecoveryStage)
  const client = await pool.connect()
  let committed = false, discard = false
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", lease.userId])
    const scope = { userId: lease.userId } satisfies TenantScope
    const proofHint = await lockCandidateAgendaSession(client, lease, options.consumeWaitOutcomes === true)
    const turnResult = await client.query<Row>(
      `SELECT "id", "sessionId", "userId", "source", "status", "leaseOwnerId", "leaseVersion", "leaseExpiresAt", "createdAt",
              "input", "rootTaskId", "contextSnapshotId", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "executionMode"
       FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
         AND "leaseOwnerId" = $4 AND "leaseVersion" = $5 AND "leaseExpiresAt" > $6 AND "status" = 'in_progress'
       FOR UPDATE`,
      [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, now],
    )
    const turn = turnResult.rows[0]
    if (!turn) throw new Error("turn_not_owned")
    const persistedInput = object(turn.input)
    const persistedIntent = object(persistedInput.intent), resultInputKind = providerResultUnknownTurnInputKind(turn.input, turn.source, turn.executionMode, turn.rootTaskId)
    if (Object.hasOwn(persistedInput, "verifiedShortlistSelection")) {
      const intent = object(persistedInput.intent)
      if (!validate(TurnIntentSchema, intent) || intent.kind !== SELECTED_JOB_BATCH_PREPARATION_INTENT.kind || intent.version !== SELECTED_JOB_BATCH_PREPARATION_INTENT.version) throw new Error("turn_intent_invalid")
    }
    const consumedWaits = options.consumeWaitOutcomes ? await consumeDurableWaitOutcomes({ client, lease, turn, now }) : []
    const stepsResult = await client.query<Row>(
      `SELECT "id", "taskId", "ordinal", "attempt", "status", "finishReason", "errorCode"${resultInputKind === "interactive_discovery" ? ', "completedAt", "providerResponseId", "providerConversationId", "modelProfileSnapshot"' : ''}, "inputThroughSequence", "consumedInputIds", "inputTokens", "outputTokens", "estimatedCostUsd"
       FROM "agent_steps" WHERE "turnId" = $1 AND "sessionId" = $2 AND ("taskId" IS NULL OR "taskId" = $3)
       ORDER BY "ordinal" ASC, "attempt" ASC`, [lease.turnId, lease.sessionId, turn.rootTaskId],
    )
    const itemsResult = await client.query<Row>(
      `SELECT "id", "stepId", "taskId", "type", "status"${resultInputKind === "interactive_discovery" ? ', "phase"' : ''}, "revision", "content" FROM "agent_items" WHERE "turnId" = $1 AND "sessionId" = $2
       AND ("taskId" IS NULL OR "taskId" = $3) AND "type" IN ('tool_call', 'tool_result') ORDER BY "createdAt" ASC, "id" ASC`, [lease.turnId, lease.sessionId, turn.rootTaskId],
    )
    const eventsResult = await client.query<Row>(
       `SELECT event."id", event."type", event."actor", event_session."userId" AS "userId", event."sessionId", event."turnId", event."taskId", event."sequence", event."correlationId", event."causationId", event."itemId", event."idempotencyKey", event_item."type" AS "eventItemType", event_item."stepId" AS "eventItemStepId", event_item."taskId" AS "eventItemTaskId", CASE WHEN event."type" IN ('item.started', 'item.delta', 'item.completed', 'tool_call.started') THEN NULL ELSE event."payload" END AS "payload"
       FROM "agent_events" AS event
       JOIN "agent_sessions" AS event_session ON event_session."id" = event."sessionId" AND event_session."userId" = $4
       JOIN "agent_turns" AS event_turn ON event_turn."id" = event."turnId" AND event_turn."sessionId" = event."sessionId" AND event_turn."userId" = $4 LEFT JOIN "agent_items" AS event_item ON event_item."id" = event."itemId" AND event_item."sessionId" = event."sessionId" AND event_item."turnId" = event."turnId" AND event_item."taskId" = $3
       WHERE event."turnId" = $1 AND event."sessionId" = $2 AND (event."taskId" IS NULL OR event."taskId" = $3)
         AND event."type" IN (${resultInputKind === "interactive_discovery" ? "'step.started', " : ""}'model.started', 'model.completed', 'model.usage', ${resultInputKind === "interactive_discovery" ? "'model.failed', " : ""}'tool_call.started', 'tool_call.completed', 'tool_call.failed', 'step.completed', 'final.rejected', 'item.started', 'item.delta', 'item.completed', '${STEERING_MARKER_EVENT_TYPE}', '${COGNITIVE_AGENDA_EVENT_TYPE}', '${TASK_GRAPH_DENIAL_CHECKPOINT_EVENT_TYPE}')
       ORDER BY event."sequence" ASC`, [lease.turnId, lease.sessionId, turn.rootTaskId, lease.userId],
    )
    const priorInputs = await client.query<Row>(
      `SELECT "id", "targetTurnId", "content", "acceptedSequence", "delivery", "status", "consumedByStepId", "consumedAt", "cancelledAt", 'user' AS "historyRole", "acceptedSequence" AS "historySequence" FROM "agent_inputs"
       WHERE "sessionId" = $1 AND "userId" = $2 AND "targetTurnId" IS NOT NULL AND "targetTurnId" <> $3
         AND NOT ("delivery" = 'follow_up' AND "status" IN ('accepted', 'queued')
           AND "consumedByStepId" IS NULL AND "consumedAt" IS NULL AND "cancelledAt" IS NULL)
       ORDER BY "acceptedSequence" ASC`, [lease.sessionId, lease.userId, lease.turnId],
    )
    const priorItems = await client.query<Row>(
      `SELECT item."id", item."turnId", item."content", 'assistant' AS "historyRole", COALESCE(MAX(event."sequence"), 0) AS "historySequence"
       FROM "agent_items" AS item LEFT JOIN "agent_events" AS event ON event."itemId" = item."id"
       LEFT JOIN "sub_agent_tasks" AS item_task ON item_task."id" = item."taskId"
       WHERE item."sessionId" = $1 AND item."turnId" <> $2 AND item."type" = 'agent_message' AND item."status" = 'completed'
         AND (item."taskId" IS NULL OR item_task."rootTaskId" = item_task."id")
       GROUP BY item."id", item."turnId", item."content" ORDER BY "historySequence" ASC, item."id" ASC`, [lease.sessionId, lease.turnId],
    )
    const rootInput = await client.query<{ id: string }>(
      `SELECT "id" FROM "agent_inputs" WHERE "targetTurnId" = $1 AND "sessionId" = $2 AND "userId" = $3 ORDER BY "acceptedSequence" ASC LIMIT 1`,
      [lease.turnId, lease.sessionId, lease.userId],
    )
    let snapshot: StepContextSnapshot = { system: [{ id: "canonical-runtime", content: "Use only scoped, policy-approved tools and continue until the stated goal is verifiably complete." }], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
    let selectedJobMemories: readonly SelectedJobMemoryRecord[] | undefined
    let snapshotThroughSequence: bigint | null = null
    const restoredSnapshot = await loadCanonicalTurnSnapshot(client, {
      scope, sessionId: lease.sessionId, pinnedSnapshotId: turn.contextSnapshotId,
    })
    if (restoredSnapshot) {
      snapshot = restoredSnapshot.snapshot
      selectedJobMemories = restoredSnapshot.selectedJobMemories
      snapshotThroughSequence = restoredSnapshot.throughSequence
    }
    const goal = turnGoal(turn.input), source = turnSource(turn.source), runMode = automationRunMode(object(turn.input).automationRunMode)
    const rootTaskId = typeof turn.rootTaskId === "string" ? turn.rootTaskId : null, steeringMarkers = restoreCanonicalSteeringMarkers(eventsResult.rows, { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId })
    const restoredAgenda = readCanonicalAgendaReceipt(eventsResult.rows, lease, turn.rootTaskId), restored = restoreToolCallState(itemsResult.rows, eventsResult.rows)
    const seen = new Set(snapshot.toolObservations.map(item => item.id)), restoredToolObservations = restored.observations.map(item => ({ id: item.id, content: json(item.content) }))
    const restoredIds = new Set<string>()
    const restoredNew = restoredToolObservations.filter(item => {
      if (seen.has(item.id) || restoredIds.has(item.id)) return false
      restoredIds.add(item.id)
      return true
    })
    const seenWithRestored = new Set([...seen, ...restoredNew.map(item => item.id)])
    const history = [...priorConversation(priorInputs.rows, lease.turnId, snapshotThroughSequence), ...priorConversation(priorItems.rows, lease.turnId, snapshotThroughSequence)]
      .sort((left, right) => {
        if (left.sequence === null && right.sequence === null) return left.id.localeCompare(right.id)
        if (left.sequence === null) return 1
        if (right.sequence === null) return -1
        return left.sequence < right.sequence ? -1 : left.sequence > right.sequence ? 1 : left.id.localeCompare(right.id)
      })
    snapshot = await recoverCanonicalTurnQuestionContext({ client, lease, rootTaskId, steps: stepsResult.rows,
      toolItems: itemsResult.rows, snapshot, snapshotThroughSequence, priorHistory: history, locationRenewalLease: lease, renewalScope: scope })
    snapshot = {
      ...snapshot,
      goal: { id: `turn-goal:${lease.turnId}`, content: goal },
      steerHistory: await hydrateNativeVerificationHistoricalAdvisories(client, { lease, currentTurnCreatedAt: turn.createdAt as Date, currentInput: turn.input, currentRootTaskId: rootTaskId, existingHistory: snapshot.steerHistory, additionalHistory: history }),
      toolObservations: [...snapshot.toolObservations, ...restoredNew, ...consumedWaits.filter(item => !seenWithRestored.has(item.id))],
    }
    const recoveredWaitControl = rootTaskId ? await recoverCanonicalArchivedWaitControlForRoot({
      lease, rootTaskId, steps: stepsResult.rows, items: itemsResult.rows, events: eventsResult.rows, observations: snapshot.toolObservations, snapshot,
      reader: options.durableWaitControlReader, now,
    }) : undefined
    const candidate = stepsResult.rows.at(-1), completedBatchCandidate = resultInputKind === "interactive_discovery" && !!rootTaskId && candidate?.status === "streaming" && !!restoredAgenda
    reportRecoveryStage(resultInputKind === "interactive_discovery" ? completedBatchCandidate ? "candidate_eligible" : "candidate_ineligible" : "turn_input_ineligible"); const completedBatch = completedBatchCandidate && candidate && rootTaskId && restoredAgenda
      ? await recoverInteractiveDiscoveryCompletedToolBatch({ client, pool, lease, turn, rootTaskId, step: candidate, steps: stepsResult.rows, items: itemsResult.rows,
        events: eventsResult.rows, agenda: restoredAgenda, now, reportStage: reportRecoveryStage }) : null
    const last = stepsResult.rows[stepsResult.rows.length - 1], ordinaryObjective = resultInputKind === "ordinary_objective" && rootTaskId
      ? { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId } : undefined
    const denial = rootTaskId ? restoreTaskGraphDenialState({ steps: stepsResult.rows, items: itemsResult.rows, events: eventsResult.rows,
      scope: { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId },
    }, ordinaryObjective !== undefined) : undefined
    const ordinalResult = await client.query<Row>(
      `SELECT MAX("ordinal") AS "maxOrdinal" FROM "agent_steps" WHERE "turnId" = $1 AND "sessionId" = $2`, [lease.turnId, lease.sessionId],
    )
    const maxOrdinal = ordinalResult.rows[0]?.maxOrdinal === null || ordinalResult.rows[0]?.maxOrdinal === undefined ? null : Number(ordinalResult.rows[0].maxOrdinal)
    const baseResume = buildCanonicalTurnResumeState({ last, maxOrdinal, steps: stepsResult.rows,
      persistedToolCallCount: itemsResult.rows.filter(item => item.type === "tool_call").length, items: itemsResult.rows, events: eventsResult.rows,
      scope: { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: rootTaskId ?? "" }, recoveredWaitControl,
      taskGraphDenialProgress: denial?.progress })
    const objectiveScope = rootTaskId ? { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId } : undefined, committedAgendaResumeScope = resultInputKind ? objectiveScope : undefined
    const retiredSuccessor = ordinaryObjective ? await prepareRetiredStartedSuccessorCandidate({ client,
      owner: executionOwnerFence({ kind: "turn", taskId: ordinaryObjective.rootTaskId, lease }), ordinaryObjective, proofHint,
      steps: stepsResult.rows, events: eventsResult.rows, receipt: restoredAgenda, nextOrdinal: baseResume?.nextOrdinal }) : null
    const agendaScope = await validateCanonicalAgendaResumeFence({ client, receipt: restoredAgenda, steps: stepsResult.rows, events: eventsResult.rows, ordinaryObjective, retiredStartedSuccessor: !!retiredSuccessor })
    if (source === "user" && turn.executionMode === "canonical_task_graph" && last?.status === "streaming" && agendaScope === "current"
      && ((persistedIntent.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind && validate(TurnIntentSchema, persistedIntent) && !ordinaryObjective)
        || (persistedIntent.kind === INTERACTIVE_DISCOVERY_INTENT.kind && validate(TurnIntentSchema, persistedIntent) && resultInputKind !== "interactive_discovery"
          && restoredAgenda)))
      throw new Error("committed_agenda_resume_fence_invalid")
    const needsProof = !!(!retiredSuccessor && committedAgendaResumeScope && last?.status === "streaming" && agendaScope === "current")
    const staged = needsProof && restoredAgenda?.resumeFence && last?.id === restoredAgenda.stepId && proofHint && baseResume ? await prepareCommittedAgendaStep(client,
      { ...committedAgendaResumeScope!, ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, clientMessageId: persistedInput.clientMessageId as string }, stepsResult.rows, restoredAgenda!) : null
    if (needsProof && !staged) { reportRecoveryStage("pre_model_resume_rejected"); throw new Error("committed_agenda_resume_fence_invalid") }
    const retirementNomination = last?.errorCode === "agenda_superseded_by_steer" || !!(ordinaryObjective && typeof last?.id === "string"
      && await hasRetiredAgendaNomination(client, ordinaryObjective, last.id))
    if (retirementNomination && (!ordinaryObjective || !baseResume || !proofHint || typeof last?.id !== "string")) throw new Error("retired_agenda_resume_fence_invalid")
    const retired = retirementNomination ? await prepareRetiredAgendaResume(client, { ...ordinaryObjective!, ownerId: lease.ownerId, leaseVersion: lease.leaseVersion }, last!.id as string, baseResume!.nextOrdinal) : null
    if (retirementNomination && (!retired || !restoredAgenda) || retiredSuccessor && (retired || !restoredAgenda)) throw new Error("retired_agenda_resume_fence_invalid")
    const resume = baseResume && { ...baseResume, ...(restoredAgenda ? { cognitiveAgendaReceipt: restoredAgenda, ...(staged ? { preAgendaStep: staged.proof } : {}), ...(retired ? { retiredAgendaStep: retired.proof } : {}), ...(retiredSuccessor ? { retiredAgendaStep: retiredSuccessor.proof } : {}) } : {}),
      ...(denial?.recovery ? { taskGraphRepairRecovery: denial.recovery } : {}) }
    if (resume?.finalEvidenceRecoveryUsed) snapshot = applyCompletionRecovery(snapshot, "resume", FINAL_EVIDENCE_RECOVERY_FEEDBACK)
    const intent = turnIntent(turn.input), result = {
      scope, goal, turnInput: turn.input, ...(source ? { source } : {}), ...(resultInputKind === "ordinary_objective" ? { ordinaryObjectiveContextBinding: true as const } : {}),
      ...(resultInputKind ? { providerResultUnknownContextBinding: true as const } : {}), ...(runMode ? { automationRunMode: runMode } : {}),
      modelProfileSnapshot: json(turn.modelProfileSnapshot), toolPolicySnapshot: turn.toolPolicySnapshot ?? {}, budgetSnapshot: turn.budgetSnapshot ?? {}, executionMode: typeof turn.executionMode === "string" ? turn.executionMode : null,
      ...(intent ? { intent } : {}),
      contextSnapshotPinned: turn.contextSnapshotId !== null && turn.contextSnapshotId !== undefined,
      steeringMarkers, ...(restoredAgenda && agendaScope === "current" ? { cognitiveAgendaReceipt: restoredAgenda } : {}), ...(restored.pending.length ? { pendingToolCalls: restored.pending } : {}), ...(rootTaskId ? { rootTaskId } : {}),
      ...(rootInput.rows[0] ? { rootInputId: rootInput.rows[0].id } : {}), snapshot, ...(resume ? { resume } : {}), ...(recoveredWaitControl ? { recoveredWaitControl } : {}),
      ...(selectedJobMemories ? { selectedJobMemories } : {}),
    }
    discard = !!staged || !!retired || !!retiredSuccessor || !!completedBatch
    const commitResult = await client.query("COMMIT")
    if ((staged || retired || retiredSuccessor || completedBatch) && commitResult.command !== "COMMIT") throw new Error("committed_agenda_commit_unconfirmed")
    discard = false
    committed = true; reportRecoveryStage("state_loaded")
    staged?.afterCommit(); retired?.afterCommit(); retiredSuccessor?.afterCommit()
    return result
  } catch (error: unknown) {
    reportRecoveryStage("state_load_failed"); if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release(discard ? true : undefined) }
}

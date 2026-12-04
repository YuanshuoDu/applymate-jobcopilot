import { randomUUID } from "node:crypto"
import type pg from "pg"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { parseRootOutputTokenBudget, ROOT_OUTPUT_TOKEN_BUDGET_ENV } from "@jobcopilot/shared/root-output-token-budget"
import type { ExecutionOwnerFence, TurnExecutionOwnerFence } from "../execution-owner.js"
import { assertSessionTerminalAdmission, rebindApprovedFillRootForTerminalAdmission, rebindSettledApprovedFillRootForTerminalAdmission, type SessionTerminalAdmission } from "../session-gate.js"
import { toRepositoryJson, type AtomicTurnCompletionInput, type AtomicTurnCompletionResult, type TurnEngineEvent, type TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnEngineCompletionGateResult } from "./turn-execution-types.js"
import { steeringReconciliationRecoveryError, TASK_GRAPH_VERIFICATION_BLOCKER } from "./turn-execution-completion-gate.js"
import { tagTaskGraphRepairRecovery, TASK_GRAPH_RECOVERY_REVISION } from "./completion-recovery-context.js"
import { STEERING_RECONCILIATION_BLOCKER, STEERING_RECONCILIATION_FEEDBACK } from "../subagents/steering-reconciliation-contract.js"
import { assertTerminalPlanningRootHasNoUnresolvedSteering } from "../subagents/pg-store-create.js"
import { updateRootObjectiveHistoryProjection } from "../context/objective-history-projection.js"
import { STEERING_MARKER_EVENT_TYPE, parseSteeringMarkerPayload, type SteeringMarkerPayload } from "../context/steering-marker.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness, readRootTaskHistoryChronologyWitness, type RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import { appendTerminalEvent, conflict, sameTerminalJson as sameJson, withTurnTerminalTransaction } from "./turn-engine-terminal-transaction.js"
import type { ApprovedFillResumeTerminalStepDescriptor } from "./approved-fill-resume-terminal-step.js"
import type { SettledApprovedFillTerminalAdmission } from "./settled-approved-fill-terminal-admission.js"

export { conflict } from "./turn-engine-terminal-transaction.js"

type Pool = Pick<pg.Pool, "connect">
type Client = pg.PoolClient
type Row = Record<string, unknown>
type TerminalInput = AtomicTurnCompletionInput & { readonly owner: TurnExecutionOwnerFence; readonly response: string; readonly now: Date }
type TerminalOptions = Readonly<{ reviewedFillSourceFence?: true; approvedFillResumeStep?: ApprovedFillResumeTerminalStepDescriptor; settledApprovedFillAdmission?: SettledApprovedFillTerminalAdmission }>
type OwnedTerminalTransaction = Readonly<{ client: Client; chronologyLock: RootTaskHistoryChronologyLock }>
export type TurnEngineTerminalGuard = (client: pg.PoolClient, input: TerminalInput, admission?: SessionTerminalAdmission) => Promise<TurnEngineCompletionGateResult>
const json = (value: unknown) => JSON.stringify(value)
function markerIdentity(value: SteeringMarkerPayload): string { return JSON.stringify({ schemaVersion: value.schemaVersion, kind: value.kind, status: value.status, sessionId: value.sessionId, turnId: value.turnId, taskId: value.taskId, inputId: value.inputId, idempotencyKey: value.idempotencyKey, obligationId: value.obligationId, goalRevision: value.goalRevision, planRevision: value.planRevision, acceptedSequence: value.acceptedSequence }) }
export function sameEventPayload(type: unknown, left: unknown, right: unknown): boolean { if (type !== STEERING_MARKER_EVENT_TYPE) return sameJson(left, right); const a = parseSteeringMarkerPayload(left), b = parseSteeringMarkerPayload(right); return a !== null && b !== null && markerIdentity(a) === markerIdentity(b) }
export async function projectRootTerminalEvent(client: Pick<pg.PoolClient, "query">, owner: ExecutionOwnerFence, type: string, eventId: string): Promise<void> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !["turn.failed", "turn.interrupted"].includes(type)) return
  if (!await updateRootObjectiveHistoryProjection(client, { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }, { terminalEventId: eventId })) throw conflict(`terminal objective history ${eventId}`)
}

function record(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}
}

function discoveryIntent(turnInput: unknown): { kind: "interactive_discovery_shortlist"; version: 1 } | undefined {
  const envelope = record(turnInput)
  const nested = record(envelope.input)
  const intent = record((Object.keys(nested).length > 0 ? nested : envelope).intent)
  if (Object.keys(intent).sort().join(",") !== "kind,version"
    || intent.kind !== "interactive_discovery_shortlist" || intent.version !== 1) return undefined
  return { kind: "interactive_discovery_shortlist", version: 1 }
}

async function promoteFollowUp(client: Client, owner: TurnExecutionOwnerFence, source: unknown, turnInput: unknown, row: Row,
  budgetSnapshot: ReturnType<typeof parseRootOutputTokenBudget>, now: Date): Promise<void> {
  const content = row.content
  const clientMessageId = row.clientMessageId
  if (!Array.isArray(content) || typeof clientMessageId !== "string" || !clientMessageId.trim() || typeof source !== "string" || !source.trim()) throw conflict("follow-up root input")
  const text = content.flatMap((part: unknown) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return []
    const candidate = part as Row
    return candidate.type === "text" && typeof candidate.text === "string" ? [candidate.text] : []
  }).join("\n").trim()
  const successorId = randomUUID()
  const intent = discoveryIntent(turnInput)
  const root = { goal: text || "Process the provided content", content, clientMessageId, ...(intent ? { intent } : {}) }
  await client.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "updatedAt")
    VALUES ($1, $2, $3, 'queued', $4, $5::jsonb, '{}'::jsonb, '{}'::jsonb, $6::jsonb, $7)`,
  [successorId, owner.sessionId, owner.userId, source, json(root), json(budgetSnapshot), now])
  const moved = await client.query(`UPDATE "agent_inputs" SET "targetTurnId" = $1
    WHERE "id" = $2 AND "sessionId" = $3 AND "userId" = $4 AND "targetTurnId" IS NOT DISTINCT FROM $5
      AND "delivery" = 'follow_up' AND "status" IN ('accepted', 'queued') AND "consumedByStepId" IS NULL AND "consumedAt" IS NULL AND "cancelledAt" IS NULL`,
  [successorId, row.id, owner.sessionId, owner.userId, row.targetTurnId])
  if (moved.rowCount !== 1) throw conflict(`follow-up input ${String(row.id)} promotion`)
  const key = `turn-dispatch:${successorId}`
  const payload = { turnId: successorId, sessionId: owner.sessionId, ownerId: `web:${successorId}` }
  const outbox = await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
    VALUES ($1, 'agent.turn.dispatch', $2, $3, $4::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING "id"`,
  [randomUUID(), owner.sessionId, key, json(payload)])
  if (outbox.rowCount !== 1) {
    const existing = await client.query<Row>(`SELECT "topic", "aggregateId", "payload" FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR UPDATE`, [key])
    const saved = existing.rows[0]
    if (!saved || saved.topic !== "agent.turn.dispatch" || saved.aggregateId !== owner.sessionId || !sameJson(saved.payload, payload)) throw conflict(`dispatch ${key} identity`)
  }
}

function events(input: TerminalInput, startedBy: string): TurnEngineEventInput[] {
  const prefix = `turn:${input.owner.turnId}:event:`
  const finalCompletedKey = `final-completed:${input.finalItemId}:1`
  const completedPayload: RepositoryJsonValue = { itemId: input.finalItemId, status: "completed", content: input.finalContent }
  const entries = [
    { suffix: `item-started:${input.finalItemId}`, type: "item.started", itemId: input.finalItemId, correlationId: input.stepId, causationId: startedBy, payload: { itemId: input.finalItemId, type: "agent_message", phase: "final_answer" } },
    { suffix: finalCompletedKey, type: "item.completed", itemId: input.finalItemId, correlationId: input.finalItemId, causationId: null, payload: completedPayload },
    { suffix: "turn-completed", type: "turn.completed", itemId: input.finalItemId, correlationId: input.stepId, causationId: null, payload: { turnId: input.owner.turnId, taskId: input.owner.taskId, finalItemId: input.finalItemId, usage: input.usage } },
  ]
  return entries.map((entry, index) => ({
    owner: input.owner, id: `${prefix}${entry.suffix}`, itemId: entry.itemId, type: entry.type,
    correlationId: entry.correlationId, causationId: index === 0 ? entry.causationId : null,
    idempotencyKey: `${prefix}${entry.suffix}`, payload: toRepositoryJson(entry.payload),
  }))
}
export async function commitTurnTerminal(
  pool: Pool, input: TerminalInput, finalizationGuard?: TurnEngineTerminalGuard, options?: TerminalOptions,
): Promise<AtomicTurnCompletionResult> {
  return writeTurnTerminal(pool, input, finalizationGuard, options)
}

/** Reuses the terminal writer inside the private settled Fill's original transaction. */
export async function commitSettledApprovedFillTerminalInTransaction(
  transaction: OwnedTerminalTransaction, input: TerminalInput, descriptor: SettledApprovedFillTerminalAdmission,
): Promise<AtomicTurnCompletionResult> {
  if (!descriptor) throw conflict("missing settled Fill terminal descriptor")
  return writeTurnTerminal(transaction, input, undefined, { settledApprovedFillAdmission: descriptor })
}

async function writeTurnTerminal(
  target: Pool | OwnedTerminalTransaction, input: TerminalInput, finalizationGuard?: TurnEngineTerminalGuard, options?: TerminalOptions,
): Promise<AtomicTurnCompletionResult> {
  if (input.owner.kind !== "turn") throw conflict(`child final response ${input.owner.taskId}`)
  const owner = input.owner
  if (owner.taskId !== owner.rootTaskId) throw conflict(`root task ${owner.taskId}`)
  const descriptor = options?.approvedFillResumeStep, settled = options?.settledApprovedFillAdmission
  if (descriptor && settled) throw conflict("multiple private Fill terminal descriptors")
  const reviewedFillSourceFence = descriptor !== undefined || settled !== undefined || options?.reviewedFillSourceFence === true
  if (reviewedFillSourceFence && !finalizationGuard && !settled) throw conflict("reviewed Fill finalization guard")
  const settledAdmission = settled === undefined ? undefined : await import("./settled-approved-fill-terminal-admission.js")
  if (settled && (finalizationGuard || !settledAdmission!.settledApprovedFillTerminalInputMatches(settled, input, input.response))) throw conflict("settled Fill terminal descriptor")
  const approvedStep = descriptor === undefined ? undefined : await import("./approved-fill-resume-terminal-step.js")
  if (descriptor !== undefined) {
    const step = approvedStep?.approvedFillResumeTerminalStepData(descriptor)
    if (!step || step.stepId !== input.stepId) throw conflict("approved Fill terminal Step")
  }
  const leaseGuard = Boolean(finalizationGuard || settled)
  const write = async (client: Client, chronologyLock: RootTaskHistoryChronologyLock): Promise<AtomicTurnCompletionResult> => {
    const session = await client.query<Row>(`SELECT "id" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 AND "status" NOT IN ('aborted', 'archived') FOR UPDATE`, [owner.sessionId, owner.userId])
    if (!session.rows[0]) throw conflict(`session ${owner.sessionId}`)
    const turn = await client.query<Row>(`SELECT turn."id", turn."status", turn."finalResponse", turn."source", turn."executionMode", turn."input" FROM "agent_turns" AS turn
      WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $6 AND (
        (turn."status" = 'in_progress' AND turn."leaseOwnerId" = $4 AND turn."leaseVersion" = $5 AND turn."leaseExpiresAt" > CURRENT_TIMESTAMP)
        OR (turn."status" = 'completed' AND turn."leaseOwnerId" IS NULL AND turn."leaseExpiresAt" IS NULL AND turn."leaseVersion" = $5)) FOR UPDATE`,
    [owner.turnId, owner.sessionId, owner.userId, owner.ownerId, owner.leaseVersion, owner.taskId])
    const turnRow = turn.rows[0]
    if (!turnRow) throw conflict(`turn ${owner.turnId}`)
    const root = await client.query<Row>(`SELECT "id", "status", "leaseOwner", "attemptCount", "result", "interruptRequestedAt", "allowedActions" FROM "sub_agent_tasks"
      WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $1 FOR UPDATE`, [owner.taskId, owner.sessionId, owner.turnId])
    const task = root.rows[0]
    if (!task) throw conflict(`root task ${owner.taskId}`)
    const result = {
      status: "completed", stepCount: input.stepCount, toolCallCount: input.toolCallCount, finalItemId: input.finalItemId, waitId: null,
      ...(input.interactiveDiscoveryShortlist === undefined ? {} : { structuredResult: { interactiveDiscoveryShortlist: input.interactiveDiscoveryShortlist } }),
    }
    const committed = turnRow.status === "completed"
    const privateReplay = committed && (descriptor !== undefined || settled !== undefined)
    if (committed && (turnRow.finalResponse !== input.response || task.status !== "completed" || task.leaseOwner !== null || Number(task.attemptCount) !== 1 || !sameJson(task.result, result))) throw conflict(`terminal receipt ${owner.turnId}`)
    if (!committed && (turnRow.status !== "in_progress" || Number(task.attemptCount) !== 1
      || (descriptor === undefined && settled === undefined && (task.status !== "running" || task.leaseOwner !== owner.ownerId)))) throw conflict(`root task ${owner.taskId} fence`)
    let terminalAdmission: SessionTerminalAdmission | undefined
    if (!committed) {
      terminalAdmission = settled ? await rebindSettledApprovedFillRootForTerminalAdmission(client, owner, settled, chronologyLock)
        : descriptor ? await rebindApprovedFillRootForTerminalAdmission(client, owner, descriptor, chronologyLock)
          : await assertSessionTerminalAdmission(client, { ...owner, source: typeof turnRow.source === "string" ? turnRow.source : null, executionMode: typeof turnRow.executionMode === "string" ? turnRow.executionMode : null })
      if (task.interruptRequestedAt != null) throw conflict(`root task ${owner.taskId} interrupted`)
      try {
        await assertTerminalPlanningRootHasNoUnresolvedSteering(client, task.allowedActions, {
          userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.taskId, parentTaskId: owner.taskId,
          turnLeaseOwner: owner.ownerId, turnLeaseVersion: owner.leaseVersion,
          parentLeaseOwner: owner.ownerId, parentAttemptCount: Number(task.attemptCount),
        }, terminalAdmission)
      } catch (error: unknown) {
        if (error instanceof Error && error.message === STEERING_RECONCILIATION_BLOCKER) throw steeringReconciliationRecoveryError()
        throw error
      }
    }
    let pendingFollowUp: Row | undefined
    if (!committed && !settled) pendingFollowUp = (await client.query<Row>(`SELECT "id", "targetTurnId", "clientMessageId", "content" FROM "agent_inputs"
      WHERE "sessionId" = $1 AND "userId" = $2 AND "targetTurnId" IS NOT NULL AND "delivery" = 'follow_up'
        AND "status" IN ('accepted', 'queued') AND "consumedByStepId" IS NULL AND "consumedAt" IS NULL AND "cancelledAt" IS NULL
      ORDER BY "acceptedSequence" ASC, "id" ASC LIMIT 1 FOR UPDATE`, [owner.sessionId, owner.userId])).rows[0]
    const pendingFollowUpBudget = pendingFollowUp
      ? parseRootOutputTokenBudget(process.env[ROOT_OUTPUT_TOKEN_BUDGET_ENV])
      : undefined
    const prior = descriptor === undefined && settled === undefined ? await client.query<Row>(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "idempotencyKey" = $3 FOR UPDATE`,
      [owner.sessionId, owner.turnId, `turn:${owner.turnId}:event:step-completed:${input.stepId}`]) : undefined
    if (descriptor === undefined && settled === undefined && !prior?.rows[0]) throw conflict(`completed step event ${input.stepId}`)
    if (!committed && finalizationGuard && !settled) {
      const decision = await finalizationGuard(client, input, terminalAdmission!)
      if (!decision || typeof decision !== "object" || decision.ok !== true) {
        if (decision && decision.blocker === TASK_GRAPH_VERIFICATION_BLOCKER && typeof decision.feedback === "string" && decision.feedback.length <= 512) {
          const stamped: unknown = Reflect.get(decision, TASK_GRAPH_RECOVERY_REVISION)
          const graphRevision = typeof stamped === "number" && Number.isSafeInteger(stamped) && stamped >= 0 ? stamped : null
          const recovery = Object.assign(new Error(decision.blocker), { name: "TaskGraphVerificationRecovery", blocker: decision.blocker, feedback: decision.feedback })
          Object.defineProperty(recovery, "recoveryFeedback", { value: tagTaskGraphRepairRecovery(decision.feedback, graphRevision) })
          throw recovery
        }
        if (decision && decision.blocker === STEERING_RECONCILIATION_BLOCKER && decision.feedback === STEERING_RECONCILIATION_FEEDBACK) {
          throw steeringReconciliationRecoveryError()
        }
        throw conflict(`selected-job finalization${decision && "blocker" in decision ? ` ${decision.blocker}` : ""}`)
      }
    }
    const completedStepEventId = settled ? await settledAdmission!.writeSettledApprovedFillTerminalStep({ client, owner, terminal: input, response: input.response, descriptor: settled,
      chronologyLock, now: input.now, alreadyCommitted: committed, appendEvent: appendTerminalEvent })
      : descriptor ? await approvedStep!.writeApprovedFillResumeTerminalStep({ client, owner, terminal: input, descriptor, chronologyLock, now: input.now,
        alreadyCommitted: committed, appendEvent: appendTerminalEvent }) : String(prior!.rows[0]!.id)
    const content = input.finalContent
    const insertedItem = privateReplay ? undefined : await client.query<{ id: string; revision: number }>(`INSERT INTO "agent_items"
      ("id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "phase", "revision", "content", "startedAt", "completedAt", "updatedAt")
      VALUES ($1, $2, $3, $4, $5, 'agent_message', 'completed', 'final_answer', 1, $6::jsonb, $7, $7, $7)
      ON CONFLICT ("id") DO NOTHING RETURNING "id", "revision"`, [input.finalItemId, owner.sessionId, owner.turnId, input.stepId, owner.taskId, json(content), input.now])
    if (!insertedItem?.rows[0]) {
      const existing = await client.query<Row>(`SELECT item."id", item."revision", item."sessionId", item."turnId", item."stepId", item."taskId", item."type", item."status", item."phase", item."content"
        FROM "agent_items" AS item JOIN "agent_turns" AS turn ON turn."id" = item."turnId" WHERE item."id" = $1 AND turn."userId" = $2`, [input.finalItemId, owner.userId])
      const row = existing.rows[0]
      if (!row || row.sessionId !== owner.sessionId || row.turnId !== owner.turnId || row.stepId !== input.stepId || row.taskId !== owner.taskId
        || row.type !== "agent_message" || row.status !== "completed" || row.phase !== "final_answer" || Number(row.revision) !== 1 || !sameJson(row.content, content)) throw conflict(`final item ${input.finalItemId} identity`)
    }
    const terminalEvents = events(input, completedStepEventId); let previous: string | null = null
    const saved: TurnEngineEvent[] = []
    for (const entry of terminalEvents) {
      const event = await appendTerminalEvent(client, { ...entry, causationId: previous ?? entry.causationId }, privateReplay)
      previous = event.id; saved.push(event)
    }
    if (!committed) {
      const updatedRoot = await client.query(`UPDATE "sub_agent_tasks" SET "status" = 'completed', "result" = $1::jsonb, "failureReason" = NULL,
        "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "completedAt" = $2, "updatedAt" = $2
        WHERE "id" = $3 AND "sessionId" = $4 AND "turnId" = $5 AND "rootTaskId" = $3 AND "status" = 'running' AND "leaseOwner" = $6 AND "attemptCount" = 1${leaseGuard ? ` AND "leaseExpiresAt" > clock_timestamp() AND "interruptRequestedAt" IS NULL` : ""}`,
      [json(result), input.now, owner.taskId, owner.sessionId, owner.turnId, owner.ownerId])
      if (updatedRoot.rowCount !== 1) throw conflict(`root task ${owner.taskId} completion`)
      const updatedTurn = await client.query(`UPDATE "agent_turns" SET "status" = 'completed', "finalResponse" = $1, "error" = NULL,
        "inputTokens" = $2, "outputTokens" = $3, "estimatedCostUsd" = $4, "durationMs" = CASE WHEN "startedAt" IS NULL THEN "durationMs" ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM ($5::timestamp(3) - "startedAt")) * 1000)::int) END,
        "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL, "leaseStartedAt" = NULL, "completedAt" = $5, "revision" = "revision" + 1, "updatedAt" = $5
        WHERE "id" = $6 AND "sessionId" = $7 AND "userId" = $8 AND "rootTaskId" = $9 AND "status" = 'in_progress'
          AND "leaseOwnerId" = $10 AND "leaseVersion" = $11 AND "leaseExpiresAt" > ${leaseGuard ? "clock_timestamp()" : "$5"}`,
      [input.response, input.usage.inputTokens, input.usage.outputTokens, input.usage.estimatedCostUsd, input.now, owner.turnId, owner.sessionId, owner.userId, owner.taskId, owner.ownerId, owner.leaseVersion])
      if (updatedTurn.rowCount !== 1) throw conflict(`turn ${owner.turnId} completion`)
      if (pendingFollowUp && pendingFollowUpBudget) {
        await promoteFollowUp(client, owner, turnRow.source, turnRow.input, pendingFollowUp, pendingFollowUpBudget, input.now)
      }
    }
    const terminalEvent = saved[saved.length - 1]
    if (!terminalEvent || terminalEvent.type !== "turn.completed" || (!privateReplay && !(await updateRootObjectiveHistoryProjection(client,
      { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }, { terminalEventId: terminalEvent.id })))) throw conflict(`terminal objective history ${owner.turnId}`)
    const chronologyInput = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId,
      rootTaskId: owner.rootTaskId, boundary: "root_terminal" as const, boundaryEventId: terminalEvent.id }
    if (committed) {
      const witness = await readRootTaskHistoryChronologyWitness(client, chronologyInput)
      if (privateReplay && !witness) throw conflict(`terminal chronology ${owner.turnId}`)
    } else await appendRootTaskHistoryChronologyWitness(client, chronologyInput, chronologyLock)
    return { status: "completed", finalItemId: input.finalItemId, events: saved }
  }
  if ("client" in target) return write(target.client, target.chronologyLock)
  return withTurnTerminalTransaction(target, owner.userId, { guarded: leaseGuard, reviewedFillSourceFence, ...(descriptor === undefined ? {} : { requireCommitAcknowledgement: true as const }) }, async client =>
    write(client, await acquireRootTaskHistoryChronologyLock(client, owner.userId)))
}

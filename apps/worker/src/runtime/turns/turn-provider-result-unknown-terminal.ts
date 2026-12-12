import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type { ExecutionOwnerFence, TurnExecutionOwnerFence } from "../execution-owner.js"
import { cleanupFailedRootTaskGraph } from "../subagents/task-graph-pg-root-failure-cleanup.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness, assertRootTaskHistoryChronologyTransaction,
  type RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import { readPreAgendaModelFailureEvidence, type PreAgendaModelFailureEvidence } from "./turn-pre-agenda-model-failure.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import { lockTurnEngineOpenSession, lockTurnEngineOwnedTurn, type TurnEnginePool, type TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import { readAgendaContextBindingDigest } from "./turn-agenda-context-binding.js"
import { digestAgendaStepContext } from "./turn-agenda-context-binding.js"
import type { StepContext } from "../context/step-context-builder.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import type { TurnExecutionStore } from "./turn-execution-types.js"

export type ProviderResultUnknownAppend = (inputs: readonly TurnEngineEventInput[], client: TurnEngineQueryClient) => Promise<readonly { id: string }[]>
export type ProviderResultUnknownInput = Readonly<{ owner: ExecutionOwnerFence; stepId: string; agendaEventId: string; contextDigest: string | null; now: Date }>
type PublicEvent = Readonly<{ id: string; type: "step.completed" | "turn.failed"; itemId: null; correlationId: string; causationId: string; payload: RepositoryJsonValue }>
export type ProviderResultUnknownCommit = Readonly<{
  status: "provider_result_unknown"
  errorCode: "provider_result_unknown"
  receiptEventId: string
  contextDigest: string
  events: readonly [PublicEvent, PublicEvent]
}>
export class ProviderResultUnknownTerminalError extends Error {
  constructor(readonly commit: ProviderResultUnknownCommit | null) { super("provider_result_unknown_terminal"); this.name = "ProviderResultUnknownTerminalError" }
}

export function digestProviderResultUnknownContext(context: StepContext, owner: ExecutionOwnerFence, stepId: string): string | null {
  return owner.kind === "turn" && owner.taskId === owner.rootTaskId
    ? digestAgendaStepContext(context, { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId }) : null
}

export async function commitUnknownAfterProviderFailure(input: { store: Pick<TurnExecutionStore, "recordProviderResultUnknown">; identity: ExecutionOwnerFence;
  stepId: string; agendaEventId?: string; contextDigest?: string | null; contextBindingRequired: boolean; now: Date }): Promise<never> {
  if (!input.contextBindingRequired) throw new Error("provider_failure_callback_not_applicable")
  const commit = input.store.recordProviderResultUnknown
  if (input.identity.kind !== "turn" || input.identity.taskId !== input.identity.rootTaskId || !commit
    || !input.agendaEventId || !input.contextDigest) throw new ProviderResultUnknownTerminalError(null)
  let result: ProviderResultUnknownCommit
  try {
    result = await commit({ identity: input.identity, stepId: input.stepId, agendaEventId: input.agendaEventId,
      contextDigest: input.contextDigest, now: input.now })
  } catch (error: unknown) {
    if (error instanceof ProviderResultUnknownTerminalError) throw error
    throw new ProviderResultUnknownTerminalError(null)
  }
  throw new ProviderResultUnknownTerminalError(result)
}

const ERROR_CODE = "provider_result_unknown" as const
const RECEIPT_SCHEMA = "agent-harness.v2.provider-result-unknown.v1" as const
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.trim() === value

function validEvidence(value: PreAgendaModelFailureEvidence | null): value is PreAgendaModelFailureEvidence {
  return !!value && text(value.startEventId) && (value.kind === "started_unresolved" && value.failureEventId === null
    || value.kind === "failed" && text(value.failureEventId))
}

async function noProviderResultEffects(client: TurnEngineQueryClient, owner: TurnExecutionOwnerFence, stepId: string, startEventId: string): Promise<boolean> {
  const effects = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
    AND "sequence" > (SELECT "sequence" FROM "agent_events" WHERE "id"=$4 AND "sessionId"=$1 AND "turnId"=$2)
    AND "type" <> 'model.failed' AND ("correlationId"=$5 OR "causationId"=$4 OR "payload"->>'stepId'=$5) LIMIT 1`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, startEventId, stepId])
  const items = await client.query(`SELECT "id" FROM "agent_items" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "stepId"=$4 LIMIT 1`,
    [owner.sessionId, owner.turnId, owner.rootTaskId, stepId])
  const waits = await client.query(`SELECT "id" FROM "agent_wait_conditions" WHERE "sessionId"=$1 AND "turnId"=$2 AND "parentTaskId"=$3 AND "stepId"=$4 LIMIT 1`,
    [owner.sessionId, owner.turnId, owner.rootTaskId, stepId])
  return effects.rows.length === 0 && items.rows.length === 0 && waits.rows.length === 0
}

function assertOwner(owner: ExecutionOwnerFence, stepId: string, agendaEventId: string, now: Date): asserts owner is TurnExecutionOwnerFence {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || ![owner.userId, owner.sessionId, owner.turnId,
    owner.taskId, owner.rootTaskId, owner.ownerId, stepId, agendaEventId].every(text)
    || !Number.isSafeInteger(owner.leaseVersion) || owner.leaseVersion < 1
    || !(owner.leaseExpiresAt instanceof Date) || !Number.isFinite(owner.leaseExpiresAt.getTime())
    || !(now instanceof Date) || !Number.isFinite(now.getTime()) || owner.leaseExpiresAt.getTime() <= now.getTime()) {
    throw new Error("provider_result_unknown_terminal_identity_invalid")
  }
}

/** Commits terminal rows/events inside the caller's tenant and chronology-locked transaction. */
export async function commitProviderResultUnknownWithClient(client: TurnEngineQueryClient, owner: ExecutionOwnerFence,
  stepId: string, agendaEventId: string, expectedContextDigest: string | null, now: Date, chronologyLock: RootTaskHistoryChronologyLock,
  appendEvents: ProviderResultUnknownAppend): Promise<ProviderResultUnknownCommit> {
  assertOwner(owner, stepId, agendaEventId, now)
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, chronologyLock)
  const contextDigest = await readAgendaContextBindingDigest(client, { userId: owner.userId, sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId }, stepId, agendaEventId)
  if (!contextDigest || (expectedContextDigest !== null && contextDigest !== expectedContextDigest)) {
    throw new Error("provider_result_unknown_terminal_context_unavailable")
  }
  const evidence = await readPreAgendaModelFailureEvidence(client, owner, stepId, agendaEventId)
  if (!validEvidence(evidence) || !await noProviderResultEffects(client, owner as TurnExecutionOwnerFence, stepId, evidence.startEventId)) {
    throw new Error("provider_result_unknown_terminal_evidence_unavailable")
  }

  const prefix = `turn:${owner.turnId}:event:`
  const priorTerminal = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
    AND ("idempotencyKey"=ANY($4::text[]) OR "type" IN ('turn.failed','turn.completed','turn.interrupted')) FOR UPDATE`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, [`${prefix}step-failed:${stepId}`, `${prefix}turn-failed:${ERROR_CODE}`,
    `${prefix}provider-result-unknown:${stepId}`]])
  if (priorTerminal.rows.length !== 0) throw new Error("provider_result_unknown_terminal_duplicate")

  const receipt: RepositoryJsonValue = {
    schemaVersion: RECEIPT_SCHEMA, userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId,
    rootTaskId: owner.rootTaskId, stepId, terminalOwnerId: owner.ownerId, terminalLeaseVersion: owner.leaseVersion,
    agendaEventId, contextDigest, modelStartedEventId: evidence.startEventId, modelFailedEventId: evidence.failureEventId, usage: "unknown",
  }
  const inputs: TurnEngineEventInput[] = [
    { owner, id: `${prefix}step-failed:${stepId}`, itemId: null, type: "step.completed", correlationId: stepId,
      causationId: evidence.startEventId, idempotencyKey: `${prefix}step-failed:${stepId}`,
      payload: { stepId, status: "failed", errorCode: ERROR_CODE, taskId: owner.rootTaskId } },
    { owner, id: `${prefix}turn-failed:${ERROR_CODE}`, itemId: null, type: "turn.failed", correlationId: owner.turnId,
      causationId: null, idempotencyKey: `${prefix}turn-failed:${ERROR_CODE}`,
      payload: { turnId: owner.turnId, taskId: owner.rootTaskId, errorCode: ERROR_CODE, finalItemId: null } },
    { owner, id: `${prefix}provider-result-unknown:${stepId}`, itemId: null, type: "agent.plan.provider_result_unknown_receipt",
      correlationId: stepId, causationId: null, idempotencyKey: `${prefix}provider-result-unknown:${stepId}`, payload: receipt },
  ]
  const saved = await appendEvents(inputs, client)
  if (saved.length !== inputs.length || saved.some(row => !text(row.id)) || new Set(saved.map(row => row.id)).size !== inputs.length) {
    throw new Error("provider_result_unknown_terminal_event_conflict")
  }

  const step = await client.query(`UPDATE "agent_steps" SET "status"='failed',"errorCode"=$5,"completedAt"=$6
    WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "taskId"=$4 AND "attempt"=1 AND "status"='streaming'
      AND "errorCode" IS NULL AND "finishReason" IS NULL AND "completedAt" IS NULL
      AND "providerResponseId" IS NULL AND "providerConversationId" IS NULL RETURNING "id"`,
  [stepId, owner.sessionId, owner.turnId, owner.rootTaskId, ERROR_CODE, now])
  if (step.rowCount !== 1) throw new Error("provider_result_unknown_terminal_step_conflict")

  const turn = await client.query(`UPDATE "agent_turns" SET "status"='failed',"leaseOwnerId"=NULL,"leaseExpiresAt"=NULL,
    "leaseStartedAt"=NULL,"completedAt"=$7,"error"=$8,"revision"="revision"+1,"updatedAt"=$7
    WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "rootTaskId"=$4 AND "leaseOwnerId"=$5 AND "leaseVersion"=$6
      AND "leaseExpiresAt">clock_timestamp() AND "status"='in_progress' AND "completedAt" IS NULL AND "finalResponse" IS NULL`,
  [owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion, now, ERROR_CODE])
  if (turn.rowCount !== 1) throw new Error("provider_result_unknown_terminal_turn_conflict")

  const result = { status: "failed", errorCode: ERROR_CODE }
  const root = await client.query(`UPDATE "sub_agent_tasks" SET "status"='failed',"result"=$6::jsonb,"failureReason"=$7,
    "leaseOwner"=NULL,"leaseExpiresAt"=NULL,"completedAt"=$8,"updatedAt"=$8
    WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "rootTaskId"=$1 AND "parentTaskId" IS NULL
      AND "role"='orchestrator' AND "taskType"='root' AND "attemptCount"=1
      AND "status"='running' AND "interruptRequestedAt" IS NULL
      AND (("leaseOwner"=$4 AND "leaseExpiresAt">clock_timestamp())
        OR ("leaseOwner" IS NOT NULL AND "leaseExpiresAt"<=clock_timestamp()))
      AND EXISTS (SELECT 1 FROM "agent_sessions" WHERE "id"=$2 AND "userId"=$5)`,
  [owner.rootTaskId, owner.sessionId, owner.turnId, owner.ownerId, owner.userId, JSON.stringify(result), ERROR_CODE, now])
  if (root.rowCount !== 1) throw new Error("provider_result_unknown_terminal_root_conflict")

  await client.query(`UPDATE "agent_inputs" SET "status"='cancelled',"cancelledAt"=$4
    WHERE "sessionId"=$1 AND "userId"=$2 AND "targetTurnId"=$3 AND "delivery"='follow_up'
      AND "status" IN ('accepted','queued','consumed') AND "cancelledAt" IS NULL`,
  [owner.sessionId, owner.userId, owner.turnId, now])
  await cleanupFailedRootTaskGraph(client, { id: owner.rootTaskId, userId: owner.userId, sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, parentTaskId: null, taskType: "root" }, { kind: "terminal-failed-turn-recovery" }, now)
  const turnFailed = saved[1]
  if (!turnFailed) throw new Error("provider_result_unknown_terminal_event_conflict")
  await appendRootTaskHistoryChronologyWitness(client, { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId,
    rootTaskId: owner.rootTaskId, boundary: "root_terminal", boundaryEventId: turnFailed.id }, chronologyLock)

  const stepEvent = saved[0]!, receiptEvent = saved[2]!
  return { status: "provider_result_unknown", errorCode: ERROR_CODE, receiptEventId: receiptEvent.id, contextDigest, events: [
    { id: stepEvent.id, type: "step.completed", itemId: null, correlationId: stepId, causationId: evidence.startEventId,
      payload: inputs[0]!.payload },
    { id: turnFailed.id, type: "turn.failed", itemId: null, correlationId: owner.turnId, causationId: stepEvent.id,
      payload: inputs[1]!.payload },
  ] }
}

/** Commits the unknown terminal receipt with the exact current tenant and lease. */
export async function commitProviderResultUnknown(pool: TurnEnginePool, input: ProviderResultUnknownInput,
  appendEvents: ProviderResultUnknownAppend): Promise<ProviderResultUnknownCommit> {
  const { owner } = input
  if (owner.kind !== "turn") throw new Error("provider_result_unknown_terminal_identity_invalid")
  const client = await pool.connect()
  let committed = false, commitAttempted = false, discard: Error | undefined
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", owner.userId])
    const chronologyLock = await acquireRootTaskHistoryChronologyLock(client, owner.userId)
    if (!await lockTurnEngineOpenSession(client, owner) || !await lockTurnEngineOwnedTurn(client, owner)) {
      throw new Error("provider_result_unknown_terminal_owner_conflict")
    }
    await assertSessionWorkAdmission(client, owner)
    const result = await commitProviderResultUnknownWithClient(client, owner, input.stepId, input.agendaEventId,
      input.contextDigest, input.now, chronologyLock, appendEvents)
    commitAttempted = true
    const saved = await client.query("COMMIT")
    if (saved.command === "ROLLBACK") throw new Error("provider_result_unknown_terminal_commit_rolled_back")
    if (saved.command !== "COMMIT") throw new Error("provider_result_unknown_terminal_commit_unconfirmed")
    committed = true
    return result
  } catch (error: unknown) {
    if (!committed) {
      try {
        const rollback = await client.query("ROLLBACK")
        if (rollback.command !== "ROLLBACK") discard = new Error("provider_result_unknown_terminal_rollback_unconfirmed")
      } catch { discard = new Error("provider_result_unknown_terminal_rollback_unconfirmed") }
    }
    if (commitAttempted && !committed && !(error instanceof Error && error.message === "provider_result_unknown_terminal_commit_rolled_back")) {
      discard = new Error("provider_result_unknown_terminal_commit_unconfirmed")
    }
    throw error
  } finally { client.release(discard) }
}

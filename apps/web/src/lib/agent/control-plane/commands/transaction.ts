import { randomUUID } from "node:crypto"

import { Prisma } from "@prisma/client"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT, type InputContentPart, type TurnSource, type VerifiedShortlistSelectionBinding } from "@jobcopilot/agent-protocol"
import type { ObjectiveSponsorshipTargetCountry } from "@jobcopilot/shared"

import { appendAgentEventWithOutboxInTransaction } from "../../session/fact-store"
import { readRootOutputTokenBudgetSnapshot } from "../root-output-token-budget"
import { activeTurnChanged, sessionNotFound } from "./errors"
import { persistedRetryHasExactSponsorshipCountry } from "./retry-input"
import type { CommandDisposition, CommandIdentity, InterruptDisposition, ObjectiveVerificationRequirements, SelectedJobPreparationScope, ServerAgentTurnIntent } from "./types"

export { fallbackDisposition, findExistingCommand } from "./existing-command"
export type { ExistingCommand } from "./existing-command"

export const ACTIVE_TURN_STATUSES = [
  "queued",
  "in_progress",
  "waiting_for_dependency",
  "waiting_for_approval",
  "waiting_for_user",
] as const

/** Durable topic consumed by the Worker's canonical Turn queue. */
export const TURN_DISPATCH_TOPIC = "agent.turn.dispatch"

export function turnDispatchKey(turnId: string): string {
  return `turn-dispatch:${turnId}`
}

export type CommandTransaction = Prisma.TransactionClient

export interface ActiveTurn {
  id: string
  source: string
  status: string
  revision: number
  input?: unknown
}

export interface AcceptedCommandFacts {
  inputId: string
  turnId: string
  sequence: string
}

export interface RootTurnCreationOptions {
  /** Retries pass the predecessor's persisted snapshot instead of rereading configuration. */
  budgetSnapshot?: Prisma.InputJsonValue
}

function json(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue
}

export function commandEventKey(clientMessageId: string): string {
  return `agent-command:${clientMessageId}`
}

export async function lockOwnedSession(tx: CommandTransaction, sessionId: string, userId: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "agent_sessions"
    WHERE "id" = ${sessionId} AND "userId" = ${userId}
    FOR UPDATE
  `)
  if (!rows[0]) throw sessionNotFound(sessionId)
}

/** Locks a live session owned by the command user before accepting writes. */
export async function lockOpenSession(tx: CommandTransaction, sessionId: string, userId: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT "id" FROM "agent_sessions"
    WHERE "id" = ${sessionId} AND "userId" = ${userId}
      AND "status" NOT IN ('aborted', 'archived')
    FOR UPDATE
  `)
  if (!rows[0]) throw sessionNotFound(sessionId)
}

export async function findActiveTurn(
  tx: CommandTransaction,
  sessionId: string,
  userId: string,
): Promise<ActiveTurn | null> {
  return tx.agentTurn.findFirst({
    where: { sessionId, userId, status: { in: [...ACTIVE_TURN_STATUSES] } },
    orderBy: { createdAt: "asc" },
    select: { id: true, source: true, status: true, revision: true, input: true },
  })
}

function actorFor(source: TurnSource): "user" | "system" { return source === "user" ? "user" : "system" }

export async function createRootTurn(
  tx: CommandTransaction,
  command: CommandIdentity & { targetTurnId?: string },
  content: InputContentPart[],
  explicitGoal?: string,
  selectedJobPreparation?: SelectedJobPreparationScope,
  intent?: ServerAgentTurnIntent,
  verificationRequirements?: ObjectiveVerificationRequirements | null, verifiedShortlistSelection?: VerifiedShortlistSelectionBinding,
  sponsorshipTargetCountry?: ObjectiveSponsorshipTargetCountry,
  options: RootTurnCreationOptions = {},
): Promise<ActiveTurn> {
  const goal = explicitGoal ?? (content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim() || "Process the provided content")
  const selectedJobBatch = command.source === "user" && intent?.kind === SELECTED_JOB_BATCH_PREPARATION_INTENT.kind && intent.version === SELECTED_JOB_BATCH_PREPARATION_INTENT.version && verifiedShortlistSelection !== undefined && selectedJobPreparation === undefined && verificationRequirements === undefined && sponsorshipTargetCountry === undefined
  if ((intent?.kind === SELECTED_JOB_BATCH_PREPARATION_INTENT.kind || verifiedShortlistSelection !== undefined) && !selectedJobBatch) throw new Error("selected_job_batch_turn_binding_invalid")
  const retryTargetTurnId = command.targetTurnId
  const retryCountryMatches = sponsorshipTargetCountry !== undefined && retryTargetTurnId !== undefined
    ? await tx.agentTurn.findFirst({
      where: { id: retryTargetTurnId, sessionId: command.sessionId, userId: command.userId },
      select: { input: true },
    }).then((predecessor) => predecessor !== null && persistedRetryHasExactSponsorshipCountry(
      retryTargetTurnId, predecessor.input, sponsorshipTargetCountry,
    ))
    : false
  const objectiveIntent = intent?.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind && intent.version === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version
  const retryCountryRequired = command.source !== "user" || retryTargetTurnId !== undefined
  if (sponsorshipTargetCountry !== undefined && (!objectiveIntent || (retryCountryRequired && !retryCountryMatches))) throw new Error("objective_sponsorship_target_country_turn_binding_invalid")
  const turn = await tx.agentTurn.create({
    data: {
      id: randomUUID(),
      sessionId: command.sessionId,
      userId: command.userId,
      ...(command.source === "user" && (selectedJobBatch || (intent?.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
        && intent.version === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version)) ? { executionMode: "canonical_task_graph" as const } : {}),
      status: "queued",
      source: command.source,
      input: json({
        goal,
        content,
        clientMessageId: command.clientMessageId,
        ...(selectedJobPreparation ? { selectedJobPreparation } : {}),
        ...(intent ? { intent } : {}),
        ...(selectedJobBatch ? { verifiedShortlistSelection } : {}),
        ...(verificationRequirements !== undefined ? { verificationRequirements } : {}),
        ...(sponsorshipTargetCountry !== undefined ? { sponsorshipTargetCountry } : {}),
      }),
      modelProfileSnapshot: json({}),
      toolPolicySnapshot: json({}),
      budgetSnapshot: json(options.budgetSnapshot ?? readRootOutputTokenBudgetSnapshot()),
    },
    select: { id: true },
  })
  // The command transaction owns both the new root and its first dispatch
  // intent. A committed command can therefore never strand a queued Turn
  // waiting for a second, non-atomic publisher operation.
  await tx.agentOutbox.create({
    data: {
      id: randomUUID(),
      topic: TURN_DISPATCH_TOPIC,
      aggregateId: command.sessionId,
      idempotencyKey: turnDispatchKey(turn.id),
      payload: json({
        turnId: turn.id,
        sessionId: command.sessionId,
        ownerId: `web:${turn.id}`,
      }),
    },
  })
  return { id: turn.id, source: command.source, status: "queued", revision: 0 }
}

export async function acceptInputFacts(
  tx: CommandTransaction,
  command: CommandIdentity,
  content: InputContentPart[],
  turn: ActiveTurn,
  delivery: "steer" | "follow_up",
  disposition: CommandDisposition | InterruptDisposition,
  includeTurnStarted: boolean,
): Promise<AcceptedCommandFacts> {
  const inputId = randomUUID()
  const itemId = randomUUID()
  const actor = actorFor(command.source)
  const eventPayload = json({
    inputId,
    clientMessageId: command.clientMessageId,
    delivery,
    source: command.source,
    disposition,
  })

  await tx.agentItem.create({
    data: {
      id: itemId,
      sessionId: command.sessionId,
      turnId: turn.id,
      type: "user_message",
      status: "completed",
      phase: "commentary",
      revision: 0,
      content: json({ parts: content, clientMessageId: command.clientMessageId, source: command.source, disposition }),
      startedAt: new Date(),
      completedAt: new Date(),
    },
  })

  if (includeTurnStarted) {
    await appendAgentEventWithOutboxInTransaction(tx, {
      sessionId: command.sessionId,
      turnId: turn.id,
      itemId: null,
      taskId: null,
      type: "turn.started",
      actor: "orchestrator",
      correlationId: turn.id,
      causationId: null,
      idempotencyKey: `${commandEventKey(command.clientMessageId)}:turn-started`,
      payload: json({ turnId: turn.id, source: command.source }),
      outboxTopic: "agent.session.event",
    })
  }

  const accepted = await appendAgentEventWithOutboxInTransaction(tx, {
    sessionId: command.sessionId,
    turnId: turn.id,
    itemId,
    taskId: null,
    type: "input.accepted",
    actor,
    correlationId: turn.id,
    causationId: null,
    idempotencyKey: commandEventKey(command.clientMessageId),
    payload: eventPayload,
    outboxTopic: "agent.session.event",
  })

  await tx.agentInput.create({
    data: {
      id: inputId,
      sessionId: command.sessionId,
      targetTurnId: turn.id,
      userId: command.userId,
      clientMessageId: command.clientMessageId,
      delivery,
      status: "accepted",
      content: json(content),
      acceptedSequence: accepted.event.sequence,
    },
  })

  if (disposition === "interrupted") {
    await appendAgentEventWithOutboxInTransaction(tx, {
      sessionId: command.sessionId,
      turnId: turn.id,
      itemId: null,
      taskId: null,
      type: "turn.interrupted",
      actor: "orchestrator",
      correlationId: turn.id,
      causationId: null,
      idempotencyKey: `${commandEventKey(command.clientMessageId)}:turn-interrupted`,
      payload: json({ turnId: turn.id, reason: "command_interrupt" }),
      outboxTopic: "agent.session.event",
    })
  }
  return { inputId, turnId: turn.id, sequence: accepted.event.sequence.toString() }
}

export async function assertExpectedTurn(
  expectedTurnId: string | null | undefined,
  expectedRevision: number | null | undefined,
  active: ActiveTurn | null,
): Promise<void> {
  if (expectedTurnId !== undefined && expectedTurnId !== (active?.id ?? null)) {
    throw activeTurnChanged(expectedTurnId, active?.id ?? null)
  }
  if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== (active?.revision ?? null)) {
    throw activeTurnChanged(expectedTurnId ?? null, active?.id ?? null)
  }
}

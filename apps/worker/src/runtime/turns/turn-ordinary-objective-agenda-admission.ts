import { createHash } from "node:crypto"
import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, TurnIntentSchema, validate } from "@jobcopilot/agent-protocol"
import { canonicalJson } from "@jobcopilot/shared"
import type { ExecutionOwnerFence, TurnExecutionOwnerFence } from "../execution-owner.js"
import { committedAgendaHasNoActiveWork, readStoredInputBoundStepAgenda } from "./turn-committed-agenda-resume.js"
import type { AgendaSupersession } from "./turn-committed-agenda-supersession.js"
import { lockRootAgendaAdmission, readRootAgendaTail } from "./turn-execution-agenda-supersession.js"
import { hasExactConsumedStepInputs, parsePreAgendaStep, preAgendaProfileKey, readBoundAgendaSteer, readPreAgendaSuccessor,
  type PreAgendaScope } from "./turn-pre-agenda-resume.js"
import { TurnEngineError, type TurnEngineEventInput } from "./turn-engine-types.js"
import { TurnLeaseError } from "./lease.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type Owner = Readonly<{ userId: string; sessionId: string; turnId: string; ownerId: string; leaseVersion: number }>
export type OrdinaryObjectiveScope = PreAgendaScope & Owner & Readonly<{ clientMessageId: string }>
const INPUT_FIELDS = new Set(["goal", "content", "clientMessageId", "intent", "verificationRequirements"])

function object(value: unknown): Row { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {} }

/** Match only the persisted flat Objective command envelope used by the canonical recovery reader. */
export function ordinaryObjectiveScope(turn: Row, owner: Owner): OrdinaryObjectiveScope | undefined {
  const input = object(turn.input), intent = object(input.intent)
  if (turn.source !== "user" || turn.executionMode !== "canonical_task_graph" || typeof turn.rootTaskId !== "string" || !turn.rootTaskId
    || typeof input.goal !== "string" || !input.goal.trim() || typeof input.clientMessageId !== "string" || !input.clientMessageId.trim()
    || !Array.isArray(input.content) || input.content.length === 0 || !Object.keys(input).every(key => INPUT_FIELDS.has(key))
    || intent.kind !== OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind || !validate(TurnIntentSchema, intent)) return undefined
  const { userId, sessionId, turnId, ownerId, leaseVersion } = owner
  return { userId, sessionId, turnId, ownerId, leaseVersion, rootTaskId: turn.rootTaskId, clientMessageId: input.clientMessageId }
}

export type FreshObjectiveAgendaAdmission = Readonly<{ kind: "fresh_objective_agenda"; stepId: string }>
type Allocation = Readonly<{ stepId: string; ordinal: number; initialCursor: bigint; profile: unknown }>
type Proof = Readonly<{ scope: OrdinaryObjectiveScope; inputDigest: string; stepId: string; ordinal: number; initialCursor: bigint;
  profileKey: string; provider: unknown; model: unknown }>
const freshAllocations = new WeakMap<FreshObjectiveAgendaAdmission, Proof>()

function conflict(): never { throw new TurnEngineError("persistence_conflict", "Fresh Objective agenda admission is inconsistent") }

export class FreshObjectiveAgendaLeaseError extends TurnLeaseError {
  constructor() { super("lease_lost", "The Objective no longer owns model admission") }
}

async function readOwnedObjective(client: Client, owner: TurnExecutionOwnerFence) {
  const result = await client.query<Row>(`SELECT turn."source", turn."executionMode", turn."input", turn."rootTaskId"
    FROM "agent_turns" AS turn WHERE turn."sessionId" = $1 AND turn."id" = $2 AND turn."userId" = $3
      AND turn."rootTaskId" = $4 AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6 AND turn."status" = 'in_progress'`,
  [owner.sessionId, owner.turnId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion])
  const row = result.rows[0]
  if (result.rows.length !== 1 || !row) return undefined
  const scope = ordinaryObjectiveScope(row, owner)
  return scope ? { scope, inputDigest: createHash("sha256").update(canonicalJson(row.input), "utf8").digest("hex") } : undefined
}

/** The Step was just inserted by the ordinary store. Issue its process-local proof only after commit. */
export async function prepareFreshObjectiveAgendaAdmission(client: Client, owner: ExecutionOwnerFence, allocation: Allocation):
  Promise<(() => FreshObjectiveAgendaAdmission) | undefined> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId) return undefined
  const owned = await readOwnedObjective(client, owner)
  if (!owned) return undefined
  const { stepId, ordinal, initialCursor, profile } = allocation
  const profileKey = preAgendaProfileKey(profile)
  if (!profileKey) return conflict()
  const { provider, model } = object(profile)
  return () => {
    const proof = Object.freeze({ kind: "fresh_objective_agenda" as const, stepId })
    freshAllocations.set(proof, { ...owned, stepId, ordinal, initialCursor, profileKey, provider, model })
    return proof
  }
}

export async function admitFreshObjectiveAgendaModelStart(client: Client, proof: FreshObjectiveAgendaAdmission, event: TurnEngineEventInput):
  Promise<AgendaSupersession | null> {
  const data = freshAllocations.get(proof), { owner, correlationId: stepId } = event
  if (!data || owner.kind !== "turn" || owner.taskId !== data.scope.rootTaskId || owner.rootTaskId !== data.scope.rootTaskId
    || owner.userId !== data.scope.userId || owner.sessionId !== data.scope.sessionId || owner.turnId !== data.scope.turnId
    || owner.ownerId !== data.scope.ownerId || owner.leaseVersion !== data.scope.leaseVersion || stepId !== data.stepId
    || event.type !== "model.started" || event.actor !== undefined || event.itemId !== null
    || event.idempotencyKey !== `turn:${owner.turnId}:event:model-started:${stepId}`) return conflict()
  freshAllocations.delete(proof)
  try { await lockRootAgendaAdmission(client, owner, stepId) }
  catch (error: unknown) {
    if (error instanceof Error && ["task_graph_session_fenced", "task_graph_turn_fenced", "task_graph_parent_fenced"].includes(error.message)) {
      throw new FreshObjectiveAgendaLeaseError()
    }
    throw error
  }
  const owned = await readOwnedObjective(client, owner)
  if (owned?.inputDigest !== data.inputDigest) return conflict()
  const [last, older] = await readRootAgendaTail(client, owner)
  const step = last && parsePreAgendaStep(last, owner.taskId), prior = older && parsePreAgendaStep(older, owner.taskId)
  if (!step || step.id !== stepId || step.ordinal !== data.ordinal || last?.status !== "streaming"
    || (older && (!prior || prior.ordinal >= step.ordinal)) || (prior?.cursor ?? 0n) !== data.initialCursor) return conflict()
  const agenda = await readStoredInputBoundStepAgenda(client, owner, step)
  if (!agenda || event.causationId !== agenda.eventId) return conflict()
  const start = await readPreAgendaSuccessor(client, owner, prior ?? undefined, step, 0n, agenda.eventId)
  const model = object(event.payload)
  if (!start || start.eventId !== agenda.startEventId || start.sequence >= agenda.sequence
    || start.profileKey !== data.profileKey || Object.keys(model).sort().join(",") !== "model,provider,taskId" || model.taskId !== owner.rootTaskId
    || model.provider !== data.provider || model.model !== data.model
    || !await hasExactConsumedStepInputs(client, owner, prior ?? undefined, step, data.scope.clientMessageId)) return conflict()
  const steer = await readBoundAgendaSteer(client, owner, step.cursor)
  if (steer === "none") return null
  if (steer === "conflict" || older?.status === "streaming" || !await committedAgendaHasNoActiveWork(client, owner)) return conflict()
  return { step, agenda, steer }
}

import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, TurnIntentSchema, validate } from "@jobcopilot/agent-protocol"
import type { TurnLease } from "./turns/lease.js"
import { resolveRootTaskSponsorshipTargetCountry } from "./context/root-task-sponsorship-country.js"
import { canonicalRootBudgetWaitResumeCapability, isCanonicalGenericRootBudgetWaitUserEnvelope } from "./canonical-root-budget-wait-agenda-resume.js"
import { restoreTaskGraphDenialState } from "./turns/task-graph-denial-resume.js"
import { buildCanonicalTurnResumeState } from "./canonical-turn-wait-resume-accounting.js"
import type { RecoveredArchivedWaitControl } from "./turns/turn-execution-wait.js"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type QueryClient = Pick<pg.PoolClient, "query">
const ORDINARY_OBJECTIVE_INPUT_KEYS = new Set(["goal", "content", "clientMessageId", "intent", "verificationRequirements", "sponsorshipTargetCountry"])

function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}
}

export function resolveCanonicalTurnResumeScopes(input: Readonly<{
  source: unknown; executionMode: unknown; turnInput: unknown; rootTaskId: string | null
  lease: TurnLease; now: Date; consumeWaitOutcomes: boolean; featureEnabled: boolean
}>) {
  const turnInput = object(input.turnInput), intent = object(turnInput.intent)
  const sponsorshipCountry = resolveRootTaskSponsorshipTargetCountry(input.turnInput)
  const ordinaryEnvelope = input.source === "user" && input.executionMode === "canonical_task_graph"
    && typeof turnInput.goal === "string" && !!turnInput.goal.trim()
    && typeof turnInput.clientMessageId === "string" && !!turnInput.clientMessageId.trim()
    && Array.isArray(turnInput.content) && turnInput.content.length > 0
    && (sponsorshipCountry.status === "absent" || sponsorshipCountry.status === "valid")
    && Object.keys(turnInput).every(key => ORDINARY_OBJECTIVE_INPUT_KEYS.has(key))
    && intent.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind && validate(TurnIntentSchema, intent)
  const ordinaryObjective = ordinaryEnvelope && input.rootTaskId
    ? { userId: input.lease.userId, sessionId: input.lease.sessionId, turnId: input.lease.turnId, rootTaskId: input.rootTaskId }
    : undefined
  const genericRootScope = isCanonicalGenericRootBudgetWaitUserEnvelope({ source: input.source,
    executionMode: input.executionMode, turnInput }) && input.rootTaskId
    ? { userId: input.lease.userId, sessionId: input.lease.sessionId, turnId: input.lease.turnId, rootTaskId: input.rootTaskId }
    : undefined
  const candidate = ordinaryObjective ?? genericRootScope
  const rootBudgetWaitResume = canonicalRootBudgetWaitResumeCapability({ eligibleRootScope: candidate !== undefined,
    consumeWaitOutcomes: input.consumeWaitOutcomes, featureEnabled: input.featureEnabled, lease: input.lease, now: input.now })
  return { ordinaryEnvelope: Boolean(ordinaryEnvelope), ordinaryObjective,
    rootBudgetWaitScope: rootBudgetWaitResume ? candidate : undefined, rootBudgetWaitResume }
}

export async function prepareCanonicalTurnResumeState(input: Readonly<{
  client: QueryClient; lease: TurnLease; rootTaskId: string | null; last?: Row; steps: readonly Row[]
  items: readonly Row[]; events: readonly Row[]; recoveredWaitControl?: RecoveredArchivedWaitControl
  ordinaryObjective?: Scope
}>) {
  const { client, lease, rootTaskId, last, steps, items, events, recoveredWaitControl, ordinaryObjective } = input
  const denial = rootTaskId ? restoreTaskGraphDenialState({ steps, items, events,
    scope: { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId } }, ordinaryObjective !== undefined) : undefined
  const ordinalResult = await client.query<Row>(`SELECT MAX("ordinal") AS "maxOrdinal" FROM "agent_steps"
    WHERE "turnId" = $1 AND "sessionId" = $2`, [lease.turnId, lease.sessionId])
  const rawMaxOrdinal = ordinalResult.rows[0]?.maxOrdinal
  const maxOrdinal = rawMaxOrdinal === null || rawMaxOrdinal === undefined ? null : Number(rawMaxOrdinal)
  const resume = buildCanonicalTurnResumeState({ last, maxOrdinal, steps,
    persistedToolCallCount: items.filter(item => item.type === "tool_call").length, items, events,
    scope: { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: rootTaskId ?? "" },
    recoveredWaitControl, taskGraphDenialProgress: denial?.progress })
  return { denial, resume }
}

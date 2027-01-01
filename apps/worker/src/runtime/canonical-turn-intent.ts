import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, REVIEWED_APPLICATION_REVIEW_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT,
  TurnIntentSchema, validate, type TurnIntent,
} from "@jobcopilot/agent-protocol"

export type CanonicalTurnIntent = TurnIntent
export const INTERACTIVE_DISCOVERY_INTENT: Extract<TurnIntent, { kind: "interactive_discovery_shortlist" }> = Object.freeze({ kind: "interactive_discovery_shortlist", version: 1 })

type Row = Record<string, unknown>
const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}

export function parseCanonicalTurnIntent(value: unknown): CanonicalTurnIntent | undefined {
  const root = object(value)
  const input = object(root.input)
  const source = Object.keys(input).length > 0 ? input : root
  if (source !== root && object(root.intent).kind === REVIEWED_APPLICATION_REVIEW_INTENT.kind) throw new Error("turn_intent_invalid")
  if (!Object.hasOwn(source, "intent")) return undefined
  const intent = source.intent
  if (!validate(TurnIntentSchema, intent)) throw new Error("turn_intent_invalid")
  const parsed = intent as TurnIntent
  if (parsed.kind === INTERACTIVE_DISCOVERY_INTENT.kind) return INTERACTIVE_DISCOVERY_INTENT
  if (parsed.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind) return OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT
  if (parsed.kind === SELECTED_JOB_BATCH_PREPARATION_INTENT.kind) return SELECTED_JOB_BATCH_PREPARATION_INTENT
  if (parsed.kind === REVIEWED_APPLICATION_REVIEW_INTENT.kind) return parsed
  throw new Error("turn_intent_invalid")
}

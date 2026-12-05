import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, TurnIntentSchema, validate, type TurnIntent } from "@jobcopilot/agent-protocol"

type InputRecord = Record<string, unknown>
const ordinaryKeys = new Set(["goal", "content", "clientMessageId", "intent", "verificationRequirements"])
const discoveryKeys = ["goal", "content", "clientMessageId", "intent"] as const

function record(value: unknown): InputRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as InputRecord : null
}

function hasExactKeys(value: InputRecord, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join("\0") === [...keys].sort().join("\0")
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function validIntent(value: unknown): value is TurnIntent {
  return validate(TurnIntentSchema, value)
}

/** Classify only persisted user Turn envelopes eligible for a private unknown-result receipt. */
export function providerResultUnknownTurnInputKind(input: unknown, source: unknown, executionMode: unknown,
  rootTaskId: unknown): "ordinary_objective" | "interactive_discovery" | null {
  const body = record(input)
  if (!body || source !== "user" || executionMode !== "canonical_task_graph" || !nonBlank(rootTaskId)
    || !nonBlank(body.goal) || !nonBlank(body.clientMessageId) || !Array.isArray(body.content) || !validIntent(body.intent)) return null
  const intent = body.intent
  if (intent.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
    && Object.keys(body).every(key => ordinaryKeys.has(key)) && body.content.length > 0) return "ordinary_objective"
  if (intent.kind !== "interactive_discovery_shortlist" || intent.version !== 1 || !hasExactKeys(body, discoveryKeys)
    || body.content.length !== 1) return null
  const part = record(body.content[0])
  return part && hasExactKeys(part, ["type", "text"]) && part.type === "text" && part.text === body.goal
    ? "interactive_discovery" : null
}

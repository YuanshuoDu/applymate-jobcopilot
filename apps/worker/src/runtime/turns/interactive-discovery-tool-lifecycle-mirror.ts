import { isDeepStrictEqual } from "node:util"
import { sequence } from "./interactive-discovery-completed-tool-batch-causal-proof.js"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>

function object(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null
}

function exactKeys(value: Row | null, keys: readonly string[]): value is Row {
  if (!value || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false
  const actual = Reflect.ownKeys(value)
  return actual.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key))
    && keys.every(key => Object.getOwnPropertyDescriptor(value, key)?.enumerable === true)
}

function isCanonical(event: Row, canonical: Row): boolean {
  return event.id === canonical.id && event.type === canonical.type && event.itemId === canonical.itemId
    && event.idempotencyKey === canonical.idempotencyKey
}

function lifecycleDigest(event: Row, scope: Scope, callId: string, phase: "started" | "completed"): string | null {
  const idPrefix = "tool-lifecycle:turn:" + scope.rootTaskId + ":" + callId + ":" + phase + ":"
  const keyPrefix = "turn:" + scope.rootTaskId + ":tool-lifecycle:" + callId + ":" + phase + ":"
  if (typeof event.id !== "string" || !event.id.startsWith(idPrefix) || typeof event.idempotencyKey !== "string") return null
  const digest = event.id.slice(idPrefix.length)
  return /^[a-f0-9]{24}$/.test(digest) && event.idempotencyKey === keyPrefix + digest ? digest : null
}

function matchesMirror(
  event: Row,
  phase: "started" | "completed",
  scope: Scope,
  callId: string,
  toolName: string,
  expectedOutput: unknown,
): boolean {
  const type = phase === "started" ? "tool_call.started" : "tool_call.completed"
  if (!lifecycleDigest(event, scope, callId, phase) || event.type !== type || event.userId !== scope.userId
    || event.sessionId !== scope.sessionId || event.turnId !== scope.turnId || event.taskId !== scope.rootTaskId
    || event.actor !== "orchestrator" || event.itemId !== null || event.correlationId !== callId || event.causationId !== null) return false
  if (phase === "started") return event.payload === null
  const payload = object(event.payload)
  return exactKeys(payload, ["toolCallId", "toolName", "toolVersion", "status", "output", "errorCode"])
    && payload.toolCallId === callId && payload.toolName === toolName && payload.toolVersion === "1"
    && payload.status === "completed" && payload.errorCode === null && isDeepStrictEqual(payload.output, expectedOutput)
}

/** Match the durable ToolLifecycle pair to the exact canonical call and result chain. */
export function interactiveDiscoveryToolLifecycleMirrorsMatch(input: {
  readonly events: readonly Row[]
  readonly loadedItems: readonly Row[]
  readonly callItemId: string
  readonly scope: Scope
  readonly callId: string
  readonly toolName: string
  readonly expectedOutput: unknown
  readonly canonicalStartedEvent: Row
  readonly canonicalCompletedEvent: Row
  readonly callItemCompletedEvent: Row
}): boolean {
  const canonicalStarted = input.canonicalStartedEvent, canonicalCompleted = input.canonicalCompletedEvent
  const idPrefix = "tool-lifecycle:turn:" + input.scope.rootTaskId + ":" + input.callId + ":"
  const keyPrefix = "turn:" + input.scope.rootTaskId + ":tool-lifecycle:" + input.callId + ":"
  const calls = input.loadedItems.filter(item => item.type === "tool_call" && object(item.content)?.toolCallId === input.callId)
  if (calls.length !== 1 || calls[0]?.id !== input.callItemId) return false
  const mirrors = input.events.filter(event => typeof event.type === "string" && event.type.startsWith("tool_call.")
    && !isCanonical(event, canonicalStarted) && !isCanonical(event, canonicalCompleted)
    && (event.correlationId === input.callId || (typeof event.id === "string" && event.id.startsWith(idPrefix))
      || (typeof event.idempotencyKey === "string" && event.idempotencyKey.startsWith(keyPrefix))))
  const started = mirrors.filter(event => event.type === "tool_call.started")
  const completed = mirrors.filter(event => event.type === "tool_call.completed")
  if (mirrors.length !== 2 || started.length !== 1 || completed.length !== 1
    || !matchesMirror(started[0]!, "started", input.scope, input.callId, input.toolName, input.expectedOutput)
    || !matchesMirror(completed[0]!, "completed", input.scope, input.callId, input.toolName, input.expectedOutput)) return false
  const canonicalSequence = sequence(canonicalStarted.sequence), startSequence = sequence(started[0]!.sequence)
  const completedSequence = sequence(completed[0]!.sequence), itemCompletedSequence = sequence(input.callItemCompletedEvent.sequence)
  const canonicalCompletedSequence = sequence(canonicalCompleted.sequence)
  return !!canonicalSequence && !!startSequence && !!completedSequence && !!itemCompletedSequence && !!canonicalCompletedSequence
    && canonicalSequence < startSequence && startSequence < completedSequence && completedSequence < itemCompletedSequence
    && itemCompletedSequence < canonicalCompletedSequence
}

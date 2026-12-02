import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import type { ScheduledAutomationCriteria } from "../subagents/scheduled-automation-snapshot.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, parseRootTaskHistoryOrigin } from "./root-task-history-origin.js"
import { parseRootTaskHistoryChronologyXid8 } from "./root-task-history-chronology-witness.js"
import {
  isRootTaskHistoryEligibleCursor, isRootTaskHistoryEligibleSourceGeneration,
  type RootTaskHistoryEligibleCursor, type RootTaskHistoryEligibleSourceGeneration,
} from "./root-task-history-eligible-directory-generation.js"

const MAX_IDENTIFIER_BYTES = 256
export const ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE = 64
export type RootTaskHistoryEligibleScope = Readonly<{
  semanticsVersion: number; objectiveDigest: string; canonicalOrigin: string
  scheduledCriteria: ScheduledAutomationCriteria | null
}>
export type RootTaskHistoryEligibleInput = RootTaskHistoryEligibleScope & Readonly<{
  userId: string; sourceGeneration: RootTaskHistoryEligibleSourceGeneration
  currentSessionId: string; currentStartXid8: string; scopeKey: string
  afterCursor?: RootTaskHistoryEligibleCursor
}>
export type RootTaskHistoryEligibleCertifiedWindowInput = Omit<RootTaskHistoryEligibleInput, "sourceGeneration" | "semanticsVersion">

const SCOPE_SCHEMA = "agent-harness.v2.root-task-history-eligible-ordinary-scope.v1"
const OBJECTIVE_SCOPE_SCHEMA = "agent-harness.v2.root-task-history-eligible-explicit-objective-scope.v1"
export function safeError(): Error { return new Error("root_task_history_eligible_window_invalid") }
export function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value
    && !value.includes("\0") && Buffer.byteLength(value, "utf8") <= MAX_IDENTIFIER_BYTES
}
function scopeKeyShape(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) }
function normalizedList(value: unknown, minimum: number): readonly string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > 8) throw safeError()
  const entries: readonly unknown[] = value
  try {
    const keys = Reflect.ownKeys(entries)
    if (keys.length !== entries.length + 1 || keys.some(key => key !== "length"
      && (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= entries.length))) throw safeError()
  } catch { throw safeError() }
  const normalized: string[] = []
  for (const item of entries) {
    if (typeof item !== "string" || !item.trim() || item.includes("\0") || item.length > 160) throw safeError()
    normalized.push(item.trim())
  }
  return normalized
}
function normalizedCriteria(value: ScheduledAutomationCriteria | null): readonly [readonly string[], readonly string[], number] | null {
  if (value === null) return null
  try {
    if (!value || !Number.isInteger(value.minScore) || value.minScore < 0 || value.minScore > 100) throw safeError()
    return [normalizedList(value.targetRoles, 1), normalizedList(value.targetLocations, 0), value.minScore]
  } catch { throw safeError() }
}
/** Hashes the ordinary complete Objective digest, origin and normalized role/location/minScore criteria. */
export function rootTaskHistoryEligibleScopeKey(scope: RootTaskHistoryEligibleScope): string {
  const origin = text(scope.canonicalOrigin) ? parseRootTaskHistoryOrigin(scope.canonicalOrigin) : undefined
  const explicit = origin?.kind === "objective_task_graph_execution"
  const version = explicit ? EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION : OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
  if (!origin || scope.semanticsVersion !== version || !scopeKeyShape(scope.objectiveDigest)
    || (explicit && scope.scheduledCriteria !== null)) throw safeError()
  const criteria = normalizedCriteria(scope.scheduledCriteria)
  return createHash("sha256").update(JSON.stringify([explicit ? OBJECTIVE_SCOPE_SCHEMA : SCOPE_SCHEMA, version,
    scope.objectiveDigest, scope.canonicalOrigin, criteria])).digest("hex")
}
export function validateInput(input: RootTaskHistoryEligibleInput, limit: number): bigint {
  const start = parseRootTaskHistoryChronologyXid8(input.currentStartXid8)
  if (!text(input.userId) || !isRootTaskHistoryEligibleSourceGeneration(input.sourceGeneration)
    || !text(input.currentSessionId) || !scopeKeyShape(input.scopeKey) || !start
    || rootTaskHistoryEligibleScopeKey(input) !== input.scopeKey
    || !isRootTaskHistoryEligibleCursor(input.afterCursor, start, input.sourceGeneration)
    || !Number.isInteger(limit) || limit < 1 || limit > ROOT_TASK_HISTORY_ELIGIBLE_PAGE_SIZE) throw safeError()
  return start
}

const WINDOW_FACTS = ["userId", "currentSessionId", "currentStartXid8", "objectiveDigest", "canonicalOrigin", "scheduledCriteria", "scopeKey"]
const CURSOR_FACTS = ["sourceGeneration", "xid8", "turnId", "terminalEventId", "witnessEventId"]

function snapshotFacts<T extends object>(input: T, required: readonly string[], optional?: string): T {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw safeError()
  const snapshot = Object.create(null) as Record<string, unknown>
  const keys = Reflect.ownKeys(input)
  if (keys.length < required.length || keys.length > required.length + (optional ? 1 : 0)) throw safeError()
  for (const key of keys) {
    if (typeof key !== "string" || (!required.includes(key) && key !== optional)) throw safeError()
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (!field?.enumerable || !("value" in field)) throw safeError()
    snapshot[key] = field.value
  }
  if (!required.every(key => Object.hasOwn(snapshot, key))) throw safeError()
  return snapshot as T
}

/** Captures only canonical facts before the certificate lookup crosses an async boundary. */
export function snapshotCertifiedWindowFacts(input: RootTaskHistoryEligibleCertifiedWindowInput): RootTaskHistoryEligibleCertifiedWindowInput {
  const facts = snapshotFacts(input, WINDOW_FACTS, "afterCursor")
  const criteria = normalizedCriteria(facts.scheduledCriteria)
  return Object.freeze({ ...facts, scheduledCriteria: criteria && Object.freeze({
    targetRoles: Object.freeze(criteria[0]), targetLocations: Object.freeze(criteria[1]), minScore: criteria[2],
  }), ...(facts.afterCursor === undefined ? {} : { afterCursor: Object.freeze(snapshotFacts(facts.afterCursor, CURSOR_FACTS)) }) })
}

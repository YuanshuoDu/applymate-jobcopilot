import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { toRepositoryJson } from "../turns/turn-engine-output.js"
import { TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT } from "../subagents/task-graph-result-projection.js"
import type { ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import {
  parseRootTaskHistoryReportedOutputsFromGraph, type RootTaskHistoryReportedOutput,
} from "./root-task-history-result-counts.js"

type Outcome = ValidatedRootTaskHistoryOutcome
type BaseSnapshot = Readonly<{ id: string; payload: unknown }>
type CountEntry = Readonly<{
  outcomePosition: number
  nodeOrdinal: number
  role: RootTaskHistoryReportedOutput["role"]
  count: number
  resultStatus: RootTaskHistoryReportedOutput["resultStatus"]
}>
type Row = Record<string, unknown>

const SCHEMA = "agent-harness.v2.root-task-history-objective-reported-counts.v1"
const MAX_NODES = 8
const MAX_BYTES = 8 * 1024
const retainedCounts = new WeakMap<object, readonly (RootTaskHistoryReportedOutput | undefined)[]>()

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

export function rootTaskHistoryObjectiveCountsKey(snapshotEventId: string): string {
  return "root-task-history-objective-reported-counts:" + digest(snapshotEventId) + ":v1"
}

function baseBody(base: BaseSnapshot): string {
  // The v2 payload has already passed its codec. Sort every object as for the original outbox.
  return JSON.stringify(toRepositoryJson(base.payload))
}

function fits(body: string, payload: object): boolean {
  return Buffer.byteLength(body, "utf8") + Buffer.byteLength(JSON.stringify(payload), "utf8") <= MAX_BYTES
}

function countIsValid(value: unknown): value is number {
  // Each array entry needs at least one byte in the original bounded role result.
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT
}

function sameSource(retained: Outcome, source: Outcome): boolean {
  return source.sourceSessionDiffers === true && retained.sourceSessionDiffers === true
    && source.sourceTurnId === retained.sourceTurnId && source.sourceRootTaskId === retained.sourceRootTaskId
    && source.terminalSequence === retained.terminalSequence && source.terminalXid8 === retained.terminalXid8
    && source.terminalWitnessEventId === retained.terminalWitnessEventId && source.taskGraph.revision === retained.taskGraph.revision
}

function deriveEntries(retained: readonly Outcome[], captured: readonly Outcome[]): CountEntry[] {
  return retained.flatMap((outcome, outcomeIndex) => {
    const matches = captured.filter(source => sameSource(outcome, source))
    if (matches.length !== 1) return []
    const source = matches[0]!
    const reports = parseRootTaskHistoryReportedOutputsFromGraph(source.taskGraph)
    if (!reports) return []
    const ordinals = source.sourceNodeOrdinals ?? source.taskGraph.nodes.map((_, index) => index + 1)
    return outcome.taskGraph.nodes.flatMap((node, nodeIndex) => {
      const nodeOrdinal = outcome.sourceNodeOrdinals?.[nodeIndex]
      if (nodeOrdinal === undefined || node.status !== "completed") return []
      const report = reports[ordinals.indexOf(nodeOrdinal)]
      if (!report || report.role !== node.templateId) return []
      const count = report.role === "scout" ? report.candidateCount : report.findingCount
      return countIsValid(count)
        ? [{ outcomePosition: outcomeIndex + 1, nodeOrdinal, role: report.role, count, resultStatus: report.resultStatus }] : []
    })
  })
}

export function createRootTaskHistoryObjectiveCountsPayload(
  base: BaseSnapshot, retained: readonly Outcome[], captured: readonly Outcome[],
) {
  const entries = deriveEntries(retained, captured)
  if (entries.length === 0 || entries.length > MAX_NODES) return undefined
  const body = baseBody(base)
  const payload = { schemaVersion: SCHEMA, snapshotEventId: base.id, snapshotDigest: digest(body), entries }
  return fits(body, payload) ? payload : undefined
}

function exactRecord(value: unknown, keys: readonly string[]): Row | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null || Reflect.ownKeys(value).length !== keys.length) return undefined
  const record: Row = Object.create(null) as Row
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key)
    if (!property?.enumerable || !("value" in property)) return undefined
    record[key] = property.value
  }
  return record
}

function parseEntry(value: unknown, outcomes: readonly Outcome[]): CountEntry | undefined {
  const row = exactRecord(value, ["outcomePosition", "nodeOrdinal", "role", "count", "resultStatus"])
  if (!row || typeof row.outcomePosition !== "number" || !Number.isSafeInteger(row.outcomePosition) || row.outcomePosition < 1
    || typeof row.nodeOrdinal !== "number" || !Number.isSafeInteger(row.nodeOrdinal) || row.nodeOrdinal < 1
    || (row.role !== "scout" && row.role !== "analyst") || !countIsValid(row.count)
    || (row.resultStatus !== "completed" && row.resultStatus !== "partial")) return undefined
  const outcome = outcomes[row.outcomePosition - 1]
  const nodeIndex = outcome?.sourceNodeOrdinals?.indexOf(row.nodeOrdinal) ?? -1
  const node = outcome?.taskGraph.nodes[nodeIndex]
  if (outcome?.sourceSessionDiffers !== true || node?.templateId !== row.role || node.status !== "completed") return undefined
  return { outcomePosition: row.outcomePosition, nodeOrdinal: row.nodeOrdinal, role: row.role, count: row.count, resultStatus: row.resultStatus }
}

/** Validate first so the caller can corroborate the exact outbox before attaching provenance. */
export function readRootTaskHistoryObjectiveCounts(base: BaseSnapshot, outcomes: readonly Outcome[], payload: unknown) {
  const row = exactRecord(payload, ["schemaVersion", "snapshotEventId", "snapshotDigest", "entries"])
  if (row?.schemaVersion !== SCHEMA || row.snapshotEventId !== base.id || !Array.isArray(row.entries)
    || row.entries.length === 0 || row.entries.length > MAX_NODES || Reflect.ownKeys(row.entries).length !== row.entries.length + 1) return undefined
  const body = baseBody(base)
  if (row.snapshotDigest !== digest(body)) return undefined
  const byOutcome = new Map<number, Map<number, RootTaskHistoryReportedOutput>>()
  const entries: CountEntry[] = []
  for (let index = 0; index < row.entries.length; index++) {
    const property = Object.getOwnPropertyDescriptor(row.entries, String(index))
    const entry = property?.enumerable && "value" in property ? parseEntry(property.value, outcomes) : undefined
    if (!entry) return undefined
    entries.push(entry)
    const counts = byOutcome.get(entry.outcomePosition) ?? new Map<number, RootTaskHistoryReportedOutput>()
    if (counts.has(entry.nodeOrdinal)) return undefined
    counts.set(entry.nodeOrdinal, Object.freeze(entry.role === "scout"
      ? { role: entry.role, candidateCount: entry.count, resultStatus: entry.resultStatus }
      : { role: entry.role, findingCount: entry.count, resultStatus: entry.resultStatus }))
    byOutcome.set(entry.outcomePosition, counts)
  }
  const exactPayload = { schemaVersion: SCHEMA, snapshotEventId: base.id, snapshotDigest: row.snapshotDigest, entries }
  if (!fits(body, exactPayload)) return undefined
  return { payload: exactPayload, attach: () => attachCounts(outcomes, byOutcome) }
}

function attachCounts(outcomes: readonly Outcome[], byOutcome: ReadonlyMap<number, ReadonlyMap<number, RootTaskHistoryReportedOutput>>) {
  return outcomes.map((outcome, index) => {
    const counts = byOutcome.get(index + 1)
    if (!counts || !outcome.sourceNodeOrdinals) return outcome
    const sourceNodeOrdinals = Object.freeze([...outcome.sourceNodeOrdinals])
    const nodes = Object.freeze(outcome.taskGraph.nodes.map(node => Object.freeze({ ...node })))
    const bound = Object.freeze({ ...outcome, sourceNodeOrdinals, taskGraph: Object.freeze({ ...outcome.taskGraph, nodes }) })
    retainedCounts.set(bound, Object.freeze(sourceNodeOrdinals.map(ordinal => counts.get(ordinal))))
    return bound
  })
}

export function readRetainedRootTaskHistoryObjectiveCounts(
  outcome: unknown,
): readonly (RootTaskHistoryReportedOutput | undefined)[] | undefined {
  return outcome && typeof outcome === "object" ? retainedCounts.get(outcome) : undefined
}

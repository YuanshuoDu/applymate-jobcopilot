import { Buffer } from "node:buffer"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { parseRootTaskHistoryChronologyXid8 } from "./root-task-history-chronology-witness.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"

export type RootTaskHistoryEligibleVerifierRawCursor = Readonly<{
  lastSessionId: string | null
  activeSessionId: string | null
  activeTurnCreatedAt: string | null
  activeTurnId: string | null
}>
export type RootTaskHistoryEligibleVerifierCandidateCursor = Readonly<{
  scopeKey: string; xid8: string; turnId: string; terminalEventId: string; witnessEventId: string
}>
export type RootTaskHistoryEligibleVerifierRunCursor = Readonly<{
  scopeKey: string; sessionId: string; newestXid8: string; newestTurnId: string
  newestTerminalEventId: string; newestWitnessEventId: string
}>
export type RootTaskHistoryEligibleVerifierProgress = Readonly<{
  phase: "raw_to_candidate" | "candidate_to_source" | "run_integrity" | "scans_exhausted"
  rawCursor: RootTaskHistoryEligibleVerifierRawCursor | null
  candidateCursor: RootTaskHistoryEligibleVerifierCandidateCursor | null
  runCursor: RootTaskHistoryEligibleVerifierRunCursor | null
}>

function conflict(): TurnEngineError { return new TurnEngineError("persistence_conflict", "Root task history verifier cursor could not be verified.") }
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  try { return !!value && typeof value === "object" && !Array.isArray(value)
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => Reflect.ownKeys(value).includes(key)) }
  catch { return false }
}
function id(value: unknown): value is string {
  return isEligibleHistoryIdentifier(value) && Buffer.from(value, "utf8").toString("utf8") === value
}
function scopeKey(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) }
function xid8(value: unknown): value is string {
  return typeof value === "string" && parseRootTaskHistoryChronologyXid8(value) !== undefined
}
function timestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(value)) return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}
function raw(value: unknown): RootTaskHistoryEligibleVerifierRawCursor | null {
  if (value === null) return null
  if (!exact(value, ["lastSessionId", "activeSessionId", "activeTurnCreatedAt", "activeTurnId"])) throw conflict()
  const { lastSessionId, activeSessionId, activeTurnCreatedAt, activeTurnId } = value
  if ((lastSessionId !== null && !id(lastSessionId)) || (activeSessionId !== null && !id(activeSessionId))
    || ((activeTurnCreatedAt === null) !== (activeTurnId === null))
    || (activeTurnCreatedAt !== null && (!timestamp(activeTurnCreatedAt) || !id(activeTurnId)))
    || (activeSessionId === null && activeTurnCreatedAt !== null)
    || (lastSessionId !== null && activeSessionId !== null
      && Buffer.compare(Buffer.from(activeSessionId), Buffer.from(lastSessionId)) <= 0)) throw conflict()
  if (lastSessionId === null && activeSessionId === null && activeTurnCreatedAt === null && activeTurnId === null) throw conflict()
  return { lastSessionId: lastSessionId as string | null, activeSessionId: activeSessionId as string | null,
    activeTurnCreatedAt: activeTurnCreatedAt as string | null, activeTurnId: activeTurnId as string | null }
}
function candidate(value: unknown): RootTaskHistoryEligibleVerifierCandidateCursor | null {
  if (value === null) return null
  if (!exact(value, ["scopeKey", "xid8", "turnId", "terminalEventId", "witnessEventId"]) || !scopeKey(value.scopeKey)
    || !xid8(value.xid8) || !id(value.turnId) || !id(value.terminalEventId) || !id(value.witnessEventId)) throw conflict()
  return { scopeKey: value.scopeKey, xid8: value.xid8, turnId: value.turnId,
    terminalEventId: value.terminalEventId, witnessEventId: value.witnessEventId }
}
function run(value: unknown): RootTaskHistoryEligibleVerifierRunCursor | null {
  if (value === null) return null
  if (!exact(value, ["scopeKey", "sessionId", "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId"])
    || !scopeKey(value.scopeKey) || !id(value.sessionId) || !xid8(value.newestXid8)
    || !id(value.newestTurnId) || !id(value.newestTerminalEventId) || !id(value.newestWitnessEventId)) throw conflict()
  return { scopeKey: value.scopeKey, sessionId: value.sessionId, newestXid8: value.newestXid8,
    newestTurnId: value.newestTurnId, newestTerminalEventId: value.newestTerminalEventId,
    newestWitnessEventId: value.newestWitnessEventId }
}

export function parseRootTaskHistoryEligibleVerifierProgress(value: unknown): RootTaskHistoryEligibleVerifierProgress {
  const phases = ["raw_to_candidate", "candidate_to_source", "run_integrity", "scans_exhausted"] as const
  if (!exact(value, ["phase", "rawCursor", "candidateCursor", "runCursor"])
    || typeof value.phase !== "string" || !phases.includes(value.phase as typeof phases[number])) throw conflict()
  const parsed = { phase: value.phase as RootTaskHistoryEligibleVerifierProgress["phase"],
    rawCursor: raw(value.rawCursor), candidateCursor: candidate(value.candidateCursor), runCursor: run(value.runCursor) }
  if ((parsed.phase === "raw_to_candidate" && (parsed.candidateCursor !== null || parsed.runCursor !== null))
    || (parsed.phase === "candidate_to_source" && parsed.runCursor !== null)
    || (parsed.phase !== "raw_to_candidate" && parsed.rawCursor?.activeSessionId !== null
      && parsed.rawCursor?.activeSessionId !== undefined)) throw conflict()
  return parsed
}

function byteOrder(left: string, right: string): number { return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")) }
function tupleOrder(left: readonly string[], right: readonly string[], xidIndex: number): number {
  for (let index = 0; index < left.length; index++) {
    const compared = index === xidIndex ? (BigInt(left[index]!) < BigInt(right[index]!) ? -1 : BigInt(left[index]!) > BigInt(right[index]!) ? 1 : 0)
      : byteOrder(left[index]!, right[index]!)
    if (compared) return compared
  }
  return 0
}
function rawAdvances(a: RootTaskHistoryEligibleVerifierRawCursor | null, b: RootTaskHistoryEligibleVerifierRawCursor | null): boolean {
  if (!a) return b !== null
  if (!b) return false
  if (a.activeSessionId !== null) {
    if (b.lastSessionId === a.lastSessionId && b.activeSessionId === a.activeSessionId) {
      if (a.activeTurnCreatedAt === null) return b.activeTurnCreatedAt !== null
      return b.activeTurnCreatedAt !== null && tupleOrder(
        [a.activeTurnCreatedAt, a.activeTurnId!], [b.activeTurnCreatedAt, b.activeTurnId!], -1) < 0
    }
    return b.lastSessionId === a.activeSessionId && (b.activeSessionId === null
      || byteOrder(b.activeSessionId, a.activeSessionId) > 0)
  }
  if (a.lastSessionId === b.lastSessionId) return b.activeSessionId !== null
    && (a.lastSessionId === null || byteOrder(b.activeSessionId, a.lastSessionId) > 0)
  return b.lastSessionId !== null && (a.lastSessionId === null || byteOrder(b.lastSessionId, a.lastSessionId) > 0)
    && (b.activeSessionId === null || byteOrder(b.activeSessionId, b.lastSessionId) > 0)
}
function candidateAdvances(a: RootTaskHistoryEligibleVerifierCandidateCursor | null,
  b: RootTaskHistoryEligibleVerifierCandidateCursor | null): boolean {
  if (!a) return b !== null
  if (!b) return false
  return JSON.stringify(a) !== JSON.stringify(b)
}
function runAdvances(a: RootTaskHistoryEligibleVerifierRunCursor | null, b: RootTaskHistoryEligibleVerifierRunCursor | null): boolean {
  if (!a) return b !== null
  if (!b) return false
  return JSON.stringify(a) !== JSON.stringify(b)
}
export function sameRootTaskHistoryEligibleVerifierProgress(a: RootTaskHistoryEligibleVerifierProgress,
  b: RootTaskHistoryEligibleVerifierProgress): boolean {
  return a.phase === b.phase && JSON.stringify([a.rawCursor, a.candidateCursor, a.runCursor])
    === JSON.stringify([b.rawCursor, b.candidateCursor, b.runCursor])
}

export function rootTaskHistoryEligibleVerifierProgressAdvances(
  current: RootTaskHistoryEligibleVerifierProgress, next: RootTaskHistoryEligibleVerifierProgress,
): boolean {
  const order = ["raw_to_candidate", "candidate_to_source", "run_integrity", "scans_exhausted"]
  const from = order.indexOf(current.phase), to = order.indexOf(next.phase)
  if (to === from + 1) return (current.phase !== "raw_to_candidate" || current.rawCursor?.activeSessionId == null)
    && sameRootTaskHistoryEligibleVerifierProgress({ ...current, phase: next.phase }, next)
  if (to !== from) return false
  if (current.phase === "raw_to_candidate") return current.candidateCursor === null && next.candidateCursor === null
    && current.runCursor === null && next.runCursor === null && rawAdvances(current.rawCursor, next.rawCursor)
  if (current.phase === "candidate_to_source") return current.runCursor === null && next.runCursor === null
    && sameRootTaskHistoryEligibleVerifierProgress({ ...current, candidateCursor: next.candidateCursor }, next)
    && candidateAdvances(current.candidateCursor, next.candidateCursor)
  if (current.phase === "run_integrity") return sameRootTaskHistoryEligibleVerifierProgress({ ...current, runCursor: next.runCursor }, next)
    && runAdvances(current.runCursor, next.runCursor)
  return false
}

export function rootTaskHistoryEligibleVerifierProgressColumns(p: RootTaskHistoryEligibleVerifierProgress): unknown[] {
  const r = p.rawCursor, c = p.candidateCursor, runCursor = p.runCursor
  return [p.phase, r?.lastSessionId ?? null, r?.activeSessionId ?? null, r?.activeTurnCreatedAt ?? null, r?.activeTurnId ?? null,
    c?.scopeKey ?? null, c?.xid8 ?? null, c?.turnId ?? null, c?.terminalEventId ?? null, c?.witnessEventId ?? null,
    runCursor?.scopeKey ?? null, runCursor?.sessionId ?? null, runCursor?.newestXid8 ?? null,
    runCursor?.newestTurnId ?? null, runCursor?.newestTerminalEventId ?? null, runCursor?.newestWitnessEventId ?? null]
}

export function rootTaskHistoryEligibleVerifierProgressFromColumns(row: Record<string, unknown>): RootTaskHistoryEligibleVerifierProgress {
  const c = [row.candidateScopeKey, row.candidateXid8, row.candidateTurnId, row.candidateTerminalEventId, row.candidateWitnessEventId]
  const r = [row.runScopeKey, row.runSessionId, row.runNewestXid8, row.runNewestTurnId, row.runNewestTerminalEventId, row.runNewestWitnessEventId]
  if ((row.rawActiveTurnCreatedAt === null) !== (row.rawActiveTurnId === null)
    || (row.rawActiveSessionId === null && (row.rawActiveTurnCreatedAt !== null || row.rawActiveTurnId !== null))) throw conflict()
  if (c.some(value => value === null) !== c.every(value => value === null)
    || r.some(value => value === null) !== r.every(value => value === null)) throw conflict()
  return parseRootTaskHistoryEligibleVerifierProgress({ phase: row.phase,
    rawCursor: row.rawLastSessionId === null && row.rawActiveSessionId === null ? null : {
      lastSessionId: row.rawLastSessionId, activeSessionId: row.rawActiveSessionId,
      activeTurnCreatedAt: row.rawActiveTurnCreatedAt, activeTurnId: row.rawActiveTurnId,
    },
    candidateCursor: c.every(value => value === null) ? null : { scopeKey: c[0], xid8: c[1], turnId: c[2], terminalEventId: c[3], witnessEventId: c[4] },
    runCursor: r.every(value => value === null) ? null : { scopeKey: r[0], sessionId: r[1], newestXid8: r[2],
      newestTurnId: r[3], newestTerminalEventId: r[4], newestWitnessEventId: r[5] },
  })
}

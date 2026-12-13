import { Buffer } from "node:buffer"
import { parseRootTaskHistoryChronologyXid8 } from "./root-task-history-chronology-witness.js"

export type RootTaskHistoryEligibleSourceGeneration = string
export type RootTaskHistoryEligibleCursor = Readonly<{
  sourceGeneration: RootTaskHistoryEligibleSourceGeneration
  xid8: string; turnId: string; terminalEventId: string; witnessEventId: string
}>
export type RootTaskHistoryEligibleCandidate = Readonly<{
  sourceGeneration: RootTaskHistoryEligibleSourceGeneration
  userId: string; sessionId: string; turnId: string; rootTaskId: string
  terminalEventId: string; witnessEventId: string; xid8: string
}>

export const ROOT_TASK_HISTORY_ELIGIBLE_INITIAL_GENERATION = "1"
const MAX_SOURCE_GENERATION = 9223372036854775807n
const MAX_IDENTIFIER_BYTES = 256

/** PostgreSQL BIGINT generation values stay canonical and lossless across JS boundaries. */
export function isRootTaskHistoryEligibleSourceGeneration(value: unknown): value is RootTaskHistoryEligibleSourceGeneration {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value)
    && BigInt(value) <= MAX_SOURCE_GENERATION
}

export function isRootTaskHistoryEligibleCursor(value: RootTaskHistoryEligibleCursor | undefined, start: bigint,
  sourceGeneration: string): boolean {
  return value === undefined || (isRootTaskHistoryEligibleSourceGeneration(sourceGeneration)
    && isRootTaskHistoryEligibleSourceGeneration(value.sourceGeneration) && value.sourceGeneration === sourceGeneration
    && parseRootTaskHistoryChronologyXid8(value.xid8) !== undefined && BigInt(value.xid8) < start
    && [value.turnId, value.terminalEventId, value.witnessEventId].every(item => typeof item === "string"
      && item.length > 0 && item.trim() === item && !item.includes("\0") && Buffer.byteLength(item, "utf8") <= MAX_IDENTIFIER_BYTES))
}

export function compareRootTaskHistoryEligibleCursors(left: RootTaskHistoryEligibleCursor,
  right: RootTaskHistoryEligibleCursor): number {
  const xid = BigInt(left.xid8), other = BigInt(right.xid8)
  if (xid !== other) return xid < other ? -1 : 1
  for (const [a, b] of [[left.turnId, right.turnId], [left.terminalEventId, right.terminalEventId], [left.witnessEventId, right.witnessEventId]]) {
    const order = Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
    if (order) return order
  }
  return 0
}

export function rootTaskHistoryEligibleCursorOf(candidate: RootTaskHistoryEligibleCandidate): RootTaskHistoryEligibleCursor {
  return { sourceGeneration: candidate.sourceGeneration, xid8: candidate.xid8, turnId: candidate.turnId,
    terminalEventId: candidate.terminalEventId, witnessEventId: candidate.witnessEventId }
}

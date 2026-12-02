type Row = Record<string, unknown>

export type ApprovedFillReceiptLineageExpected = Readonly<{
  sessionId: string; turnId: string; applicationTaskId: string; approvalId: string; waitItemId: string
  toolCallId: string; currentRevision: number; currentScopeHash: string; nextTurnRevision: number
}>

/** Verifies issuance → latest rotation → user resolution from rows read in the caller's owned transaction.
 * Callers supply bounded issuance/resolution candidates and only the unfiltered latest rotation candidate. */
export function matchesApprovedFillReceiptLineage(input: Readonly<{
  initialCandidates: readonly unknown[]; latestRotationCandidates: readonly unknown[]; resolvedCandidates: readonly unknown[]
  expected: ApprovedFillReceiptLineageExpected
}>): boolean {
  const { initialCandidates, latestRotationCandidates, resolvedCandidates, expected } = input
  if (initialCandidates.length !== 1 || latestRotationCandidates.length > 1 || resolvedCandidates.length !== 1
    || !Number.isSafeInteger(expected.currentRevision) || expected.currentRevision < 0
    || !Number.isSafeInteger(expected.nextTurnRevision) || expected.nextTurnRevision < 0 || !isHash(expected.currentScopeHash)) return false
  const initial = event(initialCandidates[0]), rotation = event(latestRotationCandidates[0]), resolved = event(resolvedCandidates[0])
  const issued = approvalEvent(initial, expected, false), resolvedSequence = resolvedEvent(resolved, expected)
  if (!issued || resolvedSequence === null || issued.sequence >= resolvedSequence) return false
  if (latestRotationCandidates.length === 0) return issued.hash === expected.currentScopeHash && initial?.id !== resolved?.id
  if (!rotation) return false
  const rotated = approvalEvent(rotation, expected, true)
  return !!rotated && rotated.hash !== issued.hash && rotated.hash === expected.currentScopeHash
    && issued.sequence < rotated.sequence && rotated.sequence < resolvedSequence
    && initial?.id !== rotation.id && rotation.id !== resolved?.id && initial?.id !== resolved?.id
}

function approvalEvent(row: Row | null, expected: ApprovedFillReceiptLineageExpected, rotated: boolean): { hash: string; sequence: bigint } | null {
  const payload = record(row?.payload), sequence = parseSequence(row?.sequence)
  const type = rotated ? "approval.receipt_rotated" : "approval.requested"
  const actor = rotated ? "system" : "orchestrator"
  const keys = rotated ? ["approvalId", "revision", "scopeHash"] : ["action", "approvalId", "revision", "scopeHash"]
  const hash = payload?.scopeHash
  const key = rotated ? "approval:" + expected.approvalId + ":receipt-rotated:" + String(hash)
    : "approval:" + expected.approvalId + ":requested"
  if (!row || !validId(row.id) || !sequence || row.sessionId !== expected.sessionId || row.turnId !== expected.turnId
    || row.taskId !== expected.applicationTaskId || row.type !== type || row.actor !== actor
    || row.correlationId !== expected.approvalId || row.causationId !== null || row.itemId !== (rotated ? expected.waitItemId : null)
    || row.idempotencyKey !== key || !exactKeys(payload, keys)
    || payload?.approvalId !== (rotated ? "[REDACTED]" : expected.approvalId)
    || payload?.revision !== expected.currentRevision || !isHash(hash)
    || (!rotated && payload?.action !== "submit_application")) return null
  return { hash, sequence }
}

function resolvedEvent(row: Row | null, expected: ApprovedFillReceiptLineageExpected): bigint | null {
  const sequence = parseSequence(row?.sequence), payload = record(row?.payload)
  if (!row || !validId(row.id) || !sequence || row.sessionId !== expected.sessionId || row.turnId !== expected.turnId
    || row.taskId !== expected.applicationTaskId || row.type !== "approval.resolved" || row.actor !== "user"
    || row.correlationId !== expected.approvalId || row.causationId !== expected.waitItemId || row.itemId !== expected.waitItemId
    || typeof row.idempotencyKey !== "string" || !row.idempotencyKey.startsWith("agent-wait-command:")
    || !exactKeys(payload, ["answerAvailable", "itemId", "nextTurnRevision", "status", "toolCallId", "turnId", "waitId", "waitKind"])
    || payload?.waitKind !== "approval" || payload.waitId !== expected.approvalId || payload.itemId !== expected.waitItemId
    || payload.turnId !== expected.turnId || payload.toolCallId !== expected.toolCallId || payload.status !== "approved"
    || payload.answerAvailable !== false || payload.nextTurnRevision !== expected.nextTurnRevision) return null
  return sequence
}

function event(value: unknown): Row | null { return record(value) }
function record(value: unknown): Row | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null }
function exactKeys(value: Row | null, keys: string[]): boolean {
  return !!value && Object.keys(value).sort().join(",") === keys.slice().sort().join(",")
}
function parseSequence(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^[1-9]\d{0,18}$/.test(value)) return null
  try { const parsed = BigInt(value); return parsed <= 9_223_372_036_854_775_807n ? parsed : null } catch { return null }
}
function validId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.trim() === value }
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }

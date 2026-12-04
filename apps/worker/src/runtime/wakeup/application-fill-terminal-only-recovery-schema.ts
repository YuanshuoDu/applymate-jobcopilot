export const APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA = "agent-harness.v2.reviewed-fill-terminal-only-recovery.v1"
export const APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC = "agent.reviewed-fill.terminal-only-recovery.v1"
const MAX_INT = 2_147_483_647
const ID_FIELDS = ["userId", "sessionId", "fillTurnId", "rootTaskId", "receiptId", "receiptDigest", "applicationTaskId",
  "approvalId", "wakeEventId", "wakeOutboxId", "dispatchId", "dispatchOwnerId"] as const
const FIELDS = [...ID_FIELDS, "schemaVersion", "state", "dispatchGeneration", "leaseOwnerId", "turnLeaseVersion", "turnRevision",
  "recoveredLeaseVersion", "recoveredTurnRevision"]
const ROW_FIELDS = ["id", "topic", "aggregateId", "idempotencyKey", "payload"]

export type ApplicationFillTerminalOnlyRecovery = Readonly<{
  schemaVersion: typeof APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA
  state: "armed" | "claimed" | "recovery_pending" | "consumed"
  userId: string; sessionId: string; fillTurnId: string; rootTaskId: string; receiptId: string; receiptDigest: string
  applicationTaskId: string; approvalId: string; wakeEventId: string; wakeOutboxId: string; dispatchId: string
  dispatchOwnerId: string; dispatchGeneration: number; leaseOwnerId: string | null; turnLeaseVersion: number; turnRevision: number
  recoveredLeaseVersion: number | null; recoveredTurnRevision: number | null
}>

type Row = Record<string, unknown>

export function applicationFillTerminalOnlyRecoveryKey(fillTurnId: string): string {
  return `reviewed-fill-terminal-only-recovery:${fillTurnId}`
}

export function applicationFillTerminalOnlyRecoveryRowIdentity(value: Pick<ApplicationFillTerminalOnlyRecovery, "sessionId" | "fillTurnId">) {
  const idempotencyKey = applicationFillTerminalOnlyRecoveryKey(value.fillTurnId)
  return { id: `agent-${idempotencyKey}`, topic: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC,
    aggregateId: value.sessionId, idempotencyKey }
}

export function isApplicationFillTerminalOnlyRecoveryId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function exactRecord(value: unknown, fields: readonly string[]): Row | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      || Reflect.ownKeys(value).length !== fields.length) return null
    const result: Row = {}
    for (const field of fields) {
      const property = Object.getOwnPropertyDescriptor(value, field)
      if (!property?.enumerable || !("value" in property)) return null
      result[field] = property.value
    }
    return result
  } catch { return null }
}

function validCounter(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= MAX_INT
}

export function parseApplicationFillTerminalOnlyRecoveryRow(value: unknown): ApplicationFillTerminalOnlyRecovery | null {
  const row = exactRecord(value, ROW_FIELDS)
  const payload = exactRecord(row?.payload, FIELDS)
  if (!row || !payload || payload.schemaVersion !== APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA
    || !ID_FIELDS.every(field => isApplicationFillTerminalOnlyRecoveryId(payload[field]))
    || !/^[a-f0-9]{64}$/.test(String(payload.receiptDigest)) || !validCounter(payload.dispatchGeneration, 0)
    || !validCounter(payload.turnLeaseVersion, 1) || !validCounter(payload.turnRevision, 1)
    || !["armed", "claimed", "recovery_pending", "consumed"].includes(String(payload.state))) return null
  const state = payload.state
  const ownerValid = payload.leaseOwnerId === null || isApplicationFillTerminalOnlyRecoveryId(payload.leaseOwnerId)
  const recoveryValid = state === "recovery_pending"
    ? validCounter(payload.recoveredLeaseVersion, 2) && payload.recoveredLeaseVersion === Number(payload.turnLeaseVersion) + 1
      && validCounter(payload.recoveredTurnRevision, 2) && payload.recoveredTurnRevision === Number(payload.turnRevision) + 1
    : payload.recoveredLeaseVersion === null && payload.recoveredTurnRevision === null
  if (!ownerValid || !recoveryValid || (state === "armed" && payload.leaseOwnerId !== null)
    || ((state === "claimed" || state === "recovery_pending" || state === "consumed") && !isApplicationFillTerminalOnlyRecoveryId(payload.leaseOwnerId))) return null
  const recovery = payload as ApplicationFillTerminalOnlyRecovery
  const expected = applicationFillTerminalOnlyRecoveryRowIdentity(recovery)
  return row.id === expected.id && row.topic === expected.topic && row.aggregateId === expected.aggregateId
    && row.idempotencyKey === expected.idempotencyKey ? Object.freeze(recovery) : null
}

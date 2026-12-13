export const APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_TOPIC = "agent.reviewed-fill.terminal-only-resume.v1"
export const APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA = "agent-harness.v2.reviewed-fill-terminal-only-receipt.v1"

const ID_FIELDS = ["userId", "sessionId", "fillTurnId", "rootTaskId", "applicationTaskId", "jobId", "approvalId",
  "fillerTaskId", "decisionEventId", "wakeEventId", "wakeOutboxId", "dispatchId"] as const
const PAYLOAD_FIELDS = ["schemaVersion", ...ID_FIELDS, "fillerAttemptCount", "priorLeaseVersion",
  "constraintHash", "approvedTurnRevision", "dispatchGeneration"]
const ROW_FIELDS = ["id", "topic", "aggregateId", "idempotencyKey", "payload"]
const MAX_INT = 2_147_483_647

export type ApplicationFillTerminalOnlyReceipt = Readonly<Record<typeof ID_FIELDS[number], string> & {
  schemaVersion: typeof APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA
  fillerAttemptCount: number
  priorLeaseVersion: number
  constraintHash: string
  approvedTurnRevision: number
  dispatchGeneration: number
}>

export function applicationFillTerminalOnlyReceiptKey(fillTurnId: string): string {
  return `reviewed-fill-terminal-only:${fillTurnId}`
}

export function applicationFillTerminalOnlyReceiptIdentity(input: Pick<ApplicationFillTerminalOnlyReceipt, "sessionId" | "fillTurnId">) {
  const idempotencyKey = applicationFillTerminalOnlyReceiptKey(input.fillTurnId)
  return { id: `agent-${idempotencyKey}`, topic: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_TOPIC,
    aggregateId: input.sessionId, idempotencyKey }
}

function exactRecord(value: unknown, fields: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null || Reflect.ownKeys(value).length !== fields.length) return null
    const output: Record<string, unknown> = {}
    for (const field of fields) {
      const property = Object.getOwnPropertyDescriptor(value, field)
      if (!property?.enumerable || !("value" in property)) return null
      output[field] = property.value
    }
    return output
  } catch {
    return null
  }
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function counter(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
}

/** Rebind a closed private receipt to its exact outbox identity. Select only these five row fields. */
export function parseApplicationFillTerminalOnlyReceiptRow(value: unknown): ApplicationFillTerminalOnlyReceipt | null {
  const row = exactRecord(value, ROW_FIELDS)
  const payload = exactRecord(row?.payload, PAYLOAD_FIELDS)
  if (!row || !payload || payload.schemaVersion !== APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA
    || !ID_FIELDS.every(field => id(payload[field]))
    || payload.approvalId !== `application-fill:${payload.applicationTaskId}:${payload.fillTurnId}`
    || payload.decisionEventId === payload.wakeEventId || payload.wakeOutboxId === payload.dispatchId
    || typeof payload.constraintHash !== "string" || !/^[a-f0-9]{64}$/.test(payload.constraintHash)
    || !counter(payload.fillerAttemptCount, 1, MAX_INT) || !counter(payload.priorLeaseVersion, 1, MAX_INT - 1)
    || !counter(payload.approvedTurnRevision, 2, MAX_INT - 2) || !counter(payload.dispatchGeneration, 0, MAX_INT - 1)) return null
  const receipt = payload as ApplicationFillTerminalOnlyReceipt
  const expected = applicationFillTerminalOnlyReceiptIdentity(receipt)
  return row.id === expected.id && row.topic === expected.topic && row.aggregateId === expected.aggregateId
    && row.idempotencyKey === expected.idempotencyKey ? Object.freeze(receipt) : null
}

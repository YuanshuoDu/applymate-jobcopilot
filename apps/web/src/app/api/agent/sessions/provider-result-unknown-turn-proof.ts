import type { Prisma } from "@prisma/client"

const ERROR_CODE = "provider_result_unknown"
const RECEIPT_TYPE = "agent.plan.provider_result_unknown_receipt"
const RECEIPT_SCHEMA = "agent-harness.v2.provider-result-unknown.v1"
const CONTEXT_TOPIC = "agent.private.step-context-binding.v1"

type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string }>
type Target = Readonly<{ turnId: string; rootTaskId: string; leaseVersion: number }>
type Receipt = Scope & Readonly<{ agendaEventId: string; contextDigest: string; terminalOwnerId: string; terminalLeaseVersion: number }>
type EventRow = Readonly<{ id: string; sessionId: string; turnId: string; taskId: string | null; itemId: string | null;
  type: string; actor: string; correlationId: string; causationId: string | null; idempotencyKey: string | null; payload: unknown }>
type ContextRow = Readonly<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown;
  publishedAt: Date | null; attemptCount: number; lastError: string | null }>
type StepRow = Readonly<{ id: string; sessionId: string; turnId: string; taskId: string; status: string; errorCode: string | null;
  attempt: number; completedAt: Date | null; finishReason: string | null; providerResponseId: string | null; providerConversationId: string | null }>

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join("\0") === [...keys].sort().join("\0")
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}

function parseReceipt(event: EventRow, scope: Scope, leaseVersion: number): Receipt | null {
  const payload = record(event.payload), prefix = `turn:${scope.turnId}:event:`
  const fields = ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "terminalOwnerId",
    "terminalLeaseVersion", "agendaEventId", "contextDigest", "modelStartedEventId", "modelFailedEventId", "usage"]
  if (!payload || !exact(payload, fields) || payload.schemaVersion !== RECEIPT_SCHEMA || payload.userId !== scope.userId
    || payload.sessionId !== scope.sessionId || payload.turnId !== scope.turnId || payload.rootTaskId !== scope.rootTaskId
    || payload.stepId !== scope.stepId || !text(payload.terminalOwnerId) || !Number.isSafeInteger(payload.terminalLeaseVersion)
    || payload.terminalLeaseVersion !== leaseVersion || leaseVersion < 1 || !text(payload.agendaEventId) || typeof payload.contextDigest !== "string"
    || !/^[a-f0-9]{64}$/.test(payload.contextDigest) || !text(payload.modelStartedEventId)
    || (payload.modelFailedEventId !== null && !text(payload.modelFailedEventId)) || payload.usage !== "unknown"
    || event.id !== `${prefix}provider-result-unknown:${scope.stepId}` || event.type !== RECEIPT_TYPE || event.actor !== "orchestrator"
    || event.sessionId !== scope.sessionId || event.turnId !== scope.turnId || event.taskId !== scope.rootTaskId || event.itemId !== null
    || event.correlationId !== scope.stepId || event.causationId !== `${prefix}turn-failed:${ERROR_CODE}`
    || event.idempotencyKey !== `${prefix}provider-result-unknown:${scope.stepId}`) return null
  return { ...scope, agendaEventId: payload.agendaEventId, contextDigest: payload.contextDigest,
    terminalOwnerId: payload.terminalOwnerId,
    terminalLeaseVersion: payload.terminalLeaseVersion as number }
}

function matchesContext(row: ContextRow, receipt: Receipt): boolean {
  const payload = record(row.payload)
  const contextLeaseVersion = Number(payload?.leaseVersion)
  // Recovery may terminalize an agenda created under an earlier Worker lease.
  return !!payload && exact(payload, ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "agendaEventId", "digest", "ownerId", "leaseVersion"])
    && row.id === `agent-outbox-step-context:${receipt.agendaEventId}` && row.topic === CONTEXT_TOPIC
    && row.aggregateId === receipt.sessionId && row.idempotencyKey === `agent-step-context-binding:v1:${receipt.agendaEventId}`
    && row.publishedAt === null && row.attemptCount === 0 && row.lastError === null
    && payload.schemaVersion === "agent-harness.step-context-binding.v1" && payload.userId === receipt.userId
    && payload.sessionId === receipt.sessionId && payload.turnId === receipt.turnId && payload.rootTaskId === receipt.rootTaskId
    && payload.stepId === receipt.stepId && payload.agendaEventId === receipt.agendaEventId && payload.digest === receipt.contextDigest
    && text(payload.ownerId) && Number.isSafeInteger(payload.leaseVersion) && contextLeaseVersion >= 1
    && contextLeaseVersion <= receipt.terminalLeaseVersion
    && (contextLeaseVersion < receipt.terminalLeaseVersion || payload.ownerId === receipt.terminalOwnerId)
}

/** Projects only a unique terminal receipt with its original private context binding. */
export async function readProviderResultUnknownTurnIds(tx: Prisma.TransactionClient, input: {
  userId: string; sessionId: string; targets: readonly Target[]
}): Promise<Set<string>> {
  const { userId, sessionId, targets } = input
  if (!targets.length || new Set(targets.map(target => JSON.stringify([target.turnId, target.rootTaskId]))).size !== targets.length) return new Set()
  if (targets.some(target => !Number.isSafeInteger(target.leaseVersion) || target.leaseVersion < 1)) return new Set()
  const steps = await tx.agentStep.findMany({
    where: { OR: targets.map(target => ({ sessionId, turnId: target.turnId, taskId: target.rootTaskId })), errorCode: ERROR_CODE },
    select: { id: true, sessionId: true, turnId: true, taskId: true, status: true, errorCode: true, attempt: true,
      completedAt: true, finishReason: true, providerResponseId: true, providerConversationId: true },
    orderBy: [{ sessionId: "asc" }, { turnId: "asc" }, { taskId: "asc" }, { id: "asc" }], take: targets.length * 2 + 1,
  })
  if (steps.length >= targets.length * 2 + 1) return new Set()
  const candidates = targets.flatMap(target => {
    const matches = steps.filter(step => step.sessionId === sessionId && step.turnId === target.turnId && step.taskId === target.rootTaskId)
    const step = matches[0] as StepRow | undefined
    return matches.length === 1 && step?.status === "failed" && step.errorCode === ERROR_CODE && step.completedAt
      && step.attempt === 1 && step.finishReason === null && step.providerResponseId === null && step.providerConversationId === null
      ? [{ ...target, stepId: step.id }] : []
  })
  if (!candidates.length) return new Set()
  const events = await tx.agentEvent.findMany({
    where: { OR: candidates.map(target => ({ sessionId, turnId: target.turnId, taskId: target.rootTaskId })), type: RECEIPT_TYPE },
    select: { id: true, sessionId: true, turnId: true, taskId: true, itemId: true, type: true, actor: true, correlationId: true,
      causationId: true, idempotencyKey: true, payload: true },
    orderBy: [{ sessionId: "asc" }, { turnId: "asc" }, { taskId: "asc" }, { id: "asc" }], take: candidates.length * 2 + 1,
  })
  if (events.length >= candidates.length * 2 + 1) return new Set()
  const receipts = candidates.flatMap(target => {
    const matches = events.filter(event => event.sessionId === sessionId && event.turnId === target.turnId && event.taskId === target.rootTaskId)
    if (matches.length !== 1) return []
    const receipt = parseReceipt(matches[0] as EventRow, { userId, sessionId, turnId: target.turnId,
      rootTaskId: target.rootTaskId, stepId: target.stepId }, target.leaseVersion)
    return receipt ? [{ turnId: target.turnId, receipt }] : []
  })
  if (!receipts.length) return new Set()
  const contexts = await tx.agentOutbox.findMany({
    where: { OR: receipts.flatMap(({ receipt }) => [
      { id: `agent-outbox-step-context:${receipt.agendaEventId}` },
      { idempotencyKey: `agent-step-context-binding:v1:${receipt.agendaEventId}` },
    ]) },
    select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true, publishedAt: true, attemptCount: true, lastError: true },
    orderBy: [{ id: "asc" }], take: receipts.length * 2 + 1,
  })
  if (contexts.length >= receipts.length * 2 + 1) return new Set()
  return new Set(receipts.filter(({ receipt }) => {
    const rows = contexts.filter(row => row.id === `agent-outbox-step-context:${receipt.agendaEventId}`
      || row.idempotencyKey === `agent-step-context-binding:v1:${receipt.agendaEventId}`)
    return rows.length === 1 && matchesContext(rows[0] as ContextRow, receipt)
  }).map(({ turnId }) => turnId))
}

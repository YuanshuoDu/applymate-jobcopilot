import { AGENT_STREAM_SCHEMA_VERSION } from '@jobcopilot/agent-protocol'
import { redactSensitiveText } from '@jobcopilot/shared'

export interface AcceptedChildFollowUpIdentity {
  sessionId: string
  turnId: string
  itemId: string | null
  taskId: string | null
  actor?: string
  correlationId?: string
}

export function isRejectedChildFollowUpCandidate(eventType: string, payload: unknown, identity: AcceptedChildFollowUpIdentity): boolean {
  if (eventType !== 'input.accepted' || !isRecord(payload)) return false
  const item = isRecord(payload.item) ? payload.item : null
  return identity.taskId !== null || (typeof item?.taskId === 'string' && item.taskId.length > 0)
}

export function projectAcceptedChildFollowUp(eventType: string, payload: unknown, identity: AcceptedChildFollowUpIdentity): Record<string, unknown> | null {
  if (eventType !== 'input.accepted' || identity.actor !== 'user' || identity.correlationId !== identity.turnId || !identity.itemId || !identity.taskId || !isRecord(payload)
    || Object.keys(payload).sort().join(',') !== 'clientMessageId,delivery,disposition,item,messageId,source,targetAttemptCount'
    || typeof payload.clientMessageId !== 'string' || payload.clientMessageId.trim().length === 0 || typeof payload.messageId !== 'string'
    || payload.messageId.trim().length === 0 || payload.source !== 'user' || payload.delivery !== 'follow_up' || payload.disposition !== 'queued_follow_up'
    || typeof payload.targetAttemptCount !== 'number' || !Number.isSafeInteger(payload.targetAttemptCount) || payload.targetAttemptCount < 1) return null
  const item = isRecord(payload.item) ? payload.item : null
  if (!item || Object.keys(item).sort().join(',') !== 'completedAt,content,createdAt,id,phase,revision,schemaVersion,sessionId,startedAt,status,stepId,taskId,turnId,type,updatedAt'
    || item.schemaVersion !== AGENT_STREAM_SCHEMA_VERSION || item.id !== identity.itemId || item.sessionId !== identity.sessionId
    || item.turnId !== identity.turnId || item.taskId !== identity.taskId || item.stepId !== null || item.type !== 'user_message'
    || item.status !== 'completed' || item.phase !== 'commentary' || typeof item.revision !== 'number'
    || !Number.isSafeInteger(item.revision) || item.revision < 0
    || !isNullableCanonicalTimestamp(item.startedAt) || !isNullableCanonicalTimestamp(item.completedAt)
    || !isCanonicalTimestamp(item.createdAt) || !isCanonicalTimestamp(item.updatedAt)) return null
  const content = isRecord(item.content) ? item.content : null, parts = content && Array.isArray(content.parts) ? content.parts : null
  const part = parts?.length === 1 ? parts[0] : null
  if (!content || Object.keys(content).join(',') !== 'parts' || !isRecord(part) || Object.keys(part).sort().join(',') !== 'text,type'
    || part.type !== 'text' || typeof part.text !== 'string' || part.text.trim().length === 0 || part.text.length > 20_000) return null
  return {
    source: 'user', delivery: 'follow_up', disposition: 'queued_follow_up', targetAttemptCount: payload.targetAttemptCount,
    item: {
      schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: identity.itemId, sessionId: identity.sessionId,
      turnId: identity.turnId, stepId: null, taskId: identity.taskId, type: 'user_message', status: 'completed',
      phase: 'commentary', revision: item.revision,
      startedAt: item.startedAt, completedAt: item.completedAt, createdAt: item.createdAt, updatedAt: item.updatedAt,
      content: { parts: [{ type: 'text', text: redactSensitiveText(part.text) }] },
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}

function isNullableCanonicalTimestamp(value: unknown): value is string | null {
  return value === null || isCanonicalTimestamp(value)
}

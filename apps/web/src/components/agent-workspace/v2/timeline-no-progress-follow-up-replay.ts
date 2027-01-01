import { appendTimelineEvent, isAfter, isRecord } from './timeline-reducer-utils'
import { upsertTimelineItem } from './timeline-reducer-items'
import type { TimelineEvent, TimelineItem, TimelineState } from './timeline-reducer'

const PUBLIC_EVENT_ID = /^evt_[a-f0-9]{64}$/
const WIRE_EVENT_KEYS = 'actor,causationId,correlationId,id,idempotencyKey,itemId,payload,schemaVersion,sequence,sessionId,taskId,turnId,type'
const WIRE_CREATED_EVENT_KEYS = 'actor,causationId,correlationId,createdAt,id,idempotencyKey,itemId,payload,schemaVersion,sequence,sessionId,taskId,turnId,type'
const NORMALIZED_EVENT_KEYS = 'actor,baseRevision,correlationId,createdAt,id,itemId,kind,payload,revision,schemaVersion,sequence,sessionId,taskId,turnId,type'

/** Retains only stale proof attached to currently hydrated queued messages, then applies any matching receipt. */
export function reduceStaleNoProgressEvidence(state: TimelineState, raw: unknown, event: TimelineEvent): TimelineState | null {
  if (event.sequence === null || state.lastSequence === null || BigInt(event.sequence) >= BigInt(state.lastSequence)) return null
  if (event.type === 'input.accepted') return retainStaleAcceptance(state, raw, event)
  if (event.type === 'turn.failed') return retainStaleFailure(state, raw, event)
  return null
}

/** Unproven receipts are dropped; accepted and failure indexes stay bounded by hydrated messages and Turns. */
export function reduceNoProgressCancellation(state: TimelineState, event: TimelineEvent): TimelineState {
  if (!isCanonicalCancellation(event)) return state
  if (event.sequence === state.lastSequence) return state
  const stale = event.sequence !== null && state.lastSequence !== null && !isAfter(event.sequence, state.lastSequence)
  const next: TimelineState = {
    ...state,
    processedEventIds: { ...state.processedEventIds, [event.id]: true },
    ...(stale ? {} : { lastSequence: event.sequence, lastEventId: event.id, lifecycleRevision: state.lifecycleRevision + 1 }),
    ...appendTimelineEvent(state.events, event),
  }
  if (!hasCancellationProof(next, event)) return state
  const projected = reconcileNoProgressCancellations(next, event.turnId)
  return projected
}

function retainStaleAcceptance(state: TimelineState, raw: unknown, event: TimelineEvent): TimelineState | null {
  if (!isCanonicalAcceptance(raw, event) || !event.itemId) return null
  const message = state.itemsById[event.itemId]
  if (!message || message.type !== 'user_message' || message.sessionId !== event.sessionId || message.turnId !== event.turnId) return null
  const existing = state.staleFollowUpAcceptances.get(message.id)
  const staleFollowUpAcceptances = new Map(state.staleFollowUpAcceptances)
  if (existing !== undefined && existing?.id !== event.id) {
    staleFollowUpAcceptances.set(message.id, null)
    return reconcileNoProgressCancellations(clearCancelledMessage({ ...state, staleFollowUpAcceptances,
      processedEventIds: { ...state.processedEventIds, [event.id]: true } }, message.id), event.turnId)
  }
  if (!isQueuedMessage(message, event, event.payload)) return null
  if (existing === undefined) staleFollowUpAcceptances.set(message.id, event)
  let next: TimelineState = { ...state, staleFollowUpAcceptances,
    processedEventIds: { ...state.processedEventIds, [event.id]: true } }
  next = upsertTimelineItem(next, { ...message, content: { ...message.content as Record<string, unknown>, ...event.payload as Record<string, unknown> } }, 'durable')
  return reconcileNoProgressCancellations(next, event.turnId)
}

function retainStaleFailure(state: TimelineState, raw: unknown, event: TimelineEvent): TimelineState | null {
  if (!isCanonicalNoProgressFailure(raw, event) || !hasQueuedAcceptance(state, event.turnId)) return null
  const existing = state.staleNoProgressFailures.get(event.turnId)
  const staleNoProgressFailures = new Map(state.staleNoProgressFailures)
  if (existing === undefined) staleNoProgressFailures.set(event.turnId, event)
  else if (existing === null || existing.id !== event.id) staleNoProgressFailures.set(event.turnId, null)
  let next: TimelineState = { ...state, staleNoProgressFailures,
    processedEventIds: { ...state.processedEventIds, [event.id]: true } }
  if (existing === null || existing && existing.id !== event.id) next = clearCancelledTurn(next, event.turnId)
  return reconcileNoProgressCancellations(next, event.turnId)
}

function reconcileNoProgressCancellations(state: TimelineState, turnId: string): TimelineState {
  let next = clearAmbiguousInputCancellations(state, turnId)
  for (const event of next.byTurnId.get(turnId) ?? []) {
    if (event.type !== 'input.cancelled') continue
    const message = cancellationTarget(next, event)
    if (!message) continue
    next = upsertTimelineItem(next, { ...message, content: { ...message.content as Record<string, unknown>,
      deliveryStatus: 'cancelled', deliveryCancellationReason: 'no_progress' }, updatedAt: event.createdAt ?? message.updatedAt,
      source: 'durable' }, 'durable')
  }
  return next
}

function cancellationTarget(state: TimelineState, event: TimelineEvent): TimelineItem | null {
  if (!isCanonicalCancellation(event) || state.staleNoProgressFailures.get(event.turnId) === null) return null
  const receipts = (state.byTurnId.get(event.turnId) ?? []).filter(candidate => candidate.type === 'input.cancelled' && candidate.causationId === event.causationId)
  if (receipts.length !== 1) return null
  const acceptances = uniqueEvents([
    ...(state.byTurnId.get(event.turnId) ?? []).filter(candidate => candidate.type === 'input.accepted'),
    ...[...state.staleFollowUpAcceptances.values()].filter((candidate): candidate is TimelineEvent => candidate !== null && candidate.turnId === event.turnId),
  ])
  const accepted = acceptances.find(candidate => candidate.id === event.causationId)
  if (!accepted || !isCanonicalAcceptanceEvent(accepted) || !accepted.itemId || !isAfter(event.sequence!, accepted.sequence!)) return null
  if (state.staleFollowUpAcceptances.get(accepted.itemId) === null) return null
  const payload = accepted.payload as Record<string, unknown>
  if (acceptances.filter(candidate => isRecord(candidate.payload) && candidate.payload.inputId === payload.inputId).length !== 1) return null
  const failures = uniqueEvents([
    ...(state.byTurnId.get(event.turnId) ?? []).filter(candidate => candidate.type === 'turn.failed'),
    ...[...state.staleNoProgressFailures.values()].filter((candidate): candidate is TimelineEvent => candidate !== null && candidate.turnId === event.turnId),
  ]).filter(candidate => isCanonicalNoProgressFailureEvent(candidate) && candidate.taskId === event.taskId)
  if (failures.length !== 1 || !isAfter(failures[0]!.sequence!, accepted.sequence!) || !isAfter(event.sequence!, failures[0]!.sequence!)) return null
  const message = state.itemsById[accepted.itemId]
  return isQueuedMessage(message, accepted, payload) ? message : null
}

function clearAmbiguousInputCancellations(state: TimelineState, turnId: string): TimelineState {
  const acceptances = uniqueEvents([
    ...(state.byTurnId.get(turnId) ?? []).filter(event => event.type === 'input.accepted'),
    ...[...state.staleFollowUpAcceptances.values()].filter((event): event is TimelineEvent => event !== null && event.turnId === turnId),
  ]).filter(isCanonicalAcceptanceEvent)
  const byInputId = new Map<string, TimelineEvent[]>()
  for (const accepted of acceptances) {
    if (accepted.sessionId !== state.sessionId || !accepted.itemId
      || !isQueuedMessage(state.itemsById[accepted.itemId], accepted, accepted.payload)) continue
    const payload = isRecord(accepted.payload) ? accepted.payload : null
    const inputId = payload?.inputId
    if (typeof inputId !== 'string') continue
    const matches = byInputId.get(inputId) ?? []
    matches.push(accepted)
    byInputId.set(inputId, matches)
  }
  let next = state
  for (const matches of byInputId.values()) {
    if (matches.length < 2) continue
    for (const accepted of matches) if (accepted.itemId) next = clearCancelledMessage(next, accepted.itemId)
  }
  return next
}

function hasCancellationProof(state: TimelineState, event: TimelineEvent): boolean {
  return cancellationTarget(state, event) !== null
}

function hasQueuedAcceptance(state: TimelineState, turnId: string): boolean {
  const acceptedEvents = [
    ...(state.byTurnId.get(turnId) ?? []).filter(event => event.type === 'input.accepted'),
    ...[...state.staleFollowUpAcceptances.values()].filter((event): event is TimelineEvent => event !== null && event.turnId === turnId),
  ]
  return acceptedEvents.some(event => isCanonicalAcceptanceEvent(event) && event.itemId
    && isQueuedMessage(state.itemsById[event.itemId], event, event.payload))
}

function isCanonicalAcceptance(raw: unknown, event: TimelineEvent): boolean {
  return hasClosedProofEnvelope(raw)
    && isCanonicalAcceptanceEvent(event) && isCanonicalAcceptanceEvent(raw as unknown as TimelineEvent)
}

function isCanonicalAcceptanceEvent(event: TimelineEvent): boolean {
  const payload = isRecord(event.payload) ? event.payload : null
  return event.schemaVersion === 'agent-harness.v2' && PUBLIC_EVENT_ID.test(event.id) && event.type === 'input.accepted'
    && typeof event.sequence === 'string' && /^(0|[1-9]\d*)$/.test(event.sequence) && event.actor === 'user'
    && event.taskId === null && typeof event.itemId === 'string' && event.itemId.length > 0
    && event.correlationId === event.turnId && (event.causationId === null || event.causationId === undefined)
    && Boolean(payload && Object.keys(payload).sort().join(',') === 'clientMessageId,delivery,disposition,inputId,source'
      && payload.delivery === 'follow_up' && payload.disposition === 'queued_follow_up' && payload.source === 'user'
      && nonEmpty(payload.inputId) && nonEmpty(payload.clientMessageId))
}

function isCanonicalNoProgressFailure(raw: unknown, event: TimelineEvent): boolean {
  return hasClosedProofEnvelope(raw) && isCanonicalNoProgressFailureEvent(event)
    && isCanonicalNoProgressFailureEvent(raw as unknown as TimelineEvent)
}

function hasClosedProofEnvelope(raw: unknown): raw is Record<string, unknown> {
  if (!isRecord(raw)) return false
  const keys = Object.keys(raw).sort().join(',')
  if (keys === WIRE_EVENT_KEYS || keys === WIRE_CREATED_EVENT_KEYS) return true
  return keys === NORMALIZED_EVENT_KEYS && raw.kind === undefined && raw.baseRevision === undefined
    && raw.revision === undefined && (raw.createdAt === undefined || typeof raw.createdAt === 'string')
}

function isCanonicalNoProgressFailureEvent(event: TimelineEvent): boolean {
  const payload = isRecord(event.payload) ? event.payload : null
  const final = payload && isRecord(payload.final) ? payload.final : null
  return event.schemaVersion === 'agent-harness.v2' && PUBLIC_EVENT_ID.test(event.id) && event.type === 'turn.failed'
    && typeof event.sequence === 'string' && /^(0|[1-9]\d*)$/.test(event.sequence) && event.actor === 'orchestrator'
    && event.correlationId === event.turnId && nonEmpty(event.taskId) && (event.itemId === null || nonEmpty(event.itemId))
    && Boolean(payload && Object.keys(payload).sort().join(',') === 'errorCode,final,finalItemId,taskId,turnId'
      && payload.turnId === event.turnId && payload.taskId === event.taskId && payload.errorCode === 'no_progress'
      && payload.finalItemId === event.itemId && final?.schemaVersion === 'agent-harness.v2.final'
      && final.completed === false && final.terminalReason === 'no_progress')
}

function isCanonicalCancellation(event: TimelineEvent): boolean {
  const payload = isRecord(event.payload) ? event.payload : null
  return event.schemaVersion === 'agent-harness.v2' && PUBLIC_EVENT_ID.test(event.id) && event.type === 'input.cancelled'
    && typeof event.sequence === 'string' && /^(0|[1-9]\d*)$/.test(event.sequence) && event.actor === 'orchestrator'
    && nonEmpty(event.taskId) && event.itemId === null && event.correlationId === event.turnId
    && typeof event.causationId === 'string' && PUBLIC_EVENT_ID.test(event.causationId)
    && Boolean(payload && Object.keys(payload).sort().join(',') === 'delivery,reasonCode'
      && payload.delivery === 'follow_up' && payload.reasonCode === 'no_progress')
}

function isQueuedMessage(item: TimelineItem | undefined, event: TimelineEvent, payloadValue: unknown): item is TimelineItem {
  const payload = isRecord(payloadValue) ? payloadValue : null
  const content = item && isRecord(item.content) ? item.content : null
  const contentKeys = content ? Object.keys(content).sort().join(',') : ''
  const baseKeys = 'clientMessageId,disposition,parts,source'
  const mergedKeys = 'clientMessageId,delivery,disposition,inputId,parts,source'
  const cancelledBaseKeys = 'clientMessageId,deliveryCancellationReason,deliveryStatus,disposition,parts,source'
  const cancelledMergedKeys = 'clientMessageId,delivery,deliveryCancellationReason,deliveryStatus,disposition,inputId,parts,source'
  const hasCancellationProjection = Object.hasOwn(content ?? {}, 'deliveryStatus')
    || Object.hasOwn(content ?? {}, 'deliveryCancellationReason')
  const hasCanonicalCancellationProjection = content?.deliveryStatus === 'cancelled'
    && content.deliveryCancellationReason === 'no_progress'
  const hasMergedAcceptance = contentKeys === mergedKeys || contentKeys === cancelledMergedKeys
  return Boolean(item && payload && content
    && ([baseKeys, mergedKeys, cancelledBaseKeys, cancelledMergedKeys].includes(contentKeys))
    && (!hasCancellationProjection || hasCanonicalCancellationProjection)
    && item.type === 'user_message' && item.status === 'completed' && item.sessionId === event.sessionId
    && item.turnId === event.turnId && item.taskId === null && item.stepId === null
    && content.clientMessageId === payload.clientMessageId && content.source === 'user' && content.disposition === 'queued_follow_up'
    && Array.isArray(content.parts) && (!hasMergedAcceptance || content.delivery === 'follow_up' && content.inputId === payload.inputId))
}

function uniqueEvents(events: TimelineEvent[]): TimelineEvent[] {
  return [...new Map(events.map(event => [event.id, event])).values()]
}

function clearCancelledMessage(state: TimelineState, itemId: string): TimelineState {
  const item = state.itemsById[itemId]
  if (!item || !isRecord(item.content) || item.content.deliveryCancellationReason !== 'no_progress') return state
  const content = { ...item.content }
  delete content.deliveryStatus
  delete content.deliveryCancellationReason
  return upsertTimelineItem(state, { ...item, content }, 'durable')
}

function clearCancelledTurn(state: TimelineState, turnId: string): TimelineState {
  let next = state
  for (const item of Object.values(state.itemsById)) if (item.turnId === turnId && item.type === 'user_message') next = clearCancelledMessage(next, item.id)
  return next
}

function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.length > 0 }

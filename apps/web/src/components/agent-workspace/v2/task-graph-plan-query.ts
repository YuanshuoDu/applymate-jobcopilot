import { AGENT_STREAM_SCHEMA_VERSION, PLAN_LEDGER_MAX_PERSISTED_NODES } from '@jobcopilot/agent-protocol'
import type { TimelineItem } from './timeline-reducer'
import { parseTaskGraphSnapshot, TASK_GRAPH_MAX_IDENTIFIER_LENGTH } from './task-graph-plan-snapshot'
import { SELECTED_JOB_PREPARATION_MESSAGE_TEXT } from './selected-job-preparation-action'
import type { SupervisorTaskSummary, SupervisorTurnSummary } from './task-tree-projection'
import type { TaskTreeNode } from './types'

const MAX_REFERENCED_TASK_IDS = PLAN_LEDGER_MAX_PERSISTED_NODES + 1

export interface TaskGraphIdentity {
  readonly sessionId: string
  readonly graphItemId: string
  readonly turnId: string
  readonly rootTaskId: string
  readonly revision: number
}

export interface SelectedJobPreparationIntent {
  readonly turnId: string
  readonly sequence: string | null
}

export type TaskGraphPlanInspectionSelection =
  | { readonly kind: 'current' }
  | { readonly kind: 'selected'; readonly turnId: string }
  | { readonly kind: 'unavailable' }

/** Resolves only a visible node backed by a Turn or timeline item in this session. */
export function resolveTaskGraphPlanInspectionSelection(input: {
  readonly sessionId: string
  readonly selectedNodeId?: string
  readonly selectedNode?: TaskTreeNode
  readonly turns: readonly SupervisorTurnSummary[]
  readonly tasks: readonly SupervisorTaskSummary[]
  readonly items: readonly TimelineItem[]
}): TaskGraphPlanInspectionSelection {
  if (input.selectedNodeId === undefined) return { kind: 'current' }
  const { sessionId, selectedNode: node } = input
  if (!boundedIdentifier(sessionId) || !node || node.id !== input.selectedNodeId) return { kind: 'unavailable' }

  let turnId: string | null = null
  if (node.kind === 'turn') {
    const matches = input.turns.filter(turn => turn.sessionId === sessionId && `turn:${turn.id}` === node.id)
    if (matches.length === 1) turnId = matches[0]?.id ?? null
  } else if (node.kind === 'task') {
    const matches = input.tasks.filter(task => task.sessionId === sessionId && `task:${task.id}` === node.id)
    const taskTurnId = matches.length === 1 ? matches[0]?.turnId : null
    if (boundedIdentifier(taskTurnId) && ownedTurn(input.turns, sessionId, taskTurnId)) turnId = taskTurnId
  } else if (node.kind === 'step') {
    const item = uniqueSessionItem(input.items, sessionId, node.itemId)
    const stepTurnId = item?.stepId && node.id === `step:${item.stepId}` ? item.turnId : null
    const activeTurn = input.turns.filter(turn => turn.sessionId === sessionId && boundedIdentifier(turn.activeStepId)
      && node.id === `step:${turn.activeStepId}`)
    if (boundedIdentifier(stepTurnId) && ownedTurn(input.turns, sessionId, stepTurnId)) turnId = stepTurnId
    else if (!node.itemId && activeTurn.length === 1) turnId = activeTurn[0]?.id ?? null
  } else if (node.kind === 'tool') {
    const item = uniqueSessionItem(input.items, sessionId, node.itemId)
    if (item && (item.type === 'tool_call' || item.type === 'tool_result')) {
      const key = toolNodeKey(item)
      const matching = input.items.filter(candidate => candidate.sessionId === sessionId
        && (candidate.type === 'tool_call' || candidate.type === 'tool_result') && toolNodeKey(candidate) === key)
      const scopes = new Set(matching.map(candidate => JSON.stringify([candidate.turnId, candidate.stepId ?? ''])))
      const calls = matching.filter(candidate => candidate.type === 'tool_call').length
      const results = matching.filter(candidate => candidate.type === 'tool_result').length
      if (key && node.id === `tool:${key}` && matching.some(candidate => candidate.id === item.id)
        && scopes.size === 1 && scopes.has(JSON.stringify([item.turnId, item.stepId ?? ''])) && calls <= 1 && results <= 1
        && ownedTurn(input.turns, sessionId, item.turnId)) turnId = item.turnId
    }
  }
  return boundedIdentifier(turnId) ? { kind: 'selected', turnId } : { kind: 'unavailable' }
}

function ownedTurn(turns: readonly SupervisorTurnSummary[], sessionId: string, turnId: string): boolean {
  return turns.filter(turn => turn.sessionId === sessionId && turn.id === turnId).length === 1
}

function uniqueSessionItem(items: readonly TimelineItem[], sessionId: string, itemId: string | undefined): TimelineItem | null {
  if (!boundedIdentifier(itemId)) return null
  const matches = items.filter(item => item.id === itemId && item.sessionId === sessionId)
  return matches.length === 1 ? matches[0] ?? null : null
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function toolNodeKey(item: TimelineItem): string | null {
  const callId = record(item.content).toolCallId
  if (typeof callId === 'string' && callId.trim()) return boundedIdentifier(callId) ? callId : null
  return boundedIdentifier(item.id) ? item.id : null
}

/** Reads the latest durable selected-job intent so old graphs stay hidden after reconnect. */
export function latestSelectedJobPreparationIntent(items: readonly TimelineItem[], sessionId: string): SelectedJobPreparationIntent | null {
  if (!sessionId.trim()) return null
  let latest: TimelineItem | null = null
  let latestTimestamp = Number.NEGATIVE_INFINITY
  for (const item of items) {
    if (item.type !== 'user_message' || item.sessionId !== sessionId || !hasSelectedPreparationText(item.content)
      || !boundedIdentifier(item.turnId)) continue
    if (latest && isSequence(item.sequence) && isSequence(latest.sequence)) {
      if (BigInt(item.sequence) < BigInt(latest.sequence)) continue
      latest = item
      continue
    }
    if (latest && isSequence(latest.sequence) && !isSequence(item.sequence)) continue
    if (latest && isSequence(item.sequence) && !isSequence(latest.sequence)) {
      latest = item
      continue
    }
    const createdAt = timestamp(item.createdAt)
    const itemTimestamp = Number.isFinite(createdAt) ? createdAt : timestamp(item.updatedAt)
    if (!latest || itemTimestamp >= latestTimestamp) {
      latest = item
      latestTimestamp = itemTimestamp
    }
  }
  return latest ? { turnId: latest.turnId, sequence: isSequence(latest.sequence) ? latest.sequence : null } : null
}

export function latestSelectedJobPreparationTurnId(items: readonly TimelineItem[], sessionId: string): string | null {
  return latestSelectedJobPreparationIntent(items, sessionId)?.turnId ?? null
}

/** Resolves a selected saved-job ID only from the matching session and preparation Turn. */
export function selectedJobIdForTurn(
  turns: readonly { readonly id: string; readonly sessionId: string; readonly selectedJobId?: string }[],
  sessionId: string,
  turnId: string | null,
): string | null {
  if (!sessionId.trim() || !boundedIdentifier(turnId)) return null
  const turn = turns.find(candidate => candidate.sessionId === sessionId && candidate.id === turnId && boundedIdentifier(candidate.selectedJobId))
  return turn?.selectedJobId ?? null
}

/** Keeps an accepted request visible before its durable timeline item arrives; later replay wins by sequence. */
export function selectedJobPreparationTurnId(
  items: readonly TimelineItem[],
  sessionId: string,
  accepted?: SelectedJobPreparationIntent | null,
): string | null {
  const persisted = latestSelectedJobPreparationIntent(items, sessionId)
  if (!accepted || !boundedIdentifier(accepted.turnId)) return persisted?.turnId ?? null
  if (persisted?.turnId === accepted.turnId) return persisted.turnId
  if (isAtOrAfterSequence(persisted?.sequence, accepted.sequence)) return persisted?.turnId ?? null
  return accepted.turnId
}

function isAtOrAfterSequence(left: string | null | undefined, right: string | null | undefined): boolean {
  return isSequence(left) && isSequence(right) && BigInt(left) >= BigInt(right)
}

function isSequence(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,39}$/.test(value)
}

export function latestTaskGraphItem(items: readonly TimelineItem[], sessionId: string, requiredTurnId?: string | null): TimelineItem | null {
  const targetTurnId = requiredTurnId === undefined ? latestSelectedJobPreparationTurnId(items, sessionId) : requiredTurnId
  let latest: TimelineItem | null = null
  let latestTimestamp = Number.NEGATIVE_INFINITY
  for (const item of items) {
    if (item.type !== 'task_graph' || item.sessionId !== sessionId || (targetTurnId && item.turnId !== targetTurnId)) continue
    const updatedAt = timestamp(item.updatedAt)
    const itemTimestamp = Number.isFinite(updatedAt) ? updatedAt : timestamp(item.createdAt)
    // Timeline items are ordered; later entries win equal or unavailable times.
    if (!latest || itemTimestamp >= latestTimestamp) {
      latest = item
      latestTimestamp = itemTimestamp
    }
  }
  return latest
}

export function selectedTaskGraphIdentity(items: readonly TimelineItem[], sessionId: string, requiredTurnId?: string | null): TaskGraphIdentity | null {
  return readTaskGraphLookup(latestTaskGraphItem(items, sessionId, requiredTurnId))?.identity ?? null
}

export function selectCurrentTaskGraphTaskIds(items: readonly TimelineItem[], sessionId: string, requiredTurnId?: string | null): string[] {
  return readTaskGraphLookup(latestTaskGraphItem(items, sessionId, requiredTurnId))?.taskIds ?? []
}

export function buildTaskGraphTaskLookupUrl(sessionId: string | null, items: readonly TimelineItem[], requiredTurnId?: string | null): string | null {
  return sessionId ? readTaskGraphLookup(latestTaskGraphItem(items, sessionId, requiredTurnId))?.url ?? null : null
}

export interface TaskGraphLookup {
  readonly identity: TaskGraphIdentity
  readonly item: TimelineItem
  readonly taskIds: string[]
  readonly url: string
}

export function readTaskGraphLookup(item: TimelineItem | null): TaskGraphLookup | null {
  const snapshot = item ? parseTaskGraphSnapshot(item.content) : null
  if (!item || item.schemaVersion !== AGENT_STREAM_SCHEMA_VERSION || item.type !== 'task_graph' || !snapshot?.nodes.length || !Number.isSafeInteger(item.revision) || item.revision < 1
    || !boundedIdentifier(item.sessionId) || !boundedIdentifier(item.id) || !boundedIdentifier(item.turnId) || !boundedIdentifier(item.taskId)) return null
  const identity = { sessionId: item.sessionId, graphItemId: item.id, turnId: item.turnId, rootTaskId: item.taskId, revision: item.revision }
  const taskIds = [...new Set([identity.rootTaskId, ...snapshot.nodes.map(node => node.taskId)])]
  if (taskIds.length > MAX_REFERENCED_TASK_IDS) return null
  const query = new URLSearchParams()
  for (const taskId of taskIds) query.append('taskId', taskId)
  query.set('graphItemId', identity.graphItemId)
  query.set('graphTurnId', identity.turnId)
  query.set('rootTaskId', identity.rootTaskId)
  query.set('graphRevision', String(identity.revision))
  query.set('verificationSummaryVersion', '2')
  return { identity, item, taskIds, url: '/api/agent/sessions/' + encodeURIComponent(identity.sessionId) + '/tasks?' + query.toString() }
}

export function planLedgerMatchesIdentity(value: unknown, expected: TaskGraphIdentity): boolean {
  const identity = record(record(value).identity)
  return Object.keys(identity).sort().join(',') === 'graphItemId,revision,rootTaskId,sessionId,turnId'
    && identity.sessionId === expected.sessionId && identity.graphItemId === expected.graphItemId
    && identity.turnId === expected.turnId && identity.rootTaskId === expected.rootTaskId && identity.revision === expected.revision
}

function boundedIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= TASK_GRAPH_MAX_IDENTIFIER_LENGTH && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function hasSelectedPreparationText(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const parts = (value as Record<string, unknown>).parts
  if (!Array.isArray(parts) || parts.length !== 1) return false
  const part = parts[0]
  return Boolean(part && typeof part === 'object' && !Array.isArray(part)
    && (part as Record<string, unknown>).type === 'text'
    && (part as Record<string, unknown>).text === SELECTED_JOB_PREPARATION_MESSAGE_TEXT)
}

function timestamp(value: unknown): number {
  if (typeof value !== 'string' || value.length > 128) return Number.NEGATIVE_INFINITY
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

import { AGENT_STREAM_SCHEMA_VERSION } from '@jobcopilot/agent-protocol'
import { readCurrentRunningRootTarget } from './current-running-root-selection'
import type { SupervisorTurnSummary } from './task-tree-projection'
import { readTaskGraphLookup, type SelectedJobPreparationIntent, type TaskGraphLookup } from './task-graph-plan-query'
import type { TimelineItem } from './timeline-reducer'
import { isRecord } from './timeline-reducer-utils'

const ACTIVE_TURNS = new Set(['queued', 'in_progress', 'waiting_for_dependency', 'waiting_for_approval', 'waiting_for_user'])

export interface CurrentTaskGraphSelection {
  readonly turnId: string
  readonly lookup: TaskGraphLookup | null
}

type AcceptedPreparation = SelectedJobPreparationIntent & { readonly sessionId: string }
type AcceptedOrder = { readonly turnId: string; readonly sequence: bigint }

/** Repeated pages can carry the same owned Turn. Keep distinct versions for the ambiguity checks. */
export function coalesceExactPlanTurnRows(turns: readonly SupervisorTurnSummary[], sessionId: string): SupervisorTurnSummary[] {
  const firstById = new Map<string, SupervisorTurnSummary>()
  return turns.filter(turn => {
    if (turn.sessionId !== sessionId || !validId(turn.id)) return false
    const first = firstById.get(turn.id)
    if (!first) {
      firstById.set(turn.id, turn)
      return true
    }
    const entries = Object.entries(first)
    return entries.length !== Object.keys(turn).length
      || entries.some(([key, value]) => !Object.hasOwn(turn, key) || !Object.is(Reflect.get(turn, key), value))
  })
}

export function selectCurrentTaskGraph(input: {
  readonly sessionId: string
  readonly turns: readonly SupervisorTurnSummary[]
  readonly items: readonly TimelineItem[]
  readonly activeTurnProjection: unknown
  readonly acceptedPreparation: AcceptedPreparation | null
}): CurrentTaskGraphSelection | null {
  const { sessionId, acceptedPreparation } = input
  if (!validId(sessionId)) return null
  const items = input.items.filter(item => item.sessionId === sessionId)
  const turns = coalesceExactPlanTurnRows(input.turns, sessionId)
  const runningRoot = readCurrentRunningRootTarget(sessionId, input.activeTurnProjection, turns)
  if (runningRoot.kind === 'invalid') return null
  const starts = readStartSequences(items)
  const graphs = items.filter(item => item.type === 'task_graph' && validId(item.turnId))
  const candidates = new Set(graphs.map(item => item.turnId))
  for (const turn of turns) {
    if (turn.source === 'user' && validId(turn.selectedJobId)) candidates.add(turn.id)
    if (turn.source === 'user' && starts.has(turn.id) && starts.get(turn.id) !== null) candidates.add(turn.id)
  }
  if (runningRoot.kind === 'ready') candidates.add(runningRoot.target.turn.id)
  const active = readActiveTurn(input.activeTurnProjection, sessionId, turns)
  if (active?.canSteerLocation === true) candidates.add(active.id)
  const sequence = acceptedPreparation?.sessionId === sessionId ? positiveSequence(acceptedPreparation.sequence) : null
  const accepted = sequence !== null && validId(acceptedPreparation?.turnId) ? { turnId: acceptedPreparation.turnId, sequence } : null
  const acceptedStart = accepted ? starts.get(accepted.turnId) : undefined
  const acknowledgment = accepted && (acceptedStart === undefined || acceptedStart === accepted.sequence) ? accepted : null
  if (acknowledgment) candidates.add(acknowledgment.turnId)

  const choice = newestPlanTurn(candidates, turns, items, starts, active?.id ?? null, acknowledgment)
  if (!choice) return null
  const matchingGraphs = graphs.filter(item => item.turnId === choice.turnId)
  const currentRootMatches = runningRoot.kind !== 'ready' || runningRoot.target.turn.id !== choice.turnId
    || matchingGraphs.length === 1 && matchingGraphs[0]?.taskId === runningRoot.target.rootTaskId
  const item = !choice.pending && currentRootMatches && matchingGraphs.length === 1 ? matchingGraphs[0] : null
  const lookup = item && items.filter(other => other.id === item.id).length === 1 ? readTaskGraphLookup(item) : null
  return { turnId: choice.turnId, lookup }
}

type TurnChoice = { readonly turnId: string; readonly pending?: true }

function newestPlanTurn(candidates: Set<string>, turns: readonly SupervisorTurnSummary[], items: readonly TimelineItem[],
  starts: ReadonlyMap<string, bigint | null>, activeId: string | null, acceptance: AcceptedOrder | null): TurnChoice | null {
  const byTime = new Map<string, number | null>()
  for (const turn of turns) {
    if (!candidates.has(turn.id)) continue
    if (byTime.has(turn.id)) return null
    byTime.set(turn.id, turnTime(turn.createdAt))
  }
  if (candidates.size <= 1) {
    const turnId = candidates.values().next().value
    return turnId ? { turnId } : null
  }
  const byDate = newestWithOrder(candidates, byTime)
  if (byDate) return { turnId: byDate }

  if (acceptance) {
    const comparable = new Map(starts)
    comparable.set(acceptance.turnId, acceptance.sequence)
    const bySequence = newestWithOrder(candidates, comparable)
    if (bySequence) return { turnId: bySequence }

    const remaining = candidatesAfterAcceptance(candidates, items, starts, byTime, acceptance)
    if (remaining.size === 1) return { turnId: remaining.values().next().value! }
    if (!remaining.has(acceptance.turnId)) {
      const newer = newestWithOrder(remaining, byTime) ?? newestWithOrder(remaining, starts)
      return newer ? { turnId: newer } : activeChoice(remaining, byTime, activeId)
    }
    // The local acknowledgment may lead the page. Wait for order before using any graph.
    if (activeId !== acceptance.turnId) return { turnId: acceptance.turnId, pending: true }
  }
  const bySequence = newestWithOrder(candidates, starts)
  return bySequence ? { turnId: bySequence } : activeChoice(candidates, byTime, activeId)
}

/** A bound earlier message can prove a Turn predates the acknowledgment. Only a start can prove it came later. */
function candidatesAfterAcceptance(candidates: ReadonlySet<string>, items: readonly TimelineItem[], starts: ReadonlyMap<string, bigint | null>,
  times: ReadonlyMap<string, number | null>, accepted: AcceptedOrder): Set<string> {
  // The items GET omits acceptance sequences. A persisted message proves that its ACK's Turn already existed at that time.
  const earlierMessageTimes = items.flatMap(item => {
    if (item.turnId !== accepted.turnId || item.type !== 'user_message' || item.status !== 'completed' || !acceptedMessage(item)) return []
    const time = turnTime(item.createdAt)
    return time === null ? [] : [time]
  })
  const later = [...candidates].some(turnId => {
    const seq = starts.get(turnId), time = times.get(turnId)
    return turnId !== accepted.turnId && (seq != null && seq > accepted.sequence
      || time != null && earlierMessageTimes.some(bound => time > bound))
  })
  const lower = new Set(items.flatMap(item => {
    const seq = acceptedMessage(item) ? positiveSequence(item.sequence) : null
    return seq !== null && seq < accepted.sequence ? [item.turnId] : []
  }))
  return new Set([...candidates].filter(turnId => turnId === accepted.turnId ? !later : !lower.has(turnId)))
}

function newestWithOrder(candidates: ReadonlySet<string>, order: ReadonlyMap<string, number | bigint | null>): string | null {
  let latest: number | bigint | null = null
  let winner: string | null = null
  for (const id of candidates) {
    const position = order.get(id)
    if (position == null) return null
    if (latest !== null && position < latest) continue
    winner = position === latest ? null : id
    latest = position
  }
  return winner
}

function activeChoice(candidates: ReadonlySet<string>, times: ReadonlyMap<string, number | null>, activeId: string | null): TurnChoice | null {
  if (!activeId || !candidates.has(activeId)) return null
  const activeTime = times.get(activeId)
  if (activeTime != null && [...candidates].some(id => (times.get(id) ?? -Infinity) > activeTime)) return null
  return { turnId: activeId }
}

function readStartSequences(items: readonly TimelineItem[]): Map<string, bigint | null> {
  const sequences = new Map<string, bigint | null>()
  for (const item of items) {
    if (!acceptedMessage(item) || !isRecord(item.content)) continue
    const raw = item.type === 'unknown' ? item.content.payload : item.content
    const keys = item.type === 'unknown' ? 'clientMessageId,delivery,disposition,inputId,source' : 'clientMessageId,delivery,disposition,inputId,parts,source'
    if (!isRecord(raw) || Object.keys(raw).sort().join(',') !== keys || raw.disposition !== 'started' || raw.delivery !== 'follow_up'
      || raw.source !== 'user' || !validId(raw.inputId) || !validId(raw.clientMessageId)) continue
    const sequence = positiveSequence(item.sequence)
    if (sequence !== null) sequences.set(item.turnId, sequences.has(item.turnId) ? null : sequence)
  }
  return sequences
}

function acceptedMessage(item: TimelineItem): boolean {
  if (item.schemaVersion !== AGENT_STREAM_SCHEMA_VERSION || !validId(item.id) || !validId(item.turnId) || item.stepId !== null || item.taskId !== null) return false
  if (item.type === 'user_message') return item.source === 'replay' || item.source === 'durable'
  return item.type === 'unknown' && item.source === 'unknown' && isRecord(item.content) && item.content.opaque === true
    && item.content.eventType === 'input.accepted' && isRecord(item.content.payload)
}

function positiveSequence(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) return null
  const parsed = BigInt(value)
  return parsed <= BigInt('9223372036854775807') ? parsed : null
}

function readActiveTurn(value: unknown, sessionId: string, turns: readonly SupervisorTurnSummary[]): { id: string; canSteerLocation: boolean } | null {
  if (!isRecord(value) || !isRecord(value.activeTurn)) return null
  const active = value.activeTurn
  if (!validId(active.id) || active.id !== value.activeTurnId || (active.sessionId !== undefined && active.sessionId !== sessionId)
    || typeof active.status !== 'string' || !ACTIVE_TURNS.has(active.status)
    || typeof active.revision !== 'number' || !Number.isSafeInteger(active.revision) || active.revision < 0) return null
  const listed = turns.filter(turn => turn.id === active.id)
  if (listed.length > 1 || listed.some(turn => turn.revision > Number(active.revision)
    || turn.revision === active.revision && turn.status !== active.status)) return null
  return { id: active.id, canSteerLocation: active.canSteerLocation === true }
}

function turnTime(value: unknown): number | null {
  if (typeof value !== 'string' || value.length > 32) return null
  const millis = Date.parse(value)
  return millis > 0 && new Date(millis).toISOString() === value ? millis : null
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

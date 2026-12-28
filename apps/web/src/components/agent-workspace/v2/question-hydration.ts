import { AGENT_STREAM_SCHEMA_VERSION } from '@jobcopilot/agent-protocol'
import { isCanonicalTaskGraphSourceManifestWeb, projectFinalAnswerWithTaskGraphSources } from '@/lib/agent/session/final-task-graph-source-manifest'
import { contentWithoutObjectiveTailorFinalOutcomes, parseObjectiveTailorFinalOutcomesFromContent } from '@/lib/agent/session/objective-tailor-final-content'
import { normalizeTimelineEvent, normalizeTimelineItem } from './timeline-reducer'
import { getFinalAnswerDiagnostics } from './timeline-reducer-utils'

const SAFE_FINAL_ITEM_FIELDS = ['schemaVersion', 'id', 'sessionId', 'turnId', 'stepId', 'taskId', 'type', 'status', 'phase', 'revision', 'content', 'startedAt', 'completedAt', 'createdAt', 'updatedAt']

export interface QuestionHydrationPumpOptions {
  sessionId: string
  signal?: AbortSignal
  hydrate: (itemIds: readonly string[]) => Promise<void>
  hydrateFinalItem?: (target: FinalItemHydrationTarget) => Promise<void>
}

export interface FinalItemHydrationTarget {
  readonly itemId: string
  readonly turnId: string
}

export interface QuestionHydrationPump {
  request(value: unknown): void
  pump(): void
  current(): Promise<void> | null
  resetAfterSnapshot(signal?: AbortSignal): void
}

/** Queues strict live question stubs behind one targeted canonical snapshot request. */
export function createQuestionHydrationPump(options: QuestionHydrationPumpOptions): QuestionHydrationPump {
  let current: Promise<void> | null = null
  let scheduled = false
  let finalOnlyPending = false
  let resumeQuestionsAfterFinalOnly = false
  let snapshotGeneration = 0
  let activeSignal = options.signal
  const pending = new Set<string>()
  const pendingFinal = new Map<string, FinalItemHydrationTarget>()
  const seenFinalItemIds = new Set<string>()

  const hydrateFinalBatch = async (batch: readonly FinalItemHydrationTarget[], generation: number): Promise<void> => {
    for (const target of batch) {
      if (activeSignal?.aborted || generation !== snapshotGeneration) break
      try { await options.hydrateFinalItem?.(target) } catch { /* A final item is scheduled at most once. */ }
    }
  }

  const drainFinalOnly = (generationToResume = snapshotGeneration): void => {
    if (scheduled || current || pendingFinal.size === 0 || activeSignal?.aborted) return
    finalOnlyPending = true
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (current || pendingFinal.size === 0 || activeSignal?.aborted) {
        finalOnlyPending = false
        if (generationToResume !== snapshotGeneration && !activeSignal?.aborted) {
          resumeQuestionsAfterFinalOnly = false
          pump()
        }
        return
      }
      const batch = [...pendingFinal.values()]
      pendingFinal.clear()
      const generation = snapshotGeneration
      current = (async () => {
        await hydrateFinalBatch(batch, generation)
        current = null
        if (pendingFinal.size > 0) drainFinalOnly(generationToResume)
        else {
          finalOnlyPending = false
          const resumeQuestions = resumeQuestionsAfterFinalOnly && !activeSignal?.aborted
          resumeQuestionsAfterFinalOnly = false
          if (resumeQuestions || generationToResume !== snapshotGeneration || generation !== snapshotGeneration) pump()
        }
      })()
    })
  }

  const pump = (): void => {
    if (scheduled || current || (pending.size === 0 && pendingFinal.size === 0) || activeSignal?.aborted) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (current || (pending.size === 0 && pendingFinal.size === 0) || activeSignal?.aborted) return
      const batch = new Set(pending)
      pending.clear()
      const finalBatch = [...pendingFinal.values()]
      pendingFinal.clear()
      const generation = snapshotGeneration
      let failed = false
      current = (async () => {
        if (batch.size > 0) {
          try {
            await options.hydrate([...batch].map(itemIdFromKey))
          } catch {
            failed = true
            if (generation === snapshotGeneration) for (const key of batch) pending.add(key)
          }
        }
        if (finalBatch.length > 0) await hydrateFinalBatch(finalBatch, generation)
        current = null
        if (!failed || generation !== snapshotGeneration) pump()
        else if (pendingFinal.size > 0) drainFinalOnly(generation)
      })()
    })
  }

  return {
    request(value: unknown): void {
      const key = questionStubKey(value, options.sessionId)
      let queued = false
      if (key) {
        pending.add(key)
        if (finalOnlyPending) resumeQuestionsAfterFinalOnly = true
        queued = true
      }
      const target = finalItemHydrationTarget(value, options.sessionId)
      if (target && options.hydrateFinalItem && !seenFinalItemIds.has(target.itemId)) {
        seenFinalItemIds.add(target.itemId)
        pendingFinal.set(target.itemId, target)
        queued = true
      }
      if (!queued) return
      pump()
    },
    pump,
    current: () => current,
    resetAfterSnapshot(signal?: AbortSignal): void {
      activeSignal = signal ?? options.signal
      snapshotGeneration += 1
      pending.clear()
      pendingFinal.clear()
      seenFinalItemIds.clear()
      finalOnlyPending = false
      resumeQuestionsAfterFinalOnly = false
    },
  }
}

export function filterQuestionHydrationValues(values: readonly unknown[], sessionId: string): unknown[] {
  return values.filter(value => belongsToSession(value, sessionId))
}

function questionStubKey(value: unknown, sessionId: string): string | null {
  const event = normalizeTimelineEvent(value)
  if (!event || event.type !== 'item.started' || event.actor !== 'orchestrator' || event.sessionId !== sessionId ||
    !safeId(event.id) || !safeId(event.turnId) || !safeId(event.itemId) ||
    (event.taskId !== null && !safeId(event.taskId)) || event.sequence === null || !isRecord(event.payload)) return null
  const payload = event.payload
  if (!exact(payload, ['itemId', 'waitKind', 'questionId', 'toolCallId']) || payload.itemId !== event.itemId ||
    payload.waitKind !== 'question' || !safeId(payload.questionId) ||
    (payload.toolCallId !== null && !safeId(payload.toolCallId))) return null
  return `${event.itemId}\u0000${payload.questionId}`
}

function finalItemHydrationTarget(value: unknown, sessionId: string): FinalItemHydrationTarget | null {
  const event = normalizeTimelineEvent(value)
  if (!event) return null
  const diagnostics = getFinalAnswerDiagnostics()
  const targetSessionMatches = event.sessionId === sessionId
  const targetTurnMatches = targetSessionMatches && diagnostics?.matchesTarget(event.sessionId, event.turnId) === true
  const payload = isRecord(event.payload) ? event.payload : null
  const itemPresent = safeId(event.itemId)
  const payloadTurnMatches = Boolean(payload && safeId(payload.turnId) && payload.turnId === event.turnId)
  const payloadTaskMatches = Boolean(payload && safeId(payload.taskId) && payload.taskId === event.taskId)
  const finalItemMatchesEventItem = Boolean(payload && safeId(payload.finalItemId) && payload.finalItemId === event.itemId)
  const targetAccepted = event.type === 'turn.completed' && event.actor === 'orchestrator' && targetSessionMatches &&
    safeId(event.turnId) && itemPresent && event.sequence !== null && payload !== null && payloadTurnMatches &&
    payloadTaskMatches && finalItemMatchesEventItem
  if (event.type === 'turn.completed' && targetTurnMatches) diagnostics?.recordFinalItemTarget({
    targetSessionMatches, targetTurnMatches, actorMatches: event.actor === 'orchestrator', sequencePresent: event.sequence !== null,
    itemPresent, payloadRecord: payload !== null, payloadTurnMatches, payloadTaskMatches, finalItemMatchesEventItem, targetAccepted,
  })
  if (!targetAccepted || !safeId(event.itemId) || !safeId(event.turnId)) return null
  return { itemId: event.itemId, turnId: event.turnId }
}

function itemIdFromKey(value: string): string {
  const separator = value.indexOf('\u0000')
  return separator === -1 ? value : value.slice(0, separator)
}

function belongsToSession(value: unknown, sessionId: string): boolean {
  if (!isRecord(value) || value.sessionId === undefined) return true
  return value.sessionId === sessionId
}

function exact(value: Record<string, unknown>, required: readonly string[]): boolean {
  return required.every(key => Object.prototype.hasOwnProperty.call(value, key)) && Object.keys(value).every(key => required.includes(key))
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export async function hydrateFinalItemFromResponse(items: unknown[] | undefined, target: FinalItemHydrationTarget, sessionId: string, onProjection?: () => void) {
  if (!items || items.length !== 1 || !isRecord(items[0]) || items[0].schemaVersion !== AGENT_STREAM_SCHEMA_VERSION || !hasExactKeys(items[0], SAFE_FINAL_ITEM_FIELDS)) return null
  const item = normalizeTimelineItem(items[0]), content = item?.content
  if (!item || !safeId(target.itemId) || !safeId(target.turnId) || item.id !== target.itemId || item.sessionId !== sessionId ||
    item.turnId !== target.turnId || item.type !== 'agent_message' || item.status !== 'completed' || item.phase !== 'final_answer' || !isRecord(content)) return null
  const objectiveTailorFinalOutcomes = parseObjectiveTailorFinalOutcomesFromContent(content)
  const genericContent = contentWithoutObjectiveTailorFinalOutcomes(content)
  const projectedContent = genericContent && projectFinalAnswerWithTaskGraphSources(genericContent)
  if (!projectedContent) return null
  onProjection?.()
  const { taskGraphSources, ...answerContent } = projectedContent
  const safeContent = taskGraphSources && await isCanonicalTaskGraphSourceManifestWeb(item.id, taskGraphSources)
    ? { ...answerContent, taskGraphSources, ...(objectiveTailorFinalOutcomes ? { objectiveTailorFinalOutcomes } : {}) }
    : { ...answerContent, ...(objectiveTailorFinalOutcomes ? { objectiveTailorFinalOutcomes } : {}) }
  return { ...item, content: safeContent }
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

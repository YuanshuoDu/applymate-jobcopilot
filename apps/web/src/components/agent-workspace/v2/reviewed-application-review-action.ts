import type { DraftArtifactPayload } from './draft-artifact-projection'
import { resolveTaskGraphPlanInspectionSelection, type TaskGraphIdentity } from './task-graph-plan-query'
import type { SupervisorTaskSummary, SupervisorTurnSummary } from './task-tree-projection'

interface ReviewedApplicationReviewRequest {
  readonly sessionId: string
  readonly sourceTurnId: string
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

interface ReviewedApplicationReviewReceipt {
  readonly turnId: string
  readonly disposition: 'started' | 'duplicate'
}

type DraftSelection = Omit<Parameters<typeof resolveTaskGraphPlanInspectionSelection>[0], 'turns'> & {
  readonly sourceTurnId: string | null
  readonly turns: readonly (SupervisorTurnSummary & { readonly reviewedApplicationSource?: unknown })[]
  readonly graph: TaskGraphIdentity | null
  readonly graphTasks: readonly SupervisorTaskSummary[]
  readonly currentBatchTurnId: string | null
}

/** Resolves only the owner-authenticated single-Job source for the version shown in the draft card. */
export function reviewedApplicationSourceTurnId(input: DraftSelection): string | null {
  const { sessionId, sourceTurnId, graph, graphTasks } = input
  if (!isIdentity(sourceTurnId) || graph?.sessionId !== sessionId || graph.turnId !== sourceTurnId) return null
  const matchingTurns = input.turns.filter(turn => turn.id === sourceTurnId && turn.sessionId === sessionId)
  const turn = matchingTurns[0]
  if (matchingTurns.length !== 1 || turn?.source !== 'user' || turn.status !== 'completed'
    || !isIdentity(turn.selectedJobId) || turn.selectedJobBatchPreparation || turn.reviewedApplicationSource !== true) return null

  const selection = resolveTaskGraphPlanInspectionSelection(input)
  if (selection.kind === 'unavailable' || (selection.kind === 'selected' && selection.turnId !== sourceTurnId)
    || (selection.kind === 'current' && input.currentBatchTurnId)) return null

  const roots = graphTasks.filter(task => task.id === graph.rootTaskId && task.sessionId === sessionId && task.turnId === sourceTurnId)
  const root = roots[0]
  // The tasks DTO projects a completed Root as "passed".
  return roots.length === 1 && root?.rootTaskId === root.id && root.parentTaskId === null
    && root.role === 'orchestrator' && root.taskType === 'root' && root.status === 'passed' ? sourceTurnId : null
}

export function canRequestReviewedApplicationReview(
  sourceTurnId: string | null,
  draft: DraftArtifactPayload | null | undefined,
): boolean {
  return isIdentity(sourceTurnId) && draft?.isCurrentVersion === true
    && draft.review?.status === 'passed' && /^sha256:[a-f0-9]{64}$/.test(draft.review.reviewHash)
    && draft.sourceEvidence.freshness === 'current'
}

let requestSequence = 0

export function createReviewedApplicationReviewId(): string {
  const id = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}-${++requestSequence}`
  return `reviewed-application-review-${id}`
}

export async function postReviewedApplicationReview(
  { sessionId, sourceTurnId, idempotencyKey, signal }: ReviewedApplicationReviewRequest,
  fetcher: typeof fetch = fetch,
): Promise<ReviewedApplicationReviewReceipt> {
  const body = JSON.stringify({ sourceTurnId, idempotencyKey })
  if (!isIdentity(sessionId) || !isIdentity(sourceTurnId) || !/^[!-~]{1,128}$/.test(idempotencyKey)
    || new TextEncoder().encode(body).byteLength > 1024) throw new Error('Review request is invalid')
  signal?.throwIfAborted()
  let response: Response
  try {
    response = await fetcher(`/api/agent/sessions/${encodeURIComponent(sessionId)}/reviewed-application-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      body,
      signal,
    })
  } catch {
    signal?.throwIfAborted()
    throw new Error('Review request could not be confirmed')
  }
  if (response.status !== 202 && response.status !== 200) throw new Error('Review request could not be confirmed')
  const result: unknown = await response.json().catch(() => null)
  signal?.throwIfAborted()
  const disposition = response.status === 202 ? 'started' : 'duplicate'
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || Object.keys(result).sort().join(',') !== 'disposition,turnId'
    || !('turnId' in result) || !isIdentity(result.turnId) || result.turnId === sourceTurnId
    || !('disposition' in result) || result.disposition !== disposition) throw new Error('Review request returned an invalid response')
  return { turnId: result.turnId, disposition }
}

function isIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

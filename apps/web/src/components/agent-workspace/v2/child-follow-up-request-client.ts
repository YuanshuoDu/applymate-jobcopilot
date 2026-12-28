import {
  childFollowUpRequestRegistry, type ChildFollowUpPrepareResult, type ChildFollowUpRequestScope,
  type ChildFollowUpRequestRegistry,
} from './child-follow-up-request-registry'

export interface ChildFollowUpRequest extends ChildFollowUpRequestScope {
  readonly clientMessageId: string
  readonly text: string
}
export type ChildFollowUpSendResult =
  | { readonly kind: 'accepted'; readonly clientMessageId: string; readonly persistence: 'tab' | 'memory' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'uncertain'; readonly persistence: 'tab' | 'memory' }
  | Exclude<ChildFollowUpPrepareResult, { readonly kind: 'ready' }>

export async function postChildTaskFollowUp(
  request: ChildFollowUpRequest,
  refreshTasks: () => void | Promise<void>,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  stillCurrent: () => boolean = () => true,
): Promise<'accepted' | 'conflict'> {
  const response = await fetcher(`/api/agent/sessions/${encodeURIComponent(request.sessionId)}/tasks/${encodeURIComponent(request.taskId)}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': request.clientMessageId },
    body: JSON.stringify({ clientMessageId: request.clientMessageId, expectedAttemptCount: request.attemptCount, text: request.text }),
    ...(signal ? { signal } : {}),
  })
  if (response.status === 409) {
    try {
      if (!signal?.aborted && stillCurrent()) await refreshTasks()
    } catch { /* Keep the rejected attempt locked if refresh fails. */ }
    return 'conflict'
  }
  if (!response.ok) throw new Error('Could not send worker follow-up')
  const body = await response.json().catch(() => null) as unknown
  const result = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {}
  if (result.taskId !== request.taskId || result.turnId !== request.turnId || result.targetAttemptCount !== request.attemptCount
    || typeof result.messageId !== 'string' || !result.messageId || !['accepted', 'duplicate'].includes(String(result.disposition))) {
    throw new Error('Worker follow-up acceptance did not match its target')
  }
  return 'accepted'
}

export async function sendChildTaskFollowUp(options: {
  readonly scope: ChildFollowUpRequestScope
  readonly text: string
  readonly sendAsNew?: boolean
  readonly refreshTasks: () => void | Promise<void>
  readonly stillCurrent?: () => boolean
  readonly registry?: ChildFollowUpRequestRegistry
  readonly fetcher?: typeof fetch
  readonly signal?: AbortSignal
}): Promise<ChildFollowUpSendResult> {
  const registry = options.registry ?? childFollowUpRequestRegistry
  const stillCurrent = options.stillCurrent ?? (() => true)
  const prepared = await registry.reserveForSend(options.scope, options.text, options.sendAsNew === true, stillCurrent)
  if (prepared.kind !== 'ready') return prepared
  if (!stillCurrent()) {
    registry.finish(options.scope, prepared.clientMessageId)
    return { kind: 'blocked', reason: 'scope_changed' }
  }
  try {
    const request = { ...options.scope, clientMessageId: prepared.clientMessageId, text: options.text.trim() }
    const outcome = await withAbort(() => postChildTaskFollowUp(request, options.refreshTasks, options.fetcher ?? fetch,
      options.signal, () => !options.signal?.aborted && stillCurrent()), options.signal)
    if (outcome === 'conflict') return { kind: 'conflict' }
    return { kind: 'accepted', clientMessageId: prepared.clientMessageId, persistence: prepared.persistence }
  } catch {
    return { kind: 'uncertain', persistence: prepared.persistence }
  } finally {
    registry.finish(options.scope, prepared.clientMessageId)
  }
}

async function withAbort<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation()
  if (signal.aborted) throw new Error('Follow-up wait was stopped')
  let onAbort: (() => void) | null = null
  const interrupted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('Follow-up wait was stopped'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([operation(), interrupted]) }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
}

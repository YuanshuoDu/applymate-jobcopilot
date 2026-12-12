import type { ApprovalLedgerActionRef } from './approval-ledger-view'

export type ApprovalDecision = 'approved' | 'rejected'

export interface ApprovalActionRequest {
  readonly sessionId: string
  readonly actionRef: ApprovalLedgerActionRef
  readonly expectedRevision: number
  readonly decision: ApprovalDecision
  readonly clientMessageId: string
}

export interface ApprovalActionResult {
  readonly disposition: 'resolved' | 'duplicate'
}

export class AgentApprovalActionError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, code?: string) {
    super('Approval decision request failed')
    this.name = 'AgentApprovalActionError'
    this.status = status
    this.code = code
  }
}

let clientMessageSequence = 0
const SUBMIT_NONCE_TTL_MS = 5 * 60 * 1000
const SUBMIT_NONCE_CACHE_LIMIT = 16
const APPROVAL_NO_LONGER_PENDING = 'approval_no_longer_pending'
const submitNonces = new Map<string, { nonce: string; expiresAt: number }>()
const reviewNonces = new Map<string, { nonce: string; expiresAt: number }>()

/** Generates a fresh id without exposing receipt or server identifiers. */
export function createAgentApprovalMessageId(): string {
  clientMessageSequence += 1
  const randomId = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `agent-approval-${randomId}-${clientMessageSequence}`
}

/** Prevents a late response from changing a later session or approval selection. */
export function isCurrentAgentApprovalRequest(
  currentEpoch: number,
  requestEpoch: number,
  currentSelectionKey: string,
  requestSelectionKey: string,
): boolean {
  return currentEpoch === requestEpoch && currentSelectionKey === requestSelectionKey
}

export async function postAgentApprovalDecision(
  request: ApprovalActionRequest,
  fetcher: typeof fetch = fetch,
): Promise<ApprovalActionResult> {
  try {
    if (request.actionRef.action === 'submit_application') return await postSubmitApplicationDecision(request, fetcher)
    const approvalUrl = `/api/agent/sessions/${encodeURIComponent(request.sessionId)}/approvals/${encodeURIComponent(request.actionRef.approvalId)}`
    const reviewKey = isReviewedApplication(request) && request.decision === 'approved'
      ? JSON.stringify([request.sessionId, request.actionRef.approvalId, request.actionRef.turnId, request.expectedRevision, request.decision, request.clientMessageId]) : null
    let receiptNonce: string | undefined
    if (reviewKey) {
      const cached = readCachedNonce(reviewNonces, reviewKey)
      try {
        const receipt = await readReceiptNonce(fetcher, approvalUrl, request.actionRef.approvalId)
        cacheNonce(reviewNonces, reviewKey, receipt.nonce, receipt.expiresAt)
        receiptNonce = receipt.nonce
      } catch (error: unknown) {
        if (!(error instanceof AgentApprovalActionError) || error.code !== APPROVAL_NO_LONGER_PENDING || !cached) throw error
        receiptNonce = cached.nonce
      }
    }
    const response = await fetcher(
      approvalUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': request.clientMessageId },
        body: JSON.stringify({
          clientMessageId: request.clientMessageId,
          expectedTurnId: request.actionRef.turnId,
          expectedRevision: request.expectedRevision,
          decision: request.decision,
          ...(receiptNonce ? { receiptNonce } : {}),
        }),
      },
    )
    const body = await response.json().catch(() => null) as unknown
    if (!response.ok || response.status !== 202) throw new AgentApprovalActionError(response.status)
    if (!isRecord(body) || (body.disposition !== 'resolved' && body.disposition !== 'duplicate')) throw new AgentApprovalActionError(response.status)
    if (reviewKey) reviewNonces.delete(reviewKey)
    return { disposition: body.disposition }
  } catch (error: unknown) {
    if (error instanceof AgentApprovalActionError) throw error
    throw new AgentApprovalActionError(0)
  }
}

async function postSubmitApplicationDecision(request: ApprovalActionRequest, fetcher: typeof fetch): Promise<ApprovalActionResult> {
  const approvalUrl = `/api/agent/sessions/${encodeURIComponent(request.sessionId)}/approvals/${encodeURIComponent(request.actionRef.approvalId)}`
  const key = JSON.stringify([request.sessionId, request.actionRef.approvalId, request.actionRef.turnId, request.expectedRevision, request.decision])
  let receiptNonce: string | undefined
  if (request.decision === 'approved') {
    const cachedNonce = readCachedNonce(submitNonces, key)
    try {
      const receipt = await readReceiptNonce(fetcher, approvalUrl, request.actionRef.approvalId)
      cacheNonce(submitNonces, key, receipt.nonce, receipt.expiresAt)
      receiptNonce = receipt.nonce
    } catch (error: unknown) {
      if (!(error instanceof AgentApprovalActionError) || error.code !== APPROVAL_NO_LONGER_PENDING || !cachedNonce) throw error
      receiptNonce = cachedNonce.nonce
    }
  }
  const response = await fetcher(`/api/agent/sessions/${encodeURIComponent(request.sessionId)}/actions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'approval_response', approvalId: request.actionRef.approvalId, decision: request.decision,
      expectedTurnId: request.actionRef.turnId, expectedRevision: request.expectedRevision,
      ...(receiptNonce ? { receiptNonce } : {}),
    }),
  })
  const body = await response.json().catch(() => null) as unknown
  if (request.decision === 'approved') {
    if (!response.ok || response.status !== 200 || !isRecord(body) || body.queued !== true
      || !isNonEmptyIdentifier(body.taskId) || typeof body.duplicate !== 'boolean') throw new AgentApprovalActionError(response.status)
    submitNonces.delete(key)
    return { disposition: body.duplicate ? 'duplicate' : 'resolved' }
  }
  if (!response.ok || response.status !== 202 || !isRecord(body)
    || body.disposition !== 'rejected' || typeof body.duplicate !== 'boolean') throw new AgentApprovalActionError(response.status)
  return { disposition: body.duplicate ? 'duplicate' : 'resolved' }
}

async function readReceiptNonce(fetcher: typeof fetch, url: string, approvalId: string): Promise<{ nonce: string; expiresAt: string }> {
  const response = await fetcher(url, { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' } })
  const body = await response.json().catch(() => null) as unknown
  if (response.status === 409 && isRecord(body) && isRecord(body.error) && body.error.code === APPROVAL_NO_LONGER_PENDING) {
    throw new AgentApprovalActionError(409, APPROVAL_NO_LONGER_PENDING)
  }
  if (response.status !== 200 || !isRecord(body) || body.approvalId !== approvalId
    || !isNonEmptyIdentifier(body.receiptNonce) || body.receiptNonce.length > 512 || typeof body.expiresAt !== 'string'
    || !Number.isFinite(Date.parse(body.expiresAt)) || Date.parse(body.expiresAt) <= Date.now()) throw new AgentApprovalActionError(response.ok ? 0 : response.status)
  return { nonce: body.receiptNonce, expiresAt: body.expiresAt }
}

function readCachedNonce(cache: Map<string, { nonce: string; expiresAt: number }>, key: string): { nonce: string } | null {
  const cached = cache.get(key)
  if (!cached || cached.expiresAt <= Date.now()) {
    cache.delete(key)
    return null
  }
  return cached
}

function cacheNonce(cache: Map<string, { nonce: string; expiresAt: number }>, key: string, nonce: string, expiresAt: string): void {
  const now = Date.now()
  const expiry = Math.min(Date.parse(expiresAt), now + SUBMIT_NONCE_TTL_MS)
  for (const [cacheKey, cached] of cache) if (cached.expiresAt <= now) cache.delete(cacheKey)
  if (expiry <= now) return
  cache.delete(key)
  cache.set(key, { nonce, expiresAt: expiry })
  while (cache.size > SUBMIT_NONCE_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function isReviewedApplication(request: ApprovalActionRequest): boolean {
  const { actionRef, sessionId } = request
  return actionRef.action === 'review_application' && isNonEmptyIdentifier(sessionId)
    && isNonEmptyIdentifier(actionRef.turnId) && isNonEmptyIdentifier(actionRef.taskId)
    && actionRef.approvalId === `reviewed-application-review:${actionRef.turnId}`
}

function isNonEmptyIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

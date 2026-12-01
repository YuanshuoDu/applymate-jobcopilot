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

  constructor(status: number) {
    super('Approval decision request failed')
    this.name = 'AgentApprovalActionError'
    this.status = status
  }
}

let clientMessageSequence = 0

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
    const url = `/api/agent/sessions/${encodeURIComponent(request.sessionId)}/approvals/${encodeURIComponent(request.actionRef.approvalId)}`
    const receiptNonce = request.decision === 'approved' && isMarkedReviewedApplicationReceipt(request)
      ? await readReceiptNonce(fetcher, url, request.actionRef.approvalId)
      : undefined
    const decisionBody = {
      clientMessageId: request.clientMessageId,
      expectedTurnId: request.actionRef.turnId,
      expectedRevision: request.expectedRevision,
      decision: request.decision,
      ...(receiptNonce ? { receiptNonce } : {}),
    }
    const response = await fetcher(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': request.clientMessageId },
        body: JSON.stringify(decisionBody),
      },
    )
    const responseBody = await response.json().catch(() => null) as unknown
    if (!response.ok || response.status !== 202) throw new AgentApprovalActionError(response.status)
    if (!isRecord(responseBody) || (responseBody.disposition !== 'resolved' && responseBody.disposition !== 'duplicate')) throw new AgentApprovalActionError(response.status)
    return { disposition: responseBody.disposition }
  } catch (error: unknown) {
    if (error instanceof AgentApprovalActionError) throw error
    throw new AgentApprovalActionError(0)
  }
}

function isMarkedReviewedApplicationReceipt(request: ApprovalActionRequest): boolean {
  const { sessionId, actionRef } = request
  return actionRef.action === 'review_application'
    && isNonEmptyIdentifier(sessionId)
    && isNonEmptyIdentifier(actionRef.turnId)
    && isNonEmptyIdentifier(actionRef.taskId)
    && actionRef.approvalId === `reviewed-application-review:${actionRef.turnId}`
}

async function readReceiptNonce(fetcher: typeof fetch, url: string, approvalId: string): Promise<string> {
  const response = await fetcher(url, { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' } })
  const body = await response.json().catch(() => null) as unknown
  if (response.status !== 200 || !isRecord(body) || body.approvalId !== approvalId
    || !isNonEmptyIdentifier(body.receiptNonce) || body.receiptNonce.length > 512) {
    throw new AgentApprovalActionError(response.ok ? 0 : response.status)
  }
  return body.receiptNonce
}

function isNonEmptyIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

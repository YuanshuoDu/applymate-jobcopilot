import { describe, expect, it, vi } from 'vitest'

import {
  AgentApprovalActionError,
  createAgentApprovalMessageId,
  isCurrentAgentApprovalRequest,
  postAgentApprovalDecision,
} from './approval-action'

const actionRef = { approvalId: 'approval-1', turnId: 'turn-1', taskId: null, action: 'submit_application' }
const ordinaryActionRef = { ...actionRef, action: 'search_jobs' }

describe('approval action command', () => {
  it('posts only the Broker contract with one id in body and header', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ disposition: 'resolved' }), { status: 202 }))
    const clientMessageId = createAgentApprovalMessageId()
    await expect(postAgentApprovalDecision({ sessionId: 'session/1', actionRef: ordinaryActionRef, expectedRevision: 7, decision: 'approved', clientMessageId }, fetcher)).resolves.toEqual({ disposition: 'resolved' })

    expect(fetcher).toHaveBeenCalledWith('/api/agent/sessions/session%2F1/approvals/approval-1', expect.objectContaining({
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': clientMessageId },
      body: JSON.stringify({ clientMessageId, expectedTurnId: 'turn-1', expectedRevision: 7, decision: 'approved' }),
    }))
    const request = fetcher.mock.calls[0]?.[1] as RequestInit
    expect(String(request.body)).not.toContain('scopeHash')
    expect(String(request.body)).not.toContain('taskId')
  })

  it('accepts duplicate acknowledgement but rejects non-202 or malformed responses generically', async () => {
    const duplicate = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ disposition: 'duplicate', message: 'private server detail' }), { status: 202 }))
    await expect(postAgentApprovalDecision({ sessionId: 'session-1', actionRef: ordinaryActionRef, expectedRevision: 1, decision: 'rejected', clientMessageId: 'message-duplicate' }, duplicate)).resolves.toEqual({ disposition: 'duplicate' })

    const conflict = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'wait_not_pending', message: 'private server detail' } }), { status: 409 }))
    await expect(postAgentApprovalDecision({ sessionId: 'session-1', actionRef: ordinaryActionRef, expectedRevision: 1, decision: 'rejected', clientMessageId: 'message-conflict' }, conflict)).rejects.toMatchObject({ status: 409 })
    await expect(postAgentApprovalDecision({ sessionId: 'session-1', actionRef: ordinaryActionRef, expectedRevision: 1, decision: 'rejected', clientMessageId: 'message-conflict-2' }, vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 202 })))).rejects.toBeInstanceOf(AgentApprovalActionError)
    await expect(postAgentApprovalDecision({ sessionId: 'session-1', actionRef: ordinaryActionRef, expectedRevision: 1, decision: 'rejected', clientMessageId: 'message-conflict-3' }, vi.fn<typeof fetch>().mockRejectedValue(new Error('private network detail')))).rejects.toMatchObject({ status: 0 })
  })

  it('uses the owner nonce and accepts only queued success or an exact queue replay', async () => {
    const request = { sessionId: 'session-submit-ack', actionRef, expectedRevision: 7, decision: 'approved' as const, clientMessageId: 'submit-ack' }
    const first = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ approvalId: actionRef.approvalId, receiptNonce: 'secret-nonce', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
      .mockRejectedValueOnce(new Error('lost acknowledgement'))
    await expect(postAgentApprovalDecision(request, first)).rejects.toMatchObject({ status: 0 })
    expect(first).toHaveBeenNthCalledWith(1, '/api/agent/sessions/session-submit-ack/approvals/approval-1', expect.objectContaining({ method: 'GET', cache: 'no-store' }))

    const brokerDuplicate = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'approval_no_longer_pending' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ disposition: 'duplicate' }, { status: 202 }))
    await expect(postAgentApprovalDecision(request, brokerDuplicate)).rejects.toBeInstanceOf(AgentApprovalActionError)
    expect(brokerDuplicate).toHaveBeenCalledTimes(2)

    const queuedReplay = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'approval_no_longer_pending' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ queued: true, taskId: 'submit-task-1', duplicate: true }))
    await expect(postAgentApprovalDecision(request, queuedReplay)).resolves.toEqual({ disposition: 'duplicate' })
    expect(queuedReplay).toHaveBeenNthCalledWith(2, '/api/agent/sessions/session-submit-ack/actions', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ type: 'approval_response', approvalId: 'approval-1', decision: 'approved', expectedTurnId: 'turn-1', expectedRevision: 7, receiptNonce: 'secret-nonce' }),
    }))
  })

  it('does not reuse a cached nonce after auth, lookup, expiry, or unknown errors', async () => {
    for (const [index, status] of [401, 403, 404, 410, 500, 409].entries()) {
      const request = { sessionId: `session-submit-no-fallback-${index}`, actionRef, expectedRevision: 7, decision: 'approved' as const, clientMessageId: `no-fallback-${index}` }
      const first = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ approvalId: actionRef.approvalId, receiptNonce: 'cached-nonce', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
        .mockRejectedValueOnce(new Error('lost acknowledgement'))
      await expect(postAgentApprovalDecision(request, first)).rejects.toMatchObject({ status: 0 })

      const retry = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: { code: 'untrusted_error' } }, { status }))
      await expect(postAgentApprovalDecision(request, retry)).rejects.toMatchObject({ status })
      expect(retry).toHaveBeenCalledTimes(1)
    }
  })

  it('routes submit rejection through Session actions without claiming a queue', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ disposition: 'rejected', duplicate: false }, { status: 202 }))
    await expect(postAgentApprovalDecision({ sessionId: 'session-submit-reject', actionRef, expectedRevision: 4, decision: 'rejected', clientMessageId: 'reject' }, fetcher)).resolves.toEqual({ disposition: 'resolved' })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith('/api/agent/sessions/session-submit-reject/actions', expect.objectContaining({ method: 'POST' }))
  })

  it('refreshes only an exact reviewed approval and sends the nonce to the canonical decision', async () => {
    const ref = { approvalId: 'reviewed-application-review:review-turn', turnId: 'review-turn', taskId: 'task-1', action: 'review_application' }
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ approvalId: ref.approvalId, receiptNonce: 'review-nonce', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
      .mockResolvedValueOnce(Response.json({ disposition: 'resolved' }, { status: 202 }))
    await expect(postAgentApprovalDecision({ sessionId: 'review-session', actionRef: ref, expectedRevision: 7,
      decision: 'approved', clientMessageId: 'review-command' }, fetcher)).resolves.toEqual({ disposition: 'resolved' })
    expect(fetcher).toHaveBeenNthCalledWith(1, '/api/agent/sessions/review-session/approvals/reviewed-application-review%3Areview-turn',
      expect.objectContaining({ method: 'GET', cache: 'no-store' }))
    expect(fetcher).toHaveBeenNthCalledWith(2, expect.any(String), expect.objectContaining({ method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'review-command' },
      body: JSON.stringify({ clientMessageId: 'review-command', expectedTurnId: 'review-turn', expectedRevision: 7,
        decision: 'approved', receiptNonce: 'review-nonce' }) }))
  })

  it('replays a lost reviewed acknowledgement only with the same command and an already-decided response', async () => {
    const ref = { approvalId: 'reviewed-application-review:review-turn', turnId: 'review-turn', taskId: 'task-1', action: 'review_application' }
    const request = { sessionId: 'review-replay', actionRef: ref, expectedRevision: 7, decision: 'approved' as const, clientMessageId: 'review-replay-id' }
    const first = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ approvalId: ref.approvalId, receiptNonce: 'replay-nonce', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
      .mockRejectedValueOnce(new Error('ack lost'))
    await expect(postAgentApprovalDecision(request, first)).rejects.toMatchObject({ status: 0 })
    const unavailable = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code: 'approval_no_longer_pending' } }, { status: 409 }))
    await expect(postAgentApprovalDecision({ ...request, clientMessageId: 'different-command' }, unavailable)).rejects.toMatchObject({ status: 409 })
    expect(unavailable).toHaveBeenCalledTimes(1)
    const retry = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'approval_no_longer_pending' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ disposition: 'duplicate' }, { status: 202 }))
    await expect(postAgentApprovalDecision(request, retry)).resolves.toEqual({ disposition: 'duplicate' })
    expect(retry).toHaveBeenNthCalledWith(2, expect.any(String), expect.objectContaining({ body: expect.stringContaining('replay-nonce') }))
  })

  it('does not refresh rejected Review or a Review whose approval and Turn do not match', async () => {
    const ref = { approvalId: 'reviewed-application-review:review-turn', turnId: 'review-turn', taskId: 'task-1', action: 'review_application' }
    for (const [actionRef, decision] of [[ref, 'rejected'], [{ ...ref, approvalId: 'reviewed-application-review:other' }, 'approved']] as const) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ disposition: 'resolved' }, { status: 202 }))
      await expect(postAgentApprovalDecision({ sessionId: 'review-no-refresh', actionRef, expectedRevision: 7,
        decision, clientMessageId: 'no-refresh' }, fetcher)).resolves.toEqual({ disposition: 'resolved' })
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' })
      expect(String(fetcher.mock.calls[0]?.[1]?.body)).not.toContain('receiptNonce')
    }
  })

  it('does not use a Review nonce on an unconfirmed refresh error', async () => {
    const ref = { approvalId: 'reviewed-application-review:review-turn', turnId: 'review-turn', taskId: 'task-1', action: 'review_application' }
    const request = { sessionId: 'review-refresh-error', actionRef: ref, expectedRevision: 7, decision: 'approved' as const, clientMessageId: 'refresh-error' }
    const first = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ approvalId: ref.approvalId, receiptNonce: 'cached', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
      .mockRejectedValueOnce(new Error('lost'))
    await expect(postAgentApprovalDecision(request, first)).rejects.toMatchObject({ status: 0 })
    const retry = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code: 'other' } }, { status: 409 }))
    await expect(postAgentApprovalDecision(request, retry)).rejects.toMatchObject({ status: 409 })
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('keeps the render-time session and selection fence deterministic', () => {
    expect(isCurrentAgentApprovalRequest(2, 2, 'session-1:approval-1:turn-1:7', 'session-1:approval-1:turn-1:7')).toBe(true)
    expect(isCurrentAgentApprovalRequest(3, 2, 'same', 'same')).toBe(false)
    expect(isCurrentAgentApprovalRequest(2, 2, 'new-selection', 'old-selection')).toBe(false)
  })
})

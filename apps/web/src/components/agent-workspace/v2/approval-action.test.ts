import { describe, expect, it, vi } from 'vitest'

import {
  AgentApprovalActionError,
  createAgentApprovalMessageId,
  isCurrentAgentApprovalRequest,
  postAgentApprovalDecision,
} from './approval-action'

const actionRef = { approvalId: 'approval-1', turnId: 'turn-1', taskId: null, action: 'submit_application' }
const markedReviewActionRef = {
  approvalId: 'reviewed-application-review:turn-1', turnId: 'turn-1', taskId: 'task-1', action: 'review_application',
}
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

  it('fetches a fresh nonce only for approval of the exact marked review receipt', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        approvalId: markedReviewActionRef.approvalId, receiptNonce: 'secret-nonce', scopeHash: 'private-scope-hash',
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ disposition: 'resolved' }), { status: 202 }))
    const clientMessageId = 'message-reviewed-approval'

    await expect(postAgentApprovalDecision({
      sessionId: 'session-1', actionRef: markedReviewActionRef, expectedRevision: 4, decision: 'approved', clientMessageId,
    }, fetcher)).resolves.toEqual({ disposition: 'resolved' })

    expect(fetcher).toHaveBeenNthCalledWith(1, '/api/agent/sessions/session-1/approvals/reviewed-application-review%3Aturn-1', {
      method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' },
    })
    expect(fetcher).toHaveBeenNthCalledWith(2,
      '/api/agent/sessions/session-1/approvals/reviewed-application-review%3Aturn-1',
      expect.objectContaining({
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': clientMessageId },
        body: JSON.stringify({
          clientMessageId, expectedTurnId: 'turn-1', expectedRevision: 4, decision: 'approved', receiptNonce: 'secret-nonce',
        }),
      }),
    )
    expect(String((fetcher.mock.calls[1]?.[1] as RequestInit).body)).not.toContain('private-scope-hash')
    expect(String((fetcher.mock.calls[1]?.[1] as RequestInit).body)).not.toContain('taskId')
  })

  it.each([
    ['ordinary non-submit approval', ordinaryActionRef, 'approved'],
    ['ordinary review', { ...markedReviewActionRef, approvalId: 'legacy-review-approval' }, 'approved'],
    ['rejected marked review', markedReviewActionRef, 'rejected'],
    ['marked review without a task tuple', { ...markedReviewActionRef, taskId: null }, 'approved'],
    ['other action with marked id', { ...markedReviewActionRef, action: 'tailor_resume' }, 'approved'],
  ] as const)('does not request a nonce for %s', async (_label, ref, decision) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ disposition: 'resolved' }), { status: 202 }))
    await postAgentApprovalDecision({
      sessionId: 'session-1', actionRef: ref, expectedRevision: 4, decision, clientMessageId: 'message-no-nonce',
    }, fetcher)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ method: 'POST' }))
    expect(String((fetcher.mock.calls[0]?.[1] as RequestInit).body)).not.toContain('receiptNonce')
  })

  it.each([
    ['wrong approval', { approvalId: 'other-approval', receiptNonce: 'secret-nonce' }],
    ['missing nonce', { approvalId: markedReviewActionRef.approvalId, receiptNonce: '' }],
    ['oversized nonce', { approvalId: markedReviewActionRef.approvalId, receiptNonce: 'x'.repeat(513) }],
  ])('stops before POST when nonce refresh returns %s', async (_label, payload) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }))
    await expect(postAgentApprovalDecision({
      sessionId: 'session-1', actionRef: markedReviewActionRef, expectedRevision: 4, decision: 'approved', clientMessageId: 'message-invalid-refresh',
    }, fetcher)).rejects.toMatchObject({ status: 0 })
    expect(fetcher).toHaveBeenCalledTimes(1)

    const failedRefresh = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 409 }))
    await expect(postAgentApprovalDecision({
      sessionId: 'session-1', actionRef: markedReviewActionRef, expectedRevision: 4, decision: 'approved', clientMessageId: 'message-refresh-failed',
    }, failedRefresh)).rejects.toMatchObject({ status: 409 })
    expect(failedRefresh).toHaveBeenCalledTimes(1)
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

  it('keeps the render-time session and selection fence deterministic', () => {
    expect(isCurrentAgentApprovalRequest(2, 2, 'session-1:approval-1:turn-1:7', 'session-1:approval-1:turn-1:7')).toBe(true)
    expect(isCurrentAgentApprovalRequest(3, 2, 'same', 'same')).toBe(false)
    expect(isCurrentAgentApprovalRequest(2, 2, 'new-selection', 'old-selection')).toBe(false)
  })
})

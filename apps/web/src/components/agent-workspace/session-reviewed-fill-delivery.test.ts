import { describe, expect, it } from 'vitest'
import { hasReviewedFillCandidate } from './session-reviewed-fill-delivery'
import type { AgentSessionDetail } from './session-view-model'

function session(id: string, status = 'approved', type = 'review_application', checkpoint = 'materials_ready'): AgentSessionDetail {
  return { approvals: [{ id, status, type }], applicationTasks: [{ id: 'task', status: 'waiting_for_user', checkpoint }] } as unknown as AgentSessionDetail
}

describe('reviewed Fill observation hint', () => {
  it('only considers an approved canonical review with a materials-ready task', () => {
    expect(hasReviewedFillCandidate(session('reviewed-application-review:turn_1'))).toBe(true)
    expect(hasReviewedFillCandidate(session('reviewed-application-review:turn_1', 'pending'))).toBe(false)
    expect(hasReviewedFillCandidate(session('reviewed-application-review:turn_1', 'approved', 'submit_application'))).toBe(false)
    expect(hasReviewedFillCandidate(session('reviewed-application-review:turn_1', 'approved', 'review_application', 'form_answer_required'))).toBe(false)
    expect(hasReviewedFillCandidate(undefined)).toBe(false)
  })

  it('rejects malformed, whitespace-containing and oversized review identifiers', () => {
    for (const id of ['other', 'reviewed-application-review:', 'reviewed-application-review: turn', 'reviewed-application-review:turn\n', `reviewed-application-review:${'x'.repeat(257)}`]) {
      expect(hasReviewedFillCandidate(session(id))).toBe(false)
    }
  })

  it('does not request delivery status for an incomplete Session detail', () => {
    const asSession = (value: unknown) => value as AgentSessionDetail
    expect(hasReviewedFillCandidate(asSession({ id: 'session', status: 'running', goal: 'Fixture task' }))).toBe(false)
    expect(hasReviewedFillCandidate(asSession({ applicationTasks: [{ status: 'waiting_for_user', checkpoint: 'materials_ready' }] }))).toBe(false)
    expect(hasReviewedFillCandidate(asSession({ approvals: [], applicationTasks: null }))).toBe(false)
    expect(hasReviewedFillCandidate(asSession({ approvals: null, applicationTasks: [] }))).toBe(false)
    expect(hasReviewedFillCandidate(asSession({ approvals: [null], applicationTasks: [null] }))).toBe(false)
    expect(hasReviewedFillCandidate(asSession({ approvals: [null], applicationTasks: [{ status: 'waiting_for_user', checkpoint: 'materials_ready' }] }))).toBe(false)
  })
})

import { describe, expect, it, vi } from 'vitest'

import type { DraftArtifactPayload } from './draft-artifact-projection'
import { canRequestReviewedApplicationReview, createReviewedApplicationReviewId, postReviewedApplicationReview, reviewedApplicationSourceTurnId } from './reviewed-application-review-action'

const request = { sessionId: 'session/exact', sourceTurnId: 'source-turn', idempotencyKey: 'review-command-1' }
const draft = {
  job: { company: 'Synthetic company', role: 'Engineer' }, isCurrentVersion: true,
  artifact: { artifactId: 'draft-1', version: 2, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}`,
    content: { text: 'Private draft' }, provenanceRefs: [], evidenceRefs: [] },
  review: { status: 'passed', reviewHash: `sha256:${'c'.repeat(64)}`, findings: [], evidenceRefs: [] },
  sourceEvidence: { freshness: 'current', items: [] },
} satisfies DraftArtifactPayload

describe('reviewed application review action', () => {
  it('uses the exact marked source Turn and its completed Root in the selected graph', () => {
    const sessionId = 'session-1', turnId = 'source-turn', rootTaskId = 'root-1'
    const turn = { id: turnId, sessionId, source: 'user', status: 'completed', selectedJobId: 'job-1', reviewedApplicationSource: true,
      goal: '', revision: 1, activeStepId: null, finalItemId: null, createdAt: '', updatedAt: '', completedAt: '' }
    const root = { id: rootTaskId, rootTaskId, turnId, sessionId, parentTaskId: null, role: 'orchestrator', taskType: 'root',
      status: 'passed', goal: '', hasResult: true }
    const exact = { sessionId, sourceTurnId: turnId, graph: { sessionId, graphItemId: 'graph-1', turnId, rootTaskId, revision: 3 },
      graphTasks: [root], turns: [turn], tasks: [root], items: [], currentBatchTurnId: null }
    expect(reviewedApplicationSourceTurnId(exact)).toBe(turnId)
    expect(reviewedApplicationSourceTurnId({ ...exact, selectedNodeId: 'task:root-1',
      selectedNode: { kind: 'task', id: 'task:root-1', label: 'Selected source', status: 'passed' } })).toBe(turnId)
    expect(reviewedApplicationSourceTurnId({ ...exact, selectedNodeId: 'turn:other' })).toBeNull()
    expect(reviewedApplicationSourceTurnId({ ...exact, graph: { ...exact.graph, turnId: 'other' } })).toBeNull()
    expect(reviewedApplicationSourceTurnId({ ...exact, turns: [turn, turn] })).toBeNull()
    expect(reviewedApplicationSourceTurnId({ ...exact, turns: [{ ...turn, reviewedApplicationSource: false }] })).toBeNull()
    expect(reviewedApplicationSourceTurnId({ ...exact, graphTasks: [{ ...root, status: 'running' }] })).toBeNull()
    expect(reviewedApplicationSourceTurnId({ ...exact, graphTasks: [{ ...root, sessionId: 'other' }] })).toBeNull()
    expect(reviewedApplicationSourceTurnId({ ...exact, currentBatchTurnId: 'batch-1' })).toBeNull()
  })

  it('uses only current, passed material with current sources for the exact selected Turn', () => {
    expect(canRequestReviewedApplicationReview(request.sourceTurnId, draft)).toBe(true)
    expect(canRequestReviewedApplicationReview(null, draft)).toBe(false)
    expect(canRequestReviewedApplicationReview(' ', draft)).toBe(false)
    expect(canRequestReviewedApplicationReview(request.sourceTurnId, null)).toBe(false)
    for (const change of [
      { isCurrentVersion: false },
      { review: null },
      { review: { ...draft.review, status: 'needs_revision' } },
      { review: { ...draft.review, status: 'stale' } },
      { review: { ...draft.review, reviewHash: 'invalid' } },
      { sourceEvidence: { freshness: 'stale', items: [] } },
      { sourceEvidence: { freshness: 'unavailable', items: [] } },
    ] satisfies Array<Partial<DraftArtifactPayload>>) {
      expect(canRequestReviewedApplicationReview(request.sourceTurnId, { ...draft, ...change })).toBe(false)
    }
  })

  it.each([[202, 'started'], [200, 'duplicate']] as const)('accepts the exact %i %s route receipt', async (status, disposition) => {
    const body = { turnId: 'review-turn', disposition }
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status }))
    const controller = new AbortController()
    await expect(postReviewedApplicationReview({ ...request, signal: controller.signal }, fetcher)).resolves.toEqual(body)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/agent/sessions/session%2Fexact/reviewed-application-review', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceTurnId: request.sourceTurnId, idempotencyKey: request.idempotencyKey }),
    })
  })

  it('generates distinct bounded opaque command identifiers', () => {
    const id = createReviewedApplicationReviewId()
    expect(id).toMatch(/^[!-~]{1,128}$/)
    expect(id).not.toBe(createReviewedApplicationReviewId())
  })

  it.each([
    { sessionId: '' }, { sourceTurnId: ' source-turn' }, { sourceTurnId: 'x'.repeat(257) },
    { sourceTurnId: 'x\u0000y' }, { idempotencyKey: 'key with spaces' }, { idempotencyKey: 'x'.repeat(129) },
  ])('does not send malformed identity input %j', async change => {
    const fetcher = vi.fn<typeof fetch>()
    await expect(postReviewedApplicationReview({ ...request, ...change }, fetcher)).rejects.toThrow('Review request is invalid')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([
    [200, { turnId: 'review-turn', disposition: 'started' }],
    [202, { turnId: 'review-turn', disposition: 'duplicate' }],
    [202, { turnId: request.sourceTurnId, disposition: 'started' }],
    [202, { turnId: 'review-turn', disposition: 'started', approval: true }],
    [202, { turnId: 'review-turn', disposition: 'approved' }],
    [202, { turnId: '', disposition: 'started' }],
    [201, { turnId: 'review-turn', disposition: 'started' }],
    [409, { error: 'private conflict detail' }],
    [500, { error: 'private error detail' }],
  ] as const)('rejects a response outside the exact route contract (%i, %j)', async (status, body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status }))
    await expect(postReviewedApplicationReview(request, fetcher)).rejects.toThrow('Review request')
  })

  it('ignores a valid receipt after the scope is aborted while decoding it', async () => {
    const controller = new AbortController()
    const result = Response.json({ turnId: 'review-turn', disposition: 'started' }, { status: 202 })
    const parse = result.json.bind(result)
    vi.spyOn(result, 'json').mockImplementation(async () => { controller.abort(); return parse() })
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(result)
    await expect(postReviewedApplicationReview({ ...request, signal: controller.signal }, fetcher)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('does not expose transport errors and sends no extra request fields', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('private network detail'))
    const extendedRequest = { ...request, material: 'private', nonce: 'private' }
    await expect(postReviewedApplicationReview(extendedRequest, fetcher))
      .rejects.toThrow('Review request could not be confirmed')
    expect(fetcher.mock.calls[0]?.[1]?.body).toEqual(JSON.stringify({ sourceTurnId: request.sourceTurnId, idempotencyKey: request.idempotencyKey }))
  })
})

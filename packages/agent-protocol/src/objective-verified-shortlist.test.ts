import { describe, expect, it, vi } from 'vitest'

import { OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA, parseObjectiveVerifiedShortlistReceipt } from './index.js'
import type { ObjectiveVerifiedShortlistAuthority, ObjectiveVerifiedShortlistReceipt } from './index.js'

const sourceTurnId = 'c9387f34-0252-4920-bfc2-c619d7cdb5ea'
const rootTaskId = 'root:c9387f34-0252-4920-bfc2-c619d7cdb5ea'
const authority: ObjectiveVerifiedShortlistAuthority = {
  userId: 'owner-1',
  source: {
    sessionId: 'session-1', sourceTurnId, rootTaskId, graphItemId: 'task-graph-' + 'a'.repeat(64), graphRevision: 4,
  },
  graphDigest: 'b'.repeat(64),
  terminalEventId: 'turn:' + sourceTurnId + ':event:turn-completed',
  finalItemId: 'turn:' + sourceTurnId + ':item:final:turn:' + sourceTurnId + ':step:' + rootTaskId + ':1',
  finalEvidenceDigest: 'c'.repeat(64),
}

const alpha = {
  jobId: 'job-a', score: 9, materialDigest: 'sha256:' + 'd'.repeat(64),
  analyst: { nodeKey: 'analysis-a', taskId: 'analyst-a', attemptCount: 1, proofDigest: 'e'.repeat(64) },
}
const beta = {
  jobId: 'job-b', score: 8.5, materialDigest: 'sha256:' + 'f'.repeat(64),
  analyst: { nodeKey: 'analysis-b', taskId: 'analyst-b', attemptCount: 2, proofDigest: '1'.repeat(64) },
}
const receipt: ObjectiveVerifiedShortlistReceipt = {
  schemaVersion: OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA, authority, candidates: [alpha, beta],
}

describe('completed Objective shortlist receipt', () => {
  it('parses two verified Jobs against separately supplied terminal authority and freezes a detached copy', () => {
    const result = parseObjectiveVerifiedShortlistReceipt(JSON.parse(JSON.stringify(receipt)), authority)
    expect(authority.finalItemId.length).toBeGreaterThan(128)
    expect(result).toEqual(receipt)
    expect(result?.authority).not.toBe(authority)
    expect([result, result?.authority, result?.authority.source, result?.candidates,
      result?.candidates[0], result?.candidates[0]?.analyst].every(Object.isFrozen)).toBe(true)
  })

  it('permits a third Job and the same exact Analyst proof on multiple distinct findings', () => {
    const third = { ...beta, jobId: 'job-c', materialDigest: 'sha256:' + '2'.repeat(64) }
    const value = { ...receipt, candidates: [alpha, beta, third] }
    expect(parseObjectiveVerifiedShortlistReceipt(value, authority)).toEqual(value)
  })

  it.each([
    ['foreign owner', { ...authority, userId: 'owner-2' }],
    ['foreign Session', { ...authority, source: { ...authority.source, sessionId: 'session-2' } }],
    ['different Turn', { ...authority, source: { ...authority.source, sourceTurnId: 'turn-2' } }],
    ['different Root', { ...authority, source: { ...authority.source, rootTaskId: 'root-2' } }],
    ['different graph', { ...authority, source: { ...authority.source, graphItemId: 'task-graph-' + '2'.repeat(64) } }],
    ['stale graph revision', { ...authority, source: { ...authority.source, graphRevision: 5 } }],
    ['drifted graph contents', { ...authority, graphDigest: '3'.repeat(64) }],
    ['wrong terminal event', { ...authority, terminalEventId: 'foreign-terminal-event' }],
    ['wrong final Item', { ...authority, finalItemId: 'other-final-item' }],
    ['drifted final evidence', { ...authority, finalEvidenceDigest: '4'.repeat(64) }],
  ])('rejects %s even with a well-formed receipt', (_label, actual) => {
    expect(parseObjectiveVerifiedShortlistReceipt(receipt, actual)).toBeNull()
  })

  it.each([
    ['wrong schema', { ...receipt, schemaVersion: 'interactive_discovery_shortlist' }],
    ['extra receipt fields', { ...receipt, selectedJobIds: ['job-a', 'job-b'] }],
    ['extra authority fields', { ...receipt, authority: { ...authority, capability: 'prepare' } }],
    ['missing terminal event', { ...receipt, authority: { ...authority, terminalEventId: '' } }],
    ['invalid graph identity', { ...receipt, authority: { ...authority, source: { ...authority.source, graphItemId: 'task-graph:root' } } }],
    ['invalid final digest', { ...receipt, authority: { ...authority, finalEvidenceDigest: 'wrong' } }],
    ['one Job', { ...receipt, candidates: [alpha] }],
    ['four Jobs', { ...receipt, candidates: [alpha, beta, { ...beta, jobId: 'job-c' }, { ...beta, jobId: 'job-d' }] }],
    ['duplicate Job', { ...receipt, candidates: [alpha, { ...beta, jobId: alpha.jobId }] }],
    ['invalid Job ID', { ...receipt, candidates: [alpha, { ...beta, jobId: 'job/b' }] }],
    ['extra candidate fields', { ...receipt, candidates: [alpha, { ...beta, description: 'private' }] }],
    ['non-finite score', { ...receipt, candidates: [alpha, { ...beta, score: NaN }] }],
    ['out-of-range score', { ...receipt, candidates: [alpha, { ...beta, score: 10.1 }] }],
    ['missing material prefix', { ...receipt, candidates: [alpha, { ...beta, materialDigest: 'f'.repeat(64) }] }],
    ['unbound Analyst proof', { ...receipt, candidates: [alpha, { ...beta, analyst: { ...beta.analyst, proofDigest: '' } }] }],
    ['unbound Analyst attempt', { ...receipt, candidates: [alpha, { ...beta, analyst: { ...beta.analyst, attemptCount: 0 } }] }],
    ['Analyst is the Root', { ...receipt, candidates: [alpha, { ...beta, analyst: { ...beta.analyst, taskId: rootTaskId } }] }],
    ['conflicting node identity', { ...receipt, candidates: [alpha, { ...beta, analyst: { ...beta.analyst, nodeKey: alpha.analyst.nodeKey } }] }],
    ['conflicting task identity', { ...receipt, candidates: [alpha, { ...beta, analyst: { ...beta.analyst, taskId: alpha.analyst.taskId } }] }],
    ['wrong ranking', { ...receipt, candidates: [beta, alpha] }],
    ['wrong tie order', { ...receipt, candidates: [{ ...beta, score: alpha.score }, alpha] }],
  ])('rejects %s', (_label, value) => {
    expect(parseObjectiveVerifiedShortlistReceipt(value, authority)).toBeNull()
  })

  it('rejects sparse or decorated arrays and never invokes accessors in data fields', () => {
    const getter = vi.fn(() => 'sha256:' + 'd'.repeat(64))
    const accessor = Object.defineProperty({ ...alpha }, 'materialDigest', { enumerable: true, get: getter })
    const arrayGetter = vi.fn(() => alpha)
    const arrayWithAccessor = Object.defineProperty([alpha, beta], '0', { enumerable: true, get: arrayGetter })

    expect(parseObjectiveVerifiedShortlistReceipt({ ...receipt, candidates: [alpha, , beta] }, authority)).toBeNull()
    expect(parseObjectiveVerifiedShortlistReceipt({ ...receipt, candidates: Object.assign([alpha, beta], { extra: true }) }, authority)).toBeNull()
    expect(parseObjectiveVerifiedShortlistReceipt({ ...receipt, candidates: [accessor, beta] }, authority)).toBeNull()
    expect(parseObjectiveVerifiedShortlistReceipt({ ...receipt, candidates: arrayWithAccessor }, authority)).toBeNull()
    expect(getter).not.toHaveBeenCalled()
    expect(arrayGetter).not.toHaveBeenCalled()
  })
})

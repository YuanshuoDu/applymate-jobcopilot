import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; enabled: boolean; cache: boolean }>,
  state: { data: null as unknown, loading: true, error: null as unknown, refetch: vi.fn() },
}))

vi.mock('@/lib/hooks', () => ({
  useApi: (url: string, options: { enabled?: boolean; cache?: boolean } = {}) => {
    api.calls.push({ url, enabled: options.enabled !== false, cache: options.cache !== false })
    return api.state
  },
}))

import { OBJECTIVE_JOURNEY_REPORT_SCHEMA } from '@/lib/agent/session/objective-journey-report-contract'
import {
  buildObjectiveJourneyReportUrl,
  focusObjectiveFillEvidence,
  ObjectiveJourneyReport,
} from './ObjectiveJourneyReport'

const identity = { sessionId: 'session-1', finalItemId: 'final-source-1', graphRevision: 8 }
const sourceCounts = {
  discoveredJobs: { knownCount: 4, coverage: 'complete' as const },
  analyzedJobs: { knownCount: 3, coverage: 'partial' as const },
}
const slots = [{ ordinal: 1, tailoringStatus: 'ready' as const }, { ordinal: 2, tailoringStatus: 'stale' as const }]
const journey = {
  schemaVersion: OBJECTIVE_JOURNEY_REPORT_SCHEMA, finalItemId: identity.finalItemId, graphRevision: identity.graphRevision,
  sourceCounts, reviewCoverage: 'partial', slots: [
    { ordinal: 1, tailoringStatus: 'ready', job: { company: 'Example Company', role: 'Engineer' },
      reviewStatus: 'approved', reviewTurnId: 'review-turn-1', retirementReason: null, applicationStatus: 'submitted',
      submissionEvidence: { fillTurnId: 'fill-turn-1', finalItemId: 'fill-final-1' } },
    { ordinal: 2, tailoringStatus: 'stale', job: { company: 'Other Company', role: 'Engineer' },
      reviewStatus: 'expired', reviewTurnId: 'review-turn-2', retirementReason: 'resume_material_changed', applicationStatus: 'not_started',
      submissionEvidence: null },
  ],
}

function view() {
  return <ObjectiveJourneyReport {...identity} sourceCounts={sourceCounts} slots={slots} lang="en" />
}

describe('ObjectiveJourneyReport', () => {
  beforeEach(() => {
    api.calls = []
    api.state = { data: null, loading: true, error: null, refetch: vi.fn() }
  })

  it('loads the owner-scoped final-item report without writing and renders verified slot outcomes', () => {
    api.state = { data: { report: journey }, loading: false, error: null, refetch: vi.fn() }
    const html = renderToStaticMarkup(view())
    expect(buildObjectiveJourneyReportUrl(identity.sessionId, identity.finalItemId)).toBe(
      '/api/agent/sessions/session-1/final-items/final-source-1/objective-report')
    expect(api.calls).toContainEqual({ url: buildObjectiveJourneyReportUrl(identity.sessionId, identity.finalItemId), enabled: true, cache: false })
    expect(html).toContain('data-objective-journey-report="available"')
    expect(html).toContain('Example Company — Engineer')
    expect(html).toContain('Review coverage: Partial')
    expect(html).toContain('Shortlisted')
    expect(html).toContain('Ready')
    expect(html).toContain('Site-confirmed')
    expect(html).toContain('Unresolved')
    expect(html).toContain('<dt>Review</dt><dd>Approved</dd>')
    expect(html).toContain('<dt>Application</dt><dd>Site-confirmed</dd>')
    expect(html).toContain('<dt>Review</dt><dd>Expired</dd>')
    expect(html).toContain('Review expiry reason: Resume changed after review')
    expect(html).toContain('The material changed; request a fresh review.')
    expect(html).toContain('Material changed</dt><dd>1</dd>')
    expect(html).toContain('Unresolved</dt><dd>0</dd>')
    expect(html).toContain('Submission confirmed with verified fill evidence.')
    expect(html).toContain('View fill evidence')
    expect(html).not.toContain('fill-final-1')
    expect(html).not.toContain('review-turn-1')
    expect(html).not.toContain('href=')
  })

  it('accepts V1 slots without comparing unavailable manifest source counts', () => {
    const legacyView = <ObjectiveJourneyReport {...identity} slots={slots} lang="en" />
    api.state = { data: { report: journey }, loading: false, error: null, refetch: vi.fn() }
    const html = renderToStaticMarkup(legacyView)
    expect(html).toContain('data-objective-journey-report="available"')
    expect(html).toContain('Example Company — Engineer')
    expect(html).toContain('Submission confirmed with verified fill evidence.')
  })

  it.each([
    { statuses: ['uncertain'], en: '0 observed; some outcomes unavailable', zh: '0 条已确认；部分结果不可用' },
    { statuses: ['submitted', 'uncertain'], en: '1 observed; some outcomes unavailable', zh: '1 条已确认；部分结果不可用' },
    { statuses: ['unknown'], en: '0 observed; some outcomes unavailable', zh: '0 条已确认；部分结果不可用' },
    { statuses: ['submitted', 'failed'], en: '1', zh: '1' },
    { statuses: ['failed'], en: '0', zh: '0' },
  ])('renders the site-confirmed total for $statuses in both languages', ({ statuses, en, zh }) => {
    const reportSlots = statuses.map((applicationStatus, index) => ({
      ...journey.slots[0]!, ordinal: index + 1, tailoringStatus: 'ready' as const, applicationStatus,
      reviewTurnId: `review-turn-${index + 1}`,
      submissionEvidence: applicationStatus === 'submitted' ? journey.slots[0]!.submissionEvidence : null,
    }))
    api.state.data = { report: { ...journey, reviewCoverage: 'complete', slots: reportSlots } }
    api.state.loading = false
    for (const [lang, label, expected] of [['en', 'Site-confirmed', en], ['zh', '网站已确认', zh]] as const) {
      const html = renderToStaticMarkup(<ObjectiveJourneyReport {...identity} sourceCounts={sourceCounts} slots={reportSlots} lang={lang} />)
      expect(html).toContain(`<dt>${label}</dt><dd>${expected}</dd>`)
    }
  })

  it('shows observed confirmations and an unresolved count when some application states are unknown', () => {
    const report = { ...journey, reviewCoverage: 'partial', slots: [
      journey.slots[0], { ...journey.slots[1], reviewStatus: 'unknown', reviewTurnId: null, retirementReason: null,
        applicationStatus: 'unknown' },
    ] }
    api.state = { data: { report }, loading: false, error: null, refetch: vi.fn() }
    const html = renderToStaticMarkup(view())
    expect(html).toContain('1 observed; some outcomes unavailable')
    expect(html).toContain('Unresolved</dt><dd>1</dd>')
  })

  it('hides report data when item, revision, counts, or slots do not match the final item', () => {
    const mismatches = [
      { ...journey, finalItemId: 'different-final' },
      { ...journey, graphRevision: identity.graphRevision - 1 },
      { ...journey, sourceCounts: { ...sourceCounts, analyzedJobs: { knownCount: 9, coverage: 'complete' } } },
      { ...journey, slots: [{ ...journey.slots[0]!, tailoringStatus: 'stale' }] },
    ]
    for (const report of mismatches) {
      api.state = { data: { report }, loading: false, error: null, refetch: vi.fn() }
      const html = renderToStaticMarkup(view())
      expect(html).toContain('data-objective-journey-report="unavailable"')
      expect(html).not.toContain('Application: Submitted')
    }
  })

  it('keeps loading, malformed, and failed responses explicit and bounded', () => {
    const loading = renderToStaticMarkup(view())
    expect(loading).toContain('Loading the verified application report')
    api.state = { data: { report: { ...journey, privateProof: 'PRIVATE' } }, loading: false, error: null, refetch: vi.fn() }
    const malformed = renderToStaticMarkup(view())
    expect(malformed).toContain('The application report is unavailable.')
    expect(malformed).not.toContain('PRIVATE')
    api.state = { data: { report: journey }, loading: true, error: 'unavailable', refetch: vi.fn() }
    expect(renderToStaticMarkup(view())).toContain('The application report is unavailable.')
  })

  it('focuses only the exact mounted fill item and returns false when transcript evidence is absent', () => {
    const target = {
      getAttribute: vi.fn((name: string) => name === 'data-agent-harness-item' ? 'fill-final-1' : null),
      hasAttribute: vi.fn(() => false), setAttribute: vi.fn(), scrollIntoView: vi.fn(), focus: vi.fn(),
    }
    const root = { querySelectorAll: vi.fn(() => [target]) } as unknown as Document
    expect(focusObjectiveFillEvidence('fill-final-1', root)).toBe(true)
    expect(target.setAttribute).toHaveBeenCalledWith('tabindex', '-1')
    expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' })
    expect(target.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(focusObjectiveFillEvidence('missing-final', { querySelectorAll: () => [] } as unknown as Document)).toBe(false)
  })
})

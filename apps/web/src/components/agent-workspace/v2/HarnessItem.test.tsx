import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

const journeyReportApi = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; enabled: boolean }>,
  state: { data: null as unknown, loading: true, error: null as unknown, refetch: vi.fn() },
}))

vi.mock('@/lib/hooks', () => ({
  useApi: (url: string, options: { enabled?: boolean } = {}) => {
    journeyReportApi.calls.push({ url, enabled: options.enabled !== false })
    return journeyReportApi.state
  },
}))

import { I18nProvider, translate } from '@/lib/i18n'
import { TASK_GRAPH_SOURCES_SCHEMA_VERSION } from '@/lib/agent/session/final-task-graph-source-manifest'
import { OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V2_SCHEMA } from '@jobcopilot/agent-protocol'
import { HarnessItem, ToolLifecycleCard, reducePlanSteps } from './HarnessItem'
import type { TimelineItem } from './timeline-reducer'

function item(overrides: Partial<TimelineItem> = {}): TimelineItem {
  return {
    schemaVersion: 'agent-harness.v2', id: 'item-1', sessionId: 'session-1', turnId: 'turn-1', stepId: null, taskId: null,
    type: 'agent_message', status: 'completed', phase: 'commentary', revision: 1, content: { parts: [{ type: 'text', text: 'Hello' }] },
    startedAt: null, completedAt: null, createdAt: '2026-09-03T00:00:00.000Z', updatedAt: '2026-09-03T00:00:00.000Z', source: 'replay', sequence: null, ...overrides,
  }
}

describe('HarnessItem renderers', () => {
  it('visually distinguishes commentary and highlights a final item', () => {
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'final_answer' })} highlightedFinal /></I18nProvider>)
    expect(html).toContain('data-agent-phase="final"')
    expect(html).toContain('data-agent-final="true"')
    expect(html).toContain('Final answer')
  })

  it('renders the same plain accessible summary for live and replay content without changing response text', () => {
    const summary = 'Verified two facts. Contact alex@example.test +353 871234567; Bearer summary-token; password=private-value; **Keep this literal.**'
    const live = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({
      phase: 'final_answer', content: { text: 'Assistant response stays exact.', final: { summary, goal: 'PRIVATE_GOAL' } },
    })} /></I18nProvider>)
    const replay = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({
      phase: 'final_answer', content: { text: 'Assistant response stays exact.', summary },
    })} /></I18nProvider>)

    expect(live).toBe(replay)
    expect(live).toContain('<section aria-label="Summary" data-agent-final-summary="true"><strong>Summary</strong><p>Verified two facts. Contact [REDACTED_EMAIL] [REDACTED_PHONE]; Bearer [REDACTED]; password=[REDACTED]; **Keep this literal.**</p></section>')
    expect(live).toContain('Assistant response stays exact.')
    expect(live).not.toContain('PRIVATE_GOAL')
    expect(live).not.toContain('alex@example.test')
    expect(live).not.toContain('871234567')
    expect(live).not.toContain('private-value')
    expect(live).not.toContain('<strong>Keep this literal.</strong>')
  })

  it('binds citation controls to the completed answer manifest in live and replay views', () => {
    const answerEvidence = {
      schemaVersion: 1 as const,
      sources: [{ key: 'S1', kind: 'job' as const, label: 'Senior Engineer', excerpt: 'Literal **text** and <b>markup</b>.' }],
    }
    const content = { text: 'This role matches [[source:S1]]. Unknown [[source:S2]].', answerEvidence }
    const live = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'final_answer', source: 'transient', content })} /></I18nProvider>)
    const replay = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'final_answer', source: 'replay', content })} /></I18nProvider>)

    expect(live).toBe(replay)
    expect(live).toContain('data-agent-source-marker="S1"')
    expect(live).not.toContain('[[source:S2]]')
    expect(live).not.toContain('data-agent-source-marker="S2"')
    expect(live).toContain('Agent-linked source. This reference was selected by the model; its support for the claim has not been independently verified.')
    expect(live).toContain('Literal **text** and &lt;b&gt;markup&lt;/b&gt;.')
    expect(live).not.toContain('<b>markup</b>')
    const controlId = /<button[^>]*data-agent-source-marker="S1"[^>]*aria-controls="([^"]+)"/.exec(live)?.[1]
    const disclosureId = /<details id="([^"]+)"[^>]*data-agent-answer-evidence="true"/.exec(live)?.[1]
    expect(controlId).toBeTruthy()
    expect(controlId).toBe(disclosureId)
  })

  it('keeps absent, unmatched, and non-final manifests out of answer citations', () => {
    const answerEvidence = {
      schemaVersion: 1 as const,
      sources: [{ key: 'S1', kind: 'job' as const, label: 'Senior Engineer', excerpt: 'A bounded preview.' }],
    }
    const content = { text: 'Answer [[source:S1]].', answerEvidence }
    const cases = [
      item({ phase: 'final_answer', content: { text: content.text } }),
      item({ phase: 'final_answer', content: { text: 'No marker here.', answerEvidence } }),
      item({ phase: 'commentary', content }),
      item({ phase: 'final_answer', status: 'running', content }),
    ]

    for (const candidate of cases) {
      const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={candidate} /></I18nProvider>)
      expect(html).not.toContain('data-agent-answer-evidence')
      expect(html).not.toContain('data-agent-source-marker')
    }
  })

  it('shows related task disclosure only on a completed final answer and never prints its selector', () => {
    const sourceKey = `src_${'B'.repeat(43)}`
    const content = {
      text: 'Answer remains unchanged.',
      taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 2, sources: [
        { sourceKey, nodeIndex: 0, role: 'analyst', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'partial' },
      ] },
    }
    const final = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'final_answer', content })} /></I18nProvider>)
    const running = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'final_answer', status: 'running', content })} /></I18nProvider>)
    const commentary = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'commentary', content })} /></I18nProvider>)

    expect(final).toContain('Related task records')
    expect(final).toContain('These tasks are related to this answer')
    expect(final).toContain('Answer remains unchanged.')
    expect(final).not.toContain(sourceKey)
    expect(final).not.toContain('graphRevision')
    expect(running).not.toContain('data-agent-related-task-sources')
    expect(commentary).not.toContain('data-agent-related-task-sources')
  })

  it('shows Objective Tailor outcomes only on completed final answers', () => {
    const content = { text: 'Answer',
      objectiveTailorFinalOutcomes: { schemaVersion: 'agent-harness.v2.objective-tailor-final-outcomes.v1', slots: [{ ordinal: 1, status: 'ready' }] },
      taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 2, sources: [
        { sourceKey: 'src_' + 'C'.repeat(43), nodeIndex: 0, role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' },
      ] },
    }
    const final = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'final_answer', taskId: 'root-1', content })} /></I18nProvider>)
    const running = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'final_answer', status: 'running', taskId: 'root-1', content })} /></I18nProvider>)
    const commentary = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ phase: 'commentary', content })} /></I18nProvider>)
    expect(final).toContain('data-agent-objective-tailor-final-outcomes="true"')
    expect(final).toContain('Job 1: Ready')
    expect(final).toContain('Request application review')
    expect(final).not.toContain('View related task evidence')
    expect(running).not.toContain('data-agent-objective-tailor-final-outcomes')
    expect(commentary).not.toContain('data-agent-objective-tailor-final-outcomes')
  })

  it('pairs per-card source links with unique UI targets when an item is rendered twice', () => {
    const content = { text: 'Answer', objectiveTailorFinalOutcomes: {
      schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V2_SCHEMA, graphRevision: 2,
      slots: [{ ordinal: 1, status: 'ready' }], sourceCounts: {
        discoveredJobs: { knownCount: 1, coverage: 'complete' },
        analyzedJobs: { knownCount: 1, coverage: 'complete' },
      },
    }, taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 2, sources: [
      { sourceKey: 'src_' + 'D'.repeat(43), nodeIndex: 0, role: 'analyst', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' },
    ] } }
    const duplicate = item({ id: 'same-final-item', sessionId: 'session-1', turnId: 'source-turn-1', taskId: 'root-1',
      phase: 'final_answer', content })
    const html = renderToStaticMarkup(<I18nProvider><><HarnessItem item={duplicate} /><HarnessItem item={duplicate} /></></I18nProvider>)
    const links = [...html.matchAll(/<a href="#([^"]+)">View related task evidence<\/a>/g)].map(match => match[1])
    const targets = [...html.matchAll(/<section\b([^>]*data-agent-related-task-sources="true"[^>]*)>/g)]
      .map(match => /(?:^|\s)id="([^"]+)"/.exec(match[1]!)?.[1])
    expect(links).toHaveLength(2)
    expect(new Set(links).size).toBe(2)
    expect(targets).toEqual(links)
    expect(links.every(id => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id!) && decodeURIComponent(id!) === id)).toBe(true)
    expect(links.every(id => !id?.includes('same-final-item'))).toBe(true)
  })

  it('keeps source-group actions bounded and independently wired per final card', () => {
    const scout = `src_${'F'.repeat(43)}`
    const content = { text: 'Answer', objectiveTailorFinalOutcomes: {
      schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V2_SCHEMA, graphRevision: 2,
      slots: [{ ordinal: 1, status: 'ready' }], sourceCounts: {
        discoveredJobs: { knownCount: 1, coverage: 'complete' }, analyzedJobs: { knownCount: 0, coverage: 'complete' },
      },
    }, objectiveTailorSourceGroups: { schemaVersion: 'agent-harness.v2.objective-tailor-source-groups.v1', graphRevision: 2,
      groups: { discoveredJobs: [scout], analyzedJobs: [] } }, taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION,
        graphRevision: 2, sources: [{ sourceKey: scout, nodeIndex: 0, role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' }] } }
    const duplicate = item({ id: 'grouped-final-item', sessionId: 'session-1', turnId: 'source-turn-1', taskId: 'root-1', phase: 'final_answer', content })
    const html = renderToStaticMarkup(<I18nProvider><><HarnessItem item={duplicate} /><HarnessItem item={duplicate} /></></I18nProvider>)
    expect(html.match(/data-objective-source-group-action="discoveredJobs"/g)).toHaveLength(2)
    expect(html.match(/data-objective-source-group-action="analyzedJobs"/g)).toBeNull()
    expect([...html.matchAll(/<a href="#([^"]+)">View related task evidence<\/a>/g)].map(match => match[1])).toHaveLength(2)
    expect(html).not.toContain(scout)
  })

  it('retains the broad task link when failed retained Analyst facts have no exact source group', () => {
    const failedKey = `src_${'J'.repeat(43)}`
    const content = { text: 'Answer', objectiveTailorFinalOutcomes: {
      schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V2_SCHEMA, graphRevision: 3,
      slots: [{ ordinal: 1, status: 'ready' }], sourceCounts: {
        discoveredJobs: { knownCount: 0, coverage: 'complete' }, analyzedJobs: { knownCount: 2, coverage: 'partial' },
      },
    }, objectiveTailorSourceGroups: { schemaVersion: 'agent-harness.v2.objective-tailor-source-groups.v1', graphRevision: 3,
      groups: { discoveredJobs: [], analyzedJobs: [failedKey] } }, taskGraphSources: {
        schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 3, sources: [
          { sourceKey: failedKey, nodeIndex: 0, role: 'analyst', taskStatus: 'failed', resultState: 'valid', roleResultStatus: 'partial' },
        ],
      } }
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ id: 'failed-final-item', taskId: 'root-1',
      turnId: 'turn-1', phase: 'final_answer', content })} /></I18nProvider>)

    expect(html).toContain('At least 2 (partial coverage)')
    expect(html).toContain('View related task evidence')
    expect(html).not.toContain('data-objective-source-group-action=')
    expect(html).not.toContain(failedKey)
  })

  it('omits source navigation when source counts or their same-revision manifest are invalid', () => {
    const sidecar = { schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V2_SCHEMA, graphRevision: 2,
      slots: [{ ordinal: 1, status: 'ready' }], sourceCounts: {
        discoveredJobs: { knownCount: 1, coverage: 'complete' }, analyzedJobs: { knownCount: 1, coverage: 'complete' },
      } }
    const sourceManifest = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 2, sources: [
      { sourceKey: 'src_' + 'E'.repeat(43), nodeIndex: 0, role: 'analyst', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' },
    ] }
    const cases = [
      { objectiveTailorFinalOutcomes: sidecar },
      { objectiveTailorFinalOutcomes: sidecar, taskGraphSources: { ...sourceManifest, graphRevision: 1 } },
      { objectiveTailorFinalOutcomes: sidecar, taskGraphSources: { ...sourceManifest, sources: [] } },
      { objectiveTailorFinalOutcomes: { ...sidecar, graphRevision: 1 }, taskGraphSources: sourceManifest },
      { objectiveTailorFinalOutcomes: sidecar, taskGraphSources: { ...sourceManifest, sources: [{ ...sourceManifest.sources[0], sourceKey: 'invalid' }] } },
    ]
    for (const content of cases) {
      const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ id: 'final-card', phase: 'final_answer', content })} /></I18nProvider>)
      expect(html).not.toContain('View related task evidence')
      expect(html).not.toMatch(/data-agent-related-task-sources="true"[^>]*id="related-task-sources-/)
    }
  })

  it('mounts the reloadable Objective journey reader from the persisted final-item identity', () => {
    journeyReportApi.calls = []
    const content = { text: 'Answer', objectiveTailorFinalOutcomes: {
      schemaVersion: OBJECTIVE_TAILOR_FINAL_OUTCOME_SIDECAR_V2_SCHEMA, graphRevision: 9,
      slots: [{ ordinal: 1, status: 'ready' }], sourceCounts: {
        discoveredJobs: { knownCount: 2, coverage: 'complete' }, analyzedJobs: { knownCount: 1, coverage: 'partial' },
      },
    }, taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 9, sources: [
      { sourceKey: 'src_' + 'A'.repeat(43), nodeIndex: 0, role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' },
    ] } }
    const final = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ id: 'final-item-1', sessionId: 'session-1',
      turnId: 'source-turn-1', taskId: 'root-1', phase: 'final_answer', content })} /></I18nProvider>)
    expect(final).toContain('data-objective-journey-report="unavailable"')
    expect(final).toContain('Loading the verified application report')
    expect(journeyReportApi.calls).toContainEqual({
      url: '/api/agent/sessions/session-1/final-items/final-item-1/objective-report', enabled: false,
    })
    expect(final).toContain('<details aria-label="Tailoring outcomes" data-agent-objective-tailor-final-outcomes="true">')
  })

  it('offers slot facts for V1 finals when their exact graph manifest is available', () => {
    journeyReportApi.calls = []
    const content = { text: 'Answer', objectiveTailorFinalOutcomes: {
      schemaVersion: 'agent-harness.v2.objective-tailor-final-outcomes.v1', slots: [{ ordinal: 1, status: 'ready' }],
    }, taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 9, sources: [
      { sourceKey: 'src_' + 'A'.repeat(43), nodeIndex: 0, role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' },
    ] } }
    const final = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ id: 'final-item-1', sessionId: 'session-1',
      turnId: 'source-turn-1', taskId: 'root-1', phase: 'final_answer', content })} /></I18nProvider>)
    expect(final).toContain('data-objective-journey-report="unavailable"')
    expect(final).not.toContain('data-objective-source-counts')
    expect(journeyReportApi.calls).toContainEqual({
      url: '/api/agent/sessions/session-1/final-items/final-item-1/objective-report', enabled: false,
    })
  })

  it('does not render summaries for non-final, non-message, malformed, or oversized content', () => {
    const invalidItems = [
      item({ phase: 'commentary', content: { text: 'unchanged', final: { summary: 'not final' } } }),
      item({ status: 'running', phase: 'final_answer', content: { text: 'unchanged', final: { summary: 'not complete' } } }),
      item({ type: 'tool_result', phase: 'final_answer', content: { text: 'unchanged', final: { summary: 'not a message' } } }),
      item({ phase: 'final_answer', content: { text: 'unchanged', final: { summary: 5 } } }),
      item({ phase: 'final_answer', content: { text: 'unchanged', final: { summary: 'x'.repeat(1_001) } } }),
    ]
    for (const candidate of invalidItems) {
      const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={candidate} /></I18nProvider>)
      expect(html).not.toContain('data-agent-final-summary')
    }
  })

  it('renders plan steps and the complete tool lifecycle state', () => {
    expect(reducePlanSteps({ steps: [{ id: 'one', title: 'Search roles', status: 'completed' }, 'Review matches'] })).toEqual([
      { id: 'one', label: 'Search roles', status: 'completed' }, { id: '1', label: 'Review matches', status: 'queued' },
    ])
    const html = renderToStaticMarkup(<I18nProvider><ToolLifecycleCard item={item({ type: 'tool_call', status: 'running', content: { toolName: 'jobs.search', input: { query: 'Berlin' } } })} /></I18nProvider>)
    expect(html).toContain('data-tool-lifecycle="true"')
    expect(html).toContain('data-tool-status="running"')
    expect(html).toContain('jobs.search')
  })

  it('renders completed direct and canonical subagent feedback ahead of generic output summaries', () => {
    const feedback = { disposition: 'failed', criteria: [{ criterionId: 'criterion-1', disposition: 'failed', reasonCode: 'does_not_meet_criterion', evidenceReferenceIds: ['private-reference'] }] }
    const output = { result: {
      status: 'completed', stepCount: 2, toolCallCount: 1, finalItemId: 'private-item', finalText: 'private final text',
      structuredResult: { schemaVersion: 'agent-harness.v2.subagent.result', role: 'analyst', status: 'completed', findings: [], evidence: [], summary: 'no findings' },
      nativeVerificationFeedback: feedback,
    } }
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'tool_result', status: 'completed', content: { toolName: 'agent.followup', outputSummary: 'clipped summary', output } })} /></I18nProvider>)
    expect(html).not.toContain('clipped summary')
    expect(html).toContain('data-native-verification-feedback="available"')
    expect(html).toContain('Evidence does not meet this check')
    expect(html).not.toContain('private-reference')
    expect(html).not.toContain('nativeVerificationFeedback')
    const start = html.indexOf('<section data-native-verification-feedback="available"')
    const card = html.slice(start, html.indexOf('</section>', start) + '</section>'.length)
    expect(card).not.toContain('private-item')
    expect(card).not.toContain('private final text')
  })

  it('renders bounded feedback from each agent.wait task result', () => {
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'tool_result', status: 'completed', content: { output: {
      status: 'ready', tasks: [
        { taskId: 'private-task-one', status: 'completed', result: { nativeVerificationFeedback: { disposition: 'passed', criteria: [{ criterionId: 'criterion-1', disposition: 'passed', reasonCode: 'meets_criterion', evidenceReferenceIds: ['private-ref-one'] }] } } },
        { taskId: 'private-task-two', status: 'completed', result: { nativeVerificationFeedback: { disposition: 'uncertain', criteria: [{ criterionId: 'criterion-1', disposition: 'uncertain', reasonCode: 'evidence_missing', evidenceReferenceIds: [] }] } } },
      ],
    } } })} /></I18nProvider>)
    expect(html).toContain('Check 1')
    expect(html).toContain('Passed')
    expect(html).toContain('Uncertain')
    expect(html).not.toContain('private-ref-one')
    const start = html.indexOf('<section data-native-verification-feedback="available"')
    const card = html.slice(start, html.indexOf('</section>', start) + '</section>'.length)
    expect(card).toContain('Result 1')
    expect(card).toContain('Result 2')
    expect(card.match(/Check 1/g)).toHaveLength(2)
    expect(card).not.toContain('private-task-one')
  })

  it('shows unavailable checks for malformed recognized feedback without serializing the slot', () => {
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'tool_result', status: 'completed', content: { output: {
      summary: 'safe ordinary output', nativeVerificationFeedback: { disposition: 'failed', criteria: [{ privateMarker: 'PRIVATE_FEEDBACK_MARKER' }] },
      nativeVerificationReport: { privateReceipt: 'PRIVATE_REPORT_MARKER' },
    } } })} /></I18nProvider>)
    expect(html).toContain('Checks unavailable')
    expect(html).not.toContain('safe ordinary output')
    expect(html).not.toContain('PRIVATE_FEEDBACK_MARKER')
    expect(html).not.toContain('PRIVATE_REPORT_MARKER')
    expect(html).not.toContain('outputSummary')
  })

  it('preserves ordinary tool result summary priority when no feedback slot exists', () => {
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'tool_result', status: 'completed', content: {
      toolName: 'jobs.search', input: { query: 'Berlin' }, outputSummary: 'ordinary clipped summary', output: { ordinary: 'structured detail' },
    } })} /></I18nProvider>)
    expect(html).toContain('jobs.search')
    expect(html).toContain('Berlin')
    expect(html).toContain('ordinary clipped summary')
    expect(html).not.toContain('structured detail')
    expect(html).not.toContain('data-native-verification-feedback')
  })

  it('preserves ordinary primitive and array result values without a feedback slot', () => {
    for (const result of ['existing child summary', ['ordinary', 'child', 'values']]) {
      const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'tool_result', status: 'completed', content: { result } })} /></I18nProvider>)
      if (typeof result === 'string') expect(html).toContain(result)
      else expect(html).toContain('child')
      expect(html).not.toContain('data-native-verification-feedback')
    }
  })

  it('preserves ordinary wait child values beside recognized feedback', () => {
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'tool_result', status: 'completed', content: { output: {
      status: 'ready', tasks: [
        { result: { nativeVerificationFeedback: { disposition: 'passed', criteria: [{ criterionId: 'criterion-1', disposition: 'passed', reasonCode: 'meets_criterion', evidenceReferenceIds: [] }] } } },
        { result: 'ordinary child summary' }, { result: ['ordinary', 'array child'] },
      ],
    } } })} /></I18nProvider>)
    expect(html).toContain('Result checks')
    expect(html).toContain('ordinary child summary')
    expect(html).toContain('ordinary')
    expect(html).toContain('array child')
  })

  it('does not render feedback cards for unfinished tool results or tool calls', () => {
    const output = { nativeVerificationFeedback: { disposition: 'passed', criteria: [{ criterionId: 'criterion-1', disposition: 'passed', reasonCode: 'meets_criterion', evidenceReferenceIds: [] }] } }
    for (const candidate of [item({ type: 'tool_result', status: 'running', content: { output } }), item({ type: 'tool_call', status: 'completed', content: { output } })]) {
      const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={candidate} /></I18nProvider>)
      expect(html).not.toContain('data-native-verification-feedback')
    }
  })

  it('keeps unfinished recognized feedback out of generic output without hiding its ordinary siblings', () => {
    const validHtml = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'tool_result', status: 'running', content: { output: {
      summary: 'ordinary sibling', nativeVerificationFeedback: { disposition: 'passed', criteria: [{ criterionId: 'criterion-1', disposition: 'passed', reasonCode: 'meets_criterion', evidenceReferenceIds: ['private-reference'] }] },
    } } })} /></I18nProvider>)
    expect(validHtml).toContain('ordinary sibling')
    expect(validHtml).not.toContain('private-reference')
    expect(validHtml).not.toContain('data-native-verification-feedback')

    const privateHtml = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'tool_result', status: 'failed', content: {
      outputSummary: 'PRIVATE_REPORT_MARKER', output: { nativeVerificationReport: { privateReceipt: 'PRIVATE_REPORT_MARKER' } },
    } })} /></I18nProvider>)
    expect(privateHtml).not.toContain('PRIVATE_REPORT_MARKER')
    expect(privateHtml).not.toContain('data-native-verification-feedback')
  })

  it('uses a redaction and unknown-part fallback without serializing the raw payload', () => {
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ type: 'unknown', content: { future: '<script>secret</script>' } })} /></I18nProvider>)
    expect(html).toContain('Unknown agent item')
    expect(html).not.toContain('secret')
    expect(html).not.toContain('<script>')
  })

  it('only reports a suggested action to the typed callback and never executes command text', () => {
    const onSuggestedAction = vi.fn()
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ content: { parts: [{ type: 'suggested_action', command: 'review_jobs', arguments: { count: 3 } }] } })} onSuggestedAction={onSuggestedAction} /></I18nProvider>)
    expect(html).toContain('data-suggested-action="review_jobs"')
    expect(html).not.toContain('window.')
    expect(html).not.toContain('execute')
    expect(onSuggestedAction).not.toHaveBeenCalled()
  })

  it('hides suggested actions when the host has no command handler', () => {
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ content: { parts: [{ type: 'suggested_action', command: 'review_jobs', arguments: null }] } })} /></I18nProvider>)
    expect(html).not.toContain('data-suggested-action')
  })

  it('keeps ACTION-looking Markdown as ordinary inert message text', () => {
    const html = renderToStaticMarkup(<I18nProvider><HarnessItem item={item({ content: { text: 'ACTION: submit_application\n**review first**' } })} /></I18nProvider>)
    expect(html).toContain('ACTION: submit_application')
    expect(html).toContain('<strong>review first</strong>')
    expect(html).not.toContain('data-suggested-action')
  })

  it('has localized renderer labels in English and Chinese', () => {
    expect(translate('en', 'agent.unknownContentPart')).toBe('This content part is not supported yet.')
    expect(translate('zh', 'agent.unknownContentPart')).toBe('暂不支持此内容部分。')
    expect(translate('en', 'agent.finalAnswer')).not.toBe(translate('zh', 'agent.finalAnswer'))
  })
})

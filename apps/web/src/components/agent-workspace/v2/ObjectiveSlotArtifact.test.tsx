import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { selectedDraftArtifactUrl, type DraftArtifactRef } from './draft-artifact-projection'
import { buildObjectiveSlotReviewerReceiptUrl } from './ObjectiveSlotReviewerReceipt'
import { OBJECTIVE_SLOT_REVIEWER_RECEIPT_SCHEMA } from '@/lib/agent/session/objective-slot-reviewer-receipt-contract'

vi.mock('./SelectedJobDraftArtifact', () => ({
  SelectedJobDraftArtifact: ({ sessionId, artifactRef }: { sessionId: string; artifactRef: DraftArtifactRef }) =>
    React.createElement('div', { 'data-mocked-draft-viewer': `${sessionId}:${artifactRef.version}` }),
}))

import {
  buildObjectiveSlotArtifactUrl,
  OBJECTIVE_SLOT_ARTIFACT_SCHEMA,
  ObjectiveSlotArtifact,
  parseObjectiveSlotArtifactResponse,
} from './ObjectiveSlotArtifact'

const expected = { graphRevision: 8, slotOrdinal: 1 }
const ref = { artifactId: 'cover-letter-1', version: 2, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
const response = { artifactEvidence: { schemaVersion: OBJECTIVE_SLOT_ARTIFACT_SCHEMA, graphRevision: 8, slotOrdinal: 1, artifactRef: ref } }

describe('ObjectiveSlotArtifact', () => {
  it('builds the fixed owner-scoped lazy route', () => {
    expect(buildObjectiveSlotArtifactUrl('session/one', 'final item', 8, 1)).toBe(
      '/api/agent/sessions/session%2Fone/final-items/final%20item/objective-report/slots/1/artifact?graphRevision=8')
  })

  it('accepts only the closed matching envelope and immutable artifact reference', () => {
    expect(parseObjectiveSlotArtifactResponse(response, expected)).toEqual(ref)
    expect(parseObjectiveSlotArtifactResponse({ ...response, extra: 'hidden' }, expected)).toBeNull()
    expect(parseObjectiveSlotArtifactResponse({ ...response, artifactEvidence: { ...response.artifactEvidence, graphRevision: 7 } }, expected)).toBeNull()
    expect(parseObjectiveSlotArtifactResponse({ ...response, artifactEvidence: { ...response.artifactEvidence, slotOrdinal: 2 } }, expected)).toBeNull()
    expect(parseObjectiveSlotArtifactResponse({ ...response, artifactEvidence: { ...response.artifactEvidence, artifactRef: { ...ref, contentHash: 'sha256:short' } } }, expected)).toBeNull()
    expect(parseObjectiveSlotArtifactResponse({ ...response, artifactEvidence: { ...response.artifactEvidence, artifactRef: { ...ref, privateTaskId: 'task-1' } } }, expected)).toBeNull()
  })

  it('does not fetch or mount the viewer before an explicit ready-slot action', () => {
    const ready = renderToStaticMarkup(<ObjectiveSlotArtifact sessionId="session-1" finalItemId="final-1" graphRevision={8}
      slotOrdinal={1} ready ownedLabel="Example Company — Engineer" lang="en" />)
    expect(ready).toContain('View verified draft')
    expect(ready).toContain('View Reviewer receipt')
    expect(ready).not.toContain('data-mocked-draft-viewer')
    expect(ready).not.toContain('Request application review')
    expect(renderToStaticMarkup(<ObjectiveSlotArtifact sessionId="session-1" finalItemId="final-1" graphRevision={8}
      slotOrdinal={1} ready={false} ownedLabel="Example Company — Engineer" lang="en" />)).toBe('')
    expect(renderToStaticMarkup(<ObjectiveSlotArtifact sessionId="session-1" finalItemId="final-1" graphRevision={8}
      slotOrdinal={1} ready ownedLabel={null} lang="en" />)).toBe('')
  })

  it('localizes the explicit action and does not expose the reference envelope', () => {
    const html = renderToStaticMarkup(<ObjectiveSlotArtifact sessionId="session-1" finalItemId="final-1" graphRevision={8}
      slotOrdinal={1} ready ownedLabel="示例公司 — 工程师" lang="zh" />)
    expect(html).toContain('查看已验证草稿')
    expect(html).toContain('示例公司 — 工程师')
    expect(html).not.toContain(ref.artifactId)
    expect(html).not.toContain(ref.contentHash)
  })
})

// Optional local Chromium run: all HTTP is synthetic and the page cannot reach the network.
it.runIf(Boolean(process.env.OBJECTIVE_SLOT_ARTIFACT_CHROMIUM))('opens the exact verified slot version and discards a late result after selection changes', async () => {
  const { resolve } = await import('node:path')
  const { chromium } = await import('playwright-core')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const Vite = createRequire(require.resolve('vitest/package.json'))('vite') as typeof import('vitest/node')['Vite']
  const entry = Vite.normalizePath(resolve('src/components/agent-workspace/v2/objective-slot-artifact-browser.fixture.tsx'))
  const virtualIds = new Map([
    ['@/lib/hooks', '\0objective-slot-hooks'], ['virtual:objective-slot-hooks', '\0objective-slot-hooks'],
    ['@/lib/i18n', '\0objective-slot-i18n'], ['virtual:objective-slot-i18n', '\0objective-slot-i18n'],
    ['next-auth/react', '\0objective-slot-auth'], ['virtual:objective-slot-auth', '\0objective-slot-auth'],
  ])
  const virtualSources = new Map([
    ['\0objective-slot-hooks', `export function useApi(url) { window.objectiveHookCalls += 1; window.objectiveHookHasData = window.objectiveReports.has(url); return { data: window.objectiveReports.get(url) ?? null, loading: false, error: null, refetch: async () => undefined } }`],
    ['\0objective-slot-i18n', `export function useI18n() { return { lang: 'en', t: key => key } }`],
    ['\0objective-slot-auth', `export function useSession() { return { data: { user: { id: 'synthetic-owner' } }, status: 'authenticated' } }`],
  ])
  const built = await Vite.build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: { alias: [
      { find: '@/lib/hooks', replacement: 'virtual:objective-slot-hooks' },
      { find: '@/lib/i18n', replacement: 'virtual:objective-slot-i18n' },
      { find: 'next-auth/react', replacement: 'virtual:objective-slot-auth' },
      { find: '@', replacement: resolve('src') },
    ] },
    plugins: [{
      name: 'objective-slot-synthetic-browser-fixture', enforce: 'pre',
      resolveId: id => virtualIds.get(id) ?? (Vite.normalizePath(resolve(id)) === entry ? entry : null),
      load: id => id === entry ? browserFixture : virtualSources.get(id) ?? null,
    }],
    build: { write: false, lib: { entry, name: 'ObjectiveSlotFixture', formats: ['iife'] } },
  })
  if (!Array.isArray(built)) throw new Error('Expected Objective slot fixture bundle')
  const script = built.flatMap(bundle => bundle.output).find(output => output.type === 'chunk')
  if (!script || script.type !== 'chunk') throw new Error('Missing Objective slot fixture script')

  const browser = await chromium.launch({ executablePath: process.env.OBJECTIVE_SLOT_ARTIFACT_CHROMIUM })
  try {
    const page = await browser.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', () => pageErrors.push('pageerror'))
    await page.route('**/*', route => route.abort())
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: script.code })
    expect(await page.evaluate('window.objectiveHookCalls > 0')).toBe(true)
    expect(await page.evaluate('window.objectiveHookHasData')).toBe(true)
    expect(pageErrors).toEqual([])
    expect(await page.locator('[data-objective-journey-report]').getAttribute('data-objective-journey-report')).toBe('available')
    const open = page.getByRole('button', { name: 'View verified draft' })
    await open.waitFor({ timeout: 5000 })
    expect(await page.evaluate('window.objectiveRequests.length')).toBe(0)
    expect(await page.getByText('Approved', { exact: true }).count()).toBe(1)

    await open.click()
    await page.getByRole('status').getByText('Loading the verified draft…').waitFor()
    const firstRef = { artifactId: 'historical-artifact', version: 2, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
    await settleBrowserRequest(page, 0, 200, { artifactEvidence: {
      schemaVersion: OBJECTIVE_SLOT_ARTIFACT_SCHEMA, graphRevision: 8, slotOrdinal: 1, artifactRef: firstRef,
    } })
    await page.waitForFunction('window.objectiveRequests.length === 2')
    expect(await page.evaluate('window.objectiveRequests.map(request => request.url)')).toEqual([
      buildObjectiveSlotArtifactUrl('session-1', 'final-1', 8, 1), selectedDraftArtifactUrl('session-1', firstRef),
    ])
    await settleBrowserRequest(page, 1, 200, historicalPayload(firstRef))
    await page.getByText('This exact draft version was verified for the Objective slot.').waitFor()
    expect(await page.locator('[data-draft-version-state="historical"]').count()).toBe(1)
    expect(await page.locator('[data-draft-source-evidence="stale"]').count()).toBe(1)
    expect(await page.locator('[data-draft-body="true"]').innerText()).toBe('Exact saved draft version two.')
    expect(await page.locator('[data-reviewed-application-review-request]').count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Request application review' }).count()).toBe(0)
    const historicalText = await page.locator('body').innerText()
    expect(historicalText).not.toContain('latest-review-private')
    expect(historicalText).not.toContain('latest-finding-private')
    expect(historicalText).not.toContain(firstRef.artifactId)
    expect(historicalText).not.toContain(firstRef.contentHash)

    await page.getByRole('button', { name: 'View Reviewer receipt' }).click()
    await page.getByText('Loading the verified Reviewer receipt…').waitFor()
    await page.waitForFunction('window.objectiveRequests.length === 3')
    expect(await page.evaluate('window.objectiveRequests[2].url')).toBe(
      buildObjectiveSlotReviewerReceiptUrl('session-1', 'final-1', 8, 1))
    expect(await page.evaluate('window.objectiveRequests[2].init.method || "GET"')).toBe('GET')
    expect(await page.evaluate('window.objectiveRequests[2].init.cache')).toBe('no-store')
    expect(await page.evaluate('window.objectiveRequests[2].init.credentials')).toBe('same-origin')
    expect(await page.locator('[data-draft-body="true"]').innerText()).toBe('Exact saved draft version two.')
    await settleBrowserRequest(page, 2, 200, reviewerReceiptPayload(8, 2, 'a'))
    const firstReceipt = page.locator('[data-objective-reviewer-receipt="verified"]')
    await firstReceipt.waitFor()
    const firstReceiptText = await firstReceipt.innerText()
    expect(firstReceiptText).toContain('Passed')
    expect(firstReceiptText).toContain('2')
    expect(firstReceiptText).toContain(`review-${'a'.repeat(64)}`)
    expect(await page.locator('[data-draft-body="true"]').innerText()).toBe('Exact saved draft version two.')
    expect(await page.getByRole('button', { name: /^(Submit|Apply|Request application review)$/i }).count()).toBe(0)

    await page.getByRole('button', { name: 'Hide Reviewer receipt' }).click()
    await page.getByRole('button', { name: 'View Reviewer receipt' }).click()
    await page.waitForFunction('window.objectiveRequests.length === 4')
    await page.getByRole('button', { name: 'Hide draft' }).click()
    await page.getByRole('button', { name: 'View verified draft' }).click()
    await page.waitForFunction('window.objectiveRequests.length === 5')
    await page.getByRole('button', { name: 'Switch final item and revision' }).click()
    await page.waitForFunction('window.objectiveRequests[3].init.signal.aborted && window.objectiveRequests[4].init.signal.aborted')
    await page.getByRole('button', { name: 'View Reviewer receipt' }).waitFor()
    expect(await page.locator('[data-objective-reviewer-receipt="verified"]').count()).toBe(0)
    expect(await page.evaluate('window.objectiveRequests.length')).toBe(5)
    await page.getByRole('button', { name: 'View verified draft' }).click()
    await page.waitForFunction('window.objectiveRequests.length === 6')
    const nextRef = { artifactId: 'new-selection-artifact', version: 4, contentHash: `sha256:${'c'.repeat(64)}`, sourceDigest: `sha256:${'d'.repeat(64)}` }
    await settleBrowserRequest(page, 5, 200, { artifactEvidence: {
      schemaVersion: OBJECTIVE_SLOT_ARTIFACT_SCHEMA, graphRevision: 9, slotOrdinal: 1, artifactRef: nextRef,
    } })
    await page.waitForFunction('window.objectiveRequests.length === 7')
    expect(await page.evaluate('window.objectiveRequests[5].url')).toBe(buildObjectiveSlotArtifactUrl('session-1', 'final-2', 9, 1))
    expect(await page.evaluate('window.objectiveRequests[6].url')).toBe(selectedDraftArtifactUrl('session-1', nextRef))
    await settleBrowserRequest(page, 6, 200, currentPayload(nextRef))
    await page.getByText('New selection draft version four.', { exact: true }).waitFor()
    expect(await page.locator('[data-draft-version-state="current"]').count()).toBe(1)
    expect(await page.locator('body').innerText()).not.toContain('latest-current-review-private')
    expect(await page.locator('body').innerText()).not.toContain('latest-current-evidence-private')
    expect(await page.locator('body').innerText()).not.toContain('latest-current-finding-private')
    await page.getByRole('button', { name: 'View Reviewer receipt' }).click()
    await page.getByText('Loading the verified Reviewer receipt…').waitFor()
    await page.waitForFunction('window.objectiveRequests.length === 8')
    expect(await page.evaluate('window.objectiveRequests[7].url')).toBe(
      buildObjectiveSlotReviewerReceiptUrl('session-1', 'final-2', 9, 1))
    await settleBrowserRequest(page, 7, 200, reviewerReceiptPayload(9, 4, 'c'))
    const secondReceipt = page.locator('[data-objective-reviewer-receipt="verified"]')
    await secondReceipt.waitFor()
    expect(await secondReceipt.innerText()).toContain(`review-${'c'.repeat(64)}`)
    await settleBrowserRequest(page, 3, 200, reviewerReceiptPayload(8, 2, 'b'))
    await settleBrowserRequest(page, 4, 200, { artifactEvidence: {
      schemaVersion: OBJECTIVE_SLOT_ARTIFACT_SCHEMA, graphRevision: 8, slotOrdinal: 1, artifactRef: firstRef,
    } })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await page.locator('[data-draft-body="true"]').allInnerTexts()).toEqual(['New selection draft version four.'])
    const finalText = await page.locator('body').innerText()
    expect(finalText).toContain(`review-${'c'.repeat(64)}`)
    expect(finalText).not.toContain(`review-${'b'.repeat(64)}`)
    expect(await page.getByRole('button', { name: 'Request application review' }).count()).toBe(0)
    expect(await page.getByRole('button', { name: /^(Submit|Apply|Request application review)$/i }).count()).toBe(0)
    expect(await page.evaluate('window.objectiveRequests.map(request => request.init.method || "GET")')).toEqual(Array(8).fill('GET'))
  } finally {
    await browser.close()
  }
}, 30_000)

async function settleBrowserRequest(page: import('playwright-core').Page, index: number, status: number, body: unknown): Promise<void> {
  await page.evaluate(({ requestIndex, responseStatus, responseBody }) => {
    const request = (window as unknown as { objectiveRequests: Array<{ resolve: (value: Response) => void }> }).objectiveRequests[requestIndex]
    request?.resolve(new Response(JSON.stringify(responseBody), { status: responseStatus, headers: { 'Content-Type': 'application/json' } }))
  }, { requestIndex: index, responseStatus: status, responseBody: body })
}

function historicalPayload(ref: DraftArtifactRef) {
  return { job: { company: 'Synthetic Employer', role: 'Engineer' }, isCurrentVersion: false,
    artifact: { ...ref, content: { text: 'Exact saved draft version two.' }, provenanceRefs: [], evidenceRefs: [] },
    review: { status: 'needs_revision', reviewHash: 'latest-review-private', evidenceRefs: ['latest-review-evidence-private'],
      findings: [{ code: 'latest-finding-private', severity: 'high', message: 'A later review is not the slot proof.', evidenceRefs: ['latest-review-evidence-private'] }] },
    sourceEvidence: { freshness: 'stale', items: [] } }
}

function currentPayload(ref: DraftArtifactRef) {
  return { job: { company: 'Synthetic Employer', role: 'Engineer' }, isCurrentVersion: true,
    artifact: { ...ref, content: { text: 'New selection draft version four.' }, provenanceRefs: [], evidenceRefs: [] },
    review: { status: 'needs_revision', reviewHash: 'latest-current-review-private', evidenceRefs: ['latest-current-evidence-private'],
      findings: [{ code: 'latest-current-finding-private', severity: 'high', message: 'A later review is not the slot proof.', evidenceRefs: [] }] },
    sourceEvidence: { freshness: 'current', items: [] } }
}

function reviewerReceiptPayload(graphRevision: number, artifactVersion: number, key: string) {
  return { reviewerReceipt: { schemaVersion: OBJECTIVE_SLOT_REVIEWER_RECEIPT_SCHEMA, graphRevision, slotOrdinal: 1,
    artifactVersion, outcome: 'passed', receiptKey: `review-${key.repeat(64)}` } }
}

const browserFixture = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { ObjectiveJourneyReport } from './ObjectiveJourneyReport'

function makeReport(finalItemId, graphRevision, role) {
  return { schemaVersion: 'agent-harness.v2.objective-journey-report.v1', finalItemId, graphRevision,
    sourceCounts: { discoveredJobs: { knownCount: 1, coverage: 'complete' }, analyzedJobs: { knownCount: 1, coverage: 'complete' } },
    reviewCoverage: 'complete', slots: [{ ordinal: 1, tailoringStatus: 'ready', job: { company: 'Synthetic Employer', role },
      reviewStatus: 'approved', reviewTurnId: 'private-review-turn', retirementReason: null, applicationStatus: 'not_started', submissionEvidence: null }] }
}
window.objectiveRequests = []
window.objectiveHookCalls = 0
window.objectiveHookHasData = false
window.objectiveReports = new Map([
  ['/api/agent/sessions/session-1/final-items/final-1/objective-report', { report: makeReport('final-1', 8, 'Engineer') }],
  ['/api/agent/sessions/session-1/final-items/final-2/objective-report', { report: makeReport('final-2', 9, 'Analyst') }],
])
window.fetch = (url, init = {}) => new Promise(resolve => window.objectiveRequests.push({ url: String(url), init, resolve }))
function Fixture() {
  const [scope, setScope] = React.useState({ finalItemId: 'final-1', graphRevision: 8 })
  return <>
    <button onClick={() => setScope({ finalItemId: 'final-2', graphRevision: 9 })}>Switch final item and revision</button>
    <ObjectiveJourneyReport sessionId="session-1" finalItemId={scope.finalItemId} graphRevision={scope.graphRevision}
      slots={[{ ordinal: 1, tailoringStatus: 'ready' }]} lang="en" />
  </>
}
createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture /></React.StrictMode>)
`

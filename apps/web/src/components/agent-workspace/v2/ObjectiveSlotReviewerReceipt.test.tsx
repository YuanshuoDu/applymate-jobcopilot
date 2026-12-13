import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { buildObjectiveSlotReviewerReceiptUrl, loadObjectiveSlotReviewerReceipt, ObjectiveSlotReviewerReceipt } from './ObjectiveSlotReviewerReceipt'

const receipt = { schemaVersion: 'agent-harness.v2.objective-slot-reviewer-receipt.v1', graphRevision: 8,
  slotOrdinal: 1, artifactVersion: 3, outcome: 'passed', receiptKey: `review-${'a'.repeat(64)}` } as const
const response = { reviewerReceipt: receipt }

describe('ObjectiveSlotReviewerReceipt', () => {
  it('builds the immutable receipt route beneath the artifact route', () => {
    expect(buildObjectiveSlotReviewerReceiptUrl('session/one', 'final item', 8, 1)).toBe(
      '/api/agent/sessions/session%2Fone/final-items/final%20item/objective-report/slots/1/artifact/reviewer-receipt?graphRevision=8')
  })

  it('loads only the closed receipt projection and rejects a mismatched scope', async () => {
    const fetcher = async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toContain('/artifact/reviewer-receipt?graphRevision=8')
      expect(init?.cache).toBe('no-store')
      return new Response(JSON.stringify(response), { status: 200 })
    }
    await expect(loadObjectiveSlotReviewerReceipt({ sessionId: 'session-1', finalItemId: 'final-1', graphRevision: 8, slotOrdinal: 1 }, new AbortController().signal, fetcher)).resolves.toEqual(receipt)
    await expect(loadObjectiveSlotReviewerReceipt({ sessionId: 'session-1', finalItemId: 'final-1', graphRevision: 7, slotOrdinal: 1 }, new AbortController().signal, fetcher)).resolves.toBeNull()
  })

  it('forwards the abort signal and rejects unavailable or unsafe bodies', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | undefined
    const unsafeFetcher = async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined
      return new Response(JSON.stringify({ reviewerReceipt: { ...receipt, privateOutput: 'RAW' } }), { status: 200 })
    }
    await expect(loadObjectiveSlotReviewerReceipt({ sessionId: 'session-1', finalItemId: 'final-1', graphRevision: 8, slotOrdinal: 1 }, controller.signal, unsafeFetcher)).resolves.toBeNull()
    expect(seenSignal).toBe(controller.signal)
    const unavailableFetcher = async () => new Response('unavailable', { status: 404 })
    await expect(loadObjectiveSlotReviewerReceipt({ sessionId: 'session-1', finalItemId: 'final-1', graphRevision: 8, slotOrdinal: 1 }, controller.signal, unavailableFetcher)).resolves.toBeNull()
  })

  it('offers an explicit receipt action without loading or exposing receipt data', () => {
    const html = renderToStaticMarkup(<ObjectiveSlotReviewerReceipt sessionId="session-1" finalItemId="final-1"
      graphRevision={8} slotOrdinal={1} ready ownedLabel="Example Company — Engineer" lang="en" />)
    expect(html).toContain('View Reviewer receipt')
    expect(html).not.toContain('review-')
    expect(html).not.toContain('Application review')
    expect(html).not.toContain('submit')
  })

  it('localizes the action and hides it for non-ready or unowned slots', () => {
    expect(renderToStaticMarkup(<ObjectiveSlotReviewerReceipt sessionId="session-1" finalItemId="final-1"
      graphRevision={8} slotOrdinal={1} ready ownedLabel="示例公司 — 工程师" lang="zh" />)).toContain('查看本次审核回执')
    expect(renderToStaticMarkup(<ObjectiveSlotReviewerReceipt sessionId="session-1" finalItemId="final-1"
      graphRevision={8} slotOrdinal={1} ready={false} ownedLabel="Example" lang="en" />)).toBe('')
    expect(renderToStaticMarkup(<ObjectiveSlotReviewerReceipt sessionId="session-1" finalItemId="final-1"
      graphRevision={8} slotOrdinal={1} ready ownedLabel={null} lang="en" />)).toBe('')
  })
})


// Use the locally installed Chromium to exercise the browser without starting the app or contacting an API.
it.runIf(Boolean(process.env.OBJECTIVE_RECEIPT_CHROMIUM))('only shows receipts from the current click and scope in Chromium', async () => {
  const { resolve } = await import('node:path')
  const { chromium } = await import('playwright-core')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const Vite = createRequire(require.resolve('vitest/package.json'))('vite') as typeof import('vitest/node')['Vite']
  const entry = Vite.normalizePath(resolve('src/components/agent-workspace/v2/receipt-test-fixture.tsx'))
  const built = await Vite.build({
    configFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: { alias: { '@': resolve('src') } },
    plugins: [{
      name: 'objective-receipt-browser-fixture',
      enforce: 'pre',
      resolveId: id => Vite.normalizePath(resolve(id)) === entry ? entry : null,
      load: id => id === entry ? browserFixture : null,
    }],
    build: { write: false, lib: { entry, name: 'ReceiptFixture', formats: ['iife'] } },
  })
  if (!Array.isArray(built)) throw new Error('Expected receipt fixture bundle')
  const script = built.flatMap(bundle => bundle.output).find(output => output.type === 'chunk')
  if (!script || script.type !== 'chunk') throw new Error('Missing receipt fixture script')

  const browser = await chromium.launch({ executablePath: process.env.OBJECTIVE_RECEIPT_CHROMIUM })
  try {
    const page = await browser.newPage()
    await page.route('**/*', route => route.abort())
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: script.code })
    const open = page.getByRole('button', { name: 'View Reviewer receipt' })
    const close = page.getByRole('button', { name: 'Hide Reviewer receipt' })
    const summary = page.locator('[data-objective-reviewer-receipt="verified"]')
    await open.waitFor()
    expect(await page.evaluate('window.receiptRequests.length')).toBe(0)
    await open.click()
    await page.getByRole('status').getByText('Loading the verified Reviewer receipt…').waitFor()
    await page.getByRole('button', { name: 'Switch session' }).click()
    await open.waitFor()
    await page.waitForFunction('window.receiptRequests[0].signal.aborted')
    await open.click()
    expect(await page.evaluate('window.receiptRequests.map(request => request.url)')).toEqual([
      buildObjectiveSlotReviewerReceiptUrl('old-session', 'final-1', 8, 1),
      buildObjectiveSlotReviewerReceiptUrl('new-session', 'final-1', 8, 1),
    ])

    const settle = (index: number, status: number, body: unknown) => page.evaluate(
      'window.receiptRequests[' + index + '].resolve(new Response(' + JSON.stringify(JSON.stringify(body)) + ', { status: ' + status + ' }))')
    await settle(0, 200, { reviewerReceipt: { ...receipt, receiptKey: 'review-' + 'b'.repeat(64) } })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await summary.count()).toBe(0)
    await settle(1, 503, {})
    await page.getByRole('alert').waitFor()
    expect(await summary.count()).toBe(0)
    await page.getByRole('button', { name: 'Retry Reviewer receipt' }).click()
    await settle(2, 200, response)
    await summary.getByText(receipt.receiptKey).waitFor()
    expect(await summary.getByText(String(receipt.artifactVersion), { exact: true }).count()).toBe(1)
    await close.click()
    await summary.waitFor({ state: 'detached' })
    await open.click()
    await settle(3, 200, response)
    await summary.waitFor()
    await page.getByRole('button', { name: 'Invalidate slot' }).click()
    await summary.waitFor({ state: 'detached' })
    expect(await open.count()).toBe(0)
    await page.getByRole('button', { name: 'Restore slot' }).click()
    await open.waitFor()
    expect(await page.evaluate('window.receiptRequests.length')).toBe(4)
  } finally {
    await browser.close()
  }
}, 30_000)

const browserFixture = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { ObjectiveSlotReviewerReceipt } from './ObjectiveSlotReviewerReceipt'

window.receiptRequests = []
window.fetch = (url, { signal }) => new Promise(resolve => window.receiptRequests.push({ url, signal, resolve }))

function Fixture() {
  const [session, setSession] = React.useState('old-session')
  const [ready, setReady] = React.useState(true)
  return <>
    <button onClick={() => setSession('new-session')}>Switch session</button>
    <button onClick={() => setReady(false)}>Invalidate slot</button>
    <button onClick={() => setReady(true)}>Restore slot</button>
    <ObjectiveSlotReviewerReceipt sessionId={session} finalItemId="final-1" graphRevision={8}
      slotOrdinal={1} ready={ready} ownedLabel="Example — Engineer" lang="en" />
  </>
}
createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture /></React.StrictMode>)
`

import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'


const hooks = vi.hoisted(() => ({
  userId: null as string | null,
  lang: 'en' as 'en' | 'zh',
  overrides: [] as unknown[],
  setters: [] as Array<ReturnType<typeof vi.fn>>,
  cleanups: [] as Array<() => void>,
}))
vi.mock('next-auth/react', () => ({ useSession: () => hooks.userId
  ? { data: { user: { id: hooks.userId } }, status: 'authenticated' }
  : { data: null, status: 'unauthenticated' } }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: hooks.lang }) }))
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof React>()
  return { ...actual, useEffect: () => undefined,
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => {
      const replacement = hooks.overrides.shift()
      const setter = vi.fn()
      hooks.setters.push(setter)
      return [replacement === undefined ? initial : replacement, setter]
    },
    useLayoutEffect: (effect: () => () => void) => { hooks.cleanups.push(effect()) },
  }
})

import { SelectedJobDraftArtifact } from './SelectedJobDraftArtifact'
import { parseDraftArtifactPayload } from './draft-artifact-projection'

describe('SelectedJobDraftArtifact', () => {
  beforeEach(() => {
    hooks.userId = null
    hooks.lang = 'en'
    hooks.overrides = []
    hooks.setters = []
    hooks.cleanups = []
  })
  afterEach(() => vi.unstubAllGlobals())
  it('does not render when no task artifact reference exists', () => {
    expect(renderToStaticMarkup(<SelectedJobDraftArtifact sessionId="session-1" artifactRef={null} />)).toBe('')
  })

  it('renders the immutable draft identity before its owner-scoped payload is available', () => {
    const html = renderToStaticMarkup(<SelectedJobDraftArtifact sessionId="session-1" artifactRef={{ artifactId: 'draft-1', version: 1, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }} />)
    expect(html).toContain('Cover letter draft v1')
    expect(html).not.toContain('data-draft-body')
  })

  it('fails closed on a malformed or identity-bearing artifact ref', () => {
    const html = renderToStaticMarkup(<SelectedJobDraftArtifact sessionId="session-1" artifactRef={{ artifactId: 'draft-1', version: 1, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}`, userId: 'foreign' } as never} />)
    expect(html).toBe('')
  })
})

const ref = { artifactId: 'draft-1', version: 2, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
const props = { sessionId: 'session-1', artifactRef: ref, reviewSourceTurnId: 'source-turn-1' }
const owner = 'owner-1'

function setDraft(scope = props, change: Record<string, unknown> = {}) {
  const selected = scope.artifactRef
  const payload = parseDraftArtifactPayload({
    isCurrentVersion: true, job: { role: 'Engineer', company: 'Synthetic company' },
    artifact: { ...selected, content: { text: 'Private draft body' }, provenanceRefs: [], evidenceRefs: [] },
    review: { status: 'passed', reviewHash: `sha256:${'c'.repeat(64)}`, evidenceRefs: [], findings: [] },
    sourceEvidence: { freshness: 'current', items: [] }, ...change,
  }, selected)
  expect(payload).not.toBeNull()
  const key = JSON.stringify([hooks.userId, scope.sessionId, selected.artifactId, selected.version, selected.contentHash, selected.sourceDigest])
  hooks.overrides.unshift({ key, payload, loading: false, error: false })
}

type ElementProps = { children?: React.ReactNode; onClick?: () => void; disabled?: boolean; [key: string]: unknown }
function findNode(node: React.ReactNode, predicate: (element: React.ReactElement<ElementProps>) => boolean): React.ReactElement<ElementProps> | null {
  for (const child of React.Children.toArray(node)) {
    if (!React.isValidElement<ElementProps>(child)) continue
    if (predicate(child)) return child
    const nested = findNode(child.props.children, predicate)
    if (nested) return nested
  }
  return null
}

function controlNode(scope = props, onReviewRequested = vi.fn()) {
  setDraft(scope)
  const card = SelectedJobDraftArtifact({ ...scope, onReviewRequested })
  const container = findNode(card, element => element.props['data-reviewed-application-review-request'] === 'true')
  if (!container) throw new Error('Review request was not rendered')
  return React.Children.only(container.props.children) as React.ReactElement<ElementProps>
}

function mountControl(element: React.ReactElement<ElementProps>, status?: string) {
  if (typeof element.type !== 'function') throw new Error('Review request control is unavailable')
  if (status) hooks.overrides.push(status)
  const result = (element.type as (props: ElementProps) => React.ReactNode)(element.props)
  const button = findNode(result, child => child.type === 'button')
  if (!button?.props.onClick) throw new Error('Review request button is unavailable')
  return { click: button.props.onClick, button, setStatus: hooks.setters.at(-1), unmount: hooks.cleanups.at(-1) }
}

describe('reviewing the current selected draft', () => {
  beforeEach(() => {
    hooks.userId = owner
    hooks.lang = 'en'
    hooks.overrides = []
    hooks.setters = []
    hooks.cleanups = []
  })
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['en', 'Request review of application materials'],
    ['zh', '请求审查申请材料'],
  ] as const)('renders one explicit review action in %s', (lang, label) => {
    hooks.lang = lang
    setDraft()
    const html = renderToStaticMarkup(<SelectedJobDraftArtifact {...props} />)
    expect(html.match(/data-reviewed-application-review-request/g)).toHaveLength(1)
    expect(html).toContain(`>${label}</button>`)
    expect(html).not.toContain('submission')
  })

  it('leaves the read-only card visible without a verified source or fresh passed review', () => {
    for (const change of [
      { isCurrentVersion: false },
      { review: null },
      { sourceEvidence: { freshness: 'stale', items: [] } },
      { sourceEvidence: { freshness: 'unavailable', items: [] } },
    ]) {
      setDraft(props, change)
      const html = renderToStaticMarkup(<SelectedJobDraftArtifact {...props} />)
      expect(html).toContain('Private draft body')
      expect(html).not.toContain('data-reviewed-application-review-request')
    }
    setDraft()
    expect(renderToStaticMarkup(<SelectedJobDraftArtifact {...props} reviewSourceTurnId={null} />)).not.toContain('data-reviewed-application-review-request')
    setDraft()
    hooks.userId = null
    const signedOut = renderToStaticMarkup(<SelectedJobDraftArtifact {...props} />)
    expect(signedOut).not.toContain('Private draft body')
    expect(signedOut).not.toContain('data-reviewed-application-review-request')
  })

  it('issues one POST before a render can disable duplicate presses and acknowledges acceptance once', async () => {
    const onRequested = vi.fn()
    let respond!: (result: Response) => void
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(new Promise(resolve => { respond = resolve }))
    vi.stubGlobal('fetch', fetcher)
    const control = mountControl(controlNode(props, onRequested))
    control.click()
    control.click()
    expect(fetcher).toHaveBeenCalledOnce()
    expect(control.setStatus).toHaveBeenCalledExactlyOnceWith('pending')
    expect(onRequested).not.toHaveBeenCalled()
    respond(Response.json({ turnId: 'review-turn', disposition: 'started' }, { status: 202 }))
    await vi.waitFor(() => expect(control.setStatus).toHaveBeenLastCalledWith('accepted'))
    expect(onRequested).toHaveBeenCalledOnce()
    control.click()
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('reuses the command id after an uncertain failure and recovers a duplicate receipt', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('sensitive network detail'))
      .mockResolvedValueOnce(Response.json({ turnId: 'review-turn', disposition: 'duplicate' }, { status: 200 }))
    vi.stubGlobal('fetch', fetcher)
    const element = controlNode(), control = mountControl(element)
    control.click()
    await vi.waitFor(() => expect(control.setStatus).toHaveBeenLastCalledWith('failed'))
    hooks.overrides.push('failed')
    const html = renderToStaticMarkup(element)
    expect(html).toContain('Could not confirm the review request. Try again.')
    expect(html).not.toContain('sensitive network detail')
    control.click()
    await vi.waitFor(() => expect(control.setStatus).toHaveBeenLastCalledWith('accepted'))
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[0]?.[1]?.body).toBe(fetcher.mock.calls[1]?.[1]?.body)
  })

  it.each([
    { sessionId: 'other-session' },
    { reviewSourceTurnId: 'other-source' },
    { artifactRef: { ...ref, version: 3 } },
  ])('abandons late feedback after the displayed scope changes (%j)', async change => {
    let respond!: (value: Response) => void
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(new Promise(resolve => { respond = resolve }))
    vi.stubGlobal('fetch', fetcher)
    const onRequested = vi.fn(), first = controlNode(props, onRequested), control = mountControl(first)
    control.click()
    const next = controlNode({ ...props, ...change })
    expect(next.key).not.toBe(first.key)
    control.unmount?.()
    const restored = mountControl(controlNode(props))
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    const json = vi.fn(async () => ({ turnId: 'late-review', disposition: 'started' }))
    const late = Response.json({}, { status: 202 })
    vi.spyOn(late, 'json').mockImplementation(json)
    respond(late)
    await vi.waitFor(() => expect(json).toHaveBeenCalledOnce())
    expect(control.setStatus).toHaveBeenCalledExactlyOnceWith('pending')
    expect(restored.setStatus).not.toHaveBeenCalled()
    expect(onRequested).not.toHaveBeenCalled()
  })
})

import React, { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSessionObjectivePersonaMemoryRequestFence, parseSessionObjectivePersonaSnapshot,
  sessionObjectivePersonaMemoryStateForSelection, SessionObjectivePersonaMemoryDisclosureView,
  useSessionObjectivePersonaMemoryDisclosure,
} from './SessionObjectivePersonaMemoryDisclosure'

vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: 'en', t: (key: string) => key }) }))

const captured = {
  kind: 'captured', sessionId: 'session-a', capturedAt: '2026-10-15T10:00:00.000Z',
  facts: [{ key: 'target_location', label: 'Preferred city', category: 'preferences', source: 'confirmed',
    value: 'Dublin', updatedAt: '2026-10-14T09:00:00.000Z' }], instructions: [],
} as const
const capturedInstruction = {
  text: 'Prefer roles with a strong accessibility focus.', updatedAt: '2026-10-14T10:00:00.000Z',
  origin: { kind: 'verified', sourceKind: 'task_mailbox', sourceSession: 'other', delivery: 'follow_up',
    sourceText: 'Please keep accessibility roles in mind.', sourceCreatedAt: '2026-10-13T10:00:00.000Z' },
} as const

describe('SessionObjectivePersonaMemoryDisclosure', () => {
  it('accepts only closed snapshot projections and distinguishes absent, empty, captured and overflow', () => {
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'not_captured' } })).toEqual({ kind: 'not_captured' })
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: [] } }))
      .toEqual({ kind: 'captured', capturedAt: captured.capturedAt, facts: [], instructions: [] })
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: [], instructions: [] } }))
      .toEqual({ kind: 'captured', capturedAt: captured.capturedAt, facts: [], instructions: [] })
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: captured.facts, instructions: [] } }))
      .toMatchObject({ kind: 'captured', facts: [{ value: 'Dublin' }] })
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: [
      ...captured.facts, { key: 'planning_instruction', label: 'Planning instruction', category: 'planning_instruction', source: 'confirmed',
        value: 'Prefer accessibility roles.', updatedAt: captured.capturedAt },
    ] } })).toMatchObject({ kind: 'captured', facts: [{ value: 'Dublin' }], instructions: [
      { text: 'Prefer accessibility roles.', origin: { kind: 'legacy_unavailable' } },
    ] })
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'overflow', reason: 'byte_limit', observedFactCount: 2 } }))
      .toEqual({ kind: 'overflow', reason: 'byte_limit', observedFactCount: 2 })
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: [], digest: 'private' } })).toBeNull()
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: 'bad-date', facts: [] } })).toBeNull()
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'future-version' } })).toBeNull()
  })

  it('accepts verified and unavailable instruction origins without exposing selectors', () => {
    const parsed = parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: [],
      instructions: [capturedInstruction, { text: 'Keep answers concise.', updatedAt: captured.capturedAt, origin: { kind: 'unavailable' } },
        { text: 'Older instruction.', updatedAt: captured.capturedAt, origin: { kind: 'legacy_unavailable' } }] } })
    expect(parsed).toMatchObject({ kind: 'captured', instructions: [
      { text: capturedInstruction.text, origin: { kind: 'verified', sourceKind: 'task_mailbox', sourceSession: 'other' } },
      { origin: { kind: 'unavailable' } }, { origin: { kind: 'legacy_unavailable' } },
    ] })
    expect(JSON.stringify(parsed)).not.toContain('sourceSessionId')
    expect(JSON.stringify(parsed)).not.toContain('private-source-id')
    expect(parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: [],
      instructions: [{ ...capturedInstruction, origin: { ...capturedInstruction.origin, sourceSessionId: 'private-source-id' } }] } })).toBeNull()
  })

  it('fences old requests and never renders another selected Session’s prior facts', () => {
    const fence = createSessionObjectivePersonaMemoryRequestFence()
    const old = fence.begin('session-a'), current = fence.begin('session-b')
    expect(fence.isCurrent(old, 'session-a')).toBe(false)
    expect(fence.isCurrent(current, 'session-b')).toBe(true)
    expect(sessionObjectivePersonaMemoryStateForSelection(captured, 'session-b', false))
      .toEqual({ kind: 'unloaded', sessionId: 'session-b' })
    expect(sessionObjectivePersonaMemoryStateForSelection(captured, 'session-b', true))
      .toEqual({ kind: 'loading', sessionId: 'session-b' })
    expect(sessionObjectivePersonaMemoryStateForSelection(captured, null, false)).toEqual({ kind: 'idle' })
    fence.cancel(old)
    expect(fence.isCurrent(current, 'session-b')).toBe(true)
  })

  it('starts the private read only after opening and discards a late response after Session switching', async () => {
    const responses: Array<(response: Response) => void> = []
    const get = vi.fn<typeof fetch>().mockImplementation(() => new Promise(resolve => responses.push(resolve)))
    vi.stubGlobal('fetch', get)
    const probe = mountDisclosure()
    await probe.render('session-a')
    expect(get).not.toHaveBeenCalled()
    expect(probe.current().state).toEqual({ kind: 'unloaded', sessionId: 'session-a' })

    await probe.toggle(true)
    expect(get).toHaveBeenCalledOnce()
    expect(String(get.mock.calls[0]![0])).toBe('/api/agent/sessions/session-a/persona-memory?projection=v2')
    await probe.render('session-b')
    expect(probe.current()).toMatchObject({ open: false, state: { kind: 'unloaded', sessionId: 'session-b' } })
    await act(async () => {
      responses[0]!(Response.json({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: captured.facts, instructions: [] } }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(probe.current().state).toEqual({ kind: 'unloaded', sessionId: 'session-b' })

    await probe.toggle(true)
    expect(get).toHaveBeenCalledTimes(2)
    expect(String(get.mock.calls[1]![0])).toBe('/api/agent/sessions/session-b/persona-memory?projection=v2')
    await act(async () => {
      responses[1]!(Response.json({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: [
        { key: 'target_location', label: 'Preferred city', category: 'preferences', source: 'confirmed',
          value: 'Dublin', updatedAt: captured.capturedAt },
      ] } }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(probe.current().state).toEqual({ kind: 'captured', sessionId: 'session-b', capturedAt: captured.capturedAt,
      facts: [{ key: 'target_location', label: 'Preferred city', category: 'preferences', source: 'confirmed',
        value: 'Dublin', updatedAt: captured.capturedAt }], instructions: [] })
  })

  it('keeps the disclosure closed until its native details control reports an open event', () => {
    const onOpenChange = vi.fn()
    const tree = SessionObjectivePersonaMemoryDisclosureView({ state: { kind: 'unloaded', sessionId: 'session-a' }, lang: 'en',
      open: false, onOpenChange, onRetry: vi.fn() })
    const details = findDetails(tree)
    expect(details?.props.open).toBe(false)
    expect(renderToStaticMarkup(tree)).not.toContain('Checking this Session’s saved context')
    details?.props.onToggle?.({ currentTarget: { open: true } } as unknown as React.SyntheticEvent<HTMLDetailsElement>)
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    details?.props.onToggle?.({ currentTarget: { open: false } } as unknown as React.SyntheticEvent<HTMLDetailsElement>)
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })

  it('shows captured facts as saved context without claiming model use or decision impact', () => {
    const html = renderToStaticMarkup(<SessionObjectivePersonaMemoryDisclosureView state={captured} lang="en" open onOpenChange={vi.fn()} onRetry={vi.fn()} />)
    expect(html).toContain('Preferred city')
    expect(html).toContain('Dublin')
    expect(html).toContain('confirmed')
    expect(html).toContain('Snapshot captured')
    expect(html).toContain('does not show whether the model used them')
    expect(html).toContain('Revocation affects only snapshots captured afterward')
    expect(html).toContain('cannot remove this Session’s snapshot')
    expect(html).toContain('content already sent to a model provider')
    expect(html).not.toContain('session-a')
  })

  it('renders generic planning instructions from a v1 API response with an unavailable origin', () => {
    const parsed = parseSessionObjectivePersonaSnapshot({ snapshot: { kind: 'captured', capturedAt: captured.capturedAt, facts: [
      { key: 'planning_instruction', label: 'Planning instruction', category: 'planning_instruction', source: 'confirmed',
        value: 'Prefer accessibility roles.', updatedAt: captured.capturedAt },
    ] } })
    const html = renderToStaticMarkup(<SessionObjectivePersonaMemoryDisclosureView state={{ ...parsed!, sessionId: 's' }} lang="en" open onOpenChange={vi.fn()} onRetry={vi.fn()} />)
    expect(html).toContain('Captured planning instructions')
    expect(html).toContain('Prefer accessibility roles.')
    expect(html).toContain('A verifiable source is unavailable in this response version')
  })

  it('distinguishes empty, not-yet-captured, overflow and unavailable states', () => {
    const render = (state: React.ComponentProps<typeof SessionObjectivePersonaMemoryDisclosureView>['state']) =>
      renderToStaticMarkup(<SessionObjectivePersonaMemoryDisclosureView state={state} lang="en" open onOpenChange={vi.fn()} onRetry={vi.fn()} />)
    expect(render({ kind: 'captured', sessionId: 's', capturedAt: captured.capturedAt, facts: [], instructions: [] })).toContain('contains no confirmed Persona facts')
    expect(render({ kind: 'not_captured', sessionId: 's' })).toContain('Consent changes can affect this Session until its snapshot is captured')
    expect(render({ kind: 'not_captured', sessionId: 's' })).toContain('>Refresh</button>')
    expect(render({ kind: 'overflow', sessionId: 's', reason: 'fact_limit', observedFactCount: 33 })).toContain('fact limit was exceeded')
    expect(render({ kind: 'unavailable', sessionId: 's' })).toContain('could not be verified')
    expect(render({ kind: 'not_found', sessionId: 's' })).toContain('This Session is not available')
  })

  it.each([
    ['en', 'first eligible Objective planning step', 'does not show whether the model used them', 'Revocation affects only snapshots captured afterward'],
    ['de', 'erste geeignete Objective-Planungsschritt', 'nicht hervor, ob das Modell sie verwendet', 'Ein Widerruf wirkt sich nur auf später erstellte Snapshots'],
    ['fr', 'première étape admissible de planification d’objectif', 'ne prouve pas que le modèle les a utilisés', 'ne concerne que les instantanés créés ensuite'],
    ['es', 'primer paso de planificación de objetivos que cumpla los requisitos', 'no demuestra que el modelo los usara', 'solo afecta a las instantáneas capturadas después'],
    ['nl', 'eerste geschikte Objective-planningsstap', 'Dit toont niet aan dat het model ze heeft gebruikt', 'heeft alleen effect op snapshots die daarna worden vastgelegd'],
    ['zh', '首个符合条件的目标规划步骤', '这不代表模型实际使用了它们', '撤销授权只影响此后创建的快照'],
  ] as const)('explains capture timing, evidence limits and revocation in %s', (lang, captureText, savedText, revokeText) => {
    const notCaptured = renderToStaticMarkup(<SessionObjectivePersonaMemoryDisclosureView state={{ kind: 'not_captured', sessionId: 's' }} lang={lang} open onOpenChange={vi.fn()} onRetry={vi.fn()} />)
    const saved = renderToStaticMarkup(<SessionObjectivePersonaMemoryDisclosureView state={{ ...captured, sessionId: 's' }} lang={lang} open onOpenChange={vi.fn()} onRetry={vi.fn()} />)
    expect(notCaptured).toContain(captureText)
    expect(saved).toContain(savedText)
    expect(saved).toContain(revokeText)
  })

  it('separates captured instructions and shows verified or unavailable origin without IDs', () => {
    const state = { ...captured, instructions: [capturedInstruction,
      { text: 'Older saved instruction.', updatedAt: captured.capturedAt, origin: { kind: 'legacy_unavailable' as const } },
      { text: 'Source deleted.', updatedAt: captured.capturedAt, origin: { kind: 'unavailable' as const } }] }
    const html = renderToStaticMarkup(<SessionObjectivePersonaMemoryDisclosureView state={state} lang="en" open onOpenChange={vi.fn()} onRetry={vi.fn()} />)
    expect(html).toContain('Captured Persona facts')
    expect(html).toContain('Captured planning instructions')
    expect(html).toContain(capturedInstruction.text)
    expect(html).toContain('Task-targeted follow-up')
    expect(html).toContain('Another Session')
    expect(html).toContain(capturedInstruction.origin.sourceText)
    expect(html).toContain('A verifiable source is unavailable in this response version')
    expect(html).toContain('The source cannot be verified now; no source text is shown')
    expect(html).not.toContain('private-source-id')
    expect(html).not.toContain('sourceSessionId')
  })
})

let mountedRoot: Root | undefined
function mountDisclosure() {
  let observed: ReturnType<typeof useSessionObjectivePersonaMemoryDisclosure> | undefined
  function Probe({ sessionId }: { sessionId: string | null }) {
    observed = useSessionObjectivePersonaMemoryDisclosure(sessionId)
    return null
  }
  const ownerDocument = { nodeType: 9, addEventListener() {}, removeEventListener() {}, body: { nodeName: 'BODY' } }
  const container = { nodeType: 1, tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument,
    addEventListener() {}, removeEventListener() {}, textContent: '' }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', { document: ownerDocument, HTMLIFrameElement: class {} })
  const root = createRoot(container as unknown as HTMLElement)
  mountedRoot = root
  return {
    render: async (sessionId: string | null) => { await act(async () => { root.render(createElement(Probe, { sessionId })) }) },
    toggle: async (open: boolean) => { await act(async () => { current().onOpenChange(open) }) },
    current: () => current(),
  }
  function current() {
    if (!observed) throw new Error('Persona memory disclosure did not render')
    return observed
  }
}

function findDetails(node: React.ReactNode): React.ReactElement<{
  open?: boolean; onToggle?: (event: React.SyntheticEvent<HTMLDetailsElement>) => void
}> | null {
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return null
  if (node.type === 'details') return node as React.ReactElement<{ open?: boolean; onToggle?: (event: React.SyntheticEvent<HTMLDetailsElement>) => void }>
  for (const child of React.Children.toArray(node.props.children)) {
    const details = findDetails(child)
    if (details) return details
  }
  return null
}

afterEach(async () => {
  try { await act(async () => { mountedRoot?.unmount() }) }
  finally { mountedRoot = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks() }
})

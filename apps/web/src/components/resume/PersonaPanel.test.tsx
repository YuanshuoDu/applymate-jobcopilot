import React, { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/i18n', () => {
  const t = (key: string) => key
  return { useI18n: () => ({ lang: 'en', t }) }
})
vi.mock('@/lib/persona-paste', () => ({ personaFieldsFromResumeContent: () => [{
  key: 'target_location', label: 'Target location', value: 'Berlin', category: 'preferences', confidence: 1,
  source: 'paste', updatedAt: '2026-10-24T12:00:00.000Z', consentAt: '2026-10-24T12:00:00.000Z',
}] }))

import { PersonaPanel, personaFieldsSaveError } from './PersonaPanel'
import { personaObjectivePlanningMessage } from '@/lib/persona-objective-planning-messages'
import type { Lang } from '@/lib/i18n'

describe('PersonaPanel discovery consent', () => {
  it('shows the existing sharing disclosure and current-selection estimate context', () => {
    const html = renderToStaticMarkup(<PersonaPanel isDefault onEditResume={vi.fn()} onUseAsProfile={vi.fn()} />)
    expect(html).toContain('Discovery preferences')
    expect(html).toContain('sent to your configured AI model')
    expect(html).toContain('may reuse an existing Session')
    expect(html).toContain('does not authorize applications or other actions')
    expect(html).toContain('Estimate for the currently selected facts if a new discovery snapshot is created')
    expect(html).toContain('does not describe an existing Session snapshot')
  })

  it('mounts a separate objective planning preference with an independent purpose disclosure', () => {
    const html = renderToStaticMarkup(<PersonaPanel isDefault onEditResume={vi.fn()} onUseAsProfile={vi.fn()} />)
    expect(html).toContain('data-persona-objective-planning-consent="true"')
    expect(html).toContain('Objective planning preferences')
    expect(html).toContain('stored in an Objective Session and its event history')
    expect(html).toContain('first eligible Objective planning step')
    expect(html).toContain('may be sent to your configured AI model provider')
    expect(html).toContain('An existing Session with no snapshot yet uses your then-current consent')
    expect(html).toContain('keeps the same snapshot')
    expect(html).toContain('Revoking affects only snapshots captured later')
    expect(html).toContain('does not authorize applications, submissions, or other agent actions')
    expect(html).toContain('data-persona-discovery-consent="true"')
  })

  it.each<Lang>(['en', 'de', 'fr', 'es', 'nl', 'zh'])('maps Objective capacity errors to a localized recovery action in %s', lang => {
    expect(personaFieldsSaveError({ error: 'objective_planning_capacity_exceeded' }, lang, 'save failed'))
      .toBe(personaObjectivePlanningMessage(lang, 'capacityExceeded'))
    expect(personaFieldsSaveError({ error: 'objective_planning_capacity_unavailable' }, lang, 'save failed'))
      .toBe('save failed')
    expect(personaFieldsSaveError({ error: 'other_error' }, lang, 'save failed')).toBe('other_error')
    expect(personaFieldsSaveError(null, lang, 'save failed')).toBe('save failed')
  })

  it('keeps a manually edited field visible after the capacity endpoint rejects its save', async () => {
    const fetcher = capacityRejectingFetch()
    vi.stubGlobal('fetch', fetcher)
    const panel = mountPanel()
    await panel.render()

    await panel.run(() => findButton(panel.tree(), 'persona.add')?.props.onClick?.())
    await panel.run(() => findPlaceholder(panel.tree(), 'persona.questionLabel')?.props.onChange?.({ target: { value: 'Notice period' } }))
    await panel.run(() => findPlaceholder(panel.tree(), 'persona.answer')?.props.onChange?.({ target: { value: 'One month' } }))
    await panel.run(() => findButton(panel.tree(), 'persona.save')?.props.onClick?.())

    expect(findPlaceholder(panel.tree(), 'persona.questionLabel')?.props.value).toBe('Notice period')
    expect(findPlaceholder(panel.tree(), 'persona.answer')?.props.value).toBe('One month')
    expect(renderToStaticMarkup(panel.tree())).toContain('Objective-planning memory is at capacity')
    expect(fetcher.mock.calls.filter(([url, init]) => String(url) === '/api/me/persona/fields' && init?.method === 'POST')).toHaveLength(1)
  })

  it('keeps pasted text and its preview visible after the capacity endpoint rejects its save', async () => {
    const fetcher = capacityRejectingFetch()
    vi.stubGlobal('fetch', fetcher)
    const panel = mountPanel()
    const pastedText = 'My experience includes software engineering, distributed systems, and mentoring across several teams.'
    await panel.render()

    await panel.run(() => findButton(panel.tree(), 'persona.pasteAction')?.props.onClick?.())
    await panel.run(() => findPlaceholder(panel.tree(), 'persona.pastePlaceholder')?.props.onChange?.({ target: { value: pastedText } }))
    await panel.run(() => findButton(panel.tree(), 'persona.pasteAnalyze')?.props.onClick?.())
    expect(renderToStaticMarkup(panel.tree())).toContain('Target location')
    expect(renderToStaticMarkup(panel.tree())).toContain('Berlin')
    await panel.run(() => findButton(panel.tree(), 'persona.pasteConfirm')?.props.onClick?.())

    expect(findPlaceholder(panel.tree(), 'persona.pastePlaceholder')?.props.value).toBe(pastedText)
    expect(renderToStaticMarkup(panel.tree())).toContain('Target location')
    expect(renderToStaticMarkup(panel.tree())).toContain('Berlin')
    expect(renderToStaticMarkup(panel.tree())).toContain('Objective-planning memory is at capacity')
    expect(fetcher.mock.calls.filter(([url, init]) => String(url) === '/api/me/persona/fields' && init?.method === 'POST')).toHaveLength(1)
  })
})

type TestElementProps = {
  children?: React.ReactNode
  onClick?: () => void
  onChange?: (event: { target: { value: string } }) => void
  placeholder?: string
  value?: string
}

function capacityRejectingFetch(): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (String(url) === '/api/me/persona') return Response.json({ profile: null })
    if (String(url) === '/api/resume/intake' && init?.method === 'POST') return Response.json({ parsed: {} })
    if (String(url) === '/api/me/persona/fields' && init?.method === 'POST') {
      return Response.json({ error: 'objective_planning_capacity_exceeded' }, { status: 409 })
    }
    throw new Error(`Unexpected PersonaPanel request: ${String(url)}`)
  })
}

function mountPanel() {
  let tree: React.ReactNode
  function Probe() {
    tree = PersonaPanel({ isDefault: true, onEditResume: vi.fn(), onUseAsProfile: vi.fn() })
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
    render: async () => {
      await act(async () => { root.render(createElement(Probe)); await flushMicrotasks() })
    },
    run: async (action: () => void) => { await act(async () => { action(); await flushMicrotasks() }) },
    tree: () => {
      if (!tree) throw new Error('PersonaPanel did not render')
      return tree
    },
  }
}

function findButton(node: React.ReactNode, label: string): React.ReactElement<TestElementProps> | null {
  return findElement(node, element => element.type === 'button' && elementText(element).includes(label))
}

function findPlaceholder(node: React.ReactNode, placeholder: string): React.ReactElement<TestElementProps> | null {
  return findElement(node, element => element.props.placeholder === placeholder)
}

function findElement(node: React.ReactNode, predicate: (element: React.ReactElement<TestElementProps>) => boolean): React.ReactElement<TestElementProps> | null {
  if (!React.isValidElement<TestElementProps>(node)) return null
  if (predicate(node)) return node
  for (const child of React.Children.toArray(node.props.children)) {
    const found = findElement(child, predicate)
    if (found) return found
  }
  return null
}

function elementText(node: React.ReactNode): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(elementText).join(' ')
  if (React.isValidElement<TestElementProps>(node)) return elementText(node.props.children)
  return ''
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

let mountedRoot: Root | undefined
afterEach(async () => {
  try { await act(async () => { mountedRoot?.unmount() }) }
  finally { mountedRoot = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks() }
})

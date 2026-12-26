import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

type HookHarness = {
  state(initial: unknown): [unknown, (value: unknown) => void]
  ref(initial: unknown): { current: unknown }
  memo<T>(factory: () => T, dependencies: readonly unknown[]): T
  effect(setup: React.EffectCallback, dependencies?: readonly unknown[]): void
}
const hooks = vi.hoisted(() => ({ active: null as HookHarness | null }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: 'en' }) }))
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: (initial: unknown) => hooks.active?.state(initial) ?? actual.useState(initial),
    useRef: (initial: unknown) => hooks.active?.ref(initial) ?? actual.useRef(initial),
    useMemo: <T,>(factory: () => T, dependencies: readonly unknown[]) => hooks.active?.memo(factory, dependencies) ?? actual.useMemo(factory, dependencies),
    useEffect: (setup: React.EffectCallback, dependencies?: readonly unknown[]) => hooks.active ? hooks.active.effect(setup, dependencies) : actual.useEffect(setup, dependencies),
  }
})

import {
  createSessionObjectivePlanningInstructionsFence, parseSessionObjectivePlanningInstructions,
  SessionObjectivePlanningInstructions,
} from './SessionObjectivePlanningInstructions'

const source = { sourceKind: 'agent_input', sourceId: 'input_1', turnId: 'turn_1', delivery: 'steer', text: 'Please prioritize remote roles.', acceptedSequence: '12', createdAt: '2026-10-15T10:00:00.000Z' } as const
const mailboxSource = { sourceKind: 'task_mailbox', sourceId: 'message_1', turnId: 'turn_2', taskId: 'child_task_2', attempt: 2, delivery: 'follow_up', text: 'The child found a role-specific constraint.', acceptedSequence: '18', createdAt: '2026-10-15T10:05:00.000Z' } as const
const sourceValue = (kind: string, id: string) => JSON.stringify([kind, id])
const instruction = { id: 'fact_1', sourceKind: source.sourceKind, sourceId: source.sourceId, sourceSessionId: 'session_1', sourceText: source.text,
  text: 'Prioritize remote roles.', enabled: true, version: '2026-10-15T10:00:00.000Z', createdAt: '2026-10-15T10:00:00.000Z', updatedAt: '2026-10-15T10:00:00.000Z' } as const
const mailboxInstruction = { ...instruction, id: 'fact_mailbox', sourceKind: mailboxSource.sourceKind, sourceId: mailboxSource.sourceId, sourceText: mailboxSource.text, text: 'Retain the child task’s concrete constraint.' }
const snapshot = (instructions: readonly unknown[] = [], sources: readonly unknown[] = [source]) => ({ sources, instructions })

function runner(sessionId: string) {
  const cells: unknown[] = [], deps: (readonly unknown[] | undefined)[] = [], cleanups: (() => void)[] = []
  const effects: { index: number; setup: React.EffectCallback }[] = []
  let index = 0
  const harness: HookHarness = {
    state(initial) {
      const current = index++
      if (!(current in cells)) cells[current] = { value: initial }
      const cell = cells[current] as { value: unknown }
      return [cell.value, value => { cell.value = value }]
    },
    ref(initial) {
      const current = index++
      if (!(current in cells)) cells[current] = { current: initial }
      return cells[current] as { current: unknown }
    },
    memo<T>(factory: () => T, dependencies: readonly unknown[]): T {
      const current = index++
      const cell = cells[current] as { value: unknown; dependencies: readonly unknown[] } | undefined
      if (!cell || dependencies.some((value, i) => value !== cell.dependencies[i])) cells[current] = { value: factory(), dependencies }
      return (cells[current] as { value: T }).value
    },
    effect(setup, dependencies) {
      const current = index++, previous = deps[current]
      if (!previous || !dependencies || dependencies.some((value, i) => value !== previous[i])) {
        deps[current] = dependencies; effects.push({ index: current, setup })
      }
    },
  }
  function render() {
    index = 0; effects.length = 0; hooks.active = harness
    let tree: React.ReactNode
    try { tree = SessionObjectivePlanningInstructions({ sessionId }) } finally { hooks.active = null }
    for (const effect of effects) { cleanups[effect.index]?.(); const result = effect.setup(); if (typeof result === 'function') cleanups[effect.index] = result }
    return tree
  }
  function expand() {
    const tree = render()
    call(elements(tree, 'details')[0]!, 'onToggle', { currentTarget: { open: true } })
    return render()
  }
  return { render, expand }
}

function elements(node: React.ReactNode, type: string): React.ReactElement<Record<string, unknown>>[] {
  if (!React.isValidElement(node)) return []
  const element = node as React.ReactElement<Record<string, unknown>>
  return [...(element.type === type ? [element] : []), ...React.Children.toArray(element.props.children as React.ReactNode).flatMap(child => elements(child, type))]
}
function button(tree: React.ReactNode, label: string) {
  const found = elements(tree, 'button').filter(element => element.props.children === label)
  if (!found.length) throw new Error(`Missing button ${label}`)
  return found[found.length - 1]!
}
function call(element: React.ReactElement<Record<string, unknown>>, key: 'onClick' | 'onChange' | 'onToggle', event?: unknown): unknown {
  const handler = element.props[key]
  if (typeof handler !== 'function') throw new Error(`Missing ${key}`)
  return (handler as (value?: unknown) => unknown)(event)
}
async function settle() { await new Promise(resolve => setTimeout(resolve, 0)) }

afterEach(() => { hooks.active = null; vi.unstubAllGlobals() })

describe('SessionObjectivePlanningInstructions', () => {
  it('accepts only closed, bounded source and instruction projections', () => {
    expect(parseSessionObjectivePlanningInstructions(snapshot([]))).toEqual({ sources: [source], instructions: [] })
    expect(parseSessionObjectivePlanningInstructions(snapshot([instruction]))?.instructions[0]).toMatchObject({ text: instruction.text })
    expect(parseSessionObjectivePlanningInstructions(snapshot([instruction]), 'session_1')).not.toBeNull()
    expect(parseSessionObjectivePlanningInstructions(snapshot([{ ...instruction, sourceText: 'different source' }]), 'session_1')).toBeNull()
    expect(parseSessionObjectivePlanningInstructions({ ...snapshot(), sources: [{ ...source, delivery: 'assistant' }] })).toBeNull()
    expect(parseSessionObjectivePlanningInstructions({ ...snapshot(), sources: [{ ...source, modelSuggestion: true }] })).toBeNull()
    expect(parseSessionObjectivePlanningInstructions(snapshot([], [source, mailboxSource]))?.sources).toHaveLength(2)
    expect(parseSessionObjectivePlanningInstructions(snapshot([mailboxInstruction], [source, mailboxSource]), 'session_1')).not.toBeNull()
    expect(parseSessionObjectivePlanningInstructions(snapshot([], [{ ...mailboxSource, attempt: 0 }]))).toBeNull()
    expect(parseSessionObjectivePlanningInstructions(snapshot([], [{ ...mailboxSource, delivery: 'steer' }]))).toBeNull()
    expect(parseSessionObjectivePlanningInstructions(snapshot([], [{ ...mailboxSource, sourceKind: 'agent_input' }]))).toBeNull()
    expect(parseSessionObjectivePlanningInstructions(snapshot([], [mailboxSource, mailboxSource]))).toBeNull()
    expect(parseSessionObjectivePlanningInstructions(snapshot([{ ...instruction, text: '😀'.repeat(600) }]))).toBeNull()
    expect(parseSessionObjectivePlanningInstructions(snapshot([instruction, instruction]))).toBeNull()
  })

  it('rejects stale reads after the selected Session changes', () => {
    const fence = createSessionObjectivePlanningInstructionsFence()
    const old = fence.begin('session-a'), current = fence.begin('session-b')
    expect(fence.current('session-a')).toBeNull()
    expect(fence.isCurrent(old, 'session-a')).toBe(false)
    expect(fence.isCurrent(current, 'session-b')).toBe(true)
    fence.cancel(old)
    expect(fence.isCurrent(current, 'session-b')).toBe(true)
  })

  it('does not read until the disclosure opens, then reads the selected Session', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(snapshot()))
    vi.stubGlobal('fetch', request)
    const view = runner('session_1')
    const tree = view.render()
    await settle()
    expect(request).not.toHaveBeenCalled()
    expect(elements(tree, 'details')[0]?.props.open).toBe(false)
    view.expand(); await settle()
    expect(request).toHaveBeenCalledTimes(1)
    expect(String(request.mock.calls[0]?.[0])).toContain('/session_1/planning-instructions')
  })

  it('requires source selection and explicit confirmation before posting, then reads the saved value back', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(snapshot()))
      .mockResolvedValueOnce(Response.json({ instruction }))
      .mockResolvedValueOnce(Response.json(snapshot([instruction])))
    vi.stubGlobal('fetch', request)
    const view = runner('session_1')
    view.expand(); await settle(); let tree = view.render()
    expect(request).toHaveBeenCalledTimes(1)
    expect(elements(tree, 'button').some(button => button.props.children === 'Confirm and save')).toBe(false)
    const select = elements(tree, 'select')[0]
    call(select, 'onChange', { target: { value: sourceValue(source.sourceKind, source.sourceId) } })
    tree = view.render()
    expect(elements(tree, 'textarea')[0].props.value).toBe(source.text)
    expect(request).toHaveBeenCalledTimes(1)
    const checkbox = elements(tree, 'input').find(input => input.props.type === 'checkbox')!
    call(checkbox, 'onChange', { target: { checked: true } })
    tree = view.render()
    const textarea = elements(tree, 'textarea')[0]
    call(textarea, 'onChange', { target: { value: 'Prioritize remote roles.' } })
    tree = view.render()
    expect(elements(tree, 'input').find(input => input.props.type === 'checkbox')?.props.checked).toBe(false)
    call(elements(tree, 'input').find(input => input.props.type === 'checkbox')!, 'onChange', { target: { checked: true } })
    tree = view.render()
    await call(elements(tree, 'button').find(button => button.props.children === 'Confirm and save')!, 'onClick')
    await settle(); tree = view.render()
    expect(request).toHaveBeenCalledTimes(3)
    const post = JSON.parse(String(request.mock.calls[1][1]?.body)) as Record<string, string>
    expect(post).toMatchObject({ sourceKind: source.sourceKind, sourceId: source.sourceId, text: 'Prioritize remote roles.' })
    expect(post.requestId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(elements(tree, 'p').some(node => node.props.children === 'Instruction saved for future Objective planning.')).toBe(true)
    expect(String(request.mock.calls[2][0])).toContain('/session_1/planning-instructions')
  })

  it('lets the user select, review, edit and explicitly save a child task mailbox follow-up by its exact selector', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(snapshot([], [source, mailboxSource])))
      .mockResolvedValueOnce(Response.json({ instruction: mailboxInstruction }))
      .mockResolvedValueOnce(Response.json(snapshot([mailboxInstruction], [source, mailboxSource])))
    vi.stubGlobal('fetch', request)
    const view = runner('session_1')
    view.expand(); await settle(); let tree = view.render()
    expect(request).toHaveBeenCalledTimes(1)
    const mailboxValue = sourceValue(mailboxSource.sourceKind, mailboxSource.sourceId)
    const mailboxOption = elements(tree, 'option').find(option => option.props.value === mailboxValue)!
    expect(String(mailboxOption.props.children)).toContain(mailboxSource.taskId)
    expect(String(mailboxOption.props.children)).toContain('attempt 2')
    call(elements(tree, 'select')[0]!, 'onChange', { target: { value: mailboxValue } }); tree = view.render()
    expect(elements(tree, 'textarea')[0]?.props.value).toBe(mailboxSource.text)
    expect(JSON.stringify(tree)).toContain(mailboxSource.text)
    const draft = 'Retain the child task’s concrete constraint.'
    call(elements(tree, 'textarea')[0]!, 'onChange', { target: { value: draft } }); tree = view.render()
    expect(button(tree, 'Confirm and save').props.disabled).toBe(true)
    expect(request).toHaveBeenCalledTimes(1)
    call(elements(tree, 'input').find(input => input.props.type === 'checkbox')!, 'onChange', { target: { checked: true } }); tree = view.render()
    await call(button(tree, 'Confirm and save'), 'onClick'); await settle(); tree = view.render()
    expect(request).toHaveBeenCalledTimes(3)
    const post = JSON.parse(String(request.mock.calls[1]?.[1]?.body)) as Record<string, string>
    expect(post).toEqual(expect.objectContaining({ sourceKind: 'task_mailbox', sourceId: mailboxSource.sourceId, text: draft }))
    expect(Object.keys(post).sort()).toEqual(['requestId', 'sourceId', 'sourceKind', 'text'])
    expect(post.requestId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(request.mock.calls[2]?.[1]?.method).toBeUndefined()
    expect(JSON.stringify(tree)).toContain('Instruction saved for future Objective planning.')
  })

  it('refreshes after a stale-source response and does not retry the write', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(snapshot()))
      .mockResolvedValueOnce(Response.json({ error: 'planning_instruction_source_invalid' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ sources: [], instructions: [] }))
    vi.stubGlobal('fetch', request)
    const view = runner('session_1')
    view.expand(); await settle(); let tree = view.render()
    call(elements(tree, 'select')[0], 'onChange', { target: { value: sourceValue(source.sourceKind, source.sourceId) } }); tree = view.render()
    call(elements(tree, 'input').find(input => input.props.type === 'checkbox')!, 'onChange', { target: { checked: true } }); tree = view.render()
    await call(elements(tree, 'button').find(button => button.props.children === 'Confirm and save')!, 'onClick')
    await settle(); tree = view.render()
    expect(request).toHaveBeenCalledTimes(3)
    expect(request.mock.calls[1][1]?.method).toBe('POST')
    expect(request.mock.calls[2][1]?.method).toBeUndefined()
    expect(JSON.stringify(tree)).toContain('This message is no longer eligible')
  })

  it('explains capacity rejection, keeps the draft, refreshes once and does not retry the save', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(snapshot()))
      .mockResolvedValueOnce(Response.json({ error: 'planning_instruction_capacity_exceeded' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json(snapshot()))
    vi.stubGlobal('fetch', request)
    const view = runner('session_1')
    view.expand(); await settle(); let tree = view.render()
    call(elements(tree, 'select')[0]!, 'onChange', { target: { value: sourceValue(source.sourceKind, source.sourceId) } }); tree = view.render()
    const draft = 'A focused planning preference.'
    call(elements(tree, 'textarea')[0]!, 'onChange', { target: { value: draft } }); tree = view.render()
    call(elements(tree, 'input').find(input => input.props.type === 'checkbox')!, 'onChange', { target: { checked: true } }); tree = view.render()
    await call(button(tree, 'Confirm and save'), 'onClick')
    await settle(); tree = view.render()
    expect(request).toHaveBeenCalledTimes(3)
    expect(request.mock.calls[1]?.[1]?.method).toBe('POST')
    expect(request.mock.calls[2]?.[1]?.method).toBeUndefined()
    expect(elements(tree, 'textarea')[0]?.props.value).toBe(draft)
    expect(JSON.stringify(tree)).toContain('Objective-planning memory is at capacity')
  })

  it('uses the displayed version for an explicit edit and revoke, then reads both back', async () => {
    const edited = { ...instruction, text: 'Focus on remote teams.', version: '2026-10-15T10:01:00.000Z', updatedAt: '2026-10-15T10:01:00.000Z' }
    const revoked = { ...edited, enabled: false, version: '2026-10-15T10:02:00.000Z', updatedAt: '2026-10-15T10:02:00.000Z' }
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(snapshot([instruction])))
      .mockResolvedValueOnce(Response.json({ instruction: edited }))
      .mockResolvedValueOnce(Response.json(snapshot([edited])))
      .mockResolvedValueOnce(Response.json({ instruction: revoked }))
      .mockResolvedValueOnce(Response.json(snapshot([revoked])))
    vi.stubGlobal('fetch', request)
    const view = runner('session_1')
    view.expand(); await settle(); let tree = view.render()
    call(button(tree, 'Edit'), 'onClick'); tree = view.render()
    call(elements(tree, 'textarea')[0]!, 'onChange', { target: { value: edited.text } }); tree = view.render()
    call(elements(tree, 'input').find(input => input.props.type === 'checkbox')!, 'onChange', { target: { checked: true } }); tree = view.render()
    call(button(tree, 'Save edit'), 'onClick'); await settle(); tree = view.render()
    expect(request.mock.calls[1][1]?.method).toBe('PATCH')
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({ instructionId: instruction.id, expectedVersion: instruction.version, text: edited.text })
    call(button(tree, 'Revoke'), 'onClick'); tree = view.render()
    expect(JSON.stringify(tree)).toContain('Revoke this instruction?')
    call(button(tree, 'Revoke'), 'onClick'); await settle(); tree = view.render()
    expect(request.mock.calls[3][1]?.method).toBe('DELETE')
    expect(JSON.parse(String(request.mock.calls[3][1]?.body))).toEqual({ instructionId: instruction.id, expectedVersion: edited.version })
    expect(JSON.stringify(tree)).toContain('Instruction revoked for future snapshots')
    expect(request).toHaveBeenCalledTimes(5)
  })

  it('lets the user explicitly reconfirm an inactive source with a new instruction text', async () => {
    const inactive = { ...instruction, text: 'Old instruction', enabled: false, version: '2026-10-15T10:02:00.000Z', updatedAt: '2026-10-15T10:02:00.000Z' }
    const reauthorized = { ...inactive, text: 'Keep plans concise.', enabled: true, version: '2026-10-15T10:03:00.000Z', updatedAt: '2026-10-15T10:03:00.000Z' }
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(snapshot([inactive])))
      .mockResolvedValueOnce(Response.json({ instruction: reauthorized }))
      .mockResolvedValueOnce(Response.json(snapshot([reauthorized])))
    vi.stubGlobal('fetch', request)
    const view = runner('session_1')
    view.expand(); await settle(); let tree = view.render()
    const selector = sourceValue(source.sourceKind, source.sourceId)
    const option = elements(tree, 'option').find(item => item.props.value === selector)
    expect(option?.props.disabled).not.toBe(true)
    call(elements(tree, 'select')[0]!, 'onChange', { target: { value: selector } }); tree = view.render()
    call(elements(tree, 'textarea')[0]!, 'onChange', { target: { value: reauthorized.text } }); tree = view.render()
    expect(button(tree, 'Confirm and save').props.disabled).toBe(true)
    call(elements(tree, 'input').find(input => input.props.type === 'checkbox')!, 'onChange', { target: { checked: true } }); tree = view.render()
    await call(button(tree, 'Confirm and save'), 'onClick'); await settle(); tree = view.render()
    const body = JSON.parse(String(request.mock.calls[1]?.[1]?.body)) as Record<string, string>
    expect(body).toMatchObject({ sourceKind: source.sourceKind, sourceId: source.sourceId, text: reauthorized.text })
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(request.mock.calls[1]?.[1]?.method).toBe('POST')
    expect(request).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(tree)).toContain('Instruction saved for future Objective planning.')
  })
})

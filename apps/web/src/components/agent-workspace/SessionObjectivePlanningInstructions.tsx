'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { Lang } from '@/lib/i18n'
import { useI18n } from '@/lib/i18n'
import { personaObjectivePlanningInstructionMessage as message, type PersonaObjectivePlanningInstructionMessageKey } from '@/lib/persona-objective-planning-messages'

type SourceBase = Readonly<{ sourceId: string; turnId: string; text: string; acceptedSequence: string; createdAt: string }>
type Source = (SourceBase & Readonly<{ sourceKind: 'agent_input'; delivery: 'steer' | 'follow_up' }>)
  | (SourceBase & Readonly<{ sourceKind: 'task_mailbox'; taskId: string; attempt: number; delivery: 'follow_up' }>)
type Instruction = Readonly<{ id: string; sourceKind: Source['sourceKind']; sourceId: string; sourceSessionId: string; sourceText: string | null; text: string; enabled: boolean; version: string; createdAt: string; updatedAt: string }>
type Snapshot = Readonly<{ sources: readonly Source[]; instructions: readonly Instruction[] }>
type Phase = 'loading' | 'ready' | 'unavailable'
type Feedback = 'loadInstructionsFailed' | 'saveInstructionFailed' | 'instructionUncertain' | 'instructionConflict' | 'instructionCapacityExceeded' | 'sourceUnavailable' | 'instructionSaved' | 'instructionUpdated' | 'instructionRevoked'

const MAX_SOURCE_TEXT = 20_000
const MAX_INSTRUCTION_BYTES = 2_048
const MAX_SOURCES = 64
const MAX_INSTRUCTIONS = 128
const endpoint = (sessionId: string) => `/api/agent/sessions/${encodeURIComponent(sessionId)}/planning-instructions`
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const iso = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
const text = (value: unknown, max = MAX_SOURCE_TEXT): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max
const instructionText = (value: unknown): value is string => text(value, MAX_INSTRUCTION_BYTES) && value.trim() === value
  && new TextEncoder().encode(value).length <= MAX_INSTRUCTION_BYTES
const id = (value: unknown): value is string => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 128

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean { return Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key)) }

const sourceKey = (source: Pick<Instruction, 'sourceKind' | 'sourceId'>) => JSON.stringify([source.sourceKind, source.sourceId])
function parseSource(value: unknown): Source | null {
  if (!record(value) || !id(value.sourceId) || !id(value.turnId) || !text(value.text, MAX_SOURCE_TEXT)
    || typeof value.acceptedSequence !== 'string' || !/^\d+$/.test(value.acceptedSequence) || !iso(value.createdAt)) return null
  const base = { sourceId: value.sourceId, turnId: value.turnId, text: value.text, acceptedSequence: value.acceptedSequence, createdAt: value.createdAt }
  if (value.sourceKind === 'agent_input' && exact(value, ['sourceKind', 'sourceId', 'turnId', 'delivery', 'text', 'acceptedSequence', 'createdAt'])
    && (value.delivery === 'steer' || value.delivery === 'follow_up')) return { ...base, sourceKind: 'agent_input', delivery: value.delivery }
  if (value.sourceKind === 'task_mailbox' && exact(value, ['sourceKind', 'sourceId', 'turnId', 'taskId', 'attempt', 'delivery', 'text', 'acceptedSequence', 'createdAt'])
    && id(value.taskId) && typeof value.attempt === 'number' && Number.isSafeInteger(value.attempt) && value.attempt >= 1 && value.delivery === 'follow_up') {
    return { ...base, sourceKind: 'task_mailbox', taskId: value.taskId, attempt: Number(value.attempt), delivery: 'follow_up' }
  }
  return null
}

function parseInstruction(value: unknown): Instruction | null {
  if (!record(value) || !exact(value, ['id', 'sourceKind', 'sourceId', 'sourceSessionId', 'sourceText', 'text', 'enabled', 'version', 'createdAt', 'updatedAt'])
    || !id(value.id) || (value.sourceKind !== 'agent_input' && value.sourceKind !== 'task_mailbox') || !id(value.sourceId) || !id(value.sourceSessionId)
    || (value.sourceText !== null && !text(value.sourceText, MAX_SOURCE_TEXT)) || !instructionText(value.text) || typeof value.enabled !== 'boolean'
    || !iso(value.version) || !iso(value.createdAt) || !iso(value.updatedAt)) return null
  return { id: value.id, sourceKind: value.sourceKind, sourceId: value.sourceId, sourceSessionId: value.sourceSessionId,
    sourceText: value.sourceText, text: value.text, enabled: value.enabled, version: value.version,
    createdAt: value.createdAt, updatedAt: value.updatedAt }
}

export function parseSessionObjectivePlanningInstructions(value: unknown, selectedSessionId?: string): Snapshot | null {
  if (!record(value) || !exact(value, ['sources', 'instructions']) || !Array.isArray(value.sources) || !Array.isArray(value.instructions)
    || value.sources.length > MAX_SOURCES || value.instructions.length > MAX_INSTRUCTIONS) return null
  const sources = value.sources.map(parseSource), instructions = value.instructions.map(parseInstruction)
  if (sources.some(item => item === null) || instructions.some(item => item === null)) return null
  const parsedSources = sources as Source[], parsedInstructions = instructions as Instruction[]
  if (new Set(parsedSources.map(sourceKey)).size !== parsedSources.length
    || new Set(parsedInstructions.map(item => item.id)).size !== parsedInstructions.length
    || new Set(parsedInstructions.map(sourceKey)).size !== parsedInstructions.length) return null
  if (selectedSessionId && parsedInstructions.some(instruction => {
    if (instruction.sourceSessionId !== selectedSessionId) return false
    const source = parsedSources.find(item => sourceKey(item) === sourceKey(instruction))
    return source !== undefined && source.text !== instruction.sourceText
  })) return null
  return { sources: parsedSources, instructions: parsedInstructions }
}

export function createSessionObjectivePlanningInstructionsFence() {
  let generation = 0, selectedSessionId: string | null = null
  return {
    begin(sessionId: string): number { selectedSessionId = sessionId; return ++generation },
    isCurrent(ticket: number, sessionId: string): boolean { return ticket === generation && selectedSessionId === sessionId },
    current(sessionId: string): number | null { return selectedSessionId === sessionId ? generation : null },
    cancel(ticket?: number) { if (ticket === undefined || ticket === generation) { generation += 1; selectedSessionId = null } },
  }
}

async function readSnapshot(sessionId: string): Promise<Snapshot> {
  const response = await fetch(endpoint(sessionId), { cache: 'no-store' })
  const parsed = parseSessionObjectivePlanningInstructions(await response.json().catch(() => null), sessionId)
  if (response.status !== 200 || !parsed) throw new Error('invalid planning instruction read')
  return parsed
}

function feedbackText(lang: Lang, feedback: Feedback | null): string {
  return feedback ? message(lang, feedback) : ''
}

export function SessionObjectivePlanningInstructions({ sessionId }: { sessionId: string | null }) {
  const { lang } = useI18n()
  const fence = useMemo(() => createSessionObjectivePlanningInstructionsFence(), [])
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [snapshotSessionId, setSnapshotSessionId] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>('loading')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [sourceSelector, setSourceSelector] = useState('')
  const [draft, setDraft] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [editConfirmed, setEditConfirmed] = useState(false)
  const [revokeId, setRevokeId] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0), [expanded, setExpanded] = useState(false)
  const pendingSave = useRef<{ sourceKind: Source['sourceKind']; sourceId: string; text: string; requestId: string } | null>(null)

  useEffect(() => {
    if (!sessionId || !expanded) { fence.cancel(); setSnapshot(null); setSnapshotSessionId(sessionId); setPhase('loading'); if (!sessionId) setFeedback(null); return }
    const ticket = fence.begin(sessionId)
    setSnapshot(null); setSnapshotSessionId(sessionId); setPhase('loading'); setFeedback(null); setSourceSelector(''); setDraft(''); setConfirmed(false)
    setEditingId(null); setEditText(''); setEditConfirmed(false); setRevokeId(null); setBusy(false); pendingSave.current = null
    void readSnapshot(sessionId).then(value => {
      if (!fence.isCurrent(ticket, sessionId)) return
      setSnapshot(value); setSnapshotSessionId(sessionId); setPhase('ready')
    }).catch(() => {
      if (!fence.isCurrent(ticket, sessionId)) return
      setSnapshotSessionId(sessionId); setPhase('unavailable'); setFeedback('loadInstructionsFailed')
    })
    return () => fence.cancel(ticket)
  }, [sessionId, attempt, expanded, fence])

  async function refresh(ticket: number, currentSession: string): Promise<Snapshot | null> {
    const value = await readSnapshot(currentSession).catch(() => null)
    if (fence.isCurrent(ticket, currentSession)) {
      if (value) { setSnapshot(value); setSnapshotSessionId(currentSession); setPhase('ready') }
      else { setSnapshot(null); setSnapshotSessionId(currentSession); setPhase('unavailable'); setFeedback('instructionUncertain') }
    }
    return value
  }

  async function mutate(method: 'POST' | 'PATCH' | 'DELETE', body: Record<string, string>, expected: (value: Snapshot) => boolean, success: Feedback): Promise<boolean> {
    if (!sessionId || phase !== 'ready' || busy) return false
    const ticket = fence.current(sessionId)
    if (ticket === null) return false
    setBusy(true); setFeedback(null)
    let response: Response | null = null, errorCode = ''
    try {
      response = await fetch(endpoint(sessionId), { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const payload: unknown = await response.json().catch(() => null)
      if (record(payload) && typeof payload.error === 'string') errorCode = payload.error
    } catch { /* Read back below; never replay a possibly committed mutation. */ }
    if (!fence.isCurrent(ticket, sessionId)) return false
    const current = await refresh(ticket, sessionId)
    if (!fence.isCurrent(ticket, sessionId)) return false
    const confirmedState = current !== null && expected(current)
    if (confirmedState) setFeedback(success)
    else if (errorCode === 'planning_instruction_source_invalid') { pendingSave.current = null; setSourceSelector(''); setDraft(''); setConfirmed(false); setFeedback('sourceUnavailable') }
    else if (errorCode === 'planning_instruction_capacity_exceeded') setFeedback('instructionCapacityExceeded')
    else if (errorCode === 'planning_instruction_source_conflict' || errorCode === 'planning_instruction_stale' || response?.status === 409 || response?.status === 404) {
      pendingSave.current = null; setEditingId(null); setEditText(''); setEditConfirmed(false); setRevokeId(null); setFeedback('instructionConflict')
    }
    else if (!response || !current) setFeedback('instructionUncertain')
    else if (!response.ok) setFeedback('saveInstructionFailed')
    else setFeedback('instructionConflict')
    setBusy(false)
    return confirmedState
  }

  if (!sessionId) return null
  const copy = (key: PersonaObjectivePlanningInstructionMessageKey) => message(lang, key)
  const currentSnapshot = snapshotSessionId === sessionId ? snapshot : null
  const visiblePhase = snapshotSessionId === sessionId ? phase : 'loading'
  const visibleFeedback = snapshotSessionId === sessionId ? feedback : null
  const feedbackRole = visibleFeedback === 'instructionSaved' || visibleFeedback === 'instructionUpdated' || visibleFeedback === 'instructionRevoked' ? 'status' : 'alert'
  const ready = visiblePhase === 'ready' && currentSnapshot !== null && !busy
  const usedSources = new Set((currentSnapshot?.instructions ?? []).filter(item => item.enabled).map(sourceKey))
  const selectedSource = currentSnapshot?.sources.find(source => sourceKey(source) === sourceSelector) ?? null

  async function saveNew() {
    const finalText = draft.trim()
    if (!selectedSource || !confirmed || !finalText || finalText.length > MAX_INSTRUCTION_BYTES
      || new TextEncoder().encode(finalText).length > MAX_INSTRUCTION_BYTES || usedSources.has(sourceKey(selectedSource))) return
    const { sourceKind, sourceId } = selectedSource
    if (!pendingSave.current || pendingSave.current.sourceKind !== sourceKind || pendingSave.current.sourceId !== sourceId || pendingSave.current.text !== finalText) {
      pendingSave.current = { sourceKind, sourceId, text: finalText, requestId: crypto.randomUUID() }
    }
    const requestId = pendingSave.current.requestId
    const saved = await mutate('POST', { sourceKind, sourceId, text: finalText, requestId }, value => value.instructions.some(item => item.sourceKind === sourceKind && item.sourceId === sourceId && item.text === finalText && item.enabled), 'instructionSaved')
    if (saved) { pendingSave.current = null; setSourceSelector(''); setDraft(''); setConfirmed(false) }
  }

  async function saveEdit(instruction: Instruction) {
    if (!editConfirmed || !editText.trim()) return
    const text = editText.trim(), expectedVersion = instruction.version
    if (text.length > MAX_INSTRUCTION_BYTES || new TextEncoder().encode(text).length > MAX_INSTRUCTION_BYTES) return
    const saved = await mutate('PATCH', { instructionId: instruction.id, expectedVersion, text }, value => value.instructions.some(item => item.id === instruction.id && item.text === text && item.enabled), 'instructionUpdated')
    if (saved) { setEditingId(null); setEditText(''); setEditConfirmed(false) }
  }

  async function revoke(instruction: Instruction) {
    const saved = await mutate('DELETE', { instructionId: instruction.id, expectedVersion: instruction.version }, value => value.instructions.some(item => item.id === instruction.id && !item.enabled), 'instructionRevoked')
    if (saved) setRevokeId(null)
  }

  return <section aria-label={copy('instructionTitle')} style={sectionStyle} data-session-objective-planning-instructions="true">
    <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary style={summaryStyle}>{copy('instructionTitle')}</summary>
      <p>{copy('instructionDisclosure')}</p>
      {visiblePhase === 'loading' && <p role="status">{copy('loadingInstructions')}</p>}
      {visiblePhase === 'unavailable' && <p role="alert">{copy('loadInstructionsFailed')}</p>}
      {visiblePhase !== 'loading' && <button type="button" disabled={busy} onClick={() => setAttempt(value => value + 1)}>{copy('refresh')}</button>}
      {currentSnapshot && <>
        {currentSnapshot.sources.length === 0 && <p>{copy('noSources')}</p>}
        {currentSnapshot.sources.length > 0 && <div style={cardStyle}>
          <label>{copy('sourceChoice')}<select value={sourceSelector} disabled={!ready} onChange={event => {
            const source = currentSnapshot.sources.find(item => sourceKey(item) === event.target.value) ?? null
            setSourceSelector(source ? sourceKey(source) : ''); setDraft(source?.text ?? ''); setConfirmed(false); pendingSave.current = null
          }} style={fieldStyle}>
            <option value="">—</option>{currentSnapshot.sources.map(source => { const key = sourceKey(source); return <option key={key} value={key} disabled={usedSources.has(key)}>
              {source.sourceKind === 'task_mailbox' ? `${copy('sourceMailbox')} · ${source.taskId} · ${copy('sourceAttempt')} ${source.attempt}` : copy(source.delivery === 'steer' ? 'sourceSteer' : 'sourceFollowUp')} · {new Date(source.createdAt).toLocaleString(lang)}{usedSources.has(key) ? ` · ${copy('sourceAlreadySaved')}` : ''}
            </option>})}
          </select></label>
          {selectedSource && <>
            <label>{copy('sourceMessage')}<div style={sourceStyle}>{selectedSource.text}</div></label>
            <label>{copy('instructionText')}<textarea value={draft} disabled={!ready} onChange={event => { setDraft(event.target.value); setConfirmed(false); pendingSave.current = null }} rows={4} maxLength={MAX_INSTRUCTION_BYTES} style={fieldStyle} /></label>
            <label style={checkStyle}><input type="checkbox" checked={confirmed} disabled={!ready} onChange={event => setConfirmed(event.target.checked)} />{copy('saveConfirmation')}</label>
            <button type="button" disabled={!ready || usedSources.has(sourceKey(selectedSource)) || !confirmed || !draft.trim() || draft.trim().length > MAX_INSTRUCTION_BYTES || new TextEncoder().encode(draft.trim()).length > MAX_INSTRUCTION_BYTES} onClick={() => { void saveNew() }}>{copy('confirmSave')}</button>
          </>}
        </div>}
        <h4>{copy('savedText')}</h4>
        {currentSnapshot.instructions.length === 0 ? <p>{copy('noInstructions')}</p> : currentSnapshot.instructions.map(instruction => <article key={instruction.id} style={cardStyle}>
          <div><strong>{copy('savedFrom')}{instruction.sourceKind === 'task_mailbox' ? ` · ${copy('sourceMailbox')}` : ''}{instruction.sourceSessionId === sessionId ? '' : ` · ${copy('sourceOtherSession')}`}:</strong><div style={sourceStyle}>{instruction.sourceText ?? copy('sourceUnavailableText')}</div></div>
          <div style={{ marginTop: 6 }}><strong>{copy('savedText')}:</strong>{editingId === instruction.id
            ? <textarea aria-label={copy('instructionText')} value={editText} disabled={!ready} onChange={event => { setEditText(event.target.value); setEditConfirmed(false) }} rows={3} maxLength={MAX_INSTRUCTION_BYTES} style={fieldStyle} />
            : <div style={sourceStyle}>{instruction.text}</div>}</div>
          {!instruction.enabled ? <p role="status">{copy('instructionInactive')}</p> : editingId === instruction.id ? <>
            <label style={checkStyle}><input type="checkbox" checked={editConfirmed} disabled={!ready} onChange={event => setEditConfirmed(event.target.checked)} />{copy('saveConfirmation')}</label>
            <button type="button" disabled={!ready || !editConfirmed || !editText.trim() || editText.trim().length > MAX_INSTRUCTION_BYTES || new TextEncoder().encode(editText.trim()).length > MAX_INSTRUCTION_BYTES} onClick={() => { void saveEdit(instruction) }}>{copy('update')}</button>
            <button type="button" disabled={busy} onClick={() => { setEditingId(null); setEditConfirmed(false) }}>{copy('cancel')}</button>
          </> : revokeId === instruction.id ? <>
            <p>{copy('confirmRevoke')}</p><button type="button" disabled={!ready} onClick={() => { void revoke(instruction) }}>{copy('revoke')}</button>
            <button type="button" disabled={busy} onClick={() => setRevokeId(null)}>{copy('cancel')}</button>
          </> : <>
            <button type="button" disabled={!ready} onClick={() => { setEditingId(instruction.id); setEditText(instruction.text); setEditConfirmed(false); setRevokeId(null) }}>{copy('edit')}</button>
            <button type="button" disabled={!ready} onClick={() => setRevokeId(instruction.id)}>{copy('revoke')}</button>
          </>}
        </article>)}
      </>}
      {visibleFeedback && <p role={feedbackRole} aria-live="polite">{feedbackText(lang, visibleFeedback)}</p>}
    </details>
  </section>
}

const sectionStyle: React.CSSProperties = { margin: '8px 10px', padding: 8, border: '1px solid var(--border)', borderRadius: 8, color: 'var(--text)', fontSize: 11 }, summaryStyle: React.CSSProperties = { cursor: 'pointer', fontWeight: 700 }, cardStyle: React.CSSProperties = { display: 'grid', gap: 7, margin: '8px 0', padding: 8, border: '1px solid var(--border)', borderRadius: 7 }
const fieldStyle: React.CSSProperties = { display: 'block', boxSizing: 'border-box', width: '100%', marginTop: 4, padding: 6, border: '1px solid var(--border)', borderRadius: 5, background: 'var(--bg)', color: 'var(--text)', font: 'inherit' }, sourceStyle: React.CSSProperties = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 140, overflowY: 'auto', marginTop: 4, padding: 6, background: 'var(--bg)', borderRadius: 5 }
const checkStyle: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 5 }

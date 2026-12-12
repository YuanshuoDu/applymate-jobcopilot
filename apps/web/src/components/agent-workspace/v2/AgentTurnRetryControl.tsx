'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'

import { useI18n } from '@/lib/i18n'

import { hasUnknownProviderResult, type SupervisorTurnSummary } from './task-tree-projection'

const RETRYABLE_STATUSES = new Set(['failed', 'interrupted', 'cancelled'])
// AppShell resolves the Settings destination on document navigation.
const AI_MODELS_SETTINGS_HREF = '/?page=settings&tab=apiKeys'
const MODEL_SETTINGS_RECOVERY_COPY = {
  en: {
    settings_changed: "The Agent’s model settings changed.",
    settings_unconfirmed: "The Agent couldn’t confirm its model settings.",
    settingsLink: 'Review Agent automation in AI Models',
    retry: 'Start a new attempt',
    previousWork: 'A new attempt may repeat earlier work.',
    unknownResult: 'The model may have run, but its result and usage are unknown. Starting a new attempt may repeat earlier work.',
  },
  zh: {
    settings_changed: 'Agent 的模型设置已更改。',
    settings_unconfirmed: 'Agent 未能确认模型设置。',
    settingsLink: '在 AI Models 中查看 Agent automation 设置',
    retry: '开始新尝试',
    previousWork: '新尝试可能重新执行此前的工作。',
    unknownResult: '模型可能已经运行，但结果和用量未知。开始新尝试可能会重复此前的工作。',
  },
}

export interface AgentTurnRetryControlProps {
  readonly sessionId: string
  readonly turn: SupervisorTurnSummary | null
  readonly onAccepted: () => void
}
export interface AgentTurnRetryRequest {
  readonly sessionId: string
  readonly turnId: string
  readonly expectedRevision: number
  readonly clientMessageId: string
}
export interface AgentTurnRetryResult {
  readonly inputId: string
  readonly turnId: string
  readonly disposition: 'started' | 'duplicate'
  readonly sequence: string
}
export type AgentTurnRetryConflictFeedback = 'target_changed' | 'active_conflict'
export type AgentTurnRetryFeedback = 'accepted' | 'failed' | AgentTurnRetryConflictFeedback
type AgentTurnRetryConflictCode = 'retry_target_changed' | 'retry_active_conflict'
type AgentTurnRetryOutcome = { readonly kind: 'accepted' } | { readonly kind: 'rejected'; readonly error: unknown }

let clientMessageSequence = 0

/** Generates a fresh id even when browser crypto is unavailable in tests. */
export function createAgentTurnRetryMessageId(): string {
  clientMessageSequence += 1
  const randomId = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `agent-turn-retry-${randomId}-${clientMessageSequence}`
}

export function isRetryableRootTurn(turn: SupervisorTurnSummary | null): boolean {
  return Boolean(turn && RETRYABLE_STATUSES.has(turn.status))
}

/** Prevents a late response from changing a later turn/session selection. */
export function isCurrentAgentTurnRetryRequest(
  currentEpoch: number,
  requestEpoch: number,
  currentSelectionKey: string,
  requestSelectionKey: string,
): boolean {
  return currentEpoch === requestEpoch && currentSelectionKey === requestSelectionKey
}

/** Keeps feedback visible when only the selected Turn's durable revision changes. */
export function agentTurnRetryFeedbackSelectionKey(sessionId: string, turn: SupervisorTurnSummary | null): string {
  return JSON.stringify([sessionId, turn?.id ?? null, turn?.status ?? null])
}

export async function postAgentTurnRetry(
  request: AgentTurnRetryRequest,
  fetcher: typeof fetch = fetch,
): Promise<AgentTurnRetryResult> {
  const response = await fetcher(
    `/api/agent/sessions/${encodeURIComponent(request.sessionId)}/turns/${encodeURIComponent(request.turnId)}/retry`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': request.clientMessageId,
      },
      body: JSON.stringify({ clientMessageId: request.clientMessageId, expectedRevision: request.expectedRevision }),
    },
  )
  const body = await response.json().catch(() => null) as unknown
  if (!response.ok) {
    const code = response.status === 409 ? parseRetryConflictCode(body) : undefined
    throw new AgentTurnRetryRequestError(response.status, code)
  }
  return parseAgentTurnRetryResult(body)
}

/** Applies only current, closed outcomes; conflict refreshes never retry the command. */
export function settleAgentTurnRetryOutcome(
  outcome: AgentTurnRetryOutcome,
  isCurrent: () => boolean,
  refresh: () => void,
): AgentTurnRetryFeedback | null {
  if (!isCurrent()) return null
  const feedback = outcome.kind === 'accepted' ? 'accepted' : retryConflictFeedback(outcome.error)
  if (feedback !== 'failed') refresh()
  return feedback
}

export function agentTurnRetryConflictText(feedback: AgentTurnRetryConflictFeedback, lang: string): string {
  if (feedback === 'target_changed') {
    return lang === 'zh'
      ? '重试请求被接受前，任务已发生变化。正在刷新当前任务列表。'
      : 'This task changed before the retry was accepted. Refreshing the current task list.'
  }
  return lang === 'zh'
    ? '已有另一个任务正在运行。正在刷新当前任务列表。'
    : 'Another task is already running. Refreshing the current task list.'
}

export function AgentTurnRetryControl({ sessionId, turn, onAccepted }: AgentTurnRetryControlProps) {
  const { lang, t } = useI18n()
  const [pending, setPending] = useState(false)
  const [feedback, setFeedback] = useState<AgentTurnRetryFeedback | null>(null)
  const selectionKey = turn ? `${sessionId}:${turn.id}:${turn.revision}:${turn.status}` : `${sessionId}:none`
  const feedbackSelectionKey = agentTurnRetryFeedbackSelectionKey(sessionId, turn)
  const requestEpochRef = useRef(0)
  const previousSelectionKeyRef = useRef(selectionKey)

  // Advance during render so a response cannot win the gap before the effect
  // for a new session or selected Turn runs, including a same-session reselect.
  if (previousSelectionKeyRef.current !== selectionKey) {
    previousSelectionKeyRef.current = selectionKey
    requestEpochRef.current += 1
  }

  useEffect(() => {
    setPending(false)
  }, [selectionKey])
  useEffect(() => {
    setFeedback(null)
  }, [feedbackSelectionKey])

  const handleRetry = useCallback(() => {
    if (pending || !turn) return
    const requestEpoch = requestEpochRef.current
    const requestSelectionKey = selectionKey
    const clientMessageId = createAgentTurnRetryMessageId()
    setPending(true)
    setFeedback(null)
    const isCurrent = () => isCurrentAgentTurnRetryRequest(requestEpochRef.current, requestEpoch, selectionKey, requestSelectionKey)
    const settle = (outcome: AgentTurnRetryOutcome) => {
      const next = settleAgentTurnRetryOutcome(outcome, isCurrent, onAccepted)
      if (next !== null) setFeedback(next)
    }
    void postAgentTurnRetry({
      sessionId,
      turnId: turn.id,
      expectedRevision: turn.revision,
      clientMessageId,
    }).then(() => {
      settle({ kind: 'accepted' })
    }, (error: unknown) => {
      settle({ kind: 'rejected', error })
    }).finally(() => {
      if (isCurrent()) setPending(false)
    })
  }, [onAccepted, pending, selectionKey, sessionId, turn])

  if (!isRetryableRootTurn(turn)) return null
  const reason = turn?.status === 'failed' && turn.sessionId === sessionId ? turn.modelSettingsRecovery : undefined
  const copy = MODEL_SETTINGS_RECOVERY_COPY[lang === 'zh' ? 'zh' : 'en']
  const settingsHint = reason === 'settings_changed' || reason === 'settings_unconfirmed' ? copy[reason] : null
  const retryLabel = settingsHint ? copy.retry : t('agent.retry')
  const unknownResult = hasUnknownProviderResult(turn, sessionId)

  return (
    <section aria-label={retryLabel} data-agent-turn-retry="true" style={panelStyle}>
      {unknownResult && <div style={hintStyle}>{copy.unknownResult}</div>}
      {settingsHint && <div style={hintStyle}>
        <div>{settingsHint} <a href={AI_MODELS_SETTINGS_HREF} className="underline">{copy.settingsLink}</a></div>
        <div>{copy.previousWork}</div>
      </div>}
      <button
        type="button"
        onClick={handleRetry}
        disabled={pending}
        aria-label={retryLabel}
        style={{ ...buttonStyle, opacity: pending ? 0.68 : 1 }}
      >
        {pending ? t('agent.retrying') : retryLabel}
      </button>
      {(feedback === 'target_changed' || feedback === 'active_conflict') && <p
        role="status" aria-live="polite" data-agent-turn-retry-status={feedback} style={hintStyle}
      >{agentTurnRetryConflictText(feedback, lang)}</p>}
      {feedback === 'accepted' && <p role="status" aria-live="polite" data-agent-turn-retry-status="accepted" style={hintStyle}>{t('agent.retryAccepted')}</p>}
      {feedback === 'failed' && <p role="alert" data-agent-turn-retry-error="true" style={errorStyle}>{t('agent.retryFailed')}</p>}
    </section>
  )
}

class AgentTurnRetryRequestError extends Error {
  readonly status: number
  readonly code: AgentTurnRetryConflictCode | undefined

  constructor(status: number, code?: AgentTurnRetryConflictCode) {
    super(`Agent turn retry request failed with status ${status}`)
    this.name = 'AgentTurnRetryRequestError'
    this.status = status
    this.code = code
  }
}

function retryConflictFeedback(error: unknown): AgentTurnRetryFeedback {
  if (!(error instanceof AgentTurnRetryRequestError) || error.status !== 409) return 'failed'
  if (error.code === 'retry_target_changed') return 'target_changed'
  if (error.code === 'retry_active_conflict') return 'active_conflict'
  return 'failed'
}

function parseRetryConflictCode(value: unknown): AgentTurnRetryConflictCode | undefined {
  const error = objectRecord(value)?.error
  const code = objectRecord(error)?.code
  return code === 'retry_target_changed' || code === 'retry_active_conflict' ? code : undefined
}

function parseAgentTurnRetryResult(value: unknown): AgentTurnRetryResult {
  const row = objectRecord(value)
  if (!row) throw new Error('Agent turn retry returned an invalid response')
  if (typeof row.inputId !== 'string' || typeof row.turnId !== 'string' || typeof row.sequence !== 'string') throw new Error('Agent turn retry returned an invalid response')
  if (row.disposition !== 'started' && row.disposition !== 'duplicate') throw new Error('Agent turn retry returned an invalid disposition')
  return { inputId: row.inputId, turnId: row.turnId, disposition: row.disposition, sequence: row.sequence }
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

const panelStyle: React.CSSProperties = { display: 'grid', gap: 6, paddingTop: 8 }
const buttonStyle: React.CSSProperties = { width: '100%', border: '1px solid var(--border)', borderRadius: 7, padding: '7px 10px', color: 'var(--text)', background: 'var(--bg-secondary)', cursor: 'pointer', font: 'inherit', fontSize: 11, fontWeight: 600 }
const hintStyle: React.CSSProperties = { margin: 0, color: 'var(--text-muted)', fontSize: 10, lineHeight: 1.4 }
const errorStyle: React.CSSProperties = { ...hintStyle, color: 'var(--c-danger)' }

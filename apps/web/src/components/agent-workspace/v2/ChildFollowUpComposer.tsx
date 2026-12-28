'use client'

import React, { useEffect, useRef, useState } from 'react'

import { useI18n } from '@/lib/i18n'

import { sendChildTaskFollowUp, type ChildFollowUpSendResult } from './child-follow-up-request-client'
import { childFollowUpRequestRegistry, type ChildFollowUpRequestScope } from './child-follow-up-request-registry'

type FollowUpTarget = Omit<ChildFollowUpRequestScope, 'sessionId'>
type NoticeReason = 'different_pending' | 'unavailable' | 'malformed'
type Feedback = 'conflict' | 'uncertain_tab' | 'uncertain_memory' | 'in_flight' | 'secure_id' | 'scope_changed'
interface AcceptedReceipt {
  readonly scope: ChildFollowUpRequestScope
  readonly clientMessageId: string
  readonly committed: boolean
  readonly pendingCleared: boolean | null
  readonly persistence: 'tab' | 'memory'
}

export function ChildFollowUpComposer({ sessionId, target, onConflict }: {
  readonly sessionId: string
  readonly target: FollowUpTarget | null
  readonly onConflict: () => void | Promise<void>
}) {
  const { lang } = useI18n()
  const copy = localizedComposerCopy(lang === 'zh')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<NoticeReason | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [feedbackAttempt, setFeedbackAttempt] = useState<number | null>(null)
  const [acceptedReceipt, setAcceptedReceipt] = useState<AcceptedReceipt | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const currentTarget = target ? { ...target, sessionId } : null
  const currentTargetRef = useRef(currentTarget)
  currentTargetRef.current = currentTarget
  const locked = feedback === 'conflict' && feedbackAttempt === target?.attemptCount

  useEffect(() => {
    if (!acceptedReceipt || acceptedReceipt.committed || !sameScope(currentTargetRef.current, acceptedReceipt.scope)) return
    const confirmation = childFollowUpRequestRegistry.confirm(acceptedReceipt.scope, acceptedReceipt.clientMessageId, true)
    setAcceptedReceipt(current => current?.clientMessageId === acceptedReceipt.clientMessageId
      ? { ...current, committed: true, pendingCleared: confirmation.pendingCleared, persistence: confirmation.persistence } : current)
  }, [acceptedReceipt, target?.attemptCount, target?.taskId, target?.turnId])

  useEffect(() => () => abortRef.current?.abort(), [])

  const send = async (sendAsNew: boolean) => {
    if (!currentTarget || locked || busy || !text.trim()) return
    const scope = currentTarget
    const message = text.trim()
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setFeedback(null)
    setFeedbackAttempt(scope.attemptCount)
    try {
      const result = await sendChildTaskFollowUp({
        scope, text: message, sendAsNew, refreshTasks: onConflict,
        stillCurrent: () => sameScope(currentTargetRef.current, scope),
        signal: controller.signal,
      })
      handleResult(result, scope)
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      setBusy(false)
    }
  }
  const submit = (event: React.FormEvent<HTMLFormElement>) => { event.preventDefault(); void send(false) }

  return <>
    <form onSubmit={submit} style={{ display: 'grid', gap: 6 }}>
      <label>{copy.label}<textarea aria-label={copy.label} placeholder={copy.placeholder} maxLength={20_000} value={text}
        onChange={event => { setText(event.target.value); setNotice(null); setFeedback(null); setAcceptedReceipt(null) }} disabled={!target || locked || busy} /></label>
      <button type="submit" disabled={!target || locked || busy || !text.trim()}>{busy ? copy.sending : copy.send}</button>
      {busy && <button type="button" onClick={() => abortRef.current?.abort()}>{copy.stopWaiting}</button>}
      {notice && <button type="button" disabled={!target || locked || busy || !text.trim()} onClick={() => void send(true)}>{copy.sendAsNew}</button>}
    </form>
    <p role="note">{copy.retryScope}</p>
    {notice && <p role="alert">{copy.notice[notice]}</p>}
    {acceptedReceipt && acceptedFollowUpReceiptMatches(acceptedReceipt.scope, currentTarget) && <p role={acceptedReceipt.pendingCleared === false ? 'alert' : 'status'}>
      {acceptedReceipt.pendingCleared === false ? copy.acceptedKeyRetained : acceptedReceipt.persistence === 'memory'
        ? copy.acceptedMemoryOnly : copy.accepted(acceptedReceipt.scope.attemptCount)}
    </p>}
    {feedback === 'conflict' && <p role="status">{locked ? copy.conflictLocked : target ? copy.refreshed(target.attemptCount) : copy.noLongerEligible}</p>}
    {feedback === 'uncertain_tab' && feedbackAttempt === target?.attemptCount && <p role="alert">{copy.uncertainTab}</p>}
    {feedback === 'uncertain_memory' && feedbackAttempt === target?.attemptCount && <p role="alert">{copy.uncertainMemory}</p>}
    {feedback === 'in_flight' && <p role="status">{copy.inFlight}</p>}
    {feedback === 'secure_id' && <p role="alert">{copy.secureId}</p>}
    {feedback === 'scope_changed' && <p role="status">{copy.scopeChanged}</p>}
  </>

  function handleResult(result: ChildFollowUpSendResult, scope: ChildFollowUpRequestScope): void {
    if (result.kind === 'confirm_new') { setNotice(result.reason); return }
    if (result.kind === 'blocked') {
      if (result.reason === 'in_flight') setFeedback('in_flight')
      else if (result.reason === 'secure_id_unavailable') setFeedback('secure_id')
      else if (result.reason === 'scope_changed') setFeedback('scope_changed')
      return
    }
    setNotice(null)
    if (result.kind === 'accepted') {
      setAcceptedReceipt({ scope, clientMessageId: result.clientMessageId, committed: false,
        pendingCleared: null, persistence: result.persistence })
      setText('')
      return
    }
    if (result.kind === 'conflict') { setFeedback('conflict'); return }
    if (result.kind === 'uncertain') { setFeedback(result.persistence === 'tab' ? 'uncertain_tab' : 'uncertain_memory'); return }
  }
}

function sameScope(left: ChildFollowUpRequestScope | null, right: ChildFollowUpRequestScope): boolean {
  return Boolean(left && left.sessionId === right.sessionId && left.turnId === right.turnId && left.taskId === right.taskId
    && left.attemptCount === right.attemptCount)
}

export function acceptedFollowUpReceiptMatches(receiptScope: ChildFollowUpRequestScope, currentScope: ChildFollowUpRequestScope | null): boolean {
  return sameScope(currentScope, receiptScope)
}

function localizedComposerCopy(chinese: boolean) {
  return chinese ? {
    label: '跟进消息', placeholder: '向当前显示的尝试发送跟进消息', sending: '正在发送…', send: '发送跟进消息', stopWaiting: '停止等待', sendAsNew: '作为新消息发送（可能重复）',
    retryScope: '重试键只保存在当前标签页的会话存储中，可在该标签页刷新后恢复。它不覆盖其他标签页或已关闭的标签页。存储不可用或标签页关闭后，请先检查跟进记录。',
    notice: {
      different_pending: '此尝试的另一条跟进消息可能已送达工作线程。输入完全相同的文本会复用原请求键。只有接受可能重复时才选择“作为新消息发送”。',
      unavailable: '无法读取或保存重试键。发送前请检查工作线程记录。“作为新消息发送”可能造成重复。',
      malformed: '保存的重试信息无法读取。请检查工作线程记录。“作为新消息发送”可能造成重复。',
    },
    accepted: (count: number) => `已接受发送给第 ${count} 次尝试的跟进消息。`,
    acceptedMemoryOnly: '消息已接受，但重试键只保存在当前页面内存中。刷新或关闭标签页后，请先检查跟进记录再发送相同文本。',
    acceptedKeyRetained: '消息已接受，但无法清除已保存的重试键。此标签页内用相同文本重试仍会复用该键。刷新后，请先检查跟进记录再发送相同文本。',
    conflictLocked: '此尝试已被拒绝，无法继续发送跟进消息。', refreshed: (count: number) => `任务已刷新。当前尝试为 ${count}。`,
    noLongerEligible: '任务已刷新。此工作线程已不符合发送条件。',
    uncertainTab: '无法确认消息是否已送达。可在此标签页内用相同文本重试。关闭标签页或存储不可用后，请先检查跟进记录。',
    uncertainMemory: '无法确认消息是否已送达。相同请求键只在此页面保持打开期间可重试。刷新或关闭标签页后，请先检查跟进记录。',
    inFlight: '此工作线程尝试已有请求正在处理。等待它完成后再发送新消息。',
    secureId: '无法生成安全请求 ID，消息未发送。', scopeChanged: '发送前工作线程尝试已变化。请刷新并确认当前目标。',
  } : {
    label: 'Follow-up message', placeholder: 'Send a follow-up to the displayed attempt', sending: 'Sending…', send: 'Send follow-up', stopWaiting: 'Stop waiting', sendAsNew: 'Send as new (may duplicate)',
    retryScope: 'Retry keys are kept in this tab’s session storage and can survive a reload in this same tab. They do not cover other tabs or a closed tab. If storage is unavailable or this tab is closed, check follow-up history before sending.',
    notice: {
      different_pending: 'A different follow-up for this attempt may already have reached the worker. Enter the exact same text to reuse its request key. Choose Send as new only if you accept a possible duplicate.',
      unavailable: 'The retry key could not be read or saved. Check worker history before sending. Send as new may duplicate.',
      malformed: 'Saved retry metadata cannot be read. Check worker history before sending. Send as new may duplicate.',
    },
    accepted: (count: number) => `Follow-up accepted for attempt ${count}.`,
    acceptedMemoryOnly: 'The follow-up was accepted, but its retry key is only in this page’s memory. After reload or closing the tab, check follow-up history before sending the same text.',
    acceptedKeyRetained: 'The follow-up was accepted, but this tab could not clear its saved retry key. Retrying the same text in this page still reuses that key. After reload, check follow-up history before sending the same text.',
    conflictLocked: 'This attempt was rejected and is locked for follow-ups.', refreshed: (count: number) => `Task refreshed. Attempt ${count} is current.`,
    noLongerEligible: 'Task refreshed. This worker is no longer eligible.',
    uncertainTab: 'Could not confirm delivery. You can retry the exact same text within this tab. If the tab is closed or storage is unavailable, check follow-up history first.',
    uncertainMemory: 'Could not confirm delivery. The same request key can be retried only while this page remains open. After reload or closing the tab, check follow-up history first.',
    inFlight: 'A request for this worker attempt is still in flight. Wait for it to finish before sending as new.',
    secureId: 'A secure request ID could not be created. Nothing was sent.', scopeChanged: 'The worker attempt changed before sending. Refresh and verify the current target.',
  }
}

'use client'

import React from 'react'

import { redactSensitiveText } from '@jobcopilot/shared/agent-redaction'
import { useI18n } from '@/lib/i18n'

import { HarnessTimeline } from './HarnessTimeline'
import { childWorkerFailureText, projectChildWorkerFailure } from './child-worker-failure'
import { ChildFollowUpComposer } from './ChildFollowUpComposer'
import { projectDurableChildFollowUp, type ChildFollowUpProjection } from './timeline-reducer-utils'
import type { SupervisorTaskSummary } from './task-tree-projection'
import type { TimelineItem } from './timeline-reducer'

export interface ChildWorkerTask extends SupervisorTaskSummary {
  readonly attemptCount?: number | null
}
interface FollowUpTarget { readonly taskId: string; readonly turnId: string; readonly attemptCount: number }
export { postChildTaskFollowUp } from './child-follow-up-request-client'
const SAFE_CHILD_TIMELINE_TYPES = new Set(['agent_message', 'user_message', 'tool_call', 'tool_result', 'approval_request', 'question', 'task_graph'])
const SAFE_CHILD_TOOL_NAMES = new Set(['jobs.search', 'jobs.get', 'jobs.discover', 'scout.delegate', 'scout.results', 'agent.wait'])

export function childFollowUpTarget(task: ChildWorkerTask | null, sessionId: string): FollowUpTarget | null {
  if (!task || task.sessionId !== sessionId || !task.rootTaskId || !task.parentTaskId || task.id === task.rootTaskId
    || task.status !== 'running' || !task.turnId || !Number.isSafeInteger(task.attemptCount) || Number(task.attemptCount) < 1) return null
  return { taskId: task.id, turnId: task.turnId, attemptCount: Number(task.attemptCount) }
}
export function taskTimelineItems(items: readonly TimelineItem[], task: ChildWorkerTask | null, sessionId: string): TimelineItem[] {
  if (!task || !sessionId || task.sessionId !== sessionId || !task.id || typeof task.turnId !== 'string' || !task.turnId) return []
  const taskSessionId = task.sessionId
  const taskTurnId = task.turnId
  const taskId = task.id
  const scoped = items.filter(item => item.sessionId === sessionId && item.turnId === taskTurnId
    && item.taskId === taskId && SAFE_CHILD_TIMELINE_TYPES.has(item.type))
  const toolCalls = childToolCallMatches(scoped)
  return scoped.flatMap(item => { const followUp = item.type === 'user_message'
    ? projectDurableChildFollowUp(item, { sessionId: taskSessionId, turnId: taskTurnId, taskId, currentAttemptCount: task.attemptCount }) : null
    return item.type === 'user_message' && !followUp ? [] : [projectChildTimelineItem(item, toolCalls, followUp)] })
}
interface ChildToolCallMatch { readonly toolName: string | null; count: number }
function childToolCallMatches(items: readonly TimelineItem[]): Map<string, ChildToolCallMatch> {
  const matches = new Map<string, ChildToolCallMatch>()
  for (const item of items) {
    if (item.type !== 'tool_call') continue
    const toolCallId = ownString(item.content, 'toolCallId')
    const key = toolCallId ? childToolCallKey(item.stepId, toolCallId) : null
    if (!key) continue
    const previous = matches.get(key)
    if (previous) { previous.count += 1; continue }
    matches.set(key, { toolName: persisted(item.source) ? canonicalToolName(item.content) : null, count: 1 })
  }
  return matches
}
function projectChildTimelineItem(item: TimelineItem, toolCalls: ReadonlyMap<string, ChildToolCallMatch>, followUp: ChildFollowUpProjection | null): TimelineItem {
  const toolCard = item.type === 'tool_call' || item.type === 'tool_result'
  const toolName = toolCard ? safeChildToolName(item, toolCalls) : null
  return {
    schemaVersion: item.schemaVersion, id: item.id, sessionId: item.sessionId, turnId: item.turnId,
    stepId: item.stepId, taskId: item.taskId, type: item.type, status: item.status, phase: item.phase,
    revision: item.revision, content: toolCard ? (toolName ? { toolName } : {}) : followUp ? {
      parts: [{ type: 'text', text: followUp.text }], source: 'user', delivery: 'follow_up', disposition: 'queued_follow_up', targetAttemptCount: followUp.attempt,
    } : { parts: [{ type: 'redacted' }] },
    startedAt: item.startedAt, completedAt: item.completedAt, createdAt: item.createdAt, updatedAt: item.updatedAt,
    source: item.source, sequence: item.sequence,
  }
}
function safeChildToolName(item: TimelineItem, toolCalls: ReadonlyMap<string, ChildToolCallMatch>): string | null {
  if (!persisted(item.source)) return null
  if (item.type === 'tool_call') return canonicalToolName(item.content)
  if (item.type !== 'tool_result') return null
  const toolCallId = ownString(item.content, 'toolCallId')
  const key = toolCallId ? childToolCallKey(item.stepId, toolCallId) : null
  const match = key ? toolCalls.get(key) : undefined
  return match?.count === 1 ? match.toolName : null
}
function canonicalToolName(value: unknown): string | null {
  const content = record(value)
  const name = content && Object.hasOwn(content, 'toolName') ? content.toolName : null
  return typeof name === 'string' && SAFE_CHILD_TOOL_NAMES.has(name) ? name : null
}
function ownString(value: unknown, key: string): string | null {
  const content = record(value)
  const candidate = content && Object.hasOwn(content, key) ? content[key] : null
  return typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 256 ? candidate : null
}
function childToolCallKey(stepId: string | null, toolCallId: string): string | null {
  if (stepId !== null && (typeof stepId !== 'string' || stepId.length === 0)) return null
  return JSON.stringify([stepId, toolCallId])
}
function persisted(source: TimelineItem['source']): boolean { return source === 'durable' || source === 'replay' }
function record(value: unknown): Record<string, unknown> | null { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null }
export function ChildWorkerAttachView({ sessionId, task, items, onClose, onConflict }: {
  readonly sessionId: string; readonly task: ChildWorkerTask; readonly items: readonly TimelineItem[]
  readonly onClose: () => void; readonly onConflict: () => void | Promise<void>
}) {
  const { lang } = useI18n()
  const target = childFollowUpTarget(task, sessionId)
  const taskItems = taskTimelineItems(items, task, sessionId)
  const followUps = taskItems.flatMap(item => {
    const projection = projectDurableChildFollowUp(item, { sessionId: task.sessionId, turnId: task.turnId ?? '', taskId: task.id,
      currentAttemptCount: task.attemptCount })
    return projection ? [{ id: item.id, ...projection }] : []
  })
  const activityItems = taskItems.filter(item => item.type !== 'user_message')
  const copy = localizedCopy(lang === 'zh')
  const createdAt = displayTimestamp(task.createdAt)
  const updatedAt = displayTimestamp(task.updatedAt)
  const hasFailureReason = validDisplayedChild(task, sessionId) && task.status === 'failed'
    && typeof task.failureReason === 'string' && task.failureReason.trim().length > 0
  const failure = hasFailureReason ? projectChildWorkerFailure(task.status, task.failureReason) : undefined
  const failureSummary = failure
    ? childWorkerFailureText(failure, lang)
    : hasFailureReason ? copy.failureUnavailable : null
  return <section aria-label={copy.activity} data-child-worker-attach="true" data-child-worker-task-id={task.id} style={workerViewStyle}>
    <div style={workerHeadingStyle}><strong>{task.role} · {displayAttempt(task.attemptCount, copy)}</strong><button type="button" onClick={onClose}>{copy.close}</button></div>
    <div role="group" aria-label={copy.details} data-worker-details-task-id={task.id} style={workerDetailsStyle}>
      <div style={{ minWidth: 0 }}>
        <div style={detailLabelStyle}>{copy.goal}</div>
        <div data-worker-goal-task-id={task.id} style={goalValueStyle}>{boundedGoal(task.goal) || copy.goalUnavailable}</div>
      </div>
      <dl style={workerDetailsGridStyle}>
        <WorkerDetail label={copy.status} value={displayStatus(task.status, copy)} />
        <WorkerDetail label={copy.result} value={task.hasResult === true ? copy.available : copy.unavailable} />
        <WorkerDetail label={copy.artifact} value={task.artifactRef ? copy.available : copy.unavailable} />
        {createdAt && <WorkerDetail label={copy.created} value={<time dateTime={createdAt.iso}>{createdAt.label}</time>} />}
        {updatedAt && <WorkerDetail label={copy.updated} value={<time dateTime={updatedAt.iso}>{updatedAt.label}</time>} />}
        {hasFailureReason && <WorkerDetail label={copy.failureSummary} value={failureSummary} />}
      </dl>
    </div>
    {followUps.length > 0 && <section aria-label={copy.followUps} data-child-follow-up-history="true" style={{ display: 'grid', gap: 8 }}>
      <strong style={{ color: 'var(--text-muted)', fontSize: 11 }}>{copy.followUps}</strong>
      {followUps.map(followUp => <article key={followUp.id} data-child-follow-up-item={followUp.id} data-child-follow-up-attempt={followUp.attempt} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '9px 11px' }}>
        <strong style={{ fontSize: 11 }}>{copy.followUpAttempt(followUp.attempt, followUp.attempt < Number(task.attemptCount))}</strong><p style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{followUp.text}</p>
      </article>)}
    </section>}
    {activityItems.length ? <HarnessTimeline items={activityItems} /> : taskItems.length === 0 ? <p role="status">{copy.noActivity}</p> : null}
    <ChildFollowUpComposer sessionId={sessionId} target={target} onConflict={onConflict} />
  </section>
}
function localizedCopy(chinese: boolean) {
  return chinese ? {
    activity: '所选工作线程活动', attempt: (count: number) => `尝试 ${count}`, attemptUnavailable: '尝试次数不可用', close: '关闭视图',
    details: '工作线程详情', goal: '目标', goalUnavailable: '目标不可用', status: '状态', result: '结果', artifact: '工件',
    available: '可用', unavailable: '不可用', created: '创建时间', updated: '最近更新', failureSummary: '失败摘要', failureUnavailable: '暂无可显示的失败详情', unknownStatus: '未知',
    queuedStatus: '排队中', runningStatus: '运行中', retryingStatus: '重试中', waitingStatus: '等待中', completedStatus: '已完成', failedStatus: '失败', interruptedStatus: '已中断', skippedStatus: '已跳过',
    followUps: '跟进消息记录', followUpAttempt: (count: number, historical: boolean) => `${historical ? '历史尝试' : '当前尝试'} ${count} 的跟进消息`,
    noActivity: '此工作线程尚无活动记录。',
  } : {
    activity: 'Selected worker activity', attempt: (count: number) => `Attempt ${count}`, attemptUnavailable: 'Attempt unavailable', close: 'Close view',
    details: 'Worker details', goal: 'Goal', goalUnavailable: 'Goal unavailable', status: 'Status', result: 'Result', artifact: 'Artifact',
    available: 'Available', unavailable: 'Unavailable', created: 'Created', updated: 'Updated', failureSummary: 'Failure summary', failureUnavailable: 'Failure details are unavailable', unknownStatus: 'Unknown',
    queuedStatus: 'Queued', runningStatus: 'Running', retryingStatus: 'Retrying', waitingStatus: 'Waiting', completedStatus: 'Completed', failedStatus: 'Failed', interruptedStatus: 'Interrupted', skippedStatus: 'Skipped',
    followUps: 'Follow-up history', followUpAttempt: (count: number, historical: boolean) => `Follow-up for ${historical ? 'past' : 'current'} attempt ${count}`,
    noActivity: 'No activity recorded for this worker yet.',
  }
}
type WorkerCopy = ReturnType<typeof localizedCopy>
function displayAttempt(value: number | null | undefined, copy: WorkerCopy): string {
  return Number.isSafeInteger(value) && Number(value) > 0 ? copy.attempt(Number(value)) : copy.attemptUnavailable
}

function validDisplayedChild(task: ChildWorkerTask, sessionId: string): boolean {
  return Boolean(sessionId && task.sessionId === sessionId && task.id && task.rootTaskId && task.parentTaskId
    && task.id !== task.rootTaskId && task.id !== task.parentTaskId)
}

function boundedGoal(value: string): string {
  const goal = redactSensitiveText(typeof value === 'string' ? value.trim() : '')
  if (goal.length <= 280) return goal
  return `${goal.slice(0, 279).trimEnd()}…`
}

function displayStatus(status: string, copy: WorkerCopy): string {
  const labels: Record<string, string> = {
    queued: copy.queuedStatus, running: copy.runningStatus, in_progress: copy.runningStatus, retrying: copy.retryingStatus,
    waiting: copy.waitingStatus, waiting_for_user: copy.waitingStatus, waiting_for_dependency: copy.waitingStatus,
    waiting_for_approval: copy.waitingStatus, completed: copy.completedStatus, passed: copy.completedStatus,
    failed: copy.failedStatus, error: copy.failedStatus, interrupted: copy.interruptedStatus, cancelled: copy.interruptedStatus,
    skipped: copy.skippedStatus,
  }
  return Object.prototype.hasOwnProperty.call(labels, status) ? labels[status]! : copy.unknownStatus
}

function displayTimestamp(value: string | undefined): { iso: string; label: string } | null {
  if (typeof value !== 'string' || value.length > 64) return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  const iso = date.toISOString()
  return {
    iso,
    label: `${iso.slice(0, 16).replace('T', ' ')} UTC`,
  }
}

function WorkerDetail({ label, value }: { label: string; value: React.ReactNode }) {
  return <div style={{ minWidth: 0 }}><dt style={detailLabelStyle}>{label}</dt><dd style={detailValueStyle}>{value}</dd></div>
}

const workerViewStyle: React.CSSProperties = { display: 'grid', gap: 7, maxHeight: 350, overflowY: 'auto', padding: 8, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg)' }
const workerHeadingStyle: React.CSSProperties = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, fontSize: 12 }
const workerDetailsStyle: React.CSSProperties = { display: 'grid', gap: 8, minWidth: 0, padding: 8, border: '1px solid var(--border)', borderRadius: 7, background: 'var(--bg-secondary)' }
const workerDetailsGridStyle: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(96px, 1fr))', gap: '7px 10px', margin: 0 }
const detailLabelStyle: React.CSSProperties = { color: 'var(--text-muted)', fontSize: 11, fontWeight: 650, marginBottom: 3 }
const detailValueStyle: React.CSSProperties = { color: 'var(--text)', fontSize: 12, margin: 0, overflowWrap: 'anywhere' }
const goalValueStyle: React.CSSProperties = { color: 'var(--text)', fontSize: 12, lineHeight: 1.4, overflowWrap: 'anywhere' }

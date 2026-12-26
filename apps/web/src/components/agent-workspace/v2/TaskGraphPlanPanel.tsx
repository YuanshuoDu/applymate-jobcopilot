'use client'

import React, { useMemo, useRef } from 'react'

import { parseTaskGraphVerificationSummary, type TaskGraphVerificationSummary as TaskGraphVerificationSummaryDto } from '@jobcopilot/agent-protocol'
import { useI18n, type Lang } from '@/lib/i18n'
import { projectTaskGraphReadinessLabels, taskGraphPlanLabel, type TaskGraphPlanLabelKey } from '@/lib/task-graph-plan-labels'
import { parsePlanLedgerWithRepairTargets, projectRepairAttentionSummaries, repairSummaryProvesChecks, type PlanLedgerWithRepairTargetGoals } from '@/lib/task-graph-repair-display'

import { projectCurrentTaskGraph, projectTaskGraphSuccessCriteria, type TaskGraphEvidencePreview, type TaskGraphPlanStatus } from './task-graph-plan'
import { selectedTaskGraphIdentity, type TaskGraphIdentity } from './task-graph-plan-query'
import type { SelectedJobBatchCommandResult } from './selected-job-batch-command'
import { TaskGraphVerificationSummary } from './TaskGraphVerificationSummary'
import { VerifiedShortlistPreparation, type VerifiedShortlistPreparationRequest } from './VerifiedShortlistPreparation'
import type { SupervisorTaskSummary } from './task-tree-projection'
import type { TimelineItem } from './timeline-reducer'

const STATUS_LABELS: Record<TaskGraphPlanStatus, TaskGraphPlanLabelKey> = {
  queued: 'agent.taskGraph.status.queued',
  running: 'agent.taskGraph.status.running',
  retrying: 'agent.taskGraph.status.retrying',
  waiting: 'agent.taskGraph.status.waiting',
  waiting_for_user: 'agent.taskGraph.status.waitingForUser',
  completed: 'agent.taskGraph.status.completed',
  failed: 'agent.taskGraph.status.failed',
  interrupted: 'agent.taskGraph.status.interrupted',
  cancelled: 'agent.taskGraph.status.cancelled',
  closed: 'agent.taskGraph.status.closed',
}

type FailedBranchReplacementDisplay = {
  readonly reason: 'previous_branch_unverified'
  readonly successorNodeIndexes: readonly number[]
}

export function TaskGraphPlanPanel({ sessionId, items, tasks, ledger, discoveryShortlist, selectedPreparationTurnId,
  selectionKey, onPrepareBatch, onBatchStarted }: {
  readonly sessionId: string
  readonly items: readonly TimelineItem[]
  readonly tasks: readonly SupervisorTaskSummary[]
  readonly ledger?: unknown
  readonly discoveryShortlist?: unknown
  readonly selectedPreparationTurnId?: string | null
  readonly selectionKey?: string
  readonly onPrepareBatch?: (request: VerifiedShortlistPreparationRequest) => Promise<SelectedJobBatchCommandResult>
  readonly onBatchStarted?: (turnId: string) => void
}) {
  const { lang, t } = useI18n()
  const view = useMemo(() => {
    const identity = selectedTaskGraphIdentity(items, sessionId, selectedPreparationTurnId)
    const scopedTasks = identity ? tasks.filter(task => task.sessionId === identity.sessionId && task.turnId === identity.turnId
      && task.rootTaskId === identity.rootTaskId) : []
    const graphItems = identity ? items.filter(item => item.id === identity.graphItemId) : []
    const current = projectCurrentTaskGraph(graphItems, scopedTasks, sessionId)
    const response = parsePlanLedgerResponse(ledger)
    const matched = response && sameTaskGraphIdentity(response.identity, identity) ? response : null
    return {
      identity, plan: matched?.projection ?? current, verificationSummary: matched?.verificationSummary,
      failedBranchReplacement: matched?.failedBranchReplacement ?? null,
      successCriteria: matched ? projectTaskGraphSuccessCriteria(graphItems, identity, matched.projection) : null,
    }
  }, [items, ledger, selectedPreparationTurnId, sessionId, tasks])
  const identity = view.identity
  const scope = taskGraphSelectionKey(identity, sessionId, selectedPreparationTurnId, selectionKey)
  const activeScope = useRef(scope)
  activeScope.current = scope
  const onPrepare = onPrepareBatch && identity ? (request: VerifiedShortlistPreparationRequest) =>
    runVerifiedShortlistBatchAction(identity, request, onPrepareBatch, () => activeScope.current === scope,
      turnId => onBatchStarted?.(turnId)) : undefined
  if (!view.plan && !discoveryShortlist) return null
  return <>
    {view.plan && <TaskGraphPlanSection plan={view.plan} successCriteria={view.successCriteria}
      verificationSummary={view.verificationSummary} failedBranchReplacement={view.failedBranchReplacement}
      sessionId={sessionId} lang={lang} t={t} />}
    <VerifiedShortlistPreparation sessionId={sessionId} identity={view.identity} lang={lang} value={discoveryShortlist} onPrepare={onPrepare} />
  </>
}

export async function runVerifiedShortlistBatchAction(
  identity: TaskGraphIdentity, request: VerifiedShortlistPreparationRequest,
  start: (request: VerifiedShortlistPreparationRequest) => Promise<SelectedJobBatchCommandResult>,
  isCurrent: () => boolean, onStarted?: (turnId: string) => void,
): Promise<SelectedJobBatchCommandResult> {
  if (!samePreparationSource(request.source, identity)) throw new Error('verified_shortlist_identity_changed')
  const result = await start(request)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(result.turnId)
    || (result.disposition !== 'started' && result.disposition !== 'duplicate')) throw new Error('selected_job_batch_receipt_invalid')
  if (isCurrent()) onStarted?.(result.turnId)
  return result
}

function samePreparationSource(source: VerifiedShortlistPreparationRequest['source'], identity: TaskGraphIdentity): boolean {
  return source.sessionId === identity.sessionId && source.sourceTurnId === identity.turnId
    && source.rootTaskId === identity.rootTaskId && source.graphItemId === identity.graphItemId && source.graphRevision === identity.revision
}

function taskGraphSelectionKey(identity: TaskGraphIdentity | null, sessionId: string, turnId?: string | null, selectionKey?: string): string {
  return JSON.stringify([selectionKey ?? null, sessionId, turnId ?? null, identity?.graphItemId ?? null,
    identity?.rootTaskId ?? null, identity?.revision ?? null])
}

function parsePlanLedgerResponse(value: unknown): {
  identity: TaskGraphIdentity
  projection: PlanLedgerWithRepairTargetGoals
  verificationSummary: TaskGraphVerificationSummaryDto | null
  failedBranchReplacement: FailedBranchReplacementDisplay | null
} | null {
  const response = record(value)
  const { verificationSummary: rawSummary, failedBranchReplacement: rawReplacement, ...base } = response ?? {}
  const identity = record(base.identity)
  if (!response || !identity || Object.keys(base).sort().join(',') !== 'identity,projection' || Object.keys(identity).length !== 5
    || typeof identity.sessionId !== 'string' || typeof identity.graphItemId !== 'string'
    || typeof identity.turnId !== 'string' || typeof identity.rootTaskId !== 'string'
    || ![identity.sessionId, identity.graphItemId, identity.turnId, identity.rootTaskId].every(value => value.length > 0 && value.length <= 128 && value.trim() === value)
    || !Number.isSafeInteger(identity.revision) || Number(identity.revision) < 1) return null
  const projection = parsePlanLedgerWithRepairTargets(base.projection)
  if (!projection || projection.sessionId !== identity.sessionId || projection.revision !== identity.revision) return null
  const verificationSummary = Object.prototype.hasOwnProperty.call(response, 'verificationSummary')
    ? parseTaskGraphVerificationSummary(rawSummary, projection.nodes.length) : null
  return {
    identity: identity as unknown as TaskGraphIdentity, projection, verificationSummary,
    failedBranchReplacement: Object.prototype.hasOwnProperty.call(response, 'failedBranchReplacement')
      ? parseFailedBranchReplacement(rawReplacement, projection.nodes.length) : null,
  }
}

function parseFailedBranchReplacement(value: unknown, nodeCount: number): FailedBranchReplacementDisplay | null {
  const replacement = record(value)
  if (!replacement || Object.keys(replacement).sort().join(',') !== 'reason,successorNodeIndexes'
    || replacement.reason !== 'previous_branch_unverified' || !Array.isArray(replacement.successorNodeIndexes)
    || replacement.successorNodeIndexes.length === 0 || replacement.successorNodeIndexes.length > nodeCount) return null
  let previousIndex = -1
  const successorNodeIndexes: number[] = []
  for (const index of replacement.successorNodeIndexes) {
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= nodeCount || index <= previousIndex) return null
    successorNodeIndexes.push(index)
    previousIndex = index
  }
  return { reason: 'previous_branch_unverified', successorNodeIndexes }
}

function sameTaskGraphIdentity(left: TaskGraphIdentity, right: TaskGraphIdentity | null): boolean {
  return Boolean(right && left.sessionId === right.sessionId && left.graphItemId === right.graphItemId
    && left.turnId === right.turnId && left.rootTaskId === right.rootTaskId && left.revision === right.revision)
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function TaskGraphPlanSection({ plan, successCriteria, verificationSummary, failedBranchReplacement, sessionId, lang, t }: {
  readonly plan: PlanLedgerWithRepairTargetGoals
  readonly successCriteria: ReadonlyMap<string, readonly string[]> | null
  readonly verificationSummary: TaskGraphVerificationSummaryDto | null | undefined // Undefined until a ledger matches this graph.
  readonly failedBranchReplacement: FailedBranchReplacementDisplay | null
  readonly sessionId: string
  readonly lang: Lang
  readonly t: (key: string) => string
}) {
  const repairAttention = projectRepairAttentionSummaries(plan, verificationSummary ?? null)
  const readinessLabels = projectTaskGraphReadinessLabels(plan, verificationSummary ?? null, repairAttention)
  const showRepairAttention = repairAttention.map((attention, index) => {
    const node = plan.nodes[index]!, target = verificationSummary?.nodes[node.repairTargetNodeIndex ?? -1]
    if (attention) return node.status !== 'completed' || !repairSummaryProvesChecks(verificationSummary?.nodes[index], attention)
    return node.repairTargetCheckIndexes?.some(check => !target || target.status === 'unavailable' || !target.checks[check]) ?? false
  })
  const replacementNodeIndexes = new Set(failedBranchReplacement?.successorNodeIndexes ?? [])
  return (
    <section
      aria-label={taskGraphPlanLabel(lang, 'agent.taskGraph.currentPlan')}
      data-agent-task-graph-plan="true"
      data-agent-task-graph-session={sessionId}
      data-agent-task-graph-revision={plan.revision}
      style={sectionStyle}
    >
      <h3 style={headingStyle}>{taskGraphPlanLabel(lang, 'agent.taskGraph.currentPlan')}</h3>
      <div><span>{t('agent.approvalLedger.revision')}:</span> {plan.revision}</div>
      {plan.goal && <p data-agent-task-graph-goal="true" style={planGoalStyle}>{plan.goal}</p>}
      {verificationSummary === undefined && <div role="status" data-task-graph-verification-readback="unavailable">
        {taskGraphPlanLabel(lang, 'agent.taskGraph.verification.title')} · {taskGraphPlanLabel(lang, 'agent.taskGraph.readiness.unavailable')}</div>}
      {failedBranchReplacement && <p role="note" data-task-graph-failed-branch-replacement="true">{taskGraphPlanLabel(lang, 'agent.taskGraph.failedBranchReplacement.reason')}</p>}
      <ol style={listStyle}>
        {plan.nodes.map((node, index) => (
          <li key={node.key} style={replacementNodeIndexes.has(index) ? replacementNodeStyle : nodeStyle}
            data-task-graph-replacement-successor={replacementNodeIndexes.has(index) ? 'true' : undefined}>
            <strong style={goalStyle}>{node.goal}</strong>
            {replacementNodeIndexes.has(index) && <span data-task-graph-replacement-label="true" style={replacementLabelStyle}>
              {taskGraphPlanLabel(lang, 'agent.taskGraph.failedBranchReplacement.successor')}
            </span>}
            {node.repairTargetGoal && <div data-task-graph-repair-target="true">{taskGraphPlanLabel(lang, 'agent.taskGraph.repairAttemptFor')} {node.repairTargetGoal}</div>}
            {showRepairAttention[index] && <div data-task-graph-repair-attention="true">
              <strong>{taskGraphPlanLabel(lang, 'agent.taskGraph.repairChecksNeedingAttention')}</strong>
              <TaskGraphVerificationSummary node={repairAttention[index]} lang={lang} />
            </div>}
            {verificationSummary && <TaskGraphVerificationSummary node={verificationSummary.nodes[index]} lang={lang} />}
            <div>{t('agent.status')}: {node.status ? taskGraphPlanLabel(lang, STATUS_LABELS[node.status]) : taskGraphPlanLabel(lang, 'agent.taskGraph.statusUnavailable')}</div>
            {node.evidencePreview
              ? <TaskGraphEvidenceSummary preview={node.evidencePreview} lang={lang} />
              : node.resultAvailable && <div data-task-graph-evidence="available">{t('agent.toolResult')}</div>}
            <div>
              {taskGraphPlanLabel(lang, 'agent.taskGraph.dependencies')}:{' '}
              {node.dependencies.length === 0
                ? taskGraphPlanLabel(lang, 'agent.taskGraph.noDependencies')
                : <ul style={dependencyListStyle}>{node.dependencies.map(dependency => (
                  <li key={dependency.key}>
                    {dependency.label} — {dependency.status ? taskGraphPlanLabel(lang, STATUS_LABELS[dependency.status]) : taskGraphPlanLabel(lang, 'agent.taskGraph.statusUnavailable')}
                  </li>
                ))}</ul>}
            </div>
            <div><span>{taskGraphPlanLabel(lang, 'agent.taskGraph.readiness')}:</span> {readinessLabels[index]?.map(label => taskGraphPlanLabel(lang, label)).join(' · ')}</div>
            {successCriteria?.get(node.key)?.length ? <div role="group" aria-label={lang === 'zh' ? '验收标准' : 'Success criteria'} data-task-graph-success-criteria="true">
              <strong>{lang === 'zh' ? '验收标准' : 'Success criteria'}</strong>
              <ul>{successCriteria.get(node.key)?.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>
            </div> : null}
          </li>
        ))}
      </ol>
    </section>
  )
}

function TaskGraphEvidenceSummary({ preview, lang }: { readonly preview: TaskGraphEvidencePreview; readonly lang: Lang }) {
  return (
    <div data-task-graph-evidence="preview" style={evidenceStyle}>
      <strong>{taskGraphPlanLabel(lang, 'agent.taskGraph.evidenceSummary')}</strong>
      <span>{preview.summary}</span>
      <span>{preview.role} · {preview.itemCount}</span>
      {preview.evidence.length > 0 && <ul style={evidenceListStyle}>
        {preview.evidence.map((entry, index) => (
          <li key={`${entry.kind}:${entry.source}:${index}`}>
            <span>{entry.kind} · {entry.source}</span>
            {entry.reference && <code>{entry.reference}</code>}
          </li>
        ))}
      </ul>}
    </div>
  )
}

const sectionStyle: React.CSSProperties = { display: 'grid', gap: 7, margin: '10px 0', padding: '9px 0', borderTop: '1px solid var(--border)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)', fontSize: 10, lineHeight: 1.45 }
const headingStyle: React.CSSProperties = { margin: 0, color: 'var(--text)', fontSize: 12 }
const planGoalStyle: React.CSSProperties = { margin: 0, color: 'var(--text)', fontSize: 11, fontWeight: 650, overflowWrap: 'anywhere' }
const listStyle: React.CSSProperties = { display: 'grid', gap: 8, margin: 0, paddingLeft: 18 }
const nodeStyle: React.CSSProperties = { display: 'grid', gap: 3, minWidth: 0, overflowWrap: 'anywhere' }
const replacementNodeStyle: React.CSSProperties = { ...nodeStyle, borderLeft: '3px solid var(--primary)', paddingLeft: 6 }
const replacementLabelStyle: React.CSSProperties = { justifySelf: 'start', borderRadius: 999, padding: '1px 6px', background: 'rgba(var(--primary-rgb, 79,70,229), 0.08)', color: 'var(--primary)', fontSize: 9, fontWeight: 650 }
const goalStyle: React.CSSProperties = { color: 'var(--text)', fontSize: 11 }
const dependencyListStyle: React.CSSProperties = { display: 'grid', gap: 2, margin: '3px 0 0', paddingLeft: 16 }
const evidenceStyle: React.CSSProperties = { display: 'grid', gap: 2, borderLeft: '2px solid var(--border)', paddingLeft: 6, overflowWrap: 'anywhere' }
const evidenceListStyle: React.CSSProperties = { display: 'grid', gap: 2, margin: 0, paddingLeft: 16 }

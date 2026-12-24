'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'

import { useApi } from '@/lib/hooks'
import { useI18n } from '@/lib/i18n'
import { taskGraphPlanLabel } from '@/lib/task-graph-plan-labels'

import { TaskGraphPlanPanel } from './TaskGraphPlanPanel'
import { ObjectiveTailorProgress, objectiveTailorProgressRequestForTurn, objectiveTailorTurnForCurrentView } from './ObjectiveTailorProgress'
import { SelectedJobDraftArtifact } from './SelectedJobDraftArtifact'
import { latestWriterArtifact } from './draft-artifact-projection'
import type { SelectedJobBatchCommandResult } from './selected-job-batch-command'
import type { VerifiedShortlistPreparationRequest } from './VerifiedShortlistPreparation'
import { resolveCurrentSelectedJobBatchTurn, SelectedJobBatchPlanProgress } from './SelectedJobBatchPlanProgress'
import { latestTaskGraphItem, planLedgerMatchesIdentity, readTaskGraphLookup, resolveTaskGraphPlanInspectionSelection, selectedTaskGraphIdentity, type TaskGraphLookup } from './task-graph-plan-query'
import { coalesceExactPlanTurnRows, type CurrentTaskGraphSelection } from './task-graph-current-plan-selection'
import type { SupervisorTaskSummary, SupervisorTurnSummary } from './task-tree-projection'
import type { TimelineItem } from './timeline-reducer'
import type { TaskTreeNode } from './types'

interface TaskResponse {
  readonly tasks?: SupervisorTaskSummary[]
  readonly planLedger?: unknown
  readonly discoveryShortlist?: unknown
}

export type SupervisorNodeSelection = { readonly sessionId: string; readonly id: string }

export function supervisorPlanSelectionControls(
  state: SupervisorNodeSelection | null,
  sessionId: string | null,
  setState: (selection: SupervisorNodeSelection | null) => void,
) {
  return {
    selectedId: state?.sessionId === sessionId ? state.id : undefined,
    onSelect: (id: string) => { if (sessionId) setState({ sessionId, id }) },
    onReturnToCurrent: () => setState(null),
  }
}

export function AgentSupervisorPlanView({
  sessionId, items, turns, tasks, selectedNodeId, selectedNode, currentPlan, activeTurnProjection, lifecycleRevision, graphRefresh = 0,
  onPrepareBatch, onReturnToCurrent,
}: {
  readonly sessionId: string
  readonly items: readonly TimelineItem[]
  readonly turns: readonly SupervisorTurnSummary[]
  readonly tasks: readonly SupervisorTaskSummary[]
  readonly selectedNodeId?: string
  readonly selectedNode?: TaskTreeNode
  readonly currentPlan: CurrentTaskGraphSelection | null
  readonly activeTurnProjection?: unknown
  readonly lifecycleRevision: number
  readonly graphRefresh?: number
  readonly onPrepareBatch?: (request: VerifiedShortlistPreparationRequest) => Promise<SelectedJobBatchCommandResult>
  readonly onReturnToCurrent: () => void
}) {
  const { lang } = useI18n()
  const inspectionTurns = useMemo(() => coalesceExactPlanTurnRows(turns, sessionId), [turns, sessionId])
  const selection = resolveTaskGraphPlanInspectionSelection({ sessionId, selectedNodeId, selectedNode, turns: inspectionTurns, tasks, items })
  const turnId = selection.kind === 'selected' ? selection.turnId : null
  const historyLookup = useMemo(() => turnId ? readTaskGraphLookup(latestTaskGraphItem(items, sessionId, turnId)) : null, [items, sessionId, turnId])
  const currentBatch = resolveCurrentSelectedJobBatchTurn(inspectionTurns, sessionId, activeTurnProjection)
  const planIdentity = turnId ? historyLookup?.identity : currentPlan?.lookup?.identity
  const tailorTurnId = selection.kind === 'selected' ? turnId
    : selection.kind === 'current' ? objectiveTailorTurnForCurrentView(activeTurnProjection, currentPlan?.turnId ?? null) : null
  const tailorProgress = objectiveTailorProgressRequestForTurn(items, sessionId, tailorTurnId)
  const selectionIdentity = JSON.stringify([sessionId, selection.kind, selectedNodeId ?? null, turnId ?? currentPlan?.turnId ?? null,
    planIdentity?.graphItemId ?? null, planIdentity?.rootTaskId ?? null, planIdentity?.revision ?? null])
  const selectionEpoch = useRef({ identity: selectionIdentity, value: 0 })
  if (selectionEpoch.current.identity !== selectionIdentity) {
    selectionEpoch.current = { identity: selectionIdentity, value: selectionEpoch.current.value + 1 }
  }
  const selectionKey = JSON.stringify([selectionIdentity, selectionEpoch.current.value])
  const currentSelectionKey = useRef(selectionKey)
  currentSelectionKey.current = selectionKey
  const [batchFocus, setBatchFocus] = useState<{ turnId: string; selectionKey: string } | null>(null)
  const focusBatch = (newTurnId: string) => {
    if (currentSelectionKey.current === selectionKey) setBatchFocus({ turnId: newTurnId, selectionKey })
  }
  const focusedBatchTurnId = batchFocus?.selectionKey === selectionKey ? batchFocus.turnId : null
  const selectedTurn = turnId ? inspectionTurns.find(candidate => candidate.id === turnId) : null
  const batchTurnId = focusedBatchTurnId ?? (selection.kind === 'current' ? currentBatch.turnId
    : selection.kind === 'selected' && selectedTurn?.selectedJobBatchPreparation === true ? turnId : null
  )
  const batchGraph = batchTurnId ? selectedTaskGraphIdentity(items, sessionId, batchTurnId) : null
  const batchIsActive = Boolean(focusedBatchTurnId || batchTurnId && batchTurnId === currentBatch.activeTurnId)
  const url = historyLookup?.url ?? null
  const historyQuery = useApi<TaskResponse>(url ?? '', { enabled: selection.kind === 'selected' && Boolean(url) })
  const refreshKey = Number.isSafeInteger(lifecycleRevision) && lifecycleRevision >= 0 ? lifecycleRevision : 0
  const lastRefreshKey = useRef(refreshKey)
  useEffect(() => {
    const previous = lastRefreshKey.current
    lastRefreshKey.current = refreshKey
    if (shouldRefetchSelectedPlan(previous, refreshKey, selection.kind, url)) void historyQuery.refetch()
  }, [historyQuery.refetch, refreshKey, selection.kind, url])
  const selectedHistory = historyLookup && planLedgerMatchesIdentity(historyQuery.data?.planLedger, historyLookup.identity) ? historyLookup : null
  const historyTasks = selectedHistory ? tasksForGraph(selectedHistory, historyQuery.data?.tasks) : []
  const unavailable = selection.kind === 'unavailable' || !historyLookup || (!historyQuery.loading && !selectedHistory)

  const batchProgress = batchTurnId && <SelectedJobBatchPlanProgress sessionId={sessionId} turnId={batchTurnId}
    expectedGraph={batchGraph} active={batchIsActive} lifecycleRevision={lifecycleRevision} />
  const inspectedPlan = selection.kind !== 'current' && <section aria-label={taskGraphPlanLabel(lang, 'agent.taskGraph.selectedPlan')}
    data-agent-plan-inspection="true" data-plan-inspection-state={unavailable ? 'unavailable' : historyQuery.loading && !selectedHistory ? 'loading' : 'selected'}>
    <div style={contextStyle}>
      <div>
        <strong>{taskGraphPlanLabel(lang, 'agent.taskGraph.selectedPlan')}</strong>
        {selectedTurn && <div>{selectedTurn.goal}</div>}
      </div>
      <button type="button" onClick={onReturnToCurrent} style={buttonStyle}>
        {taskGraphPlanLabel(lang, 'agent.taskGraph.returnToCurrentPlan')}
      </button>
    </div>
    {unavailable
      ? <p role="status" style={messageStyle}>{taskGraphPlanLabel(lang, 'agent.taskGraph.planUnavailable')}</p>
      : selectedHistory
        ? <>
          <TaskGraphPlanPanel
            sessionId={sessionId} items={[selectedHistory.item]} tasks={historyTasks}
            ledger={historyQuery.data?.planLedger} discoveryShortlist={historyQuery.data?.discoveryShortlist}
            selectedPreparationTurnId={selectedHistory.identity.turnId} selectionKey={selectionKey} onPrepareBatch={onPrepareBatch}
            onBatchStarted={focusBatch}
          />
          <SelectedJobDraftArtifact sessionId={sessionId} artifactRef={latestWriterArtifact(sessionId, historyTasks, selectedHistory.identity)} />
        </>
        : <p role="status" style={messageStyle}>{taskGraphPlanLabel(lang, 'agent.taskGraph.loadingSelectedPlan')}</p>}
    {batchProgress}
  </section>
  return <>
    {selection.kind === 'current' ? batchProgress : inspectedPlan}
    {tailorProgress && <ObjectiveTailorProgress request={tailorProgress} lifecycleRevision={lifecycleRevision} />}
    {currentPlan?.lookup && <CurrentGraphEvidence key={currentPlan.lookup.url} lookup={currentPlan.lookup} tasks={tasks}
      showPlan={selection.kind === 'current'} selectionKey={selectionKey} refreshKey={`${lifecycleRevision}:${graphRefresh}`}
      onPrepareBatch={onPrepareBatch} onBatchStarted={focusBatch} />}
  </>
}

function CurrentGraphEvidence({ lookup, tasks, showPlan, selectionKey, refreshKey, onPrepareBatch, onBatchStarted }: {
  readonly lookup: TaskGraphLookup
  readonly tasks: readonly SupervisorTaskSummary[]
  readonly showPlan: boolean
  readonly selectionKey: string
  readonly refreshKey: string
  readonly onPrepareBatch?: (request: VerifiedShortlistPreparationRequest) => Promise<SelectedJobBatchCommandResult>
  readonly onBatchStarted: (turnId: string) => void
}) {
  const { t } = useI18n()
  const { data, loading, error, refetch } = useApi<TaskResponse>(lookup.url, { cache: false })
  const lastRefresh = useRef(refreshKey)
  useEffect(() => {
    if (lastRefresh.current === refreshKey) return
    lastRefresh.current = refreshKey
    void refetch()
  }, [refetch, refreshKey])

  if (!showPlan) return null
  const identity = lookup.identity
  const matchedLedger = planLedgerMatchesIdentity(data?.planLedger, identity)
  const scopedTasks = matchedLedger || data && !Object.hasOwn(data, 'planLedger')
    ? tasksForGraph(lookup, data?.tasks) : []
  const draft = latestWriterArtifact(identity.sessionId, scopedTasks, identity)
  return <>
    {loading && <p aria-live="polite" style={messageStyle}>{t('agent.loadingTasks')}</p>}
    {error && <p role="alert" style={messageStyle}>{t('agent.supervisorUnavailable')}</p>}
    <TaskGraphPlanPanel sessionId={identity.sessionId} items={[lookup.item]} tasks={[...scopedTasks, ...tasks]}
      ledger={matchedLedger ? data?.planLedger : undefined} discoveryShortlist={matchedLedger ? data?.discoveryShortlist : undefined}
      selectedPreparationTurnId={identity.turnId} selectionKey={selectionKey} onPrepareBatch={onPrepareBatch} onBatchStarted={onBatchStarted} />
    <SelectedJobDraftArtifact sessionId={identity.sessionId} artifactRef={draft} />
  </>
}

function tasksForGraph(lookup: TaskGraphLookup, tasks: TaskResponse['tasks']): SupervisorTaskSummary[] {
  const { sessionId, turnId, rootTaskId } = lookup.identity
  return Array.isArray(tasks) ? tasks.filter(task => task?.sessionId === sessionId && task.turnId === turnId
    && task.rootTaskId === rootTaskId && lookup.taskIds.includes(task.id)) : []
}

export function shouldRefetchSelectedPlan(
  previousRevision: number,
  nextRevision: number,
  selection: 'current' | 'selected' | 'unavailable',
  url: string | null,
): boolean {
  return Number.isSafeInteger(previousRevision) && previousRevision >= 0
    && Number.isSafeInteger(nextRevision) && nextRevision >= 0
    && previousRevision !== nextRevision && selection === 'selected' && Boolean(url)
}

const contextStyle: React.CSSProperties = { display: 'flex', alignItems: 'start', justifyContent: 'space-between', gap: 8, fontSize: 10, color: 'var(--text-muted)' }
const buttonStyle: React.CSSProperties = { border: '1px solid var(--border)', borderRadius: 6, padding: '5px 7px', background: 'var(--bg)', color: 'var(--primary)', cursor: 'pointer', font: 'inherit' }
const messageStyle: React.CSSProperties = { margin: '8px 0', fontSize: 10, color: 'var(--text-muted)' }

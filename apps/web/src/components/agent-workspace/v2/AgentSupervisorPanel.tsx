'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useApi } from '@/lib/hooks'
import { useI18n } from '@/lib/i18n'

import { TaskTreePanel } from './TaskTreePanel'
import { CognitiveAgendaCard, type CognitiveAgendaTaskLabel } from './cognitive-agenda-card'
import { AgentApprovalLedgerCard } from './AgentApprovalLedgerCard'
import { AgentRootBudgetWaitStatusCard } from './AgentRootBudgetWaitStatusCard'
import { AgentQuestionInputCard } from './AgentQuestionInputCard'
import type { SupervisorTurnSummary } from './task-tree-projection'
import { AgentSupervisorPlanView, supervisorPlanSelectionControls } from './AgentSupervisorPlanView'
import { selectCurrentTaskGraph } from './task-graph-current-plan-selection'
import { planLedgerMatchesIdentity, readTaskGraphLookup, selectedJobIdForTurn, selectedJobPreparationTurnId } from './task-graph-plan-query'
import type { AgentTimelineSnapshot } from './use-agent-timeline'
import { SelectedJobPreparationCard } from './SelectedJobPreparationCard'
import { SelectedJobDraftArtifact } from './SelectedJobDraftArtifact'
import { resolveCurrentSelectedJobBatchTurn } from './SelectedJobBatchPlanProgress'
import { reviewedApplicationSourceTurnId } from './reviewed-application-review-action'
import { latestWriterArtifact } from './draft-artifact-projection'
import { startSelectedJobBatch } from './selected-job-batch-command'
import type { ChildWorkerTask } from './ChildWorkerAttachView'
import { includeCurrentApprovalTurn, includeCurrentQuestionTurn } from './question-turn-lookup'
import { SelectedTaskDetailsPanel } from './SelectedTaskDetailsPanel'
import { useSupervisorRootTargets } from './paused-objective-root-restore'
import type { AgentSessionControlStatus } from './AgentSessionPauseResumeControl'
import { useAgentWaitTargetNavigation } from './agent-wait-target-navigation'
import { useSupervisorHistoryPagination } from './use-supervisor-history-pagination'

export { selectedWorkerForNode } from './current-root-wait-selection'

export { EvidenceSummary, projectSelectedEvidence, type SelectedEvidenceProjection } from './agent-supervisor-evidence'

interface PageInfo { hasMore?: boolean; nextCursor?: string | null }
interface TurnsResponse { turns?: SupervisorTurnSummary[]; page?: PageInfo; projection?: unknown }
interface TasksResponse { tasks?: ChildWorkerTask[]; page?: PageInfo; planLedger?: unknown; discoveryShortlist?: unknown }

export interface AgentSupervisorPanelProps {
  readonly sessionId: string | null
  readonly timeline: AgentTimelineSnapshot
  readonly controlStatus?: AgentSessionControlStatus | null
}

/** V2 evidence panel for the live task tree and selected timeline evidence. */
export function AgentSupervisorPanel(props: AgentSupervisorPanelProps) {
  // Query state must not carry an unscoped active projection across session changes.
  if (!props.sessionId) return null
  return <SessionSupervisorPanel key={props.sessionId} {...props} sessionId={props.sessionId} />
}

function SessionSupervisorPanel({ sessionId, timeline, controlStatus }: AgentSupervisorPanelProps & { readonly sessionId: string }) {
  const { lang, t } = useI18n()
  const [selectedNodeState, setSelectedNodeState] = useState<{ sessionId: string; id: string } | null>(null)
  const selectionControls = supervisorPlanSelectionControls(selectedNodeState, sessionId, setSelectedNodeState)
  const [acceptedPreparation, setAcceptedPreparation] = useState<{ sessionId: string; turnId: string; sequence: string } | null>(null)
  const [graphRefresh, setGraphRefresh] = useState(0)
  const encodedSessionId = encodeURIComponent(sessionId)
  const turnsQuery = useApi<TurnsResponse>(`/api/agent/sessions/${encodedSessionId}/turns?limit=100`, { enabled: true, cache: false })
  const tasksQuery = useApi<TasksResponse>(`/api/agent/sessions/${encodedSessionId}/tasks?limit=100`, { enabled: true, cache: false, latestOnly: true })
  const rootBudgetWaitStatusQuery = useApi<{ rootBudgetWaitStatus?: unknown }>(
    `/api/agent/sessions/${encodedSessionId}/root-budget-wait`, { enabled: true, cache: false, latestOnly: true },
  )
  const selectedPreparationTurnId = useMemo(() => selectedJobPreparationTurnId(timeline.items, sessionId,
    acceptedPreparation?.sessionId === sessionId ? acceptedPreparation : null), [acceptedPreparation, sessionId, timeline.items])
  const previousLifecycleKey = useRef<string | null>(null)

  const pageTurns = useMemo(() => (turnsQuery.data?.turns ?? []).filter(turn => turn.sessionId === sessionId), [sessionId, turnsQuery.data])
  const pageTasks = useMemo(() => (tasksQuery.data?.tasks ?? []).filter(task => task.sessionId === sessionId), [sessionId, tasksQuery.data])
  const turnHistory = useSupervisorHistoryPagination(sessionId, 'turns', pageTurns, turnsQuery.data?.page)
  const taskHistory = useSupervisorHistoryPagination(sessionId, 'tasks', pageTasks, tasksQuery.data?.page)
  const { rows: turns } = turnHistory
  const { rows: tasks } = taskHistory
  const questionTurns = useMemo(() => includeCurrentQuestionTurn(turns, sessionId, turnsQuery.data?.projection), [sessionId, turns, turnsQuery.data?.projection])
  const approvalTurns = useMemo(() => includeCurrentApprovalTurn(turns, sessionId, turnsQuery.data?.projection), [sessionId, turns, turnsQuery.data?.projection])
  const restoredSelectedJobId = selectedJobIdForTurn(turns, sessionId, selectedPreparationTurnId)
  const lifecycleKey = String(timeline.lifecycleRevision)

  const { data: turnsData, refetch: refetchTurns } = turnsQuery
  const { data: tasksData, refetch: refetchTasks } = tasksQuery
  const { data: rootBudgetWaitStatusData, refetch: refetchRootBudgetWaitStatus } = rootBudgetWaitStatusQuery
  const hasMore = turnHistory.hasMore || taskHistory.hasMore
  const loadingMore = turnHistory.loading || taskHistory.loading
  const loadMoreFailed = turnHistory.failed || taskHistory.failed
  const canRestoreRootWait = Boolean(turnsData && tasksData && !turnsQuery.loading && !tasksQuery.loading
    && !turnsQuery.error && !tasksQuery.error && !timeline.restoring && !timeline.error)
  const currentRootTarget = useSupervisorRootTargets({ sessionId, controlStatus, refreshTurns: refetchTurns,
    projection: turnsData?.projection, pageTurns, pageTasks, turns, tasks,
    items: timeline.items, labels: { task: t('agent.tasks'), step: t('agent.step'), tool: t('agent.toolActor') },
    lifecycleRevision: timeline.lifecycleRevision, enabled: canRestoreRootWait })
  const supervisorTurns = currentRootTarget.turns
  const supervisorTasks = currentRootTarget.tasks
  const currentPlan = useMemo(() => {
    const paused = currentRootTarget.paused
    if (paused) {
      const exactGraphs = currentRootTarget.planItems.filter(item => item.type === 'task_graph'
        && item.sessionId === sessionId && item.turnId === paused.turn.id && item.taskId === paused.rootTaskId)
      return { turnId: paused.turn.id, lookup: exactGraphs.length === 1 ? readTaskGraphLookup(exactGraphs[0]) : null }
    }
    return selectCurrentTaskGraph({ sessionId, items: currentRootTarget.planItems, turns: supervisorTurns,
      activeTurnProjection: turnsData?.projection,
      acceptedPreparation: acceptedPreparation?.sessionId === sessionId ? acceptedPreparation : null })
  }, [acceptedPreparation, currentRootTarget.paused, currentRootTarget.planItems, sessionId, supervisorTurns, turnsData?.projection])
  const currentBatchTurnId = resolveCurrentSelectedJobBatchTurn(turns, sessionId, turnsData?.projection).turnId
  const selectedJobGraphTurnId = timeline.sessionId === sessionId && !timeline.restoring && !timeline.error
    && currentPlan?.lookup?.identity.sessionId === sessionId && currentPlan.lookup.identity.turnId === currentPlan.turnId
    && (selectedPreparationTurnId === currentPlan.turnId || currentBatchTurnId === currentPlan.turnId) ? currentPlan.turnId : null
  const graphTasksUrl = selectedJobGraphTurnId ? currentPlan?.lookup?.url ?? null : null
  const graphTasksEnabled = Boolean(graphTasksUrl)
  const graphTasksQuery = useApi<TasksResponse>(graphTasksUrl ?? '', { enabled: graphTasksEnabled, cache: false, latestOnly: true })
  const { data: graphTasksData, refetch: refetchGraphTasks } = graphTasksQuery
  const graphTasks = selectedJobGraphTurnId && currentPlan?.lookup && planLedgerMatchesIdentity(graphTasksData?.planLedger, currentPlan.lookup.identity)
    ? graphTasksData?.tasks ?? [] : []
  const restoredRootWaitSelection = canRestoreRootWait ? currentRootTarget.selection : null
  const waitNavigation = useAgentWaitTargetNavigation({ sessionId, lifecycleRevision: timeline.lifecycleRevision,
    selectedTaskId: selectionControls.selectedId, rootSelection: restoredRootWaitSelection,
    tasks: supervisorTasks, turns: supervisorTurns, items: timeline.items,
    labels: { task: t('agent.tasks'), step: t('agent.step'), tool: t('agent.toolActor') },
    onSelectNode: selectionControls.onSelect, onReturnToCurrent: selectionControls.onReturnToCurrent })
  const nodes = waitNavigation.nodes
  const selection = waitNavigation.selection
  const loading = Boolean(timeline.restoring || turnsQuery.loading || tasksQuery.loading || graphTasksEnabled && graphTasksQuery.loading)
  const error = timeline.error ?? turnsQuery.error ?? tasksQuery.error ?? (graphTasksEnabled ? graphTasksQuery.error : null)

  useEffect(() => {
    if (previousLifecycleKey.current === null) {
      previousLifecycleKey.current = lifecycleKey
      return
    }
    if (previousLifecycleKey.current === lifecycleKey) return
    previousLifecycleKey.current = lifecycleKey
    if (turnsData || tasksData || graphTasksData || rootBudgetWaitStatusData) {
      refetchTurns()
      refetchTasks()
      if (graphTasksUrl) refetchGraphTasks()
      refetchRootBudgetWaitStatus()
    }
  }, [lifecycleKey, sessionId, tasksData, turnsData, rootBudgetWaitStatusData,
    graphTasksData, graphTasksUrl, refetchGraphTasks, refetchRootBudgetWaitStatus, refetchTasks, refetchTurns])

  const agendaTaskLabels = useMemo(() => new Map<string, CognitiveAgendaTaskLabel>(tasks.map(task => [task.id, {
    label: safeAgendaTaskLabel(task.role) || safeAgendaTaskLabel(task.taskType), root: !task.parentTaskId,
  }])), [tasks])
  const refetchSupervisorRecords = useCallback(() => {
    refetchTurns()
    refetchTasks()
    if (graphTasksUrl) refetchGraphTasks()
    refetchRootBudgetWaitStatus()
    setGraphRefresh(value => value + 1)
  }, [graphTasksUrl, refetchGraphTasks, refetchRootBudgetWaitStatus, refetchTasks, refetchTurns])
  const draft = useMemo(() => {
    const graph = currentPlan?.lookup?.identity ?? null
    return { graph, artifactRef: latestWriterArtifact(sessionId, graphTasks, graph) }
  }, [currentPlan?.lookup?.identity, graphTasks, sessionId])
  const reviewSourceTurnId = reviewedApplicationSourceTurnId({
    sessionId, sourceTurnId: timeline.sessionId === sessionId && !timeline.restoring ? selectedPreparationTurnId : null,
    graph: draft.graph, graphTasks, turns, tasks, items: timeline.items,
    selectedNodeId: selection.manualSelectedId, selectedNode: selection.manualSelectedNode,
    currentBatchTurnId,
  })

  const handlePreparationAccepted = useCallback((turnId: string, sequence: string) => {
    setAcceptedPreparation({ sessionId, turnId, sequence })
    refetchSupervisorRecords()
  }, [refetchSupervisorRecords, sessionId])

  return (
    <aside className="agent-supervisor-panel" aria-label={t('agent.tasks')} data-agent-supervisor-panel="true">
      <style>{`
        .agent-supervisor-panel {
          width: min(310px, 30vw);
          min-width: 260px;
          min-height: 0;
          overflow-y: auto;
          padding: 14px;
          border-left: 1px solid var(--border);
          background: var(--bg-tertiary);
        }
        .agent-supervisor-selection {
          display: grid;
          gap: 8px;
          margin-top: 12px;
          padding-top: 12px;
          border-top: 1px solid var(--border);
        }
        @media (max-width: 900px) {
          .agent-supervisor-panel {
            width: auto;
            min-width: 0;
            max-height: 42vh;
            border-left: 0;
            border-top: 1px solid var(--border);
          }
        }
      `}</style>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
        <h2 style={{ margin: 0, fontSize: 13, color: 'var(--text)' }}>{t('agent.tasks')}</h2>
        <span data-agent-supervisor-connection={timeline.connection} style={{ color: 'var(--text-muted)', fontSize: 10 }}>
          {connectionLabel(timeline.connection, t)}
        </span>
      </div>
      {loading && <p aria-live="polite" style={messageStyle}>{t('agent.loadingTasks')}</p>}
      {error && <p role="alert" style={{ ...messageStyle, color: 'var(--c-danger)' }}>{t('agent.supervisorUnavailable')}</p>}
      <AgentRootBudgetWaitStatusCard projection={rootBudgetWaitStatusData?.rootBudgetWaitStatus} lang={lang} />
      <AgentApprovalLedgerCard ledger={timeline.approvalLedger} sessionId={sessionId} turns={approvalTurns} onAccepted={refetchSupervisorRecords} selectionKey={selection.manualSelectedId ?? ''} />
      <AgentQuestionInputCard sessionId={sessionId} items={timeline.items} turns={questionTurns} onAccepted={refetchSupervisorRecords} selectionKey={selection.manualSelectedId ?? ''} />
      <SelectedJobPreparationCard sessionId={sessionId} restoredJobId={restoredSelectedJobId} onAccepted={handlePreparationAccepted} />
      <AgentSupervisorPlanView
        sessionId={sessionId} items={timeline.items} turns={supervisorTurns} tasks={supervisorTasks} selectedNodeId={selection.manualSelectedId} selectedNode={selection.manualSelectedNode}
        currentPlan={currentPlan} activeTurnProjection={turnsQuery.data?.projection} lifecycleRevision={timeline.lifecycleRevision} graphRefresh={graphRefresh}
        onPrepareBatch={request => startSelectedJobBatch(sessionId, request).then(result => {
          refetchSupervisorRecords()
          return result
        })}
        onReturnToCurrent={waitNavigation.returnToCurrent} />
      <SelectedJobDraftArtifact sessionId={sessionId} artifactRef={draft.artifactRef} reviewSourceTurnId={reviewSourceTurnId}
        onReviewRequested={refetchSupervisorRecords} />
      {timeline.cognitiveAgenda && <CognitiveAgendaCard agenda={timeline.cognitiveAgenda} agendas={timeline.cognitiveAgendas} taskLabels={agendaTaskLabels} />}
      {!loading && !nodes.length && !error && <p style={messageStyle}>{t('agent.noTaskRecords')}</p>}
      {!!nodes.length && <TaskTreePanel nodes={nodes} selectedId={selection.displaySelectedId} showHeading={false} onSelect={waitNavigation.selectNode} />}
      {hasMore && <button type="button" onClick={() => { void turnHistory.loadMore(); void taskHistory.loadMore() }} disabled={loadingMore} style={loadMoreStyle}>
        {loadingMore ? t('agent.loadingMoreSupervisorRecords') : t('agent.loadMoreSupervisorRecords')}
      </button>}
      {loadMoreFailed && <p role="alert" style={{ ...messageStyle, color: 'var(--c-danger)' }}>{t('agent.loadMoreFailed')}</p>}
      <SelectedTaskDetailsPanel
        sessionId={sessionId} selectedNode={selection.selectedNode} selectedWorker={currentRootTarget.turnId && selection.selectedWorker?.id === currentRootTarget.selection?.slice(5) ? null : selection.selectedWorker} selectedTurn={selection.selectedTurn}
        selectedItem={selection.selectedItem} tasks={waitNavigation.tasks} turns={supervisorTurns} items={timeline.items}
        lifecycleRevision={timeline.lifecycleRevision} onSelectNode={waitNavigation.selectNode}
        onOpenWaitTarget={waitNavigation.openTarget} onWaitScopeChange={waitNavigation.observeWaitScope}
        onReturnToCurrent={waitNavigation.returnToCurrent} onAccepted={refetchSupervisorRecords} onConflict={refetchTasks}
      />
    </aside>
  )
}

function connectionLabel(connection: AgentTimelineSnapshot['connection'], t: (key: string) => string): string { return connection === 'connected' ? t('agent.connected') : connection === 'reconnecting' ? t('agent.reconnecting') : t('agent.loading') }

function safeAgendaTaskLabel(value: string): string {
  const trimmed = value.trim()
  return /^[A-Za-z][A-Za-z /_-]{0,39}$/.test(trimmed) ? trimmed : ''
}

const messageStyle: React.CSSProperties = { margin: 0, color: 'var(--text-muted)', fontSize: 11, lineHeight: 1.45 }
const loadMoreStyle: React.CSSProperties = { border: '1px solid var(--border)', borderRadius: 7, padding: '7px 9px', background: 'var(--bg)', color: 'var(--primary)', cursor: 'pointer', font: 'inherit', fontSize: 10 }

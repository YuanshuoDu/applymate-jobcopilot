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
import { buildTaskGraphTaskLookupUrl, selectedJobIdForTurn, selectedJobPreparationTurnId, selectedTaskGraphIdentity, type TaskGraphIdentity } from './task-graph-plan-query'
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
interface TasksResponse { tasks?: ChildWorkerTask[]; planLedger?: unknown; discoveryShortlist?: unknown; page?: PageInfo }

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
  const encodedSessionId = sessionId ? encodeURIComponent(sessionId) : ''
  const turnsQuery = useApi<TurnsResponse>(
    sessionId ? `/api/agent/sessions/${encodedSessionId}/turns?limit=100` : '',
    { enabled: Boolean(sessionId), cache: false },
  )
  const tasksQuery = useApi<TasksResponse>(
    sessionId ? `/api/agent/sessions/${encodedSessionId}/tasks?limit=100` : '',
    { enabled: Boolean(sessionId), cache: false, latestOnly: true },
  )
  const rootBudgetWaitStatusQuery = useApi<{ rootBudgetWaitStatus?: unknown }>(
    sessionId ? `/api/agent/sessions/${encodedSessionId}/root-budget-wait` : '',
    { enabled: Boolean(sessionId), cache: false, latestOnly: true },
  )
  const selectedPreparationTurnId = useMemo(() => sessionId ? selectedJobPreparationTurnId(timeline.items, sessionId, acceptedPreparation?.sessionId === sessionId ? acceptedPreparation : null) : null, [acceptedPreparation, sessionId, timeline.items])
  const previousLifecycleKey = useRef<string | null>(null)

  const pageTurns = useMemo(() => sessionId ? (turnsQuery.data?.turns ?? []).filter(turn => turn.sessionId === sessionId) : [], [sessionId, turnsQuery.data])
  const pageTasks = useMemo(() => sessionId ? (tasksQuery.data?.tasks ?? []).filter(task => task.sessionId === sessionId) : [], [sessionId, tasksQuery.data])
  const turnHistory = useSupervisorHistoryPagination(sessionId, 'turns', pageTurns, turnsQuery.data?.page)
  const taskHistory = useSupervisorHistoryPagination(sessionId, 'tasks', pageTasks, tasksQuery.data?.page)
  const { rows: turns } = turnHistory
  const { rows: tasks } = taskHistory
  const questionTurns = useMemo(() => includeCurrentQuestionTurn(turns, sessionId, turnsQuery.data?.projection), [sessionId, turns, turnsQuery.data?.projection])
  const approvalTurns = useMemo(() => includeCurrentApprovalTurn(turns, sessionId, turnsQuery.data?.projection), [sessionId, turns, turnsQuery.data?.projection])
  const restoredSelectedJobId = sessionId ? selectedJobIdForTurn(turns, sessionId, selectedPreparationTurnId) : null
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
  const planTurnId = currentRootTarget.paused?.turn.id ?? selectedPreparationTurnId
  const graphTasksUrl = useMemo(() => buildTaskGraphTaskLookupUrl(sessionId, currentRootTarget.planItems, planTurnId), [sessionId, currentRootTarget.planItems, planTurnId])
  const graphTasksQuery = useApi<TasksResponse>(graphTasksUrl ?? '', { enabled: Boolean(graphTasksUrl), cache: false, latestOnly: true })
  const { data: graphTasksData, refetch: refetchGraphTasks } = graphTasksQuery
  useEffect(() => {
    if (!sessionId) return
    if (previousLifecycleKey.current === null) {
      previousLifecycleKey.current = lifecycleKey
      return
    }
    if (previousLifecycleKey.current === lifecycleKey) return
    previousLifecycleKey.current = lifecycleKey
    if (turnsData || tasksData || graphTasksData || rootBudgetWaitStatusData) {
      refetchTurns()
      refetchTasks()
      refetchGraphTasks()
      refetchRootBudgetWaitStatus()
    }
  }, [lifecycleKey, sessionId, tasksData, turnsData, graphTasksData, rootBudgetWaitStatusData,
    refetchGraphTasks, refetchRootBudgetWaitStatus, refetchTasks, refetchTurns])
  const agendaTaskLabels = useMemo(() => new Map<string, CognitiveAgendaTaskLabel>(tasks.map(task => [task.id, {
    label: safeAgendaTaskLabel(task.role) || safeAgendaTaskLabel(task.taskType),
    root: !task.parentTaskId,
  }])), [tasks])
  const restoredRootWaitSelection = canRestoreRootWait ? currentRootTarget.selection : null
  const waitNavigation = useAgentWaitTargetNavigation({ sessionId, lifecycleRevision: timeline.lifecycleRevision,
    selectedTaskId: selectionControls.selectedId, rootSelection: restoredRootWaitSelection,
    tasks: supervisorTasks, turns: supervisorTurns, items: timeline.items,
    labels: { task: t('agent.tasks'), step: t('agent.step'), tool: t('agent.toolActor') },
    onSelectNode: selectionControls.onSelect, onReturnToCurrent: selectionControls.onReturnToCurrent })
  const nodes = waitNavigation.nodes
  const selection = waitNavigation.selection
  const loading = Boolean(sessionId && (timeline.restoring || turnsQuery.loading || tasksQuery.loading || graphTasksQuery.loading))
  const error = timeline.error ?? turnsQuery.error ?? tasksQuery.error ?? graphTasksQuery.error
  const refetchSupervisorRecords = useCallback(() => {
    refetchTurns()
    refetchTasks()
    refetchGraphTasks()
    refetchRootBudgetWaitStatus()
  }, [refetchGraphTasks, refetchRootBudgetWaitStatus, refetchTasks, refetchTurns])
  const draft = useMemo(() => {
    const graph = selectedTaskGraphIdentity(timeline.items, sessionId, selectedPreparationTurnId)
    const graphTasks = graphResponseMatches(graphTasksData, graph) && !graphTasksQuery.loading && !graphTasksQuery.error
      ? graphTasksData?.tasks ?? [] : []
    const artifactRef = latestWriterArtifact(sessionId, graphTasksData?.tasks ?? [], graph)
    const confirmedRef = latestWriterArtifact(sessionId, graphTasks, graph)
    const sameRef = artifactRef && confirmedRef && artifactRef.artifactId === confirmedRef.artifactId
      && artifactRef.version === confirmedRef.version && artifactRef.contentHash === confirmedRef.contentHash
      && artifactRef.sourceDigest === confirmedRef.sourceDigest
    return { graph, graphTasks: sameRef ? graphTasks : [], artifactRef }
  }, [graphTasksData, graphTasksQuery.loading, graphTasksQuery.error, selectedPreparationTurnId, sessionId, timeline.items])
  const reviewSourceMatchesPausedPlan = controlStatus !== 'paused'
    || currentRootTarget.paused?.turn.id === selectedPreparationTurnId
  const reviewSourceTurnId = reviewedApplicationSourceTurnId({
    sessionId, sourceTurnId: timeline.sessionId === sessionId && !timeline.restoring && !timeline.error && !turnsQuery.loading && !turnsQuery.error
      && reviewSourceMatchesPausedPlan ? selectedPreparationTurnId : null,
    graph: draft.graph, graphTasks: draft.graphTasks, turns, tasks, items: timeline.items,
    selectedNodeId: selection.manualSelectedId, selectedNode: selection.manualSelectedNode,
    currentBatchTurnId: resolveCurrentSelectedJobBatchTurn(turns, sessionId, turnsData?.projection).turnId,
  })
  const handlePreparationAccepted = useCallback((turnId: string, sequence: string) => { if (sessionId) setAcceptedPreparation({ sessionId, turnId, sequence }); refetchSupervisorRecords() }, [refetchSupervisorRecords, sessionId])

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
        currentGraphTasks={graphTasksQuery.data?.tasks ?? []} currentLedger={graphTasksQuery.data?.planLedger} currentDiscoveryShortlist={graphTasksQuery.data?.discoveryShortlist}
        currentPreparationTurnId={currentRootTarget.turnId ?? selectedPreparationTurnId} activeTurnProjection={turnsQuery.data?.projection} lifecycleRevision={timeline.lifecycleRevision}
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

function graphResponseMatches(response: TasksResponse | null | undefined, graph: TaskGraphIdentity | null): boolean {
  if (!graph || !response?.planLedger || typeof response.planLedger !== 'object' || Array.isArray(response.planLedger)) return false
  const identity = (response.planLedger as { identity?: unknown }).identity
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return false
  const row = identity as Partial<TaskGraphIdentity>
  return row.sessionId === graph.sessionId && row.turnId === graph.turnId && row.rootTaskId === graph.rootTaskId
    && row.graphItemId === graph.graphItemId && row.revision === graph.revision
}

function connectionLabel(connection: AgentTimelineSnapshot['connection'], t: (key: string) => string): string { return connection === 'connected' ? t('agent.connected') : connection === 'reconnecting' ? t('agent.reconnecting') : t('agent.loading') }

function safeAgendaTaskLabel(value: string): string {
  const trimmed = value.trim()
  return /^[A-Za-z][A-Za-z /_-]{0,39}$/.test(trimmed) ? trimmed : ''
}

const messageStyle: React.CSSProperties = { margin: 0, color: 'var(--text-muted)', fontSize: 11, lineHeight: 1.45 }
const loadMoreStyle: React.CSSProperties = { border: '1px solid var(--border)', borderRadius: 7, padding: '7px 9px', background: 'var(--bg)', color: 'var(--primary)', cursor: 'pointer', font: 'inherit', fontSize: 10 }

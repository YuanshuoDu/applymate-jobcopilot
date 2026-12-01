'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useApi } from '@/lib/hooks'
import { useI18n } from '@/lib/i18n'

import { flattenTaskTree, TaskTreePanel } from './TaskTreePanel'
import { CognitiveAgendaCard, type CognitiveAgendaTaskLabel } from './cognitive-agenda-card'
import { AgentApprovalLedgerCard } from './AgentApprovalLedgerCard'
import { AgentQuestionInputCard } from './AgentQuestionInputCard'
import { projectSupervisorTree, type SupervisorTurnSummary } from './task-tree-projection'
import { AgentSupervisorPlanView, supervisorPlanSelectionControls } from './AgentSupervisorPlanView'
import { buildTaskGraphTaskLookupUrl, selectedJobIdForTurn, selectedJobPreparationTurnId, selectedTaskGraphIdentity } from './task-graph-plan-query'
import type { AgentTimelineSnapshot } from './use-agent-timeline'
import { SelectedJobPreparationCard } from './SelectedJobPreparationCard'
import { SelectedJobDraftArtifact } from './SelectedJobDraftArtifact'
import { resolveCurrentSelectedJobBatchTurn } from './SelectedJobBatchPlanProgress'
import { reviewedApplicationSourceTurnId } from './reviewed-application-review-action'
import { latestWriterArtifact } from './draft-artifact-projection'
import { startSelectedJobBatch } from './selected-job-batch-command'
import type { ChildWorkerTask } from './ChildWorkerAttachView'
import { includeCurrentApprovalTurn, includeCurrentQuestionTurn } from './question-turn-lookup'
import type { TaskTreeNode } from './types'
import { SelectedTaskDetailsPanel } from './SelectedTaskDetailsPanel'

export { EvidenceSummary, projectSelectedEvidence, type SelectedEvidenceProjection } from './agent-supervisor-evidence'

interface PageInfo { hasMore?: boolean; nextCursor?: string | null }
interface TurnsResponse { turns?: SupervisorTurnSummary[]; page?: PageInfo; projection?: unknown }
interface TasksResponse { tasks?: ChildWorkerTask[]; planLedger?: unknown; discoveryShortlist?: unknown; page?: PageInfo }

export interface AgentSupervisorPanelProps {
  readonly sessionId: string | null
  readonly timeline: AgentTimelineSnapshot
}

/** V2 evidence panel for the live task tree and selected timeline evidence. */
export function AgentSupervisorPanel(props: AgentSupervisorPanelProps) {
  // Query state must not carry an unscoped active projection across session changes.
  if (!props.sessionId) return null
  return <SessionSupervisorPanel key={props.sessionId} sessionId={props.sessionId} timeline={props.timeline} />
}

function SessionSupervisorPanel({ sessionId, timeline }: { readonly sessionId: string; readonly timeline: AgentTimelineSnapshot }) {
  const { t } = useI18n()
  const [selectedNodeState, setSelectedNodeState] = useState<{ sessionId: string; id: string } | null>(null)
  const selectionControls = supervisorPlanSelectionControls(selectedNodeState, sessionId, setSelectedNodeState)
  const selectedId = selectionControls.selectedId
  const [extraTurns, setExtraTurns] = useState<SupervisorTurnSummary[]>([])
  const [extraTasks, setExtraTasks] = useState<ChildWorkerTask[]>([])
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const [acceptedPreparation, setAcceptedPreparation] = useState<{ sessionId: string; turnId: string; sequence: string } | null>(null)
  const encodedSessionId = encodeURIComponent(sessionId)
  const turnsQuery = useApi<TurnsResponse>(`/api/agent/sessions/${encodedSessionId}/turns?limit=100`)
  const tasksQuery = useApi<TasksResponse>(`/api/agent/sessions/${encodedSessionId}/tasks?limit=100`)
  const selectedPreparationTurnId = useMemo(() => sessionId ? selectedJobPreparationTurnId(timeline.items, sessionId, acceptedPreparation?.sessionId === sessionId ? acceptedPreparation : null) : null, [acceptedPreparation, sessionId, timeline.items])
  const graphTasksUrl = useMemo(() => buildTaskGraphTaskLookupUrl(sessionId, timeline.items, selectedPreparationTurnId), [sessionId, selectedPreparationTurnId, timeline.items])
  const graphTasksQuery = useApi<TasksResponse>(graphTasksUrl ?? '', { enabled: Boolean(graphTasksUrl) })
  const previousLifecycleKey = useRef<string | null>(null)
  const sessionEpochRef = useRef(0)

  useEffect(() => {
    sessionEpochRef.current += 1
    setSelectedNodeState(null)
    setExtraTurns([])
    setExtraTasks([])
    setLoadMoreError(null)
    previousLifecycleKey.current = null
  }, [sessionId])

  const turns = useMemo(() => (sessionId ? [...(turnsQuery.data?.turns ?? []), ...extraTurns].filter(turn => turn.sessionId === sessionId) : []), [sessionId, turnsQuery.data, extraTurns])
  const questionTurns = useMemo(() => includeCurrentQuestionTurn(turns, sessionId, turnsQuery.data?.projection), [sessionId, turns, turnsQuery.data?.projection])
  const approvalTurns = useMemo(() => includeCurrentApprovalTurn(turns, sessionId, turnsQuery.data?.projection), [sessionId, turns, turnsQuery.data?.projection])
  const restoredSelectedJobId = sessionId ? selectedJobIdForTurn(turns, sessionId, selectedPreparationTurnId) : null
  const tasks = useMemo(() => (sessionId ? [...(tasksQuery.data?.tasks ?? []), ...extraTasks].filter(task => task.sessionId === sessionId) : []), [sessionId, tasksQuery.data, extraTasks])
  const lifecycleKey = String(timeline.lifecycleRevision)

  const { data: turnsData, refetch: refetchTurns } = turnsQuery
  const { data: tasksData, refetch: refetchTasks } = tasksQuery
  const { data: graphTasksData, refetch: refetchGraphTasks } = graphTasksQuery
  const turnsPage = turnsQuery.data?.page
  const tasksPage = tasksQuery.data?.page
  const hasMore = Boolean(turnsPage?.hasMore || tasksPage?.hasMore)

  const loadMore = useCallback(async () => {
    if (!sessionId || loadingMore || !hasMore) return
    const epoch = sessionEpochRef.current
    setLoadingMore(true)
    setLoadMoreError(null)
    try {
      const requests: Array<{ kind: 'turns' | 'tasks'; cursor: string }> = []
      if (turnsPage?.hasMore && turnsPage.nextCursor) requests.push({ kind: 'turns', cursor: turnsPage.nextCursor })
      if (tasksPage?.hasMore && tasksPage.nextCursor) requests.push({ kind: 'tasks', cursor: tasksPage.nextCursor })
      const responses = await Promise.all(requests.map(async request => {
        const query = new URLSearchParams({ limit: '100', cursor: request.cursor })
        const response = await fetch(`/api/agent/sessions/${encodedSessionId}/${request.kind}?${query}`)
        const body = await response.json().catch(() => null) as unknown
        if (!response.ok) throw new Error(`${request.kind} page failed (${response.status})`)
        return { kind: request.kind, body }
      }))
      if (epoch !== sessionEpochRef.current) return
      for (const response of responses) {
        if (response.kind === 'turns') {
          const body = response.body as TurnsResponse
          setExtraTurns(current => [...current, ...(body.turns ?? [])])
        } else {
          const body = response.body as TasksResponse
          setExtraTasks(current => [...current, ...(body.tasks ?? [])])
        }
      }
    } catch (reason) {
      if (epoch === sessionEpochRef.current) setLoadMoreError(reason instanceof Error ? reason.message : 'Could not load more supervisor records')
    } finally {
      if (epoch === sessionEpochRef.current) setLoadingMore(false)
    }
  }, [encodedSessionId, hasMore, loadingMore, sessionId, tasksPage?.hasMore, tasksPage?.nextCursor, turnsPage?.hasMore, turnsPage?.nextCursor])

  useEffect(() => {
    if (previousLifecycleKey.current === null) {
      previousLifecycleKey.current = lifecycleKey
      return
    }
    if (previousLifecycleKey.current === lifecycleKey) return
    previousLifecycleKey.current = lifecycleKey
    if (turnsData || tasksData || graphTasksData) {
      refetchTurns()
      refetchTasks()
      refetchGraphTasks()
    }
  }, [lifecycleKey, sessionId, tasksData, turnsData, graphTasksData, refetchGraphTasks, refetchTasks, refetchTurns])

  const nodes = useMemo(() => projectSupervisorTree({
    turns,
    items: timeline.items,
    tasks,
    expectedSessionId: sessionId,
    labels: { task: t('agent.tasks'), step: t('agent.step'), tool: t('agent.toolActor') },
  }), [sessionId, t, turns, timeline.items, tasks])
  const agendaTaskLabels = useMemo(() => new Map<string, CognitiveAgendaTaskLabel>(tasks.map(task => [task.id, {
    label: safeAgendaTaskLabel(task.role) || safeAgendaTaskLabel(task.taskType),
    root: !task.parentTaskId,
  }])), [tasks])
  const selectedNode = useMemo(() => flattenTaskTree(nodes).find(node => node.id === selectedId), [nodes, selectedId])
  const selectedWorker = selectedWorkerForNode(selectedNode, tasks)
  const selectedTurn = useMemo(() => selectedNode?.kind === 'turn' && selectedNode.id.startsWith('turn:')
    ? turns.find(turn => `turn:${turn.id}` === selectedNode.id) ?? null
    : null, [selectedNode, turns])
  const selectedItem = selectedNode?.itemId ? timeline.items.find(item => item.id === selectedNode.itemId) : undefined
  const loading = Boolean(sessionId && (timeline.restoring || turnsQuery.loading || tasksQuery.loading || graphTasksQuery.loading))
  const error = timeline.error ?? turnsQuery.error ?? tasksQuery.error ?? graphTasksQuery.error
  const refetchSupervisorRecords = useCallback(() => {
    refetchTurns()
    refetchTasks()
    refetchGraphTasks()
  }, [refetchGraphTasks, refetchTasks, refetchTurns])
  const draft = useMemo(() => {
    const graph = selectedTaskGraphIdentity(timeline.items, sessionId, selectedPreparationTurnId)
    return { graph, artifactRef: latestWriterArtifact(sessionId, graphTasksData?.tasks ?? [], graph) }
  }, [graphTasksData, selectedPreparationTurnId, sessionId, timeline.items])
  const reviewSourceTurnId = reviewedApplicationSourceTurnId({
    sessionId, sourceTurnId: timeline.sessionId === sessionId && !timeline.restoring ? selectedPreparationTurnId : null,
    graph: draft.graph, graphTasks: graphTasksData?.tasks ?? [], turns, tasks, items: timeline.items, selectedNodeId: selectedId, selectedNode,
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
      <AgentApprovalLedgerCard ledger={timeline.approvalLedger} sessionId={sessionId} turns={approvalTurns} onAccepted={refetchSupervisorRecords} selectionKey={selectedId ?? ''} />
      <AgentQuestionInputCard sessionId={sessionId} items={timeline.items} turns={questionTurns} onAccepted={refetchSupervisorRecords} selectionKey={selectedId ?? ''} />
      <SelectedJobPreparationCard sessionId={sessionId} restoredJobId={restoredSelectedJobId} onAccepted={handlePreparationAccepted} />
      <AgentSupervisorPlanView
        sessionId={sessionId} items={timeline.items} turns={turns} tasks={tasks} selectedNodeId={selectedId} selectedNode={selectedNode}
        currentGraphTasks={graphTasksQuery.data?.tasks ?? []} currentLedger={graphTasksQuery.data?.planLedger} currentDiscoveryShortlist={graphTasksQuery.data?.discoveryShortlist}
        currentPreparationTurnId={selectedPreparationTurnId} activeTurnProjection={turnsQuery.data?.projection} lifecycleRevision={timeline.lifecycleRevision}
        onPrepareBatch={request => startSelectedJobBatch(sessionId, request).then(result => {
          refetchSupervisorRecords()
          return result
        })}
        onReturnToCurrent={selectionControls.onReturnToCurrent} />
      <SelectedJobDraftArtifact sessionId={sessionId} artifactRef={draft.artifactRef} reviewSourceTurnId={reviewSourceTurnId}
        onReviewRequested={refetchSupervisorRecords} />
      {timeline.cognitiveAgenda && <CognitiveAgendaCard agenda={timeline.cognitiveAgenda} agendas={timeline.cognitiveAgendas} taskLabels={agendaTaskLabels} />}
      {!loading && !nodes.length && !error && <p style={messageStyle}>{t('agent.noTaskRecords')}</p>}
      {!!nodes.length && <TaskTreePanel nodes={nodes} selectedId={selectedId} showHeading={false} onSelect={selectionControls.onSelect} />}
      {hasMore && <button type="button" onClick={() => void loadMore()} disabled={loadingMore} style={loadMoreStyle}>
        {loadingMore ? t('agent.loadingMoreSupervisorRecords') : t('agent.loadMoreSupervisorRecords')}
      </button>}
      {loadMoreError && <p role="alert" style={{ ...messageStyle, color: 'var(--c-danger)' }}>{t('agent.loadMoreFailed')}</p>}
      <SelectedTaskDetailsPanel
        sessionId={sessionId} selectedNode={selectedNode} selectedWorker={selectedWorker} selectedTurn={selectedTurn}
        selectedItem={selectedItem} tasks={tasks} turns={turns} items={timeline.items} treeNodes={nodes}
        lifecycleRevision={timeline.lifecycleRevision} onSelectNode={selectionControls.onSelect}
        onReturnToCurrent={selectionControls.onReturnToCurrent} onAccepted={refetchSupervisorRecords} onConflict={refetchTasks}
      />
    </aside>
  )
}

function connectionLabel(connection: AgentTimelineSnapshot['connection'], t: (key: string) => string): string { return connection === 'connected' ? t('agent.connected') : connection === 'reconnecting' ? t('agent.reconnecting') : t('agent.loading') }

export function selectedWorkerForNode(selectedNode: TaskTreeNode | undefined, tasks: readonly ChildWorkerTask[]): ChildWorkerTask | null {
  return selectedNode?.kind === 'task' ? tasks.find(task => `task:${task.id}` === selectedNode.id) ?? null : null
}

function safeAgendaTaskLabel(value: string): string {
  const trimmed = value.trim()
  return /^[A-Za-z][A-Za-z /_-]{0,39}$/.test(trimmed) ? trimmed : ''
}

const messageStyle: React.CSSProperties = { margin: 0, color: 'var(--text-muted)', fontSize: 11, lineHeight: 1.45 }
const loadMoreStyle: React.CSSProperties = { border: '1px solid var(--border)', borderRadius: 7, padding: '7px 9px', background: 'var(--bg)', color: 'var(--primary)', cursor: 'pointer', font: 'inherit', fontSize: 10 }

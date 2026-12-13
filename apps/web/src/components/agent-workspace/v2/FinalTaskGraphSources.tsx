'use client'

import React from 'react'

import type { Lang } from '@/lib/i18n'
import {
  parseFinalTaskGraphSourceManifest,
  type TaskGraphSourceResultState,
  type TaskGraphSourceRole,
  type TaskGraphSourceRoleResultStatus,
  type TaskGraphSourceTaskStatus,
} from '@/lib/agent/session/final-task-graph-source-manifest'
import { parseObjectiveTailorFinalOutcomesFromContent } from '@/lib/agent/session/objective-tailor-final-content'
import { readObjectiveTailorSourceGroups } from '@/lib/agent/session/objective-tailor-source-groups'
import { taskGraphPlanLabel, type TaskGraphPlanLabelKey } from '@/lib/task-graph-plan-labels'
import { ObjectiveContributingJobs } from './ObjectiveContributingJobs'
import { ObjectiveSourceToolReceipts } from './ObjectiveSourceToolReceipts'
import { TaskGraphVerificationSummary } from './TaskGraphVerificationSummary'
import { SelectedJobDraftArtifact } from './SelectedJobDraftArtifact'
import { validArtifactRef, type DraftArtifactRef } from './draft-artifact-projection'
import { artifactViewerKey, parseFinalTaskGraphSourceDetailResponse, viewableSourceArtifactRef,
  type FinalTaskGraphSourceDetail } from './final-task-graph-source-viewer'

export { artifactViewerKey, parseFinalTaskGraphSourceDetailResponse, viewableSourceArtifactRef } from './final-task-graph-source-viewer'
export type { FinalTaskGraphSourceDetail } from './final-task-graph-source-viewer'

type RequestIdentity = Readonly<{ sessionId: string; finalItemId: string; sourceKey: string }>
type ArtifactViewerIdentity = RequestIdentity & Readonly<{ artifactRef: DraftArtifactRef }>
type RequestState = RequestIdentity & (Readonly<{ state: 'loading' | 'unavailable' }> | Readonly<{
  state: 'ready'; detail: FinalTaskGraphSourceDetail
}>)

export type ObjectiveTailorSourceGroup = 'discoveredJobs' | 'analyzedJobs'
export type ObjectiveTailorSourceGroupSelection = Readonly<{
  group: ObjectiveTailorSourceGroup
  sourceKeys: readonly string[]
  graphRevision: number
  requestId: number
}>

export function FinalTaskGraphSources({ content, sessionId, finalItemId, lang, navigationTargetId, sourceGroupSelection }: {
  readonly content: unknown
  readonly sessionId: string
  readonly finalItemId: string
  readonly lang: Lang
  readonly navigationTargetId?: string
  readonly sourceGroupSelection?: ObjectiveTailorSourceGroupSelection | null
}) {
  const contentRow = record(content)
  const manifest = parseFinalTaskGraphSourceManifest(contentRow?.taskGraphSources)
  const finalOutcomes = parseObjectiveTailorFinalOutcomesFromContent(content)
  const currentGroups = readObjectiveTailorSourceGroups(contentRow?.objectiveTailorSourceGroups, manifest, finalOutcomes)
  const disclosureId = React.useId()
  const sectionRef = React.useRef<HTMLElement | null>(null)
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)
  const [request, setRequest] = React.useState<RequestState | null>(null)

  React.useEffect(() => {
    if (!selectedKey) return
    const controller = new AbortController()
    const identity = { sessionId, finalItemId, sourceKey: selectedKey }
    setRequest({ ...identity, state: 'loading' })
    void loadFinalTaskGraphSourceDetail(identity, controller.signal).then(next => {
      if (next && !controller.signal.aborted) setRequest(next)
    })
    return () => controller.abort()
  }, [finalItemId, selectedKey, sessionId])

  const activeGroup = sourceGroupSelection && currentGroups
    && sourceGroupSelection.graphRevision === currentGroups.graphRevision
    && sourceGroupSelection.sourceKeys.length > 0
    && sameSourceKeys(sourceGroupSelection.sourceKeys, currentGroups.groups[sourceGroupSelection.group])
    ? sourceGroupSelection : null

  React.useEffect(() => {
    if (!sourceGroupSelection || !manifest || !activeGroup) return
    sectionRef.current?.focus()
  }, [activeGroup, manifest?.graphRevision, sourceGroupSelection?.requestId])

  React.useEffect(() => {
    if (activeGroup && selectedKey && !activeGroup.sourceKeys.includes(selectedKey)) setSelectedKey(null)
  }, [activeGroup?.requestId, selectedKey])

  if (!manifest) return null
  const label = (key: TaskGraphPlanLabelKey) => taskGraphPlanLabel(lang, key)
  const selected = manifest.sources.find(source => source.sourceKey === selectedKey)
  const activeRequest = selected && requestMatchesIdentity(request, { sessionId, finalItemId, sourceKey: selected.sourceKey }) ? request : null
  const selectedSourceKeys = new Set(activeGroup?.sourceKeys ?? [])
  const visibleSources = activeGroup ? manifest.sources.filter(source => selectedSourceKeys.has(source.sourceKey)) : manifest.sources
  const jobEvidenceExpectation = activeGroup ? objectiveJobEvidenceExpectation(finalOutcomes, activeGroup.group) : null
  const receiptSource = activeGroup && jobEvidenceExpectation && selected && activeGroup.sourceKeys.includes(selected.sourceKey)
    && selected.taskStatus === 'completed' && selected.resultState === 'valid' && isReceiptRole(selected.role) ? selected : null
  const readyDetail = activeRequest?.state === 'ready' ? activeRequest.detail : null
  const artifactRef = selected && readyDetail ? viewableSourceArtifactRef(manifest, selected, readyDetail) : null
  const viewerKey = selected && artifactRef ? artifactViewerKey({ sessionId, finalItemId, sourceKey: selected.sourceKey, artifactRef }) : undefined
  return <section aria-label={label('agent.taskGraph.sources.title')} data-agent-related-task-sources="true"
    data-objective-source-group-selection={activeGroup ? 'true' : undefined}
    data-objective-source-group={activeGroup?.group}
    ref={sectionRef} id={navigationTargetId} tabIndex={navigationTargetId || activeGroup ? -1 : undefined} style={sectionStyle}>
    <h3 style={headingStyle}>{label('agent.taskGraph.sources.title')}</h3>
    <p style={noteStyle}>{label('agent.taskGraph.sources.disclaimer')}</p>
    {activeGroup && jobEvidenceExpectation && <ObjectiveContributingJobs key={`${activeGroup.group}:${activeGroup.graphRevision}:${activeGroup.sourceKeys.join(',')}`}
      sessionId={sessionId} finalItemId={finalItemId} lang={lang} group={activeGroup.group} graphRevision={activeGroup.graphRevision}
      sourceKeys={activeGroup.sourceKeys} expectedCount={jobEvidenceExpectation.expectedCount}
      expectedCoverage={jobEvidenceExpectation.expectedCoverage} />}
    <ul style={listStyle}>{visibleSources.map(source => {
      const isSelected = selectedKey === source.sourceKey
      const isGroupMember = selectedSourceKeys.has(source.sourceKey)
      return <li key={source.nodeIndex} data-objective-source-group-member={isGroupMember ? 'true' : undefined}>
        <button type="button" aria-expanded={isSelected} aria-controls={`task-graph-source-detail-${disclosureId}-${source.nodeIndex}`}
          onClick={() => setSelectedKey(isSelected ? null : source.sourceKey)} style={buttonStyle}>
          {label(roleLabel(source.role))} · {label(statusLabel(source.taskStatus))} · {label(resultLabel(source.resultState))}
        </button>
        {isSelected && <div id={`task-graph-source-detail-${disclosureId}-${source.nodeIndex}`} data-task-graph-source-detail="true" aria-busy={activeRequest?.state === 'loading'}>
          {!activeRequest || activeRequest.state === 'loading'
            ? <p role="status">{label('agent.taskGraph.sources.loading')}</p>
            : activeRequest.state === 'ready'
              ? <SourceDetail detail={activeRequest.detail} lang={lang} canViewArtifact={artifactRef !== null}
                viewerKey={viewerKey} sessionId={sessionId} />
              : <p role="status">{label('agent.taskGraph.sources.unavailable')}</p>}
          {receiptSource && activeGroup && <ObjectiveSourceToolReceipts key={`${receiptSource.sourceKey}:${activeGroup.graphRevision}:${receiptSource.role}`}
            sessionId={sessionId} finalItemId={finalItemId} sourceKey={receiptSource.sourceKey} graphRevision={activeGroup.graphRevision}
            role={receiptSource.role as 'scout' | 'analyst'} lang={lang} />}
        </div>}
      </li>
    })}</ul>
  </section>
}

export async function loadFinalTaskGraphSourceDetail(identity: RequestIdentity, signal: AbortSignal,
  fetcher: typeof fetch = fetch): Promise<RequestState | null> {
  try {
    const response = await fetcher(finalTaskGraphSourceDetailUrl(identity.sessionId, identity.finalItemId, identity.sourceKey), { signal })
    if (!response.ok) throw new Error('unavailable')
    const body = await response.json()
    if (signal.aborted) return null
    const detail = parseFinalTaskGraphSourceDetailResponse(body)
    if (!detail) throw new Error('unavailable')
    return { ...identity, state: 'ready', detail }
  } catch {
    return signal.aborted ? null : { ...identity, state: 'unavailable' }
  }
}

export function requestMatchesIdentity(request: RequestState | null,
  identity: RequestIdentity): request is RequestState {
  return request?.sessionId === identity.sessionId && request.finalItemId === identity.finalItemId
    && request.sourceKey === identity.sourceKey
}

function SourceDetail({ detail, lang, canViewArtifact, viewerKey, sessionId }: {
  readonly detail: FinalTaskGraphSourceDetail
  readonly lang: Lang
  readonly canViewArtifact: boolean
  readonly viewerKey: string | undefined
  readonly sessionId: string
}) {
  const label = (key: TaskGraphPlanLabelKey) => taskGraphPlanLabel(lang, key)
  return <div style={detailStyle}>
    <p><strong>{label('agent.taskGraph.sources.goal')}:</strong> {detail.goal}</p>
    {detail.roleResultStatus && <p><strong>{label('agent.taskGraph.sources.result')}:</strong> {label(resultStatusLabel(detail.roleResultStatus))}</p>}
    <TaskGraphVerificationSummary node={detail.verification} lang={lang} />
    {canViewArtifact && viewerKey && validArtifactRef(detail.artifactRef) && <section data-cover-letter-version-access="true">
      <CoverLetterVersionDisclosure key={viewerKey} sessionId={sessionId} artifactRef={detail.artifactRef} lang={lang} />
    </section>}
  </div>
}

function CoverLetterVersionDisclosure({ sessionId, artifactRef, lang }: {
  readonly sessionId: string
  readonly artifactRef: DraftArtifactRef
  readonly lang: Lang
}) {
  const viewerId = React.useId()
  const [open, setOpen] = React.useState(false)
  return <>
    <button type="button" aria-expanded={open} aria-controls={viewerId} onClick={() => setOpen(current => !current)} style={buttonStyle}>
      {coverLetterVersionLabel(artifactRef.version, lang)}
    </button>
    <div id={viewerId}>
      {open && <SelectedJobDraftArtifact sessionId={sessionId} artifactRef={artifactRef} />}
    </div>
  </>
}

export function coverLetterVersionLabel(version: number, lang: Lang): string {
  return lang === 'zh' ? '查看求职信第 ' + version + ' 版' : 'View cover letter version ' + version
}

export function finalTaskGraphSourceDetailUrl(sessionId: string, finalItemId: string, sourceKey: string): string {
  return `/api/agent/sessions/${encodeURIComponent(sessionId)}/final-items/${encodeURIComponent(finalItemId)}/task-graph-sources/${encodeURIComponent(sourceKey)}`
}

function roleLabel(role: TaskGraphSourceRole): TaskGraphPlanLabelKey { return `agent.taskGraph.sources.role.${role}` }
function statusLabel(status: TaskGraphSourceTaskStatus): TaskGraphPlanLabelKey {
  return status === 'waiting_for_user' ? 'agent.taskGraph.status.waitingForUser' : `agent.taskGraph.status.${status}`
}
function resultLabel(state: TaskGraphSourceResultState): TaskGraphPlanLabelKey { return `agent.taskGraph.sources.resultState.${state}` }
function resultStatusLabel(status: TaskGraphSourceRoleResultStatus): TaskGraphPlanLabelKey { return `agent.taskGraph.sources.resultStatus.${status}` }
function isReceiptRole(role: TaskGraphSourceRole): role is 'scout' | 'analyst' { return role === 'scout' || role === 'analyst' }

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null } catch { return null }
}

function sameSourceKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((sourceKey, index) => sourceKey === right[index])
}

function objectiveJobEvidenceExpectation(outcome: ReturnType<typeof parseObjectiveTailorFinalOutcomesFromContent>,
  group: ObjectiveTailorSourceGroup): Readonly<{ expectedCount: number; expectedCoverage: 'complete' | 'partial' }> | null {
  if (!outcome || !('sourceCounts' in outcome)) return null
  const count = outcome.sourceCounts[group]
  return count.knownCount !== null && count.knownCount > 0 && (count.coverage === 'complete' || count.coverage === 'partial')
    ? { expectedCount: count.knownCount, expectedCoverage: count.coverage } : null
}

const sectionStyle: React.CSSProperties = { display: 'grid', gap: 6, marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border)', color: 'var(--text-muted)', fontSize: 11 }
const headingStyle: React.CSSProperties = { margin: 0, color: 'var(--text)', fontSize: 12 }
const noteStyle: React.CSSProperties = { margin: 0, lineHeight: 1.4 }
const listStyle: React.CSSProperties = { display: 'grid', gap: 4, margin: 0, paddingLeft: 18 }
const buttonStyle: React.CSSProperties = { border: 0, padding: 0, background: 'transparent', color: 'var(--primary)', textAlign: 'left', cursor: 'pointer', font: 'inherit' }
const detailStyle: React.CSSProperties = { display: 'grid', gap: 4, padding: '6px 0', color: 'var(--text)', overflowWrap: 'anywhere' }

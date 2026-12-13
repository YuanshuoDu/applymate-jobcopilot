import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { projectPlanLedger, projectTaskGraphVerificationSummary, TASK_GRAPH_SCHEMA_VERSION } from '@jobcopilot/agent-protocol'
import { describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/lib/i18n'
import { decoratePlanLedgerRepairTargets, redactTaskGraphTimelineContent, WORKBENCH_TASK_GRAPH_READ_OPTIONS } from '@/lib/task-graph-repair-display'
import { TaskGraphPlanPanel, runVerifiedShortlistBatchAction } from './TaskGraphPlanPanel'
import { projectCurrentTaskGraph } from './task-graph-plan'
import { selectedTaskGraphIdentity } from './task-graph-plan-query'
import type { TimelineItem } from './timeline-reducer'
import type { SupervisorTaskSummary } from './task-tree-projection'

function item(content: unknown, updatedAt = '2026-09-23T12:00:00.000Z', revision = 3, taskId = 'root-task', id = 'task-graph-1', turnId = 'turn-1'): TimelineItem {
  return {
    schemaVersion: 'agent-harness.v2', id, sessionId: 'session-1', turnId, stepId: null, taskId,
    type: 'task_graph', status: 'streaming', phase: 'commentary', revision, content,
    startedAt: null, completedAt: null, createdAt: updatedAt, updatedAt, source: 'replay', sequence: null,
  }
}

const tasks: SupervisorTaskSummary[] = [{
  id: 'root-task', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-task', role: 'orchestrator', taskType: 'root', status: 'running', goal: 'Root plan goal from task record', hasResult: false,
}, {
  // Model an untrusted runtime row; the safe DTO intentionally omits raw results.
  ...({
    id: 'task-a', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-task', role: 'researcher', taskType: 'scout', status: 'queued', goal: 'Scoped goal from task record', hasResult: true,
    result: 'PRIVATE_RAW_RESULT_PAYLOAD',
  } as unknown as SupervisorTaskSummary & { readonly result: unknown }),
}]

type RepairReadinessFixtureOptions = {
  repairStatus?: 'queued' | 'running' | 'completed'
  downstreamStatus?: 'waiting' | 'queued' | 'completed'
  receipt?: 'exact' | 'foreign'
  omitTargetVerification?: boolean
  extra?: 'blocker' | 'transitive_blocker' | 'unknown' | 'pending' | 'duplicate_repair'
  graphKind?: 'typed' | 'legacy' | 'foreign_repair' | 'partial_repair' | 'multi_check_repair' | 'location'
}

function repairReadinessFixture({
  repairStatus = 'queued', downstreamStatus = 'waiting', receipt, omitTargetVerification = false, extra, graphKind = 'typed',
}: RepairReadinessFixtureOptions = {}) {
  const location = graphKind === 'location'
  const extraCriterion = { id: 'evidence-count', check: { kind: 'evidence_count_gte', minimum: 1 } }
  const criteria = location
    ? [{ id: 'candidate-location', check: { kind: 'candidate_location_in', locations: ['dublin'] } }]
    : [{ id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 2 } },
      ...(graphKind === 'multi_check_repair' ? [extraCriterion] : [])]
  const verification = { schemaVersion: location ? 'agent-harness.v2.task-graph-verification.v2' : 'agent-harness.v2.task-graph-verification.v1',
    role: 'scout', criteria }
  const scout = {
    key: 'scout', templateId: 'scout', goal: 'Find candidate jobs', successCriteria: ['Find two candidates'],
    dependsOn: [], depth: 1, taskId: 'failed-scout-task',
  }
  const repair = {
    ...scout, key: 'repair', taskId: 'repair-scout-task', goal: 'Repeat the Scout check', verification, verificationDisposition: 'typed',
    repairOf: { graphRootTaskId: graphKind === 'foreign_repair' ? 'foreign-root' : 'root-task', nodeKey: scout.key,
      taskId: scout.taskId, criterionIds: criteria.map(criterion => criterion.id) },
  }
  const other = { ...scout, key: 'other', taskId: 'other-task', goal: 'Check the other inputs' }
  const middle = { ...other, key: 'middle', taskId: 'middle-task', goal: 'Process the other inputs', dependsOn: [other.key], depth: 2 }
  const otherDependency = extra === 'transitive_blocker' ? middle.key : extra && extra !== 'duplicate_repair' ? other.key : null
  const downstream = {
    ...scout, key: 'downstream', templateId: 'analyst', taskId: 'downstream-task', goal: 'Analyze verified candidates',
    dependsOn: otherDependency ? [scout.key, otherDependency] : [scout.key], depth: extra === 'transitive_blocker' ? 3 : 2,
  }
  const targetCriteria = graphKind === 'partial_repair' ? [...criteria, extraCriterion] : criteria
  const graph = { schemaVersion: TASK_GRAPH_SCHEMA_VERSION, nodes: [
    graphKind === 'legacy' ? scout : { ...scout, verification: { ...verification, criteria: targetCriteria }, verificationDisposition: 'typed' },
    downstream,
    ...(graphKind === 'legacy' ? [] : [repair]),
    ...(otherDependency ? [other] : []),
    ...(extra === 'transitive_blocker' ? [middle] : []),
    ...(extra === 'duplicate_repair' ? [{ ...repair, key: 'second-repair', taskId: 'second-repair-task' }] : []),
  ] }
  const makeTask = (node: Pick<typeof scout, 'taskId' | 'goal' | 'templateId'>, status: SupervisorTaskSummary['status']): SupervisorTaskSummary =>
    ({ ...tasks[0]!, id: node.taskId, goal: node.goal, role: node.templateId, taskType: node.templateId, status })
  const ownedTasks = [tasks[0]!, makeTask(scout, 'failed'), makeTask(downstream, downstreamStatus),
    ...(graphKind === 'legacy' ? [] : [makeTask(repair, repairStatus)]),
    ...(otherDependency && extra !== 'unknown' ? [makeTask(other, extra === 'pending' ? 'running' : 'cancelled')] : []),
    ...(extra === 'transitive_blocker' ? [makeTask(middle, 'waiting')] : []),
    ...(extra === 'duplicate_repair' ? [makeTask({ ...repair, taskId: 'second-repair-task' }, 'running')] : []),
  ]
  const verifierVersion = 'agent-harness.v2.task-graph-verifier.v1'
  const evidenceDigest = 'a'.repeat(64)
  const result = (status: 'passed' | 'failed', checks: readonly { id: string }[]) => {
    const reasonCode = status === 'passed' ? 'criteria_met' : 'criterion_not_met'
    return { finalItemId: null, finalText: 'PRIVATE_REPAIR_FIXTURE_RESULT', status: status === 'passed' ? 'completed' : 'failed',
      stepCount: 1, toolCallCount: 1, structuredResult: {},
      taskGraphVerificationReport: { verifierVersion, status, reasonCode, evidenceDigest, resultDigest: 'b'.repeat(64),
        criteria: checks.map(check => ({ criterionId: check.id, status, reasonCode })) } }
  }
  const scopedRows = ownedTasks.map(task => ({
    ...task, attemptCount: 1,
    failureReason: task.id === scout.taskId ? 'task_graph_verification_failed' : null,
    result: task.id === scout.taskId && !omitTargetVerification ? result('failed', targetCriteria) : task.id === repair.taskId && repairStatus === 'completed' ? {
      ...result('passed', criteria),
      ...(receipt ? { taskGraphRepairReceipt: {
        schemaVersion: 'agent-harness.v2.task-graph-repair-receipt.v1', graphRootTaskId: 'root-task',
        targetNodeKey: scout.key, targetTaskId: receipt === 'exact' ? scout.taskId : 'foreign-scout-task',
        repairNodeKey: repair.key, repairTaskId: repair.taskId, criterionIds: criteria.map(criterion => criterion.id),
        verifierVersion, evidenceDigest,
      } } : {}),
    } : null,
  }))
  const graphItems = [item(redactTaskGraphTimelineContent('task_graph', graph, value => value))]
  const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
  const workbench = location ? WORKBENCH_TASK_GRAPH_READ_OPTIONS : undefined
  const base = projectPlanLedger({ ...identity, graph, tasks: ownedTasks }, workbench)
  if (!base) throw new Error('repair readiness fixture has no Plan Ledger')
  const projection = decoratePlanLedgerRepairTargets(base, graph, identity.rootTaskId, workbench)
  const verificationSummary = projectTaskGraphVerificationSummary({ ...identity, graph, tasks: scopedRows }, base,
    { workbench, displayVersion: location ? 2 : 1 })
  return { graphItems, ownedTasks, ledger: { identity, projection, verificationSummary } }
}

function renderRepairReadiness(
  fixture: ReturnType<typeof repairReadinessFixture>,
  ledger: unknown = fixture.ledger,
  source: TimelineItem['source'] = 'replay',
) {
  return renderToStaticMarkup(<TaskGraphPlanPanel sessionId="session-1"
    items={fixture.graphItems.map(value => ({ ...value, source }))} tasks={fixture.ownedTasks} ledger={ledger} />)
}

function downstreamReadiness(html: string): string {
  const downstream = html.slice(html.indexOf('Analyze verified candidates'))
  const readiness = downstream.match(/<span>Readiness:<\/span> ([^<]+)<\/div>/)?.[1]
  if (!readiness) throw new Error('rendered downstream readiness missing')
  return readiness
}

describe('TaskGraphPlanPanel', () => {
  it.each(['queued', 'running'] as const)('shows exact %s repair waits on fresh and replayed copies of the same ledger', (repairStatus) => {
    const fixture = repairReadinessFixture({ repairStatus })
    expect(fixture.ledger.verificationSummary?.nodes[0]?.status).toBe('failed')
    expect(fixture.ledger.projection.nodes.find(node => node.key === 'downstream')?.readiness).toBe('blocked_dependency')

    const fresh = renderRepairReadiness(fixture, fixture.ledger, 'durable')
    const beforeReadback = renderRepairReadiness(fixture, null)
    const replay = renderRepairReadiness(fixture, JSON.parse(JSON.stringify(fixture.ledger)))
    expect(downstreamReadiness(fresh)).toBe('Waiting for repair')
    expect(downstreamReadiness(beforeReadback)).toBe('Blocked by a dependency')
    expect(downstreamReadiness(replay)).toBe('Waiting for repair')
    for (const html of [fresh, replay]) {
      expect(html).toContain('data-task-graph-repair-attention="true"')
      expect(html).toContain('Verification: Failed')
      expect(html).toContain('Find candidate jobs — Failed')
      expect(html).not.toMatch(/PRIVATE_REPAIR_FIXTURE_RESULT|candidate-count|failed-scout-task|taskGraphRepairReceipt/)
    }
  })

  it('shows the same repair wait for a current v2 Scout location check without exposing location inputs', () => {
    const fixture = repairReadinessFixture({ graphKind: 'location' })
    expect(fixture.ledger.verificationSummary?.nodes[0]).toMatchObject({
      status: 'failed', checks: [expect.objectContaining({ kind: 'candidate_location_in', status: 'failed' })],
    })
    const html = renderRepairReadiness(fixture)
    expect(downstreamReadiness(html)).toBe('Waiting for repair')
    expect(html).not.toMatch(/dublin|candidate-location|&quot;locations&quot;/i)
  })

  it('retains the plain blocker for wrong plan identity or missing, stale and invalid repair evidence', () => {
    const fixture = repairReadinessFixture()
    const { identity, projection, verificationSummary } = fixture.ledger
    const cases = [
      { ...fixture.ledger, identity: { ...identity, rootTaskId: 'other-root' } },
      { ...fixture.ledger, identity: { ...identity, turnId: 'other-turn' } },
      { ...fixture.ledger, identity: { ...identity, graphItemId: 'other-item' } },
      { ...fixture.ledger, identity: { ...identity, revision: 2 }, projection: { ...projection, revision: 2 } },
      { identity, projection },
      { identity, projection, verificationSummary: { ...verificationSummary, unexpected: true } },
      { identity, projection, verificationSummary, extra: true },
    ]
    for (const ledger of cases) expect(downstreamReadiness(renderRepairReadiness(fixture, ledger))).toBe('Blocked by a dependency')
    for (const graphKind of ['legacy', 'foreign_repair', 'partial_repair'] as const) {
      expect(downstreamReadiness(renderRepairReadiness(repairReadinessFixture({ graphKind })))).toBe('Blocked by a dependency')
    }
  })

  it.each(['blocker', 'transitive_blocker', 'unknown', 'duplicate_repair'] as const)(
    'preserves blocking with a %s in the current graph', (extra) => {
      const fixture = repairReadinessFixture({ extra })
      expect(downstreamReadiness(renderRepairReadiness(fixture))).toBe('Blocked by a dependency')
    },
  )

  it.each([undefined, 'foreign'] as const)('reports unavailable proof when the repair completes with a %s receipt', (receipt) => {
    const fixture = repairReadinessFixture({ repairStatus: 'completed', downstreamStatus: 'queued', receipt })
    expect(fixture.ledger.verificationSummary?.nodes[2]).toEqual({ status: 'unavailable' })
    const html = renderRepairReadiness(fixture)
    expect(downstreamReadiness(html)).toBe('Blocked by a dependency · Repair verification evidence unavailable')
    expect(html).toContain('data-task-graph-repair-attention="true"')
    expect(html).toContain('Find candidate jobs — Failed')
  })

  it('shows release only for a queued downstream task with the exact current repair proof and no remaining blocker', () => {
    const scenario = { repairStatus: 'completed', receipt: 'exact' } as const
    const fixture = repairReadinessFixture({ ...scenario, downstreamStatus: 'queued' })
    expect(fixture.ledger.verificationSummary?.nodes[2]?.status).toBe('passed')
    const html = renderRepairReadiness(fixture)
    expect(downstreamReadiness(html)).toBe('Ready to start')
    expect(html).toContain('Find candidate jobs — Failed')
    expect(html).toContain('Verification: Failed')
    expect(html).not.toMatch(/taskGraphRepairReceipt|repair-scout-task|PRIVATE_REPAIR_FIXTURE_RESULT/)

    const waiting = repairReadinessFixture(scenario)
    expect(downstreamReadiness(renderRepairReadiness(waiting))).toBe('Waiting for dependencies')
    const pending = repairReadinessFixture({ ...scenario, downstreamStatus: 'queued', extra: 'pending' })
    expect(downstreamReadiness(renderRepairReadiness(pending))).toBe('Waiting for dependencies')
    const blocked = repairReadinessFixture({ ...scenario, downstreamStatus: 'queued', extra: 'blocker' })
    expect(downstreamReadiness(renderRepairReadiness(blocked))).toBe('Blocked by a dependency')
    const completed = repairReadinessFixture({ ...scenario, downstreamStatus: 'completed' })
    expect(downstreamReadiness(renderRepairReadiness(completed))).toBe('Finished')
  })

  it('clears only the completed repair hint when restoring the owner ledger', () => {
    const fixture = repairReadinessFixture({
      repairStatus: 'completed', receipt: 'exact', downstreamStatus: 'queued', graphKind: 'partial_repair',
    })
    expect(fixture.ledger.verificationSummary?.nodes[0]).toMatchObject({ status: 'failed', failedCount: 2 })
    expect(fixture.ledger.verificationSummary?.nodes[2]).toMatchObject({ status: 'passed', passedCount: 1 })

    const html = renderRepairReadiness(fixture, JSON.parse(JSON.stringify(fixture.ledger)))
    expect(html).toContain('Repair attempt for Find candidate jobs')
    expect(html).toContain('Verification: Passed')
    expect(html).toContain('Verification: Failed')
    expect(html).toContain('At least this many evidence items: 1')
    expect(html).not.toContain('data-task-graph-repair-attention')
    expect(html).not.toContain('data-task-graph-verification-readback="unavailable"')
    expect(downstreamReadiness(html)).toBe('Blocked by a dependency')
  })

  it('keeps restored attention for a partial or mismatched summary for the selected repair', () => {
    const fixture = repairReadinessFixture({ repairStatus: 'completed', receipt: 'exact', graphKind: 'multi_check_repair' })
    const summary = fixture.ledger.verificationSummary
    const proof = summary?.nodes[2]
    if (!summary || proof?.status !== 'passed') throw new Error('Expected the owner projection to verify the repair')
    expect(proof.checks).toHaveLength(2)

    const partial = { ...proof, checks: proof.checks.slice(0, 1), totalCount: 1, passedCount: 1 }
    const mismatched = { ...proof, checks: [{ kind: 'candidate_count_gte', minimum: 3, status: 'passed' }, ...proof.checks.slice(1)] }
    for (const candidate of [partial, mismatched]) {
      const ledger = { ...fixture.ledger, verificationSummary: { ...summary,
        nodes: summary.nodes.map((node, index) => index === 2 ? candidate : node) } }
      const html = renderRepairReadiness(fixture, ledger)
      expect(html).toContain('data-task-graph-repair-attention="true"')
      expect(downstreamReadiness(html)).toBe('Blocked by a dependency · Repair verification evidence unavailable')
    }
  })

  it('keeps the matched repair visible for attention when the owner read loses its target proof', () => {
    const fixture = repairReadinessFixture({ repairStatus: 'completed', receipt: 'exact', omitTargetVerification: true })
    const { verificationSummary, ...ledgerWithoutSummary } = fixture.ledger
    expect(verificationSummary?.nodes[0]).toEqual({ status: 'unavailable' })
    expect(fixture.ledger.projection.nodes[2]).toMatchObject({ repairTargetNodeIndex: 0, repairTargetCheckIndexes: [0] })
    for (const ledger of [fixture.ledger, ledgerWithoutSummary]) {
      const html = renderRepairReadiness(fixture, JSON.parse(JSON.stringify(ledger)))
      const repairCard = html.slice(html.indexOf('Repeat the Scout check'))
      expect(repairCard).toContain('data-task-graph-repair-attention="true"')
      expect(html).toContain('Find candidate jobs — Failed')
      expect(downstreamReadiness(html)).toBe('Blocked by a dependency · Repair verification evidence unavailable')
    }
  })

  it('shows neutral verification when the only owner response has a stale revision', () => {
    const current = repairReadinessFixture({ repairStatus: 'running' })
    const previous = repairReadinessFixture({ repairStatus: 'completed', receipt: 'exact' }).ledger
    expect(previous.verificationSummary?.nodes[2]).toMatchObject({ status: 'passed' })
    const revision = current.ledger.identity.revision - 1
    const stale = { ...previous, identity: { ...previous.identity, revision }, projection: { ...previous.projection, revision } }
    const html = renderRepairReadiness(current, stale)
    expect(html).toContain('data-task-graph-verification-readback="unavailable"')
    expect(html).toContain('Verification · Unavailable')
    expect(html).toContain('Find candidate jobs — Failed')
    expect(html).not.toContain('data-task-graph-repair-attention')
    expect(html).not.toContain('Verification: Passed')
    expect(downstreamReadiness(html)).toBe('Blocked by a dependency')
  })

  it('keeps verification unavailable for a previous Turn’s passing repair at the same revision', () => {
    const previous = repairReadinessFixture({ repairStatus: 'completed', receipt: 'exact' })
    expect(previous.ledger.verificationSummary?.nodes[2]).toMatchObject({ status: 'passed' })
    const current = item({ schemaVersion: TASK_GRAPH_SCHEMA_VERSION, nodes: [
      { key: 'current-scout', templateId: 'scout', goal: 'Find fresh Objective candidates', successCriteria: ['Return current evidence'],
        dependsOn: [], depth: 1, taskId: 'current-scout-task' },
    ] }, '2026-10-02T12:00:00.000Z', previous.ledger.identity.revision, 'current-root', 'current-graph', 'current-turn')
    const html = renderToStaticMarkup(<TaskGraphPlanPanel sessionId="session-1" items={[...previous.graphItems, current]}
      tasks={previous.ownedTasks} selectedPreparationTurnId="current-turn" ledger={previous.ledger} />)
    expect(html).toContain('Find fresh Objective candidates')
    expect(html).toContain('data-task-graph-verification-readback="unavailable"')
    expect(html).not.toContain('Repeat the Scout check')
    expect(html).not.toContain('Verification: Passed')
  })

  it('ignores a prior revision’s passing repair and shows attention from the current owner read', () => {
    const current = repairReadinessFixture({ repairStatus: 'running' })
    const previous = repairReadinessFixture({ repairStatus: 'completed', receipt: 'exact' }).ledger
    const revision = current.ledger.identity.revision - 1
    const stale = { ...previous, identity: { ...previous.identity, revision }, projection: { ...previous.projection, revision } }
    const fallback = renderRepairReadiness(current, stale)
    expect(fallback).not.toContain('Verification: Passed')
    expect(downstreamReadiness(fallback)).toBe('Blocked by a dependency')
    const html = renderRepairReadiness(current)
    expect(html).toContain('data-task-graph-repair-attention="true"')
    expect(downstreamReadiness(html)).toBe('Waiting for repair')
  })

  it('enables preparation only for the exact current verified shortlist and a supplied command', () => {
    const graphItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
        { key: 'scout', templateId: 'scout', goal: 'Find candidates', successCriteria: ['Verify roles'], dependsOn: [], depth: 1, taskId: 'task-a' },
      ] }, '2026-10-02T12:00:00.000Z', 4, 'root-task', 'graph-batch-source', 'turn-1')]
    const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
    const shortlist = { identity, result: { schemaVersion: 1, status: 'completed', items: [
      { jobId: 'job-a', score: 9, evidenceIds: ['read:job:job-a'] },
      { jobId: 'job-b', score: 8, evidenceIds: ['read:job:job-b'] },
    ], failures: [] } }
    const props = { sessionId: 'session-1', items: graphItems, tasks, discoveryShortlist: shortlist }
    const readonlyHtml = renderToStaticMarkup(<TaskGraphPlanPanel {...props} />)
    const enabledHtml = renderToStaticMarkup(<TaskGraphPlanPanel {...props} onPrepareBatch={async () => ({ turnId: 'batch-turn-1', disposition: 'started' })} />)
    const staleHtml = renderToStaticMarkup(<TaskGraphPlanPanel {...props} discoveryShortlist={{
      ...shortlist, identity: { ...identity, revision: identity.revision - 1 },
    }} onPrepareBatch={async () => ({ turnId: 'batch-turn-1', disposition: 'started' })} />)

    expect(readonlyHtml).toContain('job-a')
    expect(readonlyHtml).not.toContain('data-verified-shortlist-controls')
    expect(enabledHtml).toContain('data-verified-shortlist-controls="true"')
    expect(staleHtml).not.toContain('data-verified-shortlist-controls')
  })

  it('focuses only a valid exact server Turn and ignores a response after the selection changes', async () => {
    const graphItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
        { key: 'scout', templateId: 'scout', goal: 'Find candidates', successCriteria: ['Verify roles'], dependsOn: [], depth: 1, taskId: 'task-a' },
      ] }, '2026-10-02T12:00:00.000Z', 4, 'root-task', 'graph-batch-source', 'turn-1')]
    const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
    const request = { source: {
      sessionId: identity.sessionId, sourceTurnId: identity.turnId, rootTaskId: identity.rootTaskId,
      graphItemId: identity.graphItemId, graphRevision: identity.revision,
    }, selectedJobIds: ['job-a', 'job-b'] }
    const start = vi.fn(async () => ({ turnId: 'batch-turn-7', disposition: 'duplicate' as const }))
    const onStarted = vi.fn()
    await runVerifiedShortlistBatchAction(identity, request, start, () => true, onStarted)
    expect(onStarted).toHaveBeenCalledExactlyOnceWith('batch-turn-7')

    let release: ((value: { turnId: string; disposition: 'started' }) => void) | undefined
    const delayedStart = () => new Promise<{ turnId: string; disposition: 'started' }>(resolve => { release = resolve })
    let isCurrent = true
    const staleFocus = vi.fn()
    const pending = runVerifiedShortlistBatchAction(identity, request, delayedStart, () => isCurrent, staleFocus)
    isCurrent = false
    release?.({ turnId: 'batch-turn-stale', disposition: 'started' })
    await pending
    expect(staleFocus).not.toHaveBeenCalled()

    const changedSource = { ...request, source: { ...request.source, graphRevision: request.source.graphRevision + 1 } }
    await expect(runVerifiedShortlistBatchAction(identity, changedSource, start, () => true, onStarted))
      .rejects.toThrow('verified_shortlist_identity_changed')
    expect(start).toHaveBeenCalledTimes(1)
    await expect(runVerifiedShortlistBatchAction(identity, request, async () => ({ turnId: 'bad/id', disposition: 'started' }), () => true))
      .rejects.toThrow('selected_job_batch_receipt_invalid')
  })

  it('shows criteria from the identity-matched graph snapshot as escaped text only', () => {
    const graphItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'scout', templateId: 'scout', goal: 'Find evidence', successCriteria: ['Collect <script>public evidence</script>'], dependsOn: [], depth: 1, taskId: 'task-a' },
      { key: 'analyst', templateId: 'analyst', goal: 'Assess evidence', successCriteria: ['Compare the sources'], dependsOn: ['scout'], depth: 2, taskId: 'task-b' },
    ] })]
    const ownedTasks = [...tasks, { ...tasks[1]!, id: 'task-b', goal: 'Assess evidence', taskType: 'analyst' }]
    const projection = projectCurrentTaskGraph(graphItems, ownedTasks, 'session-1')!
    const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
    const panel = (ledger?: unknown) => <TaskGraphPlanPanel sessionId="session-1" items={graphItems} tasks={ownedTasks} ledger={ledger} />
    const accepted = renderToStaticMarkup(panel({ identity, projection }))

    expect(accepted.match(/data-task-graph-success-criteria="true"/g)).toHaveLength(2)
    expect(accepted).toContain('aria-label="Success criteria"')
    expect(accepted).toContain('<strong>Success criteria</strong>')
    expect(accepted).toContain('Collect &lt;script&gt;public evidence&lt;/script&gt;')
    expect(accepted).toContain('Compare the sources')
    expect(accepted).not.toContain('<script>')
    expect(accepted.indexOf('Status: Queued')).toBeLessThan(accepted.indexOf('data-task-graph-success-criteria'))
    expect(accepted.indexOf('Dependencies:')).toBeLessThan(accepted.indexOf('data-task-graph-success-criteria'))
    expect(renderToStaticMarkup(panel())).not.toContain('data-task-graph-success-criteria')
    const wrongKeys = { ...projection, nodes: [{ ...projection.nodes[0]!, key: 'foreign-node' }, projection.nodes[1]!] }
    expect(renderToStaticMarkup(panel({ identity, projection: wrongKeys }))).not.toContain('data-task-graph-success-criteria')
    expect(renderToStaticMarkup(panel({ identity: { ...identity, turnId: 'older-turn' }, projection })))
      .not.toContain('data-task-graph-success-criteria')

    vi.stubGlobal('window', {})
    vi.stubGlobal('localStorage', { getItem: () => 'zh' })
    try {
      const chinese = renderToStaticMarkup(<I18nProvider>{panel({ identity, projection })}</I18nProvider>)
      expect(chinese).toContain('aria-label="验收标准"')
      expect(chinese).toContain('<strong>验收标准</strong>')
    } finally { vi.unstubAllGlobals() }
  })

  it('renders the latest native graph from owned task state without exposing private metadata or implying pass', () => {
    const metadata = {
      schemaVersion: 'agent-harness.v2.task-graph.native-delegation.v1', operationKind: 'spawn',
      operationId: 'native-operation-1', requestFingerprint: 'a'.repeat(64), callerTaskId: 'root-task',
      role: 'auditor', taskType: 'audit', contextDigest: 'b'.repeat(64), contextBytes: 12,
    }
    const source = {
      taskId: 'legacy-source', rootTaskId: 'root-task', parentTaskId: null, turnId: 'turn-1',
      role: 'auditor', taskType: 'audit', status: 'failed', attemptCount: 1,
      resultDigest: 'd'.repeat(64), graphNodeKey: null, origin: 'native_legacy',
    }
    const nativeItem = item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'native-spawn', templateId: 'native', goal: 'PRIVATE_SNAPSHOT_GOAL', successCriteria: [], dependsOn: [], depth: 1,
        taskId: 'native-child-1', verificationDisposition: 'legacy_unverified', nativeDelegation: metadata },
      { key: 'native-followup', templateId: 'native', goal: 'PRIVATE_FOLLOWUP_GOAL', successCriteria: [], dependsOn: [], depth: 1,
        taskId: 'native-child-2', verificationDisposition: 'legacy_unverified',
        nativeDelegation: { ...metadata, operationKind: 'followup', operationId: 'native-operation-2', source } },
    ] }, '2026-09-23T12:00:00.000Z', 7)
    const ownedTasks: SupervisorTaskSummary[] = [
      { ...tasks[0]!, goal: 'Native plan' },
      { ...tasks[1]!, id: 'native-child-1', role: 'auditor', taskType: 'audit', goal: 'Completed native work', status: 'completed', hasResult: true },
      { ...tasks[1]!, id: 'native-child-2', role: 'auditor', taskType: 'audit', goal: 'Failed native followup', status: 'failed', hasResult: true },
    ]
    const html = renderToStaticMarkup(<TaskGraphPlanPanel sessionId="session-1" items={[nativeItem]} tasks={ownedTasks} />)

    expect(html).toContain('aria-label="Current plan"')
    expect(html).toContain('Completed native work')
    expect(html).toContain('Failed native followup')
    expect(html).toContain('Completed')
    expect(html).toContain('Failed')
    expect(html).not.toMatch(/nativeDelegation|native-operation|requestFingerprint|contextDigest|resultDigest|PRIVATE_/)
    expect(html).not.toMatch(/Passed|Semantic pass/i)
  })

  it('shows only a same-identity server repair target in localized escaped text', () => {
    const targetGoal = '<script>safe()</script>'
    const verification = { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout', criteria: [
      { id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 1 } },
    ] }
    const graphItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'source', templateId: 'scout', goal: targetGoal, successCriteria: ['Find a public job'], dependsOn: [], depth: 1, taskId: 'target-task', verification, verificationDisposition: 'typed' },
      { key: 'repair', templateId: 'scout', goal: 'Retry the search', successCriteria: ['Find a public job'], dependsOn: [], depth: 1, taskId: 'repair-task', verification, verificationDisposition: 'typed',
        repairOf: { graphRootTaskId: 'root-task', nodeKey: 'source', taskId: 'target-task', criterionIds: ['candidate-count'] } },
    ] })]
    const ownedTasks: SupervisorTaskSummary[] = [
      { ...tasks[0]!, goal: 'Root plan' },
      { ...tasks[1]!, id: 'target-task', goal: targetGoal, role: 'scout', taskType: 'scout' },
      { ...tasks[1]!, id: 'repair-task', goal: 'Retry the search', role: 'scout', taskType: 'scout' },
    ]
    const baseProjection = projectCurrentTaskGraph(graphItems, ownedTasks, 'session-1')!
    const projection = { ...baseProjection, nodes: baseProjection.nodes.map(node => node.key === 'repair'
      ? { ...node, repairTargetGoal: targetGoal } : node) }
    const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
    const panel = (ledger?: unknown) => <TaskGraphPlanPanel sessionId="session-1" items={graphItems} tasks={ownedTasks} ledger={ledger} />
    const accepted = renderToStaticMarkup(panel({ identity, projection }))
    expect(accepted).toContain(`Repair attempt for &lt;script&gt;safe()&lt;/script&gt;`)
    expect(accepted.match(/data-task-graph-repair-target="true"/g)).toHaveLength(1)
    expect(accepted).not.toContain('<script>')
    expect(accepted).not.toMatch(/Passed|Fixed|Approved/i)
    expect(accepted).not.toMatch(/repairOf|target-task|repair-task/)

    const oldPayload = renderToStaticMarkup(panel({ identity, projection: baseProjection }))
    const timelineOnly = renderToStaticMarkup(panel())
    expect(oldPayload).not.toContain('data-task-graph-repair-target')
    expect(timelineOnly).not.toContain('data-task-graph-repair-target')
    expect(timelineOnly).toContain('Retry the search')

    const mismatchedResponses = [
      { identity: { ...identity, sessionId: 'session-2' }, projection: { ...projection, sessionId: 'session-2' } },
      { identity: { ...identity, graphItemId: 'foreign-graph' }, projection },
      { identity: { ...identity, turnId: 'turn-old' }, projection },
      { identity: { ...identity, rootTaskId: 'foreign-root' }, projection },
      { identity: { ...identity, revision: 2 }, projection: { ...projection, revision: 2 } },
    ]
    for (const response of mismatchedResponses) {
      const html = renderToStaticMarkup(panel(response))
      expect(html).not.toContain('data-task-graph-repair-target')
    }

    vi.stubGlobal('window', {})
    vi.stubGlobal('localStorage', { getItem: () => 'zh' })
    try {
      const chinese = renderToStaticMarkup(<I18nProvider>{panel({ identity, projection })}</I18nProvider>)
      expect(chinese).toContain(`修复尝试： &lt;script&gt;safe()&lt;/script&gt;`)
    } finally { vi.unstubAllGlobals() }
  })

  it('shows only failed or unverified checks from an indexed target in the current ledger', () => {
    const failedVerification = { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout', criteria: [
      { id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 2 } },
      { id: 'evidence-count', check: { kind: 'evidence_count_gte', minimum: 7 } },
    ] }
    const repairFailedVerification = { ...failedVerification, criteria: [failedVerification.criteria[0]] }
    const unverifiedVerification = { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'analyst', criteria: [
      { id: 'finding-count', check: { kind: 'finding_count_gte', minimum: 1 } },
      { id: 'evidence-count', check: { kind: 'evidence_count_gte', minimum: 8 } },
    ] }
    const repairUnverifiedVerification = { ...unverifiedVerification, criteria: [unverifiedVerification.criteria[1]] }
    const graphItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'failed-target', templateId: 'scout', goal: 'Find candidates', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'failed-target-task', verification: failedVerification, verificationDisposition: 'typed' },
      { key: 'unverified-target', templateId: 'analyst', goal: 'Assess candidates', successCriteria: ['Assess evidence'], dependsOn: [], depth: 1, taskId: 'unverified-target-task', verification: unverifiedVerification, verificationDisposition: 'typed' },
      { key: 'repair-failed', templateId: 'scout', goal: 'Repair candidate evidence', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'repair-failed-task', verification: repairFailedVerification, verificationDisposition: 'typed', repairOf: { graphRootTaskId: 'root-task', nodeKey: 'failed-target', taskId: 'failed-target-task', criterionIds: ['candidate-count'] } },
      { key: 'repair-unverified', templateId: 'analyst', goal: 'Repair candidate assessment', successCriteria: ['Assess evidence'], dependsOn: [], depth: 1, taskId: 'repair-unverified-task', verification: repairUnverifiedVerification, verificationDisposition: 'typed', repairOf: { graphRootTaskId: 'root-task', nodeKey: 'unverified-target', taskId: 'unverified-target-task', criterionIds: ['evidence-count'] } },
    ] })]
    const ownedTasks: SupervisorTaskSummary[] = [
      { ...tasks[0]!, goal: 'Root plan' },
      ...[
        ['failed-target-task', 'Find candidates', 'scout', 'scout'],
        ['unverified-target-task', 'Assess candidates', 'analyst', 'analyst'],
        ['repair-failed-task', 'Repair candidate evidence', 'scout', 'scout'],
        ['repair-unverified-task', 'Repair candidate assessment', 'analyst', 'analyst'],
      ].map(([id, goal, role, taskType]) => ({ ...tasks[1]!, id: id!, goal: goal!, role: role!, taskType: taskType! })),
    ]
    const baseProjection = projectCurrentTaskGraph(graphItems, ownedTasks, 'session-1')!
    const projection = decoratePlanLedgerRepairTargets(baseProjection, graphItems[0]!.content, 'root-task')
    const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
    const verificationSummary = { schemaVersion: 1, nodes: [
      { status: 'failed', checks: [
        { kind: 'candidate_count_gte', minimum: 2, status: 'failed' },
        { kind: 'evidence_count_gte', minimum: 7, status: 'failed' },
      ], totalCount: 2, passedCount: 0, failedCount: 2, unverifiedCount: 0 },
      { status: 'unverified', checks: [
        { kind: 'finding_count_gte', minimum: 1, status: 'unverified' },
        { kind: 'evidence_count_gte', minimum: 8, status: 'unverified' },
      ], totalCount: 2, passedCount: 0, failedCount: 0, unverifiedCount: 2 },
      null, null,
    ] }
    const panel = (ledger?: unknown) => renderToStaticMarkup(<TaskGraphPlanPanel
      sessionId="session-1" items={graphItems} tasks={ownedTasks} ledger={ledger}
    />)
    const html = panel({ identity, projection, verificationSummary })
    const attentionBlocks = [...html.matchAll(/<div data-task-graph-repair-attention="true">([\s\S]*?)<\/div>/g)].map(match => match[1]!)

    expect(attentionBlocks).toHaveLength(2)
    expect(attentionBlocks[0]).toContain('Related checks needing attention')
    expect(attentionBlocks[0]).toContain('Verification: Failed')
    expect(attentionBlocks[0]).toContain('1 failed')
    expect(attentionBlocks[0]).toContain('At least this many candidates: 2')
    expect(attentionBlocks[0]).not.toContain('evidence items: 7')
    expect(attentionBlocks[0]).not.toContain('Passed')
    expect(attentionBlocks[1]).toContain('Verification: Not verified')
    expect(attentionBlocks[1]).toContain('1 unverified')
    expect(attentionBlocks[1]).toContain('At least this many evidence items: 8')
    expect(attentionBlocks[1]).not.toContain('findings: 1')
    expect(html).toContain('At least this many evidence items: 7')
    expect(html).not.toMatch(/criterionId|taskId|repairOf/)
    for (const privateValue of ['candidate-count', 'evidence-count', 'failed-target-task', 'root-task', 'PRIVATE_RAW_RESULT_PAYLOAD']) {
      expect(html).not.toContain(privateValue)
    }

    const mismatchedIdentities = [
      { ...identity, sessionId: 'session-2' }, { ...identity, graphItemId: 'foreign-graph' },
      { ...identity, turnId: 'older-turn' }, { ...identity, rootTaskId: 'foreign-root' },
      { ...identity, revision: identity.revision - 1 },
    ]
    for (const mismatchedIdentity of mismatchedIdentities) {
      expect(panel({ identity: mismatchedIdentity, projection, verificationSummary })).not.toContain('data-task-graph-repair-attention')
    }
    const mismatchedLink = { ...projection, nodes: projection.nodes.map(node => node.key === 'repair-failed'
      ? { ...node, repairTargetGoal: 'Wrong goal' } : node) }
    const invalid = panel({ identity, projection: mismatchedLink, verificationSummary })
    expect(invalid).not.toContain('data-task-graph-repair-attention')
    expect(invalid).not.toContain('Related checks needing attention')
  })

  it('renders only a valid identity-matched positional verification sidecar and preserves legacy plans', () => {
    const verification = { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout', criteria: [
      { id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 2 } },
    ] }
    const graphItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'scout', templateId: 'scout', goal: 'Find candidates', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'task-a', verification, verificationDisposition: 'typed' },
    ] })]
    const ownedTasks: SupervisorTaskSummary[] = [
      { ...tasks[0]!, goal: 'Root plan' },
      { ...tasks[1]!, id: 'task-a', role: 'scout', taskType: 'scout', goal: 'Find candidates', status: 'completed' },
    ]
    const projection = projectCurrentTaskGraph(graphItems, ownedTasks, 'session-1')!
    const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
    const panel = (ledger: unknown) => renderToStaticMarkup(<TaskGraphPlanPanel sessionId="session-1" items={graphItems} tasks={ownedTasks} ledger={ledger} />)
    const summary = { schemaVersion: 1, nodes: [{ status: 'unverified', checks: [
      { kind: 'candidate_count_gte', minimum: 2, status: 'passed' },
    ], totalCount: 1, passedCount: 1, failedCount: 0, unverifiedCount: 0 }] }
    const accepted = panel({ identity, projection, verificationSummary: summary })
    expect(accepted).toContain('Verification: Not verified')
    expect(accepted).toContain('Completed')
    expect(accepted).toContain('At least this many candidates: 2')
    expect(accepted).toContain('data-task-graph-verification="unverified"')

    const legacy = panel({ identity, projection })
    expect(legacy).toContain('Find candidates')
    expect(legacy).not.toContain('data-task-graph-verification=')
    const invalidOptional = panel({ identity, projection, verificationSummary: { ...summary, extra: 'PRIVATE_RAW_REPORT' } })
    expect(invalidOptional).toContain('Find candidates')
    expect(invalidOptional).not.toContain('PRIVATE_RAW_REPORT')
    expect(invalidOptional).not.toContain('data-task-graph-verification=')

    const foreign = panel({ identity: { ...identity, graphItemId: 'other-graph' }, projection, verificationSummary: summary })
    expect(foreign).not.toContain('data-task-graph-verification=')
  })

  it('shows only exact current successors for an identity-matched unverified branch replacement', () => {
    const graphItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'source', templateId: 'scout', goal: 'Find source material', successCriteria: ['Collect sources'], dependsOn: [], depth: 1, taskId: 'source-task' },
      { key: 'review', templateId: 'analyst', goal: 'Review the sources', successCriteria: ['Assess sources'], dependsOn: ['source'], depth: 2, taskId: 'review-task' },
      { key: 'write', templateId: 'writer', goal: 'Write the final plan', successCriteria: ['Summarize findings'], dependsOn: ['review'], depth: 3, taskId: 'write-task' },
    ] })]
    const ownedTasks: SupervisorTaskSummary[] = [
      { ...tasks[0]!, goal: 'Plan goal' },
      { ...tasks[1]!, id: 'source-task', role: 'scout', taskType: 'scout', goal: 'Current source step' },
      { ...tasks[1]!, id: 'review-task', role: 'analyst', taskType: 'analyst', goal: 'Current review step' },
      { ...tasks[1]!, id: 'write-task', role: 'writer', taskType: 'writer', goal: 'Current writing step' },
    ]
    const projection = projectCurrentTaskGraph(graphItems, ownedTasks, 'session-1')!
    const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
    const panel = (ledger: unknown) => renderToStaticMarkup(<TaskGraphPlanPanel
      sessionId="session-1" items={graphItems} tasks={ownedTasks} ledger={ledger}
    />)
    const replacement = { reason: 'previous_branch_unverified', successorNodeIndexes: [0, 2] }
    const accepted = panel({ identity, projection, failedBranchReplacement: replacement })
    const markedRows = [...accepted.matchAll(/<li[^>]*data-task-graph-replacement-successor="true"[^>]*>([\s\S]*?)<\/li>/g)]

    expect(accepted).toContain('The previous branch did not pass verification. The marked tasks replaced it.')
    expect(markedRows).toHaveLength(2)
    expect(markedRows[0]![1]).toContain('Current source step')
    expect(markedRows[0]![1]).not.toContain('Current review step')
    expect(markedRows[1]![1]).toContain('Current writing step')
    expect(accepted.match(/data-task-graph-replacement-label="true"/g)).toHaveLength(2)
    expect(accepted).not.toMatch(/source-task|review-task|write-task|root-task|task-graph-1/)

    vi.stubGlobal('window', {})
    vi.stubGlobal('localStorage', { getItem: () => 'zh' })
    try {
      const chinese = renderToStaticMarkup(<I18nProvider>{<TaskGraphPlanPanel
        sessionId="session-1" items={graphItems} tasks={ownedTasks}
        ledger={{ identity, projection, failedBranchReplacement: replacement }}
      />}</I18nProvider>)
      expect(chinese).toContain('上一分支未通过验证。标记任务已接手。')
      expect(chinese.match(/当前替代项/g)).toHaveLength(2)
    } finally { vi.unstubAllGlobals() }

    const invalidMappings: unknown[] = [
      null,
      { reason: 'unknown_reason', successorNodeIndexes: [0] },
      { reason: 'previous_branch_unverified', successorNodeIndexes: [] },
      { reason: 'previous_branch_unverified', successorNodeIndexes: [2, 0] },
      { reason: 'previous_branch_unverified', successorNodeIndexes: [0, 0] },
      { reason: 'previous_branch_unverified', successorNodeIndexes: [-1] },
      { reason: 'previous_branch_unverified', successorNodeIndexes: [3] },
      { reason: 'previous_branch_unverified', successorNodeIndexes: [1.5] },
      { reason: 'previous_branch_unverified', successorNodeIndexes: '0' },
      { reason: 'previous_branch_unverified', successorNodeIndexes: [0], receiptKey: 'PRIVATE_RECEIPT_KEY' },
    ]
    for (const failedBranchReplacement of invalidMappings) {
      const html = panel({ identity, projection, failedBranchReplacement })
      expect(html).toContain('Current source step')
      expect(html).not.toContain('data-task-graph-failed-branch-replacement')
      expect(html).not.toContain('data-task-graph-replacement-successor')
      expect(html).not.toContain('PRIVATE_RECEIPT_KEY')
    }

    const nextRevisionIdentity = { ...identity, revision: identity.revision + 1 }
    const nextRevisionProjection = { ...projection, revision: projection.revision + 1 }
    const nextRevision = panel({ identity: nextRevisionIdentity, projection: nextRevisionProjection, failedBranchReplacement: replacement })
    expect(nextRevision).toContain('Current source step')
    expect(nextRevision).not.toContain('data-task-graph-failed-branch-replacement')
    expect(nextRevision).not.toContain('data-task-graph-replacement-successor')
  })

  it('rejects a valid but stale Plan Ledger from another session', () => {
    const foreignItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'foreign', templateId: 'scout', goal: 'CROSS_SESSION_LEDGER_SECRET', successCriteria: ['criterion'], dependsOn: [], depth: 1, taskId: 'foreign-task' },
    ] }, '2026-09-23T12:00:00.000Z', 9, 'foreign-root', 'foreign-graph'),].map(value => ({ ...value, sessionId: 'session-2' }))
    const foreignTasks: SupervisorTaskSummary[] = [
      { ...tasks[0]!, id: 'foreign-root', sessionId: 'session-2', goal: 'FOREIGN_ROOT_SECRET' },
      { ...tasks[1]!, id: 'foreign-task', sessionId: 'session-2', goal: 'CROSS_SESSION_LEDGER_SECRET' },
    ]
    const foreignLedger = projectCurrentTaskGraph(foreignItems, foreignTasks, 'session-2')
    const foreignIdentity = selectedTaskGraphIdentity(foreignItems, 'session-2')
    expect(foreignLedger?.sessionId).toBe('session-2')

    const currentItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'current', templateId: 'scout', goal: 'Current session snapshot goal', successCriteria: ['criterion'], dependsOn: [], depth: 1, taskId: 'task-a' },
    ] })]
    const html = renderToStaticMarkup(<TaskGraphPlanPanel
      sessionId="session-1"
      items={currentItems}
      tasks={tasks}
      ledger={{ identity: foreignIdentity, projection: foreignLedger }}
    />)

    expect(html).toContain('Root plan goal from task record')
    expect(html).toContain('data-agent-task-graph-revision="3"')
    expect(html).toContain('Scoped goal from task record')
    expect(html).not.toContain('CROSS_SESSION_LEDGER_SECRET')
    expect(html).not.toContain('FOREIGN_ROOT_SECRET')
  })

  it('renders an accessible plan with a selected-session snapshot fallback and no cross-session task data', () => {
    const items = [item({
      schemaVersion: 'agent-harness.v2.task-graph',
      nodes: [
        { key: 'a', templateId: 'scout', goal: 'Snapshot goal should not render', successCriteria: ['CRITERIA_SECRET'], dependsOn: [], depth: 1, taskId: 'task-a' },
        { key: 'unavailable', templateId: 'scout', goal: 'Selected-session snapshot fallback goal', successCriteria: ['Private criterion'], dependsOn: [], depth: 1, taskId: 'task-from-session-2' },
      ],
    })]
    const ledger = projectCurrentTaskGraph(items, [...tasks, { ...tasks[0]!, id: 'task-from-session-2', sessionId: 'session-2', goal: 'CROSS_SESSION_SECRET', status: 'completed' }], 'session-1')
    const identity = selectedTaskGraphIdentity(items, 'session-1')
    const html = renderToStaticMarkup(<TaskGraphPlanPanel
      sessionId="session-1"
      items={items}
      tasks={[...tasks, { ...tasks[0]!, id: 'task-from-session-2', sessionId: 'session-2', goal: 'CROSS_SESSION_SECRET', status: 'completed' }]}
      ledger={JSON.stringify({ identity, projection: ledger })}
    />)

    expect(html).toContain('aria-label="Current plan"')
    expect(html).toContain('data-agent-task-graph-session="session-1"')
    expect(html).toContain('data-agent-task-graph-revision="3"')
    expect(html).toContain('Root plan goal from task record')
    expect(html).toContain('Tool result')
    expect(html).toContain('Status: Queued')
    expect(html).toContain('Scoped goal from task record')
    expect(html).toContain('Queued')
    expect(html).toContain('No dependencies')
    expect(html).toContain('Ready to start')
    expect(html).toContain('Selected-session snapshot fallback goal')
    expect(html).toContain('Unavailable')
    expect(html).not.toContain('Snapshot goal should not render')
    expect(html).not.toContain('CRITERIA_SECRET')
    expect(html).not.toContain('Private criterion')
    expect(html).not.toContain('CROSS_SESSION_SECRET')
    expect(html).not.toContain('PRIVATE_RAW_RESULT_PAYLOAD')
  })

  it('renders a safe evidence preview as escaped plain text and never renders raw result fields', () => {
    const completedTask = {
      id: 'task-a', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-task', role: 'scout', taskType: 'scout', status: 'completed',
      goal: 'Search public jobs', hasResult: true,
      structuredEvidencePreview: {
        role: 'scout', summary: 'Scout completed: 1 candidate; 1 linked evidence item.', itemCount: 1,
        evidence: [{ kind: 'job', source: 'greenhouse', reference: null }],
      },
      result: { finalText: 'RAW_FINAL_TEXT', structuredResult: { url: 'PRIVATE_URL' } },
    } as unknown as SupervisorTaskSummary
    const html = renderToStaticMarkup(<TaskGraphPlanPanel
      sessionId="session-1"
      items={[item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
        { key: 'a', templateId: 'scout', goal: 'snapshot', successCriteria: ['criterion'], dependsOn: [], depth: 1, taskId: 'task-a' },
      ] })]}
      tasks={[tasks[0]!, completedTask]}
    />)

    expect(html).toContain('Evidence summary')
    expect(html).toContain('Scout completed: 1 candidate; 1 linked evidence item.')
    expect(html).toContain('greenhouse')
    expect(html).not.toContain('job-42')
    expect(html).not.toContain('RAW_FINAL_TEXT')
    expect(html).not.toContain('PRIVATE_URL')
    expect(html).not.toContain('Tool result')
  })

  it('renders current status and evidence for a referenced task outside the first 100 task rows', () => {
    const olderGraph = item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'old', templateId: 'scout', goal: 'old snapshot', successCriteria: ['old criterion'], dependsOn: [], depth: 1, taskId: 'old-task' },
    ] }, '2026-09-23T11:00:00.000Z', 2, 'old-root', 'graph-old')
    const latestGraph = item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'latest', templateId: 'scout', goal: 'snapshot goal', successCriteria: ['private criterion'], dependsOn: [], depth: 1, taskId: 'task-outside-first-page' },
    ] }, '2026-09-23T12:00:00.000Z', 4, 'root-task', 'graph-latest')
    const firstHundred: SupervisorTaskSummary[] = [tasks[0]!, ...Array.from({ length: 99 }, (_, index) => ({
      id: `older-task-${index}`, sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-task', role: 'researcher', taskType: 'scout', status: 'queued', goal: `Older task ${index}`, hasResult: false,
    }))]
    const outsideTask = {
      id: 'task-outside-first-page', sessionId: 'session-1', turnId: 'turn-1', rootTaskId: 'root-task', role: 'scout', taskType: 'scout', status: 'completed',
      goal: 'Latest task returned by referenced ID lookup', hasResult: true,
      structuredEvidencePreview: {
        role: 'scout', summary: 'Scout completed: 1 candidate; 1 linked evidence item.', itemCount: 1,
        evidence: [{ kind: 'job', source: 'greenhouse', reference: null }],
      },
    } as unknown as SupervisorTaskSummary
    const graphItems = [olderGraph, latestGraph]

    expect(firstHundred).toHaveLength(100)
    expect(projectCurrentTaskGraph(graphItems, firstHundred, 'session-1')?.nodes[0]).toMatchObject({ status: null, readiness: 'unavailable' })

    const html = renderToStaticMarkup(<TaskGraphPlanPanel
      sessionId="session-1"
      items={graphItems}
      tasks={[outsideTask, ...firstHundred]}
    />)

    expect(html).toContain('data-agent-task-graph-revision="4"')
    expect(html).toContain('Root plan goal from task record')
    expect(html).toContain('Latest task returned by referenced ID lookup')
    expect(html).toContain('Completed')
    expect(html).toContain('Scout completed: 1 candidate; 1 linked evidence item.')
    expect(html).toContain('greenhouse')
    expect(html).not.toContain('task-outside-first-page')
    expect(html).not.toContain('old snapshot')
    expect(html).not.toContain('private criterion')
  })

  it('rejects a newer root ledger when a stale equal-revision query returns late', () => {
    const oldGraph = item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'old', templateId: 'scout', goal: 'Old snapshot', successCriteria: ['criterion'], dependsOn: [], depth: 1, taskId: 'old-child' },
    ] }, '2026-09-23T11:00:00.000Z', 1, 'old-root', 'graph-old', 'turn-old')
    const newGraph = item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'new', templateId: 'scout', goal: 'New snapshot', successCriteria: ['criterion'], dependsOn: [], depth: 1, taskId: 'new-child' },
    ] }, '2026-09-23T12:00:00.000Z', 1, 'new-root', 'graph-new', 'turn-new')
    const newerTasks: SupervisorTaskSummary[] = [
      { ...tasks[0]!, id: 'new-root', turnId: 'turn-new', rootTaskId: 'new-root', goal: 'NEW_ROOT_PLAN_SECRET' },
      { ...tasks[1]!, id: 'new-child', turnId: 'turn-new', rootTaskId: 'new-root', goal: 'NEW_CHILD_SECRET' },
    ]
    const staleResponse = {
      identity: selectedTaskGraphIdentity([newGraph], 'session-1'),
      projection: projectCurrentTaskGraph([newGraph], newerTasks, 'session-1'),
    }
    const oldTasks: SupervisorTaskSummary[] = [
      { ...tasks[0]!, id: 'old-root', turnId: 'turn-old', rootTaskId: 'old-root', goal: 'OLD_ROOT_PLAN' },
      { ...tasks[1]!, id: 'old-child', turnId: 'turn-old', rootTaskId: 'old-root', goal: 'OLD_CHILD_PLAN' },
    ]
    const html = renderToStaticMarkup(<TaskGraphPlanPanel
      sessionId="session-1"
      items={[oldGraph]}
      tasks={oldTasks}
      ledger={staleResponse}
    />)

    expect(staleResponse.identity?.revision).toBe(1)
    expect(html).toContain('OLD_ROOT_PLAN')
    expect(html).toContain('OLD_CHILD_PLAN')
    expect(html).not.toContain('NEW_ROOT_PLAN_SECRET')
    expect(html).not.toContain('NEW_CHILD_SECRET')
  })

  it('restores completed, partial, and failed shortlists only for the selected persisted graph', () => {
    const graphItems = [item({ schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      { key: 'scout', templateId: 'scout', goal: 'Find jobs', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'task-a' },
    ] })]
    const identity = selectedTaskGraphIdentity(graphItems, 'session-1')!
    const states = [
      { status: 'completed', items: [{ jobId: 'job-42', score: 8.5, evidenceIds: ['read:job:job-42'] }], failures: [] },
      { status: 'partial', items: [{ jobId: 'job-42', score: 8.5, evidenceIds: ['read:job:job-42'] }], failures: [
        'discovery_runtime_failed', 'scout_task_missing', 'analyst_task_missing', 'scout_task_failed',
        'analyst_task_failed', 'scout_task_incomplete', 'analyst_task_incomplete',
      ] },
      { status: 'failed', items: [], failures: ['discovery_runtime_unavailable'] },
    ] as const

    for (const state of states) {
      const html = renderToStaticMarkup(<TaskGraphPlanPanel
        sessionId="session-1"
        items={graphItems}
        tasks={tasks}
        discoveryShortlist={{ identity, result: { schemaVersion: 1, ...state } }}
      />)
      expect(html).toContain(`data-discovery-shortlist-status="${state.status}"`)
      expect(html).toContain(state.status === 'completed' ? 'Completed:' : state.status === 'partial' ? 'Partial results:' : 'Failed:')
      expect(html).not.toContain('data-verified-shortlist-controls')
      for (const code of state.failures) expect(html).toContain(`data-discovery-failure-code="${code}"`)
      if (state.items.length) {
        expect(html).toContain('job-42')
        expect(html).toContain('8.5 / 10')
        expect(html).toContain('read:job:job-42')
      } else expect(html).not.toContain('job-42')
      expect(html).not.toContain('PRIVATE_TOOL_OUTPUT')
    }

    const staleHtml = renderToStaticMarkup(<TaskGraphPlanPanel
      sessionId="session-1"
      items={graphItems}
      tasks={tasks}
      discoveryShortlist={{
        identity: { ...identity, turnId: 'older-turn' },
        result: { schemaVersion: 1, status: 'completed', items: [{ jobId: 'stale-job', score: 9, evidenceIds: ['read:job:stale-job'] }], failures: [] },
      }}
    />)
    expect(staleHtml).not.toContain('stale-job')
  })
})

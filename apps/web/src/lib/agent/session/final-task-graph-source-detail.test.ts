import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { finalTaskGraphArtifactProofInput, TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA,
  taskGraphFinalAnalystReplacementFactsInput, taskGraphFinalAnalystReplacementProofInput,
  taskGraphFinalAnalystFreshPlanFactsInput, taskGraphFinalAnalystFreshPlanProofInput,
  parseTaskGraphSnapshot, projectPlanLedger } from '@jobcopilot/agent-protocol'
import { canonicalJson } from '@jobcopilot/shared'

import {
  canonicalTaskGraphItemId,
  canonicalTaskGraphSourceKey,
  isCanonicalTaskGraphSourceManifest,
  projectFinalAnswerTaskGraphSourceContent,
  projectFinalTaskGraphSourceDetail,
} from './final-task-graph-source-detail'
import { TASK_GRAPH_SOURCES_SCHEMA_VERSION, TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2,
  TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4,
  TASK_GRAPH_SOURCES_SCHEMA_VERSION_V6, parseFinalTaskGraphSourceManifest } from './final-task-graph-source-manifest'

const sessionId = 'session_1', userId = 'user_1', finalItemId = 'final_1', turnId = 'turn_1', rootTaskId = 'root_1'
const sourceKey = canonicalTaskGraphSourceKey(finalItemId, 4, 0)
const graph = { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
  { key: 'scout', templateId: 'scout', goal: 'Find software roles', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'child_1' },
] }
const content = { taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 4, sources: [
  { sourceKey, nodeIndex: 0, role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' },
] } }
const updatedAt = new Date('2026-10-01T00:00:00.000Z')
const finalOutcomes = { schemaVersion: 'agent-harness.v2.objective-tailor-final-outcomes.v1', slots: [{ ordinal: 1, status: 'ready' }] }

function objectiveSourceFixture() {
  const sourceNodes = [
    { key: 'wave-scout', templateId: 'scout', goal: 'Find roles', successCriteria: ['Return evidence'], dependsOn: [], depth: 1,
      taskId: 'wave-scout-task', verification: { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout',
        criteria: [{ id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 1 } }] }, verificationDisposition: 'typed' },
    { key: 'wave-analyst', templateId: 'analyst', goal: 'Assess roles', successCriteria: ['Return evidence'], dependsOn: ['wave-scout'], depth: 2,
      taskId: 'wave-analyst-task', verification: { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'analyst',
        criteria: [{ id: 'finding-count', check: { kind: 'finding_count_gte', minimum: 1 } }] }, verificationDisposition: 'typed' },
  ]
  const slots = Array.from({ length: 8 }, (_, index) => ({ slotId: `tailor-${index + 1}`,
    sourceAnalystNodeKey: 'wave-analyst', writerNodeKey: `wave-writer-${index + 1}`, reviewerNodeKey: `wave-reviewer-${index + 1}` }))
  const suffix = slots.flatMap((slot, index) => [
    { key: slot.writerNodeKey, templateId: 'cover_letter_writer', goal: 'Draft verified material', successCriteria: ['Use evidence'],
      dependsOn: [slot.sourceAnalystNodeKey], depth: 3, taskId: `task-${slot.writerNodeKey}`, verificationDisposition: 'specialized' },
    { key: slot.reviewerNodeKey, templateId: 'cover_letter_reviewer', goal: 'Review material', successCriteria: ['Check material'],
      dependsOn: [slot.writerNodeKey], depth: 4, taskId: `task-${slot.reviewerNodeKey}`, verificationDisposition: 'specialized' },
  ])
  const objectiveGraph = { schemaVersion: 'agent-harness.v2.task-graph', rootSuccessCriteria: ['Complete the Objective'],
    nodes: [...sourceNodes, ...suffix], objectiveTailor: {
      schemaVersion: 'agent-harness.v2.objective-tailor-graph.v1', sourceNodeCount: sourceNodes.length, slots,
    } }
  const manifestSources = sourceNodes.map((node, nodeIndex) => ({
    sourceKey: canonicalTaskGraphSourceKey(finalItemId, 4, nodeIndex), nodeIndex, role: node.templateId,
    taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed',
  }))
  const finalContent = { text: 'Verified answer', final: { schemaVersion: 'agent-harness.v2.final', response: 'Verified answer' },
    taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 4, sources: manifestSources },
    objectiveTailorFinalOutcomes: { schemaVersion: 'agent-harness.v2.objective-tailor-final-outcomes.v1',
      slots: slots.map((_, index) => ({ ordinal: index + 1, status: 'ready' })) } }
  const jobId = 'source-job-1'
  const result = (role: 'scout' | 'analyst') => {
    const evidenceId = `${role}-job-evidence`
    const structuredResult = role === 'scout'
      ? { schemaVersion: 'agent-harness.v2.subagent.result', role, status: 'completed', summary: 'Found roles',
        candidates: [{ jobId, source: 'greenhouse', url: 'https://jobs.example/1', evidenceIds: [evidenceId] }],
        evidence: [{ id: evidenceId, kind: 'job', ref: jobId, source: 'greenhouse' }] }
      : { schemaVersion: 'agent-harness.v2.subagent.result', role, status: 'completed', summary: 'Assessed roles',
        findings: [{ jobId, score: 8, evidenceIds: [evidenceId] }],
        evidence: [{ id: evidenceId, kind: 'job', ref: jobId, source: 'greenhouse' }] }
    return { status: 'completed', stepCount: 1, toolCallCount: 1, finalItemId: `private-${role}-final`, finalText: 'Private model text', structuredResult }
  }
  const root = { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root',
    status: 'completed', goal: 'Research roles', result: null, hasResult: false, updatedAt }
  const tasks = [
    { id: 'wave-scout-task', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'scout', taskType: 'job_discovery',
      status: 'completed', goal: 'Find roles', result: result('scout'), hasResult: true, updatedAt },
    { id: 'wave-analyst-task', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'analyst', taskType: 'job_analysis',
      status: 'completed', goal: 'Assess roles', result: result('analyst'), hasResult: true, updatedAt },
  ]
  return { objectiveGraph, finalContent, tasks, manifestSources }
}

it('projects only a valid Objective Tailor sidecar on completed final answers', () => {
  expect(projectFinalAnswerTaskGraphSourceContent(finalItemId, 'final_answer', 'completed', 'Answer', undefined, null,
    { text: 'Answer', final: { response: 'Answer' }, objectiveTailorFinalOutcomes: finalOutcomes }))
    .toEqual({ text: 'Answer', objectiveTailorFinalOutcomes: finalOutcomes })
  expect(projectFinalAnswerTaskGraphSourceContent(finalItemId, 'commentary', 'completed', 'Answer', undefined, null,
    { objectiveTailorFinalOutcomes: finalOutcomes })).toEqual({ text: 'Answer' })
  expect(projectFinalAnswerTaskGraphSourceContent(finalItemId, 'final_answer', 'completed', 'Answer', undefined, null,
    { text: 'Answer', final: { response: 'Answer' }, objectiveTailorFinalOutcomes: { ...finalOutcomes, privateId: 'PRIVATE' } }))
    .toEqual({ text: 'Answer' })
  expect(projectFinalAnswerTaskGraphSourceContent(finalItemId, 'final_answer', 'completed', 'Fallback', undefined, null,
    { text: 'Answer', final: { response: 'Different' }, objectiveTailorFinalOutcomes: finalOutcomes })).toEqual({ text: 'Fallback' })
})

function input(overrides: Record<string, unknown> = {}) {
  const childResult = { status: 'completed', stepCount: 1, toolCallCount: 1, finalItemId: 'PRIVATE_FINAL_ID',
    finalText: 'PRIVATE_MODEL_TEXT', structuredResult: { role: 'scout', status: 'completed', summary: 'PRIVATE_SUMMARY' } }
  return {
    userId, sessionId, finalItemId, sourceKey,
    session: { id: sessionId, userId },
    finalItem: { id: finalItemId, sessionId, turnId, taskId: rootTaskId, type: 'agent_message', status: 'completed', phase: 'final_answer', content },
    turn: { id: turnId, sessionId, userId, status: 'completed', rootTaskId },
    graphRows: [{ id: canonicalTaskGraphItemId(rootTaskId), sessionId, turnId, taskId: rootTaskId, type: 'task_graph', revision: 4, content: graph }],
    taskRows: [
      { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'completed',
        goal: 'Research roles', result: null, hasResult: false, updatedAt },
      { id: 'child_1', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'scout', taskType: 'scout', status: 'completed',
        goal: 'Find roles at https://private.example for alex@example.test +353 87 123 4567', result: childResult, hasResult: true, updatedAt },
    ],
    ...overrides,
  }
}

describe('projectFinalTaskGraphSourceDetail', () => {
  it('opens the current grouped Analyst only after binding the private historical replacement', () => {
    const base = input(), scouts = ['a', 'b'].map(key => ({ key, taskId: 'private-scout-' + key, templateId: 'scout',
      goal: 'Find current roles', successCriteria: ['Verify cohort'], dependsOn: [], depth: 1, verificationDisposition: 'typed',
      verification: { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout',
        criteria: [{ id: 'count', check: { kind: 'candidate_count_gte', minimum: 1 } }] },
    }))
    const current = { ...scouts[0]!, key: 'current', taskId: 'private-current', templateId: 'analyst',
      goal: 'Analyze current roles', dependsOn: ['a', 'b'], depth: 2, verification: {
        ...scouts[0]!.verification, role: 'analyst', criteria: [{ id: 'each', check: {
          kind: 'findings_cover_each_scout_candidates_gte', dependencyNodeKeys: ['a', 'b'], minimumPercent: 25,
        } }],
      },
    }
    const task = { sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, status: 'completed', failureReason: null, attemptCount: 1, updatedAt }
    const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
    const report = (criterionId: string) => ({ verifierVersion: 'agent-harness.v2.task-graph-verifier.v1', status: 'passed',
      reasonCode: 'criteria_met', criteria: [{ criterionId, status: 'passed', reasonCode: 'criteria_met' }],
      evidenceDigest: 'a'.repeat(64), resultDigest: 'b'.repeat(64),
    })
    const scoutReport = report('count'), bindings = scouts.map(node => ({
      nodeKey: node.key, taskId: node.taskId, attemptCount: 1, nodeDigest: digest(node), reportDigest: digest(scoutReport),
      evidenceDigest: scoutReport.evidenceDigest, resultDigest: scoutReport.resultDigest,
    }))
    const jobId = 'private-job-id', evidence = [{ id: 'private-evidence', kind: 'job', ref: jobId, source: 'greenhouse' }]
    const envelope = { status: 'completed', stepCount: 1, toolCallCount: 1, finalItemId: null, finalText: 'Private text' }
    const roleResult = { schemaVersion: 'agent-harness.v2.subagent.result', status: 'completed', summary: 'Private summary', evidence }
    const scoutRows = scouts.map(node => ({ ...task, id: node.taskId, role: 'scout', taskType: 'job_discovery',
      result: { ...envelope, taskGraphVerificationReport: scoutReport, structuredResult: { ...roleResult, role: 'scout',
        candidates: [{ jobId, source: 'greenhouse', url: null, evidenceIds: [evidence[0]!.id] }],
      } },
    }))
    const analyst = (dependencyBindings: readonly unknown[]) => ({ ...task, id: current.taskId, role: 'analyst', taskType: 'job_analysis',
      result: { ...envelope, taskGraphVerificationReport: { ...report('each'), dependencyBindings }, structuredResult: {
        ...roleResult, role: 'analyst', findings: [{ jobId, score: 8, evidenceIds: [evidence[0]!.id] }],
      } },
    })
    const sources = [...scouts, current].map((node, nodeIndex) => ({
      sourceKey: canonicalTaskGraphSourceKey(finalItemId, 4, nodeIndex), nodeIndex, role: node.templateId,
      taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed',
    }))
    const query = { ...base, sourceKey: sources[2]!.sourceKey, taskRows: [base.taskRows[0], ...scoutRows, analyst(bindings)],
      graphRows: [{ ...base.graphRows[0], content: { ...graph, nodes: [...scouts, current] } }],
      finalItem: { ...base.finalItem, content: { taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 4, sources } } },
    }
    const projected = projectFinalTaskGraphSourceDetail(query)
    expect(projected?.verification).toMatchObject({ status: 'passed', checks: [{
      kind: 'findings_cover_scout_candidates_gte', minimumPercent: 25, status: 'passed',
    }] })
    expect(JSON.stringify(projected)).not.toContain(jobId)
    expect(projectFinalTaskGraphSourceDetail({ ...query, taskRows: [base.taskRows[0], ...scoutRows, analyst(bindings.slice(0, 1))] })?.verification)
      .toEqual({ status: 'unavailable' })
    const old = { ...current, key: 'old', taskId: 'private-old' }
    const repair = { ...current, key: 'repair', taskId: 'private-repair',
      repairOf: { graphRootTaskId: rootTaskId, nodeKey: old.key, taskId: old.taskId, criterionIds: ['each'] } }
    const originalTask = { ...analyst(bindings), id: old.taskId, status: 'failed', failureReason: 'task_graph_verification_failed',
      result: { ...analyst(bindings).result, taskGraphVerificationReport: { ...report('each'), status: 'failed', reasonCode: 'criterion_not_met',
        criteria: [{ criterionId: 'each', status: 'failed', reasonCode: 'criterion_not_met' }] } } }
    const receipt = { schemaVersion: 'agent-harness.v2.task-graph-repair-receipt.v1', targetTaskId: old.taskId, targetNodeKey: old.key,
      repairTaskId: repair.taskId, repairNodeKey: repair.key, graphRootTaskId: rootTaskId, criterionIds: ['each'],
      verifierVersion: 'agent-harness.v2.task-graph-verifier.v1', evidenceDigest: 'a'.repeat(64) }
    const repairTask = { ...analyst(bindings), id: repair.taskId, result: { ...analyst(bindings).result, taskGraphRepairReceipt: receipt } }
    const storedGraph = { ...graph, nodes: [...scouts, old, repair, current] }
    const storedTasks = [...query.taskRows, originalTask, repairTask]
    const positions = { originalNodeIndex: 2, repairNodeIndex: 3, replacementNodeIndex: 4 }
    const facts = taskGraphFinalAnalystReplacementFactsInput(rootTaskId, storedGraph, storedTasks, positions)!
    const proofInput = taskGraphFinalAnalystReplacementProofInput({ finalItemId, rootTaskId, userId, sessionId, turnId, graphRevision: 4,
      positions, factsDigest: createHash('sha256').update(facts).digest('hex') })!
    const proof = createHash('sha256').update(proofInput).digest('hex'), newKey = canonicalTaskGraphSourceKey(finalItemId, 4, 4)
    const v2 = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, graphRevision: 4, historicalNodeIndices: [2, 3],
      sources: [...sources.slice(0, 2), { ...sources[2], nodeIndex: 4, sourceKey: newKey }] }
    const stored = { ...v2, schemaVersion: TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA, retiredNodeIndices: [],
      analystReplacement: { ...positions, proof } }
    const read = (manifest: unknown, taskRows = storedTasks, selectedKey = newKey) => projectFinalTaskGraphSourceDetail({
      ...query, sourceKey: selectedKey, graphRows: [{ ...query.graphRows[0], content: storedGraph }], taskRows,
      finalItem: { ...query.finalItem, content: { taskGraphSources: manifest } },
    })
    expect(read(v2)).toBeNull()
    expect(read(stored)).toEqual(projected)
    expect(JSON.stringify(read(stored))).not.toMatch(/private-old|private-repair|analystReplacement/)
    expect(read(stored, storedTasks, canonicalTaskGraphSourceKey(finalItemId, 4, 2))).toBeNull()
    expect(read(stored, storedTasks.map(row => row?.id === repair.taskId ? { ...repairTask, attemptCount: 2 } : row))).toBeNull()
    expect(read(stored, storedTasks.map(row => row?.id === current.taskId ? analyst(bindings.slice(0, 1)) : row))).toBeNull()
    expect(read({ ...stored, analystReplacement: { ...positions, proof: '0'.repeat(64) } })).toBeNull()
  })

  it('recomputes V6 fresh-plan facts and binds the exact current Analyst and owner', () => {
    const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
    const scoutKeys = ['old-a', 'old-b'], freshKeys = ['fresh-a', 'fresh-b']
    const scoutContract = { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout',
      criteria: [{ id: 'count', check: { kind: 'candidate_count_gte', minimum: 4 } }] }
    const analystContract = (keys: string[]) => ({ schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'analyst',
      criteria: [{ id: 'coverage', check: { kind: 'findings_cover_each_scout_candidates_gte', dependencyNodeKeys: keys, minimumPercent: 50 } }] })
    const node = (key: string, taskId: string, templateId: string, verification: unknown, dependsOn: string[], repairOf?: unknown) => ({
      key, taskId, templateId, goal: templateId === 'analyst' ? 'Assess current sources' : 'Find current sources', successCriteria: ['verified'], dependsOn, depth: 1,
      verificationDisposition: 'typed', verification, ...(repairOf === undefined ? {} : { repairOf }),
    })
    const oldScouts = scoutKeys.map((key, index) => node(key, `old-scout-${index}`, 'scout', scoutContract, []))
    const freshScouts = freshKeys.map((key, index) => node(key, `fresh-scout-${index}`, 'scout', scoutContract, []))
    const original = node('old-analyst', 'old-analyst-task', 'analyst', analystContract(scoutKeys), scoutKeys)
    const repair = node('repair', 'repair-task', 'analyst', analystContract(scoutKeys), scoutKeys,
      { graphRootTaskId: rootTaskId, nodeKey: original.key, taskId: original.taskId, criterionIds: ['coverage'] })
    const replacement = node('fresh-analyst', 'fresh-analyst-task', 'analyst', analystContract(freshKeys), freshKeys)
    const graph = { schemaVersion: 'agent-harness.v2.task-graph', nodes: [...oldScouts, original, repair, ...freshScouts, replacement] }
    const report = (criterionId: string, status: 'passed' | 'failed' = 'passed') => ({
      verifierVersion: 'agent-harness.v2.task-graph-verifier.v1', status,
      reasonCode: status === 'passed' ? 'criteria_met' : 'criterion_not_met',
      criteria: [{ criterionId, status, reasonCode: status === 'passed' ? 'criteria_met' : 'criterion_not_met' }],
      evidenceDigest: `${status === 'passed' ? 'b' : 'd'}`.repeat(64), resultDigest: `${status === 'passed' ? 'c' : 'e'}`.repeat(64),
    })
    const scoutReport = report('count')
    const dependencyBinding = (scout: typeof oldScouts[number]) => ({
      nodeKey: scout.key, taskId: scout.taskId, attemptCount: 1,
      nodeDigest: digest(canonicalJson(scout)), resultDigest: scoutReport.resultDigest,
      evidenceDigest: scoutReport.evidenceDigest,
      reportDigest: digest(canonicalJson({ verifierVersion: scoutReport.verifierVersion, status: scoutReport.status,
        reasonCode: scoutReport.reasonCode, criteria: scoutReport.criteria, evidenceDigest: scoutReport.evidenceDigest,
        resultDigest: scoutReport.resultDigest })),
    })
    const originalReport = { ...report('coverage', 'failed'), dependencyBindings: oldScouts.map(dependencyBinding) }
    const repairReport = { ...report('coverage'), dependencyBindings: oldScouts.map(dependencyBinding) }
    const replacementReport = { ...report('coverage'), dependencyBindings: freshScouts.map(dependencyBinding) }
    const receipt = { schemaVersion: 'agent-harness.v2.task-graph-repair-receipt.v1',
      verifierVersion: 'agent-harness.v2.task-graph-verifier.v1', graphRootTaskId: rootTaskId,
      targetNodeKey: original.key, targetTaskId: original.taskId, criterionIds: ['coverage'], repairNodeKey: repair.key,
      repairTaskId: repair.taskId, evidenceDigest: repairReport.evidenceDigest }
    const structuredResult = (role: string, key: string) => {
      const jobId = `job-${key}`, evidenceId = `evidence-${key}`
      return { schemaVersion: 'agent-harness.v2.subagent.result', role, status: 'completed', summary: 'Completed',
        ...(role === 'scout' ? { candidates: [{ jobId, source: 'greenhouse', url: null, evidenceIds: [evidenceId] }] }
          : { findings: [{ jobId, score: 8, evidenceIds: [evidenceId] }] }),
        evidence: [{ id: evidenceId, kind: 'job', ref: jobId, source: 'greenhouse' }],
      }
    }
    const envelope = (role: string, key: string, verification: object, repairReceipt?: object) => ({ finalItemId: 'private-final', finalText: 'private text',
      status: 'completed', stepCount: 1, toolCallCount: 1, structuredResult: structuredResult(role, key),
      taskGraphVerificationReport: verification, ...(repairReceipt ? { taskGraphRepairReceipt: repairReceipt } : {}) })
    const taskRows = [
      { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, role: 'orchestrator', taskType: 'root', status: 'completed',
        goal: 'root goal', result: null, updatedAt },
      ...graph.nodes.map(current => ({ id: current.taskId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId,
        role: current.templateId, taskType: current.templateId === 'scout' ? 'job_discovery' : 'job_analysis',
        status: current === original ? 'failed' : 'completed', failureReason: current === original ? 'task_graph_verification_failed' : null,
        attemptCount: 1, goal: current.goal, updatedAt,
        result: envelope(current.templateId, current.key, current === original ? originalReport : current === repair ? repairReport : current === replacement
          ? replacementReport : scoutReport, current === repair ? receipt : undefined),
      })),
    ]
    const positions = { originalNodeIndex: 2, repairNodeIndex: 3, replacementNodeIndex: 6,
      scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4 }, { originalNodeIndex: 1, freshNodeIndex: 5 }], admissionDigest: 'a'.repeat(64) }
    const facts = taskGraphFinalAnalystFreshPlanFactsInput(rootTaskId, graph, taskRows, positions, digest)
    expect(facts).not.toBeNull()
    if (!facts) throw new Error('test_fixture_invalid')
    const proofInput = taskGraphFinalAnalystFreshPlanProofInput({ finalItemId, graphRevision: 4, rootTaskId, userId, sessionId,
      turnId, positions, factsDigest: digest(facts) })
    expect(proofInput).not.toBeNull()
    if (!proofInput) throw new Error('test_fixture_invalid')
    const proof = digest(proofInput), currentSources = [4, 5, 6].map(nodeIndex => ({
      sourceKey: canonicalTaskGraphSourceKey(finalItemId, 4, nodeIndex), nodeIndex,
      role: graph.nodes[nodeIndex]!.templateId, taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed',
    }))
    const stored = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V6, graphRevision: 4,
      historicalNodeIndices: [0, 1, 2, 3], retiredNodeIndices: [], sources: currentSources, analystReplacement: { ...positions, proof } }
    const manifest = parseFinalTaskGraphSourceManifest(stored)
    expect(manifest).not.toBeNull()
    if (!manifest) throw new Error('test_fixture_invalid')
    expect(isCanonicalTaskGraphSourceManifest(finalItemId, manifest)).toBe(true)
    expect(parseTaskGraphSnapshot(graph)).not.toBeNull()
    expect(projectPlanLedger({ sessionId, revision: 4, rootTaskId, graph, tasks: taskRows.map(row => ({ ...row,
      hasResult: row.result !== null && row.result !== undefined })) })).not.toBeNull()
    const base = input(), selectedKey = currentSources[2]!.sourceKey
    const read = (manifest: unknown = stored, rows: readonly unknown[] = taskRows, overrides: Record<string, unknown> = {}) =>
      projectFinalTaskGraphSourceDetail({ ...base, sourceKey: selectedKey,
        finalItem: { ...base.finalItem, content: { taskGraphSources: manifest } },
        graphRows: [{ ...base.graphRows[0], content: graph }], taskRows: rows, ...overrides } as never)

    const projected = read()
    expect(projected).toMatchObject({ role: 'analyst', taskStatus: 'completed', resultState: 'valid' })
    expect(projected?.verification).toMatchObject({ status: 'passed' })
    expect(JSON.stringify(projected)).not.toMatch(/private-final|old-analyst|fresh-analyst|admissionDigest|proof/)
    expect(read({ ...stored, analystReplacement: { ...positions, proof: '0'.repeat(64) } })).toBeNull()
    const wrongReportRows = taskRows.map(row => {
      if (row.id !== freshScouts[0]!.taskId || !row.result || typeof row.result !== 'object') return row
      const currentReport = row.result.taskGraphVerificationReport
      if (!currentReport || typeof currentReport !== 'object') return row
      return { ...row, result: { ...row.result, taskGraphVerificationReport: {
        ...(currentReport as Record<string, unknown>), resultDigest: '9'.repeat(64),
      } } }
    })
    expect(read(stored, wrongReportRows)).toBeNull()
    const wrongOwner = input()
    expect(read(stored, taskRows, { userId: 'other_user', session: { id: sessionId, userId: 'other_user' },
      turn: { ...wrongOwner.turn, userId: 'other_user' } })).toBeNull()
    expect(read(stored, taskRows, { graphRows: [{ ...base.graphRows[0], revision: 5, content: graph }] })).toBeNull()
  })

  it('returns only the same-session bounded plan goal and verification state', () => {
    const projected = projectFinalTaskGraphSourceDetail(input() as never)
    expect(projected).toMatchObject({ role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' })
    expect(projected?.goal).toContain('[redacted]')
    expect(projected?.verification).toEqual({ status: 'unavailable' })
    const serialized = JSON.stringify(projected)
    for (const privateValue of [rootTaskId, 'child_1', 'graph_1', sessionId, userId, 'PRIVATE_FINAL_ID', 'PRIVATE_MODEL_TEXT', 'PRIVATE_SUMMARY', 'private.example', 'alex@example.test', '353 87 123 4567']) {
      expect(serialized).not.toContain(privateValue)
    }
  })

  it('keeps the existing unversioned v1 detail bytes when a legacy report has a displayable reason', () => {
    const base = input()
    const verification = { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role: 'scout',
      criteria: [{ id: 'candidate-count', check: { kind: 'candidate_count_gte', minimum: 1 } }] }
    const source = { ...content.taskGraphSources.sources[0]!, taskStatus: 'failed' }
    const failedResult = { status: 'failed', stepCount: 1, toolCallCount: 1, finalItemId: null, finalText: 'Private',
      structuredResult: { role: 'scout', status: 'completed' }, taskGraphVerificationReport: {
        verifierVersion: 'agent-harness.v2.task-graph-verifier.v1', status: 'failed', reasonCode: 'criterion_not_met',
        criteria: [{ criterionId: 'candidate-count', status: 'failed', reasonCode: 'criterion_not_met' }],
        evidenceDigest: 'a'.repeat(64), resultDigest: 'b'.repeat(64),
      } }
    const current = projectFinalTaskGraphSourceDetail({
      ...base,
      finalItem: { ...base.finalItem, content: { taskGraphSources: { ...content.taskGraphSources, sources: [source] } } },
      graphRows: [{ ...base.graphRows[0], content: { ...graph, nodes: [{ ...graph.nodes[0], verificationDisposition: 'typed', verification }] } }],
      taskRows: [base.taskRows[0], { ...base.taskRows[1], status: 'failed', goal: 'Find roles', result: failedResult }],
    } as never)
    expect(JSON.stringify(current)).toBe(JSON.stringify({ goal: 'Find roles', role: 'scout', taskStatus: 'failed', resultState: 'valid',
      roleResultStatus: 'completed', verification: { status: 'failed', checks: [{ kind: 'candidate_count_gte', minimum: 1, status: 'failed' }],
        totalCount: 1, passedCount: 0, failedCount: 1, unverifiedCount: 0 } }))
  })

  it('fails closed when owner, turn, final item, revision, or graph membership differs', () => {
    const base = input()
    const badCases = [
      { ...base, session: { id: sessionId, userId: 'other_user' } },
      { ...base, turn: { ...base.turn as object, userId: 'other_user' } },
      { ...base, finalItem: { ...base.finalItem as object, status: 'running' } },
      { ...base, graphRows: [{ ...(base.graphRows as object[])[0], revision: 5 }] },
      { ...base, graphRows: [{ ...(base.graphRows as object[])[0], id: 'graph_noncanonical' }] },
      { ...base, graphRows: [...base.graphRows as object[], ...(base.graphRows as object[])] },
      { ...base, taskRows: (base.taskRows as object[]).slice(0, 1) },
      { ...base, taskRows: [...base.taskRows as object[], { ...(base.taskRows as object[])[1], id: 'extra_task' }] },
      { ...base, sourceKey: `src_${'A'.repeat(43)}` },
    ]
    for (const candidate of badCases) expect(projectFinalTaskGraphSourceDetail(candidate as never)).toBeNull()
  })

  it('uses the worker canonical graph item identity derived from the root task', () => {
    expect(canonicalTaskGraphItemId(rootTaskId)).toMatch(/^task-graph-[a-f0-9]{64}$/)
    const base = input()
    expect(projectFinalTaskGraphSourceDetail(base as never)).not.toBeNull()
    expect(projectFinalTaskGraphSourceDetail({ ...base,
      graphRows: [{ ...(base.graphRows as object[])[0], id: `task-graph-${'0'.repeat(64)}` }],
    } as never)).toBeNull()
  })

  it('projects a V3 Writer source without exposing its private version proof', () => {
    const selectedSourceKey = canonicalTaskGraphSourceKey(finalItemId, 4, 0)
    const artifactRef = { artifactId: 'artifact_1', version: 2, contentHash: `sha256:${'a'.repeat(64)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
    const preimage = finalTaskGraphArtifactProofInput(selectedSourceKey, artifactRef)
    const artifactVersionProof = `avp_${createHash('sha256').update(preimage).digest('hex')}`
    const base = input()
    const updatedGraph = { ...graph, nodes: [
      { key: 'writer', templateId: 'cover_letter_writer', goal: 'Write a selected-job draft', successCriteria: ['Write'], dependsOn: [], depth: 1, taskId: 'writer_1' },
    ] }
    const writer = { id: 'writer_1', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'writer', taskType: 'cover_letter_draft',
      status: 'completed', goal: 'Write a selected-job draft', context: { selectedJobPreparation: { jobId: 'job_1' } }, updatedAt,
      result: { status: 'completed', structuredResult: { schemaVersion: 'agent-harness.v2.subagent.result', role: 'writer', status: 'completed', artifactRef } } }
    const proofContent = { taskGraphSources: { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, graphRevision: 4,
      historicalNodeIndices: [], retiredNodeIndices: [], sources: [{ sourceKey: selectedSourceKey, nodeIndex: 0, role: 'writer', taskStatus: 'completed',
        resultState: 'valid', roleResultStatus: 'completed', artifactVersionProof }] } }
    const query = (overrides: Record<string, unknown> = {}) => projectFinalTaskGraphSourceDetail({
      ...base, sourceKey: selectedSourceKey,
      finalItem: { ...(base.finalItem as object), content: proofContent },
      graphRows: [{ ...(base.graphRows as object[])[0], content: updatedGraph }],
      taskRows: [base.taskRows[0], writer], ...overrides,
    } as never)

    expect(query()).toMatchObject({ role: 'writer', taskStatus: 'completed', resultState: 'valid' })
    expect(query()).not.toHaveProperty('artifactRef')
    expect(JSON.stringify(query())).not.toContain(artifactVersionProof)
  })

  it('rejects stale status and role-result receipts instead of describing the wrong graph member', () => {
    const base = input()
    const child = (base.taskRows as Record<string, unknown>[])[1]!
    const wrongStatus = { ...base, taskRows: [(base.taskRows as object[])[0], { ...child, status: 'failed' }] }
    const wrongRole = { ...base, taskRows: [(base.taskRows as object[])[0], { ...child, role: 'analyst' }] }
    const wrongResult = { ...base, taskRows: [(base.taskRows as object[])[0], { ...child, result: { structuredResult: { role: 'scout', status: 'partial' } } }] }
    for (const candidate of [wrongStatus, wrongRole, wrongResult]) expect(projectFinalTaskGraphSourceDetail(candidate as never)).toBeNull()
  })

  it('rejects sidecars containing raw identifiers or extra fields', () => {
    const base = input()
    const finalItem = base.finalItem as Record<string, unknown>
    const privateManifest = { taskGraphSources: { ...content.taskGraphSources, taskId: 'PRIVATE' } }
    expect(projectFinalTaskGraphSourceDetail({ ...base, finalItem: { ...finalItem, content: privateManifest } } as never)).toBeNull()
  })

  it('requires exact ordered coverage of every business node and excludes native verification controls', () => {
    const base = input()
    const nodes = [
      graph.nodes[0],
      { key: 'analyst', templateId: 'analyst', goal: 'Assess roles', successCriteria: ['Score evidence'], dependsOn: ['scout'], depth: 2, taskId: 'child_2' },
      { key: 'native-control', templateId: 'native_verification', goal: 'Verify answer', successCriteria: ['Check evidence'], dependsOn: ['analyst'], depth: 3, taskId: 'control_1' },
    ]
    const sources = [
      content.taskGraphSources.sources[0]!,
      { sourceKey: canonicalTaskGraphSourceKey(finalItemId, 4, 1), nodeIndex: 1, role: 'analyst' as const,
        taskStatus: 'completed' as const, resultState: 'valid' as const, roleResultStatus: 'completed' as const },
    ]
    const forgedControlSource = { sourceKey: canonicalTaskGraphSourceKey(finalItemId, 4, 2), nodeIndex: 2, role: 'unsupported' as const,
      taskStatus: 'completed' as const, resultState: 'unsupported_role' as const }
    const taskRows = [
      ...(base.taskRows as Record<string, unknown>[]),
      { id: 'child_2', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'analyst', taskType: 'analyst', status: 'completed',
        goal: 'Assess roles', result: { structuredResult: { role: 'analyst', status: 'completed' } }, hasResult: true, updatedAt },
      { id: 'control_1', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'auditor', taskType: 'native_verification', status: 'completed',
        goal: 'Verify answer', result: null, hasResult: false, updatedAt },
    ]
    const sourceContent = (manifestSources: readonly unknown[]) => ({ taskGraphSources: {
      schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 4, sources: manifestSources,
    } })
    const query = (manifestSources: readonly unknown[], selectedKey = sourceKey, scopedTaskRows: readonly unknown[] = taskRows) => projectFinalTaskGraphSourceDetail({
      ...base,
      sourceKey: selectedKey,
      finalItem: { ...(base.finalItem as object), content: sourceContent(manifestSources) },
      graphRows: [{ ...(base.graphRows as object[])[0], content: { ...graph, nodes } }],
      taskRows: scopedTaskRows,
    } as never)

    expect(query(sources, sources[1]!.sourceKey)).toMatchObject({ role: 'analyst', resultState: 'valid' })
    expect(query(sources)).not.toBeNull()
    const childOne = taskRows.find(row => row.id === 'child_1')!
    const childTwo = taskRows.find(row => row.id === 'child_2')!
    expect(query(sources, sourceKey, taskRows.map(row => row.id === 'child_2' ? { ...row, parentTaskId: 'child_1' } : row))).toBeNull()
    expect(query(sources, sourceKey, taskRows.map(row => row.id === 'child_1' ? { ...row, parentTaskId: 'child_2' }
      : row.id === 'child_2' ? { ...row, parentTaskId: 'child_1' } : row))).toBeNull()
    expect(childOne.parentTaskId).toBe(rootTaskId)
    expect(childTwo.parentTaskId).toBe(rootTaskId)
    expect(query([sources[0]!])).toBeNull()
    expect(query([sources[0]!, forgedControlSource])).toBeNull()
    expect(query([...sources, forgedControlSource])).toBeNull()
  })

  it('validates v2 historical omissions against completed owned scout or analyst nodes only', () => {
    const base = input()
    const nodes = [
      graph.nodes[0],
      { key: 'analyst', templateId: 'analyst', goal: 'Assess roles', successCriteria: ['Score evidence'], dependsOn: ['scout'], depth: 2, taskId: 'child_2' },
      { key: 'native-control', templateId: 'native_verification', goal: 'Verify answer', successCriteria: ['Check evidence'], dependsOn: ['analyst'], depth: 3, taskId: 'control_1' },
    ]
    const analystTask = { id: 'child_2', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'analyst', taskType: 'analyst', status: 'completed',
      goal: 'Assess roles', result: { structuredResult: { role: 'analyst', status: 'completed' } }, hasResult: true, updatedAt }
    const writerTask = { id: 'child_3', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'writer', taskType: 'writer', status: 'completed',
      goal: 'Write result', result: null, hasResult: true, updatedAt }
    const controlTask = { id: 'control_1', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'auditor', taskType: 'native_verification', status: 'completed',
      goal: 'Verify answer', result: null, hasResult: false, updatedAt }
    const taskRows = [...base.taskRows as Record<string, unknown>[], analystTask, controlTask]
    const scoutSource = content.taskGraphSources.sources[0]!
    const controlSource = { sourceKey: canonicalTaskGraphSourceKey(finalItemId, 4, 2), nodeIndex: 2, role: 'unsupported' as const,
      taskStatus: 'completed' as const, resultState: 'unsupported_role' as const }
    const extendedNodes = [nodes[0]!, nodes[1]!,
      { key: 'writer', templateId: 'writer', goal: 'Write result', successCriteria: ['Write result'], dependsOn: ['analyst'], depth: 3, taskId: 'child_3' },
      { ...nodes[2]!, dependsOn: ['writer'], depth: 4 }]
    const v2Content = (sources: readonly unknown[], historicalNodeIndices: readonly number[]) => ({ taskGraphSources: {
      schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, graphRevision: 4, sources, historicalNodeIndices,
    } })
    const query = (sources: readonly unknown[], historicalNodeIndices: readonly number[], selectedKey = sourceKey,
      scopedTaskRows: readonly unknown[] = taskRows, scopedNodes = nodes) => projectFinalTaskGraphSourceDetail({
      ...base,
      sourceKey: selectedKey,
      finalItem: { ...(base.finalItem as object), content: v2Content(sources, historicalNodeIndices) },
      graphRows: [{ ...(base.graphRows as object[])[0], content: { ...graph, nodes: scopedNodes } }],
      taskRows: scopedTaskRows,
    } as never)

    const projected = query([scoutSource], [1])
    expect(projected).toMatchObject({ role: 'scout', resultState: 'valid' })
    expect(JSON.stringify(projected)).not.toContain('child_2')
    expect(query([scoutSource], [1], canonicalTaskGraphSourceKey(finalItemId, 4, 1))).toBeNull()
    expect(query([scoutSource], [1], sourceKey, taskRows.map(row => row.id === 'child_2' ? { ...row, role: 'writer' } : row))).toBeNull()
    expect(query([scoutSource], [1], sourceKey, taskRows.map(row => row.id === 'child_2' ? { ...row, status: 'failed' } : row))).toBeNull()
    expect(query([scoutSource], [1], sourceKey, taskRows, nodes.map((node, index) => index === 1 ? { ...node!, templateId: 'scout' } : node!))).toBeNull()
    expect(query([scoutSource], [2])).toBeNull()
    expect(query([scoutSource, controlSource], [1])).toBeNull()
    expect(query([scoutSource], [0, 1])).toBeNull()
    expect(query([scoutSource], [1], sourceKey, [...taskRows, writerTask], extendedNodes)).toBeNull()
  })

  it('projects the typed Objective source prefix from a graph larger than the ordinary bound', () => {
    const fixture = objectiveSourceFixture()
    const base = input()
    const rootTaskRow = (base.taskRows as object[])[0]!
    const objectiveInput = (key: string) => ({
      ...base,
      sourceKey: key,
      finalItem: { ...(base.finalItem as object), content: fixture.finalContent },
      graphRows: [{ ...(base.graphRows as object[])[0], content: fixture.objectiveGraph }],
      taskRows: [rootTaskRow, ...fixture.tasks],
    })
    expect(fixture.objectiveGraph.nodes).toHaveLength(18)
    const analystKey = canonicalTaskGraphSourceKey(finalItemId, 4, 1)
    const projected = projectFinalTaskGraphSourceDetail(objectiveInput(analystKey) as never)
    expect(projected).toMatchObject({ role: 'analyst', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' })
    expect(projected).not.toBeNull()
    expect(projected?.verification?.status).toBe('unavailable')
    const scoutKey = canonicalTaskGraphSourceKey(finalItemId, 4, 0)
    expect(projectFinalTaskGraphSourceDetail(objectiveInput(scoutKey) as never)).toMatchObject({ role: 'scout', resultState: 'valid' })

    const analystInput = objectiveInput(analystKey)
    const wrongType = fixture.tasks.map(task => task.id === 'wave-analyst-task' ? { ...task, taskType: 'analyst' } : task)
    expect(projectFinalTaskGraphSourceDetail({ ...objectiveInput(analystKey), taskRows: [rootTaskRow, ...wrongType] } as never)).toBeNull()
    expect(projectFinalTaskGraphSourceDetail(objectiveInput(canonicalTaskGraphSourceKey(finalItemId, 4, 2)) as never)).toBeNull()

    const mismatchedAnswer = { ...fixture.finalContent, final: { schemaVersion: 'agent-harness.v2.final', response: 'Different answer' } }
    expect(projectFinalTaskGraphSourceDetail({ ...objectiveInput(analystKey),
      finalItem: { ...(base.finalItem as object), content: mismatchedAnswer } } as never)).toBeNull()
    const wrongSchema = { ...fixture.finalContent, final: { schemaVersion: 'wrong-version', response: fixture.finalContent.text } }
    expect(projectFinalTaskGraphSourceDetail({ ...objectiveInput(analystKey),
      finalItem: { ...(base.finalItem as object), content: wrongSchema } } as never)).toBeNull()

    const failedTasks = fixture.tasks.map(task => task.id === 'wave-analyst-task' ? { ...task, status: 'failed' } : task)
    const failedSources = fixture.manifestSources.map(source => source.nodeIndex === 1 ? { ...source, taskStatus: 'failed' } : source)
    const failedContent = { ...fixture.finalContent, taskGraphSources: { ...fixture.finalContent.taskGraphSources, sources: failedSources } }
    expect(projectFinalTaskGraphSourceDetail({ ...objectiveInput(analystKey), taskRows: [rootTaskRow, ...failedTasks],
      finalItem: { ...(base.finalItem as object), content: failedContent } } as never)).toBeNull()

    const failedRoot = rootTaskRow as Record<string, unknown>
    expect(projectFinalTaskGraphSourceDetail({ ...objectiveInput(analystKey),
      taskRows: [{ ...failedRoot, status: 'waiting' }, ...fixture.tasks] } as never)).toBeNull()
  })

  it('validates v3 retired positions as interrupted Scouts and excludes them from current sources', () => {
    const base = input()
    const nodes = [
      graph.nodes[0],
      { key: 'retired-scout', templateId: 'scout', goal: 'PRIVATE_RETIRED_GOAL', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'retired_scout' },
      { key: 'current-scout', templateId: 'scout', goal: 'Find current roles in Berlin', successCriteria: ['Collect evidence'], dependsOn: [], depth: 1, taskId: 'child_2' },
      { key: 'native-control', templateId: 'native_verification', goal: 'Verify evidence', successCriteria: ['Check evidence'], dependsOn: [], depth: 1, taskId: 'control_1' },
    ]
    const currentSource = { sourceKey: canonicalTaskGraphSourceKey(finalItemId, 4, 2), nodeIndex: 2, role: 'scout' as const,
      taskStatus: 'completed' as const, resultState: 'valid' as const, roleResultStatus: 'completed' as const }
    const manifest = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, graphRevision: 4,
      sources: [currentSource], historicalNodeIndices: [0], retiredNodeIndices: [1] }
    const taskRows = [
      ...(base.taskRows as Record<string, unknown>[]),
      { id: 'retired_scout', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'scout', taskType: 'job_discovery', status: 'interrupted',
        goal: 'PRIVATE_RETIRED_GOAL', result: { finalText: 'PRIVATE_RETIRED_RESULT', receiptEventId: 'PRIVATE_RECEIPT' }, hasResult: true, updatedAt },
      { id: 'child_2', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'scout', taskType: 'job_discovery', status: 'completed',
        goal: 'Find current roles in Berlin', result: { structuredResult: { role: 'scout', status: 'completed', summary: 'PRIVATE_CURRENT_SUMMARY' } }, hasResult: true, updatedAt },
      { id: 'control_1', sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, role: 'auditor', taskType: 'native_verification', status: 'completed',
        goal: 'Verify evidence', result: null, hasResult: false, updatedAt },
    ]
    const query = (value: unknown = manifest, scopedRows: readonly unknown[] = taskRows, scopedNodes: readonly unknown[] = nodes,
      selectedKey = currentSource.sourceKey) => projectFinalTaskGraphSourceDetail({
      ...base,
      sourceKey: selectedKey,
      finalItem: { ...(base.finalItem as object), content: { taskGraphSources: value } },
      graphRows: [{ ...(base.graphRows as object[])[0], content: { ...graph, nodes: scopedNodes } }],
      taskRows: scopedRows,
    } as never)

    const projected = query()
    expect(projected).toMatchObject({ role: 'scout', taskStatus: 'completed', resultState: 'valid' })
    const serialized = JSON.stringify(projected)
    for (const privateValue of ['retired_scout', 'PRIVATE_RETIRED_GOAL', 'PRIVATE_RETIRED_RESULT', 'PRIVATE_RECEIPT', 'PRIVATE_CURRENT_SUMMARY']) {
      expect(serialized).not.toContain(privateValue)
    }
    expect(query(manifest, taskRows, nodes, canonicalTaskGraphSourceKey(finalItemId, 4, 1))).toBeNull()

    const retired = taskRows.find(row => row.id === 'retired_scout')!
    const replaceRetired = (overrides: Record<string, unknown>) => query(manifest,
      taskRows.map(row => row.id === 'retired_scout' ? { ...retired, ...overrides } : row))
    expect(replaceRetired({ status: 'completed' })).toBeNull()
    expect(replaceRetired({ role: 'analyst' })).toBeNull()
    expect(replaceRetired({ taskType: 'scout' })).toBeNull()
    expect(replaceRetired({ parentTaskId: 'child_2' })).toBeNull()
    expect(query({ ...manifest, retiredNodeIndices: [3] })).toBeNull()
    expect(query(manifest, taskRows, nodes.map((node, index) => index === 1 ? { ...node!, templateId: 'analyst' } : node!))).toBeNull()
  })
})

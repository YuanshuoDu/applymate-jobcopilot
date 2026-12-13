import { projectFinalAnswerDisplayContent, type FinalAnswerDisplayContent } from './final-answer-evidence-projection'
import { isFinalTaskGraphArtifactVersionProof, TASK_GRAPH_FINAL_ARTIFACT_MANIFEST_SCHEMA,
  TASK_GRAPH_FINAL_ANALYST_FRESH_PLAN_STORAGE_SCHEMA, TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA,
  type TaskGraphFinalAnalystReplacementPositions } from '@jobcopilot/agent-protocol'
import { projectFinalTaskGraphFreshPlanManifest } from './final-task-graph-fresh-plan-manifest'

export const TASK_GRAPH_SOURCES_SCHEMA_VERSION = 'agent-harness.v2.task-graph-sources.v1' as const
export const TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2 = 'agent-harness.v2.task-graph-sources.v2' as const
export const TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3 = 'agent-harness.v2.task-graph-sources.v3' as const
export const TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4 = TASK_GRAPH_FINAL_ARTIFACT_MANIFEST_SCHEMA
export const TASK_GRAPH_SOURCES_SCHEMA_VERSION_V6 = TASK_GRAPH_FINAL_ANALYST_FRESH_PLAN_STORAGE_SCHEMA

export const TASK_GRAPH_SOURCE_ROLES = ['scout', 'analyst', 'writer', 'reviewer', 'prepare', 'unsupported'] as const
export const TASK_GRAPH_SOURCE_TASK_STATUSES = ['queued', 'running', 'retrying', 'waiting', 'waiting_for_user', 'completed', 'failed', 'interrupted', 'cancelled', 'closed'] as const
export const TASK_GRAPH_SOURCE_RESULT_STATES = ['valid', 'missing', 'invalid', 'unsupported_role', 'not_terminal'] as const
export const TASK_GRAPH_SOURCE_ROLE_RESULT_STATUSES = ['completed', 'partial'] as const

export type TaskGraphSourceRole = typeof TASK_GRAPH_SOURCE_ROLES[number]
export type TaskGraphSourceTaskStatus = typeof TASK_GRAPH_SOURCE_TASK_STATUSES[number]
export type TaskGraphSourceResultState = typeof TASK_GRAPH_SOURCE_RESULT_STATES[number]
export type TaskGraphSourceRoleResultStatus = typeof TASK_GRAPH_SOURCE_ROLE_RESULT_STATUSES[number]
export type FinalTaskGraphSource = Readonly<{
  sourceKey: string
  nodeIndex: number
  role: TaskGraphSourceRole
  taskStatus: TaskGraphSourceTaskStatus
  resultState: TaskGraphSourceResultState
  roleResultStatus?: TaskGraphSourceRoleResultStatus
  artifactVersionProof?: string
}>
export type FinalTaskGraphSourceManifestV1 = Readonly<{
  schemaVersion: typeof TASK_GRAPH_SOURCES_SCHEMA_VERSION
  graphRevision: number
  sources: readonly FinalTaskGraphSource[]
}>
export type FinalTaskGraphSourceManifestV2 = Readonly<{
  schemaVersion: typeof TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2
  graphRevision: number
  sources: readonly FinalTaskGraphSource[]
  historicalNodeIndices: readonly number[]
}>
export type FinalTaskGraphSourceManifestV3 = Readonly<{
  schemaVersion: typeof TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3
  graphRevision: number
  sources: readonly FinalTaskGraphSource[]
  historicalNodeIndices: readonly number[]
  retiredNodeIndices: readonly number[]
}>
export type FinalTaskGraphSourceManifestV4 = Omit<FinalTaskGraphSourceManifestV3, 'schemaVersion'> & Readonly<{
  schemaVersion: typeof TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4
}>
export type FinalTaskGraphSourceManifest = FinalTaskGraphSourceManifestV1 | FinalTaskGraphSourceManifestV2 | FinalTaskGraphSourceManifestV3 | FinalTaskGraphSourceManifestV4

export type FinalAnswerWithTaskGraphSources = FinalAnswerDisplayContent & Readonly<{ taskGraphSources?: FinalTaskGraphSourceManifest }>

/** Checks Worker-generated item-bound keys with browser APIs; missing crypto fails closed. */
export async function isCanonicalTaskGraphSourceManifestWeb(finalItemId: string, manifest: FinalTaskGraphSourceManifest): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle || typeof globalThis.btoa !== 'function') return false
  try {
    const encoder = new TextEncoder()
    for (const source of manifest.sources) {
      const input = `taskGraphSource:v1\0${finalItemId}\0${manifest.graphRevision}\0${source.nodeIndex}`
      const digest = new Uint8Array(await subtle.digest('SHA-256', encoder.encode(input)))
      let binary = ''
      for (const byte of digest) binary += String.fromCharCode(byte)
      const key = `src_${globalThis.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
      if (source.sourceKey !== key) return false
    }
    return true
  } catch { return false }
}

const TERMINAL = new Set<TaskGraphSourceTaskStatus>(['completed', 'failed', 'interrupted', 'cancelled', 'closed'])
const NONTERMINAL = new Set<TaskGraphSourceTaskStatus>(['queued', 'running', 'retrying', 'waiting', 'waiting_for_user'])
const SOURCE_KEY = /^src_[A-Za-z0-9_-]{43}$/
const ANALYST_REPLACEMENT_KEYS = ['analystReplacement', 'graphRevision', 'historicalNodeIndices', 'retiredNodeIndices', 'schemaVersion', 'sources']

/** Projects the versioned public sibling manifest; it deliberately contains no record IDs or prose. */
export function parseFinalTaskGraphSourceManifest(value: unknown): FinalTaskGraphSourceManifest | null {
  const row = record(value)
  if (!row) return null
  if (exactKeys(row, ANALYST_REPLACEMENT_KEYS)) {
    if (row.schemaVersion === TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA) return projectAnalystReplacementManifest(row)
    if (row.schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION_V6) return projectFinalTaskGraphFreshPlanManifest(row, projectAnalystReplacementManifest)
  }
  const v1Shape = exactKeys(row, ['graphRevision', 'schemaVersion', 'sources'])
  const v2Shape = !v1Shape && exactKeys(row, ['graphRevision', 'historicalNodeIndices', 'schemaVersion', 'sources'])
  const extendedShape = !v1Shape && !v2Shape && exactKeys(row, ['graphRevision', 'historicalNodeIndices', 'retiredNodeIndices', 'schemaVersion', 'sources'])
  if (!v1Shape && !v2Shape && !extendedShape) return null
  const schemaVersion = row.schemaVersion
  const v3Shape = extendedShape && schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3
  const v4Shape = extendedShape && schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4
  if (v1Shape ? schemaVersion !== TASK_GRAPH_SOURCES_SCHEMA_VERSION
    : v2Shape ? schemaVersion !== TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2 : !v3Shape && !v4Shape) return null

  const graphRevision = row.graphRevision
  const sourceRows = denseData(row.sources, 1, 8)
  if (!integer(graphRevision, 1, Number.MAX_SAFE_INTEGER) || !sourceRows) return null

  const sources: FinalTaskGraphSource[] = []
  const keys = new Set<string>(), indexes = new Set<number>()
  let hasArtifactProof = false
  let previousIndex = -1
  for (const value of sourceRows) {
    const source = record(value)
    if (!source) return null
    const hasResultStatus = Object.hasOwn(source, 'roleResultStatus')
    const hasArtifactVersionProof = Object.hasOwn(source, 'artifactVersionProof')
    const expected = hasResultStatus
      ? ['nodeIndex', 'resultState', 'role', 'roleResultStatus', 'sourceKey', 'taskStatus']
      : ['nodeIndex', 'resultState', 'role', 'sourceKey', 'taskStatus']
    if (hasArtifactVersionProof) expected.push('artifactVersionProof')
    if (!exactKeys(source, expected) || v1Shape && hasArtifactVersionProof || v2Shape && hasArtifactVersionProof
      || hasArtifactVersionProof && (!v4Shape || !isFinalTaskGraphArtifactVersionProof(source.artifactVersionProof)
        || source.role !== 'writer' && source.role !== 'reviewer' || source.taskStatus !== 'completed'
        || source.resultState !== 'valid' || source.roleResultStatus !== 'completed')
      || typeof source.sourceKey !== 'string' || !SOURCE_KEY.test(source.sourceKey)
      || !integer(source.nodeIndex, 0, 7) || source.nodeIndex <= previousIndex || indexes.has(source.nodeIndex)
      || keys.has(source.sourceKey) || !oneOf(source.role, TASK_GRAPH_SOURCE_ROLES)
      || !oneOf(source.taskStatus, TASK_GRAPH_SOURCE_TASK_STATUSES) || !oneOf(source.resultState, TASK_GRAPH_SOURCE_RESULT_STATES)
      || hasResultStatus && !oneOf(source.roleResultStatus, TASK_GRAPH_SOURCE_ROLE_RESULT_STATUSES)
      || !coherentOutcome(source as unknown as FinalTaskGraphSource)) return null
    hasArtifactProof ||= hasArtifactVersionProof
    previousIndex = source.nodeIndex
    indexes.add(source.nodeIndex)
    keys.add(source.sourceKey)
    sources.push({ sourceKey: source.sourceKey, nodeIndex: source.nodeIndex, role: source.role as TaskGraphSourceRole,
      taskStatus: source.taskStatus as TaskGraphSourceTaskStatus, resultState: source.resultState as TaskGraphSourceResultState,
      ...(hasResultStatus ? { roleResultStatus: source.roleResultStatus as TaskGraphSourceRoleResultStatus } : {}),
      ...(hasArtifactVersionProof ? { artifactVersionProof: source.artifactVersionProof as string } : {}) })
  }

  if (v1Shape) return { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision, sources }

  const historicalRows = denseData(row.historicalNodeIndices, extendedShape ? 0 : 1, 8)
  if (!historicalRows || sourceRows.length + historicalRows.length > 8) return null
  const historicalNodeIndices: number[] = []
  previousIndex = -1
  for (const nodeIndex of historicalRows) {
    if (!integer(nodeIndex, 0, 7) || nodeIndex <= previousIndex || indexes.has(nodeIndex)) return null
    previousIndex = nodeIndex
    indexes.add(nodeIndex)
    historicalNodeIndices.push(nodeIndex)
  }
  if (v2Shape) return { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, graphRevision, sources, historicalNodeIndices }

  const retiredRows = denseData(row.retiredNodeIndices, v4Shape ? 0 : 1, 8)
  if (!retiredRows || sourceRows.length + historicalRows.length + retiredRows.length > 8) return null
  const retiredNodeIndices: number[] = []
  previousIndex = -1
  for (const nodeIndex of retiredRows) {
    if (!integer(nodeIndex, 0, 7) || nodeIndex <= previousIndex || indexes.has(nodeIndex)) return null
    previousIndex = nodeIndex
    indexes.add(nodeIndex)
    retiredNodeIndices.push(nodeIndex)
  }
  if (v4Shape) return hasArtifactProof
    ? { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, graphRevision, sources, historicalNodeIndices, retiredNodeIndices } : null
  return { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, graphRevision, sources, historicalNodeIndices, retiredNodeIndices }
}

export function parseFinalTaskGraphAnalystReplacementProof(value: unknown): (TaskGraphFinalAnalystReplacementPositions & { proof: string }) | null {
  const row = record(value)
  if (!row || !exactKeys(row, ANALYST_REPLACEMENT_KEYS) || row.schemaVersion !== TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA) return null
  const proofRow = record(row.analystReplacement)
  if (!proofRow || !exactKeys(proofRow, ['originalNodeIndex', 'repairNodeIndex', 'replacementNodeIndex', 'proof'])) return null
  const { originalNodeIndex, repairNodeIndex, replacementNodeIndex, proof } = proofRow
  return integer(originalNodeIndex, 0, 7) && integer(repairNodeIndex, originalNodeIndex + 1, 7)
    && integer(replacementNodeIndex, repairNodeIndex + 1, 7) && typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof)
    ? { originalNodeIndex, repairNodeIndex, replacementNodeIndex, proof } : null
}

function projectAnalystReplacementManifest(row: Record<string, unknown>): FinalTaskGraphSourceManifest | null {
  const proof = parseFinalTaskGraphAnalystReplacementProof(row), retired = denseData(row.retiredNodeIndices, 0, 8)
  if (!proof || !retired || !denseData(row.sources, 1, 8)) return null
  const { graphRevision, sources, historicalNodeIndices, retiredNodeIndices } = row
  const base = { graphRevision, sources, historicalNodeIndices }
  const manifest = parseFinalTaskGraphSourceManifest({ ...base, retiredNodeIndices, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4 })
    ?? parseFinalTaskGraphSourceManifest(retired.length
      ? { ...base, retiredNodeIndices, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3 }
      : { ...base, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2 })
  if (!manifest || manifest.schemaVersion === TASK_GRAPH_SOURCES_SCHEMA_VERSION
    || !manifest.historicalNodeIndices.includes(proof.originalNodeIndex) || !manifest.historicalNodeIndices.includes(proof.repairNodeIndex)
    || !manifest.sources.some(source => source.nodeIndex === proof.replacementNodeIndex && source.role === 'analyst'
      && source.taskStatus === 'completed' && source.resultState === 'valid' && source.roleResultStatus === 'completed')) return null
  return manifest
}

/** Keeps the strict final-answer DTO and adds only the bounded public sidecar. */
export function projectFinalAnswerWithTaskGraphSources(value: unknown): FinalAnswerWithTaskGraphSources | null {
  const row = record(value)
  if (!row || Object.keys(row).some(key => !['text', 'summary', 'answerEvidence', 'taskGraphSources'].includes(key))) return null
  const answer = projectFinalAnswerDisplayContent({ text: row.text,
    ...(Object.hasOwn(row, 'summary') ? { summary: row.summary } : {}),
    ...(Object.hasOwn(row, 'answerEvidence') ? { answerEvidence: row.answerEvidence } : {}) })
  if (!answer) return null
  const taskGraphSources = parseFinalTaskGraphSourceManifest(row.taskGraphSources)
  return { ...answer, ...(taskGraphSources ? { taskGraphSources } : {}) }
}

function coherentOutcome(source: FinalTaskGraphSource): boolean {
  if (source.resultState === 'valid') return source.role !== 'unsupported' && TERMINAL.has(source.taskStatus)
    && source.roleResultStatus !== undefined
    && ((source.role === 'writer' || source.role === 'reviewer') ? source.roleResultStatus === 'completed' : true)
  if (source.roleResultStatus !== undefined) return false
  if (source.resultState === 'unsupported_role') return source.role === 'unsupported'
  if (source.role === 'unsupported') return false
  return source.resultState === 'not_terminal' ? NONTERMINAL.has(source.taskStatus) : TERMINAL.has(source.taskStatus)
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    return (prototype === Object.prototype || prototype === null) && Object.getOwnPropertySymbols(value).length === 0
      ? value as Record<string, unknown> : null
  } catch { return null }
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  try {
    const keys = Reflect.ownKeys(value)
    return keys.length === expected.length && keys.every(key => typeof key === 'string' && expected.includes(key)
      && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))
  } catch { return false }
}

function denseData(value: unknown, min: number, max: number): unknown[] | null {
  try {
    if (!Array.isArray(value)) return null
    const length = Object.getOwnPropertyDescriptor(value, 'length')?.value
    if (!integer(length, min, max) || Reflect.ownKeys(value).length !== length + 1) return null
    const values: unknown[] = []
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null
      values.push(descriptor.value)
    }
    return values
  } catch { return null }
}

function integer(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max
}

function oneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === 'string' && values.includes(value as T)
}

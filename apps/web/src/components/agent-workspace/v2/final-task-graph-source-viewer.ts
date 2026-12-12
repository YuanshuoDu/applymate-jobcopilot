import { parseTaskGraphVerificationSummary, type TaskGraphVerificationDisplayNode } from '@jobcopilot/agent-protocol'
import {
  parseFinalTaskGraphSourceManifest,
  TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4,
  TASK_GRAPH_SOURCE_RESULT_STATES,
  TASK_GRAPH_SOURCE_ROLES,
  TASK_GRAPH_SOURCE_ROLE_RESULT_STATUSES,
  TASK_GRAPH_SOURCE_TASK_STATUSES,
  type TaskGraphSourceResultState,
  type TaskGraphSourceRole,
  type TaskGraphSourceRoleResultStatus,
  type TaskGraphSourceTaskStatus,
} from '@/lib/agent/session/final-task-graph-source-manifest'
import { validArtifactRef, type DraftArtifactRef } from './draft-artifact-projection'

export interface FinalTaskGraphSourceDetail {
  readonly goal: string
  readonly role: TaskGraphSourceRole
  readonly taskStatus: TaskGraphSourceTaskStatus
  readonly resultState: TaskGraphSourceResultState
  readonly roleResultStatus?: TaskGraphSourceRoleResultStatus
  readonly artifactRef?: DraftArtifactRef
  readonly verification: TaskGraphVerificationDisplayNode
}

type ArtifactViewerIdentity = Readonly<{
  sessionId: string
  finalItemId: string
  sourceKey: string
  artifactRef: DraftArtifactRef
}>

export function parseFinalTaskGraphSourceDetailResponse(value: unknown): FinalTaskGraphSourceDetail | null {
  const root = record(value), task = root ? record(root.task) : null
  if (!root || !exactKeys(root, ['task']) || !task) return null
  const hasArtifactRef = Object.hasOwn(task, 'artifactRef')
  const hasRoleResultStatus = Object.hasOwn(task, 'roleResultStatus')
  const keys = [...(hasArtifactRef ? ['artifactRef'] : []), 'goal', 'resultState', 'role',
    ...(hasRoleResultStatus ? ['roleResultStatus'] : []), 'taskStatus', 'verification']
  if (!exactKeys(task, keys) || typeof task.goal !== 'string' || !task.goal.trim() || task.goal.length > 240 || task.goal.trim() !== task.goal
    || !oneOf(task.role, TASK_GRAPH_SOURCE_ROLES) || !oneOf(task.taskStatus, TASK_GRAPH_SOURCE_TASK_STATUSES)
    || !oneOf(task.resultState, TASK_GRAPH_SOURCE_RESULT_STATES)
    || hasRoleResultStatus && !oneOf(task.roleResultStatus, TASK_GRAPH_SOURCE_ROLE_RESULT_STATUSES)
    || hasArtifactRef && !validArtifactRef(task.artifactRef)
    || hasArtifactRef && (!['writer', 'reviewer'].includes(String(task.role)) || task.taskStatus !== 'completed'
      || task.resultState !== 'valid' || task.roleResultStatus !== 'completed')
    || !coherent(task as unknown as FinalTaskGraphSourceDetail)) return null
  const verification = parseTaskGraphVerificationSummary({ schemaVersion: 1, nodes: [task.verification] }, 1)?.nodes[0]
  if (verification === undefined) return null
  return { goal: task.goal, role: task.role as TaskGraphSourceRole, taskStatus: task.taskStatus as TaskGraphSourceTaskStatus,
    resultState: task.resultState as TaskGraphSourceResultState,
    ...(task.roleResultStatus ? { roleResultStatus: task.roleResultStatus as TaskGraphSourceRoleResultStatus } : {}),
    ...(hasArtifactRef ? { artifactRef: task.artifactRef as DraftArtifactRef } : {}), verification }
}

function sourceHasVersionProof(manifest: ReturnType<typeof parseFinalTaskGraphSourceManifest>, source: unknown): boolean {
  const row = record(source)
  if (!manifest || manifest.schemaVersion !== TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4 || !row) return false
  const listed = manifest.sources.find(candidate => candidate.sourceKey === row.sourceKey && candidate.nodeIndex === row.nodeIndex)
  return !!listed && listed.role === row.role && listed.taskStatus === row.taskStatus && listed.resultState === row.resultState
    && listed.roleResultStatus === row.roleResultStatus && listed.artifactVersionProof === row.artifactVersionProof
    && (listed.role === 'writer' || listed.role === 'reviewer') && listed.taskStatus === 'completed'
    && listed.resultState === 'valid' && listed.roleResultStatus === 'completed'
    && typeof listed.artifactVersionProof === 'string' && listed.artifactVersionProof.length > 0
}

export function viewableSourceArtifactRef(manifest: ReturnType<typeof parseFinalTaskGraphSourceManifest>, source: unknown,
  detail: FinalTaskGraphSourceDetail | null): DraftArtifactRef | null {
  return detail && sourceHasVersionProof(manifest, source) && sourceDetailMatchesSource(source, detail)
    && validArtifactRef(detail.artifactRef) ? detail.artifactRef : null
}

function sourceDetailMatchesSource(source: unknown, detail: FinalTaskGraphSourceDetail): boolean {
  const row = record(source)
  return !!row && row.role === detail.role && row.taskStatus === detail.taskStatus && row.resultState === detail.resultState
    && row.roleResultStatus === detail.roleResultStatus
}

export function artifactViewerKey(identity: ArtifactViewerIdentity): string {
  const ref = identity.artifactRef
  return JSON.stringify([identity.sessionId, identity.finalItemId, identity.sourceKey, ref.artifactId, ref.version, ref.contentHash, ref.sourceDigest])
}

function coherent(source: FinalTaskGraphSourceDetail): boolean {
  const terminal = ['completed', 'failed', 'interrupted', 'cancelled', 'closed'].includes(source.taskStatus)
  const nonterminal = ['queued', 'running', 'retrying', 'waiting', 'waiting_for_user'].includes(source.taskStatus)
  if (source.resultState === 'valid') return source.role !== 'unsupported' && terminal && source.roleResultStatus !== undefined
    && ((source.role === 'writer' || source.role === 'reviewer') ? source.roleResultStatus === 'completed' : true)
  if (source.roleResultStatus !== undefined) return false
  if (source.resultState === 'unsupported_role') return source.role === 'unsupported'
  if (source.role === 'unsupported') return false
  return source.resultState === 'not_terminal' ? nonterminal : terminal
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  try { const keys = Reflect.ownKeys(value); return keys.length === expected.length && keys.every(key => typeof key === 'string'
    && expected.includes(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value')) } catch { return false }
}
function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null } catch { return null }
}
function oneOf<T extends string>(value: unknown, values: readonly T[]): value is T { return typeof value === 'string' && values.includes(value as T) }

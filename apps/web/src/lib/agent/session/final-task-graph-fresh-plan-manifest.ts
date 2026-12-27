import {
  parseTaskGraphFinalAnalystFreshPlanProofPositions,
  TASK_GRAPH_FINAL_ANALYST_FRESH_PLAN_STORAGE_SCHEMA,
  TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA,
  type TaskGraphFinalAnalystFreshPlanProofPositions,
} from '@jobcopilot/agent-protocol'

import type { FinalTaskGraphSourceManifest } from './final-task-graph-source-manifest'

const MANIFEST_KEYS = ['analystReplacement', 'graphRevision', 'historicalNodeIndices', 'retiredNodeIndices', 'schemaVersion', 'sources']
const PROOF_KEYS = ['admissionDigest', 'originalNodeIndex', 'repairNodeIndex', 'replacementNodeIndex', 'scoutRemap', 'proof']

export type FinalTaskGraphFreshPlanProof = TaskGraphFinalAnalystFreshPlanProofPositions & Readonly<{ proof: string }>

export function parseFinalTaskGraphFreshPlanProof(value: unknown): FinalTaskGraphFreshPlanProof | null {
  const row = record(value)
  if (!row || !exactKeys(row, MANIFEST_KEYS) || row.schemaVersion !== TASK_GRAPH_FINAL_ANALYST_FRESH_PLAN_STORAGE_SCHEMA) return null
  const proofRow = record(row.analystReplacement)
  if (!proofRow || !exactKeys(proofRow, PROOF_KEYS)) return null
  const { proof, ...candidate } = proofRow
  const positions = parseTaskGraphFinalAnalystFreshPlanProofPositions(candidate)
  return positions && typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof) ? { ...positions, proof } : null
}

export function projectFinalTaskGraphFreshPlanManifest(row: Record<string, unknown>,
  projectReplacement: (row: Record<string, unknown>) => FinalTaskGraphSourceManifest | null): FinalTaskGraphSourceManifest | null {
  const proof = parseFinalTaskGraphFreshPlanProof(row)
  if (!proof) return null
  const { originalNodeIndex, repairNodeIndex, replacementNodeIndex, proof: digest } = proof
  const manifest = projectReplacement({ ...row, schemaVersion: TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA,
    analystReplacement: { originalNodeIndex, repairNodeIndex, replacementNodeIndex, proof: digest } })
  return manifest && freshPlanSourceProjectionMatches(manifest, proof) ? manifest : null
}

export function freshPlanSourceProjectionMatches(manifest: FinalTaskGraphSourceManifest,
  positions: TaskGraphFinalAnalystFreshPlanProofPositions): boolean {
  if (!('historicalNodeIndices' in manifest)) return false
  return positions.scoutRemap.every(pair => manifest.historicalNodeIndices.includes(pair.originalNodeIndex)
    && manifest.sources.some(source => source.nodeIndex === pair.freshNodeIndex && source.role === 'scout'
      && source.taskStatus === 'completed' && source.resultState === 'valid' && source.roleResultStatus === 'completed'))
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
    return keys.length === expected.length && keys.every(key => {
      if (typeof key !== 'string' || !expected.includes(key)) return false
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return !!descriptor && Object.hasOwn(descriptor, 'value') && descriptor.enumerable === true
    })
  } catch { return false }
}

import { describe, expect, it } from 'vitest'

import { parseFinalTaskGraphFreshPlanProof, freshPlanSourceProjectionMatches } from './final-task-graph-fresh-plan-manifest'

const source = (nodeIndex: number, role: 'scout' | 'analyst') => ({
  sourceKey: 'src_' + String.fromCharCode(65 + nodeIndex).repeat(43), nodeIndex, role,
  taskStatus: 'completed' as const, resultState: 'valid' as const, roleResultStatus: 'completed' as const,
})
const positions = {
  originalNodeIndex: 2, repairNodeIndex: 3, replacementNodeIndex: 6,
  scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4 }, { originalNodeIndex: 1, freshNodeIndex: 5 }],
  admissionDigest: 'a'.repeat(64),
}
const v6 = {
  schemaVersion: 'agent-harness.v2.task-graph-sources.v6',
  graphRevision: 4,
  historicalNodeIndices: [0, 1, 2, 3],
  retiredNodeIndices: [],
  sources: [source(4, 'scout'), source(5, 'scout'), source(6, 'analyst')],
  analystReplacement: { ...positions, proof: 'b'.repeat(64) },
} as const
const publicManifest = {
  schemaVersion: 'agent-harness.v2.task-graph-sources.v2',
  graphRevision: 4,
  historicalNodeIndices: [0, 1, 2, 3],
  sources: v6.sources,
} as const

describe('V6 fresh-plan final source sidecar', () => {
  it('parses only the exact private envelope and exposes no extra proof fields', () => {
    expect(parseFinalTaskGraphFreshPlanProof(v6)).toEqual({ ...positions, proof: v6.analystReplacement.proof })
    for (const value of [
      { ...v6, extra: true },
      { ...v6, analystReplacement: { ...v6.analystReplacement, extra: true } },
      { ...v6, analystReplacement: { ...v6.analystReplacement, proof: 'bad' } },
      { ...v6, analystReplacement: { ...v6.analystReplacement,
        scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4 }, { originalNodeIndex: 0, freshNodeIndex: 5 }] } },
    ]) expect(parseFinalTaskGraphFreshPlanProof(value)).toBeNull()
  })

  it('rejects accessors and non-enumerable entries without invoking getters', () => {
    let invoked = false
    const getterEnvelope = { ...v6 }
    Object.defineProperty(getterEnvelope, 'analystReplacement', { enumerable: true, get: () => { invoked = true; throw Error('private') } })
    expect(parseFinalTaskGraphFreshPlanProof(getterEnvelope)).toBeNull()
    const getterProof = { ...v6.analystReplacement }
    Object.defineProperty(getterProof, 'proof', { enumerable: true, get: () => { invoked = true; throw Error('private') } })
    expect(parseFinalTaskGraphFreshPlanProof({ ...v6, analystReplacement: getterProof })).toBeNull()
    const hiddenEnvelope = { ...v6 }
    Object.defineProperty(hiddenEnvelope, 'schemaVersion', { value: v6.schemaVersion, enumerable: false })
    expect(parseFinalTaskGraphFreshPlanProof(hiddenEnvelope)).toBeNull()
    const hiddenProof = { ...v6.analystReplacement }
    Object.defineProperty(hiddenProof, 'proof', { value: v6.analystReplacement.proof, enumerable: false })
    expect(parseFinalTaskGraphFreshPlanProof({ ...v6, analystReplacement: hiddenProof })).toBeNull()
    expect(invoked).toBe(false)
  })

  it('requires every old mapped Scout to be omitted as history and every fresh Scout to remain current', () => {
    const proof = parseFinalTaskGraphFreshPlanProof(v6)!
    expect(freshPlanSourceProjectionMatches(publicManifest, proof)).toBe(true)
    expect(freshPlanSourceProjectionMatches({ ...publicManifest, historicalNodeIndices: [1, 2, 3] }, proof)).toBe(false)
    expect(freshPlanSourceProjectionMatches({ ...publicManifest, sources: publicManifest.sources.filter(row => row.nodeIndex !== 4) }, proof)).toBe(false)
    expect(freshPlanSourceProjectionMatches({ ...publicManifest, sources: publicManifest.sources.map(row =>
      row.nodeIndex === 4 ? { ...row, role: 'analyst' as const } : row) }, proof)).toBe(false)
  })
})

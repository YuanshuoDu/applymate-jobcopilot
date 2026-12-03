import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA } from '@jobcopilot/agent-protocol'

import { isCanonicalTaskGraphSourceManifestWeb, parseFinalTaskGraphSourceManifest, TASK_GRAPH_SOURCES_SCHEMA_VERSION,
  TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4,
  TASK_GRAPH_SOURCES_SCHEMA_VERSION_V6 } from './final-task-graph-source-manifest'

const key = (letter: string) => `src_${letter.repeat(43)}`
const valid = {
  schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION,
  graphRevision: 4,
  sources: [
    { sourceKey: key('A'), nodeIndex: 0, role: 'scout', taskStatus: 'completed', resultState: 'valid', roleResultStatus: 'completed' },
    { sourceKey: key('B'), nodeIndex: 2, role: 'analyst', taskStatus: 'failed', resultState: 'missing' },
  ],
}

describe('parseFinalTaskGraphSourceManifest', () => {
  it('projects a closed private replacement as the existing v2 public source list', () => {
    const publicManifest = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, graphRevision: 4, historicalNodeIndices: [1, 2],
      sources: [valid.sources[0], { ...valid.sources[0], sourceKey: key('C'), role: 'analyst', nodeIndex: 3 }] }
    const proof = { originalNodeIndex: 1, repairNodeIndex: 2, replacementNodeIndex: 3, proof: '2'.repeat(64) }
    const stored = { ...publicManifest, retiredNodeIndices: [], schemaVersion: TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA,
      analystReplacement: proof }
    expect(parseFinalTaskGraphSourceManifest(stored)).toEqual(publicManifest)
    expect(parseFinalTaskGraphSourceManifest({ ...stored, historicalNodeIndices: [1] })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...stored, analystReplacement: { ...proof, taskId: 'private' } })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...stored, analystReplacement: { ...proof, replacementNodeIndex: 2 } })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...stored, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2 })).toBeNull()
  })

  it('projects a closed V6 fresh-plan proof without exposing its remap or digests', () => {
    const publicManifest = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, graphRevision: 4, historicalNodeIndices: [0, 1, 2, 3],
      sources: [{ ...valid.sources[0]!, nodeIndex: 4, sourceKey: key('C') }, { ...valid.sources[0]!, nodeIndex: 5, sourceKey: key('D') },
        { ...valid.sources[0]!, nodeIndex: 6, sourceKey: key('E'), role: 'analyst' }] }
    const analystReplacement = { originalNodeIndex: 2, repairNodeIndex: 3, replacementNodeIndex: 6,
      scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4 }, { originalNodeIndex: 1, freshNodeIndex: 5 }],
      admissionDigest: 'a'.repeat(64), proof: 'b'.repeat(64) }
    const stored = { ...publicManifest, retiredNodeIndices: [], schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V6, analystReplacement }
    expect(parseFinalTaskGraphSourceManifest(stored)).toEqual(publicManifest)
    expect(JSON.stringify(parseFinalTaskGraphSourceManifest(stored))).not.toMatch(/analystReplacement|scoutRemap|admissionDigest|proof|originalNodeIndex|freshNodeIndex/)
    for (const proof of [
      { ...analystReplacement, extra: true },
      { ...analystReplacement, scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4 }, { originalNodeIndex: 0, freshNodeIndex: 5 }] },
      { ...analystReplacement, scoutRemap: [{ originalNodeIndex: 0, freshNodeIndex: 4, taskId: 'private' }] },
      { ...analystReplacement, admissionDigest: 'bad' },
      { ...analystReplacement, replacementNodeIndex: 3 },
    ]) expect(parseFinalTaskGraphSourceManifest({ ...stored, analystReplacement: proof })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...stored, historicalNodeIndices: [1, 2, 3] })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...stored, sources: publicManifest.sources.filter(source => source.nodeIndex !== 4) })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...stored, sources: publicManifest.sources.map(source =>
      source.nodeIndex === 4 ? { ...source, role: 'analyst' } : source) })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...stored, schemaVersion: 'agent-harness.v2.task-graph-sources.v7' })).toBeNull()
  })

  it('projects only fixed, bounded positional fields and preserves valid outcome enums', () => {
    expect(valid.schemaVersion).toBe('agent-harness.v2.task-graph-sources.v1')
    expect(parseFinalTaskGraphSourceManifest(valid)).toEqual(valid)
    const serialized = JSON.stringify(parseFinalTaskGraphSourceManifest(valid))
    expect(serialized).not.toMatch(/taskId|graphItemId|sessionId|userId|jobId|artifactId|goal|summary|resultText/i)
  })

  it('parses strict v2 historical indices without changing the v1 contract', () => {
    const v2 = { ...valid, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, historicalNodeIndices: [1] }
    expect(parseFinalTaskGraphSourceManifest(v2)).toEqual(v2)
    const tooManySources = Array.from({ length: 9 }, (_, nodeIndex) => ({ ...valid.sources[0]!,
      sourceKey: key(String.fromCharCode(65 + nodeIndex)), nodeIndex }))
    const overlappingSource = { ...valid.sources[1]!, nodeIndex: 1 }
    const cases = [
      { ...v2, extra: true },
      { ...v2, schemaVersion: 'agent-harness.v2.task-graph-sources.v3' },
      { ...v2, sources: tooManySources },
      { ...v2, historicalNodeIndices: [] },
      { ...v2, historicalNodeIndices: [1, 1] },
      { ...v2, historicalNodeIndices: [2, 1] },
      { ...v2, historicalNodeIndices: [8] },
      { ...v2, sources: [valid.sources[0], overlappingSource] },
      { ...v2, historicalNodeIndices: [2] },
      { ...v2, historicalNodeIndices: [1, 3, 4, 5, 6, 7, 0, 2] },
      { ...valid, historicalNodeIndices: [1] },
    ]
    for (const value of cases) expect(parseFinalTaskGraphSourceManifest(value)).toBeNull()
  })

  it('parses v4 opaque artifact proofs with empty history and preserves the exact commitment', () => {
    const v3 = { ...valid, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, historicalNodeIndices: [], retiredNodeIndices: [],
      sources: [{ ...valid.sources[0]!, role: 'writer', artifactVersionProof: `avp_${'a'.repeat(64)}` }, valid.sources[1]!] }
    expect(parseFinalTaskGraphSourceManifest(v3)).toEqual(v3)
    expect(JSON.stringify(parseFinalTaskGraphSourceManifest(v3))).not.toMatch(/artifactId|contentHash|sourceDigest|jobId|taskId/i)
  })

  it('accepts V4 only when at least one eligible terminal artifact proof is present', () => {
    const v3 = { ...valid, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, historicalNodeIndices: [1], retiredNodeIndices: [],
      sources: [{ ...valid.sources[0]!, role: 'reviewer', artifactVersionProof: `avp_${'b'.repeat(64)}` }] }
    const invalidSources = [
      { ...v3.sources[0]!, role: 'scout' },
      { ...v3.sources[0]!, taskStatus: 'failed' },
      { ...v3.sources[0]!, resultState: 'missing', roleResultStatus: undefined },
      { ...v3.sources[0]!, roleResultStatus: 'partial' },
      { ...v3.sources[0]!, artifactVersionProof: 'sha256:bad' },
      { ...v3.sources[0]!, artifactVersionProof: undefined },
      { ...v3.sources[0]!, artifactRef: { artifactId: 'private' } },
    ]
    for (const source of invalidSources) expect(parseFinalTaskGraphSourceManifest({ ...v3, sources: [source] })).toBeNull()
    const proofless = Object.fromEntries(Object.entries(v3.sources[0]!).filter(([key]) => key !== 'artifactVersionProof'))
    expect(parseFinalTaskGraphSourceManifest({ ...v3, sources: [proofless] })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...v3, historicalNodeIndices: [0] })).toBeNull()
  })

  it('parses v3 retired indices with optional history and permits a retirement-only manifest', () => {
    const v3 = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, graphRevision: 4,
      sources: [{ ...valid.sources[1]!, nodeIndex: 2 }], historicalNodeIndices: [0], retiredNodeIndices: [1] }
    expect(parseFinalTaskGraphSourceManifest(v3)).toEqual(v3)
    expect(parseFinalTaskGraphSourceManifest({ ...v3, historicalNodeIndices: [] })).toEqual({ ...v3, historicalNodeIndices: [] })
    const retirementOnly = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, graphRevision: 4,
      sources: [], historicalNodeIndices: [], retiredNodeIndices: [0] }
    expect(parseFinalTaskGraphSourceManifest(retirementOnly)).toBeNull()

    const cases = [
      { ...v3, extra: true },
      { ...v3, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2 },
      { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, graphRevision: 4, sources: [], historicalNodeIndices: [] },
      { ...v3, retiredNodeIndices: [] },
      { ...v3, retiredNodeIndices: [1, 1] },
      { ...v3, sources: [] },
      { ...v3, retiredNodeIndices: [2, 1] },
      { ...v3, retiredNodeIndices: [8] },
      { ...v3, retiredNodeIndices: [2] },
      { ...v3, historicalNodeIndices: [1], retiredNodeIndices: [1] },
      { ...v3, historicalNodeIndices: [2] },
      { ...v3, sources: [{ ...v3.sources[0]!, nodeIndex: 1 }] },
      { ...v3, sources: [{ ...v3.sources[0]!, nodeIndex: 1 }, { ...v3.sources[0]!, nodeIndex: 2, sourceKey: key('C') }] },
    ]
    for (const value of cases) expect(parseFinalTaskGraphSourceManifest(value)).toBeNull()
  })

  it('parses a v4 with both retirement and an artifact proof and rejects overlapping indices', () => {
    const v4 = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, graphRevision: 4,
      historicalNodeIndices: [0], retiredNodeIndices: [1],
      sources: [{ ...valid.sources[0]!, nodeIndex: 2, role: 'writer', artifactVersionProof: `avp_${'a'.repeat(64)}` }] }
    expect(parseFinalTaskGraphSourceManifest(v4)).toEqual(v4)
    expect(parseFinalTaskGraphSourceManifest({ ...v4, retiredNodeIndices: [2] })).toBeNull()
    expect(parseFinalTaskGraphSourceManifest({ ...v4, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3 })).toBeNull()
  })

  it('rejects accessor-backed fields before invoking them', () => {
    let invoked = false
    const accessorManifest = { ...valid }
    Object.defineProperty(accessorManifest, 'schemaVersion', { enumerable: true, get: () => { invoked = true; return valid.schemaVersion } })
    expect(parseFinalTaskGraphSourceManifest(accessorManifest)).toBeNull()
    expect(invoked).toBe(false)

    const accessorRevision = { ...valid }
    Object.defineProperty(accessorRevision, 'graphRevision', { enumerable: true, get: () => { invoked = true; return valid.graphRevision } })
    expect(parseFinalTaskGraphSourceManifest(accessorRevision)).toBeNull()
    expect(invoked).toBe(false)

    const accessorSource = { ...valid.sources[0]! }
    Object.defineProperty(accessorSource, 'nodeIndex', { enumerable: true, get: () => { invoked = true; return 0 } })
    expect(parseFinalTaskGraphSourceManifest({ ...valid, sources: [accessorSource] })).toBeNull()
    expect(invoked).toBe(false)

    const accessorSources = [...valid.sources]
    Object.defineProperty(accessorSources, '0', { enumerable: true, configurable: true,
      get: () => { invoked = true; return valid.sources[0] } })
    expect(parseFinalTaskGraphSourceManifest({ ...valid, sources: accessorSources })).toBeNull()
    expect(invoked).toBe(false)

    const historicalNodeIndices = new Array(1)
    Object.defineProperty(historicalNodeIndices, '0', { enumerable: true, get: () => { invoked = true; return 1 } })
    expect(parseFinalTaskGraphSourceManifest({ ...valid, schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2,
      historicalNodeIndices })).toBeNull()
    expect(invoked).toBe(false)

    const retiredNodeIndices = new Array(1)
    Object.defineProperty(retiredNodeIndices, '0', { enumerable: true, get: () => { invoked = true; return 1 } })
    expect(parseFinalTaskGraphSourceManifest({ schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3, graphRevision: 4,
      sources: [], historicalNodeIndices: [], retiredNodeIndices })).toBeNull()
    expect(invoked).toBe(false)
  })

  it('rejects malformed, extra, oversized, duplicate, or unordered manifest fields', () => {
    const cases = [
      { ...valid, private: 'raw model result' },
      { ...valid, graphRevision: 0 },
      { ...valid, graphRevision: 1.5 },
      { ...valid, sources: [] },
      { ...valid, sources: Array.from({ length: 9 }, (_, nodeIndex) => ({ ...valid.sources[0], sourceKey: key(String.fromCharCode(65 + nodeIndex)), nodeIndex })) },
      { ...valid, sources: [valid.sources[0], { ...valid.sources[1], sourceKey: valid.sources[0]!.sourceKey }] },
      { ...valid, sources: [valid.sources[0], { ...valid.sources[1], nodeIndex: 0 }] },
      { ...valid, sources: [valid.sources[1], valid.sources[0]] },
      { ...valid, sources: [{ ...valid.sources[0], rawTaskId: 'task_private' }] },
      { ...valid, sources: [{ ...valid.sources[0], role: 'model-invented-role' }] },
      { ...valid, sources: [{ ...valid.sources[0], resultState: 'valid', roleResultStatus: undefined }] },
    ]
    for (const value of cases) expect(parseFinalTaskGraphSourceManifest(value)).toBeNull()
  })

  it('enforces result-state, task-state, and role-result coherence', () => {
    const cases = [
      { ...valid.sources[0], role: 'unsupported' },
      { ...valid.sources[0], roleResultStatus: 'partial', role: 'writer' },
      { ...valid.sources[0], taskStatus: 'running' },
      { ...valid.sources[0], resultState: 'not_terminal', roleResultStatus: undefined, taskStatus: 'completed' },
      { ...valid.sources[0], resultState: 'unsupported_role', role: 'scout' },
      { ...valid.sources[0], role: 'unsupported', resultState: 'missing' },
      { ...valid.sources[0], resultState: 'missing', roleResultStatus: 'completed' },
    ]
    for (const source of cases) expect(parseFinalTaskGraphSourceManifest({ ...valid, sources: [source] })).toBeNull()
  })

  it('checks browser SHA-256 keys against Worker base64url output and fails closed without Web Crypto', async () => {
    const finalItemId = 'item-final-1'
    const workerKey = (nodeIndex: number) => `src_${createHash('sha256')
      .update(`taskGraphSource:v1\0${finalItemId}\0${valid.graphRevision}\0${nodeIndex}`).digest('base64url')}`
    const manifest = parseFinalTaskGraphSourceManifest({ ...valid,
      sources: valid.sources.map(source => ({ ...source, sourceKey: workerKey(source.nodeIndex) })) })!
    expect(await isCanonicalTaskGraphSourceManifestWeb(finalItemId, manifest)).toBe(true)
    const v2Manifest = parseFinalTaskGraphSourceManifest({ ...valid,
      schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2, historicalNodeIndices: [1],
      sources: valid.sources.map(source => ({ ...source, sourceKey: workerKey(source.nodeIndex) })) })!
    expect(await isCanonicalTaskGraphSourceManifestWeb(finalItemId, v2Manifest)).toBe(true)
    const v4Manifest = parseFinalTaskGraphSourceManifest({ ...valid,
      schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, historicalNodeIndices: [], retiredNodeIndices: [],
      sources: [{ ...valid.sources[0]!, role: 'writer', artifactVersionProof: `avp_${'c'.repeat(64)}`, sourceKey: workerKey(0) }] })!
    expect(await isCanonicalTaskGraphSourceManifestWeb(finalItemId, v4Manifest)).toBe(true)
    const v3Manifest = parseFinalTaskGraphSourceManifest({ schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V3,
      graphRevision: valid.graphRevision, historicalNodeIndices: [], retiredNodeIndices: [1],
      sources: valid.sources.map((source, index) => ({ ...source, nodeIndex: index + 2, sourceKey: workerKey(index + 2) })) })!
    expect(await isCanonicalTaskGraphSourceManifestWeb(finalItemId, v3Manifest)).toBe(true)
    expect(await isCanonicalTaskGraphSourceManifestWeb('other-item', manifest)).toBe(false)

    const crypto = globalThis.crypto
    vi.stubGlobal('crypto', undefined)
    try { expect(await isCanonicalTaskGraphSourceManifestWeb(finalItemId, manifest)).toBe(false) }
    finally { vi.stubGlobal('crypto', crypto) }
  })
})

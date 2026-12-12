import { describe, expect, it } from 'vitest'

import { TASK_GRAPH_SOURCES_SCHEMA_VERSION, TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2,
  TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, parseFinalTaskGraphSourceManifest } from '@/lib/agent/session/final-task-graph-source-manifest'
import { artifactViewerKey, parseFinalTaskGraphSourceDetailResponse, viewableSourceArtifactRef } from './final-task-graph-source-viewer'

const sourceKey = `src_${'A'.repeat(43)}`
const artifactRef = {
  artifactId: 'private-artifact-id', version: 3, contentHash: 'sha256:' + 'a'.repeat(64), sourceDigest: 'sha256:' + 'b'.repeat(64),
}
const manifestV4 = {
  schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V4, graphRevision: 4, historicalNodeIndices: [], retiredNodeIndices: [],
  sources: [{ sourceKey, nodeIndex: 0, role: 'writer', taskStatus: 'completed', resultState: 'valid',
    roleResultStatus: 'completed', artifactVersionProof: 'avp_' + 'c'.repeat(64) }],
}

function detail(overrides: Record<string, unknown> = {}) {
  return { task: { goal: 'Write a cover letter', role: 'writer', taskStatus: 'completed', resultState: 'valid',
    roleResultStatus: 'completed', verification: { status: 'unavailable' }, artifactRef, ...overrides } }
}

describe('final task graph source viewer proof', () => {
  it('accepts only the exact bounded task detail shape', () => {
    expect(parseFinalTaskGraphSourceDetailResponse(detail())).toMatchObject({ goal: 'Write a cover letter', artifactRef })
    expect(parseFinalTaskGraphSourceDetailResponse({ ...detail(), private: true })).toBeNull()
    expect(parseFinalTaskGraphSourceDetailResponse(detail({ taskId: 'PRIVATE_TASK_ID' }))).toBeNull()
    expect(parseFinalTaskGraphSourceDetailResponse(detail({ role: 'internal-control' }))).toBeNull()
    expect(parseFinalTaskGraphSourceDetailResponse(detail({ goal: 'x'.repeat(241) }))).toBeNull()
    expect(parseFinalTaskGraphSourceDetailResponse(detail({ artifactRef: { ...artifactRef, extra: true } }))).toBeNull()
    expect(parseFinalTaskGraphSourceDetailResponse(detail({ verification: { status: 'passed', taskId: 'PRIVATE' } }))).toBeNull()
  })

  it('shows an artifact only for a matching completed version-proven source', () => {
    const manifest = parseFinalTaskGraphSourceManifest(manifestV4)
    const source = manifest?.sources[0]
    const parsedDetail = parseFinalTaskGraphSourceDetailResponse(detail())
    expect(viewableSourceArtifactRef(manifest, source, parsedDetail)).toEqual(artifactRef)
    expect(viewableSourceArtifactRef(manifest, { ...source, nodeIndex: 1 }, parsedDetail)).toBeNull()
    expect(viewableSourceArtifactRef(manifest, { ...source, role: 'reviewer' }, parsedDetail)).toBeNull()
    expect(viewableSourceArtifactRef(manifest, source, parseFinalTaskGraphSourceDetailResponse(detail({ role: 'reviewer' })))).toBeNull()
    expect(viewableSourceArtifactRef(manifest, source, parseFinalTaskGraphSourceDetailResponse(detail({ artifactRef: undefined })))).toBeNull()

    const legacySource = { sourceKey, nodeIndex: 0, role: 'writer', taskStatus: 'completed', resultState: 'valid',
      roleResultStatus: 'completed' }
    const v1 = parseFinalTaskGraphSourceManifest({ schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION,
      graphRevision: 4, sources: [legacySource] })
    const v2 = parseFinalTaskGraphSourceManifest({ schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION_V2,
      graphRevision: 4, historicalNodeIndices: [1], sources: [legacySource] })
    expect(viewableSourceArtifactRef(v1, source, parsedDetail)).toBeNull()
    expect(viewableSourceArtifactRef(v2, source, parsedDetail)).toBeNull()
  })

  it('binds the viewer key to session, final item, source and complete artifact identity', () => {
    const identity = { sessionId: 'session-1', finalItemId: 'item-1', sourceKey, artifactRef }
    const key = artifactViewerKey(identity)
    expect(artifactViewerKey(identity)).toBe(key)
    for (const changed of [
      { ...identity, sessionId: 'session-2' },
      { ...identity, finalItemId: 'item-2' },
      { ...identity, sourceKey: `src_${'B'.repeat(43)}` },
      { ...identity, artifactRef: { ...artifactRef, version: 4 } },
      { ...identity, artifactRef: { ...artifactRef, contentHash: 'sha256:' + 'd'.repeat(64) } },
      { ...identity, artifactRef: { ...artifactRef, sourceDigest: 'sha256:' + 'e'.repeat(64) } },
    ]) expect(artifactViewerKey(changed)).not.toBe(key)
  })
})

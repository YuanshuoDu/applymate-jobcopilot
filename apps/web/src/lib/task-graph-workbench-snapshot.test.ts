import { parseTaskGraphSnapshot, TASK_GRAPH_SCHEMA_VERSION } from '@jobcopilot/agent-protocol'
import { describe, expect, it, vi } from 'vitest'

import { readWorkbenchTaskGraphSnapshot, WORKBENCH_TASK_GRAPH_READ_OPTIONS } from './task-graph-workbench-snapshot'

const plain = {
  schemaVersion: TASK_GRAPH_SCHEMA_VERSION,
  nodes: [{
    key: 'scout', taskId: 'scout-task', templateId: 'scout', goal: 'Find examples', successCriteria: ['Return examples'],
    dependsOn: [], depth: 1,
  }],
}

describe('Workbench graph snapshot with pinned Root criteria', () => {
  it('keeps the plain graph and validates the Worker UTF-8 limits before stripping a private pin', () => {
    const pin = ['é'.repeat(1_000), 'x'.repeat(512), 'Review one', 'Check two', 'Confirm three']
    const pinned = { ...plain, rootSuccessCriteria: pin }
    const original = JSON.stringify(pinned)
    const snapshot = parseTaskGraphSnapshot(plain)
    expect(snapshot).not.toBeNull()
    expect(readWorkbenchTaskGraphSnapshot(plain)).toEqual({ content: plain, snapshot })
    expect(readWorkbenchTaskGraphSnapshot(pinned)).toEqual({ content: plain, snapshot })
    expect(readWorkbenchTaskGraphSnapshot(original)).toEqual({ content: plain, snapshot })
    expect(JSON.stringify(pinned)).toBe(original)
    expect(parseTaskGraphSnapshot(pinned)).toEqual(snapshot)
    expect(parseTaskGraphSnapshot(pinned, WORKBENCH_TASK_GRAPH_READ_OPTIONS)).toEqual(snapshot)
  })

  it.each([
    { name: 'absent value', pin: undefined },
    { name: 'string', pin: 'Root goal' },
    { name: 'empty array', pin: [] },
    { name: 'empty criterion', pin: [''] },
    { name: 'untrimmed criterion', pin: [' Root goal'] },
    { name: 'duplicate criterion', pin: ['Root goal', 'Root goal'] },
    { name: 'too many criteria', pin: ['1', '2', '3', '4', '5', '6'] },
    { name: 'overlong Root goal', pin: ['é'.repeat(1_001)] },
    { name: 'overlong additional criterion', pin: ['Root goal', 'é'.repeat(257)] },
    { name: 'sparse array', pin: new Array<string>(1) },
    { name: 'extra array key', pin: Object.assign(['Root goal'], { extra: 'private' }) },
    { name: 'non-string value', pin: ['Root goal', { id: 'private-criterion' }] },
  ])('rejects a $name in the stored pin', ({ pin }) => {
    expect(readWorkbenchTaskGraphSnapshot({ ...plain, rootSuccessCriteria: pin })).toBeNull()
  })

  it('rejects unrecognized top-level keys, accessor pins and accessor criteria', () => {
    const getter = vi.fn(() => 'Root goal')
    const pin = Object.defineProperty(['Root goal'], '0', { get: getter, enumerable: true })
    const graph = Object.defineProperty({ ...plain }, 'rootSuccessCriteria', { get: getter, enumerable: true })
    expect(readWorkbenchTaskGraphSnapshot({ ...plain, privateMetadata: {} })).toBeNull()
    expect(readWorkbenchTaskGraphSnapshot({ ...plain, rootSuccessCriteria: ['Root goal'], privateMetadata: {} })).toBeNull()
    expect(readWorkbenchTaskGraphSnapshot(graph)).toBeNull()
    expect(readWorkbenchTaskGraphSnapshot({ ...plain, rootSuccessCriteria: pin })).toBeNull()
    expect(getter).not.toHaveBeenCalled()
  })
})

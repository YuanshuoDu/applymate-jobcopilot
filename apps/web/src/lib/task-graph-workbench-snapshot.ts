import { parseTaskGraphSnapshot, TASK_GRAPH_SCHEMA_VERSION, type TaskGraphSnapshot } from '@jobcopilot/agent-protocol'
import { normalizeAgentLocationAllowlist } from '@jobcopilot/shared/agent-location-normalization'

export const WORKBENCH_TASK_GRAPH_READ_OPTIONS = Object.freeze({ normalizeWorkbenchScoutLocations: normalizeAgentLocationAllowlist })

// Match the Worker's stored snapshot and pinned Root criteria bounds.
const MAX_SNAPSHOT_BYTES = 40_000
const MAX_PINNED_CRITERIA = 5
const MAX_ROOT_GOAL_BYTES = 2_000
const MAX_ADDITIONAL_CRITERION_BYTES = 512
const encoder = new TextEncoder()

type WorkbenchTaskGraphSnapshot = Readonly<{
  content: Readonly<{ schemaVersion: typeof TASK_GRAPH_SCHEMA_VERSION; nodes: readonly unknown[] }>
  snapshot: TaskGraphSnapshot
}>

/** Reads a private display copy of the exact graph while preserving the original graph and its node lineage. */
export function readWorkbenchTaskGraphSnapshot(value: unknown): WorkbenchTaskGraphSnapshot | null {
  try {
    const raw: unknown = typeof value === 'string' ? JSON.parse(value) : value
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const prototype = Object.getPrototypeOf(raw)
    if (prototype !== Object.prototype && prototype !== null) return null

    const schema = dataProperty(raw, 'schemaVersion')
    const nodes = dataProperty(raw, 'nodes')
    const hasPin = Object.hasOwn(raw, 'rootSuccessCriteria')
    if (schema !== TASK_GRAPH_SCHEMA_VERSION || !Array.isArray(nodes)
      || Reflect.ownKeys(raw).length !== (hasPin ? 3 : 2)) return null

    const content: WorkbenchTaskGraphSnapshot['content'] = { schemaVersion: TASK_GRAPH_SCHEMA_VERSION, nodes }
    if (hasPin) {
      const pin = readWorkbenchPinnedRootCriteria(raw)
      if (!pin
        || encoder.encode(JSON.stringify({ ...content, rootSuccessCriteria: pin })).byteLength > MAX_SNAPSHOT_BYTES) return null
    }
    const snapshot = parseTaskGraphSnapshot(content, WORKBENCH_TASK_GRAPH_READ_OPTIONS)
    return snapshot ? { content, snapshot } : null
  } catch {
    return null
  }
}

/** Reads the stored private pin with the same bounds as the Worker snapshot. */
export function readWorkbenchPinnedRootCriteria(graph: object): readonly string[] | null {
  const value = dataProperty(graph, 'rootSuccessCriteria')
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length < 1 || value.length > MAX_PINNED_CRITERIA || Reflect.ownKeys(value).length !== value.length + 1) return null
  const seen = new Set<string>()
  for (let index = 0; index < value.length; index += 1) {
    const item = dataProperty(value, String(index))
    const maxBytes = index === 0 ? MAX_ROOT_GOAL_BYTES : MAX_ADDITIONAL_CRITERION_BYTES
    if (typeof item !== 'string' || !item || item.trim() !== item || seen.has(item)
      || encoder.encode(item).byteLength > maxBytes) return null
    seen.add(item)
  }
  return value
}

function dataProperty(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
}

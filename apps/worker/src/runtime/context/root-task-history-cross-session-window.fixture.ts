export type RootTaskHistoryPlanNode = Readonly<{
  nodeType: string
  actualRows: number | null
  actualLoops: number | null
  sharedHitBlocks: number | null
  sharedReadBlocks: number | null
  beforeLimit: boolean
}>

export type RootTaskHistoryPlanProjection = Readonly<{
  limitRows: number
  preLimitMaxActualRows: number
  nodes: readonly RootTaskHistoryPlanNode[]
}>

const NODE_TYPES = new Set([
  "Limit", "WindowAgg", "Sort", "Incremental Sort", "Seq Scan", "Index Scan", "Index Only Scan",
  "Bitmap Heap Scan", "Bitmap Index Scan", "Nested Loop", "Hash Join", "Merge Join", "Hash",
  "CTE Scan", "Materialize", "Aggregate", "Group", "Unique", "Result", "Append", "Subquery Scan",
])

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)) : null
}

/** Projects only bounded planner counters; relation names, SQL, parameters, and plan details are discarded. */
export function projectRootTaskHistoryExplainPlan(value: unknown): RootTaskHistoryPlanProjection | undefined {
  let parsed = value
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed) as unknown } catch { return undefined }
  }
  const envelope = Array.isArray(parsed) ? record(parsed[0]) : record(parsed)
  const root = record(envelope?.Plan) ?? record(parsed)
  if (!root || typeof root["Node Type"] !== "string") return undefined

  const nodes: RootTaskHistoryPlanNode[] = []
  const observedLimitRows: number[] = []
  let preLimitMaxActualRows = 0
  const visit = (value: unknown, belowLimit: boolean, depth: number): void => {
    if (nodes.length >= 32 || depth > 12) return
    const node = record(value), rawType = node?.["Node Type"]
    if (!node || typeof rawType !== "string") return
    const nodeType = NODE_TYPES.has(rawType) ? rawType : "other"
    const rows = count(node["Actual Rows"]), loops = count(node["Actual Loops"])
    const actualRows = rows === null ? null : rows
    const actualLoops = loops === null ? null : loops
    const isLimit = nodeType === "Limit"
    const beforeLimit = belowLimit && !isLimit
    nodes.push({ nodeType, actualRows, actualLoops,
      sharedHitBlocks: count(node["Shared Hit Blocks"]), sharedReadBlocks: count(node["Shared Read Blocks"]), beforeLimit })
    if (isLimit && rows !== null) observedLimitRows.push(Math.min(Number.MAX_SAFE_INTEGER, rows * (loops ?? 1)))
    if (beforeLimit && rows !== null) preLimitMaxActualRows = Math.max(preLimitMaxActualRows, rows * (loops ?? 1))
    const children = node.Plans
    if (Array.isArray(children)) for (const child of children) visit(child, belowLimit || isLimit, depth + 1)
  }
  visit(root, false, 0)
  return observedLimitRows.length === 0 ? undefined : { limitRows: Math.max(...observedLimitRows), preLimitMaxActualRows, nodes }
}

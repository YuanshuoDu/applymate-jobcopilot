export type ProductionAgentFlags = {
  readonly taskGraphPlanningEnabled: boolean
  readonly objectiveTailorEnabled?: boolean
  readonly objectiveTailorWavesEnabled?: boolean
  readonly childExecutionEnabled: boolean
  readonly coordinationEnabled: boolean
  readonly consumeWaitOutcomes: boolean
  readonly canonicalAutomationEnabled: boolean
  readonly turnBoundaryCompactionEnabled: boolean
  readonly nativeSemanticProgressMemoryEnabled?: boolean
  readonly crossSessionRootTaskHistoryEnabled?: boolean
  readonly objectiveHistoryIndexEnabled?: boolean
  /** Root-only negotiated output-budget failures; disabled unless explicitly enabled by operations. */
  readonly outputBudgetClassificationEnabled?: boolean
}

/** Resolve server-owned production gates; model input and policy snapshots cannot change them. */
export function resolveProductionAgentFlags(env: Record<string, string | undefined> = process.env): ProductionAgentFlags {
  // Keep child execution and coordination behind their independent reviewed gates.
  const childExecutionEnabled = env.ENABLE_AGENT_CHILD_EXECUTION === "1"
  const coordinationEnabled = childExecutionEnabled && env.ENABLE_AGENT_WAIT_RESOLVER === "1"
  // TaskGraph has a dedicated planning gate and also requires active runtime prerequisites.
  const taskGraphPlanningEnabled = env.ENABLE_AGENT_TASK_GRAPH_PLANNING === "1"
    && env.ENABLE_AGENT_CHILD_EXECUTION === "1"
    && env.ENABLE_AGENT_WAIT_RESOLVER === "1"
  const objectiveTailorEnabled = env.ENABLE_AGENT_OBJECTIVE_TAILOR === "1" && taskGraphPlanningEnabled
  const objectiveTailorWavesEnabled = env.ENABLE_AGENT_OBJECTIVE_TAILOR_WAVES === "1" && taskGraphPlanningEnabled
  return {
    taskGraphPlanningEnabled,
    objectiveTailorEnabled,
    objectiveTailorWavesEnabled,
    childExecutionEnabled,
    coordinationEnabled,
    consumeWaitOutcomes: coordinationEnabled,
    canonicalAutomationEnabled: env.ENABLE_AGENT_CANONICAL_AUTOMATION === "1",
    turnBoundaryCompactionEnabled: env.ENABLE_AGENT_TURN_BOUNDARY_COMPACTION === "1",
    nativeSemanticProgressMemoryEnabled: env.ENABLE_AGENT_NATIVE_SEMANTIC_PROGRESS_MEMORY === "1",
    crossSessionRootTaskHistoryEnabled: env.ENABLE_AGENT_CROSS_SESSION_ROOT_TASK_HISTORY === "1",
    objectiveHistoryIndexEnabled: env.ENABLE_AGENT_OBJECTIVE_HISTORY_INDEX === "1",
    outputBudgetClassificationEnabled: env.ENABLE_AGENT_OUTPUT_BUDGET_CLASSIFICATION_V1 === "1",
  }
}

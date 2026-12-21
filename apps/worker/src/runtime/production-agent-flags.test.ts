import { describe, expect, it } from "vitest"

import { resolveProductionAgentFlags } from "./production-agent-flags.js"

describe("production agent flags", () => {
  it("defaults all production gates to disabled", () => {
    expect(resolveProductionAgentFlags({})).toEqual({
      taskGraphPlanningEnabled: false,
      objectiveTailorEnabled: false,
      objectiveTailorWavesEnabled: false,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false,
      turnBoundaryCompactionEnabled: false,
      nativeSemanticProgressMemoryEnabled: false,
      crossSessionRootTaskHistoryEnabled: false,
      objectiveHistoryIndexEnabled: false,
      outputBudgetClassificationEnabled: false,
    })
  })

  it("enables child execution only with the exact server flag", () => {
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_CHILD_EXECUTION: "1" })).toMatchObject({
      childExecutionEnabled: true,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      taskGraphPlanningEnabled: false,
    })
    for (const value of [undefined, "", "0", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ENABLE_AGENT_CHILD_EXECUTION: value }).childExecutionEnabled).toBe(false)
    }
  })

  it("enables wait coordination only when child execution and wait resolution are both enabled", () => {
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_WAIT_RESOLVER: "1" })).toMatchObject({
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
    })
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_CHILD_EXECUTION: "1", ENABLE_AGENT_WAIT_RESOLVER: "1" })).toMatchObject({
      childExecutionEnabled: true,
      coordinationEnabled: true,
      consumeWaitOutcomes: true,
      taskGraphPlanningEnabled: false,
    })
  })

  it("enables TaskGraph only with its dedicated gate and both explicit runtime prerequisites", () => {
    const enabled = {
      ENABLE_AGENT_TASK_GRAPH_PLANNING: "1",
      ENABLE_AGENT_CHILD_EXECUTION: "1",
      ENABLE_AGENT_WAIT_RESOLVER: "1",
    } as const
    expect(resolveProductionAgentFlags(enabled).taskGraphPlanningEnabled).toBe(true)

    for (const key of Object.keys(enabled) as Array<keyof typeof enabled>) {
      expect(resolveProductionAgentFlags({ ...enabled, [key]: "0" }).taskGraphPlanningEnabled).toBe(false)
      for (const value of [undefined, "", "true", "01", " 1", "1 "]) {
        expect(resolveProductionAgentFlags({ ...enabled, [key]: value }).taskGraphPlanningEnabled).toBe(false)
      }
    }

    expect(resolveProductionAgentFlags({ ENABLE_AGENT_TASK_GRAPH_PLANNING: "1" })).toMatchObject({
      taskGraphPlanningEnabled: false,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      objectiveTailorEnabled: false,
    })
  })

  it("enables Objective tailoring only behind its exact flag and TaskGraph prerequisites", () => {
    const enabled = {
      ENABLE_AGENT_OBJECTIVE_TAILOR: "1",
      ENABLE_AGENT_TASK_GRAPH_PLANNING: "1",
      ENABLE_AGENT_CHILD_EXECUTION: "1",
      ENABLE_AGENT_WAIT_RESOLVER: "1",
    } as const
    expect(resolveProductionAgentFlags(enabled).objectiveTailorEnabled).toBe(true)
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_OBJECTIVE_TAILOR: "1" }).objectiveTailorEnabled).toBe(false)
    for (const key of Object.keys(enabled) as Array<keyof typeof enabled>) {
      if (key === "ENABLE_AGENT_OBJECTIVE_TAILOR") continue
      expect(resolveProductionAgentFlags({ ...enabled, [key]: "0" }).objectiveTailorEnabled).toBe(false)
    }
    for (const value of [undefined, "", "0", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ...enabled, ENABLE_AGENT_OBJECTIVE_TAILOR: value }).objectiveTailorEnabled).toBe(false)
    }
  })

  it("enables Objective Tailor waves only behind their exact flag and TaskGraph prerequisites", () => {
    const prerequisites = {
      ENABLE_AGENT_TASK_GRAPH_PLANNING: "1",
      ENABLE_AGENT_CHILD_EXECUTION: "1",
      ENABLE_AGENT_WAIT_RESOLVER: "1",
    } as const
    expect(resolveProductionAgentFlags({ ...prerequisites, ENABLE_AGENT_OBJECTIVE_TAILOR_WAVES: "1" }).objectiveTailorWavesEnabled).toBe(true)
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_OBJECTIVE_TAILOR_WAVES: "1" }).objectiveTailorWavesEnabled).toBe(false)
    for (const key of Object.keys(prerequisites) as Array<keyof typeof prerequisites>) {
      expect(resolveProductionAgentFlags({ ...prerequisites, ENABLE_AGENT_OBJECTIVE_TAILOR_WAVES: "1", [key]: "0" }).objectiveTailorWavesEnabled).toBe(false)
    }
    for (const value of [undefined, "", "0", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ...prerequisites, ENABLE_AGENT_OBJECTIVE_TAILOR_WAVES: value }).objectiveTailorWavesEnabled).toBe(false)
    }
  })

  it("enables canonical automation only with its exact server flag", () => {
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_CANONICAL_AUTOMATION: "1" }).canonicalAutomationEnabled).toBe(true)
    for (const value of [undefined, "", "0", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ENABLE_AGENT_CANONICAL_AUTOMATION: value }).canonicalAutomationEnabled).toBe(false)
    }
  })

  it("enables turn-boundary compaction only with its exact server flag", () => {
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_TURN_BOUNDARY_COMPACTION: "1" })).toMatchObject({
      turnBoundaryCompactionEnabled: true,
      taskGraphPlanningEnabled: false,
      childExecutionEnabled: false,
      coordinationEnabled: false,
      consumeWaitOutcomes: false,
      canonicalAutomationEnabled: false,
    })
    for (const value of [undefined, "", "0", "false", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ENABLE_AGENT_TURN_BOUNDARY_COMPACTION: value }).turnBoundaryCompactionEnabled).toBe(false)
    }

    expect(resolveProductionAgentFlags({
      ENABLE_AGENT_TURN_BOUNDARY_COMPACTION: "0",
      ENABLE_AGENT_CHILD_EXECUTION: "1",
      ENABLE_AGENT_WAIT_RESOLVER: "1",
      ENABLE_AGENT_TASK_GRAPH_PLANNING: "1",
      ENABLE_AGENT_CANONICAL_AUTOMATION: "1",
    })).toEqual({
      taskGraphPlanningEnabled: true,
      objectiveTailorEnabled: false,
      objectiveTailorWavesEnabled: false,
      childExecutionEnabled: true,
      coordinationEnabled: true,
      consumeWaitOutcomes: true,
      canonicalAutomationEnabled: true,
      turnBoundaryCompactionEnabled: false,
      nativeSemanticProgressMemoryEnabled: false,
      crossSessionRootTaskHistoryEnabled: false,
      objectiveHistoryIndexEnabled: false,
      outputBudgetClassificationEnabled: false,
    })
  })

  it("enables native semantic progress memory only with its exact server flag", () => {
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_NATIVE_SEMANTIC_PROGRESS_MEMORY: "1" }).nativeSemanticProgressMemoryEnabled).toBe(true)
    for (const value of [undefined, "", "0", "false", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ENABLE_AGENT_NATIVE_SEMANTIC_PROGRESS_MEMORY: value }).nativeSemanticProgressMemoryEnabled).toBe(false)
    }
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_NATIVE_SEMANTIC_PROGRESS: "1" }).nativeSemanticProgressMemoryEnabled).toBe(false)
  })

  it("enables cross-session Root history only with its exact server flag", () => {
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_CROSS_SESSION_ROOT_TASK_HISTORY: "1" }).crossSessionRootTaskHistoryEnabled).toBe(true)
    for (const value of [undefined, "", "0", "false", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ENABLE_AGENT_CROSS_SESSION_ROOT_TASK_HISTORY: value }).crossSessionRootTaskHistoryEnabled).toBe(false)
    }
  })

  it("enables indexed Root history only with its exact server flag, independently of cross-session history", () => {
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_OBJECTIVE_HISTORY_INDEX: "1" })).toMatchObject({
      objectiveHistoryIndexEnabled: true,
      crossSessionRootTaskHistoryEnabled: false,
    })
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_CROSS_SESSION_ROOT_TASK_HISTORY: "1" })).toMatchObject({
      objectiveHistoryIndexEnabled: false,
      crossSessionRootTaskHistoryEnabled: true,
    })
    for (const value of [undefined, "", "0", "false", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ENABLE_AGENT_OBJECTIVE_HISTORY_INDEX: value }).objectiveHistoryIndexEnabled).toBe(false)
    }
  })

  it("enables Root output-budget classification only with the exact explicit gate", () => {
    expect(resolveProductionAgentFlags({ ENABLE_AGENT_OUTPUT_BUDGET_CLASSIFICATION_V1: "1" }).outputBudgetClassificationEnabled).toBe(true)
    for (const value of [undefined, "", "0", "true", "01", " 1", "1 "]) {
      expect(resolveProductionAgentFlags({ ENABLE_AGENT_OUTPUT_BUDGET_CLASSIFICATION_V1: value }).outputBudgetClassificationEnabled).toBe(false)
    }
  })
})

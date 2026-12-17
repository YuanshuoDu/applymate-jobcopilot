import type { ModelStepResult } from "./turn-engine-model.js"
import type { TurnExecutionOptions } from "./turn-execution-types.js"

export function discoveryReplayOverflowStepIds(error: unknown): readonly string[] {
  if (!error || typeof error !== "object" || Array.isArray(error)) return []
  const stepIds = (error as { discoveryReplayStepIds?: unknown }).discoveryReplayStepIds
  return Array.isArray(stepIds) && stepIds.every(stepId => typeof stepId === "string" && stepId.length > 0) ? stepIds : []
}

export function hasAcceptedAgentPlan(output: ModelStepResult, snapshot: TurnExecutionOptions["snapshot"]): boolean {
  return output.toolCalls.some(call => {
    const value = snapshot.toolObservations.find(item => item.id === `tool-result:${call.id}`)?.content
    if (call.name !== "agent.plan" || !value || typeof value !== "object" || Array.isArray(value)) return false
    const result = value as Record<string, unknown>, plan = result.output
    if (result.toolCallId !== call.id || result.toolName !== call.name || result.status !== "completed" || result.errorCode !== null || !plan || typeof plan !== "object" || Array.isArray(plan)) return false
    const status = (plan as Record<string, unknown>).status; return status === "accepted" || status === "duplicate"
  })
}

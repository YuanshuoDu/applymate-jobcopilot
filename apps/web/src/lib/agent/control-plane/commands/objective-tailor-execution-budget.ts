import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, type TurnSource } from "@jobcopilot/agent-protocol"
import type { RootOutputTokenBudgetSnapshot } from "@jobcopilot/shared/root-output-token-budget"
import type { Prisma } from "@prisma/client"

import { parseRootOutputTokenBudget, ROOT_OUTPUT_TOKEN_BUDGET_ENV } from "../root-output-token-budget"
import type { ServerAgentTurnIntent } from "./types"

export const OBJECTIVE_TAILOR_EXECUTION_BUDGET_PROFILE = "agent-harness.v2.objective-tailor-execution-budget.v1"

export interface RootTurnCreationOptions {
  /** Retries pass the predecessor's persisted snapshot instead of rereading configuration. */
  budgetSnapshot?: Prisma.InputJsonValue
}

const objectiveTailorSnapshot = Object.freeze({
  limits: Object.freeze({ maxSteps: 96 as const }),
  objectiveTailorProfile: OBJECTIVE_TAILOR_EXECUTION_BUDGET_PROFILE,
})

function isExactObjectiveIntent(intent: unknown): boolean {
  if (intent === null || typeof intent !== "object" || Array.isArray(intent)) return false
  if (Object.getPrototypeOf(intent) !== Object.prototype) return false
  const keys = Reflect.ownKeys(intent)
  if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("version")) return false
  const kind = Object.getOwnPropertyDescriptor(intent, "kind")
  const version = Object.getOwnPropertyDescriptor(intent, "version")
  return kind?.enumerable === true && "value" in kind && kind.value === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
    && version?.enumerable === true && "value" in version && version.value === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version
}

export function selectObjectiveTailorExecutionBudgetSnapshot(input: {
  readonly featureFlag: string | undefined
  readonly source: TurnSource
  readonly intent: ServerAgentTurnIntent | undefined
  readonly hasSelectedJobBinding: boolean
}, rootBudget: RootOutputTokenBudgetSnapshot = {}): Prisma.InputJsonObject {
  if (input.featureFlag !== "1" || input.source !== "user" || input.hasSelectedJobBinding
    || !isExactObjectiveIntent(input.intent)) return Object.freeze(rootBudget)
  return rootBudget.limits ? Object.freeze({ ...objectiveTailorSnapshot,
    limits: Object.freeze({ ...rootBudget.limits, ...objectiveTailorSnapshot.limits }) }) : objectiveTailorSnapshot
}

export function readNewRootBudgetSnapshot(source: TurnSource, intent: ServerAgentTurnIntent | undefined,
  hasSelectedJobBinding: boolean): Prisma.InputJsonObject {
  return selectObjectiveTailorExecutionBudgetSnapshot({
    featureFlag: process.env.ENABLE_AGENT_OBJECTIVE_TAILOR_WAVES, source, intent, hasSelectedJobBinding,
  }, parseRootOutputTokenBudget(process.env[ROOT_OUTPUT_TOKEN_BUDGET_ENV]))
}

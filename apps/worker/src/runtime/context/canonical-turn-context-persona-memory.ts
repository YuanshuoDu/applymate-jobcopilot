import type pg from "pg"
import type { TenantScope } from "@jobcopilot/agent-protocol"
import { loadOrCreateDiscoveryPersonaSnapshot } from "./discovery-persona-facts-pg.js"
import { discoveryPersonaContextBlocks } from "./discovery-persona-context-blocks.js"
import { loadOrCreateObjectivePlanningPersonaSnapshot } from "./objective-planning-persona-memory-pg.js"
import { objectivePlanningPersonaContextBlocks } from "./objective-planning-persona-memory.js"
import { appendCanonicalPersonaContextBlocks, ObjectivePlanningPersonaOverflowError } from "../canonical-turn-objective-persona-memory.js"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { TurnLeaseError, type TurnLease } from "../turns/lease.js"
import type { ContextBlock, StepContext } from "./step-context-builder.js"
import type { RootBudgetWaitContextInput } from "../subagents/root-budget-wait-model-request.js"

type DiscoveryInput = Parameters<typeof loadOrCreateDiscoveryPersonaSnapshot>[1]
type DiscoveryResult = Awaited<ReturnType<typeof loadOrCreateDiscoveryPersonaSnapshot>>
type DiscoveryReader = (pool: Pick<pg.Pool, "connect">, input: DiscoveryInput) => Promise<DiscoveryResult>
type DiscoveryRead = Readonly<{ pool: Pick<pg.Pool, "connect">; input: DiscoveryInput }>
type ObjectiveInput = Readonly<{ pool: Pick<pg.Pool, "connect">; scope: TenantScope; lease: TurnLease; rootTaskId: string;
  rootAttemptCount: number; stepId: string; rootBudgetWait?: RootBudgetWaitContextInput }>

export async function loadCanonicalDiscoveryPersonaMemory(
  pool: Pick<pg.Pool, "connect">,
  input: DiscoveryInput,
  reader: DiscoveryReader = loadOrCreateDiscoveryPersonaSnapshot,
): Promise<Extract<DiscoveryResult, { kind: "accepted" }>> {
  let memory: DiscoveryResult
  try { memory = await reader(pool, input) } catch (error: unknown) {
    if (error instanceof TurnLeaseError || error instanceof TurnEngineError) throw error
    throw new TurnEngineError("persistence_conflict", "Discovery memory could not be verified; start a new Turn.")
  }
  if (memory.kind === "overflow") throw new TurnEngineError("discovery_memory_overflow",
    "Confirmed Persona facts exceed the discovery memory limit. Narrow the facts shared for discovery in Persona settings, then start a new Turn.")
  return memory
}

export async function prepareCanonicalTurnPersonaMemory(input: Readonly<{
  context: StepContext
  objectiveEnabled: boolean
  discoveryEnabled: boolean
  objectiveInput: ObjectiveInput
  discoveryInput: DiscoveryRead
}>): Promise<Readonly<{ context: StepContext; additionalBlocks: readonly ContextBlock[] }>> {
  let context = input.context
  if (input.objectiveEnabled) {
    let memory: Awaited<ReturnType<typeof loadOrCreateObjectivePlanningPersonaSnapshot>>
    const { pool, ...snapshotInput } = input.objectiveInput
    try { memory = await loadOrCreateObjectivePlanningPersonaSnapshot(pool, snapshotInput) }
    catch (error: unknown) {
      if (error instanceof TurnLeaseError || error instanceof TurnEngineError) throw error
      throw new TurnEngineError("persistence_conflict", "Objective-planning Persona memory could not be verified; start a new Turn.")
    }
    if (memory.kind === "overflow") throw new ObjectivePlanningPersonaOverflowError()
    context = appendCanonicalPersonaContextBlocks(context, objectivePlanningPersonaContextBlocks(memory.projection),
      "Objective-planning Persona memory could not be verified; start a new Turn.", "before_pending_input")
  }
  const additionalBlocks = input.discoveryEnabled
    ? discoveryPersonaContextBlocks((await loadCanonicalDiscoveryPersonaMemory(
      input.discoveryInput.pool, input.discoveryInput.input)).projection) : []
  return { context, additionalBlocks }
}

export { discoveryPersonaContextBlocks }

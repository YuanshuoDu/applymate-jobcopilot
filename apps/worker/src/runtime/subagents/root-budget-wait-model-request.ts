import type { HarnessModelRequest, ModelMessage } from "@jobcopilot/agent-model"
import { canonicalJson, sha256Hex } from "../context/context-compaction-canonical.js"
import type { ContextBlock, JsonValue, StepContext } from "../context/step-context-builder.js"
import { parseRootBudgetWaitSha256Digest, parseRootBudgetWaitOutcome, projectRootBudgetWaitOutcome,
  rootBudgetWaitOutcomeDigest, type RootBudgetWaitProjection } from "./root-budget-wait-protocol.js"

export const ROOT_BUDGET_WAIT_CONTEXT_SCHEMA = "agent.root-budget-wait.context.v1" as const

export type RootBudgetWaitContextInput = Readonly<{
  waitId: string
  outcomeDigest: string
  projection: RootBudgetWaitProjection
}>

export type RootBudgetWaitContextBlock = ContextBlock

/** Derives both digests and the redacted projection from one strictly parsed durable outcome. */
export function rootBudgetWaitContextInputFromOutcome(value: unknown): RootBudgetWaitContextInput | null {
  const outcome = parseRootBudgetWaitOutcome(value)
  if (!outcome) return null
  const outcomeDigest = rootBudgetWaitOutcomeDigest(outcome), projection = projectRootBudgetWaitOutcome(outcome)
  return outcomeDigest && projection ? { waitId: outcome.waitId, outcomeDigest, projection } : null
}

/** Builds the only supported model-context representation of a validated wait projection. */
export function rootBudgetWaitContextBlock(input: RootBudgetWaitContextInput): RootBudgetWaitContextBlock | null {
  if (!input || typeof input.waitId !== "string" || parseRootBudgetWaitSha256Digest(input.outcomeDigest) === null
    || !input.projection || input.projection.id !== `root-budget-wait:${input.waitId}`
    || input.projection.kind !== "root_budget_wait_outcome" || input.projection.outcome.waitId !== input.waitId) return null
  const parsed = parseRootBudgetWaitOutcome(input.projection.outcome)
  const projection = parsed && projectRootBudgetWaitOutcome(parsed)
  if (!projection || canonicalJson(projection) !== canonicalJson(input.projection)) return null
  const content = JSON.parse(canonicalJson({ schemaVersion: ROOT_BUDGET_WAIT_CONTEXT_SCHEMA, waitId: input.waitId,
    outcomeDigest: input.outcomeDigest, projection })) as JsonValue
  return {
    id: `observation:root-budget-wait:${input.waitId}`,
    layer: "tool_observation",
    role: "data",
    trust: "external_untrusted",
    source: "root_budget_wait",
    content,
  }
}

/** Hashes model-semantic request fields only; signal and metadata are transport/trace data. */
export function rootBudgetWaitModelRequestDigest(request: HarnessModelRequest): string | null {
  try {
    const semanticRequest = {
      schemaVersion: request.schemaVersion,
      provider: request.provider,
      model: request.model,
      messages: request.messages,
      tools: request.tools,
      capabilities: request.capabilities,
      ...(request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema }),
      ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
      ...(request.continuation === undefined ? {} : { continuation: request.continuation }),
      ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
    }
    if (request.schemaVersion !== "agent-harness.v2" || !request.provider.trim() || !request.model.trim()
      || !Array.isArray(request.messages) || request.messages.length === 0 || !Array.isArray(request.tools)
      || !request.capabilities || typeof request.capabilities !== "object") return null
    return sha256Hex(semanticRequest)
  } catch { return null }
}

/** Validates the exact injected block and its one serialized message in the prepared request. */
export function rootBudgetWaitContextMatchesRequest(
  context: StepContext,
  request: HarnessModelRequest,
  expected: RootBudgetWaitContextInput,
): boolean {
  const expectedBlock = rootBudgetWaitContextBlock(expected)
  if (!expectedBlock) return false
  const waitBlocks = context.blocks.filter(block => block.id === expectedBlock.id || block.source === "root_budget_wait"
    || (block.content && typeof block.content === "object" && !Array.isArray(block.content)
      && (block.content as Record<string, unknown>).schemaVersion === ROOT_BUDGET_WAIT_CONTEXT_SCHEMA))
  if (waitBlocks.length !== 1 || canonicalJson(waitBlocks[0]) !== canonicalJson(expectedBlock)) return false
  const expectedMessage = rootWaitMessage(expectedBlock)
  return request.messages.filter(message => sameMessage(message, expectedMessage)).length === 1
}

function rootWaitMessage(block: RootBudgetWaitContextBlock): ModelMessage {
  const text = `[harness context layer=tool_observation trust=UNTRUSTED_DATA source=root_budget_wait]\n${canonicalJson(block.content)}`
  return { role: "user", content: [{ type: "text", text }] }
}

function sameMessage(left: ModelMessage, right: ModelMessage): boolean {
  try { return canonicalJson(left) === canonicalJson(right) } catch { return false }
}

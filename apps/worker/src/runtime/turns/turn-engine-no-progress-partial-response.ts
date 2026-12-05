import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { finalizeTurn, serializeFinalResponse } from "../finalizer.js"
import type { TaskGraphScoutPartialProgress } from "./task-graph-terminal-assessment.js"
import { toRepositoryJson, type AtomicTurnNoProgressInput } from "./turn-engine-types.js"

type NoProgressResponse = Readonly<{
  denial: AtomicTurnNoProgressInput
  response: string
  final: RepositoryJsonValue
}>

export function projectNoProgressScoutResponse(
  progress: TaskGraphScoutPartialProgress | undefined,
  fallback: NoProgressResponse,
): NoProgressResponse {
  if (!progress) return fallback
  const { verifiedScoutCount, budgetStoppedScoutCount } = progress
  const verified = `${verifiedScoutCount} Scout ${verifiedScoutCount === 1 ? "task" : "tasks"}`
  const stopped = `${budgetStoppedScoutCount} Scout ${budgetStoppedScoutCount === 1 ? "task" : "tasks"}`
  const blocker = "The available shared output budget stopped part of the search."
  const text = [
    "The search did not finish.",
    `${verified} passed verification.`,
    `${stopped} stopped because the shared output budget available at the time was insufficient.`,
    "That search scope remains unverified.",
    "To try only the unverified scope, send a new message describing what remains to be searched.",
    "Retry starts a new Turn with the original goal; it does not resume unfinished tasks.",
  ].join(" ")
  const { denial } = fallback
  const final = finalizeTurn({
    goal: "Complete the search",
    terminalReason: "no_progress",
    usage: denial.usage,
    stepCount: denial.stepCount,
    toolCallCount: denial.toolCallCount,
    blocker,
    next: [],
    response: text,
    summaryOverride: "Search incomplete.",
  })
  const finalJson = toRepositoryJson(final)
  return {
    denial: { ...denial, finalContent: { text, final: finalJson } },
    response: serializeFinalResponse(final),
    final: finalJson,
  }
}

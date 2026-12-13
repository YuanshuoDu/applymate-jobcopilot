import type pg from "pg"
import type { PoolClient } from "pg"
import { resolveRootTaskSponsorshipTargetCountry } from "./context/root-task-objective.js"
import type { TurnExecutionOwnerFence } from "./execution-owner.js"
import { TASK_GRAPH_VERIFICATION_BLOCKER } from "./turns/turn-execution-completion-gate.js"
import type { SessionTerminalAdmission } from "./session-gate.js"
import type { TurnEngineCompletionGateResult } from "./turns/turn-execution-types.js"
import { taskGraphFinalSummaryCopiesMatch } from "./finalizer.js"
import { bindSponsorshipFinalAnswer, TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "./subagents/task-graph-final-summary-binding.js"
import { parseSponsorshipFinalAnswerBinding, type SponsorshipFinalAnswerBinding } from "./subagents/sponsorship-final-answer-contract.js"
import { readSponsorshipFinalAnswerWithClient, readSponsorshipFinalAnswerWithPool } from "./subagents/sponsorship-final-answer-reader.js"

type Pool = Pick<pg.Pool, "connect">
type CandidateReadInput = Parameters<typeof readSponsorshipFinalAnswerWithPool>[1]
type TerminalReadInput = Parameters<typeof readSponsorshipFinalAnswerWithClient>[1]
type CandidateSourceRead = (pool: Pool, input: CandidateReadInput) => Promise<SponsorshipFinalAnswerBinding | undefined>
type TerminalSourceRead = (client: PoolClient, input: TerminalReadInput) => Promise<SponsorshipFinalAnswerBinding | undefined>
type ExecutionScope = CandidateReadInput["scope"]
type SponsorshipGraphRead = NonNullable<TurnEngineCompletionGateResult[typeof TASK_GRAPH_FINAL_SUMMARY_BINDING]>
type GraphCheck = (client: PoolClient, nativeVerificationPassed: boolean, admission?: SessionTerminalAdmission) => Promise<TurnEngineCompletionGateResult | undefined>
type TerminalInput = Readonly<{ owner: TurnExecutionOwnerFence; stepId: string; persistedTurnInput?: unknown
  finalContent: unknown; response: string; finalItemId: string }>

export type CanonicalSponsorshipFinalAnswerRuntime = Readonly<{
  required: boolean
  candidateOptions: Readonly<{ bindSponsorshipFinalAnswer?: (stepId: string, graphBinding: SponsorshipGraphRead) => Promise<SponsorshipFinalAnswerBinding | undefined> }>
  terminalOptions: Readonly<{ readSponsorshipFinalAnswer?: (client: PoolClient, stepId: string, graphBinding: SponsorshipGraphRead, countryCode: string) => Promise<SponsorshipFinalAnswerBinding | undefined> }>
  executionOptions: Readonly<{ sponsorshipFinalAnswerRequired: boolean; sponsorshipTargetCountryCode?: string; sponsorshipRootAttemptCount?: number }>
}>

/** Builds optional candidate and locked-terminal readers from the persisted Turn objective. */
export function createCanonicalSponsorshipFinalAnswerRuntime(input: Readonly<{
  pool: Pool
  state: Readonly<{ turnInput?: unknown }>
  root: Readonly<{ attemptCount: number }>
  turnCoordination: Readonly<{ executionScope(stepId: string): ExecutionScope }>
  readCandidate?: CandidateSourceRead
  readTerminal?: TerminalSourceRead
}>): CanonicalSponsorshipFinalAnswerRuntime {
  const target = resolveRootTaskSponsorshipTargetCountry(input.state.turnInput)
  if (target.status === "absent") return { required: false, candidateOptions: {}, terminalOptions: {}, executionOptions: { sponsorshipFinalAnswerRequired: false } }
  const rootAttemptCount = input.root.attemptCount
  const candidateRead = input.readCandidate ?? readSponsorshipFinalAnswerWithPool
  const terminalRead = input.readTerminal ?? readSponsorshipFinalAnswerWithClient
  const bindCandidate = target.status === "valid" ? (stepId: string, graphBinding: SponsorshipGraphRead) => candidateRead(input.pool, {
    scope: input.turnCoordination.executionScope(stepId), rootAttemptCount, targetCountryCode: target.sponsorshipTargetCountry.countryCode,
    graphBinding, expectedStepStatus: "streaming",
  }) : async () => undefined
  return {
    required: true,
    candidateOptions: { bindSponsorshipFinalAnswer: bindCandidate },
    terminalOptions: { readSponsorshipFinalAnswer: (client, stepId, graphBinding, countryCode) => terminalRead(client, {
      scope: input.turnCoordination.executionScope(stepId), rootAttemptCount, targetCountryCode: countryCode, graphBinding, expectedStepStatus: "completed",
    }) },
    executionOptions: { sponsorshipFinalAnswerRequired: true, sponsorshipRootAttemptCount: rootAttemptCount,
      ...(target.status === "valid" ? { sponsorshipTargetCountryCode: target.sponsorshipTargetCountry.countryCode } : {}) },
  }
}

/** Attaches the candidate's revalidated source projection to the server-built TaskGraph binding. */
export async function attachSponsorshipFinalAnswerToCandidate(input: Readonly<{
  result: TurnEngineCompletionGateResult
  stepId: string
  read?: CanonicalSponsorshipFinalAnswerRuntime["candidateOptions"]["bindSponsorshipFinalAnswer"]
}>): Promise<TurnEngineCompletionGateResult> {
  if (!input.read || !input.result.ok) return input.result
  const graphBinding = input.result[TASK_GRAPH_FINAL_SUMMARY_BINDING]
  if (!graphBinding) return { ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER,
    feedback: "A current TaskGraph summary is required for this sponsorship-aware final answer." }
  let current: SponsorshipFinalAnswerBinding | undefined
  try { current = await input.read(input.stepId, graphBinding) } catch { current = undefined }
  const bound = bindSponsorshipFinalAnswer(graphBinding, current)
  return bound ? { ...input.result, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: bound } : {
    ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER,
    feedback: "A current source-bound sponsorship result is unavailable. Re-read the saved listing before completing.",
  }
}

/** Carries the child graph witness through a mode result before binding its current sponsorship source. */
export async function attachSponsorshipFinalAnswerAfterChildren(result: TurnEngineCompletionGateResult,
  children: TurnEngineCompletionGateResult | undefined, stepId: string,
  read?: CanonicalSponsorshipFinalAnswerRuntime["candidateOptions"]["bindSponsorshipFinalAnswer"]): Promise<TurnEngineCompletionGateResult> {
  const carried = result.ok && children?.ok && children[TASK_GRAPH_FINAL_SUMMARY_BINDING]
    ? { ...result, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: children[TASK_GRAPH_FINAL_SUMMARY_BINDING] } : result
  return attachSponsorshipFinalAnswerToCandidate({ result: carried, stepId, read })
}

/** Re-reads the source in the caller's locked terminal transaction before comparing final copies. */
export async function readTerminalSponsorshipFinalAnswer(input: Readonly<{
  client: PoolClient
  terminal: TerminalInput
  nativeVerificationPassed: boolean
  admission?: SessionTerminalAdmission
  checkRootGraph?: GraphCheck
  readCurrent?: CanonicalSponsorshipFinalAnswerRuntime["terminalOptions"]["readSponsorshipFinalAnswer"]
}>): Promise<TurnEngineCompletionGateResult | undefined> {
  const terminal = input.terminal
  if (terminal.owner.kind !== "turn" || terminal.owner.taskId !== terminal.owner.rootTaskId) return denial("The terminal owner fence is unavailable.")
  const candidateBinding = Reflect.get(terminal, TASK_GRAPH_FINAL_SUMMARY_BINDING) as { sponsorshipFinalAnswer?: unknown } | undefined
  let country = Object.hasOwn(terminal, "persistedTurnInput")
    ? resolveRootTaskSponsorshipTargetCountry(terminal.persistedTurnInput) : { status: "absent" as const }
  if (!Object.hasOwn(terminal, "persistedTurnInput") && (input.readCurrent || candidateBinding?.sponsorshipFinalAnswer !== undefined)) {
    let persisted: { rows: { input: unknown }[] } | undefined
    try {
      persisted = await input.client.query<{ input: unknown }>(`SELECT turn."input" FROM "agent_turns" AS turn
        JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
        WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4
          AND turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6 AND turn."status" = 'in_progress' FOR SHARE OF turn`,
      [terminal.owner.turnId, terminal.owner.sessionId, terminal.owner.userId, terminal.owner.rootTaskId, terminal.owner.ownerId, terminal.owner.leaseVersion])
    } catch { persisted = undefined }
    if (!persisted || persisted.rows.length !== 1) return denial("The current Turn objective could not be verified.")
    country = resolveRootTaskSponsorshipTargetCountry(persisted.rows[0]?.input)
  }
  if (country.status === "invalid" || (input.readCurrent && country.status !== "valid")) return denial("The persisted sponsorship target is invalid or no longer matches this candidate.")
  if (country.status === "absent" && candidateBinding?.sponsorshipFinalAnswer !== undefined) return denial("The persisted sponsorship objective no longer matches the candidate answer.")

  let graph = input.checkRootGraph ? await input.checkRootGraph(input.client, input.nativeVerificationPassed, input.admission) : undefined
  if (input.checkRootGraph && !graph) return denial("TaskGraph completion verification is unavailable.")
  if (graph && !graph.ok) return graph
  if (country.status === "valid") {
    const graphBinding = graph?.[TASK_GRAPH_FINAL_SUMMARY_BINDING]
    if (!input.checkRootGraph || !input.readCurrent || !graph?.ok || !graphBinding
      || !parseSponsorshipFinalAnswerBinding(candidateBinding?.sponsorshipFinalAnswer)) return denial("A current source-bound sponsorship result is required for this objective.")
    let current: SponsorshipFinalAnswerBinding | undefined
    try { current = await input.readCurrent(input.client, terminal.stepId, graphBinding, country.sponsorshipTargetCountry.countryCode) }
    catch { current = undefined }
    const bound = bindSponsorshipFinalAnswer(graphBinding, current)
    if (!bound) return denial("The current sponsorship evidence changed or is unavailable.")
    graph = { ...graph, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: bound }
  }
  if (!taskGraphFinalSummaryCopiesMatch(Reflect.get(terminal, TASK_GRAPH_FINAL_SUMMARY_BINDING) as TaskGraphFinalSummaryBinding | undefined,
    graph?.[TASK_GRAPH_FINAL_SUMMARY_BINDING], terminal.finalContent, terminal.response, terminal.finalItemId)) {
    return denial("TaskGraph final summary is stale or unavailable. Re-read the current graph before completing.")
  }
  return graph
}

function denial(feedback: string): TurnEngineCompletionGateResult {
  return { ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER, feedback }
}

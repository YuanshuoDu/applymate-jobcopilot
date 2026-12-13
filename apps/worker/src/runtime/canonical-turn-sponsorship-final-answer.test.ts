import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { PoolClient } from "pg"
import { buildTaskGraphFinalSummaryBinding, TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "./subagents/task-graph-final-summary-binding.js"
import { SPONSORSHIP_FINAL_ANSWER_SCHEMA, type SponsorshipFinalAnswerBinding } from "./subagents/sponsorship-final-answer-contract.js"
import { attachSponsorshipFinalAnswerAfterChildren, attachSponsorshipFinalAnswerToCandidate, createCanonicalSponsorshipFinalAnswerRuntime,
  readTerminalSponsorshipFinalAnswer } from "./canonical-turn-sponsorship-final-answer.js"
import { buildGroundedTaskGraphFinalResponse } from "./subagents/task-graph-final-response.js"
import { formatTaskGraphFinalSummary } from "./subagents/task-graph-final-summary-format.js"
import { buildTaskGraphFinalSourceManifest } from "./subagents/task-graph-final-source-manifest.js"
import { taskGraphItemId } from "./subagents/task-graph-snapshot.js"
import type { GraphTaskRow, LoadedGraph } from "./subagents/task-graph-pg-state.js"
import type { TurnEngineCompletionGateResult } from "./turns/turn-execution-types.js"
import type { TurnExecutionOwnerFence } from "./execution-owner.js"

const objective = { intent: { kind: "objective_task_graph_execution", version: 1 },
  sponsorshipTargetCountry: { schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1", countryCode: "IE" } }
const proof: SponsorshipFinalAnswerBinding = { schemaVersion: SPONSORSHIP_FINAL_ANSWER_SCHEMA, rootTaskId: "root-1",
  rootAttemptCount: 3, candidateStepId: "step-4", targetCountryCode: "IE", outcomes: [] }
const task: GraphTaskRow = { id: "task-1", role: "scout", taskType: "research", status: "completed", failureReason: null, result: { status: "completed" } }
const loadedGraph = { rootTaskId: "root-1", item: { id: taskGraphItemId("root-1"), revision: 7, content: {}, createdAt: new Date(0) },
  snapshot: { nodes: [{ taskId: task.id, key: "research", templateId: "scout" }] }, state: { revision: 7 }, tasks: new Map([[task.id, task]]) } as unknown as LoadedGraph
const graph = buildTaskGraphFinalSummaryBinding(loadedGraph)
if (!graph) throw new Error("Expected a current TaskGraph final summary binding")
const owner: TurnExecutionOwnerFence = { kind: "turn", taskId: "root-1", rootTaskId: "root-1", userId: "user-1",
  sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1", leaseVersion: 4, leaseExpiresAt: new Date(1) }
const pool = {} as Pick<pg.Pool, "connect">
const client = { query: vi.fn(async () => ({ rows: [] })) } as unknown as PoolClient
const scopeForStep = (stepId: string) => ({ userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
  parentTaskId: "root-1", turnLeaseOwner: "worker-1", turnLeaseVersion: 4, parentLeaseOwner: "worker-1", parentAttemptCount: 3, stepId })
function terminalFor(binding: TaskGraphFinalSummaryBinding) {
  const response = buildGroundedTaskGraphFinalResponse(binding)
  const finalItemId = "final-1"
  const manifest = buildTaskGraphFinalSourceManifest(binding, finalItemId)
  const finalContent = { text: response, final: { response, summary: formatTaskGraphFinalSummary(binding.summary) },
    ...(manifest ? { taskGraphSources: manifest } : {}) }
  return { owner, stepId: "step-4", persistedTurnInput: objective, finalContent,
    response: JSON.stringify({ response, summary: formatTaskGraphFinalSummary(binding.summary) }), finalItemId,
    [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }
}

describe("canonical sponsorship final answer", () => {
  it("creates no sponsorship gate for an ordinary Turn and binds candidate/terminal reads to exact owner scope", async () => {
    const ordinary = createCanonicalSponsorshipFinalAnswerRuntime({ pool, state: { turnInput: { goal: "ordinary" } }, root: { attemptCount: 3 },
      turnCoordination: { executionScope: scopeForStep } })
    expect(ordinary.required).toBe(false)
    expect(ordinary.candidateOptions.bindSponsorshipFinalAnswer).toBeUndefined()

    const candidateRead = vi.fn(async (_pool: Pick<pg.Pool, "connect">, input: Parameters<typeof createCanonicalSponsorshipFinalAnswerRuntime>[0]) => {
      void input
      return proof
    }) as unknown as NonNullable<Parameters<typeof createCanonicalSponsorshipFinalAnswerRuntime>[0]["readCandidate"]>
    const terminalRead = vi.fn(async () => proof) as unknown as NonNullable<Parameters<typeof createCanonicalSponsorshipFinalAnswerRuntime>[0]["readTerminal"]>
    const runtime = createCanonicalSponsorshipFinalAnswerRuntime({ pool, state: { turnInput: objective }, root: { attemptCount: 3 },
      turnCoordination: { executionScope: scopeForStep }, readCandidate: candidateRead, readTerminal: terminalRead })
    expect(runtime.required).toBe(true)
    expect(runtime.executionOptions.sponsorshipTargetCountryCode).toBe("IE")
    const candidate = await runtime.candidateOptions.bindSponsorshipFinalAnswer?.("step-4", graph)
    expect(candidate).toEqual(proof)
    expect(candidateRead).toHaveBeenCalledWith(pool, expect.objectContaining({ scope: scopeForStep("step-4"), rootAttemptCount: 3,
      targetCountryCode: "IE", graphBinding: graph, expectedStepStatus: "streaming" }))
    const terminal = await runtime.terminalOptions.readSponsorshipFinalAnswer?.(client, "step-4", graph, "IE")
    expect(terminal).toEqual(proof)
    expect(terminalRead).toHaveBeenCalledWith(client, expect.objectContaining({ scope: scopeForStep("step-4"), rootAttemptCount: 3,
      targetCountryCode: "IE", graphBinding: graph, expectedStepStatus: "completed" }))
  })

  it("attaches only a current candidate read and re-reads it in the locked terminal transaction", async () => {
    const read = vi.fn(async () => proof)
    const candidate = await attachSponsorshipFinalAnswerToCandidate({ result: { ok: true, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: graph },
      stepId: "step-4", read })
    expect(candidate.ok).toBe(true)
    expect(candidate[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.sponsorshipFinalAnswer).toEqual(proof)

    const terminal = terminalFor(candidate[TASK_GRAPH_FINAL_SUMMARY_BINDING]!)
    const currentRead = vi.fn(async () => proof)
    const graphCheck = vi.fn(async () => ({ ok: true as const, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: graph }))
    const result = await readTerminalSponsorshipFinalAnswer({ client, terminal, nativeVerificationPassed: true,
      checkRootGraph: graphCheck, readCurrent: currentRead })
    expect(result?.ok).toBe(true)
    expect(currentRead).toHaveBeenCalledWith(client, "step-4", graph, "IE")
    expect(result?.[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.sponsorshipFinalAnswer).toEqual(proof)
  })

  it("preserves the successful child graph witness when attaching the candidate source", async () => {
    const result = await attachSponsorshipFinalAnswerAfterChildren({ ok: true },
      { ok: true, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: graph }, "step-4", async () => proof)
    expect(result.ok).toBe(true)
    expect(result[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.graphRevision).toBe(graph.graphRevision)
    expect(result[TASK_GRAPH_FINAL_SUMMARY_BINDING]?.sponsorshipFinalAnswer).toEqual(proof)
  })

  it("fails closed when the terminal source changed or the sponsorship target is malformed", async () => {
    const terminal = terminalFor({ ...graph, sponsorshipFinalAnswer: proof })
    const changed = await readTerminalSponsorshipFinalAnswer({ client, terminal, nativeVerificationPassed: true,
      checkRootGraph: async () => ({ ok: true as const, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: graph }), readCurrent: async () => undefined })
    if (changed?.ok !== false) throw new Error("Expected the changed source to fail closed")
    expect(changed.feedback).toContain("changed or is unavailable")

    const malformed = await readTerminalSponsorshipFinalAnswer({ client,
      terminal: { ...terminal, persistedTurnInput: { sponsorshipTargetCountry: { countryCode: "IE" } } },
      nativeVerificationPassed: true, checkRootGraph: async () => ({ ok: true as const, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: graph }),
      readCurrent: async () => proof })
    if (malformed?.ok !== false) throw new Error("Expected the malformed target to fail closed")
    expect(malformed.feedback).toContain("invalid or no longer matches")
  })
})

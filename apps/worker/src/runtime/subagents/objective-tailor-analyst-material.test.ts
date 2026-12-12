import { beforeEach, describe, expect, it, vi } from "vitest"
import { readObjectiveTailorAnalystMaterialProof } from "./objective-tailor-analyst-material.js"
import type { GraphIdentityScope } from "./task-graph-pg-state.js"
import type { ScheduledDraftAnalystProof } from "./scheduled-draft-candidate-analyst-proof.js"
import type { StoredTaskGraphNode } from "./task-graph-snapshot.js"

const mocks = vi.hoisted(() => ({ receipts: vi.fn(), digest: vi.fn(), schema: "agent-harness.v2.analyst-job-source-proof.v1" }))
vi.mock("./task-graph-pg-verification-receipts.js", () => ({ loadTaskGraphVerificationReceipts: mocks.receipts }))
vi.mock("../tools/job-source-proof.js", () => ({
  get ANALYST_JOB_SOURCE_PROOF_SCHEMA() { return mocks.schema }, analystJobSourceMaterialDigest: mocks.digest,
}))

const scope: GraphIdentityScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const jobId = "f47ac10b-58cc-4372-a567-0e02b2c3d471"
const node = { key: "analyst-node", taskId: "analyst-task", templateId: "analyst", verificationDisposition: "typed" } as unknown as StoredTaskGraphNode
const proof: ScheduledDraftAnalystProof = { result: { findings: [{ jobId, score: 8 }] } as never,
  materialDigests: new Map([[jobId, `sha256:${"a".repeat(64)}`]]), binding: { nodeKey: "analyst-node", taskId: "analyst-task",
    attemptCount: 2, resultDigest: "b".repeat(64), evidenceDigest: "c".repeat(64), reportDigest: "d".repeat(64), scouts: [] } }
const job = { id: jobId, company: "Example", role: "Engineer", location: null, status: "saved", score: 8, url: null,
  source: null, salary: null, description: "Synthetic description", keywords: null }
const call = { id: "call-item", stepId: "step-2", attempt: 2, status: "completed", revision: 4, type: "tool_call",
  content: { toolCallId: "tool-call-2", toolName: "jobs.get", toolVersion: "1", status: "completed", errorCode: null, input: { jobId } } }
const result = { id: "result-item", stepId: "step-2", attempt: 2, status: "completed", revision: 7, type: "tool_result",
  content: { toolCallId: "tool-call-2", output: { job: { id: jobId } }, errorCode: null } }
const sourceRow = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
  taskId: node.taskId, attemptCount: 2, stepId: call.stepId, toolCallId: "tool-call-2", resultItemId: result.id,
  resultItemRevision: result.revision, jobId, proofSchemaVersion: "agent-harness.v2.analyst-job-source-proof.v1", materialDigest: "a".repeat(64) }

function fixture(options: { proofRows?: readonly Record<string, unknown>[]; calls?: readonly Record<string, unknown>[]; callOutcome?: "completed" | "failed";
  digest?: string; result?: Record<string, unknown>; extraItems?: readonly Record<string, unknown>[]; includeJob?: boolean } = {}) {
  const query = vi.fn(async (sql: string) => sql.includes('FROM "agent_tool_source_proofs"')
    ? { rows: [...(options.proofRows ?? [sourceRow])] }
    : sql.includes('FROM "Job"') ? { rows: options.includeJob === false ? [] : [job] } : { rows: [] })
  mocks.receipts.mockResolvedValue({ items: [...(options.calls ?? [call]), options.result ?? result, ...(options.extraItems ?? [])],
    outcomes: new Map([["tool-call-2", options.callOutcome ?? "completed"]]) })
  mocks.digest.mockReturnValue(options.digest ?? "a".repeat(64))
  return { client: { query }, query }
}

beforeEach(() => { vi.clearAllMocks(); mocks.schema = "agent-harness.v2.analyst-job-source-proof.v1" })

describe("Objective Tailor private Analyst material proof", () => {
  it("binds one exact completed jobs.get result and current raw Job without returning material", async () => {
    const { client, query } = fixture()
    const value = await readObjectiveTailorAnalystMaterialProof(client as never, scope, node, proof, jobId, true)
    expect(value).toMatchObject({ materialDigest: "a".repeat(64), analystProofDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(Object.keys(value ?? {}).sort()).toEqual(["analystProofDigest", "materialDigest"])
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM "Job" WHERE "id" = $1 AND "userId" = $2 FOR SHARE'), [jobId, scope.userId])
    const privateRead = query.mock.calls.find(([sql]) => sql.includes('FROM "agent_tool_source_proofs"'))
    expect(privateRead?.[0]).toContain('"userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4')
    expect(privateRead?.[1]).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, node.taskId, 2, jobId])
    expect(mocks.receipts).toHaveBeenCalledWith(client, { ...scope, taskId: node.taskId, attemptCount: proof.binding.attemptCount })
  })

  it.each(["missing", "duplicate", "foreign owner", "foreign session", "foreign turn", "foreign root", "foreign task",
    "wrong attempt", "wrong step", "wrong call", "wrong result", "wrong result revision", "wrong job", "wrong schema"])("rejects %s source proof", async failure => {
    const row = { ...sourceRow }
    if (failure === "foreign owner") row.userId = "other-user"
    if (failure === "foreign session") row.sessionId = "other-session"
    if (failure === "foreign turn") row.turnId = "other-turn"
    if (failure === "foreign root") row.rootTaskId = "other-root"
    if (failure === "foreign task") row.taskId = "other-task"
    if (failure === "wrong attempt") row.attemptCount += 1
    if (failure === "wrong step") row.stepId = "other-step"
    if (failure === "wrong call") row.toolCallId = "other-call"
    if (failure === "wrong result") row.resultItemId = "other-result"
    if (failure === "wrong result revision") row.resultItemRevision += 1
    if (failure === "wrong job") row.jobId = "f47ac10b-58cc-4372-a567-0e02b2c3d472"
    if (failure === "wrong schema") row.proofSchemaVersion = "agent-harness.v2.scout-job-source-proof.v1"
    if (failure === "wrong schema") mocks.schema = "agent-harness.v2.scout-job-source-proof.v1"
    const { client } = fixture({ proofRows: failure === "missing" ? [] : failure === "duplicate" ? [sourceRow, sourceRow] : [row] })
    await expect(readObjectiveTailorAnalystMaterialProof(client as never, scope, node, proof, jobId)).resolves.toBeUndefined()
  })

  it("rejects repeated same-job calls even when only one has a successful outcome", async () => {
    const repeated = { ...call, id: "call-item-duplicate", content: { ...call.content, toolCallId: "tool-call-duplicate" } }
    const { client, query } = fixture({ calls: [call, repeated] })
    await expect(readObjectiveTailorAnalystMaterialProof(client as never, scope, node, proof, jobId)).resolves.toBeUndefined()
    expect(query).not.toHaveBeenCalled()
  })

  it.each(["failed outcome", "wrong step", "wrong attempt", "wrong result attempt", "malformed call", "ambiguous result", "source drift", "missing current Job"])("rejects %s", async failure => {
    const invalidCall = failure === "wrong step" ? { ...call, stepId: "other-step" }
      : failure === "wrong attempt" ? { ...call, attempt: 1 }
      : failure === "malformed call" ? { ...call, content: { ...call.content, unexpected: true } } : call
    const invalidResult = failure === "ambiguous result" ? { ...result, id: "other-result" }
      : failure === "wrong result attempt" ? { ...result, attempt: 1 } : undefined
    const { client, query } = fixture({ calls: [invalidCall], result: invalidResult && failure === "wrong result attempt" ? invalidResult : undefined,
      callOutcome: failure === "failed outcome" ? "failed" : "completed",
      digest: failure === "source drift" ? "f".repeat(64) : undefined,
      extraItems: failure === "ambiguous result" && invalidResult ? [invalidResult] : [],
      includeJob: failure !== "missing current Job" })
    await expect(readObjectiveTailorAnalystMaterialProof(client as never, scope, node, proof, jobId)).resolves.toBeUndefined()
    if (["failed outcome", "wrong step", "wrong attempt", "malformed call", "ambiguous result"].includes(failure)) expect(query).not.toHaveBeenCalled()
  })
})

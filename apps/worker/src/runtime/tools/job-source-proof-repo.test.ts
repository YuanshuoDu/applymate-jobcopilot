import { describe, expect, it, vi } from "vitest"

import type { TurnEngineQueryClient, TurnEngineRow } from "../turns/turn-engine-owner-sql.js"
import { updateItemWithJobSourceProofWithClient } from "./job-source-proof-repo.js"
import { ANALYST_JOB_SOURCE_PROOF_SCHEMA } from "./job-source-proof.js"

const owner = { kind: "task" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
  taskId: "scout-1", ownerId: "worker-1", attemptCount: 4, leaseExpiresAt: new Date("2026-11-30T12:01:00.000Z") }
const proof = { schemaVersion: "agent-harness.v2.scout-job-source-proof.v1", jobId: "c123456789012345678901234",
  materialDigest: "a".repeat(64), callItemId: "tool-call-item-1", callItemRevision: 1 } as const
const input = { owner, proof, resultItemId: "tool-result-item-1", expectedRevision: 0, now: new Date("2026-11-30T12:00:05.000Z") }
type QueryCall = { readonly sql: string; readonly values?: readonly unknown[] }

function fixture(candidateRows: TurnEngineRow[] = [{ stepId: "step-1", toolCallId: "call-1" }], insertRows: TurnEngineRow[] = [{ id: "proof-row" }], conflictRows: TurnEngineRow[] = []) {
  const calls: QueryCall[] = []
  const client = { query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
    calls.push({ sql, values })
    if (sql.includes("SELECT step.")) return { rows: candidateRows, rowCount: candidateRows.length }
    if (sql.includes('INSERT INTO "agent_tool_source_proofs"')) return { rows: insertRows, rowCount: insertRows.length }
    if (sql.includes('FROM "agent_tool_source_proofs"')) return { rows: conflictRows, rowCount: conflictRows.length }
    throw new Error("unexpected_query")
  }), release: vi.fn() }
  return { calls, client: client as unknown as TurnEngineQueryClient }
}

function exactExistingRow() {
  return { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
    taskId: owner.taskId, attemptCount: owner.attemptCount, stepId: "step-1", toolCallId: "call-1",
    resultItemId: input.resultItemId, resultItemRevision: 1, jobId: proof.jobId,
    proofSchemaVersion: proof.schemaVersion, materialDigest: proof.materialDigest }
}

describe("atomic private Scout Job source proof repository", () => {
  it("requires the exact active Scout call, result, lease, streaming Step and owned Job before result CAS and insert", async () => {
    const f = fixture(), update = vi.fn(async () => ({ id: input.resultItemId, revision: 1 }))
    await expect(updateItemWithJobSourceProofWithClient(f.client, input, update)).resolves.toEqual({ id: input.resultItemId, revision: 1 })
    expect(f.calls).toHaveLength(3)
    const [candidate, completed, insert] = f.calls
    expect(candidate?.sql).toContain('task."role" = \'scout\' AND task."taskType" = \'job_discovery\'')
    expect(candidate?.sql).toContain('task."leaseOwner" = $7')
    expect(candidate?.sql).toContain('task."attemptCount" = $6')
    expect(candidate?.sql).toContain('step."status" = \'streaming\'')
    expect(candidate?.sql).toContain('call_item."revision" = $9')
    expect(candidate?.sql).toContain('result_item."status" = \'started\'')
    expect(candidate?.sql).toContain('job."userId" = $1')
    expect(candidate?.sql).toContain('archive_ref."toolCallId" = call_item."content"->>\'toolCallId\'')
    expect(candidate?.sql).toContain('archive_ref."byteCount"::numeric =')
    expect(candidate?.sql).toContain('archive_ref."sha256" = result_item."content"->\'output\'->>\'sha256\'')
    expect(candidate?.sql).toContain("jsonb_typeof(result_item.\"content\"->'output'->'sizeBytes') = 'number'")
    expect(candidate?.values).toEqual([owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, owner.taskId, owner.attemptCount,
      owner.ownerId, proof.callItemId, proof.callItemRevision, input.resultItemId, input.expectedRevision, proof.jobId])
    expect(update).toHaveBeenCalledOnce()
    expect(insert?.sql).toContain('result_item."status" = \'completed\'')
    expect(insert?.sql).toContain('result_item."revision" = $11')
    expect(insert?.sql).toContain('ON CONFLICT DO NOTHING RETURNING "id"')
    expect(completed?.sql).toContain('result_item."status" = \'completed\'')
    expect(completed?.values?.[10]).toBe(1)
    expect(insert?.values?.[13]).toBe("step-1")
    expect(insert?.values?.[17]).toBe("call-1")
    expect(JSON.stringify(insert?.values)).not.toContain("description")
  })

  it("fails closed before result CAS when no exact eligible source row exists", async () => {
    const f = fixture([]), update = vi.fn(async () => ({ id: input.resultItemId, revision: 1 }))
    await expect(updateItemWithJobSourceProofWithClient(f.client, input, update)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(update).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(1)
  })

  it("does not insert when the result CAS returns another identity or revision", async () => {
    const f = fixture(), update = vi.fn(async () => ({ id: input.resultItemId, revision: 2 }))
    await expect(updateItemWithJobSourceProofWithClient(f.client, input, update)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(f.calls).toHaveLength(1)
  })

  it("accepts only one exact existing proof after current source eligibility was independently revalidated", async () => {
    const f = fixture(undefined, [], [exactExistingRow()]), update = vi.fn(async () => ({ id: input.resultItemId, revision: 1 }))
    await expect(updateItemWithJobSourceProofWithClient(f.client, input, update)).resolves.toEqual({ id: input.resultItemId, revision: 1 })
    expect(f.calls.map(call => call.sql.includes('FROM "agent_tool_source_proofs"'))).toEqual([false, false, false, false, true])
    expect(f.calls[4]?.values).toEqual([owner.userId, "step-1", "call-1", input.resultItemId, 1])
  })

  const conflictRows: Array<{ readonly label: string; readonly rows: TurnEngineRow[] }> = [
    { label: "missing", rows: [] }, { label: "ambiguous", rows: [exactExistingRow(), exactExistingRow()] },
    { label: "mismatched", rows: [{ ...exactExistingRow(), materialDigest: "b".repeat(64) }] },
  ]
  it.each(conflictRows)("rejects $label unique conflicts after source eligibility", async ({ rows }) => {
      const f = fixture(undefined, [], rows), update = vi.fn(async () => ({ id: input.resultItemId, revision: 1 }))
      await expect(updateItemWithJobSourceProofWithClient(f.client, input, update)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
      expect(f.calls).toHaveLength(5)
  })

  it("rejects malformed proof or a non-Scout owner before querying", async () => {
    const f = fixture(), update = vi.fn(async () => ({ id: input.resultItemId, revision: 1 }))
    await expect(updateItemWithJobSourceProofWithClient(f.client, { ...input, proof: { ...proof, materialDigest: "invalid" } }, update))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    await expect(updateItemWithJobSourceProofWithClient(f.client, { ...input, owner: { ...owner, kind: "turn" } as never }, update))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(f.calls).toHaveLength(0)
    expect(update).not.toHaveBeenCalled()
  })

  it("requires the server-owned Objective profile and exact Analyst task for the separate Analyst proof domain", async () => {
    const analystOwner = { ...owner, taskId: "analyst-1" }
    const analystProof = { ...proof, schemaVersion: ANALYST_JOB_SOURCE_PROOF_SCHEMA }
    const analystInput = { ...input, owner: analystOwner, proof: analystProof }
    const f = fixture(), update = vi.fn(async () => ({ id: input.resultItemId, revision: 1 }))
    await expect(updateItemWithJobSourceProofWithClient(f.client, analystInput, update))
      .resolves.toEqual({ id: input.resultItemId, revision: 1 })
    const candidate = f.calls[0]?.sql ?? ""
    expect(candidate).toContain('task."role" = \'analyst\' AND task."taskType" = \'job_analysis\'')
    expect(candidate).toContain('turn."source" = \'user\' AND turn."executionMode" = \'canonical_task_graph\'')
    expect(candidate).toContain('turn."input"->\'intent\' = \'{"kind":"objective_task_graph_execution","version":1}\'::jsonb')
    expect(candidate).toContain('turn."budgetSnapshot"->>\'objectiveTailorProfile\' = \'agent-harness.v2.objective-tailor-execution-budget.v1\'')
    expect(candidate).toContain("->>'maxSteps' = '96'")
    expect(candidate).toContain("trunc(")
    expect(candidate).toContain("maxOutputTokens")
    expect(candidate).toContain("ARRAY['limits', 'objectiveTailorProfile']::text[]")
    expect(candidate).toContain('task."expectedOutputSchema" = \'{"schemaVersion":"agent-harness.v2.subagent.result","role":"analyst"}\'::jsonb')
    expect(f.calls.at(-1)?.values).toContain(ANALYST_JOB_SOURCE_PROOF_SCHEMA)
    expect(update).toHaveBeenCalledOnce()
  })

  it("does not CAS the result when the exact Analyst source eligibility is absent", async () => {
    const analystInput = { ...input, owner: { ...owner, taskId: "analyst-1" },
      proof: { ...proof, schemaVersion: ANALYST_JOB_SOURCE_PROOF_SCHEMA } }
    const f = fixture([]), update = vi.fn(async () => ({ id: input.resultItemId, revision: 1 }))
    await expect(updateItemWithJobSourceProofWithClient(f.client, analystInput, update))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(f.calls[0]?.sql).toContain("objective-tailor-execution-budget.v1")
    expect(update).not.toHaveBeenCalled()
  })
})

import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { canonicalJson } from "@jobcopilot/shared"
import { jobSourceMaterialDigest, SCOUT_JOB_SOURCE_PROOF_SCHEMA } from "../tools/job-source-proof.js"
import { redactJobReadOutput } from "../tools/job-read-output-redaction.js"
import type { CanonicalToolSourceName } from "../tools/tool-result-reference-types.js"
import { readSponsorshipSourceProofWithClient, archivedSponsorshipJobGetByteCount, type SponsorshipReceipt } from "./sponsorship-source-proof-reader.js"
import type { TaskGraphVerificationScope } from "./task-graph-pg-verification-receipt-validation.js"

const scope: TaskGraphVerificationScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
  parentTaskId: "root-1", taskId: "scout-1", attemptCount: 3 }
const jobId = "c123456789012345678901234"
const rawJob = { id: jobId, company: "Example Ltd", description: "A software engineer role in Ireland.", keywords: null,
  location: "Dublin, Ireland", role: "Software Engineer", salary: null, score: null, source: "greenhouse", status: "active", url: "https://jobs.example/123" }
const callContent = { toolCallId: "call-1", toolName: "jobs.get", toolVersion: "1", status: "completed", errorCode: null, input: { jobId } }
type Row = Record<string, unknown>
const JOBS_GET_TOOL = "jobs.get" as CanonicalToolSourceName

function object(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined
}

function receipt(output: unknown = redactJobReadOutput(JOBS_GET_TOOL, { job: rawJob })): SponsorshipReceipt {
  const resultContent = { toolCallId: "call-1", output, errorCode: null }
  return { call: { id: "call-item-1", revision: 2, stepId: "step-1", attempt: scope.attemptCount },
    result: { id: "result-item-1", revision: 1, stepId: "step-1", attempt: scope.attemptCount },
    callContent, resultContent, outcome: "completed" }
}

function proofRow(input: { readonly receipt?: SponsorshipReceipt; readonly patch?: Row; readonly job?: Row } = {}): Row {
  const current = input.receipt ?? receipt(), content = current.resultContent
  return {
    userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
    taskId: scope.taskId, attemptCount: scope.attemptCount, proofStepId: "step-1", toolCallId: "call-1",
    proofResultItemId: "result-item-1", proofResultItemRevision: 1, jobId,
    proofSchemaVersion: SCOUT_JOB_SOURCE_PROOF_SCHEMA, materialDigest: jobSourceMaterialDigest(input.job ?? rawJob),
    callItemId: "call-item-1", callItemRevision: 2, callContent: current.callContent,
    resultItemId: "result-item-1", resultItemRevision: 1, resultContent: content,
    archiveId: null, archiveUserId: null, archiveSessionId: null, archiveTurnId: null, archiveTaskId: null,
    archiveStepId: null, archiveToolCallId: null, archiveSanitizedJson: null, archiveSha256: null, archiveByteCount: null,
    completionEventId: "event-result-completed", completionEventActor: "subagent", completionEventCorrelationId: "result-item-1",
    completionEventIdempotencyKey: "task:scout-1:event:tool-result-completed:call-1:result-item-1:1",
    completionEventPayload: { itemId: "result-item-1", status: "completed", content },
    ...input.patch,
  }
}

function client(rows: readonly Row[] = [proofRow()]) {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [...rows], rowCount: rows.length }))
  return { query, client: { query } }
}

function archivedFixture() {
  const job = { ...rawJob, description: `Contact alice@example.com. ${"x".repeat(9000)}` }
  const sanitizedJson = redactJobReadOutput(JOBS_GET_TOOL, { job })
  const encoded = canonicalJson(sanitizedJson), sha256 = createHash("sha256").update(encoded, "utf8").digest("hex")
  const output = { $ref: "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sizeBytes: Buffer.byteLength(encoded, "utf8"), sha256 }
  const sourceReceipt = receipt(output)
  const row = proofRow({ receipt: sourceReceipt, job })
  return { job, sanitizedJson, output, receipt: sourceReceipt, row: {
    ...row, archiveId: output.$ref, archiveUserId: scope.userId, archiveSessionId: scope.sessionId,
    archiveTurnId: scope.turnId, archiveTaskId: scope.taskId, archiveStepId: "step-1", archiveToolCallId: "call-1",
    archiveSanitizedJson: sanitizedJson, archiveSha256: sha256, archiveByteCount: output.sizeBytes,
    completionEventPayload: { itemId: "result-item-1", status: "completed", content: sourceReceipt.resultContent },
  } }
}

describe("private sponsorship source proof reader", () => {
  it("binds inline redacted content to the exact current call, result revision, proof, and completed result event", async () => {
    const sourceReceipt = receipt(), fake = client()
    const safeJob = object(redactJobReadOutput(JOBS_GET_TOOL, { job: rawJob }))?.job
    await expect(readSponsorshipSourceProofWithClient(fake.client as never, scope, jobId, sourceReceipt))
      .resolves.toEqual({ job: safeJob, materialDigest: jobSourceMaterialDigest(rawJob) })
    expect(fake.query).toHaveBeenCalledOnce()
    const [sql, values] = fake.query.mock.calls[0]!
    expect(sql).toContain('proof."resultItemId" = $12 AND proof."resultItemRevision" = $13')
    expect(sql).toContain('result."revision" = proof."resultItemRevision"')
    expect(sql).toContain('event."type" = \'item.completed\'')
    expect(sql).toContain('archive."toolCallId" = proof."toolCallId"')
    expect(values).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.parentTaskId, scope.taskId,
      scope.attemptCount, "call-item-1", 2, "step-1", "call-1", "result-item-1", 1, jobId])
  })

  it("rehydrates only the exact sanitized archive and never returns its raw listing content", async () => {
    const fixture = archivedFixture(), fake = client([fixture.row])
    const result = await readSponsorshipSourceProofWithClient(fake.client as never, scope, jobId, fixture.receipt)
    expect(result?.materialDigest).toBe(jobSourceMaterialDigest(fixture.job))
    expect(result?.job).toEqual(object(fixture.sanitizedJson)?.job)
    expect(JSON.stringify(result)).not.toContain("alice@example.com")
    expect(archivedSponsorshipJobGetByteCount(fixture.output)).toBe(fixture.output.sizeBytes)
  })

  it.each([
    ["missing", []],
    ["ambiguous", [proofRow(), proofRow()]],
    ["wrong owner", [proofRow({ patch: { userId: "another-user" } })]],
    ["old result revision", [proofRow({ patch: { proofResultItemRevision: 0 } })]],
    ["unmatched call item", [proofRow({ patch: { callItemId: "other-call" } })]],
    ["missing result completion event", [proofRow({ patch: { completionEventId: null } })]],
    ["wrong result completion actor", [proofRow({ patch: { completionEventActor: "assistant" } })]],
    ["wrong result completion idempotency", [proofRow({ patch: { completionEventIdempotencyKey: "other" } })]],
    ["wrong result completion content", [proofRow({ patch: { completionEventPayload: { itemId: "result-item-1", status: "completed", content: { output: "drift" } } } })]],
  ] as const)("fails closed for %s proof or receipt evidence", async (_name, rows) => {
    const fake = client(rows)
    await expect(readSponsorshipSourceProofWithClient(fake.client as never, scope, jobId, receipt())).resolves.toBeNull()
  })

  it("rejects archived owner, reference digest, byte count, and sanitized content mismatches", async () => {
    const fixture = archivedFixture()
    for (const patch of [
      { archiveUserId: "another-user" }, { archiveSessionId: "other-session" }, { archiveTaskId: "other-task" },
      { archiveStepId: "other-step" }, { archiveToolCallId: "other-call" }, { archiveSha256: "b".repeat(64) },
      { archiveByteCount: Number(fixture.output.sizeBytes) + 1 },
      { archiveSanitizedJson: { job: { ...rawJob, description: "tampered" } } },
    ]) {
      const fake = client([{ ...fixture.row, ...patch }])
      await expect(readSponsorshipSourceProofWithClient(fake.client as never, scope, jobId, fixture.receipt)).resolves.toBeNull()
    }
  })

  it("does not accept malformed, oversized, or failed archived reads", async () => {
    expect(archivedSponsorshipJobGetByteCount({ $ref: "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sizeBytes: 1_048_577, sha256: "a".repeat(64) })).toBeNull()
    expect(archivedSponsorshipJobGetByteCount({ $ref: "tool-result-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sizeBytes: 9, sha256: "a".repeat(64), extra: true })).toBeNull()
    const bad = receipt({ job: null })
    await expect(readSponsorshipSourceProofWithClient(client().client as never, scope, jobId, { ...bad, outcome: "failed" })).resolves.toBeNull()
  })
})

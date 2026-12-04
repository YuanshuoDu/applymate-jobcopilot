import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import {
  bindReviewedApplicationSubmissionMaterial,
  buildApplicationSubmissionManifest,
  hashAgentReceiptValue,
  type ReviewedApplicationSubmissionMaterial,
} from "@jobcopilot/shared"
import { readSelectedJobReviewedArtifactWithClient, type SelectedJobReviewedArtifact } from "../runtime/selected-job-reviewed-artifact-read.js"
import type { SubagentLease } from "../runtime/subagents/types.js"
import { readApplicationFillCompletionMaterial, writeReviewedApplicationFillManifest } from "./reviewed-application-fill-completion.js"

vi.mock("../runtime/selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: vi.fn() }))

const lease = {
  userId: "user", sessionId: "session", turnId: "fill-turn", id: "filler", ownerId: "worker", attemptCount: 3,
  leaseExpiresAt: new Date("2099-01-02T03:04:05.001Z"),
} as SubagentLease
const payload = { applicationTaskId: "application", jobId: "job", resumeId: "resume", coverLetterId: null }
const proof: SelectedJobReviewedArtifact = {
  sourceTurnId: "source-turn", rootTaskId: "root", graphRevision: 7, jobId: "job",
  writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "receipt", artifactId: "artifact", version: 3,
  reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}`,
  content: "Private verified body.",
}
const { content, ...identity } = proof
const marker = { reviewedApplicationMaterialSource: {
  schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: proof.sourceTurnId,
} }
const bindingData = {
  schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
  userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, applicationTaskId: payload.applicationTaskId,
  fillerTaskId: lease.id, attemptCount: 2, leaseOwner: "prior-worker", leaseExpiresAt: "2099-01-01T03:04:05.001Z", ...identity,
}
const binding = { actor: "worker", data: bindingData }
const hint = { kind: "selected" as const, sourceTurnId: proof.sourceTurnId }

function readFixture(rows: Array<{ actor: string; data: unknown }>) {
  const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows, rowCount: rows.length }))
  const client = { query } as unknown as PoolClient
  const read = (replay: boolean) => readApplicationFillCompletionMaterial(client, { lease, hint, lockedInput: marker, payload, replay })
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(proof)
  return { client, query, read }
}

describe("readApplicationFillCompletionMaterial", () => {
  it("rebinds a historic browser attempt to the current proof for replay without another readback", async () => {
    const fixture = readFixture([binding])
    const material = await bindReviewedApplicationSubmissionMaterial(payload, identity)
    expect(await fixture.read(true)).toEqual({ kind: "reviewed", material })
    expect(fixture.query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("LIMIT 2"), ["application", "fill-turn"])
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenLastCalledWith(fixture.client, {
      userId: "user", sessionId: "session", jobId: "job", sourceTurnId: "source-turn",
    })
  })

  it.each([
    { rows: [] },
    { rows: [binding, binding] },
    { rows: [{ actor: "user", data: bindingData }] },
    { rows: [{ actor: "worker", data: { ...bindingData, userId: "foreign" } }] },
    { rows: [{ actor: "worker", data: { ...bindingData, attemptCount: 4 } }] },
    { rows: [{ actor: "worker", data: { ...bindingData, coverLetter: content } }] },
    { rows: [{ actor: "worker", data: { ...bindingData, proof: { sourceTurnId: proof.sourceTurnId } } }] },
  ])("refuses a missing, ambiguous or foreign browser start %#", async ({ rows }) => {
    expect(await readFixture(rows).read(true)).toEqual({ kind: "invalid" })
  })

  it("refuses to issue against a historic attempt or a valid binding with no attested field", async () => {
    expect(await readFixture([binding]).read(false)).toEqual({ kind: "invalid" })
    const currentBinding = { actor: "worker", data: {
      ...bindingData, attemptCount: lease.attemptCount, leaseOwner: lease.ownerId, leaseExpiresAt: lease.leaseExpiresAt.toISOString(),
    } }
    expect(await readFixture([currentBinding]).read(false)).toEqual({ kind: "invalid" })
  })

  it("rejects the exact prior event once the current immutable artifact has changed", async () => {
    const fixture = readFixture([binding])
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue({ ...proof, version: 4 })
    expect(await fixture.read(true)).toEqual({ kind: "invalid" })
  })

  it("does not downgrade to legacy when a browser-start event has a missing Turn marker", async () => {
    const fixture = readFixture([{ actor: "worker", data: { ...bindingData, fillTurnId: undefined } }])
    await expect(readApplicationFillCompletionMaterial(fixture.client, {
      lease, hint: { kind: "absent" }, lockedInput: {}, payload, replay: false,
    })).resolves.toEqual({ kind: "invalid" })
    expect(fixture.query).toHaveBeenCalledWith(expect.stringContaining(`"data"->>'fillTurnId' IS NULL`), [payload.applicationTaskId, lease.turnId])
  })
})

function artifactClient(change: Record<string, unknown> = {}) {
  const query = vi.fn(async (_sql: string, values: readonly unknown[]) => {
    const [id, userId, jobId, artifactType, baseHash, serialized, hash, constraintHash, provenanceRefs, evidenceRefs] = values
    return { rowCount: 1, rows: [{
      id, userId, jobId, artifactType, baseId: id, baseHash, content: JSON.parse(String(serialized)) as unknown, hash,
      constraintHash, provenanceRefs, evidenceRefs, lifecycle: "base", version: 1, previousHash: null,
      createdAt: new Date(), updatedAt: new Date(), ...change,
    }] }
  })
  return { query, client: { query } as unknown as PoolClient }
}

describe("writeReviewedApplicationFillManifest", () => {
  it("uses the immutable repository and writes precisely the shared v2 manifest", async () => {
    const material = await bindReviewedApplicationSubmissionMaterial(payload, identity)
    if (!material) throw new Error("Invalid fixture proof")
    const answersHash = await hashAgentReceiptValue("answers", null)
    const { client, query } = artifactClient()
    const hash = await writeReviewedApplicationFillManifest(client, lease.userId, material, answersHash)
    const [sql, values] = query.mock.calls[0]!
    expect(sql).toContain('INSERT INTO "agent_artifact"')
    expect(sql).toContain("ON CONFLICT DO NOTHING")
    expect(values.slice(0, 4)).toEqual(["application:application", "user", "job", "application"])
    const raw = String(values[5])
    expect(JSON.parse(raw)).toEqual(buildApplicationSubmissionManifest(material, answersHash))
    expect(raw).not.toContain(content)
    expect(raw).not.toContain("source-turn")
    expect(hash).toEqual(values[6])
  })

  it("throws before issuance if the existing row cannot represent the exact immutable manifest", async () => {
    const material = await bindReviewedApplicationSubmissionMaterial(payload, identity)
    if (!material) throw new Error("Invalid fixture proof")
    const { client } = artifactClient({ content: { schemaVersion: "agent-harness.application-submission.v1" } })
    await expect(writeReviewedApplicationFillManifest(client, lease.userId, material, "a".repeat(64)))
      .rejects.toThrow("conflicts with immutable evidence")
  })

  it("never tries the repository for a malformed v2 commitment", async () => {
    const { client, query } = artifactClient()
    const material: ReviewedApplicationSubmissionMaterial = { ...payload, reviewedCoverLetterHash: "invalid" }
    await expect(writeReviewedApplicationFillManifest(client, lease.userId, material, "a".repeat(64)))
      .rejects.toThrow("manifest is invalid")
    expect(query).not.toHaveBeenCalled()
  })
})

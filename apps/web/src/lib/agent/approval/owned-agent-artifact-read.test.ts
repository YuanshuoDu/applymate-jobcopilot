import { buildApplicationSubmissionManifest } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { hashArtifactContent } from "../artifacts/hash"

const mocks = vi.hoisted(() => ({ rls: vi.fn(() => false), tenantUser: vi.fn(() => "owner-1"), authenticated: vi.fn(() => false) }))
vi.mock("@/lib/db/tenant-store", () => ({ tenantRlsEnabled: mocks.rls, currentTenantUserId: mocks.tenantUser, isTenantContextAuthenticated: mocks.authenticated }))

import { readOwnedApplicationArtifactStatus, readOwnedCoverLetterHead } from "./owned-agent-artifact-read"

const input = { userId: "owner-1", applicationTaskId: "application-1", jobId: "job-1" }
const material = { applicationTaskId: input.applicationTaskId, jobId: input.jobId, resumeId: "resume-1", coverLetterId: null }
const manifest = buildApplicationSubmissionManifest(material, "a".repeat(64))!
const expectedHash = hashArtifactContent(manifest)
const constraintHash = hashArtifactContent({ applicationTaskId: input.applicationTaskId, jobId: input.jobId })
const artifactId = "application:" + input.applicationTaskId
const applicationInput = { ...input, expectedHash, constraintHash, manifest }
const artifact = {
  id: artifactId, userId: input.userId, jobId: input.jobId, artifactType: "application", lifecycle: "base",
  baseId: artifactId, baseHash: expectedHash, hash: expectedHash, version: 1, previousHash: null,
  constraintHash, provenanceRefs: ["application-task:" + input.applicationTaskId],
  evidenceRefs: ["application-task:" + input.applicationTaskId], content: manifest,
}
const cover = { userId: "owner-1", artifactId: "draft-1", jobId: "job-1", version: 2, contentHash: "sha256:" + "a".repeat(64) }

function tx(rows: unknown[] = []) {
  return {
    agentArtifact: { findFirst: vi.fn(async () => rows[0] ?? null) },
    $queryRaw: vi.fn(async (_query: unknown, ..._values: unknown[]) => rows),
    $queryRawUnsafe: vi.fn(async (_query: string, ..._values: unknown[]) => rows),
  }
}

describe("owned AgentArtifact reader", () => {
  beforeEach(() => {
    mocks.rls.mockReset().mockReturnValue(false)
    mocks.tenantUser.mockReset().mockReturnValue("owner-1")
    mocks.authenticated.mockReset().mockReturnValue(false)
  })

  it("returns valid only for the exact owner/job immutable manifest", async () => {
    const client = tx([artifact])
    await expect(readOwnedApplicationArtifactStatus(client as never, applicationInput)).resolves.toBe("valid")
    expect(client.agentArtifact.findFirst).toHaveBeenCalledWith({
      where: { id: artifactId, userId: input.userId, jobId: input.jobId },
      select: {
        id: true, userId: true, jobId: true, artifactType: true, lifecycle: true, baseId: true,
        baseHash: true, hash: true, version: true, previousHash: true, constraintHash: true,
        provenanceRefs: true, evidenceRefs: true, content: true,
      },
    })
  })

  it("distinguishes a truly absent legacy row from a present malformed owned row", async () => {
    await expect(readOwnedApplicationArtifactStatus(tx() as never, applicationInput)).resolves.toBe("missing")
    await expect(readOwnedApplicationArtifactStatus(tx([{ ...artifact, evidenceRefs: [] }]) as never, applicationInput)).resolves.toBe("invalid")
    await expect(readOwnedApplicationArtifactStatus(tx([{ ...artifact, content: { ...manifest, jobId: "other-job" } }]) as never, applicationInput)).resolves.toBe("invalid")
  })

  it("uses only the authenticated status capability and rejects an altered owner parameter", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(true)
    const client = tx([{ status: "valid" }])
    await expect(readOwnedApplicationArtifactStatus(client as never, { ...applicationInput, userId: "other-owner" })).resolves.toBe("unavailable")
    expect(client.$queryRawUnsafe).not.toHaveBeenCalled()
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
  })

  it("accepts only a single closed status returned by the restricted capability", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(true)
    const client = tx([{ status: "invalid" }])
    await expect(readOwnedApplicationArtifactStatus(client as never, applicationInput)).resolves.toBe("invalid")
    expect(client.$queryRawUnsafe).toHaveBeenCalledTimes(1)
    expect(client.$queryRawUnsafe.mock.calls[0]?.[0]).toContain("app_read_owned_application_artifact_status")
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
    await expect(readOwnedApplicationArtifactStatus(tx([{ status: "foreign" }]) as never, applicationInput)).resolves.toBe("unavailable")
    await expect(readOwnedApplicationArtifactStatus(tx([{}, {}]) as never, applicationInput)).resolves.toBe("unavailable")
  })

  it("returns unavailable when the restricted read or verified identity is unavailable", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(true)
    const denied = tx()
    denied.$queryRawUnsafe.mockRejectedValue(new Error("permission denied for function"))
    await expect(readOwnedApplicationArtifactStatus(denied as never, applicationInput)).resolves.toBe("unavailable")
    mocks.tenantUser.mockReturnValue("other-owner")
    await expect(readOwnedApplicationArtifactStatus(tx([{ status: "missing" }]) as never, applicationInput)).resolves.toBe("unavailable")
  })

  it("returns only one exact cover-letter head and keeps malformed requests closed", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(true)
    const head = { id: cover.artifactId, content: { kind: "agent_artifact_version", artifactId: cover.artifactId, version: 2, contentHash: cover.contentHash } }
    const client = tx([head])
    await expect(readOwnedCoverLetterHead(client as never, cover)).resolves.toEqual(head)
    await expect(readOwnedCoverLetterHead(client as never, { ...cover, version: 0 })).resolves.toBeNull()
    expect(client.$queryRawUnsafe).toHaveBeenCalledTimes(1)
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
  })

  it("does not issue a private capability without a verified HTTP tenant context or candidate grant", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(false)
    const client = tx([{ status: "valid" }])
    await expect(readOwnedApplicationArtifactStatus(client as never, applicationInput)).resolves.toBe("unavailable")
    await expect(readOwnedCoverLetterHead(client as never, cover)).resolves.toBeNull()
    expect(client.$queryRawUnsafe).not.toHaveBeenCalled()
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
    mocks.authenticated.mockReturnValue(true)
    client.$queryRawUnsafe.mockRejectedValue(new Error("permission denied for function"))
    await expect(readOwnedApplicationArtifactStatus(client as never, applicationInput)).resolves.toBe("unavailable")
  })
})

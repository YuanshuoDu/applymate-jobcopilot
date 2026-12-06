import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ rls: vi.fn(() => false), tenantUser: vi.fn(() => "owner-1"), authenticated: vi.fn(() => false) }))
vi.mock("@/lib/db/tenant-store", () => ({ tenantRlsEnabled: mocks.rls, currentTenantUserId: mocks.tenantUser, isTenantContextAuthenticated: mocks.authenticated }))

import { hasOwnedApplicationArtifact, readOwnedCoverLetterHead } from "./owned-agent-artifact-read"

const input = { userId: "owner-1", applicationTaskId: "application-1", jobId: "job-1" }
const cover = { userId: "owner-1", artifactId: "draft-1", jobId: "job-1", version: 2, contentHash: "sha256:" + "a".repeat(64) }

function tx(rows: unknown[] = []) {
  return {
    agentArtifact: { findFirst: vi.fn(async () => rows[0] ?? null) },
    $queryRaw: vi.fn(async () => rows),
  }
}

describe("owned AgentArtifact reader", () => {
  beforeEach(() => {
    mocks.rls.mockReset().mockReturnValue(false)
    mocks.tenantUser.mockReset().mockReturnValue("owner-1")
    mocks.authenticated.mockReset().mockReturnValue(false)
  })

  it("keeps the existing owner and job predicates outside RLS mode", async () => {
    const client = tx([{ id: "application:application-1" }])
    await expect(hasOwnedApplicationArtifact(client as never, input)).resolves.toBe(true)
    expect(client.agentArtifact.findFirst).toHaveBeenCalledWith({
      where: { id: "application:application-1", userId: input.userId, jobId: input.jobId }, select: { id: true },
    })
  })

  it("uses only the exact capability in RLS mode and rejects an altered owner parameter", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(true)
    const client = tx([{ artifact_exists: true }])
    await expect(hasOwnedApplicationArtifact(client as never, { ...input, userId: "other-owner" })).resolves.toBe(false)
    expect(client.$queryRaw).not.toHaveBeenCalled()
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
  })

  it("uses the exact owner capability when authenticated tenant context matches", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(true)
    const client = tx([{ artifact_exists: true }])
    await expect(hasOwnedApplicationArtifact(client as never, input)).resolves.toBe(true)
    expect(client.$queryRaw).toHaveBeenCalledTimes(1)
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
  })

  it("returns only one exact cover-letter head and keeps malformed requests closed", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(true)
    const head = { id: cover.artifactId, content: { kind: "agent_artifact_version", artifactId: cover.artifactId, version: 2, contentHash: cover.contentHash } }
    const client = tx([head])
    await expect(readOwnedCoverLetterHead(client as never, cover)).resolves.toEqual(head)
    await expect(readOwnedCoverLetterHead(client as never, { ...cover, version: 0 })).resolves.toBeNull()
    expect(client.$queryRaw).toHaveBeenCalledTimes(1)
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
  })

  it("does not issue the capability query when the authenticated tenant differs", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(true)
    mocks.tenantUser.mockReturnValue("other-owner")
    const client = tx([{ id: cover.artifactId, content: {} }])
    await expect(readOwnedCoverLetterHead(client as never, cover)).resolves.toBeNull()
    expect(client.$queryRaw).not.toHaveBeenCalled()
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
  })

  it("does not issue a private capability without a verified HTTP tenant context", async () => {
    mocks.rls.mockReturnValue(true)
    mocks.authenticated.mockReturnValue(false)
    const client = tx([{ artifact_exists: true }])
    await expect(hasOwnedApplicationArtifact(client as never, input)).resolves.toBe(false)
    await expect(readOwnedCoverLetterHead(client as never, cover)).resolves.toBeNull()
    expect(client.$queryRaw).not.toHaveBeenCalled()
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
  })

  it("fails closed when the candidate role has no capability execution grant", async () => {
    mocks.rls.mockReturnValue(true)
    const client = tx()
    client.$queryRaw.mockRejectedValue(new Error("permission denied for function"))
    await expect(hasOwnedApplicationArtifact(client as never, input)).resolves.toBe(false)
    await expect(readOwnedCoverLetterHead(client as never, cover)).resolves.toBeNull()
    expect(client.agentArtifact.findFirst).not.toHaveBeenCalled()
  })
})

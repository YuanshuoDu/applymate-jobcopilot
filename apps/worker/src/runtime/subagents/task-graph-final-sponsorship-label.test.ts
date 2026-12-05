import { describe, expect, it, vi } from "vitest"
import { isSafeSponsorshipJobLabel, numberedSponsorshipJobLabel,
  projectCurrentCandidateSponsorshipJobLabelWithClient, readOwnedSponsorshipJobLabelWithClient } from "./task-graph-final-sponsorship-label.js"

describe("terminal sponsorship job label", () => {
  it("reads only owner-scoped public display fields under a share lock", async () => {
    const query = vi.fn(async (..._args: unknown[]) => ({ rows: [{ company: "Acme", role: "Senior Engineer", location: "Dublin" }] }))
    await expect(readOwnedSponsorshipJobLabelWithClient({ query } as never, {
      userId: "user-1", jobId: "job-1", protectedIds: ["job-1", "user-1"],
    })).resolves.toBe("Acme — Senior Engineer — Dublin")
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SELECT "company", "role", "location"'), ["job-1", "user-1"])
    expect(String(query.mock.calls[0]?.[0])).toContain('WHERE "id" = $1 AND "userId" = $2 FOR SHARE')
  })

  it("redacts sensitive text and removes controls, bidi and Markdown link syntax", async () => {
    const query = vi.fn(async () => ({ rows: [{ company: "Acme\n[evil](https://bad.example)\u202E", role: "Engineer*\n", location: null }] }))
    const label = await readOwnedSponsorshipJobLabelWithClient({ query } as never, {
      userId: "user-1", jobId: "job-1", protectedIds: ["job-1"],
    })
    expect(label).toBe("Acme evil — Engineer")
    expect(isSafeSponsorshipJobLabel(label)).toBe(true)
    expect(label).not.toContain("\n")
    expect(label).not.toContain("\u202e")
    expect(label).not.toContain("](")
  })

  it("rejects identifying or excessively long fields and numbers missing or colliding labels", async () => {
    const missing = await readOwnedSponsorshipJobLabelWithClient({ query: vi.fn(async () => ({ rows: [] })) } as never, {
      userId: "user-1", jobId: "job-1", protectedIds: ["job-1"],
    })
    const opaque = await readOwnedSponsorshipJobLabelWithClient({ query: vi.fn(async () => ({ rows: [
      { company: "c123456789012345678901234", role: "Engineer", location: null },
    ] })) } as never, { userId: "user-1", jobId: "job-2", protectedIds: ["job-2"] })
    const echoedId = await readOwnedSponsorshipJobLabelWithClient({ query: vi.fn(async () => ({ rows: [
      { company: "job-secret-3", role: "Engineer", location: null },
    ] })) } as never, { userId: "user-1", jobId: "job-secret-3", protectedIds: ["job-secret-3"] })
    const contact = await readOwnedSponsorshipJobLabelWithClient({ query: vi.fn(async () => ({ rows: [
      { company: "ApplyMate jobs@example.com", role: "Engineer", location: null },
    ] })) } as never, { userId: "user-1", jobId: "job-4", protectedIds: ["job-4"] })
    expect(missing).toBeNull()
    expect(opaque).toBeNull()
    expect(echoedId).toBeNull()
    expect(contact).toBeNull()
    expect(numberedSponsorshipJobLabel(1, "Acme — Engineer")).toBe("Job 1 — Acme — Engineer")
    expect(numberedSponsorshipJobLabel(2, "Acme — Engineer")).toBe("Job 2 — Acme — Engineer")
    expect(numberedSponsorshipJobLabel(3, null)).toBe("Job 3 — job identity unavailable")
    expect(numberedSponsorshipJobLabel(9, null)).toBeNull()
  })

  it("does not query or display a Job for a wrong candidate or stale Scout attempt", async () => {
    const scout = { taskId: "scout-1", attempt: 2, jobs: new Set(["job-1"]) }
    const query = vi.fn(async () => ({ rows: [{ company: "Secret employer", role: "Engineer", location: null }] }))
    const common = { userId: "user-1", jobId: "job-1", ordinal: 1, protectedIds: ["user-1", "job-1"], scout }
    const wrongJob = await projectCurrentCandidateSponsorshipJobLabelWithClient({ query } as never, {
      ...common, target: { scoutTaskId: "scout-1", scoutAttempt: 2, jobId: "job-2" },
    })
    const staleAttempt = await projectCurrentCandidateSponsorshipJobLabelWithClient({ query } as never, {
      ...common, target: { scoutTaskId: "scout-1", scoutAttempt: 1, jobId: "job-1" },
    })
    expect(wrongJob).toEqual({ label: "Job 1 — job identity unavailable", available: false })
    expect(staleAttempt).toEqual({ label: "Job 1 — job identity unavailable", available: false })
    expect(query).not.toHaveBeenCalled()

    const currentQuery = vi.fn(async () => ({ rows: [{ company: "Acme", role: "Engineer", location: null }] }))
    await expect(projectCurrentCandidateSponsorshipJobLabelWithClient({ query: currentQuery } as never, {
      ...common, target: { scoutTaskId: "scout-1", scoutAttempt: 2, jobId: "job-1" },
    })).resolves.toEqual({ label: "Job 1 — Acme — Engineer", available: true })
  })
})

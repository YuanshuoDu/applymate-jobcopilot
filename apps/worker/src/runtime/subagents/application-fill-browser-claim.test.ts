import type { Pool, PoolClient } from "pg"
import { parseReviewedApplicationFillBrowserStartEvent } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  readSelectedJobReviewedArtifactWithClient,
  type SelectedJobReviewedArtifact,
} from "../selected-job-reviewed-artifact-read.js"
import {
  reviewedApplicationFillSelector,
  type ReviewedApplicationFillSelector,
} from "../reviewed-application-fill-binding.js"
import { claimApplicationFillBrowserStart } from "./application-fill-browser-claim.js"
import type { SubagentLease } from "./types.js"

vi.mock("../selected-job-reviewed-artifact-read.js", () => ({
  readSelectedJobReviewedArtifactWithClient: vi.fn(),
}))

const lease = {
  userId: "owner",
  sessionId: "session",
  turnId: "fill-turn",
  id: "filler",
  role: "application_filler",
  taskType: "application_fill_for_review",
  ownerId: "lease-owner",
  attemptCount: 2,
  leaseExpiresAt: new Date("2099-01-02T03:04:05.001Z"),
} as SubagentLease

const proof: SelectedJobReviewedArtifact = {
  sourceTurnId: "source-turn",
  rootTaskId: "source-root",
  graphRevision: 7,
  jobId: "job",
  writerTaskId: "writer",
  reviewerTaskId: "reviewer",
  reviewerToolCallId: "review-call",
  reviewHash: `sha256:${"a".repeat(64)}`,
  artifactId: "draft",
  version: 3,
  contentHash: `sha256:${"b".repeat(64)}`,
  sourceDigest: `sha256:${"c".repeat(64)}`,
  content: "Private verified cover letter.\nUse the exact original wording.",
}
const turnInput = {
  reviewedApplicationMaterialSource: {
    schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1",
    sourceTurnId: proof.sourceTurnId,
  },
}
const selected = reviewedApplicationFillSelector(turnInput)

type FixtureOptions = {
  input?: unknown
  checkpoint?: string
  hasApp?: boolean
  hasLiveFiller?: boolean
  priorBindings?: number
  compareAndSet?: boolean
}

function fixture(options: FixtureOptions = {}) {
  const calls: string[] = []
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) {
      calls.push(sql)
      return { rows: [], rowCount: 0 }
    }
    const matched = (marker: string, rows: unknown[]) => {
      calls.push(marker)
      return { rows, rowCount: rows.length }
    }
    if (sql.includes("set_config")) return matched("tenant", [])
    if (sql.includes("pg_advisory_xact_lock")) return matched("source-fence", [{ transaction_id: "9" }])
    if (sql.includes("pg_current_xact_id")) return matched("verify-fence", [{ transaction_id: "9" }])
    if (sql.includes("FROM agent_sessions")) return matched("session", [{ status: "running" }])
    if (sql.includes("FROM agent_turns")) {
      return matched("turn", [
        { status: "in_progress", input: Object.hasOwn(options, "input") ? options.input : turnInput },
      ])
    }
    if (sql.startsWith('SELECT sub."id"')) {
      return matched("filler", options.hasLiveFiller === false ? [] : [{ id: lease.id }])
    }
    if (sql.includes("FROM application_tasks")) {
      return matched("app", options.hasApp === false ? [] : [
        { id: "application", status: "filling", checkpoint: options.checkpoint ?? "taskgraph_fill_queued" },
      ])
    }
    if (sql.includes('FROM "application_task_events"')) {
      const prior = Array.from({ length: options.priorBindings ?? 0 }, (_, id) => ({ id }))
      return matched("prior", prior)
    }
    if (sql.includes('INSERT INTO "application_task_events"')) return matched("bind", [{ id: "binding" }])
    if (sql.startsWith("UPDATE application_tasks")) {
      return matched("claim", options.compareAndSet === false ? [] : [{ id: "application" }])
    }
    throw new Error("Unexpected browser-start query")
  })
  const release = vi.fn()
  const client = { query, release } as unknown as PoolClient
  const connect = vi.fn(async () => client)
  const pool = { connect } as unknown as Pool
  vi.mocked(readSelectedJobReviewedArtifactWithClient).mockImplementation(async () => {
    calls.push("proof")
    return proof
  })
  const claim = (expectedSelector: ReviewedApplicationFillSelector = selected) => claimApplicationFillBrowserStart({
    pool, expectedSelector, lease, applicationTaskId: "application", jobId: "job",
  })
  return { calls, query, claim, client, connect, release }
}

beforeEach(() => vi.resetAllMocks())

describe("claimApplicationFillBrowserStart", () => {
  it("locks in order and commits the exact private binding together with browser_active", async () => {
    const state = fixture()
    expect(await state.claim()).toEqual({ status: "claimed", reviewedMaterial: proof })
    expect(state.calls).toEqual([
      "BEGIN", "tenant", "source-fence", "verify-fence", "session", "turn", "filler", "app",
      "prior", "proof", "bind", "claim", "COMMIT",
    ])
    expect(state.release).toHaveBeenCalledOnce()
    expect(readSelectedJobReviewedArtifactWithClient).toHaveBeenCalledExactlyOnceWith(state.client, {
      userId: "owner", sessionId: "session", jobId: "job", sourceTurnId: "source-turn",
    })
    expect(state.query.mock.calls.find(([sql]) => sql.includes("FROM application_tasks"))?.[1])
      .toEqual(["application", "owner", "job", "session", "fill-turn"])
    const binding = state.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO "application_task_events"'))
    expect(binding?.[0]).toContain("'reviewed_application_fill_browser_started', 'worker'")
    expect(binding?.[1]?.slice(1, 3)).toEqual([
      "application", "Reviewed application material bound to browser-start attempt.",
    ])
    const raw = binding?.[1]?.[3]
    expect(typeof raw).toBe("string")
    expect(JSON.parse(raw as string)).toEqual({
      schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1",
      userId: "owner", sessionId: "session", fillTurnId: "fill-turn", jobId: "job",
      applicationTaskId: "application", fillerTaskId: "filler", attemptCount: 2,
      leaseOwner: "lease-owner", leaseExpiresAt: "2099-01-02T03:04:05.001Z",
      sourceTurnId: "source-turn", rootTaskId: "source-root", graphRevision: 7,
      writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call",
      reviewHash: proof.reviewHash, artifactId: "draft", version: 3,
      contentHash: proof.contentHash, sourceDigest: proof.sourceDigest,
    })
    expect(parseReviewedApplicationFillBrowserStartEvent(raw)).toMatchObject({
      fillerTaskId: lease.id, attemptCount: lease.attemptCount, proof: { contentHash: proof.contentHash },
    })
    expect(raw).not.toContain("Private verified cover letter")
    const update = state.query.mock.calls.find(([sql]) => sql.startsWith("UPDATE application_tasks"))
    expect(update?.[0]).toContain('sub."leaseExpiresAt">clock_timestamp()')
    expect(update?.[0]).toContain('sub."interruptRequestedAt" IS NULL')
    expect(update?.[1]).toEqual([
      lease.id, lease.sessionId, lease.turnId, lease.ownerId, lease.attemptCount, lease.leaseExpiresAt,
      "owner", "application", "job",
    ])
  })

  it("preserves the unmarked claim without checking or saving reviewed proof", async () => {
    const state = fixture({ input: {} })
    expect(await state.claim({ kind: "absent" })).toEqual({ status: "claimed" })
    expect(state.calls).toEqual(["BEGIN", "tenant", "session", "turn", "filler", "app", "prior", "claim", "COMMIT"])
  })

  it.each([
    { input: {}, expected: selected },
    { input: turnInput, expected: { kind: "absent" } as const },
    { input: { reviewedApplicationMaterialSource: null }, expected: selected },
    { input: turnInput, expected: { kind: "selected", sourceTurnId: "another-source" } as const },
  ])("rejects an added, removed, malformed, or changed marker under the locks %#", async ({ input, expected }) => {
    const state = fixture({ input })
    expect(await state.claim(expected)).toEqual({ status: "conflict" })
    expect(state.calls.at(-1)).toBe("ROLLBACK")
    expect(state.calls).not.toContain("proof")
    expect(state.calls).not.toContain("claim")
  })

  it.each([
    null,
    { ...proof, jobId: "foreign-job" },
    { ...proof, sourceTurnId: "wrong-source" },
  ])("rolls back stale or mismatched material before browser_active %#", async material => {
    const state = fixture()
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue(material)
    expect(await state.claim()).toEqual({ status: "conflict" })
    expect(state.calls.slice(-2)).toEqual(["prior", "ROLLBACK"])
    expect(state.calls).not.toContain("bind")
    expect(state.calls).not.toContain("claim")
  })

  it("refuses a binding the shared completion parser could not read", async () => {
    const state = fixture()
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue({ ...proof, contentHash: "invalid" })
    expect(await state.claim()).toEqual({ status: "conflict" })
    expect(state.calls.slice(-2)).toEqual(["prior", "ROLLBACK"])
    expect(state.calls).not.toContain("bind")
    expect(state.calls).not.toContain("claim")
  })

  it.each(["x".repeat(2_001), "noncanonical\r\nline endings"])("does not claim unsupported textarea material before browser start", async content => {
    const state = fixture()
    vi.mocked(readSelectedJobReviewedArtifactWithClient).mockResolvedValue({ ...proof, content })
    expect(await state.claim()).toEqual({ status: "conflict" })
    expect(state.calls.slice(-2)).toEqual(["prior", "ROLLBACK"])
    expect(state.calls).not.toContain("bind")
    expect(state.calls).not.toContain("claim")
  })

  it("rejects a previously bound occurrence even if the marker has since been removed", async () => {
    const state = fixture({ input: {}, priorBindings: 1 })
    expect(await state.claim({ kind: "absent" })).toEqual({ status: "conflict" })
    expect(state.calls.slice(-2)).toEqual(["prior", "ROLLBACK"])
  })

  it("keeps an already-started browser occurrence closed to another launch", async () => {
    const state = fixture({ checkpoint: "browser_active", priorBindings: 1 })
    expect(await state.claim()).toEqual({ status: "already_started" })
    expect(state.calls.slice(-2)).toEqual(["app", "COMMIT"])
    expect(state.calls).not.toContain("proof")
  })

  it("rolls back the proof insert when the exact lease or checkpoint fails the final compare-and-set", async () => {
    const state = fixture({ compareAndSet: false })
    expect(await state.claim()).toEqual({ status: "conflict" })
    expect(state.calls.slice(-3)).toEqual(["bind", "claim", "ROLLBACK"])
  })

  it("rejects a stopped or expired filler before reading the application proof", async () => {
    const state = fixture({ hasLiveFiller: false })
    expect(await state.claim()).toEqual({ status: "stale" })
    expect(state.calls.slice(-2)).toEqual(["filler", "ROLLBACK"])
    expect(state.calls).not.toContain("app")
  })

  it("rejects a different ApplicationTask or Job before reading proof", async () => {
    const state = fixture({ hasApp: false })
    expect(await state.claim()).toEqual({ status: "conflict" })
    expect(state.calls.slice(-2)).toEqual(["app", "ROLLBACK"])
  })

  it("rejects an invalid selector before opening a database connection", async () => {
    const state = fixture()
    expect(await state.claim({ kind: "invalid" })).toEqual({ status: "conflict" })
    expect(state.connect).not.toHaveBeenCalled()
  })
})

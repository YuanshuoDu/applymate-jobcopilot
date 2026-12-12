import { describe, expect, it, vi } from "vitest"
import { TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, type TaskGraphVerificationEvidenceProjection } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_SNAPSHOT_VERSION, type TaskGraphSnapshot } from "../subagents/task-graph-snapshot.js"
import {
  analystCoverageForClaim, attachAnalystCoverageCandidate, projectAnalystCoverageShortfalls, recordConfirmedAnalystCoverage, withAnalystCoverageObservation,
  readOptionalAnalystCoverage, type AnalystCoverageCandidate,
} from "./task-graph-analyst-coverage-context.js"
import type { StepContextRequest } from "./step-context-builder.js"

const snapshot: TaskGraphSnapshot = {
  schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION,
  nodes: ["scout-x", "other", "scout-b", "scout-a"].map(key => ({
    key, taskId: key + "-task", templateId: key === "other" ? "analyst" : "scout",
    goal: "Discover a cohort", successCriteria: ["Find jobs"],
    dependsOn: [], depth: 1,
  })),
}
const schemaVersion = TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION
const scout = (...jobIds: string[]): TaskGraphVerificationEvidenceProjection => ({
  schemaVersion, role: "scout", candidates: jobIds.map(jobId => ({ jobId, evidenceIds: [] })), evidenceIds: [],
})
const analyst = (...jobIds: string[]): TaskGraphVerificationEvidenceProjection => ({
  schemaVersion, role: "analyst", findings: jobIds.map(jobId => ({ jobId, score: 8, evidenceIds: [] })), evidenceIds: [],
})
const keys = ["scout-a", "scout-b"]

function advisoryClient(options: { readonly lockTimeout?: string; readonly statementTimeout?: string; readonly failAdvisory?: boolean } = {}) {
  const outer = { lockTimeout: options.lockTimeout ?? "2s", statementTimeout: options.statementTimeout ?? "8s" }
  const milliseconds = { lockTimeout: outer.lockTimeout === "20ms" ? 20 : 2000,
    statementTimeout: outer.statementTimeout === "90ms" ? 90 : 8000 }
  const calls: { sql: string; values: readonly unknown[] }[] = []
  let local = { ...outer }
  let saved: typeof local | undefined
  let aborted = false
  const query = async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values })
    if (sql.startsWith("SAVEPOINT ")) { saved = { ...local }; return { rows: [], rowCount: 0 } }
    if (sql.includes("current_setting('lock_timeout')")) return { rows: [{ outerLockTimeout: outer.lockTimeout,
      outerStatementTimeout: outer.statementTimeout, lockTimeoutMs: milliseconds.lockTimeout,
      statementTimeoutMs: milliseconds.statementTimeout }], rowCount: 1 }
    if (sql.startsWith("SELECT set_config('statement_timeout', LEAST(")) {
      if (aborted) throw new Error("aborted savepoint")
      local.statementTimeout = `${Math.min(Number(values[0]), Number(values[1]))}ms`
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith("SELECT set_config('lock_timeout'")) {
      if (aborted) throw new Error("aborted savepoint")
      local = { lockTimeout: String(values[0]), statementTimeout: String(values[1]) }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith("ROLLBACK TO SAVEPOINT ")) {
      if (saved) local = { ...saved }
      aborted = false
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith("RELEASE SAVEPOINT ")) return { rows: [], rowCount: 0 }
    if (aborted) throw new Error("savepoint must roll back before later statements")
    if (sql === "SELECT advisory evidence") {
      if (options.failAdvisory) { aborted = true; throw Object.assign(new Error("lock timeout"), { code: "55P03" }) }
      return { rows: [{ evidence: true }], rowCount: 1 }
    }
    if (sql === "SELECT ordinary follow-up") return { rows: [{ ok: true }], rowCount: 1 }
    throw new Error("unexpected advisory fixture query")
  }
  return { client: { query } as unknown as Parameters<typeof readOptionalAnalystCoverage>[0], query, calls,
    outer, get local() { return local } }
}

describe("verified Analyst coverage shortfalls", () => {
  it.each([
    ["job-a", 2],
    ["job-b", 3],
  ] as const)("identifies the deficiency opposite %s in the full visible Scout order", (reported, position) => {
    const groups = projectAnalystCoverageShortfalls(snapshot, keys, 25, analyst(reported),
      new Map([["scout-a", scout("a1", "a2", "a3", "job-a")], ["scout-b", scout("b1", "b2", "b3", "job-b")]]))
    expect(groups).toEqual([{ scoutNodePosition: position, actualCount: 0, requiredCount: 1 }])
  })

  it("counts shared findings in both selected groups with the existing integer threshold", () => {
    const sources = new Map([["scout-a", scout("shared", "a1")], ["scout-b", scout("shared", "b1", "b2")]])
    expect(projectAnalystCoverageShortfalls(snapshot, keys, 50, analyst("shared"), sources))
      .toEqual([{ scoutNodePosition: 2, actualCount: 1, requiredCount: 2 }])
    expect(projectAnalystCoverageShortfalls(snapshot, keys, 50, analyst("shared", "b1"), sources)).toBeUndefined()
  })

  it("omits a different failure cause or an unavailable group", () => {
    const sources = new Map([["scout-a", scout("a1")], ["scout-b", scout("b1")]])
    for (const found of [analyst(), analyst("outside"), analyst("a1", "a1")]) {
      expect(projectAnalystCoverageShortfalls(snapshot, keys, 50, found, sources)).toBeUndefined()
    }
    expect(projectAnalystCoverageShortfalls(snapshot, keys, 50, analyst("a1"), new Map([["scout-a", scout("a1")]]))).toBeUndefined()
  })
})

describe("private coverage proof", () => {
  it("caps optional SQL while preserving stricter enclosing timeouts and restores exact settings on success", async () => {
    const fake = advisoryClient({ lockTimeout: "20ms", statementTimeout: "90ms" })
    const value = await readOptionalAnalystCoverage(fake.client, async client => {
      await client.query("SELECT advisory evidence")
      return "verified hint"
    })
    expect(value).toBe("verified hint")
    const applied = fake.calls.find(call => call.sql.startsWith("SELECT set_config('lock_timeout'"))
    expect(applied?.values).toEqual(["20ms", "90ms"])
    expect(fake.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(false)
    expect(fake.local).toEqual(fake.outer)
    expect(fake.calls.at(-1)?.sql).toBe("RELEASE SAVEPOINT task_graph_analyst_coverage_advisory")
  })

  it("rolls back a timed-out advisory savepoint and leaves later claim SQL usable", async () => {
    const fake = advisoryClient({ failAdvisory: true })
    const value = await readOptionalAnalystCoverage(fake.client, async client => {
      await client.query("SELECT advisory evidence")
      return "unreachable hint"
    })
    expect(value).toBeUndefined()
    expect(fake.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)
    expect(fake.local).toEqual(fake.outer)
    await expect(fake.query("SELECT ordinary follow-up")).resolves.toMatchObject({ rows: [{ ok: true }] })
  })

  it("releases evidence locks when the verifier converts a failed read to unavailable", async () => {
    const fake = advisoryClient()
    const value = await readOptionalAnalystCoverage(fake.client, async client => {
      await client.query("SELECT advisory evidence")
      return undefined
    })
    expect(value).toBeUndefined()
    expect(fake.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)
    expect(fake.local).toEqual(fake.outer)
    await expect(fake.query("SELECT ordinary follow-up")).resolves.toMatchObject({ rows: [{ ok: true }] })
  })

  it("withholds a proof that returns after the shared deadline without running its SQL", async () => {
    const fake = advisoryClient()
    const now = vi.spyOn(performance, "now")
    let read = 0
    now.mockImplementation(() => [0, 0, 0, 751][read++] ?? 751)
    try {
      const value = await readOptionalAnalystCoverage(fake.client, client => client.query("SELECT advisory evidence").then(() => "late hint"))
      expect(value).toBeUndefined()
      expect(fake.calls.some(call => call.sql === "SELECT advisory evidence")).toBe(false)
      expect(fake.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)
      expect(fake.local).toEqual(fake.outer)
    } finally { now.mockRestore() }
  })

  it("discards a valid callback result that arrives after the shared budget", async () => {
    const fake = advisoryClient()
    const now = vi.spyOn(performance, "now")
    let read = 0
    now.mockImplementation(() => [0, 0, 751][read++] ?? 751)
    try {
      const value = await readOptionalAnalystCoverage(fake.client, async () => "late verified hint")
      expect(value).toBeUndefined()
      expect(fake.calls.some(call => call.sql.startsWith("ROLLBACK TO SAVEPOINT"))).toBe(true)
      expect(fake.local).toEqual(fake.outer)
    } finally { now.mockRestore() }
  })

  it("strips a supplied hint and renders only the exact live observation after confirmed readback", () => {
    const scope = {
      userId: "owner-private", sessionId: "session-private", turnId: "turn-private", rootTaskId: "root-private", parentTaskId: "root-private",
      turnLeaseOwner: "lease-private", turnLeaseVersion: 1, parentLeaseOwner: "lease-private", parentAttemptCount: 1,
    }
    const graph = { kind: "task_graph_current", revision: 3, nodes: [] }
    const checkpoint = { inputThroughSequence: 4n, consumedInputIds: ["private-input"] }
    const groups = [{ scoutNodePosition: 2, actualCount: 0, requiredCount: 1 }]
    const candidate: AnalystCoverageCandidate = {
      binding: { scope, graphItemId: "private-document", revision: 3, taskIds: ["private-task-1", "private-task-2", "private-task-3"] },
      observed: { stepId: "private-step", graphDigest: "f".repeat(64), checkpoint, taskEvidence: [] },
      verifyWithClient: async () => groups,
    }
    const hintId = "task-graph-analyst-coverage-shortfall"
    const request: StepContextRequest = {
      scope, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, stepId: candidate.observed.stepId,
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], taskGraphRevision: 3,
        toolObservations: [{ id: "task-graph-current", content: graph }, { id: hintId, content: "supplied hint" }] },
    }
    const claimed = { inputs: [], newlyClaimedInputIds: [] }
    const read = (input = request) => withAnalystCoverageObservation(input, claimed, checkpoint, false)
    const sanitized = [{ id: "task-graph-current", content: graph }]
    expect(read()).toEqual(sanitized)
    expect(analystCoverageForClaim(request, checkpoint)).toBeUndefined()
    attachAnalystCoverageCandidate(graph, candidate)
    expect(analystCoverageForClaim(request, checkpoint)).toBe(candidate)
    expect(read()).toEqual(sanitized)
    recordConfirmedAnalystCoverage(claimed, candidate, groups)
    expect(read({ ...request, taskId: "other-root" })).toEqual(sanitized)
    expect(read({ ...request, stepId: "other-step" })).toEqual(sanitized)
    expect(read({ ...request, snapshot: { ...request.snapshot, taskGraphRevision: 4 } })).toEqual(sanitized)
    expect(read()).toEqual([...sanitized, { id: hintId, content: { kind: "task_graph_analyst_coverage_shortfall", groups } }])
  })
})

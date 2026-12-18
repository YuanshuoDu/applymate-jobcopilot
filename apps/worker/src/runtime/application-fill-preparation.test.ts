import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { TurnLease } from "./turns/lease.js"
const resumeAdmission = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock("./application-fill-resume-admission.js", () => ({
  APPLICATION_FILL_RESUME_ONLY: Object.freeze({ resumeOnly: true }),
  readApplicationFillResumeAdmission: resumeAdmission.read,
}))
import { APPLICATION_FILL_RESUME_ONLY } from "./application-fill-resume-admission.js"
import { loadApplicationFillPreparation } from "./application-fill-preparation.js"

type BoundRow = { id: string; rootTaskId: string | null; userId: string; sessionId: string; fillTurnSessionId: string; fillTurnUserId: string; status: string; checkpoint: string }
const boundTask: BoundRow = {
  id: "application-a", rootTaskId: "root-a", userId: "user-a", sessionId: "session-a", fillTurnSessionId: "session-a", fillTurnUserId: "user-a",
  status: "filling", checkpoint: "taskgraph_fill_queued",
}

function fixture(boundRows: BoundRow[] = [boundTask], materialRows: Array<{ id: string }> = [{ id: "application-a" }]) {
  const lease: TurnLease = {
    turnId: "turn-a", sessionId: "session-a", userId: "user-a", ownerId: "worker-a", leaseVersion: 7,
    leaseStartedAt: new Date("2026-10-15T11:59:00.000Z"), leaseExpiresAt: new Date("2026-10-15T12:01:00.000Z"),
  }
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  const client = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values })
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 }
      if (sql.includes("set_config")) return { rows: [{ set_config: "user-a" }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"')) return { rows: boundRows, rowCount: boundRows.length }
      if (sql.includes('FROM "application_tasks"')) return { rows: materialRows, rowCount: materialRows.length }
      throw new Error(`unexpected preparation query: ${sql}`)
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool
  return { lease, calls, client, pool }
}

describe("application-fill preparation", () => {
  beforeEach(() => resumeAdmission.read.mockReset().mockResolvedValue(null))

  it("confirms the live Turn lease and exact DB-bound queued ApplicationTask without exposing its identity", async () => {
    const test = fixture()
    const now = new Date("2026-10-15T12:00:00.000Z")

    await expect(loadApplicationFillPreparation(test.pool, test.lease, now)).resolves.toEqual({ available: true })

    const read = test.calls.find(call => call.sql.includes('FROM "agent_turns"'))
    expect(read?.sql).toContain('turn."userId" = $3')
    expect(read?.sql).toContain('turn."leaseOwnerId" = $4 AND turn."leaseVersion" = $5')
    expect(read?.sql).toContain('turn."leaseExpiresAt" > $6 AND turn."status" = \'in_progress\'')
    expect(read?.sql).toContain('app."fillTurnId" = turn."id"')
    expect(read?.sql).toContain('turn."rootTaskId" AS "rootTaskId"')
    expect(read?.values).toEqual(["turn-a", "session-a", "user-a", "worker-a", 7, now])
    const materials = test.calls.find(call => call.sql.includes('FROM "application_tasks"'))
    expect(materials?.sql).toContain('job."userId" = app."userId"')
    expect(materials?.sql).toContain('resume."userId" = app."userId"')
    expect(materials?.sql).toContain('(resume."targetJobId" IS NULL OR resume."targetJobId" = app."jobId")')
    expect(materials?.sql).toContain('cover."userId" = app."userId" AND cover."jobId" = app."jobId"')
    expect(materials?.sql).toContain('app."fillTurnSessionId" = $3 AND app."fillTurnUserId" = $2')
    expect(materials?.values).toEqual(["application-a", "user-a", "session-a", "turn-a"])
    expect(test.calls.map(call => call.sql)).toContain("COMMIT")
    expect(test.client.release).toHaveBeenCalledOnce()
  })

  it("withholds the capability when no exact bound ApplicationTask exists", async () => {
    const test = fixture([])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).resolves.toBeUndefined()
    expect(test.calls.some(call => call.sql === "COMMIT")).toBe(true)
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"'))).toBe(false)
    expect(test.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it("withholds preparation for an exactly bound browser-active fill without reading materials", async () => {
    const test = fixture([{ ...boundTask, checkpoint: "browser_active" }])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).resolves.toBeUndefined()
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"'))).toBe(false)
    expect(test.calls.some(call => call.sql === "COMMIT")).toBe(true)
    expect(test.calls.some(call => call.sql === "ROLLBACK")).toBe(false)
    expect(resumeAdmission.read).not.toHaveBeenCalled()
    expect(test.client.release).toHaveBeenCalledOnce()
  })

  it("withholds the Fill capability after the exact approved submission intent is persisted", async () => {
    const test = fixture([{ ...boundTask, checkpoint: "submission_authorized" }])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).resolves.toBeUndefined()
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"'))).toBe(false)
    expect(test.calls.some(call => call.sql === "COMMIT")).toBe(true)
    expect(test.calls.some(call => call.sql === "ROLLBACK")).toBe(false)
    expect(test.client.release).toHaveBeenCalledOnce()
  })

  it("rejects a browser-active fill whose persisted turn binding does not match the live lease", async () => {
    const test = fixture([{ ...boundTask, checkpoint: "browser_active", fillTurnSessionId: "different-session" }])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).rejects.toThrow("application_fill_binding_invalid")
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"'))).toBe(false)
    expect(test.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
    expect(test.calls.some(call => call.sql === "COMMIT")).toBe(false)
  })

  it("rejects a bound task outside the queued fill state instead of treating it as an ordinary Turn", async () => {
    const test = fixture([{ ...boundTask, status: "failed", checkpoint: "fill_prestart_failed" }])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).rejects.toThrow("application_fill_state_invalid")
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"'))).toBe(false)
    expect(test.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
    expect(test.calls.some(call => call.sql === "COMMIT")).toBe(false)
    expect(test.client.release).toHaveBeenCalledOnce()
  })

  it("admits a submission-authorized Fill only through exact resume proof and skips preparation reads", async () => {
    const test = fixture([{ ...boundTask, status: "filling", checkpoint: "submission_authorized" }], [])
    const now = new Date("2026-10-15T12:00:00.000Z")
    resumeAdmission.read.mockResolvedValue(APPLICATION_FILL_RESUME_ONLY)

    await expect(loadApplicationFillPreparation(test.pool, test.lease, now)).resolves.toBe(APPLICATION_FILL_RESUME_ONLY)

    expect(resumeAdmission.read).toHaveBeenCalledWith({ pool: test.pool, lease: test.lease, rootTaskId: "root-a", now })
    expect(test.client.release).toHaveBeenCalledOnce()
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"'))).toBe(false)
    expect(test.calls.map(call => call.sql)).toContain("COMMIT")
    expect(test.calls.map(call => call.sql)).not.toContain("ROLLBACK")
  })

  it("fails closed after releasing its initial read transaction when exact authorized proof is unavailable", async () => {
    const test = fixture([{ ...boundTask, status: "filling", checkpoint: "submission_authorized" }])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).rejects.toThrow("application_fill_resume_proof_unavailable")

    expect(resumeAdmission.read).toHaveBeenCalledOnce()
    expect(test.calls.map(call => call.sql)).toContain("COMMIT")
    expect(test.calls.map(call => call.sql)).not.toContain("ROLLBACK")
    expect(test.client.release).toHaveBeenCalledOnce()
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"'))).toBe(false)
  })

  it("does not use a resume proof when the leased Turn has no Root binding", async () => {
    const test = fixture([{ ...boundTask, rootTaskId: null, status: "filling", checkpoint: "submission_authorized" }])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).rejects.toThrow("application_fill_resume_proof_unavailable")

    expect(resumeAdmission.read).not.toHaveBeenCalled()
    expect(test.calls.map(call => call.sql)).toContain("ROLLBACK")
  })

  it("rejects a bound fill with missing or mismatched persisted material", async () => {
    const test = fixture([boundTask], [])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).rejects.toThrow("application_fill_material_unavailable")
    expect(test.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
    expect(test.calls.some(call => call.sql === "COMMIT")).toBe(false)
    expect(test.client.release).toHaveBeenCalledOnce()
  })

  it("rejects a bound task whose persisted session/user bindings do not match the leased Turn", async () => {
    const test = fixture([{ ...boundTask, fillTurnUserId: "different-user" }])

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).rejects.toThrow("application_fill_binding_invalid")
    expect(test.calls.some(call => call.sql.includes('FROM "application_tasks"'))).toBe(false)
    expect(test.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
  })

  it("does not query when the Turn lease fence is malformed", async () => {
    const test = fixture()
    test.lease.leaseVersion = 0

    await expect(loadApplicationFillPreparation(test.pool, test.lease)).resolves.toBeUndefined()
    expect(test.pool.connect).not.toHaveBeenCalled()
  })
})

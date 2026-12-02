import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ProductionAgentFlags } from "../runtime/production-agent-flags.js"
import { ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE } from "./root-task-history-eligible-owner-build-job.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_NOMINATION_ROLE } from "./root-task-history-explicit-owner-build-dispatch-mode.js"

const pgMock = vi.hoisted(() => ({ factory: undefined as ((options: unknown) => unknown) | undefined }))

vi.mock("pg", async importOriginal => {
  const actual = await importOriginal<typeof import("pg")>()
  return {
    ...actual,
    Pool: class {
      constructor(options: unknown) {
        if (!pgMock.factory) throw new Error("mock_pool_factory_missing")
        return pgMock.factory(options) as never
      }
    },
  }
})

import { prepareProductionV3HistoryNominationResource } from "./production-v3-history-nomination-resource.js"

const tenantDsn = "postgresql://tenant:tenant-secret@db.example/applymate?sslmode=verify-full"
const nominationDsn = "postgresql://nominator:nominator-secret@db.example:5432/applymate?sslmode=verify-full"
const flags: ProductionAgentFlags = {
  taskGraphPlanningEnabled: true,
  childExecutionEnabled: true,
  coordinationEnabled: true,
  consumeWaitOutcomes: true,
  canonicalAutomationEnabled: false,
  turnBoundaryCompactionEnabled: false,
  crossSessionRootTaskHistoryEnabled: true,
}

function input(mode?: string, dsn: string | null = nominationDsn, productionFlags = flags, tenant = tenantDsn) {
  return { env: { DATABASE_URL: tenant, AGENT_PRIVATE_ROOT_HISTORY_BUILD_MODE: mode,
    AGENT_PRIVATE_ROOT_HISTORY_NOMINATION_DSN: dsn ?? undefined }, productionFlags }
}

function poolFixture(allowed = true, roleCommand = "SET") {
  const query = vi.fn(async (sql: string) => sql.startsWith("SET ROLE")
    ? { command: roleCommand, rowCount: null, rows: [] }
    : { command: "SELECT", rowCount: 1, rows: [{ allowed }] })
  const release = vi.fn()
  const client = { query, release }
  const listeners: Array<(error: Error) => void> = []
  const pool = {
    connect: vi.fn(async () => client), end: vi.fn(async () => undefined),
    on: vi.fn((_event: "error", listener: (error: Error) => void) => { listeners.push(listener); return pool }),
    emitError(error: Error) { for (const listener of listeners) listener(error) },
  }
  const factory = vi.fn((options: unknown) => pool)
  pgMock.factory = factory
  return { query, release, client, pool, factory }
}

beforeEach(() => { pgMock.factory = undefined })

describe("production v3 history nomination resource", () => {
  it("keeps default startup off and ignores an unused DSN", async () => {
    const f = poolFixture()
    await expect(prepareProductionV3HistoryNominationResource({
      env: { DATABASE_URL: tenantDsn, AGENT_PRIVATE_ROOT_HISTORY_NOMINATION_DSN: "not a DSN" },
      productionFlags: flags,
    })).resolves.toBeUndefined()
    expect(f.factory).not.toHaveBeenCalled()
  })

  it.each([
    { name: "unknown mode", mode: "native-v2", dsn: nominationDsn, flags },
    { name: "missing DSN", mode: "native-explicit-v3", dsn: null, flags },
    { name: "malformed DSN", mode: "native-explicit-v3", dsn: "postgres://bad", flags },
    { name: "non-PostgreSQL scheme", mode: "native-explicit-v3", dsn: "https://nominator:secret@db.example/applymate", flags },
    { name: "missing database", mode: "native-explicit-v3", dsn: "postgresql://nominator:secret@db.example/", flags },
    { name: "same login", mode: "native-explicit-v3", dsn: tenantDsn, flags },
    { name: "same effective login override", mode: "native-explicit-v3", dsn: `${nominationDsn}&user=tenant`, flags },
    { name: "empty user override", mode: "native-explicit-v3", dsn: `${nominationDsn}&user=`, flags },
    { name: "duplicate user override", mode: "native-explicit-v3", dsn: `${nominationDsn}&user=first&user=second`, flags },
    { name: "wrong effective host override", mode: "native-explicit-v3", dsn: `${nominationDsn}&host=other.example`, flags },
    { name: "empty host override", mode: "native-explicit-v3", dsn: `${nominationDsn}&host=`, flags },
    { name: "duplicate host override", mode: "native-explicit-v3", dsn: `${nominationDsn}&host=db.example&host=other.example`, flags },
    { name: "wrong effective port override", mode: "native-explicit-v3", dsn: `${nominationDsn}&port=6543`, flags },
    { name: "empty port override", mode: "native-explicit-v3", dsn: `${nominationDsn}&port=`, flags },
    { name: "duplicate port override", mode: "native-explicit-v3", dsn: `${nominationDsn}&port=5432&port=6543`, flags },
    { name: "wrong effective database", mode: "native-explicit-v3", dsn: "postgresql://nominator:secret@db.example/otherdb", flags },
    { name: "ignored database alias without a path database", mode: "native-explicit-v3",
      dsn: "postgresql://applymate:secret@db.example/?dbname=ignored", flags },
    { name: "ignored database override without a path database", mode: "native-explicit-v3",
      dsn: "postgresql://applymate:secret@db.example/?database=ignored", flags },
    { name: "planning disabled", mode: "native-explicit-v3", dsn: nominationDsn, flags: { ...flags, taskGraphPlanningEnabled: false } },
    { name: "cross-session disabled", mode: "native-explicit-v3", dsn: nominationDsn, flags: { ...flags, crossSessionRootTaskHistoryEnabled: false } },
  ])("rejects $name without constructing a pool", async ({ mode, dsn, flags: currentFlags }) => {
    const f = poolFixture()
    await expect(prepareProductionV3HistoryNominationResource(input(mode, dsn, currentFlags)))
      .rejects.toThrow("owner_history_nomination_resource_unavailable")
    expect(f.factory).not.toHaveBeenCalled()
  })

  it("sets and attests the fixed effective role before returning, then binds it on every checkout", async () => {
    const f = poolFixture()
    const resource = await prepareProductionV3HistoryNominationResource(input(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE))
    expect(resource?.dispatcherOptions.mode).toBe(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE)
    expect(f.factory).toHaveBeenCalledWith(expect.objectContaining({ connectionString: nominationDsn, max: 1 }))
    expect(f.query.mock.calls.map(([sql]) => sql)).toEqual([
      `SET ROLE "${ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_NOMINATION_ROLE}"`,
      expect.stringContaining("role.rolname = CURRENT_USER"),
    ])
    expect(f.query.mock.results[1]?.type).toBe("return")
    expect(f.release).toHaveBeenCalledTimes(1)

    const next = await resource!.dispatcherOptions.nominationPool.connect()
    expect(f.query.mock.calls.filter(([sql]) => sql.startsWith("SET ROLE"))).toHaveLength(2)
    next.release()
    expect(f.release).toHaveBeenCalledTimes(2)
    await resource!.close()
    await resource!.close()
    expect(f.pool.end).toHaveBeenCalledTimes(1)
  })

  it("accepts one supported effective user, host and port override with canonical DNS case", async () => {
    const f = poolFixture()
    const tenant = "postgresql://base:secret@tenant.invalid/applymate?user=tenant&host=db.example&port=5432"
    const nomination = "postgresql://base:secret@nomination.invalid/applymate?user=nominator&host=DB.EXAMPLE&port=5432"
    const resource = await prepareProductionV3HistoryNominationResource(
      input(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE, nomination, flags, tenant),
    )
    expect(resource).toBeDefined()
    expect(f.factory).toHaveBeenCalledWith(expect.objectContaining({ connectionString: nomination }))
    await resource!.close()
  })

  it("keeps Unix socket paths case-sensitive when comparing effective hosts", async () => {
    const f = poolFixture()
    const tenant = `postgresql://tenant:secret@db.example/applymate?host=${encodeURIComponent("/tmp/DbSocket")}`
    const nomination = `postgresql://nominator:secret@db.example/applymate?host=${encodeURIComponent("/tmp/dbsocket")}`
    await expect(prepareProductionV3HistoryNominationResource(
      input(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE, nomination, flags, tenant),
    )).rejects.toThrow("owner_history_nomination_resource_unavailable")
    expect(f.factory).not.toHaveBeenCalled()
  })

  it.each([
    { name: "role bind", allowed: true, command: "UPDATE" },
    { name: "capability attestation", allowed: false, command: "SET" },
  ])("closes and sanitizes a failed $name", async ({ allowed, command }) => {
    const f = poolFixture(allowed, command)
    await expect(prepareProductionV3HistoryNominationResource(input(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE)))
      .rejects.toThrow("owner_history_nomination_resource_unavailable")
    expect(f.pool.end).toHaveBeenCalledTimes(1)
    expect(f.release).toHaveBeenCalledWith(true)
  })

  it("does not expose pool-close details", async () => {
    const f = poolFixture()
    f.pool.end.mockRejectedValueOnce(new Error("private connection detail"))
    const resource = await prepareProductionV3HistoryNominationResource(input(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE))
    await expect(resource!.close()).rejects.toThrow("owner_history_nomination_resource_unavailable")
  })

  it("handles idle pool errors once without leaking metadata and rebinds the role on checkout", async () => {
    const f = poolFixture()
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const resource = await prepareProductionV3HistoryNominationResource(input(ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE))
      const firstRoleBinds = f.query.mock.calls.filter(([sql]) => sql.startsWith("SET ROLE")).length
      f.pool.emitError(new Error("credential-bearing driver detail"))
      f.pool.emitError(new Error("another driver detail"))
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith("[owner-history-v3-nomination] idle connection error")
      expect(log.mock.calls.flat().join(" ")).not.toContain("driver detail")
      const client = await resource!.dispatcherOptions.nominationPool.connect()
      expect(f.query.mock.calls.filter(([sql]) => sql.startsWith("SET ROLE")).length).toBe(firstRoleBinds + 1)
      client.release()
      expect(f.release).toHaveBeenCalledTimes(2)
      await resource!.close()
    } finally { log.mockRestore() }
  })
})
